/**
 * What the Activity timer reads stays bounded while its history grows (epic
 * #4665). The statements are the ones the call sites executed, planned with
 * the arguments they bound. Every case runs on a fresh database and on a
 * populated one upgraded through the migration that added its indexes.
 */
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createActivityNotifier } from "../src/activity/notify";
import { createActivityStore } from "../src/activity/store";
import { createUiDb } from "../src/db/client";
import { queryPlan, recordStatements } from "./helpers/statement-recorder";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const schema = (db: Database) =>
  db.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
/** How many entries a table or index holds: what a walk over all of it would visit. */
const entries = (db: Database, name: string) =>
  (db.query("SELECT SUM(ncell) AS n FROM dbstat WHERE name = ?").get(name) as { n: number }).n;

/** A fresh database holding `fill`, or one that held it before `migration` ran. */
function database(
  kind: "fresh" | "upgraded",
  migration: string,
  indexes: string[],
  fill: (db: Database) => void,
): Database {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-read-bounds-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  let db = createUiDb(path);
  if (kind === "upgraded") {
    for (const index of indexes) db.run(`DROP INDEX ${index}`);
    db.query("DELETE FROM _migrations WHERE filename = ?").run(migration);
    fill(db);
    db.close();
    db = createUiDb(path);
  } else fill(db);
  cleanups.push(() => db.close());
  const fresh = createUiDb(":memory:");
  cleanups.push(() => fresh.close());
  expect(schema(db), "UPGRADE_MATCHES_A_FRESH_SCHEMA").toEqual(schema(fresh));
  expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  return db;
}

const MINUTE = 60_000;
/** July 2026, UTC. */
const at = (day: number, hour: number, minute = 0) => Date.UTC(2026, 6, day, hour, minute);
const NOW = at(12, 3);

/** One job item: its outage began on the 8th and is still open unless `resolved`. */
function item(
  db: Database,
  tag: string,
  over: { acknowledged?: number; resolved?: number; first?: number | null; last?: number } = {},
) {
  db.query(
    `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged,
       created_at, updated_at, first_failed_at, failures, last_failed_at, resolved_at)
     VALUES (?, 'failure', ?, ?, 'Open to see it.', 'sent', ?, ?, ?, ?, 2, ?, ?)`,
  ).run(
    tag,
    tag,
    tag,
    over.acknowledged ?? 1,
    at(8, 2),
    at(8, 2),
    over.first === undefined ? at(8, 2) : over.first,
    over.last ?? at(9, 2),
    over.resolved ?? null,
  );
}
const ran = (db: Database, job: string, startedAt: number, status: string) =>
  db
    .query("INSERT INTO cron_runs (job_name, started_at, finished_at, status) VALUES (?, ?, ?, ?)")
    .run(job, startedAt, startedAt + MINUTE, status);
const rolledUp = (db: Database, job: string, origin: string) =>
  db
    .query(
      `INSERT INTO activity_run_rollups (run_id, origin, name, job_name, started_at, ended_at, outcome)
       VALUES (?, ?, ?, ?, ?, ?, 'success')`,
    )
    .run(`${origin}-${job}`, origin, job, job, at(10, 2), at(10, 2) + MINUTE);

/** The open items of every kind a tick decides on, beside `history` settled and unrelated ones. */
function outages(db: Database, history: number) {
  db.transaction(() => {
    for (let i = 0; i < history; i++) {
      item(db, "failure:loom", { resolved: at(8, 3) });
      item(db, "missed:argo", { resolved: at(8, 3) });
      item(db, `failure:old-${i}`, { resolved: at(8, 3) });
      db.query(
        `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged, created_at, updated_at)
         VALUES (?, 'stuck', ?, 'stuck', 'Open to check on it.', 'sent', 1, 1, 1)`,
      ).run(`voyage-${i}`, `stuck:voyage-${i}`);
    }
  })();
  // Failed: each recovered as its name says, or did not.
  item(db, "failure:loom");
  ran(db, "loom", at(10, 2), "success");
  item(db, "failure:scrape", { acknowledged: 0 });
  ran(db, "scrape", at(10, 2), "success");
  item(db, "failure:digest");
  rolledUp(db, "digest", "cron");
  item(db, "failure:shroud");
  rolledUp(db, "shroud", "compute");
  item(db, "failure:sync");
  ran(db, "sync", at(10, 2), "error");
  item(db, "failure:raft");
  ran(db, "raft", at(9, 2), "success");
  // Missed: `tide` left the crontab, the others are still missed.
  item(db, "missed:tide", { acknowledged: 0 });
  for (const job of ["argo", "argos-watch"]) {
    item(db, `missed:${job}`, { last: at(12, 2) });
    ran(db, job, at(7, 2), "success");
    db.query(
      "INSERT INTO cron_expected_jobs (job_name, schedule, time_zone, emitted_at) VALUES (?, '0 2 * * *', 'UTC', ?)",
    ).run(job, at(1, 0));
  }
  // Beside the two tag ranges, and an old notice that is no item.
  for (const tag of [
    "failure",
    "failure;loom",
    "failures:loom",
    "Failure:loom",
    "missed",
    "misseD:argo",
    "missed;argo",
  ])
    item(db, tag);
  item(db, "failure:oar", { first: null });
}

const OPEN_OUTAGE = "idx_notification_intents_open_outage";
const OUTAGE_MIGRATION = "143_notification_open_outages.sql";

for (const kind of ["fresh", "upgraded"] as const) {
  test(`${kind}: a tick and its schedule check read only the open outages, however many are settled (#6942)`, () => {
    const read = (history: number) => {
      const db = database(kind, OUTAGE_MIGRATION, [OPEN_OUTAGE], (d) => outages(d, history));
      const open = entries(db, OPEN_OUTAGE);
      const recorder = recordStatements(db);
      createActivityNotifier({
        db: recorder.db,
        store: createActivityStore(db, { writer: "test" }),
        isWatched: () => false,
        now: () => NOW,
      }).tick(NOW);
      const outageReads = recorder.statements.filter(
        ({ sql }) =>
          /\b(FROM|UPDATE) notification_intents\b/.test(sql) &&
          /resolved_at IS NULL/.test(sql) &&
          !/\btag = \?/.test(sql),
      );
      return {
        open,
        plans: outageReads.map((statement) =>
          queryPlan(db, statement).filter((step) => /^(SCAN|SEARCH) /.test(step)),
        ),
      };
    };
    const small = read(2);
    const items = `SEARCH notification_intents USING INDEX ${OPEN_OUTAGE} (tag>? AND tag<?)`;
    expect(small.plans, "OUTAGE_READS_SEARCH_OPEN_ITEMS").toEqual([
      [
        items,
        "SEARCH cron_runs USING COVERING INDEX idx_cron_runs_job_status (job_name=? AND status=? AND started_at>?)",
        "SEARCH activity_run_rollups USING INDEX idx_activity_rollups_job (job_name=? AND started_at>?)",
      ],
      [
        items,
        "SEARCH cron_runs USING COVERING INDEX idx_cron_runs_job (job_name=? AND started_at>?)",
      ],
      [items],
    ]);
    expect(read(400), "SETTLED_HISTORY_ADDS_NO_WORK").toEqual(small);
  });

  test(`${kind}: a tick settles exactly the outages that ended, dismissed or not (#6942)`, () => {
    const db = database(kind, OUTAGE_MIGRATION, [OPEN_OUTAGE], (d) => outages(d, 3));
    const rows = () =>
      db.query("SELECT * FROM notification_intents ORDER BY id").all() as Array<{
        tag: string;
        resolved_at: number | null;
      }>;
    const before = rows();
    const ended = ["failure:loom", "failure:scrape", "failure:digest", "missed:tide"];
    const notifier = createActivityNotifier({
      db,
      store: createActivityStore(db, { writer: "test" }),
      isWatched: () => false,
      now: () => NOW,
    });
    notifier.tick(NOW);
    // The jobs still missed are raised again by their own weekly rules, which this leaves alone.
    const missed = ["missed:argo", "missed:argos-watch"];
    const other = (row: { tag: string; resolved_at: number | null }) =>
      row.resolved_at !== null || !missed.includes(row.tag);
    expect(rows().filter(other), "ONLY_ENDED_OUTAGES_SETTLED").toEqual(
      before
        .filter(other)
        .map((row) =>
          row.resolved_at === null && ended.includes(row.tag)
            ? { ...row, resolved_at: NOW, acknowledged: 1, updated_at: NOW }
            : row,
        ),
    );
    const open = () => rows().filter((row) => missed.includes(row.tag) && row.resolved_at === null);
    expect(open(), "STILL_MISSED_STAYS_OPEN").toMatchObject([{ failures: 5 }, { failures: 5 }]);

    // Dismissed, then started again before the next schedule check: the tick alone settles it.
    db.query("UPDATE notification_intents SET acknowledged = 1 WHERE tag = 'missed:argo'").run();
    ran(db, "argo", NOW + 1000, "running");
    notifier.tick(NOW + MINUTE);
    expect(
      open().map((row) => row.tag),
      "A_START_SETTLES_A_DISMISSED_MISSED_ITEM",
    ).toEqual(["missed:argos-watch"]);
  });
}
