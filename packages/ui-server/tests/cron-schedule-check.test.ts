/**
 * A scheduled job that silently stops running (#5714): `/api/status` compares
 * each job the crontab was last emitted with against its `cron_runs` history,
 * on a controlled clock. A job is missed when two of its due times at least
 * an hour old have passed since the later of its last start and the emit
 * time, with no run started.
 */
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { SystemStatus } from "@schlessera/brain-ui-sdk/protocol";

import { emitTimeZone, persistExpectedJobs, systemTimeZone } from "../src/cron/schedule-check";
import { createCronScheduler } from "../src/cron/scheduler";
import { createUiDb } from "../src/db/client";
import { createTestApp } from "./helpers/test-app";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** July 2026, UTC. The 10th is a Friday, the 13th a Monday. */
const at = (day: number, hour: number, minute = 0) => Date.UTC(2026, 6, day, hour, minute);

type Db = ReturnType<typeof createUiDb>;
const opened: Db[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

function setup() {
  const db = createUiDb(":memory:");
  opened.push(db);
  let clock = 0;
  const cron = createCronScheduler({ db, now: () => clock });
  return {
    db,
    cron,
    /** The status entry's `schedule` for one job, read at `now`. */
    scheduleAt(name: string, now: number) {
      clock = now;
      return cron.getCronStatus().find((job) => job.name === name)?.schedule;
    },
  };
}

/** The record `brain-ui-cron crontab` writes at container start. */
function emitted(db: Db, jobs: Array<[string, string]>, emittedAt: number, zone = "UTC") {
  db.query("DELETE FROM cron_expected_jobs").run();
  for (const [name, schedule] of jobs)
    db.query(
      "INSERT INTO cron_expected_jobs (job_name, schedule, time_zone, emitted_at) VALUES (?, ?, ?, ?)",
    ).run(name, schedule, zone, emittedAt);
}

/** A run as the cron wrapper records it: its row is written when it starts. */
function ran(db: Db, job: string, startedAt: number, status = "success") {
  db.query(
    "INSERT INTO cron_runs (job_name, started_at, finished_at, status) VALUES (?, ?, ?, ?)",
  ).run(job, startedAt, status === "running" ? null : startedAt + MINUTE, status);
}

describe("missed scheduled jobs on /api/status", () => {
  test("a daily job whose last run is 3 days old is missed, from its first due time with no run", () => {
    const { db, scheduleAt } = setup();
    emitted(db, [["ithaca-scrape", "0 2 * * *"]], at(1, 0));
    ran(db, "ithaca-scrape", at(7, 2));
    expect(scheduleAt("ithaca-scrape", at(10, 10))).toEqual({
      expression: "0 2 * * *",
      timeZone: "UTC",
      state: "missed",
      firstMissedAt: at(8, 2),
      missedCount: 3,
    });
  });

  test("a job that runs on schedule is never missed, including right after a restart", () => {
    const { db, scheduleAt } = setup();
    emitted(db, [["sync", "0 2 * * *"]], at(1, 0));
    for (let day = 2; day <= 10; day++) {
      ran(db, "sync", at(day, 2));
      expect(scheduleAt("sync", at(day, 23, 59))?.state).toBe("on_schedule");
    }
    // A restart ten minutes ago: its emit time is the baseline, not a miss.
    emitted(db, [["sync", "0 2 * * *"]], at(11, 1, 50));
    expect(scheduleAt("sync", at(11, 2, 0))?.state).toBe("on_schedule");
    ran(db, "sync", at(11, 2));
    expect(scheduleAt("sync", at(12, 1, 0))?.state).toBe("on_schedule");
  });

  test("a daily job that missed exactly one due time is not missed; the second makes it so", () => {
    const { db, scheduleAt } = setup();
    emitted(db, [["sync", "0 2 * * *"]], at(1, 0));
    ran(db, "sync", at(9, 2));
    // The 10th's run never started (a restart during its due minute, say).
    expect(scheduleAt("sync", at(10, 10))?.state).toBe("on_schedule");
    expect(scheduleAt("sync", at(11, 2, 59))?.state).toBe("on_schedule");
    // The 11th's due time is an hour old: two missed in a row.
    expect(scheduleAt("sync", at(11, 3, 0))).toMatchObject({
      state: "missed",
      firstMissedAt: at(10, 2),
      missedCount: 2,
    });
  });

  test("a weekdays-only job that ran on Friday is not missed on Monday at 09:30, but is after Monday and Tuesday", () => {
    const { db, scheduleAt } = setup();
    emitted(db, [["penelope-loom", "0 9 * * 1-5"]], at(1, 0));
    ran(db, "penelope-loom", at(10, 9));
    expect(scheduleAt("penelope-loom", at(13, 9, 30))?.state).toBe("on_schedule");
    // Monday's run is an hour late; the weekend never counted.
    expect(scheduleAt("penelope-loom", at(13, 12))?.state).toBe("on_schedule");
    expect(scheduleAt("penelope-loom", at(14, 10))).toMatchObject({
      state: "missed",
      firstMissedAt: at(13, 9),
      missedCount: 2,
    });
  });

  test("a job emitted 3 days ago that never ran is missed; one emitted 30 minutes ago is not", () => {
    const { db, scheduleAt } = setup();
    emitted(db, [["argos-watch", "0 2 * * *"]], at(7, 10));
    expect(scheduleAt("argos-watch", at(10, 10))).toMatchObject({
      state: "missed",
      firstMissedAt: at(8, 2),
      missedCount: 3,
    });
    emitted(db, [["argos-watch", "0 2 * * *"]], at(10, 9, 30));
    expect(scheduleAt("argos-watch", at(10, 10))?.state).toBe("on_schedule");
  });

  test("a run still in progress, started after the baseline, counts as started", () => {
    const { db, scheduleAt } = setup();
    emitted(db, [["sync", "0 2 * * *"]], at(1, 0));
    ran(db, "sync", at(8, 2));
    ran(db, "sync", at(10, 2), "running");
    expect(scheduleAt("sync", at(10, 10))?.state).toBe("on_schedule");
  });

  test("due times that passed while the container was down do not count", () => {
    const { db, scheduleAt } = setup();
    ran(db, "sync", at(5, 2));
    // Down from the 5th until a restart on the 10th at 09:30.
    emitted(db, [["sync", "0 2 * * *"]], at(10, 9, 30));
    expect(scheduleAt("sync", at(10, 10))?.state).toBe("on_schedule");
    expect(scheduleAt("sync", at(11, 10))?.state).toBe("on_schedule");
    expect(scheduleAt("sync", at(12, 3))).toMatchObject({
      state: "missed",
      firstMissedAt: at(11, 2),
      missedCount: 2,
    });
  });

  test("due times are evaluated in the recorded zone", () => {
    const { db, scheduleAt } = setup();
    // 02:00 in Athens is 23:00 UTC the evening before, in July.
    emitted(db, [["sync", "0 2 * * *"]], at(7, 0), "Europe/Athens");
    expect(scheduleAt("sync", at(9, 0, 30))).toMatchObject({
      state: "missed",
      timeZone: "Europe/Athens",
      firstMissedAt: Date.UTC(2026, 6, 7, 23),
      missedCount: 2,
    });
  });

  test("without an emit record no job is missed, and checking is reported unavailable", () => {
    const { db, cron, scheduleAt } = setup();
    ran(db, "sync", at(1, 2));
    ran(db, "ithaca-scrape", at(1, 4));
    expect(scheduleAt("sync", at(20, 10))).toBeUndefined();
    expect(scheduleAt("ithaca-scrape", at(20, 10))).toBeUndefined();
    expect(cron.getScheduleCheck()).toEqual({
      available: false,
      emittedAt: null,
    });
    emitted(db, [["sync", "0 2 * * *"]], at(19, 0));
    expect(cron.getScheduleCheck()).toEqual({
      available: true,
      emittedAt: at(19, 0),
    });
  });

  test("a disabled or removed job keeps its history and is never missed", () => {
    const { db, cron, scheduleAt } = setup();
    ran(db, "ithaca-scrape", at(1, 4));
    emitted(db, [["sync", "0 2 * * *"]], at(1, 0));
    ran(db, "sync", at(20, 2));
    expect(scheduleAt("ithaca-scrape", at(20, 10))).toBeUndefined();
    expect(cron.getCronStatus().find((job) => job.name === "ithaca-scrape")).toEqual({
      name: "ithaca-scrape",
      lastRunAt: at(1, 4),
      lastStatus: "success",
      lastDurationMs: null,
      lastError: null,
    });
  });

  test("an expected job is listed before its first run", () => {
    const { db, cron } = setup();
    emitted(db, [["argos-watch", "0 2 * * *"]], at(10, 9));
    expect(cron.getCronStatus().map((job) => job.name)).toEqual([
      "sync",
      "validate",
      "argos-watch",
    ]);
  });

  test("a schedule or zone the parser rejects is unchecked, never missed and never on schedule", () => {
    const { db, scheduleAt } = setup();
    emitted(
      db,
      [
        ["stepped", "5/10 * * * *"],
        ["sync", "0 2 * * *"],
      ],
      at(1, 0),
    );
    expect(scheduleAt("stepped", at(20, 10))).toEqual({
      expression: "5/10 * * * *",
      timeZone: "UTC",
      state: "unchecked",
    });
    emitted(db, [["sync", "0 2 * * *"]], at(1, 0), "Mars/Olympus_Mons");
    expect(scheduleAt("sync", at(20, 10))?.state).toBe("unchecked");
    emitted(db, [["sync", "0 2 * * *"]], at(1, 0), "europe/athens");
    expect(scheduleAt("sync", at(20, 10))?.state).toBe("unchecked");
  });

  test("a record the latest emit could not replace is stale: checking is unavailable", () => {
    const { db, cron, scheduleAt } = setup();
    emitted(db, [["ithaca-scrape", "0 2 * * *"]], at(1, 0));
    ran(db, "modules", at(1, 0) - MINUTE);
    expect(scheduleAt("ithaca-scrape", at(10, 10))?.state).toBe("missed");
    // A restart on the 9th recorded its module discovery, but not its job set.
    ran(db, "modules", at(9, 0));
    expect(scheduleAt("ithaca-scrape", at(10, 10))).toBeUndefined();
    expect(cron.getScheduleCheck()).toEqual({ available: false, emittedAt: null });
  });

  test("two crontab lines running one job name on different schedules leave it unchecked", () => {
    const { db, scheduleAt } = setup();
    emitted(
      db,
      [
        ["ithaca-scrape", "0 2 * * *"],
        ["ithaca-scrape", "0 3 1 * *"],
      ],
      at(1, 0),
    );
    ran(db, "ithaca-scrape", at(5, 2));
    expect(scheduleAt("ithaca-scrape", at(10, 10))).toEqual({
      expression: "0 2 * * *; 0 3 1 * *",
      timeZone: "UTC",
      state: "unchecked",
    });
    // The same schedule twice is still one schedule.
    emitted(
      db,
      [
        ["ithaca-scrape", "0 2 * * *"],
        ["ithaca-scrape", "0 2 * * *"],
      ],
      at(1, 0),
    );
    expect(scheduleAt("ithaca-scrape", at(10, 10))?.state).toBe("missed");
  });

  test("one report reads the record once, so its jobs and availability come from one record", () => {
    const { db, cron } = setup();
    emitted(db, [["argos-watch", "0 2 * * *"]], at(7, 10));
    const query = spyOn(db, "query");
    try {
      const report = cron.getCronReport();
      expect(report.cronScheduleCheck).toEqual({ available: true, emittedAt: at(7, 10) });
      expect(report.cronJobs.find((job) => job.name === "argos-watch")?.schedule).toBeDefined();
      const reads = query.mock.calls.filter(([sql]) => String(sql).includes("cron_expected_jobs"));
      expect(reads).toHaveLength(1);
    } finally {
      query.mockRestore();
    }
  });

  test("one job's unreadable history leaves that job unchecked and the others checked", () => {
    const { db, scheduleAt } = setup();
    emitted(
      db,
      [
        ["sync", "0 2 * * *"],
        ["validate", "0 3 * * *"],
      ],
      at(1, 0),
    );
    // A start time no date can hold.
    ran(db, "sync", 9e15);
    expect(scheduleAt("sync", at(10, 10))?.state).toBe("unchecked");
    expect(scheduleAt("validate", at(10, 10))).toMatchObject({ state: "missed", missedCount: 10 });
  });

  test("availability comes from the same evaluation as the job states", () => {
    const { db, cron, scheduleAt } = setup();
    // An emit time no date can hold: the evaluation throws.
    emitted(db, [["sync", "0 2 * * *"]], 9e15);
    expect(scheduleAt("sync", at(20, 10))).toBeUndefined();
    expect(cron.getScheduleCheck()).toEqual({ available: false, emittedAt: null });
  });

  test("a schedule check that cannot be read leaves the rest of the status standing, unavailable", () => {
    const { db, cron, scheduleAt } = setup();
    ran(db, "sync", at(1, 2));
    db.exec("DROP TABLE cron_expected_jobs");
    expect(scheduleAt("sync", at(20, 10))).toBeUndefined();
    expect(cron.getCronStatus().find((job) => job.name === "sync")?.lastRunAt).toBe(at(1, 2));
    expect(cron.getScheduleCheck()).toEqual({
      available: false,
      emittedAt: null,
    });
  });
});

describe("the mounted status route", () => {
  test("serves the missed state and whether checking is available", async () => {
    const emittedAt = Date.now() - 3 * DAY;
    const t = await createTestApp({
      prepare: (_brainPath, dbPath) => {
        const db = createUiDb(dbPath);
        try {
          emitted(db, [["argos-watch", "0 2 * * *"]], emittedAt);
        } finally {
          db.close();
        }
      },
    });
    try {
      const body = (await (await t.fetch("/api/status")).json()) as SystemStatus;
      expect(body.cronScheduleCheck).toEqual({ available: true, emittedAt });
      const job = body.cronJobs.find((entry) => entry.name === "argos-watch");
      expect(job?.lastRunAt).toBeNull();
      expect(job?.schedule?.state).toBe("missed");
      expect(job?.schedule?.missedCount).toBeGreaterThanOrEqual(2);
    } finally {
      await t.teardown();
    }
  });

  test("reports checking unavailable without an emit record", async () => {
    const t = await createTestApp();
    try {
      const body = (await (await t.fetch("/api/status")).json()) as SystemStatus;
      expect(body.cronScheduleCheck).toEqual({
        available: false,
        emittedAt: null,
      });
      expect(body.cronJobs.every((job) => job.schedule === undefined)).toBe(true);
    } finally {
      await t.teardown();
    }
  });
});

describe("the emit record", () => {
  const directory = mkdtempSync(join(tmpdir(), "brain-ui-cron-expected-"));
  afterAll(() => rmSync(directory, { recursive: true, force: true }));
  function target(name: string, lines: string[]) {
    const brainPath = join(directory, name, "brain");
    mkdirSync(brainPath, { recursive: true });
    return {
      brainPath,
      dbPath: join(directory, name, "brain-ui.db"),
      hostQualified: true,
      report: (line: string) => lines.push(line),
    };
  }
  function record(dbPath: string) {
    const db = createUiDb(dbPath);
    try {
      return db
        .query(
          "SELECT job_name, schedule, time_zone, emitted_at FROM cron_expected_jobs ORDER BY job_name",
        )
        .all();
    } finally {
      db.close();
    }
  }

  test("each emit replaces the whole set, with the zone and the emit time", () => {
    const lines: string[] = [];
    const where = target("replace", lines);
    expect(
      persistExpectedJobs(
        where,
        [
          { name: "sync", schedule: "0 2 * * *" },
          { name: "ithaca-scrape", schedule: "0 4 * * *" },
        ],
        { timeZone: "Europe/Athens", emittedAt: at(1, 0) },
      ),
    ).toBe(true);
    expect(
      persistExpectedJobs(where, [{ name: "sync", schedule: "0 2 * * *" }], {
        timeZone: "Europe/Athens",
        emittedAt: at(2, 0),
      }),
    ).toBe(true);
    expect(record(where.dbPath)).toEqual([
      {
        job_name: "sync",
        schedule: "0 2 * * *",
        time_zone: "Europe/Athens",
        emitted_at: at(2, 0),
      },
    ]);
    expect(lines).toEqual([]);
  });

  test("a schedule that cannot be checked is reported once, at emit, and still recorded", () => {
    const lines: string[] = [];
    const where = target("uncheckable", lines);
    persistExpectedJobs(where, [{ name: "stepped", schedule: "5/10 * * * *" }], {
      timeZone: "UTC",
      emittedAt: at(1, 0),
    });
    expect(lines).toEqual([
      "schedule of stepped cannot be checked for missed runs: Invalid cron step",
    ]);
    expect(record(where.dbPath)).toHaveLength(1);
  });

  test("fails open: a database inside the brain is never written, and the failure is reported", () => {
    const lines: string[] = [];
    const where = target("inside", lines);
    const inside = join(where.brainPath, "brain-ui.db");
    expect(
      persistExpectedJobs({ ...where, dbPath: inside }, [{ name: "sync", schedule: "0 2 * * *" }]),
    ).toBe(false);
    expect(existsSync(inside)).toBe(false);
    expect(lines[0]).toStartWith("expected cron jobs not recorded: ");
  });

  test("one uncheckable schedule on two identical lines is reported once", () => {
    const lines: string[] = [];
    const where = target("identical", lines);
    persistExpectedJobs(
      where,
      [
        { name: "stepped", schedule: "5/10 * * * *" },
        { name: "stepped", schedule: "5/10 * * * *" },
      ],
      { timeZone: "UTC", emittedAt: at(1, 0) },
    );
    expect(lines).toEqual([
      "schedule of stepped cannot be checked for missed runs: Invalid cron step",
    ]);
  });

  test("two lines under one name are both recorded, and reported once at emit", () => {
    const lines: string[] = [];
    const where = target("duplicate", lines);
    persistExpectedJobs(
      where,
      [
        { name: "ithaca-scrape", schedule: "0 2 * * *" },
        { name: "ithaca-scrape", schedule: "0 3 1 * *" },
      ],
      { timeZone: "UTC", emittedAt: at(1, 0) },
    );
    expect(lines).toEqual([
      "schedule of ithaca-scrape cannot be checked for missed runs: 2 crontab lines run it on different schedules",
    ]);
    expect(record(where.dbPath)).toHaveLength(2);
  });

  test("a TZ that is not an IANA name is recorded as given, so its jobs stay unchecked", () => {
    // POSIX: three hours east, which this process would read as UTC.
    expect(emitTimeZone("UTC-3")).toBe("UTC-3");
    expect(emitTimeZone(":Europe/Athens")).toBe("Europe/Athens");
    expect(emitTimeZone("Europe/Athens")).toBe("Europe/Athens");
    // libc reads zone files case-sensitively: this is no zone to cron.
    expect(emitTimeZone("europe/athens")).toBe("europe/athens");
    expect(emitTimeZone(undefined)).toBe(systemTimeZone());
    const lines: string[] = [];
    const where = target("posix-zone", lines);
    persistExpectedJobs(where, [{ name: "sync", schedule: "0 2 * * *" }], {
      timeZone: emitTimeZone("UTC-3"),
      emittedAt: at(1, 0),
    });
    expect(lines).toEqual([
      "schedule of sync cannot be checked for missed runs: unknown time zone UTC-3",
    ]);
    const db = createUiDb(where.dbPath);
    try {
      const status = createCronScheduler({ db, now: () => at(20, 10) }).getCronStatus();
      expect(status.find((job) => job.name === "sync")?.schedule?.state).toBe("unchecked");
    } finally {
      db.close();
    }
  });

  test("the zone defaults to the one this process resolves", () => {
    expect(systemTimeZone()).toBe(new Intl.DateTimeFormat().resolvedOptions().timeZone);
  });
});
