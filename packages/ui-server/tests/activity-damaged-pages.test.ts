/**
 * A list with a limit counts only the rows it shows
 * (`docs/decisions/sqlite-row-reads.md`): any number of damaged or hidden rows
 * ahead of the readable ones costs a longer read, never the readable ones. A
 * damaged row stays where it is until it is repaired, so a limit that counted
 * it would hold back the same good rows on every read. Penelope's host.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogRecord, Logger } from "@opentelemetry/api-logs";
import { Hono } from "hono";

import { activityViewer } from "../src/activity/audience";
import {
  GOOGLE_SPAN_PRUNE_BATCH,
  GOOGLE_SPAN_RETENTION_MS,
  GOOGLE_TOOL_SPAN_NAMES,
} from "../src/activity/google-spans";
import { createActivityNotifier } from "../src/activity/notify";
import { createPushSender } from "../src/activity/push-sender";
import { runActivityQuery } from "../src/activity/query";
import { createActivityStore } from "../src/activity/store";
import { createTurnLifecycle } from "../src/activity/turn-lifecycle";
import type { AppEnv } from "../src/app-env";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import { sameAccount } from "../src/middleware/account-partition";
import { createActivityRoutes } from "../src/routes/activity";
import { hostOwnerRule } from "./helpers/activity-viewer";

const NOW = Date.now() - 60_000;
const DAY = 24 * 60 * 60 * 1000;
const BLOB = new Uint8Array([0xff, 0x00]);
/** More than any page these lists read at once. */
const MANY = 1_200;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup(path = ":memory:", emit: (record: LogRecord) => void = () => {}) {
  const db = createUiDb(path);
  cleanups.push(() => db.close());
  const records: LogRecord[] = [];
  const log = {
    emit(record: LogRecord) {
      records.push(record);
      emit(record);
    },
  } as unknown as Logger;
  const store = createActivityStore(db, { writer: "test", log });
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Penelope",
    ttlSeconds: 3_600,
  });
  const notifier = createActivityNotifier({ db, store, isWatched: () => false, log });
  const damageReports = () =>
    records.filter((record) => record.body === "damaged stored row left out");
  return { db, log, store, owner, notifier, damageReports };
}
type World = ReturnType<typeof setup>;

/** One notice; `at` is its creation. A damaged one lost its title. */
function notice(
  { db }: World,
  tag: string,
  at: number,
  over: { damaged?: boolean; firstFailedAt?: number } = {},
) {
  db.query(
    `INSERT INTO notification_intents (run_id, kind, tag, title, body, created_at, updated_at, first_failed_at)
     VALUES (?1, 'failure', ?1, ?2, 'the loom stopped', ?3, ?3, ?4)`,
  ).run(tag, over.damaged ? BLOB : `about ${tag}`, at, over.firstFailedAt ?? null);
}
/** `count` rows written as one transaction. */
function many({ db }: World, count: number, write: (index: number) => void) {
  db.transaction(() => {
    for (let index = 0; index < count; index++) write(index);
  })();
}
const tags = (intents: { tag: string }[]) => intents.map((intent) => intent.tag);

/** Counts what `read` runs on `db`: statements that name `table`, and the rows of the largest result. */
function measured<T>({ db }: World, table: string, read: () => T) {
  const original = db.query;
  let statements = 0;
  let largest = 0;
  db.query = ((sql: string) => {
    const statement = original.call(db, sql);
    if (!sql.includes(table)) return statement;
    return new Proxy(statement, {
      get(target, key) {
        const value = Reflect.get(target, key, target) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const result: unknown = Reflect.apply(value, target, args);
          statements++;
          if (Array.isArray(result)) largest = Math.max(largest, result.length);
          return result;
        };
      },
    });
  }) as typeof db.query;
  try {
    return { value: read(), statements, largest };
  } finally {
    db.query = original;
  }
}

describe("notices behind damaged ones", () => {
  test("the push queue delivers them, oldest first, however many are ahead", async () => {
    const world = setup();
    many(world, 25, (n) => notice(world, `charybdis-${n}`, NOW + n, { damaged: true }));
    for (const [n, tag] of ["sail", "oar", "mast"].entries()) notice(world, tag, NOW + 100 + n);
    expect(tags(world.notifier.pending()), "PENDING_PAST_THE_DAMAGE").toEqual([
      "sail",
      "oar",
      "mast",
    ]);
    expect(tags(world.notifier.pending(1)), "PENDING_ONE").toEqual(["sail"]);
    expect(world.notifier.pending(0)).toEqual([]);

    const sent: string[] = [];
    const sender = createPushSender(world.db, {
      send: async (_sub, payload) => void sent.push(JSON.parse(payload).title),
    });
    sender.subscribe(
      {
        endpoint: "https://push.example.test/ithaca",
        keys: { p256dh: "p".repeat(20), auth: "a".repeat(10) },
      },
      world.owner.id,
    );
    await sender.deliverPending(world.notifier);
    expect(sent, "PUSHED_PAST_THE_DAMAGE").toEqual(["about sail", "about oar", "about mast"]);
    expect(world.notifier.pending()).toEqual([]);
    // Said once, not once per row and read.
    expect(world.damageReports()).toHaveLength(1);

    // Repaired, the damaged ones are still waiting, in their own order.
    world.db
      .query("UPDATE notification_intents SET title = 'about it' WHERE status = 'pending'")
      .run();
    expect(tags(world.notifier.pending(2))).toEqual(["charybdis-0", "charybdis-1"]);
  });

  test("the inbox shows them, newest first, however many are ahead", () => {
    const world = setup();
    notice(world, "sail", NOW);
    notice(world, "oar", NOW + 1);
    many(world, 60, (n) => notice(world, `scylla-${n}`, NOW + 100 + n, { damaged: true }));
    expect(tags(world.notifier.inbox()), "INBOX_PAST_THE_DAMAGE").toEqual(["oar", "sail"]);
    expect(tags(world.notifier.inbox(1)), "INBOX_ONE").toEqual(["oar"]);
  });

  test("notices of one moment keep one order at every limit, damaged ones between them", () => {
    const world = setup();
    many(world, 90, (n) => notice(world, `wave-${n}`, NOW, { damaged: n % 3 !== 2 }));
    const whole = Array.from({ length: 30 }, (_, n) => `wave-${n * 3 + 2}`);
    for (const limit of [1, 2, 7, 20, 29, 30, 50]) {
      expect(tags(world.notifier.pending(limit)), `PENDING_TIES_${limit}`).toEqual(
        whole.slice(0, limit),
      );
      // The newer row first (#6883).
      expect(tags(world.notifier.inbox(limit)), `INBOX_TIES_${limit}`).toEqual(
        whole.toReversed().slice(0, limit),
      );
    }
  });

  test("missed jobs the check no longer confirms are passed over with the damaged ones, on one check", () => {
    const world = setup();
    const { db, notifier } = world;
    // Emitted three days ago, never run: every due time since is missed.
    db.query(
      "INSERT INTO cron_expected_jobs (job_name, schedule, time_zone, emitted_at) VALUES ('watch', '0 * * * *', 'UTC', ?)",
    ).run(Date.now() - 3 * DAY);
    notifier.tick();
    const raised = db
      .query("SELECT first_failed_at AS at FROM notification_intents WHERE tag = 'missed:watch'")
      .get() as { at: number };
    db.query("DELETE FROM notification_intents").run();

    // Ahead of every shown one: hidden missed items and damaged rows in turns.
    many(world, 120, (n) =>
      n % 2
        ? notice(world, `missed:ghost-${n}`, NOW, { firstFailedAt: 1 })
        : notice(world, `lotus-${n}`, NOW, { damaged: true }),
    );
    notice(world, "sail", NOW);
    notice(world, "missed:watch", NOW, { firstFailedAt: raised.at });
    many(world, 60, (n) => notice(world, `missed:shade-${n}`, NOW, { firstFailedAt: 1 }));
    notice(world, "oar", NOW);

    for (const list of ["pending", "inbox"] as const) {
      const shown = measured(world, "cron_expected_jobs", () => tags(notifier[list]()));
      // Equal times: pushed oldest first, listed newer row first (#6883).
      const tied = ["sail", "missed:watch", "oar"];
      const ordered = list === "pending" ? tied : tied.toReversed();
      expect(shown.value, `SHOWN_${list}`).toEqual(ordered);
      expect(shown.statements, `ONE_CHECK_${list}`).toBe(1);
      // Everything it needed came before any missed item was decided on.
      expect(tags(notifier[list](1)), `ONE_${list}`).toEqual(ordered.slice(0, 1));
    }
    db.query("DELETE FROM notification_intents WHERE substr(tag, 1, 7) = 'missed:'").run();
    const plain = measured(world, "cron_expected_jobs", () => tags(notifier.pending()));
    expect(plain.value).toEqual(["sail", "oar"]);
    expect(plain.statements, "NO_CHECK_WITHOUT_A_MISSED_ITEM").toBe(0);
  });

  test("a long damaged run is read in pages, and a full page stops the read", () => {
    const world = setup();
    many(world, MANY, (n) => notice(world, `foam-${n}`, NOW, { damaged: true }));
    many(world, MANY, (n) => notice(world, `gull-${n}`, NOW + 1));
    const shown = measured(world, "notification_intents", () => tags(world.notifier.pending(3)));
    expect(shown.value, "PAST_A_LONG_RUN").toEqual(["gull-0", "gull-1", "gull-2"]);
    expect(shown.largest, "PAGES_ARE_BOUNDED").toBeLessThanOrEqual(500);
    expect(shown.statements, "PAGES_GROW").toBeLessThan(15);

    world.db.query("DELETE FROM notification_intents WHERE typeof(title) = 'blob'").run();
    const healthy = measured(world, "notification_intents", () => world.notifier.pending(3));
    expect([healthy.statements, healthy.largest], "ONE_SMALL_READ_WHEN_HEALTHY").toEqual([1, 3]);
  });

  test("rows another connection removes meanwhile shift nothing out of the page", () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-damaged-pages-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "ui.db");
    let other: ReturnType<typeof createUiDb> | undefined;
    const world = setup(path, () => {
      // The first damaged row is reported between two pages.
      other?.query("DELETE FROM notification_intents WHERE typeof(title) = 'blob'").run();
      other = undefined;
    });
    many(world, 30, (n) => notice(world, `foam-${n}`, NOW, { damaged: true }));
    many(world, 30, (n) => notice(world, `gull-${n}`, NOW + 1));
    const second = createUiDb(path);
    cleanups.push(() => second.close());
    other = second;
    expect(tags(world.notifier.pending(3)), "ONE_SNAPSHOT").toEqual(["gull-0", "gull-1", "gull-2"]);
    expect(other, "REMOVED_MEANWHILE").toBeUndefined();
  });
});

describe("runs behind damaged ones", () => {
  function reader(world: World) {
    const { db, store, owner, log } = world;
    const hostOwner = hostOwnerRule(db);
    const viewer = activityViewer(owner, (run) => sameAccount(db, run, owner.id), hostOwner);
    const app = new Hono<AppEnv>()
      .use("*", async (c, next) => {
        c.set("principal", owner);
        await next();
      })
      .route("/", createActivityRoutes({ db, store, hostOwner, log }));
    return {
      recent: (limit: number) =>
        (
          runActivityQuery(
            db,
            store,
            { scope: "recent", limit },
            viewer,
            undefined,
            log,
          ) as unknown as {
            finished: { runId: string }[];
          }
        ).finished.map((run) => run.runId),
      runs: async (query: string) => {
        const response = await app.request(`/activity/runs?${query}`);
        expect(response.status).toBe(200);
        return (await response.json()) as {
          history: { runId: string }[];
          lifecycles: { turnId: string }[];
        };
      },
    };
  }
  function rollup({ db, owner }: World, runId: string, at: number, damaged = false) {
    db.query(
      `INSERT INTO activity_run_rollups (run_id, origin, name, session_id, started_at, ended_at, outcome, cost_usd, principal_id)
       VALUES (?, 'session', 'invoke_agent', 'ithaca', ?, ?, 'success', ?, ?)`,
    ).run(runId, at, at + 1, damaged ? BLOB : 0, owner.id);
  }

  test("recent runs and the history list them, newest first and ties in one order", async () => {
    const world = setup();
    many(world, 90, (n) => rollup(world, `foam-${n}`, NOW + 1, true));
    many(world, 30, (n) => rollup(world, `raft-${n}`, NOW, n % 3 !== 2));
    const whole = Array.from({ length: 10 }, (_, n) => `raft-${n * 3 + 2}`);
    const { recent, runs } = reader(world);
    for (const limit of [1, 3, 10, 50]) {
      expect(recent(limit), `RECENT_${limit}`).toEqual(whole.slice(0, limit));
      for (const scope of ["", "&session=ithaca"])
        expect(
          (await runs(`limit=${limit}${scope}`)).history.map((run) => run.runId),
          `HISTORY_${limit}${scope}`,
        ).toEqual(whole.slice(0, limit));
    }
  });

  test("the lifecycle list, too, for one chat and for all", async () => {
    const world = setup();
    many(world, 90, (n) => {
      const damaged = n < 60;
      const turn = `turn-${String(n).padStart(2, "0")}`;
      createTurnLifecycle(
        world.store,
        turn,
        "ithaca",
        damaged ? NOW + 1 : NOW,
        () => {},
        () => NOW,
        world.owner.id,
      );
      if (damaged)
        world.db
          .query("UPDATE activity_turn_lifecycles SET record = ? WHERE turn_id = ?")
          .run(BLOB, turn);
    });
    const whole = Array.from({ length: 30 }, (_, n) => `turn-${60 + n}`);
    const { runs } = reader(world);
    for (const limit of [1, 7, 50])
      for (const scope of ["", "&session=ithaca"])
        expect(
          (await runs(`limit=${limit}${scope}`)).lifecycles.map((turn) => turn.turnId),
          `LIFECYCLES_${limit}${scope}`,
        ).toEqual(whole.slice(0, limit));
  });

  test("retention reaches them", () => {
    const world = setup();
    const { db, store } = world;
    const old = NOW - 90 * DAY;
    many(world, 120, (n) => rollup(world, `foam-${n}`, old));
    // The key itself: what the pass needs of a row to prune it.
    db.query("UPDATE activity_run_rollups SET run_id = CAST(run_id AS BLOB)").run();
    rollup(world, "raft", old + 1_000);
    const policy = {
      now: NOW,
      digestFloorAt: NOW,
      detailRetentionMs: DAY,
      hardCeilingMs: 365 * DAY,
    };
    expect(store.prune(policy).runsPruned, "PRUNED_PAST_THE_DAMAGE").toBe(1);
    expect(store.prune(policy).runsPruned).toBe(0);
    expect(
      db
        .query("SELECT detail_pruned AS pruned FROM activity_run_rollups WHERE run_id = 'raft'")
        .get(),
    ).toEqual({ pruned: 1 });
  });

  test("and runs that never got a rollup, in what the batch has left (#5924)", () => {
    const world = setup();
    const { db, store } = world;
    const insert = db.query(
      `INSERT INTO activity_spans (span_id, run_id, parent_span_id, name, kind, origin, started_at, ended_at, outcome, writer)
       VALUES (?, ?, 'gone', 'Native stage deletion', 'tool', 'session', ?, ?, 'error', 'test')`,
    );
    const old = NOW - 90 * DAY;
    many(world, 120, (n) => rollup(world, `foam-${n}`, old));
    db.query("UPDATE activity_run_rollups SET run_id = CAST(run_id AS BLOB)").run();
    rollup(world, "raft", old);
    // Two that can be pruned, and more damaged ones than a batch holds.
    for (const run of ["stage-argo", "stage-troy"]) insert.run(`${run}:1`, run, old, old + 1);
    many(world, 120, (n) => insert.run(`wreck-${n}:1`, `wreck-${n}`, old, old + 1));
    db.query(
      "UPDATE activity_spans SET run_id = CAST(run_id AS BLOB) WHERE span_id GLOB 'wreck-*'",
    ).run();
    const policy = {
      now: NOW,
      digestFloorAt: NOW,
      detailRetentionMs: DAY,
      hardCeilingMs: 365 * DAY,
    };
    const left = () =>
      db
        .query("SELECT run_id AS id FROM activity_spans WHERE typeof(run_id) = 'text' ORDER BY 1")
        .all()
        .map((row) => (row as { id: string }).id);
    expect(store.prune({ ...policy, batch: 2 }), "ROLLED_UP_RUN_FIRST").toEqual({
      runsPruned: 2,
      spansDeleted: 1,
    });
    expect(left(), "ONE_PLACE_LEFT").toEqual(["stage-troy"]);
    expect(store.prune({ ...policy, batch: 2 })).toEqual({ runsPruned: 1, spansDeleted: 1 });
    expect(left()).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM activity_spans").get(), "DAMAGED_RUNS_KEPT").toEqual(
      {
        n: 120,
      },
    );
    expect(
      world.damageReports().map((record) => record.attributes?.error),
      "EACH_DAMAGE_REPORTED_ONCE",
    ).toEqual([
      'The rollup row\'s column "run_id" must be text, but it is a blob.',
      'The run without a rollup row\'s column "run_id" must be text, but it is a blob.',
    ]);
  });

  test("so does the shorter retention of Google tool spans", () => {
    const world = setup();
    const { db, store } = world;
    const insert = db.query(
      `INSERT INTO activity_spans (span_id, run_id, parent_span_id, name, kind, origin, started_at, ended_at, outcome, writer)
       VALUES (?, 'raft', 'raft:root', ?, 'tool', 'session', ?, ?, 'success', 'test')`,
    );
    const old = NOW - GOOGLE_SPAN_RETENTION_MS - DAY;
    const name = GOOGLE_TOOL_SPAN_NAMES[0]!;
    many(world, GOOGLE_SPAN_PRUNE_BATCH + 5, (n) =>
      insert.run(new TextEncoder().encode(`foam-${n}`), name, old, old),
    );
    insert.run("letter", name, old, old);
    const pruned = store.prune({
      now: NOW,
      digestFloorAt: 0,
      detailRetentionMs: 365 * DAY,
      hardCeilingMs: 365 * DAY,
    });
    expect(pruned.spansDeleted, "GOOGLE_SPAN_PRUNED_PAST_THE_DAMAGE").toBe(1);
    expect(db.query("SELECT 1 FROM activity_spans WHERE span_id = 'letter'").get()).toBeNull();
  });
});
