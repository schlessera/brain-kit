/**
 * What the Activity timer, the notification rate cap and the audience lookup
 * behind every Activity list read stays bounded while their history grows (epic
 * #4665). The statements are the ones the call sites executed, planned with the
 * arguments they bound. Every case runs on a fresh database and on a populated
 * one upgraded through the migration that added its indexes.
 */
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";

import { activityViewer } from "../src/activity/audience";
import { createActivityNotifier } from "../src/activity/notify";
import { runActivityQuery } from "../src/activity/query";
import {
  createActivityStore,
  LIFECYCLE_ROW_PRINCIPAL,
  ROLLUP_ROW_PRINCIPAL,
  type ActivityStore,
} from "../src/activity/store";
import { createActivityStream } from "../src/activity/stream";
import type { AppEnv } from "../src/app-env";
import { createUiDb } from "../src/db/client";
import { createPrincipal, resolveAmbientPrincipal, type Principal } from "../src/db/principals";
import { sameAccount } from "../src/middleware/account-partition";
import { createActivityRoutes } from "../src/routes/activity";
import type { WSContext } from "../src/ws/clients";
import { hostOwnerRule } from "./helpers/activity-viewer";
import { queryPlan, recordStatements } from "./helpers/statement-recorder";
import { vmSteps } from "./helpers/vm-steps";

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

const CREATED = "idx_notification_intents_created";
const CREATED_MIGRATION = "145_notification_created_at.sql";
const HOUR = 60 * MINUTE;

/** One stored notice, created at `createdAt`, unlike any the four paths below look up. */
function notice(db: Database, createdAt: number, i: number) {
  const kinds = ["failure", "stuck", "question", "completion"];
  const statuses = ["pending", "sent", "suppressed", "send_failed"];
  db.query(
    `INSERT INTO notification_intents (run_id, kind, tag, title, body, status, acknowledged, created_at, updated_at, session_id)
     VALUES (?, ?, ?, 'The loom', 'Open to see it.', ?, ?, ?, ?, ?)`,
  ).run(
    `old-${i}`,
    kinds[i % 4]!,
    `old:${i % 7}`,
    statuses[(i >> 2) % 4]!,
    i % 3 === 0 ? 1 : 0,
    createdAt,
    createdAt,
    kinds[i % 4] === "question" ? "pylos" : null,
  );
}

type Raise = (
  db: Database,
  store: ActivityStore,
  notifier: ReturnType<typeof createActivityNotifier>,
) => unknown;
/** What raises each notice that the hourly cap can hold back, and the notice's tag. */
const RAISED: Array<[string, string, Raise]> = [
  [
    "a failed turn",
    "failure:ithaca",
    (_db, store, notifier) => {
      store.startSpan({
        spanId: "turn-1:root",
        runId: "turn-1",
        name: "invoke_agent",
        kind: "turn",
        origin: "session",
        sessionId: "ithaca",
        startedAt: NOW - 2,
      });
      store.endSpan("turn-1:root", { outcome: "error", reason: "lost", endedAt: NOW - 1 });
      return notifier.tick(NOW);
    },
  ],
  [
    "a failed job",
    "failure:sync",
    (db, store, notifier) => {
      ran(db, "sync", NOW - 2, "error");
      store.startSpan({
        spanId: "sync-1:root",
        runId: "sync-1",
        name: "cron sync",
        kind: "cron",
        origin: "cron",
        jobName: "sync",
        startedAt: NOW - 2,
      });
      store.endSpan("sync-1:root", { outcome: "error", reason: "lost", endedAt: NOW - 1 });
      return notifier.tick(NOW);
    },
  ],
  [
    "a missed job",
    "missed:argo",
    (db, _store, notifier) => {
      ran(db, "argo", at(7, 2), "success");
      db.query(
        "INSERT INTO cron_expected_jobs (job_name, schedule, time_zone, emitted_at) VALUES ('argo', '0 2 * * *', 'UTC', ?)",
      ).run(at(1, 0));
      return notifier.tick(NOW);
    },
  ],
  [
    "a waiting question",
    "question:ithaca",
    (_db, _store, notifier) =>
      notifier.questionWaiting({ sessionId: "ithaca", turnId: "ask-1" }, NOW),
  ],
];
/** Raises one at `NOW`, and gives the cap counts that took. */
async function raise(db: Database, how: Raise, watched = false) {
  const recorder = recordStatements(db);
  const store = createActivityStore(db, { writer: "test" });
  const isWatched = () => watched;
  const now = () => NOW;
  await how(db, store, createActivityNotifier({ db: recorder.db, store, isWatched, now }));
  return recorder.statements.filter(({ sql }) => /created_at > \?/.test(sql));
}

for (const kind of ["fresh", "upgraded"] as const) {
  const stored = (fill: (db: Database) => void) =>
    database(kind, CREATED_MIGRATION, [CREATED], fill);

  for (const [name, tag, how] of RAISED) {
    test(`${kind}: the hourly cap on ${name} counts to 20 through an index, however much is kept (#6945)`, async () => {
      const read = async (history: number, recent: number) => {
        const db = stored((d) =>
          d.transaction(() => {
            for (let i = 0; i < history; i++) notice(d, NOW - 2 * HOUR - i, i);
            for (let i = 0; i < recent; i++) notice(d, NOW - 1 - i, i);
          })(),
        );
        const counts = await raise(db, how);
        expect(counts, "ONE_CAP_COUNT").toHaveLength(1);
        const plan = queryPlan(db, counts[0]!);
        expect(
          plan.filter((step) => step.includes("notification_intents")),
          "CAP_SEEKS_THE_HOUR",
        ).toEqual([`SEARCH notification_intents USING COVERING INDEX ${CREATED} (created_at>?)`]);
        return vmSteps(db, counts)[0]!.steps;
      };
      expect(await read(3000, 5), "HISTORY_ADDS_NO_CAP_WORK").toBe(await read(3, 5));
      expect(await read(3, 3000), "A_STORM_ADDS_NO_CAP_WORK").toBe(await read(3, 20));
    });

    test(`${kind}: the hourly cap holds back ${name} exactly from the 21st notice after the hour's start (#6945)`, async () => {
      const status = async (within: number, watched = false) => {
        const db = stored((d) => {
          // Neither the notice an hour old to the millisecond nor an older one counts.
          for (let i = 0; i < 9; i++) notice(d, NOW - HOUR - (i % 3), i);
          // Every kind, status and acknowledgement does, up to a clock that ran ahead.
          for (let i = 0; i < within; i++)
            notice(d, [NOW - HOUR + 1, NOW, NOW + MINUTE][i % 3]!, i);
        });
        await raise(db, how, watched);
        return db
          .query(
            "SELECT status, acknowledged FROM notification_intents WHERE tag = ? AND created_at = ?",
          )
          .all(tag, NOW);
      };
      const raised = (state: string) => [{ status: state, acknowledged: 0 }];
      expect(await status(0)).toEqual(raised("pending"));
      expect(await status(19), "THE_20TH_IS_DELIVERED").toEqual(raised("pending"));
      expect(await status(20), "THE_21ST_IS_HELD_BACK").toEqual(raised("suppressed"));
      expect(await status(21)).toEqual(raised("suppressed"));
      // Someone looking already holds back all but a missed job.
      expect(await status(0, true), "WATCHED").toEqual(
        raised(tag.startsWith("missed:") ? "pending" : "suppressed"),
      );
    });
  }

  test(`${kind}: the index on creation time is the cap's alone (#6945)`, () => {
    const db = stored((d) => outages(d, 5));
    const recorder = recordStatements(db);
    const notifier = createActivityNotifier({
      db: recorder.db,
      store: createActivityStore(db, { writer: "test" }),
      isWatched: () => false,
      now: () => NOW,
    });
    notifier.tick(NOW);
    notifier.inbox();
    notifier.pending();
    notifier.acknowledgeAll();
    notifier.pruneAcknowledged(NOW);
    const plans = () => recorder.statements.map((statement) => queryPlan(db, statement));
    const others = plans().map((plan, i) =>
      recorder.statements[i]!.sql.includes("created_at > ? LIMIT ?") ? [] : plan,
    );
    expect(others.flat().filter((step) => step.includes(CREATED))).toEqual([]);
    db.run(`DROP INDEX ${CREATED}`);
    expect(
      plans().map((plan, i) =>
        recorder.statements[i]!.sql.includes("created_at > ? LIMIT ?") ? [] : plan,
      ),
      "OTHER_PLANS_UNCHANGED",
    ).toEqual(others);
  });
}

const PRINCIPAL_INDEXES = ["activity_turn_clients_principal", "idx_activity_rollups_principal"];
const PRINCIPAL_MIGRATION = "144_activity_principal_lookups.sql";
const SESSION = "ithaca-voyage";

/**
 * Turns of a fixed set of principals and kinds, `history` of each: Odysseus's
 * live login, two of his whose rows were pruned, Penelope behind the proxy, a
 * delegated agent and the scheduler. Penelope's are the newest, more than a
 * page of them.
 */
function voyage(db: Database, history: number) {
  const login = (label: string) =>
    createPrincipal(db, { authMethod: "password", label, ttlSeconds: 3600 });
  const home = login("Odysseus at Ithaca");
  const ship = login("Odysseus on the ship");
  const penelope = resolveAmbientPrincipal(db, "proxy", "penelope", "Penelope");
  const mentor = createPrincipal(db, {
    authMethod: "delegated",
    label: "Mentor",
    createdBy: ship.id,
    ttlSeconds: 3600,
  });
  const newest = Date.now() - MINUTE;
  let turns = 0;
  /** One turn; `rollup` is the principal and kind its rollup kept, absent for a turn without one. */
  const turn = (accepted: string | null, rollup?: [string | null, string | null]) => {
    const id = `turn-${turns}`;
    const started = newest - turns++ * 1000;
    db.query("INSERT INTO activity_turn_lifecycles VALUES (?, ?, ?, ?, ?)").run(
      id,
      SESSION,
      started,
      started + 1,
      JSON.stringify({
        version: 1,
        turnId: id,
        lifecycleId: `lifecycle:${id}`,
        sessionId: SESSION,
        acceptedAt: started,
        endedAt: started + 1,
        outcome: "success",
      }),
    );
    if (accepted !== null)
      db.query("INSERT INTO activity_turn_clients (turn_id, principal_id) VALUES (?, ?)").run(
        id,
        accepted,
      );
    if (rollup)
      db.query(
        `INSERT INTO activity_run_rollups (run_id, origin, name, session_id, started_at, ended_at,
           outcome, duration_ms, principal_id, principal_kind)
         VALUES (?, 'session', 'invoke_agent', ?, ?, ?, 'success', 1, ?, ?)`,
      ).run(id, SESSION, started, started + 1, ...rollup);
  };
  db.transaction(() => {
    for (let i = 0; i < 120; i++) turn(penelope.id, [penelope.id, "ambient"]);
    for (let i = 0; i < history; i++) {
      turn(home.id, [home.id, "owner"]);
      // The live row's kind counts, not the one the rollup kept.
      turn(ship.id, [ship.id, "agent"]);
      turn(penelope.id, [penelope.id, "ambient"]);
      turn(mentor.id, [mentor.id, "agent"]);
      turn("pruned-login", ["pruned-login", "owner"]);
      // The same pruned login without a kept kind, under another, and without a rollup.
      turn("pruned-login", ["pruned-login", null]);
      turn("pruned-login", ["pruned-login", "agent"]);
      turn("pruned-login");
      // Named only by its rollups, then only by its turns.
      turn(home.id, ["pruned-raft", "owner"]);
      turn("pruned-turns");
      turn("scheduler", ["scheduler", "system"]);
      // A rollup of nobody is its turn's, with a kind it should not have, or nobody's.
      turn(ship.id, [null, null]);
      turn("pruned-oar", [null, "owner"]);
      turn("pruned-loom", [null, null]);
      turn(null, [null, null]);
      turn(null);
    }
  })();
  return { home, ship, penelope, mentor };
}

/** Every list that chooses its rows by the audience lookup, as `reader` is answered. */
async function lists(db: Database, store: ActivityStore, reader: Principal, ownerRule: boolean) {
  const hostOwner = ownerRule ? hostOwnerRule(db, "proxy") : () => false;
  const viewer = activityViewer(reader, (run) => sameAccount(db, run, reader.id), hostOwner);
  const stream = createActivityStream(store);
  const subscribed = (view: "index" | "session") => {
    const frames: unknown[] = [];
    const ws = { send: (data: string) => frames.push(JSON.parse(data)) } as unknown as WSContext;
    const scope = view === "session" ? { sessionId: SESSION } : {};
    stream.handleSubscribe(
      ws,
      { type: "activity_subscribe", view, ...scope },
      reader.id,
      false,
      viewer,
    );
    return frames;
  };
  const routes = new Hono<AppEnv>()
    .use("*", async (c, next) => {
      c.set("principal", reader);
      await next();
    })
    .route("/", createActivityRoutes({ db, store, hostOwner }));
  const get = async (path: string) => (await routes.request(path)).json();
  try {
    return {
      index: subscribed("index"),
      session: subscribed("session"),
      runs: await get("/activity/runs"),
      firstRuns: await get(`/activity/runs?limit=3&session=${SESSION}`),
      rollups: await get("/activity/rollups?days=90"),
      recent: runActivityQuery(db, store, { scope: "recent", limit: 7 }, viewer),
      queried: runActivityQuery(db, store, { scope: "rollups" }, viewer),
    };
  } finally {
    stream.close();
  }
}

for (const kind of ["fresh", "upgraded"] as const) {
  test(`${kind}: every Activity list finds its audience by distinct principals, however many turns they started (#6943)`, async () => {
    const read = async (history: number) => {
      let people!: ReturnType<typeof voyage>;
      const db = database(kind, PRINCIPAL_MIGRATION, PRINCIPAL_INDEXES, (d) => {
        people = voyage(d, history);
      });
      const recorder = recordStatements(db);
      const store = createActivityStore(recorder.db, { writer: "test" });
      const lookups: Array<{ rows: string; found: number; steps: string[][] }> = [];
      const recorded = store.recordedPrincipals!;
      const totals: string[][][] = [];
      const work: number[] = [];
      store.recordedPrincipals = (rows, totalSince) => {
        const from = recorder.statements.length;
        const found = recorded(rows, totalSince);
        const steps = recorder.statements
          .slice(from)
          .map((statement) =>
            queryPlan(db, statement).filter((step) => /^(SCAN|SEARCH) (activity|princ)/.test(step)),
          )
          .filter((plan) => plan.length > 0);
        if (totalSince !== undefined) totals.push(steps);
        else {
          lookups.push({ rows, found: found.length, steps });
          work.push(...vmSteps(db, recorder.statements.slice(from)).map((done) => done.steps));
        }
        return found;
      };
      await lists(db, store, people.home, true);
      return { lookups, totals, work, turns: entries(db, "activity_turn_lifecycles") };
    };
    const small = await read(1);
    expect(
      small.lookups.map(({ rows }) => rows),
      "EVERY_LIST_LOOKS_UP_ITS_AUDIENCE",
    ).toEqual([
      ...["lifecycles", "lifecycles"],
      ...["rollups", "lifecycles", "rollups", "lifecycles"],
      "rollups",
    ]);
    // A total walks its window anyway, and must refuse a damaged principal in it and no other.
    expect(
      small.totals.map((plans) => plans.map(([first]) => first)),
      "A_TOTAL_READS_ITS_OWN_WINDOW",
    ).toEqual(
      Array(2).fill([
        "SEARCH activity_run_rollups USING INDEX idx_activity_rollups_started (started_at>?)",
      ]),
    );
    for (const step of small.totals.flat(2)) expect(step).toStartWith("SEARCH ");
    const seek = (index: string, terms: string) =>
      `SEARCH ${index.includes("clients") ? "activity_turn_clients" : "activity_run_rollups"} USING COVERING INDEX ${index} (${terms})`;
    const [clients, rollups] = PRINCIPAL_INDEXES as [string, string];
    const kept = seek(rollups, "principal_id=? AND principal_kind>?");
    const live = "SEARCH principals USING INDEX sqlite_autoindex_principals_1 (id=?)";
    // The first principal and each next one; then a seek per principal and kind it has.
    const walk = (index: string) => [seek(index, "principal_id>?"), seek(index, "principal_id>?")];
    for (const { rows, steps } of small.lookups)
      expect(steps, "AUDIENCE_LOOKUP_SEEKS_DISTINCT_PRINCIPALS").toEqual([
        rows === "rollups"
          ? [...walk(rollups), kept, ...walk(clients), live]
          : [...walk(clients), kept, live],
      ]);
    const large = await read(60);
    expect(large.turns, "the history grew").toBeGreaterThan(small.turns);
    expect(large.lookups, "HISTORY_ADDS_NO_LOOKUP").toEqual(small.lookups);
    // Login ids are random, and their order moves a comparison or two.
    expect(large.work.length).toBe(small.work.length);
    large.work.forEach((steps, i) =>
      expect(Math.abs(steps - small.work[i]!), "HISTORY_ADDS_NO_LOOKUP_WORK").toBeLessThan(50),
    );
  });

  test(`${kind}: every Activity list answers as if the audience were read from every row (#6943)`, async () => {
    let people!: ReturnType<typeof voyage>;
    const db = database(kind, PRINCIPAL_MIGRATION, PRINCIPAL_INDEXES, (d) => {
      people = voyage(d, 4);
    });
    const store = createActivityStore(db, { writer: "test" });
    // Each row's own pair, read from all of them: the audience by definition.
    const everyRow = {
      rollups: `SELECT DISTINCT ${ROLLUP_ROW_PRINCIPAL.id} AS principalId, ${ROLLUP_ROW_PRINCIPAL.kind} AS kind
        FROM activity_run_rollups WHERE ${ROLLUP_ROW_PRINCIPAL.id} IS NOT NULL`,
      lifecycles: `SELECT DISTINCT ${LIFECYCLE_ROW_PRINCIPAL.id} AS principalId, ${LIFECYCLE_ROW_PRINCIPAL.kind} AS kind
        FROM activity_turn_lifecycles l JOIN activity_turn_clients k ON k.turn_id = l.turn_id`,
    };
    const reference: ActivityStore = {
      ...store,
      recordedPrincipals: (rows) => db.query(everyRow[rows]).all() as never,
    };
    for (const rows of ["rollups", "lifecycles"] as const) {
      const pairs = store.recordedPrincipals!(rows).map((run) => JSON.stringify(run));
      const missing = reference.recordedPrincipals!(rows).filter(
        (run) => !pairs.includes(JSON.stringify(run)),
      );
      expect(missing, "LOOKUP_COVERS_EVERY_ROWS_PAIR").toEqual([]);
    }
    const readers: Array<[string, Principal]> = [
      ...Object.entries(people),
      ["pruned login", { ...people.home, id: "pruned-login" }],
      ["pruned turns", { ...people.home, id: "pruned-turns" }],
    ];
    for (const [name, reader] of readers)
      for (const ownerRule of [true, false]) {
        const answered = await lists(db, store, reader, ownerRule);
        expect(answered, `SAME_LISTS_${name}_${ownerRule}`).toEqual(
          await lists(db, reference, reader, ownerRule),
        );
        if (name === "home") {
          // Penelope's newer turns fill more than a page, yet take none of it.
          expect(answered.recent.finished, "PAGE_HOLDS_THE_READERS_RUNS").toHaveLength(7);
          expect(answered.firstRuns.lifecycles.length).toBe(3);
          // Five of his turns and, for the host's owner, three of host material, per round.
          const [index] = answered.index as Array<{ lifecycles: unknown[] }>;
          expect(index!.lifecycles.length).toBe(ownerRule ? 32 : 20);
        }
      }
  });
}
