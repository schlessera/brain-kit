/**
 * What the readers of the Activity record do around one damaged row
 * (`docs/decisions/sqlite-row-reads.md`): the real REST routes, the agent's
 * `query_activity`, the live stream with the client's own mirror, and the
 * notification inbox. Odysseus owns the host; Mentor is a delegated agent with
 * an account of its own. A run whose records cannot say whose it is reaches
 * neither of them, and comes back once the row is repaired, with no restart.
 */
import type { Database } from "bun:sqlite";
import type { LogRecord, Logger } from "@opentelemetry/api-logs";
import { afterEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { RowShapeError } from "@schlessera/brain-common/internal/sqlite-rows";
import { serverActivitySnapshotSchema } from "@schlessera/brain-ui-sdk/schemas";
import type { ClientActivitySubscribe } from "@schlessera/brain-ui-sdk/protocol";

import { createActivityStore as createMirror } from "../../ui-react/src/stores/activity-state.js";
import { activityViewer } from "../src/activity/audience";
import { createActivityNotifier } from "../src/activity/notify";
import { runActivityQuery } from "../src/activity/query";
import { createActivityStore } from "../src/activity/store";
import { createActivityStream } from "../src/activity/stream";
import { createTurnLifecycle } from "../src/activity/turn-lifecycle";
import type { AppEnv } from "../src/app-env";
import { createUiDb } from "../src/db/client";
import { createPrincipal, type Principal } from "../src/db/principals";
import { sameAccount } from "../src/middleware/account-partition";
import { createActivityRoutes } from "../src/routes/activity";
import { hostOwnerRule } from "./helpers/activity-viewer";

// Recent, because the reads take a window that ends now.
const NOW = Date.now() - 60_000;
const HOUR = 60 * 60 * 1000;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function setup() {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  // Rows are damaged one at a time here, never by a write the host makes.
  db.exec("PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON");
  const records: LogRecord[] = [];
  const log = { emit: (record: LogRecord) => void records.push(record) } as unknown as Logger;
  const store = createActivityStore(db, { writer: "test", log });
  const odysseus = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3_600,
  });
  const mentor = createPrincipal(db, {
    authMethod: "delegated",
    label: "Mentor",
    createdBy: odysseus.id,
    ttlSeconds: 3_600,
  });
  const hostOwner = hostOwnerRule(db);
  const viewer = (principal: Principal) =>
    activityViewer(principal, (run) => sameAccount(db, run, principal.id), hostOwner);
  const routes = createActivityRoutes({ db, store, hostOwner, log });
  const get = async (principal: Principal, path: string) => {
    const response = await new Hono<AppEnv>()
      .use("*", async (c, next) => {
        c.set("principal", principal);
        await next();
      })
      .route("/", routes)
      .request(path);
    return { status: response.status, body: (await response.json()) as any };
  };
  const query = (
    principal: Principal,
    scope: "recent" | "rollups" | "running" | "run",
    hoursBack = 1,
    runId?: string,
  ) =>
    runActivityQuery(
      db,
      store,
      { scope, hoursBack, runId },
      viewer(principal),
      undefined,
      log,
    ) as unknown as Record<string, any>;
  const warned = () =>
    records.some((record) => record.body === "damaged stored row left out") ? "reported" : "silent";
  return { db, store, log, records, odysseus, mentor, viewer, get, query, warned };
}
type World = ReturnType<typeof setup>;

function start(
  world: World,
  runId: string,
  over: { by?: Principal; session?: string; at?: number } = {},
) {
  world.store.startSpan({
    spanId: `${runId}:root`,
    runId,
    name: "invoke_agent",
    kind: "turn",
    origin: "session",
    sessionId: over.session ?? "ithaca",
    ...(over.by ? { principalId: over.by.id } : {}),
    startedAt: over.at ?? NOW,
  });
}
function step(world: World, runId: string, name = "loom") {
  const spanId = `${runId}:${name}`;
  world.store.startSpan({
    spanId,
    runId,
    parentSpanId: `${runId}:root`,
    name: `execute_tool ${name}`,
    kind: "tool",
    origin: "session",
    startedAt: NOW,
  });
  world.store.appendEvent(spanId, "tool_input", { thread: name });
}
function finish(world: World, runId: string) {
  world.store.endSpan(`${runId}:root`, { outcome: "success", endedAt: NOW + 1_000 });
  world.store.rollupRun(runId);
}
/** Damages one column and returns what puts it back. */
function damage(db: Database, table: string, column: string, where: string, ...ids: string[]) {
  const [row] = db.query(`SELECT ${column} AS value FROM ${table} WHERE ${where}`).all(...ids) as {
    value: string | number | null;
  }[];
  expect(row, "THE_ROW_IS_THERE").toBeDefined();
  // As a blob: SQLite keeps it in a column of any type.
  const set = db.query(`UPDATE ${table} SET ${column} = ? WHERE ${where}`);
  expect(set.run(new Uint8Array([0xff, 0x00]), ...ids).changes).toBeGreaterThan(0);
  return () => void set.run(row!.value, ...ids);
}
const ids = (runs: { runId: string }[]) => runs.map((run) => run.runId).sort();

describe("a run whose principal cannot be read", () => {
  const cases = {
    "the rollup's principal": (world: World) => {
      start(world, "circe", { by: world.mentor });
      finish(world, "circe");
      return damage(world.db, "activity_run_rollups", "principal_id", "run_id = 'circe'");
    },
    "the kind the rollup kept for a pruned principal": (world: World) => {
      start(world, "circe", { by: world.mentor });
      finish(world, "circe");
      world.db
        .query("UPDATE activity_run_rollups SET principal_id = 'pruned' WHERE run_id = 'circe'")
        .run();
      return damage(world.db, "activity_run_rollups", "principal_kind", "run_id = 'circe'");
    },
    "the principal its turn was accepted for": (world: World) => {
      createTurnLifecycle(
        world.store,
        "circe",
        "ithaca",
        NOW,
        () => {},
        () => NOW,
        world.mentor.id,
      );
      start(world, "circe");
      finish(world, "circe");
      return damage(world.db, "activity_turn_clients", "principal_id", "turn_id = 'circe'");
    },
  };

  test.each(Object.keys(cases) as (keyof typeof cases)[])(
    "%s: the lists keep every other run and the totals refuse",
    async (name) => {
      const world = setup();
      const { odysseus, mentor, get, query, warned } = world;
      start(world, "aeolus", { by: odysseus });
      finish(world, "aeolus");
      start(world, "athena", { by: mentor });
      finish(world, "athena");
      const repair = cases[name](world);

      for (const [reader, own] of [
        [odysseus, ["aeolus"]],
        [mentor, ["athena"]],
      ] as const) {
        expect(ids(query(reader, "recent").finished), "RECENT_KEEPS_THE_OTHERS").toEqual([...own]);
        const listed = await get(reader, "/activity/runs");
        expect(listed.status, "HISTORY_ANSWERS").toBe(200);
        expect(ids(listed.body.history), "HISTORY_KEEPS_THE_OTHERS").toEqual([...own]);
        expect(JSON.stringify(listed.body)).not.toContain("circe");
        // It may be this reader's, so no total of its window is complete.
        expect(() => query(reader, "rollups"), "TOTAL_REFUSES").toThrow(RowShapeError);
        const totals = await get(reader, "/activity/rollups");
        expect(totals.status, "REST_TOTAL_REFUSES").toBe(500);
        expect(JSON.stringify(totals.body)).not.toContain("circe");
      }
      expect(warned()).toBe("reported");

      repair();
      expect(query(odysseus, "rollups").runs).toBe(1);
      if (name.startsWith("the kind")) return;
      expect(ids(query(mentor, "recent").finished), "REPAIRED_RUN_LISTED").toEqual([
        "athena",
        "circe",
      ]);
      expect(ids((await get(mentor, "/activity/runs")).body.history)).toEqual(["athena", "circe"]);
      expect(query(mentor, "rollups").runs).toBe(2);
      expect(ids((await get(odysseus, "/activity/runs")).body.history)).toEqual(["aeolus"]);
    },
  );

  /** What each single-run read answers `reader` for `runId`, with the id itself blanked. */
  async function answers(world: World, reader: Principal, runId: string) {
    const client = connect(world, reader);
    client.subscribe({ view: "run", runId });
    let agent: unknown;
    try {
      agent = world.query(reader, "run", 1, runId);
    } catch (error) {
      agent = { threw: String(error) };
    }
    const told = {
      rest: await world.get(reader, `/activity/runs/${runId}`),
      payloads: await world.get(reader, `/activity/runs/${runId}?include=payloads`),
      agent,
      stream: client.frames,
    };
    return JSON.parse(JSON.stringify(told).replaceAll(runId, "RUN"));
  }
  const unknown = {
    rest: { status: 404, body: { error: "Unknown run" } },
    payloads: { status: 404, body: { error: "Unknown run" } },
    agent: { error: "unknown run RUN" },
    stream: [
      {
        type: "activity_snapshot",
        view: "run",
        runId: "RUN",
        highWaterSeq: {},
        lifecycles: [],
        spans: [],
        events: [],
      },
    ],
  };

  test.each(Object.keys(cases) as (keyof typeof cases)[])(
    "%s: asked for by its id, it is a run that never existed, to its own account too",
    async (name) => {
      const world = setup();
      const { odysseus, mentor, records } = world;
      const repair = cases[name](world);
      // Its root names Mentor or nobody; what cannot be read decides alone.
      world.db.query("DELETE FROM activity_events").run();
      world.db.query("DELETE FROM activity_spans").run();
      for (const reader of [odysseus, mentor]) {
        expect(await answers(world, reader, "nobody"), "NEVER_EXISTED").toEqual(unknown);
        expect(await answers(world, reader, "circe"), "UNPLACED_IS_UNKNOWN").toEqual(unknown);
      }
      // The operator reads which run and column; the stored value stays out.
      const reports = records.filter((record) => record.body === "damaged stored row left out");
      expect(reports.length).toBeGreaterThan(0);
      for (const report of reports) {
        expect(report.attributes).toMatchObject({ "error.type": "ROW_SHAPE" });
        expect(String(report.attributes!["run.id"])).toContain("circe");
        expect(String(report.attributes!.error)).toContain("blob");
        expect(JSON.stringify(report)).not.toContain(mentor.id);
      }

      repair();
      if (name.startsWith("the kind")) return;
      const own = await answers(world, mentor, "circe");
      expect(own.rest.status, "REPAIRED_RUN_READ").toBe(200);
      expect(own.agent.error).toBeUndefined();
      expect(await answers(world, odysseus, "circe"), "STILL_ANOTHER_ACCOUNTS").toEqual(unknown);
    },
  );

  test("any failure to tell whose it is answers the same, and is logged by its class", async () => {
    const world = setup();
    const { db, store, odysseus, records } = world;
    start(world, "circe", { by: odysseus });
    finish(world, "circe");
    const read = store.runPrincipal!;
    store.runPrincipal = (runId) => {
      if (runId === "circe") throw new Error("disk image malformed near circe's loom");
      return read.call(store, runId);
    };
    expect(await answers(world, odysseus, "circe"), "UNREADABLE_IS_UNKNOWN").toEqual(unknown);
    const said = records.filter((record) => record.attributes?.["run.id"] === "circe");
    expect(said.map((record) => record.attributes!["error.class"])).toContain("Error");
    expect(JSON.stringify(said)).not.toContain("loom");
    store.runPrincipal = read;
    expect((await answers(world, odysseus, "circe")).rest.status).toBe(200);
    // Whose it is was read: what fails after that is still an error.
    damage(db, "activity_spans", "input_tokens", "span_id = 'circe:root'");
    const seen = connect(world, odysseus);
    seen.subscribe({ view: "run", runId: "circe" });
    expect(seen.frames, "VISIBLE_RUN_REFUSES_ON_THE_STREAM").toEqual([]);
    expect((await world.get(odysseus, "/activity/runs/circe")).status, "VISIBLE_RUN_REFUSES").toBe(
      500,
    );
    expect(() => world.query(odysseus, "run", 1, "circe")).toThrow(RowShapeError);
    // And to another account it is still unknown, damaged or not.
    expect(await answers(world, world.mentor, "circe")).toEqual(unknown);
  });

  test("a run that is read keeps its answer when only its lifecycle cannot be placed", async () => {
    const world = setup();
    const { db, store, odysseus, mentor } = world;
    createTurnLifecycle(
      store,
      "circe",
      "ithaca",
      NOW,
      () => {},
      () => NOW,
      odysseus.id,
    ).finish("success");
    start(world, "circe", { by: odysseus });
    finish(world, "circe");
    const repair = damage(db, "activity_turn_clients", "principal_id", "turn_id = 'circe'");
    const read = await answers(world, odysseus, "circe");
    expect(read.rest.status, "RUN_WITHOUT_ITS_LIFECYCLE").toBe(200);
    expect(read.rest.body.spans).toHaveLength(1);
    expect(read.rest.body.lifecycle).toBeUndefined();
    expect(read.agent.spans).toHaveLength(1);
    expect(read.stream).toHaveLength(1);
    expect([read.stream[0].spans.length, read.stream[0].lifecycles]).toEqual([1, []]);
    expect(await answers(world, mentor, "circe")).toEqual(unknown);
    repair();
    const whole = await answers(world, odysseus, "circe");
    expect(whole.rest.body.lifecycle.outcome).toBe("success");
    expect(whole.stream[0].lifecycles).toHaveLength(1);
    // Placed again, a lifecycle that cannot be read is that run's own error.
    damage(db, "activity_turn_lifecycles", "record", "turn_id = 'circe'");
    expect((await world.get(odysseus, "/activity/runs/circe")).status).toBe(500);
    expect((await world.get(mentor, "/activity/runs/circe")).status).toBe(404);
  });

  test("a total of a window it is not in still answers", async () => {
    const world = setup();
    start(world, "aeolus", { by: world.odysseus });
    finish(world, "aeolus");
    start(world, "circe", { by: world.odysseus, at: NOW - 48 * HOUR });
    finish(world, "circe");
    damage(world.db, "activity_run_rollups", "principal_id", "run_id = 'circe'");
    expect(world.query(world.odysseus, "rollups").runs, "OTHER_WINDOW_COUNTED").toBe(1);
    expect(() => world.query(world.odysseus, "rollups", 72)).toThrow(RowShapeError);
    const day = await world.get(world.odysseus, "/activity/rollups?days=1");
    expect(day.body.days?.[0]?.runs).toBe(1);
    expect((await world.get(world.odysseus, "/activity/rollups?days=7")).status).toBe(500);
  });

  test("the running lists, the lifecycles and the live stream go on without it", async () => {
    const world = setup();
    const { db, store, odysseus, mentor, get, query } = world;
    const reader = connect(world, odysseus);
    reader.subscribe({ view: "index", spansOnly: true });
    for (const [run, by] of [
      ["circe", mentor],
      ["aeolus", odysseus],
    ] as const) {
      createTurnLifecycle(
        store,
        run,
        "ithaca",
        NOW,
        () => {},
        () => NOW,
        by.id,
      );
      // The root names nobody, so the run is its turn's.
      start(world, run);
    }
    const repair = damage(db, "activity_turn_clients", "principal_id", "turn_id = 'circe'");

    // The damaged run's changes come first in the one batch.
    reader.stream.pump();
    expect(Object.keys(reader.mirror.getState().spans), "PUMP_REACHES_THE_NEXT_RUN").toEqual([
      "aeolus",
    ]);
    expect(Object.keys(reader.mirror.getState().lifecycles)).toEqual(["aeolus"]);
    for (const view of [
      { view: "index" },
      { view: "index", spansOnly: true },
      { view: "session", sessionId: "ithaca" },
    ] as const) {
      const fresh = connect(world, odysseus);
      fresh.subscribe(view);
      expect(fresh.frames, "SNAPSHOT_SENT").toHaveLength(1);
      expect(Object.keys(fresh.frames[0].highWaterSeq).sort()).toEqual([
        "aeolus",
        "lifecycle:aeolus",
      ]);
    }
    expect(ids(query(odysseus, "running").running)).toEqual(["aeolus"]);
    expect(query(mentor, "running").running, "NOT_SHOWN_TO_ANYONE").toEqual([]);
    const listed = await get(odysseus, "/activity/runs");
    expect(listed.status).toBe(200);
    expect(ids(listed.body.live)).toEqual(["aeolus"]);
    expect(listed.body.lifecycles.map((l: { turnId: string }) => l.turnId)).toEqual(["aeolus"]);

    repair();
    expect(ids(query(mentor, "running").running)).toEqual(["circe"]);
    const back = connect(world, mentor);
    back.subscribe({ view: "session", sessionId: "ithaca" });
    expect(Object.keys(back.mirror.getState().spans)).toEqual(["circe"]);
  });
});

test("REST history leaves out a damaged rollup and a damaged lifecycle takes only itself", async () => {
  const world = setup();
  const { db, store, odysseus, get } = world;
  for (const run of ["aeolus", "calypso", "circe", "scylla"]) {
    createTurnLifecycle(
      store,
      run,
      "ithaca",
      NOW,
      () => {},
      () => NOW,
      odysseus.id,
    ).finish("success");
    start(world, run, { by: odysseus });
    finish(world, run);
  }
  const repair = damage(db, "activity_run_rollups", "cost_usd", "run_id = 'circe'");
  damage(db, "activity_turn_lifecycles", "record", "turn_id = 'scylla'");
  damage(db, "activity_turn_clients", "principal_id", "turn_id = 'calypso'");
  const listed = await get(odysseus, "/activity/runs");
  expect(listed.status).toBe(200);
  expect(ids(listed.body.history)).toEqual(["aeolus", "calypso", "scylla"]);
  const lifecycle = Object.fromEntries(
    listed.body.history.map((run: any) => [run.runId, run.lifecycle?.outcome]),
  );
  expect(lifecycle).toEqual({ aeolus: "success", calypso: undefined, scylla: undefined });
  expect((await get(odysseus, "/activity/runs/circe")).status).toBe(500);
  expect((await get(odysseus, "/activity/rollups")).status).toBe(500);
  repair();
  expect((await get(odysseus, "/activity/runs/circe")).status).toBe(200);
  expect((await get(odysseus, "/activity/rollups")).body.days[0].runs).toBe(4);
});

/** A client: its frames, and the mirror the PWA keeps of them. */
function connect(world: World, principal: Principal) {
  const stream = createActivityStream(world.store, world.log);
  const mirror = createMirror({ api: {} } as Parameters<typeof createMirror>[0]);
  const frames: any[] = [];
  const ws = {
    send(text: string) {
      const frame = JSON.parse(text);
      frames.push(frame);
      if (frame.type === "activity_snapshot")
        mirror.getState().applySnapshot(serverActivitySnapshotSchema.parse(frame));
      else mirror.getState().applyDelta(frame);
    },
  };
  cleanups.push(() => {
    mirror.dispose();
    stream.close();
  });
  const subscribe = (view: Omit<ClientActivitySubscribe, "type">) =>
    stream.handleSubscribe(
      ws,
      { type: "activity_subscribe", ...view },
      principal.id,
      false,
      world.viewer(principal),
    );
  /** The runs the client shows as going on. */
  const running = () =>
    Object.entries(mirror.getState().spans)
      .filter(([run, spans]) => spans[`${run}:root`] && !spans[`${run}:root`]!.outcome)
      .map(([run]) => run)
      .sort();
  const spansOf = (run: string) => Object.keys(mirror.getState().spans[run] ?? {}).sort();
  return { stream, mirror, frames, subscribe, running, spansOf };
}

describe("a snapshot of many runs with one damaged", () => {
  const views = {
    "index with steps": { view: "index", spansOnly: true },
    session: { view: "session", sessionId: "ithaca" },
  } as const;
  const damaged = {
    step: ["activity_spans", "input_tokens", "span_id = 'circe:loom'"],
    root: ["activity_spans", "input_tokens", "span_id = 'circe:root'"],
    "root's session": ["activity_spans", "session_id", "span_id = 'circe:root'"],
  } as const;
  const cases = Object.keys(views).flatMap((view) =>
    Object.keys(damaged).map(
      (column) => [view, column] as [keyof typeof views, keyof typeof damaged],
    ),
  );

  test.each(cases)("%s, the %s damaged", (view, column) => {
    const world = setup();
    const { store, db, odysseus, mentor } = world;
    for (const run of ["aeolus", "circe", "scylla"]) {
      start(world, run, { by: odysseus });
      step(world, run);
    }
    const holder = connect(world, odysseus);
    holder.subscribe(views[view]);
    expect(holder.running()).toEqual(["aeolus", "circe", "scylla"]);

    const [table, field, where] = damaged[column];
    const repair = damage(db, table, field, where);
    for (const run of ["aeolus", "circe"]) step(world, run, "raft");
    const fresh = connect(world, odysseus);
    fresh.subscribe(views[view]);
    expect(fresh.frames, "SNAPSHOT_SENT").toHaveLength(1);
    for (const [run, steps] of [
      ["aeolus", ["loom", "raft"]],
      ["scylla", ["loom"]],
    ] as const) {
      // Whole, with the floor its rows are complete to.
      expect(fresh.spansOf(run), "OTHER_RUN_WHOLE").toEqual(
        [...steps.map((name) => `${run}:${name}`), `${run}:root`].sort(),
      );
      expect(fresh.frames[0].highWaterSeq[run]).toBe(store.runHighWaterSeq(run));
      if (view === "session")
        expect(
          fresh.frames[0].events.filter((e: any) => e.spanId.startsWith(run)),
          "OTHER_RUN_EVENTS_WHOLE",
        ).toHaveLength(steps.length);
    }
    // None of its rows, and no claim to any.
    expect(fresh.spansOf("circe")).toEqual([]);
    expect(fresh.frames[0].highWaterSeq.circe, "NAMED_AT_FLOOR_ZERO").toBe(0);
    // A client that reconnects does not take it for a finished run.
    holder.subscribe(views[view]);
    expect(holder.running(), "HELD_RUN_KEPT").toEqual(["aeolus", "circe", "scylla"]);
    // Another account is not told of it.
    const other = connect(world, mentor);
    other.subscribe(views[view]);
    expect(other.frames[0].highWaterSeq).toEqual({});

    repair();
    fresh.subscribe(views[view]);
    expect(fresh.running()).toEqual(["aeolus", "circe", "scylla"]);
    expect(fresh.spansOf("circe"), "REPAIRED_RUN_WHOLE").toEqual([
      "circe:loom",
      "circe:raft",
      "circe:root",
    ]);
    expect(fresh.frames.at(-1).highWaterSeq.circe).toBe(store.runHighWaterSeq("circe"));
  });

  test("more damaged changes than a batch holds stop no other change, and a snapshot recovers them", () => {
    const world = setup();
    const { store, db, odysseus } = world;
    for (const run of ["circe", "aeolus"]) start(world, run, { by: odysseus });
    const view = { view: "session", sessionId: "ithaca" } as const;
    const client = connect(world, odysseus);
    client.subscribe(view);
    const held = client.frames.length;

    // Changes of every kind behind 250 damaged spans and 250 damaged events; a batch is 200.
    db.transaction(() => {
      for (let n = 0; n < 250; n++) step(world, "circe", `thread-${n}`);
    })();
    db.query("UPDATE activity_spans SET input_tokens = ? WHERE span_id LIKE 'circe:thread-%'").run(
      new Uint8Array([0xff]),
    );
    db.query("UPDATE activity_events SET ts = ? WHERE span_id LIKE 'circe:thread-%'").run(
      new Uint8Array([0xff]),
    );
    step(world, "aeolus");
    createTurnLifecycle(
      store,
      "scylla",
      "ithaca",
      NOW,
      () => {},
      () => NOW,
      odysseus.id,
    );
    step(world, "aeolus", "raft");

    // A client that asks before the feed caught up is owed every change after its floor.
    const early = connect(world, odysseus);
    early.subscribe({ view: "index", spansOnly: true });
    client.stream.pump();
    const sent = client.frames.slice(held).filter((frame) => frame.type === "activity_delta");
    expect(
      sent.map((frame) => frame.span?.spanId ?? frame.event?.spanId ?? frame.runId),
      "EVERY_OTHER_CHANGE_IN_ORDER",
    ).toEqual(["aeolus:loom", "aeolus:loom", "lifecycle:scylla", "aeolus:raft", "aeolus:raft"]);
    const seqs = sent.filter((frame) => frame.runId === "aeolus").map((frame) => frame.seq);
    expect(seqs, "NO_GAP_IN_ANOTHER_RUN").toEqual([2, 3, 4, 5]);
    expect(client.spansOf("aeolus")).toEqual(["aeolus:loom", "aeolus:raft", "aeolus:root"]);
    expect(client.spansOf("circe"), "AS_LAST_SEEN").toEqual(["circe:root"]);
    early.stream.pump();
    expect(early.spansOf("aeolus")).toEqual(["aeolus:loom", "aeolus:raft", "aeolus:root"]);

    db.query("UPDATE activity_spans SET input_tokens = NULL WHERE run_id = 'circe'").run();
    db.query("UPDATE activity_events SET ts = ?").run(NOW);
    // A later change of the run arrives alone; what was missed comes with a snapshot.
    step(world, "circe", "last");
    client.stream.pump();
    expect(client.spansOf("circe")).toEqual(["circe:last", "circe:root"]);
    for (const reader of [client, connect(world, odysseus)]) {
      reader.subscribe(view);
      expect(reader.spansOf("circe"), "SNAPSHOT_RECOVERS_ALL").toHaveLength(252);
      expect(reader.spansOf("aeolus")).toHaveLength(3);
      const floors = reader.frames.findLast((frame) => !frame.append).highWaterSeq;
      for (const run of ["circe", "aeolus"]) expect(floors[run]).toBe(store.runHighWaterSeq(run));
    }
  });

  test("a damaged change is stepped over, and the client's next snapshot has it", () => {
    const world = setup();
    const { store, db, odysseus } = world;
    for (const run of ["circe", "aeolus"]) start(world, run, { by: odysseus });
    const client = connect(world, odysseus);
    client.subscribe({ view: "index", spansOnly: true });
    for (const run of ["circe", "aeolus"]) step(world, run);
    const repair = damage(db, "activity_spans", "input_tokens", "span_id = 'circe:loom'");
    client.stream.pump();
    // The feed goes on for the other run, and the damaged one is not ended.
    expect(client.spansOf("aeolus"), "FEED_GOES_ON").toEqual(["aeolus:loom", "aeolus:root"]);
    expect(client.spansOf("circe")).toEqual(["circe:root"]);
    expect(client.running(), "NOT_TAKEN_FOR_ENDED").toEqual(["aeolus", "circe"]);

    repair();
    client.subscribe({ view: "index", spansOnly: true });
    expect(client.spansOf("circe"), "MISSED_CHANGE_CAUGHT_UP").toEqual([
      "circe:loom",
      "circe:root",
    ]);
    expect(client.frames.at(-1).highWaterSeq.circe).toBe(store.runHighWaterSeq("circe"));
  });
});

/**
 * A run's floor is an aggregate over all its changes. SQLite sorts a blob after
 * every number, so MIN(seq) passes over a damaged value beside a readable one.
 */
describe("a snapshot of many runs where one run's sequence is damaged", () => {
  const views = {
    index: { view: "index" },
    "index with steps": { view: "index", spansOnly: true },
    session: { view: "session", sessionId: "ithaca" },
  } as const;
  const names = Object.keys(views) as (keyof typeof views)[];
  const RUNS = ["aeolus", "circe", "scylla"];
  /** Damages the sequence of the run's named changes; returns the repair. */
  const damageSeqs = (db: Database, run: string, ...seqs: number[]) => {
    const repairs = seqs.map((seq) => {
      const { id } = db
        .query("SELECT change_id AS id FROM activity_changes WHERE run_id = ? AND seq = ?")
        .get(run, seq) as { id: number };
      return damage(db, "activity_changes", "seq", "change_id = ?", String(id));
    });
    return () => repairs.forEach((repair) => repair());
  };
  const turn = (world: World, run: string, by = world.odysseus) =>
    createTurnLifecycle(
      world.store,
      run,
      "ithaca",
      NOW,
      () => {},
      () => NOW,
      by.id,
    );
  const reported = (world: World, run: string) =>
    world.records
      .filter((record) => record.attributes?.["run.id"] === run)
      .map((record) => String(record.attributes!.error));
  const open = (world: World) => {
    for (const run of RUNS) {
      start(world, run, { by: world.odysseus });
      step(world, run);
    }
  };
  const steps = (view: keyof typeof views, run: string, ...more: string[]) =>
    view === "index" ? [`${run}:root`] : [...more, "loom", "root"].map((s) => `${run}:${s}`).sort();

  // The run holds changes 1 to 3 already read; these are written after.
  const pending = { "the only pending one": [4], "one among readable ones": [5] } as const;
  const cases = names.flatMap((view) =>
    (Object.keys(pending) as (keyof typeof pending)[]).map((which) => [view, which] as const),
  );

  test.each(cases)("%s: a change still pending, %s", (view, which) => {
    const world = setup();
    const { store, db, odysseus, mentor } = world;
    open(world);
    const holder = connect(world, odysseus);
    const fresh = connect(world, odysseus);
    const other = connect(world, mentor);
    holder.subscribe(views[view]);
    const held = structuredClone(holder.mirror.getState().spans.circe!);

    // No feed has passed these changes: the streams share no cursor.
    if (which === "the only pending one") store.appendEvent("circe:loom", "tool_output", {});
    else step(world, "circe", "raft");
    if (which !== "the only pending one") store.appendEvent("circe:raft", "tool_output", {});
    step(world, "aeolus", "raft");
    const repair = damageSeqs(db, "circe", ...pending[which]);
    fresh.subscribe(views[view]);
    expect(fresh.frames, "SNAPSHOT_SENT").toHaveLength(1);
    expect(fresh.frames[0].highWaterSeq, "FLOORS").toEqual({
      // An index floor stays below what its feed has still to send.
      aeolus: view === "session" ? 5 : 3,
      circe: 0,
      scylla: 3,
    });
    expect(fresh.spansOf("aeolus"), "OTHER_RUN_WHOLE").toEqual(steps(view, "aeolus", "raft"));
    expect(fresh.spansOf("scylla")).toEqual(steps(view, "scylla"));
    expect(fresh.spansOf("circe"), "NO_PART_OF_IT").toEqual([]);

    holder.subscribe(views[view]);
    const now = holder.mirror.getState();
    expect(holder.running(), "HELD_RUN_KEPT").toEqual(RUNS);
    expect(now.spans.circe, "HELD_CONTENT_KEPT").toEqual(held);
    expect(now.highWater.circe, "FLOOR_NOT_ADVANCED").toBe(3);
    other.subscribe(views[view]);
    expect(other.frames[0].highWaterSeq, "ANOTHER_ACCOUNT_NOT_TOLD").toEqual({});

    const said = reported(world, "circe");
    expect(said.length).toBeGreaterThan(0);
    for (const error of said) expect(error).toContain("must be a number, but it is a blob");

    repair();
    for (const reader of [fresh, holder]) {
      reader.subscribe(views[view]);
      expect(reader.spansOf("circe"), "REPAIRED_RUN_WHOLE").toEqual(
        which === "the only pending one" ? steps(view, "circe") : steps(view, "circe", "raft"),
      );
      // An index floor waits for what the feed has still to send.
      reader.stream.pump();
      reader.subscribe(views[view]);
      expect(reader.mirror.getState().highWater.circe, "CAUGHT_UP").toBe(
        store.runHighWaterSeq("circe"),
      );
    }
  });

  // Of the changes written after the run was read: 4 the step, 5 its event, 6 another.
  const racing = {
    "none readable": [4, 5, 6],
    "the first damaged": [4],
    "one between readable ones": [5],
    "the last damaged": [6],
    "none damaged": [],
  } as const;
  test.each(
    (["index", "index with steps"] as const).flatMap((view) =>
      (Object.keys(racing) as (keyof typeof racing)[]).map((which) => [view, which] as const),
    ),
  )("%s: changes that land after the run was read, %s", (view, which) => {
    const world = setup();
    const { store, db, odysseus } = world;
    open(world);
    const holder = connect(world, odysseus);
    const fresh = connect(world, odysseus);
    holder.subscribe(views[view]);
    const read = store.snapshotRun;
    let repair = () => {};
    store.snapshotRun = (...args) => {
      const snap = read(...args);
      if (args[0] === "circe") {
        store.snapshotRun = read;
        for (const run of ["aeolus", "circe"]) {
          step(world, run, "raft");
          store.appendEvent(`${run}:raft`, "tool_output", {});
        }
        repair = damageSeqs(db, "circe", ...racing[which]);
      }
      return snap;
    };
    fresh.subscribe(views[view]);
    expect(store.snapshotRun, "RACED").toBe(read);
    const whole = which === "none damaged";
    expect(fresh.frames, "SNAPSHOT_SENT").toHaveLength(1);
    expect(fresh.frames[0].highWaterSeq, "FLOORS").toEqual({
      aeolus: 3,
      circe: whole ? 3 : 0,
      scylla: 3,
    });
    expect(fresh.spansOf("circe"), "ALL_OR_NONE_OF_IT").toEqual(whole ? steps(view, "circe") : []);
    expect(fresh.spansOf("scylla")).toEqual(steps(view, "scylla"));
    expect(
      fresh.frames[0].spans.some((span: any) => span.runId === "aeolus"),
      "OTHER_RACING_RUN_KEPT",
    ).toBe(true);
    // The feed brings the other run up to date, whatever became of this one.
    fresh.stream.pump();
    expect(fresh.spansOf("aeolus")).toEqual(
      ["aeolus:loom", "aeolus:raft", "aeolus:root"].slice(view === "index" ? 1 : 0),
    );

    holder.subscribe(views[view]);
    expect(holder.running(), "HELD_RUN_KEPT").toEqual(RUNS);
    repair();
    fresh.stream.pump();
    fresh.subscribe(views[view]);
    expect(fresh.frames.at(-1).highWaterSeq.circe, "CAUGHT_UP").toBe(6);
    for (const span of steps(view, "circe", "raft"))
      expect(fresh.spansOf("circe"), "REPAIRED_RUN_WHOLE").toContain(span);
  });

  const stores = {
    "one read for all": () => {},
    "a pair for each": (store: World["store"]) => void (store.snapshotLifecycles = undefined),
    "two reads for each": (store: World["store"]) =>
      void Object.assign(store, { snapshotLifecycles: undefined, lifecycleSnapshot: undefined }),
  };
  test.each(
    names.flatMap((view) =>
      (Object.keys(stores) as (keyof typeof stores)[]).flatMap((store) =>
        (["its only change", "one of two"] as const).map((which) => [view, store, which] as const),
      ),
    ),
  )("%s, lifecycles from %s: %s damaged", async (view, reads, which) => {
    const world = setup();
    const { store, db, odysseus, mentor, get } = world;
    stores[reads](store);
    const turns = Object.fromEntries(RUNS.map((run) => [run, turn(world, run)]));
    open(world);
    const holder = connect(world, odysseus);
    holder.subscribe(views[view]);
    const kept = structuredClone(holder.mirror.getState().lifecycles.circe!);
    expect(kept.outcome).toBeNull();
    turns.aeolus!.finish("success");
    if (which === "one of two") turns.circe!.finish("success");
    const repair = damageSeqs(db, "lifecycle:circe", 1);

    const fresh = connect(world, odysseus);
    fresh.subscribe(views[view]);
    expect(fresh.frames, "SNAPSHOT_SENT").toHaveLength(1);
    expect(fresh.frames[0].highWaterSeq, "FLOORS").toEqual({
      aeolus: 3,
      circe: 3,
      scylla: 3,
      "lifecycle:aeolus": 2,
      "lifecycle:circe": 0,
      "lifecycle:scylla": 1,
    });
    const lifecycles = fresh.mirror.getState().lifecycles;
    expect(Object.keys(lifecycles).sort(), "OTHER_LIFECYCLES").toEqual(["aeolus", "scylla"]);
    expect(lifecycles.aeolus!.outcome).toBe("success");
    // Its run is another record, and whole.
    for (const run of RUNS) expect(fresh.spansOf(run)).toEqual(steps(view, run));

    holder.subscribe(views[view]);
    const now = holder.mirror.getState();
    expect(now.lifecycles.circe, "HELD_LIFECYCLE_KEPT").toEqual(kept);
    expect(now.highWater["lifecycle:circe"], "FLOOR_NOT_ADVANCED").toBe(1);
    expect(now.lifecycles.aeolus!.outcome).toBe("success");
    const other = connect(world, mentor);
    other.subscribe(views[view]);
    expect(other.frames[0], "ANOTHER_ACCOUNT_NOT_TOLD").toMatchObject({
      highWaterSeq: {},
      lifecycles: [],
    });
    expect(reported(world, "lifecycle:circe").join()).toContain(
      "must be a number, but it is a blob",
    );

    // Asked for alone, it is complete or an error, and to another account unknown.
    const one = connect(world, odysseus);
    one.subscribe({ view: "run", runId: "circe" });
    expect(one.frames, "ONE_RUN_REFUSES").toEqual([]);
    expect((await get(odysseus, "/activity/runs/circe")).status).toBe(500);
    expect((await get(mentor, "/activity/runs/circe")).status).toBe(404);
    expect((await get(odysseus, "/activity/runs/aeolus")).status).toBe(200);

    repair();
    for (const reader of [fresh, holder]) {
      reader.subscribe(views[view]);
      const state = reader.mirror.getState();
      expect(state.lifecycles.circe!.outcome, "REPAIRED_LIFECYCLE").toBe(
        which === "one of two" ? "success" : null,
      );
      expect(state.highWater["lifecycle:circe"]).toBe(which === "one of two" ? 2 : 1);
    }
    expect((await get(odysseus, "/activity/runs/circe")).status).toBe(200);
  });

  test("a damaged lifecycle of another account is not named, even by a store that does not filter", () => {
    const world = setup();
    const { store, db, odysseus, mentor } = world;
    turn(world, "circe", mentor);
    turn(world, "aeolus");
    damageSeqs(db, "lifecycle:circe", 1);
    const read = store.snapshotLifecycles!;
    store.snapshotLifecycles = (scope, damaged) => read({ ...scope, visible: undefined }, damaged);
    for (const [reader, floors] of [
      [odysseus, { "lifecycle:aeolus": 1 }],
      [mentor, { "lifecycle:circe": 0 }],
    ] as const)
      for (const view of names) {
        const client = connect(world, reader);
        client.subscribe(views[view]);
        expect(client.frames[0]?.highWaterSeq, "ONLY_TO_ITS_OWN_ACCOUNT").toEqual(floors);
      }
  });

  test("a caller that cannot name the damaged run gets an error, not the others", () => {
    const world = setup();
    const { store, db } = world;
    for (const run of RUNS) turn(world, run).finish("success");
    open(world);
    const through = store.latestChangeCursor();
    expect(store.pendingChangeFloors!(0, through, RUNS)).toEqual({
      aeolus: 1,
      circe: 1,
      scylla: 1,
    });
    // Beside readable ones on both sides, where the lowest is a good number.
    const repair = damageSeqs(db, "circe", 2);
    expect(() => store.pendingChangeFloors!(0, through, RUNS), "MIN_HIDES_IT").toThrow(
      RowShapeError,
    );
    expect(store.pendingChangeFloors!(0, through, ["aeolus"])).toEqual({ aeolus: 1 });
    expect(() => store.runHighWaterSeq("circe")).toThrow(RowShapeError);
    repair();
    damageSeqs(db, "lifecycle:circe", 1);
    expect(() => store.snapshotLifecycles!({})).toThrow(RowShapeError);
    expect(() => store.snapshotLifecycles!({ turnId: "circe" })).toThrow(RowShapeError);
    expect(store.snapshotLifecycles!({ turnId: "aeolus" }).highWaterSeq).toEqual({
      "lifecycle:aeolus": 2,
    });
  });
});

describe("notifications the inbox leaves out as damaged", () => {
  function notices() {
    const world = setup();
    const { db, store, log } = world;
    const notifier = createActivityNotifier({ db, store, isWatched: () => false, log });
    for (const run of ["aeolus", "circe"]) {
      start(world, run, { by: world.odysseus, session: run });
      store.endSpan(`${run}:root`, { outcome: "error", endedAt: NOW + 1_000 });
    }
    notifier.tick(NOW + 2_000);
    expect(ids(notifier.inbox())).toEqual(["aeolus", "circe"]);
    return { ...world, notifier };
  }

  test.each(["title", "tag", "kind", "updated_at", "failures"])(
    "a damaged %s survives acknowledge-all and pruning until it is repaired",
    (column) => {
      const { db, notifier } = notices();
      const repair = damage(db, "notification_intents", column, "run_id = 'circe'");
      expect(ids(notifier.inbox())).toEqual(["aeolus"]);
      expect(notifier.acknowledgeAll(), "ONLY_THE_SHOWN_ONE").toBe(1);
      expect(notifier.inbox()).toEqual([]);
      // Everything acknowledged is old enough to go.
      expect(notifier.pruneAcknowledged(-HOUR)).toBe(1);
      repair();
      expect(ids(notifier.inbox()), "UNSEEN_NOTICE_KEPT").toEqual(["circe"]);
      expect(notifier.acknowledgeAll()).toBe(1);
    },
  );

  test("an owner rule that cannot be read refuses before a damaged row is read, and the next request leaves only that row out (#5972)", async () => {
    const world = notices();
    const { db, store, log, records, notifier, odysseus, mentor } = world;
    store.rollupRun("aeolus");
    store.rollupRun("circe");
    const repairs = [
      damage(db, "notification_intents", "title", "run_id = 'circe'"),
      damage(db, "activity_run_rollups", "duration_ms", "run_id = 'circe'"),
    ];
    let unreadable = true;
    const rule = hostOwnerRule(db);
    const routes = createActivityRoutes({
      db,
      store,
      notifier,
      log,
      hostOwner: (principal) => {
        if (unreadable) throw new RowShapeError("principal", "kind", "text", "a blob");
        return rule(principal);
      },
    });
    /** Checks the status before it decodes: an error answer need not be JSON. */
    const ask = async (principal: Principal, method: string, path: string, status: number) => {
      const response = await new Hono<AppEnv>()
        .use("*", async (c, next) => {
          c.set("principal", principal);
          await next();
        })
        .route("/", routes)
        .request(path, { method });
      expect(response.status, `${method}_${path}_ANSWERS_${status}`).toBe(status);
      return { status: response.status, body: (await response.json()) as any };
    };
    const refused = { status: 403, body: { error: "Owner access required" } };
    const OWNER_ONLY = [
      ["GET", "/activity/inbox"],
      ["POST", "/activity/inbox/ack-all"],
      ["POST", "/activity/inbox/1/ack"],
      ["GET", "/activity/stats"],
      ["GET", "/activity/turn-timings/summary"],
      ["POST", "/activity/digest/generate"],
      ["GET", "/activity/digest"],
      ["POST", "/activity/digest/dismiss"],
    ] as const;
    records.length = 0;
    for (const [method, path] of OWNER_ONLY)
      expect(await ask(odysseus, method, path, 403), `UNREADABLE_OWNER_${method}_${path}`).toEqual(
        refused,
      );
    expect(
      records.map((record) => [
        record.attributes?.["error.class"],
        record.attributes?.["url.path"],
      ]),
      "ONLY_THE_OWNER_RULE_IS_LOGGED",
    ).toEqual(OWNER_ONLY.map(([, path]) => ["RowShapeError", path]));

    unreadable = false;
    records.length = 0;
    const inbox = await ask(odysseus, "GET", "/activity/inbox", 200);
    expect([inbox.status, ids(inbox.body.intents)], "INBOX_GOES_ON").toEqual([200, ["aeolus"]]);
    const runs = await ask(odysseus, "GET", "/activity/runs", 200);
    expect([runs.status, ids(runs.body.history)], "RUNS_GO_ON").toEqual([200, ["aeolus"]]);
    expect(
      records.map((record) => record.body),
      "EACH_DAMAGED_ROW_REPORTED",
    ).toEqual(["damaged stored row left out", "damaged stored row left out"]);
    expect(await ask(mentor, "GET", "/activity/inbox", 403), "NEVER_ANOTHER_ACCOUNTS").toEqual(
      refused,
    );
    expect((await ask(odysseus, "POST", "/activity/inbox/ack-all", 200)).body).toEqual({
      acknowledged: 1,
    });

    for (const repair of repairs) repair();
    expect(ids((await ask(odysseus, "GET", "/activity/inbox", 200)).body.intents)).toEqual([
      "circe",
    ]);
    expect(ids((await ask(odysseus, "GET", "/activity/runs", 200)).body.history).sort()).toEqual([
      "aeolus",
      "circe",
    ]);
  });

  test("a notice whose identifier cannot be read is not acknowledged", () => {
    const { db, notifier } = notices();
    // The key column holds only integers, so a table that lost its key stands in for one that does not.
    db.exec(`CREATE TABLE copy AS SELECT * FROM notification_intents;
      DROP TABLE notification_intents; ALTER TABLE copy RENAME TO notification_intents;`);
    const repair = damage(db, "notification_intents", "id", "run_id = 'circe'");
    expect(notifier.acknowledgeAll(), "UNREADABLE_ID_NOT_ACKNOWLEDGED").toBe(1);
    expect(notifier.pruneAcknowledged(-HOUR)).toBe(1);
    repair();
    expect(ids(notifier.inbox())).toEqual(["circe"]);
  });

  test("a dismissed job item whose end cannot be read is not pruned as resolved", () => {
    const { db, notifier } = notices();
    db.query("UPDATE notification_intents SET first_failed_at = 1 WHERE run_id = 'circe'").run();
    expect(notifier.acknowledgeAll()).toBe(2);
    const repair = damage(db, "notification_intents", "resolved_at", "run_id = 'circe'");
    expect(notifier.pruneAcknowledged(-HOUR), "OPEN_ITEM_KEPT").toBe(1);
    repair();
    db.query("UPDATE notification_intents SET resolved_at = 2").run();
    expect(notifier.pruneAcknowledged(-HOUR)).toBe(1);
  });
});
