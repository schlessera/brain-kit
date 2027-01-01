/**
 * An Activity page of one reader's turns or runs does not read past anyone
 * else's (#6944, epic #4665), and holds exactly what a walk over the whole
 * history filtered row by row would. Run on a fresh database and on a
 * populated one upgraded through the migration that added the lookups.
 */
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LogRecord, Logger } from "@opentelemetry/api-logs";
import { Hono } from "hono";

import {
  activityViewer,
  visiblePrincipals,
  visibleRows,
  type RunPrincipal,
  type VisiblePrincipals,
} from "../src/activity/audience";
import { runActivityQuery } from "../src/activity/query";
import { runRollupRow } from "../src/activity/rollup-helpers";
import {
  createActivityStore,
  LIFECYCLE_ROW_PRINCIPAL,
  readRollupPage,
  ROLLUP_ROW_PRINCIPAL,
  type RollupPage,
} from "../src/activity/store";
import { createActivityStream } from "../src/activity/stream";
import type { AppEnv } from "../src/app-env";
import { createUiDb } from "../src/db/client";
import { createPrincipal, resolveAmbientPrincipal, type Principal } from "../src/db/principals";
import { skippedRows } from "../src/db/skipped-rows";
import { sameAccount } from "../src/middleware/account-partition";
import { createActivityRoutes } from "../src/routes/activity";
import type { WSContext } from "../src/ws/clients";
import { hostOwnerRule } from "./helpers/activity-viewer";
import { recordStatements } from "./helpers/statement-recorder";
import { vmSteps } from "./helpers/vm-steps";

const MIGRATION = "146_activity_audience_pages.sql";
const LOOKUPS = ["activity_lifecycle_audience", "activity_rollup_audience"] as const;
const KINDS = ["fresh", "upgraded"] as const;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
const schema = (db: Database) =>
  db.query("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();

/** A fresh database holding `fill`, or one that held it before the migration ran. */
function database(
  kind: (typeof KINDS)[number],
  fill: (db: Database) => void,
  integrity = "ok",
): Database {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-audience-pages-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  let db = createUiDb(path);
  if (kind === "upgraded") {
    const triggers = db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'activity_*_audience_*'",
      )
      .all() as Array<{ name: string }>;
    for (const { name } of triggers) db.run(`DROP TRIGGER ${name}`);
    for (const table of LOOKUPS) db.run(`DROP TABLE ${table}`);
    db.query("DELETE FROM _migrations WHERE filename = ?").run(MIGRATION);
    fill(db);
    db.close();
    db = createUiDb(path);
  } else fill(db);
  cleanups.push(() => db.close());
  const fresh = createUiDb(":memory:");
  cleanups.push(() => fresh.close());
  expect(schema(db), "UPGRADE_MATCHES_A_FRESH_SCHEMA").toEqual(schema(fresh));
  expect(db.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: integrity });
  return db;
}

/** The migration's own two backfills, as the statements that derive each lookup's rows. */
const DERIVED = [
  ...readFileSync(new URL(`../migrations/${MIGRATION}`, import.meta.url), "utf8").matchAll(
    /INSERT INTO (\w+) \(([^)]+)\)\s+(SELECT [^;]+ORDER BY [^;]+);/g,
  ),
].map(([, table, columns, select]) => ({ table: table!, columns: columns!, select: select! }));

/** Every lookup row is the one its records give today, in the order they were recorded. */
function expectDerived(db: Database, stage: string) {
  expect(DERIVED.map(({ table }) => table)).toEqual([...LOOKUPS]);
  for (const { table, columns, select } of DERIVED)
    expect(
      db.query(`SELECT ${columns} FROM ${table} ORDER BY position`).values(),
      `LOOKUP_IS_DERIVED_${stage}`,
    ).toEqual(db.query(select).values());
}

const START = Date.UTC(2026, 6, 12, 3);
/** Seeded, so a failure repeats. */
function dice(seed: number) {
  let state = seed;
  const next = (n: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * n);
  };
  return { next, pick: <T>(from: readonly T[]): T => from[next(from.length)]! };
}

const lifecycleRow = (db: Database, id: string, session: string | null, at: number) =>
  db.query("INSERT INTO activity_turn_lifecycles VALUES (?, ?, ?, ?, ?)").run(
    id,
    session,
    at,
    at + 1,
    JSON.stringify({
      version: 1,
      turnId: id,
      lifecycleId: `lifecycle:${id}`,
      sessionId: session,
      acceptedAt: at,
      endedAt: at + 1,
      outcome: "success",
    }),
  );
const clientRow = (db: Database, id: string, principal: string, receipt: string | null = null) =>
  db.query("INSERT INTO activity_turn_clients VALUES (?, ?, ?)").run(id, principal, receipt);
const rollupRow = (
  db: Database,
  id: string,
  at: number,
  row: {
    origin?: string;
    session?: string | null;
    job?: string | null;
    outcome?: string;
    principal?: string | null;
    kept?: string | null;
  },
) =>
  db
    .query(
      `INSERT INTO activity_run_rollups (run_id, origin, name, session_id, job_name, started_at, ended_at,
         outcome, duration_ms, principal_id, principal_kind)
       VALUES (?, ?, 'invoke_agent', ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(
      id,
      row.origin ?? "session",
      row.session ?? null,
      row.job ?? null,
      at,
      at + 1,
      row.outcome ?? "success",
      row.principal ?? null,
      row.kept ?? null,
    );

const SESSIONS = ["ithaca", "pylos", null] as const;
/** Live logins of each kind, and principals whose rows are gone. */
function people(db: Database) {
  const owner = (label: string) =>
    createPrincipal(db, { authMethod: "password", label, ttlSeconds: 86_400 });
  const home = owner("Odysseus at Ithaca");
  const ship = owner("Odysseus on the ship");
  const penelope = resolveAmbientPrincipal(db, "proxy", "penelope", "Penelope");
  const mentor = createPrincipal(db, {
    authMethod: "delegated",
    label: "Mentor",
    createdBy: ship.id,
    ttlSeconds: 86_400,
  });
  return { home, ship, penelope, mentor };
}
const PRUNED = ["pruned-login", "pruned-raft", "scheduler", ""];
const KEPT = [null, "owner", "agent", "ambient", "system"] as const;

/** `count` turns and jobs of every shape, many of them at the same millisecond. */
function fill(db: Database, seed: number, count: number, prefix: string) {
  const { next, pick } = dice(seed);
  const principals = [
    ...(db.query("SELECT id FROM principals").all() as Array<{ id: string }>).map(({ id }) => id),
    ...PRUNED,
  ];
  db.transaction(() => {
    for (let i = 0; i < count; i++) {
      const id = `${prefix}-${next(1_000_000)}-${i}`;
      const at = START + next(count / 6);
      const session = pick(SESSIONS);
      const principal = pick(principals);
      const rolledUp = () =>
        rollupRow(db, id, at + next(2), {
          origin: pick(["session", "cron", "compute"]),
          session,
          job: next(3) === 0 ? pick(["sync", "loom"]) : null,
          outcome: pick(["success", "error"]),
          // Its turn's principal, someone else, or nobody; the kind kept as it may be.
          principal: pick([principal, principal, pick(principals), null]),
          kept: pick(KEPT),
        });
      // A rollup without a turn, and one written before its turn's records.
      const shape = next(8);
      if (shape <= 1) rolledUp();
      if (shape === 0) continue;
      lifecycleRow(db, id, session, at);
      if (shape !== 2) clientRow(db, id, principal, pick([null, '{"receipt":1}', "not a receipt"]));
      if (shape > 3) rolledUp();
    }
  })();
}

/** What a page holds by definition: every readable row judged by its own records, in the walk's order. */
function walked(db: Database, page: RollupPage) {
  const rows = visibleRows(ROLLUP_ROW_PRINCIPAL, page.visible);
  const filters = [rows.sql];
  const params: unknown[] = [...rows.params];
  const add = (sql: string, value: unknown) => {
    if (value === undefined) return;
    filters.push(sql);
    params.push(value);
  };
  add("started_at < ?", page.before);
  add("started_at >= ?", page.since);
  add("origin = ?", page.origin);
  add("job_name = ?", page.job);
  add("session_id = ?", page.session);
  add("outcome = ?", page.outcome);
  if (page.withoutCompute) filters.push("origin != 'compute'");
  for (const id of page.exclude ?? []) add("run_id != ?", id);
  const every = db
    .query(
      `SELECT * FROM activity_run_rollups NOT INDEXED WHERE ${filters.join(" AND ")}
       ORDER BY started_at DESC, rowid`,
    )
    .all(...(params as never[]));
  return runRollupRow.readable(every, () => {}).slice(0, page.limit);
}
function walkedLifecycles(db: Database, visible: VisiblePrincipals, session?: string, limit = 100) {
  const rows = visibleRows(LIFECYCLE_ROW_PRINCIPAL, visible);
  return (
    db
      .query(
        `SELECT l.turn_id AS id FROM activity_turn_lifecycles l NOT INDEXED
         LEFT JOIN activity_turn_clients k ON k.turn_id = l.turn_id
         WHERE ${session === undefined ? "1" : "l.session_id = ?"} AND ${rows.sql} AND typeof(l.record) = 'text'
         ORDER BY l.accepted_at DESC, ${session === undefined ? "l.turn_id" : "l.rowid"} LIMIT ?`,
      )
      .all(...(session === undefined ? [] : [session]), ...rows.params, limit) as Array<{
      id: string;
    }>
  ).map(({ id }) => id);
}

/** Every reader's audience, and some no reader has: a pair no row holds, nobody, everybody. */
function audiences(db: Database): VisiblePrincipals[] {
  const store = createActivityStore(db, { writer: "test" });
  const readers = (db.query("SELECT id FROM principals").all() as Array<{ id: string }>).map(
    ({ id }) => id,
  );
  const of = (sees: (run: RunPrincipal) => boolean, host: boolean) =>
    (["rollups", "lifecycles"] as const).map((rows) =>
      visiblePrincipals(
        { principalId: "nobody", sees: (run) => (run.principalId === null ? host : sees(run)) },
        store,
        rows,
      ),
    );
  return [
    ...[...readers, ...PRUNED].flatMap((id) => of((run) => run.principalId === id, false)),
    ...readers.slice(0, 1).flatMap((id) => of((run) => run.principalId === id, true)),
    ...KEPT.flatMap((kind) => of((run) => run.kind === kind, false)),
    ...of(() => true, true),
    { principals: [], host: true },
    { principals: [], host: false },
    { principals: [], host: true, every: true },
    {
      principals: [
        { principalId: readers[0]!, kind: "system" },
        { principalId: "pruned-login", kind: null },
        { principalId: "pruned-login", kind: null },
        { principalId: "pruned-login", kind: "agent" },
        { principalId: "never", kind: "owner" },
      ],
      host: false,
    },
  ];
}

function expectSamePages(db: Database, stage: string) {
  const store = createActivityStore(db, { writer: "test" });
  const ids = (
    db.query("SELECT run_id FROM activity_run_rollups").all() as Array<{ run_id: string }>
  ).map((row) => row.run_id);
  const mid = START + 20;
  const filters: Array<Partial<RollupPage>> = [
    {},
    { before: mid, withoutCompute: true },
    { since: mid },
    { since: mid, before: mid + 1 },
    { session: "ithaca" },
    { session: "ithaca", before: mid, outcome: "error" },
    { job: "sync", before: mid + 4 },
    { job: "loom", session: "pylos" },
    { origin: "cron", exclude: ids.slice(0, 40), withoutCompute: true },
    { origin: "compute" },
    { session: "nowhere" },
  ];
  let held = 0;
  for (const visible of audiences(db)) {
    for (const filter of filters)
      for (const limit of [1, 7, 200]) {
        const page = { visible, limit, ...filter };
        const read = readRollupPage(db, page, skippedRows());
        expect(read, `SAME_RUNS_${stage}`).toEqual(walked(db, page) as never);
        held += read.length;
      }
    for (const session of [undefined, "ithaca", "nowhere"])
      for (const limit of [1, 7, 100]) {
        const read = store.lifecycles(session, limit, visible);
        expect(
          read.map((record) => record.turnId),
          `SAME_TURNS_${stage}`,
        ).toEqual(walkedLifecycles(db, visible, session, limit));
        for (const record of read)
          expect(record, "SAME_RECORD_AND_RECEIPT").toEqual(store.lifecycle(record.turnId)!);
        held += read.length;
      }
  }
  expect(held, "the pages held rows").toBeGreaterThan(1000);
}

for (const kind of KINDS)
  test(`${kind}: every page holds what a walk over the whole history would, as its records come, change and go (#6944)`, () => {
    let who!: ReturnType<typeof people>;
    const db = database(kind, (d) => {
      who = people(d);
      fill(d, 7, 420, "a");
    });
    expectDerived(db, "FILLED");
    expectSamePages(db, "FILLED");

    fill(db, 11, 60, "b");
    // Each record a page depends on changes, and changes back to nothing.
    const turns = (
      db.query("SELECT turn_id FROM activity_turn_lifecycles").all() as Array<{ turn_id: string }>
    ).map((row) => row.turn_id);
    const each = (sql: string, from: number) => {
      const statement = db.query(sql);
      for (let i = from; i < turns.length; i += 9) statement.run(turns[i]!);
      expectDerived(db, sql.slice(0, 48));
    };
    each(
      "UPDATE activity_turn_lifecycles SET session_id = 'pylos', ended_at = 1 WHERE turn_id = ?",
      0,
    );
    each("UPDATE activity_turn_lifecycles SET accepted_at = accepted_at + 3 WHERE turn_id = ?", 1);
    each("UPDATE activity_turn_clients SET principal_id = 'pruned-raft' WHERE turn_id = ?", 2);
    each("UPDATE activity_run_rollups SET principal_id = NULL WHERE run_id = ?", 3);
    each(
      "UPDATE activity_run_rollups SET principal_kind = 'agent', job_name = 'loom' WHERE run_id = ?",
      4,
    );
    each("UPDATE activity_run_rollups SET run_id = 'moved-' || run_id WHERE run_id = ?", 5);
    each("DELETE FROM activity_run_rollups WHERE run_id = ?", 6);
    each("DELETE FROM activity_turn_clients WHERE turn_id = ?", 7);
    // Its acceptance goes with it.
    each("DELETE FROM activity_turn_lifecycles WHERE turn_id = ?", 8);
    // A login expires: from now on only what its rollups kept places it.
    db.query("DELETE FROM principals WHERE id = ?").run(who.ship.id);
    fill(db, 13, 40, "c");
    expectDerived(db, "CHANGED");
    expectSamePages(db, "CHANGED");
  });

const BLOB = new Uint8Array([0xff, 0x00]);
/** One column of every record a page reads, unreadable or of a value no writer stores. */
const DAMAGE = [
  ["activity_run_rollups", "cost_usd", BLOB],
  ["activity_run_rollups", "started_at", "at dawn"],
  ["activity_run_rollups", "started_at", BLOB],
  ["activity_run_rollups", "session_id", BLOB],
  ["activity_run_rollups", "principal_id", BLOB],
  ["activity_run_rollups", "principal_kind", BLOB],
  ["activity_run_rollups", "principal_kind", "argonaut"],
  ["activity_run_rollups", "run_id", null],
  ["activity_turn_lifecycles", "record", BLOB],
  ["activity_turn_lifecycles", "accepted_at", "at dawn"],
  ["activity_turn_lifecycles", "session_id", BLOB],
  ["activity_turn_clients", "principal_id", BLOB],
] as const;

for (const kind of KINDS)
  test(`${kind}: damaged rows take no place in any page, whoever's they are (#6944)`, () => {
    const db = database(
      kind,
      (d) => {
        people(d);
        fill(d, 17, 420, "a");
        d.exec("PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON");
        for (const [i, [table, column, value]] of DAMAGE.entries()) {
          const hit = d
            .query(`UPDATE ${table} SET ${column} = ${value === null ? `CAST(${column} AS BLOB)` : "?1"}
                  WHERE rowid % 37 = ${i * 3}`)
            .run(...((value === null ? [] : [value]) as never[]));
          expect(hit.changes, `${table}.${column}`).toBeGreaterThan(3);
        }
        // Whole pages of them ahead of everything else, at one moment.
        d.run("UPDATE activity_run_rollups SET started_at = ?, cost_usd = ? WHERE rowid % 3 = 1", [
          START + 500,
          BLOB,
        ]);
        d.run(
          "UPDATE activity_turn_lifecycles SET accepted_at = ?, record = ? WHERE rowid % 3 = 1",
          [START + 500, BLOB],
        );
        d.exec("PRAGMA ignore_check_constraints = OFF");
      },
      "CHECK constraint failed in activity_run_rollups",
    );
    expectDerived(db, "DAMAGED");
    expectSamePages(db, "DAMAGED");
  });

/** What each list of a reader answers, and every statement it ran. */
async function lists(db: Database, reader: Principal, query: string, session?: string) {
  const recorder = recordStatements(db);
  const store = createActivityStore(recorder.db, { writer: "test" });
  const hostOwner = hostOwnerRule(db, "proxy");
  const viewer = activityViewer(reader, (run) => sameAccount(db, run, reader.id), hostOwner);
  const stream = createActivityStream(store);
  const routes = new Hono<AppEnv>()
    .use("*", async (c, next) => {
      c.set("principal", reader);
      await next();
    })
    .route("/", createActivityRoutes({ db: recorder.db, store, hostOwner }));
  const answers: Record<string, string[]> = {};
  const work: Record<string, number> = {};
  const list = async (name: string, read: () => Promise<string[]> | string[]) => {
    const from = recorder.statements.length;
    answers[name] = await read();
    work[name] = vmSteps(
      db,
      recorder.statements.slice(from).filter(({ sql }) => /^\s*(SELECT|WITH)\b/.test(sql)),
    ).reduce((sum, { steps }) => sum + steps, 0);
  };
  const ids = (records: Array<{ runId?: string; turnId?: string }>) =>
    records.map((record) => (record.runId ?? record.turnId)!);
  try {
    await list("reconnect", () => {
      const frames: Array<{ lifecycles?: Array<{ turnId: string }> }> = [];
      const ws = { send: (data: string) => frames.push(JSON.parse(data)) } as unknown as WSContext;
      stream.handleSubscribe(
        ws,
        {
          type: "activity_subscribe",
          ...(session ? { view: "session", sessionId: session } : { view: "index" }),
        },
        reader.id,
        false,
        viewer,
      );
      return ids(frames[0]!.lifecycles ?? []);
    });
    await list("REST", async () => {
      const response = await routes.request(
        `/activity/runs?limit=10${session ? `&session=${session}` : ""}${query}`,
      );
      const body = (await response.json()) as Record<"history" | "lifecycles", never[]>;
      return [...ids(body.history), ...ids(body.lifecycles)];
    });
    await list("recent", () =>
      ids(
        (
          runActivityQuery(
            recorder.db,
            store,
            { scope: "recent", limit: 10, hoursBack: 24 },
            viewer,
          ) as {
            finished: Array<{ runId: string }>;
          }
        ).finished,
      ),
    );
  } finally {
    stream.close();
  }
  return { answers, work };
}

for (const kind of KINDS)
  for (const [own, holds] of [
    [0, "an empty"],
    [4, "a short"],
    [130, "a full"],
  ] as const)
    test(`${kind}: ${holds} page takes the same work however many newer turns others started (#6944)`, async () => {
      const read = async (others: number) => {
        let who!: ReturnType<typeof people>;
        const db = database(kind, (d) => {
          who = people(d);
          const newest = Date.now() - 1000;
          const turn = (
            id: string,
            at: number,
            accepted: string | null,
            rollup: { principal: string | null; kept?: string | null } | null,
            job: string | null = null,
          ) => {
            lifecycleRow(d, id, "ithaca", at);
            if (accepted !== null) clientRow(d, id, accepted);
            if (rollup) rollupRow(d, id, at, { session: "ithaca", job, ...rollup });
          };
          d.transaction(() => {
            // Penelope's, then a newer one of each shape she may not see.
            for (let i = 0; i < own; i++)
              turn(
                `own-${i}`,
                newest - 9_000_000 - i,
                who.penelope.id,
                { principal: i % 2 ? who.penelope.id : null, kept: i % 2 ? "ambient" : null },
                "sync",
              );
            for (let i = 0; i < others; i++) {
              const at = newest - i;
              turn(`home-${i}`, at, who.home.id, { principal: who.home.id, kept: "owner" }, "sync");
              turn(`mentor-${i}`, at, who.mentor.id, { principal: null }, "sync");
              turn(`pruned-${i}`, at, "pruned", { principal: "pruned", kept: "owner" });
              turn(`nobody-${i}`, at, null, { principal: null }, "sync");
              turn(`unrolled-${i}`, at, who.ship.id, null);
            }
          })();
        });
        const penelope = [
          await lists(db, who.penelope, ""),
          await lists(db, who.penelope, "", "ithaca"),
          await lists(db, who.penelope, "&job=sync&status=success&origin=session"),
        ];
        return {
          penelope,
          turns: db.query("SELECT COUNT(*) AS n FROM activity_turn_lifecycles").get(),
        };
      };
      const [few, many] = [await read(3), await read(600)];
      expect(many.turns).not.toEqual(few.turns);
      expect(
        few.penelope.map(({ answers }) => Object.values(answers).map((ids) => ids.length)),
      ).toEqual([
        [Math.min(own, 100), Math.min(own, 10) * 2, Math.min(own, 10)],
        [Math.min(own, 100), Math.min(own, 10) * 2, Math.min(own, 10)],
        [Math.min(own, 100), Math.min(own, 10) * 2, Math.min(own, 10)],
      ]);
      many.penelope.forEach(({ answers, work }, i) => {
        expect(answers).toEqual(few.penelope[i]!.answers);
        // Login ids are random, and their order moves a comparison or two; 2,985 more turns would add thousands.
        for (const [name, steps] of Object.entries(work))
          expect(
            Math.abs(steps - few.penelope[i]!.work[name]!),
            `OTHERS_TURNS_ADD_NO_PAGE_WORK_${name}`,
          ).toBeLessThan(50);
      });
    });

for (const damaged of [0, 3, 25, 1_300])
  test(`a page past ${damaged} damaged rows of its reader holds the ties behind them, whatever others started (#6944)`, () => {
    const read = (others: number) => {
      const db = createUiDb(":memory:");
      cleanups.push(() => db.close());
      const at = (i: number) => START - Math.floor(i / 4);
      db.transaction(() => {
        for (let i = 0; i < others; i++)
          for (const broken of [false, true]) {
            const id = `circe-${broken}-${i}`;
            lifecycleRow(db, id, "ithaca", START + 9 - (i % 3));
            clientRow(db, id, "circe");
            rollupRow(db, id, START + 9 - (i % 3), { session: "ithaca", principal: "circe" });
            if (!broken) continue;
            db.query("UPDATE activity_turn_lifecycles SET record = ? WHERE turn_id = ?").run(
              BLOB,
              id,
            );
            db.query("UPDATE activity_run_rollups SET cost_usd = ? WHERE run_id = ?").run(BLOB, id);
          }
        // Her damaged rows are her newest, and tie with the first readable ones.
        for (let i = 0; i < damaged + 12; i++) {
          const id = `penelope-${String(i).padStart(4, "0")}`;
          const when = i < damaged ? START : at(i - damaged);
          lifecycleRow(db, id, "ithaca", when);
          clientRow(db, id, "penelope");
          rollupRow(db, id, when, { session: "ithaca", principal: "penelope", kept: "owner" });
          if (i >= damaged) continue;
          db.query("UPDATE activity_turn_lifecycles SET record = ? WHERE turn_id = ?").run(
            BLOB,
            id,
          );
          db.query("UPDATE activity_run_rollups SET cost_usd = ? WHERE run_id = ?").run(BLOB, id);
        }
      })();
      const recorder = recordStatements(db);
      const reports: string[] = [];
      const log = {
        emit: (record: LogRecord) => void reports.push(String(record.attributes?.error)),
      };
      const store = createActivityStore(recorder.db, { writer: "test", log: log as Logger });
      const visible: VisiblePrincipals = {
        principals: [{ principalId: "penelope", kind: "owner" }],
        host: false,
      };
      const readable = Array.from(
        { length: 12 },
        (_, i) => `penelope-${String(damaged + i).padStart(4, "0")}`,
      );
      for (const session of [undefined, "ithaca"])
        for (const limit of [1, 5, 12, 50]) {
          const runs = (before?: number) =>
            readRollupPage(
              recorder.db,
              { visible, limit, ...(session ? { session } : {}), ...(before ? { before } : {}) },
              skippedRows(log as Logger),
            ).map((run) => run.run_id);
          expect(runs(), `RUNS_${session}_${limit}`).toEqual(readable.slice(0, limit));
          // Continued from the first moment: the four tied there are not listed again.
          expect(runs(START), `RUNS_BEFORE_${session}_${limit}`).toEqual(
            readable.slice(4, 4 + limit),
          );
        }
      // A turn whose rollup kept its kind, read the same way.
      for (const session of [undefined, "ithaca"])
        for (const limit of [1, 5, 12, 50])
          expect(
            store.lifecycles(session, limit, visible).map((turn) => turn.turnId),
            `TURNS_${session}_${limit}`,
          ).toEqual(readable.slice(0, limit));
      // Only what the reader's own pages met, and each kind of damage once per reporter.
      expect(new Set(reports).size, "REPORTED_DAMAGE").toBe(damaged ? 2 : 0);
      const pages = recorder.statements.filter(({ sql }) => sql.includes("_audience"));
      return vmSteps(db, pages);
    };
    const few = read(2);
    for (const { rows } of few) expect(rows, "PAGES_ARE_BOUNDED").toBeLessThanOrEqual(500);
    // 24 pages; each grows, so a run of 1,300 takes a few statements more, not one per row.
    expect(few.length, "ONE_READ_WHEN_HEALTHY").toBe(damaged ? few.length : 24);
    expect(few.length, "PAGES_GROW").toBeLessThan(24 * 12);
    const many = read(900);
    expect(many.length, "OTHERS_ADD_NO_PAGE").toBe(few.length);
    many.forEach((page, i) => {
      expect(page.rows).toBe(few[i]!.rows);
      expect(
        Math.abs(page.steps - few[i]!.steps),
        "OTHERS_DAMAGED_AND_HEALTHY_ROWS_ADD_NO_WORK",
      ).toBeLessThan(50);
    });
  });

test("a pruned login's page takes the same work however many newer turns it has with a kind its reader may not see (#6944)", () => {
  const steps = (others: number) => {
    const db = createUiDb(":memory:");
    cleanups.push(() => db.close());
    db.transaction(() => {
      for (let i = 0; i < others + 5; i++) {
        const id = `turn-${i}`;
        lifecycleRow(db, id, "ithaca", START - i);
        clientRow(db, id, "pruned-login");
        rollupRow(db, id, START - i, {
          session: "ithaca",
          principal: "pruned-login",
          kept: i < others ? "agent" : "owner",
        });
      }
    })();
    const recorder = recordStatements(db);
    const store = createActivityStore(recorder.db, { writer: "test" });
    const visible: VisiblePrincipals = {
      principals: [{ principalId: "pruned-login", kind: "owner" }],
      host: true,
    };
    for (const session of [undefined, "ithaca"]) {
      expect(store.lifecycles(session, 3, visible)).toHaveLength(3);
      expect(
        readRollupPage(
          recorder.db,
          { visible, limit: 3, ...(session ? { session } : {}) },
          skippedRows(),
        ),
      ).toHaveLength(3);
    }
    return vmSteps(
      db,
      recorder.statements.filter(({ sql }) => sql.includes("_audience")),
    ).map((statement) => statement.steps);
  };
  const few = steps(3);
  expect(few).toHaveLength(4);
  expect(steps(2000), "A_HIDDEN_KIND_ADDS_NO_PAGE_WORK").toEqual(few);
});

test("a page of one chat or one job takes the same work however many newer turns its reader has elsewhere (#6944)", () => {
  const steps = (elsewhere: number) => {
    const db = createUiDb(":memory:");
    cleanups.push(() => db.close());
    db.transaction(() => {
      for (let i = 0; i < elsewhere + 5; i++) {
        const id = `turn-${i}`;
        const here = i >= elsewhere;
        const session = here ? "ithaca" : "pylos";
        lifecycleRow(db, id, session, START - i);
        clientRow(db, id, "pruned-login");
        rollupRow(db, id, START - i, {
          session,
          job: here ? "sync" : "loom",
          principal: "pruned-login",
          kept: "owner",
        });
      }
    })();
    const recorder = recordStatements(db);
    const store = createActivityStore(recorder.db, { writer: "test" });
    const visible: VisiblePrincipals = {
      principals: [{ principalId: "pruned-login", kind: "owner" }],
      host: false,
    };
    expect(store.lifecycles("ithaca", 9, visible)).toHaveLength(5);
    for (const filter of [{ session: "ithaca" }, { job: "sync" }])
      expect(
        readRollupPage(recorder.db, { visible, limit: 9, ...filter }, skippedRows()),
      ).toHaveLength(5);
    return vmSteps(
      db,
      recorder.statements.filter(({ sql }) => sql.includes("_audience")),
    ).map((statement) => statement.steps);
  };
  const few = steps(3);
  expect(few).toHaveLength(3);
  // A seek that ends the index saves a step; 1,997 more turns would add thousands.
  steps(2000).forEach((many, i) =>
    expect(Math.abs(many - few[i]!), "OTHER_CHATS_AND_JOBS_ADD_NO_PAGE_WORK").toBeLessThan(50),
  );
});
