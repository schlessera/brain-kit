import { describe, test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Drive the real writer and status reader; fixture SQL only seeds history.
import { recordCronRun, createCronScheduler } from "../src/cron/scheduler";
import { createUiDb } from "../src/db/client";
import { queryPlan, recordStatements } from "./helpers/statement-recorder";
import { vmSteps } from "./helpers/vm-steps";

describe("cron scheduler logic", () => {
  let db: Database;

  // The shipped schema, not a hand-copied table, in memory: nothing on disk to collide or leak.
  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(readFileSync(new URL("../migrations/001_initial.sql", import.meta.url), "utf8"));
  });

  afterEach(() => db.close());

  test("getCronStatus returns latest run per job", () => {
    // Insert multiple runs for the same job
    for (let i = 0; i < 5; i++) {
      db.prepare(
        "INSERT INTO cron_runs (job_name, started_at, finished_at, status, duration_ms) VALUES (?, ?, ?, 'success', ?)",
      ).run("sync", 1000 + i * 100, 1000 + i * 100 + 50, 50);
    }

    const status = createCronScheduler({ db }).getCronStatus();
    expect(status.find((job) => job.name === "sync")!.lastRunAt).toBe(1400);
  });

  test("handles multiple job types independently", () => {
    db.prepare("INSERT INTO cron_runs (job_name, started_at, status) VALUES (?, ?, 'success')").run(
      "sync",
      1000,
    );
    db.prepare("INSERT INTO cron_runs (job_name, started_at, status) VALUES (?, ?, 'error')").run(
      "validate",
      2000,
    );

    const status = createCronScheduler({ db }).getCronStatus();
    expect(status.find((job) => job.name === "sync")!.lastStatus).toBe("success");
    expect(status.find((job) => job.name === "validate")!.lastStatus).toBe("error");
  });

  // The whole status listing, pinned for an empty history and for one holding
  // the base jobs and a module job (#4681): the reader is unchanged by the
  // removal of the in-process runner.
  test("the status listing is exactly the base jobs, then every recorded job by name", () => {
    const never = { lastRunAt: null, lastStatus: null, lastDurationMs: null, lastError: null };
    expect(createCronScheduler({ db }).getCronStatus()).toEqual([
      { name: "sync", ...never },
      { name: "validate", ...never },
    ]);
    const seed = db.prepare(
      "INSERT INTO cron_runs (job_name, started_at, finished_at, status, duration_ms, error_message) VALUES (?, ?, ?, ?, ?, ?)",
    );
    seed.run("sync", 1000, 1040, "success", 40, null);
    seed.run("sync", 2000, 2050, "error", 50, "brain sync failed (exit 2): the loom is tangled");
    seed.run("validate", 1500, 1520, "success", 20, null);
    seed.run("jobs-scrape", 1800, null, "running", null, null);
    expect(createCronScheduler({ db }).getCronStatus()).toEqual([
      {
        name: "sync",
        lastRunAt: 2000,
        lastStatus: "error",
        lastDurationMs: 50,
        lastError: "brain sync failed (exit 2): the loom is tangled",
      },
      {
        name: "validate",
        lastRunAt: 1500,
        lastStatus: "success",
        lastDurationMs: 20,
        lastError: null,
      },
      {
        name: "jobs-scrape",
        lastRunAt: 1800,
        lastStatus: "running",
        lastDurationMs: null,
        lastError: null,
      },
    ]);
  });

  test("no runs returns a null lastRunAt", () => {
    const status = createCronScheduler({ db }).getCronStatus();
    expect(status.find((job) => job.name === "sync")!.lastRunAt).toBeNull();
  });
});

describe("the report over a long history (#6946)", () => {
  const HOUR = 60 * 60 * 1000;
  /** July 2026, UTC. */
  const at = (day: number, hour: number) => Date.UTC(2026, 6, day, hour);
  const NOW = at(12, 10);
  const STATUSES = ["success", "error", "running"] as const;

  const ran = (db: Database, job: string, startedAt: number, i: number) => {
    const status = STATUSES[i % 3]!;
    db.query(
      `INSERT INTO cron_runs (job_name, started_at, finished_at, status, duration_ms, error_message)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      job,
      startedAt,
      status === "running" ? null : startedAt + i,
      status,
      status === "running" ? null : i,
      status === "error" ? `exit code ${i}` : null,
    );
  };
  const expected = (db: Database, job: string, schedule: string) =>
    db
      .query(
        "INSERT INTO cron_expected_jobs (job_name, schedule, time_zone, emitted_at) VALUES (?, ?, 'UTC', ?)",
      )
      .run(job, schedule, at(1, 0));

  /**
   * One job with `history` runs beside jobs with few: two of them expected,
   * one expected that never ran, one that left the crontab and its new name.
   */
  function voyage(history: number) {
    const db = createUiDb(":memory:");
    db.transaction(() => {
      for (let i = 0; i < history; i++) ran(db, "argos-watch", at(12, 2) - i * 60_000, i);
      for (let i = 0; i < 7; i++) ran(db, "sync", at(3 + i, 2), i);
      ran(db, "tide", at(9, 2), 1);
      ran(db, "loom-old", at(2, 2), 2);
      ran(db, "loom", at(11, 2), 0);
    })();
    for (const job of ["argos-watch", "sync", "never-ran"]) expected(db, job, "0 2 * * *");
    return db;
  }
  const report = (db: Database) => createCronScheduler({ db, now: () => NOW }).getCronReport();

  test("reads two index entries per job, however many runs any of them recorded", () => {
    const read = (history: number) => {
      const db = voyage(history);
      try {
        const recorder = recordStatements(db);
        report(recorder.db);
        return {
          plans: recorder.statements.map((statement) =>
            queryPlan(db, statement).filter((step) => step.includes("cron_runs")),
          ),
          steps: vmSteps(db, recorder.statements).map(({ steps }) => steps),
        };
      } finally {
        db.close();
      }
    };
    const small = read(3);
    const name = "SEARCH cron_runs USING COVERING INDEX idx_cron_runs_job";
    // The latest runs, the expected jobs' last starts and the last discovery.
    expect(small.plans, "REPORT_SEEKS_EACH_JOB").toEqual([
      [name, `${name} (job_name>?)`, `${name} (job_name=?)`],
      [`${name} (job_name=?)`],
      [`${name} (job_name=?)`],
    ]);
    expect(read(4000), "RUNS_ADD_NO_REPORT_WORK").toEqual(small);
  });

  test("answers as a ranking of every run would, for each kind of history", () => {
    /** The latest run of each job by definition: every run ranked within its job. */
    const ranked = (db: Database) =>
      db
        .query(
          `SELECT job_name AS name, started_at AS lastRunAt, status AS lastStatus,
             duration_ms AS lastDurationMs, error_message AS lastError
           FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY job_name ORDER BY started_at DESC) AS rn
             FROM cron_runs) WHERE rn = 1 ORDER BY job_name`,
        )
        .all() as Array<{ name: string }>;
    const never = { lastRunAt: null, lastStatus: null, lastDurationMs: null, lastError: null };
    const check = (db: Database, only: string[] = []) => {
      const { cronJobs } = report(db);
      const rows = cronJobs.map(({ schedule: _schedule, ...row }) => row);
      const runs = ranked(db);
      const names = [...new Set(["sync", "validate", ...runs.map((run) => run.name), ...only])];
      expect(rows, "SAME_REPORT_AS_RANKING_EVERY_RUN").toEqual(
        names.map(
          (job) => (runs.find((run) => run.name === job) ?? { name: job, ...never }) as never,
        ),
      );
      return cronJobs;
    };
    const db = voyage(9);
    try {
      const jobs = check(db, ["never-ran"]);
      expect(jobs.map((job) => [job.name, job.lastStatus, job.schedule?.state])).toEqual([
        ["sync", "success", "missed"],
        ["validate", null, undefined],
        ["argos-watch", "success", "on_schedule"],
        ["loom", "success", undefined],
        ["loom-old", "running", undefined],
        ["tide", "error", undefined],
        ["never-ran", null, "missed"],
      ]);
      // Runs of one job that started in the same millisecond: the first recorded stands.
      for (const i of [1, 0, 2]) ran(db, "tide", at(10, 2), i);
      ran(db, "validate", 0, 0);
      ran(db, "", at(10, 2), 1);
      ran(db, "Ω-raft", at(10, 2), 1);
      expect(check(db, ["never-ran"]).find((job) => job.name === "tide")?.lastError).toBe(
        "exit code 1",
      );
    } finally {
      db.close();
    }
    const empty = createUiDb(":memory:");
    try {
      expect(check(empty)).toEqual([
        { name: "sync", ...never },
        { name: "validate", ...never },
      ]);
    } finally {
      empty.close();
    }
  });

  test("a run another connection records while the report is read is in all of it or none", () => {
    const dir = mkdtempSync(join(tmpdir(), "odysseus-cron-report-"));
    const db = createUiDb(join(dir, "ui.db"));
    const other = createUiDb(join(dir, "ui.db"));
    try {
      ran(db, "argos-watch", at(8, 2), 0);
      expected(db, "argos-watch", "0 2 * * *");
      const recorder = recordStatements(db);
      // Right after the report's first statement, the wrapper starts the job.
      const interleaved = new Proxy(recorder.db, {
        get(target, key) {
          if (key === "query" && recorder.statements.length === 1)
            ran(other, "argos-watch", NOW - HOUR, 2);
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const entry = (from: Database) => {
        const job = report(from).cronJobs.find(({ name }) => name === "argos-watch")!;
        return [job.lastRunAt, job.schedule?.state];
      };
      expect(entry(interleaved), "ONE_SNAPSHOT").toEqual([at(8, 2), "missed"]);
      expect(entry(db)).toEqual([NOW - HOUR, "on_schedule"]);
    } finally {
      other.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("recordCronRun (external scheduler seam)", () => {
  let db: Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(readFileSync(new URL("../migrations/001_initial.sql", import.meta.url), "utf8"));
  });

  afterEach(() => db.close());

  const lastRun = (job: string) =>
    db
      .query("SELECT * FROM cron_runs WHERE job_name = ? ORDER BY started_at DESC LIMIT 1")
      .get(job) as any;

  test("a run is visible as 'running' between start and finish", () => {
    const record = recordCronRun(db, "sync");

    const row = lastRun("sync");
    expect(row.status).toBe("running");
    expect(row.finished_at).toBeNull();

    record.finish();
    expect(lastRun("sync").status).toBe("success");
  });

  test("finishing without an error writes the success shape runJob writes", () => {
    const startedAt = 1_000;
    const clock = spyOn(Date, "now").mockReturnValue(startedAt);
    try {
      const record = recordCronRun(db, "sync");
      clock.mockReturnValue(startedAt + 1500);
      record.finish();
    } finally {
      clock.mockRestore();
    }

    const row = lastRun("sync");
    expect(row.status).toBe("success");
    expect(row.started_at).toBe(startedAt);
    expect(row.finished_at).toBe(startedAt + 1500);
    expect(row.duration_ms).toBe(1500);
    expect(row.duration_ms).toBe(row.finished_at - row.started_at);
    expect(row.error_message).toBeNull();
  });

  test("finishing with an error writes the error shape", () => {
    const clock = spyOn(Date, "now").mockReturnValue(2_000);
    try {
      const record = recordCronRun(db, "validate");
      clock.mockReturnValue(2_750);
      record.finish("brain validate exited 1");
    } finally {
      clock.mockRestore();
    }

    const row = lastRun("validate");
    expect(row.status).toBe("error");
    expect(row.error_message).toBe("brain validate exited 1");
    expect(row.duration_ms).toBe(750);
    expect(row.finished_at).toBe(2_750);
  });

  test("concurrent runs of different jobs do not cross-write", () => {
    const sync = recordCronRun(db, "sync");
    const validate = recordCronRun(db, "validate");

    validate.finish("boom");
    sync.finish();

    expect(lastRun("sync").status).toBe("success");
    expect(lastRun("validate").error_message).toBe("boom");
  });
});
