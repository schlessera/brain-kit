/**
 * How the notifier tells a scheduled run's old failure notice from another
 * (#6970, epic #4665). Each notice is looked up by its own run, so the
 * scheduled runs Activity retains beside it cost nothing. The statements are
 * the ones a tick of the production notifier executed, with what it bound.
 */
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createActivityNotifier } from "../src/activity/notify";
import { createActivityStore } from "../src/activity/store";
import { createTestUiDb } from "./helpers/seed-ui-db";
import { queryPlan, recordStatements } from "./helpers/statement-recorder";
import { vmSteps } from "./helpers/vm-steps";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 6, 12, 3);

function database(): Database {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-run-lookup-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = createTestUiDb(join(dir, "ui.db"));
  cleanups.push(() => db.close());
  return db;
}

type Origin = "session" | "cron" | "compute";

/** One finished span as Activity retains it: a root unless `parent` is given. */
function span(
  db: Database,
  runId: string,
  origin: Origin,
  startedAt: number,
  { job = null, parent = null }: { job?: string | null; parent?: string | null } = {},
) {
  db.query(
    `INSERT INTO activity_spans (span_id, run_id, parent_span_id, name, kind, origin, job_name,
       started_at, ended_at, outcome, writer)
     VALUES (?, ?, ?, 'The loom', ?, ?, ?, ?, ?, 'error', 'test')`,
  ).run(
    `${runId}:${parent ? "child" : "root"}`,
    runId,
    parent,
    origin === "cron" ? "cron" : "tool",
    origin,
    job,
    startedAt,
    startedAt + 1000,
  );
}

/** A failure notice from before a job had one durable item. */
function notice(db: Database, runId: string, tag: string, createdAt: number, acknowledged = 0) {
  db.query(
    `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged, created_at, updated_at)
     VALUES (?, 'failure', ?, 'The loom failed', 'Open to see the run.', 'sent', ?, ?, ?)`,
  ).run(runId, `failure:${tag}`, acknowledged, createdAt, createdAt);
}

/** A run that ended since the last tick, recorded the way its writer records it. */
function ended(
  db: Database,
  runId: string,
  origin: Origin,
  outcome: "success" | "error",
  by: { jobName: string } | { sessionId: string },
) {
  const store = createActivityStore(db, { writer: "test" });
  store.startSpan({
    spanId: `${runId}:root`,
    runId,
    name: "The loom",
    kind: origin === "cron" ? "cron" : "turn",
    origin,
    startedAt: NOW - 2 * HOUR,
    ...by,
  });
  store.endSpan(`${runId}:root`, { outcome, endedAt: NOW - 2 * HOUR + 1000 });
}

function tick(db: Database, recorded: Database = db) {
  createActivityNotifier({
    db: recorded,
    store: createActivityStore(db, { writer: "test" }),
    isWatched: () => false,
    now: () => NOW,
  }).tick(NOW);
}

/** The same notices and new runs every time, beside `unrelated` retained scheduled runs. */
function seeded(unrelated: number): Database {
  const db = database();
  db.transaction(() => {
    // On both sides of the notices' own runs in the origin index.
    for (let i = 0; i < unrelated; i++)
      span(db, `tide-${i}`, "cron", NOW - 20 * HOUR + (i % 2 ? i : -i) * 1000, { job: "tide" });
    span(db, "voyage-1", "session", NOW - 20 * HOUR);
    notice(db, "voyage-1", "ithaca", NOW - 13 * HOUR);
    span(db, "scrape-1", "cron", NOW - 20 * HOUR, { job: "scrape" });
    notice(db, "scrape-1", "scrape", NOW - 19 * HOUR);
    span(db, "loom-1", "cron", NOW - 20 * HOUR, { job: "loom" });
    notice(db, "loom-1", "loom", NOW - 19 * HOUR);
    span(db, "loom-c", "compute", NOW - 20 * HOUR, { job: "loom" });
    notice(db, "loom-c", "loom", NOW - 19 * HOUR);
    notice(db, "pruned-1", "raft", NOW - 19 * HOUR);
  })();
  ended(db, "voyage-2", "session", "error", { sessionId: "ithaca" });
  ended(db, "scrape-2", "cron", "error", { jobName: "scrape" });
  ended(db, "loom-2", "cron", "success", { jobName: "loom" });
  return db;
}

/** Every statement of one tick that asks whether a notice's run was a scheduled one. */
function classified(unrelated: number) {
  const db = seeded(unrelated);
  const recorder = recordStatements(db);
  tick(db, recorder.db);
  const statements = recorder.statements.filter(({ sql }) =>
    sql.includes("activity_spans.run_id = notification_intents.run_id"),
  );
  // A failed turn coalesces or supersedes, a failed job takes over, a succeeded
  // one settles, and last the timer's own pass.
  expect(
    statements.map(({ sql }) => sql.trim().split(/\s/)[0]),
    "ALL_SIX_USES_RAN",
  ).toEqual(["SELECT", "UPDATE", "SELECT", "UPDATE", "UPDATE", "UPDATE"]);
  return { db, statements };
}

test("every use finds a notice's root span, and its start, by the notice's run (#6970)", () => {
  const { db, statements } = classified(3);
  const byRun = "SEARCH activity_spans USING INDEX idx_activity_spans_run (run_id=?)";
  expect(
    statements.map((statement) => [
      ...new Set(queryPlan(db, statement).filter((step) => / activity_spans /.test(step))),
    ]),
    "ROOT_SPAN_FOUND_BY_RUN",
  ).toEqual(statements.map(() => [byRun]));
});

test("scheduled runs beside the notices add no work to any use (#6970)", () => {
  const work = (unrelated: number) => {
    const { statements } = classified(unrelated);
    // Measured before the tick changed anything: each use still meets every notice.
    return vmSteps(seeded(unrelated), statements, { writes: true }).map(({ steps }) => steps);
  };
  expect(work(3000), "UNRELATED_CRON_ROOTS_ADD_NO_WORK").toEqual(work(3));
});

const ROLLUPS = [null, "cron", "compute"] as const;
/** `child`: a scheduled span is retained, but it is not the run's root. */
const SPANS = [null, "cron", "compute", "child"] as const;

test("a notice is a scheduled run's by its rollup or its retained root span, and by nothing else (#6970)", () => {
  for (const rollup of ROLLUPS)
    for (const retained of SPANS) {
      const db = database();
      const noticed = (job: string, createdAt: number, acknowledged = 0) => {
        const runId = `${job}-1`;
        if (rollup)
          db.query(
            `INSERT INTO activity_run_rollups (run_id, origin, name, job_name, started_at, ended_at, outcome)
             VALUES (?, ?, ?, ?, ?, ?, 'error')`,
          ).run(runId, rollup, job, job, NOW - 20 * HOUR, NOW - 20 * HOUR + 1000);
        if (retained)
          span(db, runId, retained === "child" ? "cron" : retained, NOW - 20 * HOUR, {
            job,
            parent: retained === "child" ? "pruned:root" : null,
          });
        notice(db, runId, job, createdAt, acknowledged);
      };
      // The timer alone: the job's later success is only in `cron_runs`.
      noticed("argo", NOW - 19 * HOUR);
      db.query(
        "INSERT INTO cron_runs (job_name, started_at, finished_at, status) VALUES ('argo', ?, ?, 'success')",
      ).run(NOW - 2 * HOUR, NOW - 2 * HOUR + 1000);
      // A success recorded as a run, beside a compute job's notice under the same tag.
      noticed("loom", NOW - 19 * HOUR);
      span(db, "loom-c", "compute", NOW - 20 * HOUR, { job: "loom" });
      notice(db, "loom-c", "loom", NOW - 19 * HOUR);
      ended(db, "loom-2", "cron", "success", { jobName: "loom" });
      // Another failure of the job, its notice live or dismissed.
      noticed("scrape", NOW - 19 * HOUR);
      ended(db, "scrape-2", "cron", "error", { jobName: "scrape" });
      noticed("shroud", NOW - 19 * HOUR, 1);
      ended(db, "shroud-2", "cron", "error", { jobName: "shroud" });
      // A compute failure under the job's tag, inside the quiet window and after it.
      noticed("raft", NOW - 1 * HOUR);
      ended(db, "raft-2", "compute", "error", { jobName: "raft" });
      noticed("siege", NOW - 13 * HOUR);
      ended(db, "siege-2", "compute", "error", { jobName: "siege" });

      tick(db);

      const scheduled = rollup === "cron" || retained === "cron";
      const settled = scheduled ? "sent, dismissed" : "sent, live";
      const rows = db.query("SELECT * FROM notification_intents").all() as Array<{
        run_id: string;
        status: string;
        acknowledged: number;
      }>;
      expect(
        Object.fromEntries(
          rows.map((row) => [
            row.run_id,
            `${row.status}, ${row.acknowledged ? "dismissed" : "live"}`,
          ]),
        ),
        `NOTICES_AND_DELIVERY rollup=${rollup} span=${retained}`,
      ).toEqual({
        "argo-1": settled,
        "loom-1": settled,
        "loom-c": "sent, live",
        "scrape-1": settled,
        "scrape-2": "pending, live",
        "shroud-1": "sent, dismissed",
        // A dismissed outage stays quiet; another run's notice dismisses nothing.
        "shroud-2": scheduled ? "suppressed, dismissed" : "pending, live",
        "raft-1": "sent, live",
        // A scheduled run's notice is not the compute job's to coalesce onto or supersede.
        ...(scheduled ? { "raft-2": "pending, live" } : {}),
        "siege-1": scheduled ? "sent, live" : "sent, dismissed",
        "siege-2": "pending, live",
      });
    }
});
