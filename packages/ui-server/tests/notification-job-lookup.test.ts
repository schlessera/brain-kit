/**
 * How the notifier reads one job's runs (#6973, epic #4665): its streak, its
 * recovery, the earlier run its item opens and how far a dismissal reaches.
 * Each is found by the job, so the runs Activity retains for other jobs cost
 * nothing. The statements are the ones a tick and both dismissals of the
 * production notifier executed, with what they bound.
 */
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createActivityNotifier } from "../src/activity/notify";
import { createActivityStore } from "../src/activity/store";
import { createTestUiDb } from "./helpers/seed-ui-db";
import { queryPlan, recordStatements, type RecordedStatement } from "./helpers/statement-recorder";
import { vmSteps } from "./helpers/vm-steps";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 6, 12, 3);
/** When the run that has just failed started. */
const FAILED = NOW - 2 * HOUR;

function database(): Database {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-job-lookup-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = createTestUiDb(join(dir, "ui.db"));
  cleanups.push(() => db.close());
  return db;
}

type Origin = "cron" | "compute";
interface Run {
  origin?: Origin;
  outcome?: "success" | "error";
  reason?: string;
  /** The span is not its run's root. */
  child?: boolean;
}

/** A finished run of `job` as Activity retains it, seen by an earlier tick. */
function retained(db: Database, job: string, runId: string, at: number, run: Run = {}) {
  const { origin = "cron", outcome = "error", reason = null, child = false } = run;
  db.query(
    `INSERT INTO activity_spans (span_id, run_id, parent_span_id, name, kind, origin, job_name,
       started_at, ended_at, outcome, outcome_reason, writer)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'test')`,
  ).run(
    `${runId}:root`,
    runId,
    child ? "pruned:root" : null,
    job,
    origin === "cron" ? "cron" : "tool",
    origin,
    job,
    at,
    at + 1000,
    outcome,
    reason,
  );
}

/** A run whose detail was pruned: only its rollup is left. */
function pruned(db: Database, job: string, runId: string, at: number, run: Run = {}) {
  const { origin = "cron", outcome = "error" } = run;
  db.query(
    `INSERT INTO activity_run_rollups (run_id, origin, name, job_name, started_at, ended_at, outcome)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(runId, origin, job, job, at, at + 1000, outcome);
}

function cronRow(
  db: Database,
  job: string,
  at: number,
  status: "running" | "success" | "error" = "error",
) {
  db.query("INSERT INTO cron_runs (job_name, started_at, status) VALUES (?, ?, ?)").run(
    job,
    at,
    status,
  );
}

interface Failure {
  origin?: Origin;
  at?: number;
  reason?: string;
}

/** A run that failed since the last tick, recorded the way its writer records it. */
function failed(db: Database, job: string, runId: string, failure: Failure = {}) {
  const { origin = "cron", at = FAILED, reason = "exit code 7" } = failure;
  const store = createActivityStore(db, { writer: "test" });
  store.startSpan({
    spanId: `${runId}:root`,
    runId,
    name: job,
    kind: origin === "cron" ? "cron" : "tool",
    origin,
    jobName: job,
    startedAt: at,
  });
  store.endSpan(`${runId}:root`, { outcome: "error", reason, endedAt: at + 1000 });
}

interface Item {
  run_id: string;
  tag: string;
  status: string;
  acknowledged: number;
  first_failed_at: number | null;
  last_failed_at: number | null;
  acknowledged_through: number | null;
}

/** A failure notice as an earlier tick stored it. */
function stored(db: Database, tag: string, item: Partial<Item> = {}): number {
  const row = db
    .query(
      `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged,
         created_at, updated_at, first_failed_at, failures, last_failed_at, acknowledged_through)
       VALUES (?, 'failure', ?, 'The loom failed', 'Open to see the run.', ?, ?, ?, ?, ?, 1, ?, ?)
       RETURNING id`,
    )
    .get(
      item.run_id ?? `${tag}-0`,
      tag,
      item.status ?? "sent",
      item.acknowledged ?? 0,
      NOW - 29 * HOUR,
      NOW - 29 * HOUR,
      item.first_failed_at === undefined ? NOW - 30 * HOUR : item.first_failed_at,
      item.last_failed_at === undefined ? NOW - 30 * HOUR : item.last_failed_at,
      item.acknowledged_through ?? null,
    ) as { id: number };
  return row.id;
}

const notifier = (db: Database, recorded: Database = db) =>
  createActivityNotifier({
    db: recorded,
    store: createActivityStore(db, { writer: "test" }),
    isWatched: () => false,
    now: () => NOW,
  });

/**
 * The same jobs and failures every time, beside `others` runs of other jobs in
 * each stretch of time a lookup covers, on both sides of these jobs by name.
 */
function seeded(others: number): Database {
  const db = database();
  db.transaction(() => {
    for (const at of [NOW - 40 * HOUR, NOW - 20 * HOUR, NOW - 4 * HOUR, NOW - 1 * HOUR])
      for (let i = 0; i < others; i++)
        for (const job of ["aeolus", "zephyr"])
          for (const origin of ["cron", "compute"] as const)
            retained(db, job, `${job}-${origin}-${at}-${i}`, at + i, {
              origin,
              outcome: i % 2 ? "error" : "success",
            });
    // Failing since its last success, with no wrapper row: each read misses or hits.
    retained(db, "scrape", "scrape-0", NOW - 30 * HOUR, { outcome: "success" });
    retained(db, "scrape", "scrape-1", NOW - 25 * HOUR);
    retained(db, "scrape", "scrape-2", NOW - 10 * HOUR);
    // Recovered since the run that is only now seen to have failed.
    retained(db, "argo", "argo-2", NOW - HOUR / 2, { outcome: "success" });
    // A compute job, which never succeeded.
    retained(db, "loom", "loom-1", NOW - 10 * HOUR, { origin: "compute" });
    // Its latest run is still going by its wrapper row, so the earlier failure counts.
    cronRow(db, "raft", NOW - 5 * HOUR);
    retained(db, "raft", "raft-1", NOW - 5 * HOUR + 5);
    cronRow(db, "raft", FAILED, "running");
    // An item whose job has no recorded run left.
    stored(db, "failure:shroud");
  })();
  failed(db, "scrape", "scrape-3");
  failed(db, "argo", "argo-1");
  failed(db, "loom", "loom-2", { origin: "compute" });
  failed(db, "raft", "cron-raft-2", { at: FAILED + 5 });
  return db;
}

const LOOKUPS: Array<[string, RegExp]> = [
  ["streak", /^SELECT outcome, outcome_reason, started_at FROM activity_spans/],
  ["recovery", /^SELECT 1 FROM activity_spans WHERE job_name = /],
  ["counted run", /^SELECT run_id, span_id, outcome FROM \(/],
  ["dismissal", /^UPDATE .* acknowledged_through = CASE /s],
];
const named = ({ sql }: RecordedStatement) =>
  LOOKUPS.find(([, shape]) => shape.test(sql.trim()))?.[0];

interface Raised {
  id: number;
  tag: string;
  run_id: string;
  failures: number | null;
  body: string;
}

/** Every lookup by job of one tick, then of dismissing one item and all the others. */
function lookups(others: number) {
  const db = seeded(others);
  const recorder = recordStatements(db);
  const recorded = notifier(db, recorder.db);
  recorded.tick(NOW);
  const taken = () => recorder.statements.splice(0).filter((statement) => named(statement));
  const ticked = taken();
  const raised = db
    .query("SELECT id, tag, run_id, failures, body FROM notification_intents ORDER BY id")
    .all() as Raised[];
  expect(recorded.acknowledge(raised.find(({ tag }) => tag === "failure:raft")!.id)).toBe(true);
  expect(recorded.acknowledgeAll()).toBe(3);
  const dismissed = taken();
  expect([...ticked, ...dismissed].map(named), "ALL_LOOKUPS_RAN").toEqual([
    "recovery", // scrape, a miss
    "streak",
    "recovery", // argo, a hit
    "streak", // loom
    "recovery", // raft, a miss
    "counted run",
    "dismissal",
    "dismissal",
  ]);
  return { db, ticked, dismissed, raised };
}

test("each lookup finds a job's runs by the job (#6973)", () => {
  const { db, ticked, dismissed, raised } = lookups(3);
  const by = (keys: string) =>
    `SEARCH activity_spans USING INDEX idx_activity_spans_job (job_name=?${keys})`;
  const streak = [by(" AND started_at>? AND started_at<?"), by(" AND started_at<?")];
  const recovery = [by(" AND started_at>?")];
  expect(
    [...ticked, ...dismissed].map((statement) =>
      queryPlan(db, statement).filter((step) => / activity_spans /.test(step)),
    ),
    "RUNS_FOUND_BY_JOB",
  ).toEqual([
    recovery,
    streak,
    recovery,
    streak,
    recovery,
    [by(" AND started_at>? AND started_at<?")],
    [by("")],
    [by("")],
  ]);
  // What the lookups decided, so the plans are those of reads that found their rows.
  expect(raised.map(({ tag, run_id, failures }) => [tag, run_id, failures])).toEqual([
    ["failure:shroud", "failure:shroud-0", 1],
    ["failure:scrape", "scrape-3", 3],
    ["failure:loom", "loom-2", null],
    ["failure:raft", "raft-1", 1],
  ]);
  expect(raised[2]!.body).toStartWith("Failed 2 times in a row");
});

test("other jobs' runs in the same time add no work to any lookup (#6973)", () => {
  const work = (others: number) => {
    const { ticked, dismissed, raised } = lookups(others);
    // Measured where each ran: before the tick, and after it but before a dismissal.
    const before = seeded(others);
    const steps = vmSteps(before, ticked);
    notifier(before).tick(NOW);
    return { raised, steps: [...steps, ...vmSteps(before, dismissed, { writes: true })] };
  };
  expect(work(500), "OTHER_JOBS_ADD_NO_WORK").toEqual(work(3));
});

test("only the job's own scheduled success ends its streak or outdates its failure (#6973)", () => {
  const sources = {
    "cron root": (db: Database, at: number) =>
      retained(db, "scrape", "scrape-s", at, { outcome: "success" }),
    "compute root": (db: Database, at: number) =>
      retained(db, "scrape", "scrape-s", at, { outcome: "success", origin: "compute" }),
    "cron child": (db: Database, at: number) =>
      retained(db, "scrape", "scrape-s", at, { outcome: "success", child: true }),
    "another job's root": (db: Database, at: number) =>
      retained(db, "loom", "loom-s", at, { outcome: "success" }),
    "cron rollup": (db: Database, at: number) =>
      pruned(db, "scrape", "scrape-s", at, { outcome: "success" }),
    "compute rollup": (db: Database, at: number) =>
      pruned(db, "scrape", "scrape-s", at, { outcome: "success", origin: "compute" }),
    "wrapper row": (db: Database, at: number) => cronRow(db, "scrape", at, "success"),
  };
  // The failures its item counts, or no item at all.
  const own = { "before the failure": 1, "with the failure": 1, "after the failure": null };
  const unrelated = { "before the failure": 2, "with the failure": 2, "after the failure": 2 };
  const expected: Record<keyof typeof sources, Record<keyof typeof own, number | null>> = {
    "cron root": own,
    "compute root": unrelated,
    "cron child": unrelated,
    "another job's root": unrelated,
    "cron rollup": own,
    "compute rollup": unrelated,
    // A run without its own wrapper row takes its streak from Activity alone.
    "wrapper row": { ...unrelated, "after the failure": null },
  };
  const moments = {
    "before the failure": FAILED - HOUR,
    "with the failure": FAILED,
    "after the failure": FAILED + HOUR,
  };
  for (const source of Object.keys(sources) as Array<keyof typeof sources>)
    for (const moment of Object.keys(moments) as Array<keyof typeof moments>) {
      const db = database();
      retained(db, "scrape", "scrape-1", FAILED - 8 * HOUR);
      sources[source](db, moments[moment]);
      failed(db, "scrape", "scrape-2");
      notifier(db).tick(NOW);
      const counted = db.query("SELECT failures FROM notification_intents").values();
      const failures = expected[source][moment];
      expect(counted, `OWN_SUCCESS ${source} ${moment}`).toEqual(
        failures === null ? [] : [[failures]],
      );
    }
});

test("of failures that started together, the one recorded last is the previous error (#6973)", () => {
  const first = "exit code 1";
  const same = "exit code 7";
  for (const [errors, delivery] of [
    [[first, same], "suppressed, dismissed: shroud failed"],
    [[same, first], "pending, live: shroud is failing differently"],
  ] as const) {
    const db = database();
    // The owner dismissed this outage; only a changed error raises it again.
    retained(db, "shroud", "shroud-0", NOW - 30 * HOUR);
    stored(db, "failure:shroud", {
      run_id: "shroud-0",
      acknowledged: 1,
      first_failed_at: null,
      last_failed_at: null,
    });
    // Their IDs run against the order they were recorded in.
    retained(db, "shroud", "shroud-2", NOW - 10 * HOUR, { reason: errors[0] });
    retained(db, "shroud", "shroud-1", NOW - 10 * HOUR, { reason: errors[1] });
    failed(db, "shroud", "shroud-3", { reason: same });
    notifier(db).tick(NOW);
    const item = db
      .query("SELECT status, acknowledged, title FROM notification_intents WHERE run_id = ?")
      .get("shroud-3") as { status: string; acknowledged: number; title: string };
    expect(
      `${item.status}, ${item.acknowledged ? "dismissed" : "live"}: ${item.title}`,
      `PREVIOUS_ERROR ${errors.join(", ")}`,
    ).toBe(delivery);
  }
});

test("the counted failure is the first to start, by its span before its rollup, then as recorded (#6973)", () => {
  const counted = NOW - 5 * HOUR;
  const cases: Array<[string, (db: Database) => void, [string, string | null]]> = [
    [
      "roots that started together",
      (db) => {
        retained(db, "raft", "raft-b", counted + 5);
        retained(db, "raft", "raft-a", counted + 5);
      },
      ["raft-b", "raft-b:root"],
    ],
    [
      "a rollup recorded before a root of the same start",
      (db) => {
        pruned(db, "raft", "raft-a", counted + 5);
        retained(db, "raft", "raft-b", counted + 5);
      },
      ["raft-b", "raft-b:root"],
    ],
    [
      "rollups that started together",
      (db) => {
        pruned(db, "raft", "raft-b", counted + 5);
        pruned(db, "raft", "raft-a", counted + 5);
      },
      ["raft-b", null],
    ],
    [
      "a later root, then an earlier rollup",
      (db) => {
        retained(db, "raft", "raft-b", counted + 6);
        pruned(db, "raft", "raft-a", counted + 5);
      },
      ["raft-a", null],
    ],
    [
      "runs that are not the job's own",
      (db) => {
        retained(db, "raft", "raft-a", counted + 1, { origin: "compute" });
        retained(db, "raft", "raft-b", counted + 2, { child: true });
        retained(db, "loom", "loom-a", counted + 3);
        pruned(db, "raft", "raft-c", counted + 4, { origin: "compute" });
        retained(db, "raft", "raft-d", counted - 1);
        retained(db, "raft", "raft-e", counted + 5);
      },
      ["raft-e", "raft-e:root"],
    ],
    [
      "nothing but the run in progress",
      (db) => retained(db, "raft", "raft-a", FAILED + 5),
      ["cron-raft-2", "cron-raft-2:root"],
    ],
  ];
  for (const [name, record, opens] of cases) {
    const db = database();
    cronRow(db, "raft", counted);
    record(db);
    cronRow(db, "raft", FAILED, "running");
    failed(db, "raft", "cron-raft-2", { at: FAILED + 5 });
    notifier(db).tick(NOW);
    const items = db
      .query<{ run_id: string; span_id: string | null }, []>(
        "SELECT run_id, span_id FROM notification_intents",
      )
      .all();
    expect(items, `COUNTED_RUN ${name}`).toEqual([{ run_id: opens[0], span_id: opens[1] }]);
  }
});

test("a dismissal reaches the job's latest scheduled run, one item or all of them (#6973)", () => {
  const filled = () => {
    const db = database();
    const at = (hours: number) => NOW - hours * HOUR;
    const ids = {
      // Its latest run is a span; later ones of its name are not its own.
      scrape: stored(db, "failure:scrape"),
      // Its latest run is a wrapper row.
      argo: stored(db, "failure:argo", { status: "pending" }),
      // Two started together, and its push was suppressed.
      raft: stored(db, "failure:raft", { status: "suppressed" }),
      // No scheduled run of its own.
      loom: stored(db, "failure:loom", { status: "send_failed" }),
      // From before a job had one durable item.
      shroud: stored(db, "failure:shroud", { first_failed_at: null, last_failed_at: null }),
      // Dismissed before its latest run.
      bow: stored(db, "failure:bow", { acknowledged: 1, acknowledged_through: at(9) }),
      // A missed job, which the inbox hides while no schedule confirms it.
      siege: stored(db, "missed:siege", { last_failed_at: at(4) }),
    };
    cronRow(db, "scrape", at(3));
    retained(db, "scrape", "scrape-1", at(2));
    retained(db, "scrape", "scrape-2", at(1), { origin: "compute" });
    retained(db, "scrape", "scrape-3", at(1), { child: true });
    retained(db, "argo", "argo-1", at(2));
    cronRow(db, "argo", at(1));
    retained(db, "raft", "raft-1", at(2));
    retained(db, "raft", "raft-2", at(2), { outcome: "success" });
    retained(db, "loom", "loom-1", at(2), { origin: "compute" });
    retained(db, "loom", "loom-2", at(2), { child: true });
    for (const job of ["shroud", "bow", "siege", "missed:siege"])
      retained(db, job, `${job}-1`, at(2));
    const read = () => {
      const rows = db.query("SELECT * FROM notification_intents ORDER BY id").all() as Item[];
      return rows.map(({ tag, status, acknowledged, acknowledged_through: through }) => [
        tag,
        status,
        acknowledged,
        through === null ? null : (NOW - through) / HOUR,
      ]);
    };
    return { ids, inbox: notifier(db), read };
  };
  const one = filled();
  for (const id of Object.values(one.ids)) expect(one.inbox.acknowledge(id)).toBe(true);
  expect(one.read(), "REACH_OF_ONE").toEqual([
    ["failure:scrape", "sent", 1, 2],
    ["failure:argo", "pending", 1, 1],
    ["failure:raft", "suppressed", 1, 2],
    ["failure:loom", "send_failed", 1, null],
    ["failure:shroud", "sent", 1, null],
    ["failure:bow", "sent", 1, 2],
    ["missed:siege", "sent", 1, 4],
  ]);
  const all = filled();
  expect(all.inbox.acknowledgeAll()).toBe(5);
  expect(all.read(), "REACH_OF_ALL").toEqual([
    ["failure:scrape", "sent", 1, 2],
    ["failure:argo", "pending", 1, 1],
    ["failure:raft", "suppressed", 1, 2],
    ["failure:loom", "send_failed", 1, null],
    ["failure:shroud", "sent", 1, null],
    ["failure:bow", "sent", 1, 9],
    ["missed:siege", "sent", 0, null],
  ]);
});
