/**
 * A run's Activity record belongs to the run's account (#5933), by the rule a
 * turn's live frames already follow (#4594): the run's own principal, and every
 * login the host's account rule puts in its account. Odysseus signs in on the
 * ship and again at Ithaca, one owner account on two devices. Penelope reaches
 * the host as a proxy user and Mentor as a delegated agent: each is its own
 * account. A run nobody started (a scheduled job, host maintenance) is host
 * material and reaches the host's owner only, by the rule the Google tools
 * use (`googlePrincipalKind`): an owner login in every auth mode and the
 * operator under `none` and `tailscale`, never a proxy user or an agent. The
 * fixture's auth mode is `proxy` unless a test names another.
 *
 * The stream is driven through real `WsHost` connections (`createWsHandlers`)
 * and the REST reads through the routes with the request's principal set as
 * the auth guard sets it, so what a socket or a request received is what
 * production sends it.
 */
import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";

import { until } from "../../../tests/helpers/until";
import { generateActivityDigest } from "../src/activity/digest";
import { createActivityNotifier } from "../src/activity/notify";
import { activityViewer } from "../src/activity/audience";
import { createActivityStore, type ActivityStore } from "../src/activity/store";
import { createActivityStream } from "../src/activity/stream";
import { createTurnLifecycle } from "../src/activity/turn-lifecycle";
import { createStaticBackendRegistry } from "../src/agent/backend";
import type { AppEnv } from "../src/app-env";
import { scheduledJobsPrincipal, startCronSpan } from "../src/cron/activity";
import { createUiDb } from "../src/db/client";
import { getSetting } from "../src/db/settings";
import { createPrincipal, resolveAmbientPrincipal, type Principal } from "../src/db/principals";
import { sameAccount } from "../src/middleware/account-partition";
import type { AuthMode } from "../src/middleware/auth";
import { createActivityRoutes } from "../src/routes/activity";
import type { WSContext } from "../src/ws/clients";
import { createWsHandlers } from "../src/ws/connection";
import { WsHost } from "../src/ws/host";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { hostOwnerRule } from "./helpers/activity-viewer";
import { makeFakeBackend, resultFrame } from "./helpers/fake-backend";
import { hostBrain } from "./helpers/host-brain";

const SESSION = "ithaca-voyage";

type Frame = Record<string, any>;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * One host under `authMode`, whose owner is the principal its owner rule
 * admits; `ownerRule: false` builds its WebSocket host without that rule.
 */
function fixture(authMode: AuthMode = "proxy", { ownerRule = true } = {}) {
  const db = createUiDb(":memory:");
  const hostOwner = hostOwnerRule(db, authMode);
  const ship = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus on the ship",
    ttlSeconds: 3600,
  });
  const home = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus at Ithaca",
    ttlSeconds: 3600,
  });
  const mentor = createPrincipal(db, {
    authMethod: "delegated",
    label: "Mentor",
    createdBy: ship.id,
    ttlSeconds: 3600,
  });
  const penelope = resolveAmbientPrincipal(db, "proxy", "penelope", "Penelope");
  const store = createActivityStore(db, { writer: "server-test" });
  const stream = createActivityStream(store);
  /** Each started turn stops here, open, until the test lets it finish. */
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const backend = makeFakeBackend({
    id: "fake",
    async startTurn({ bridge }: StartTurnRequest) {
      bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
      bridge.emit({ type: "tool_use_start", toolUseId: "t1", toolName: "Read" });
      await released;
      bridge.emit({ type: "tool_result", toolUseId: "t1", output: "the suitors", isError: false });
      bridge.emit(
        resultFrame(SESSION, { costUsd: 0.05, usage: { inputTokens: 100, outputTokens: 20 } }),
      );
    },
  });
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog: createSessionCatalog(() => db),
    activity: { store, stream },
    // The host's owner, as `createApp` passes it (#5933).
    ...(ownerRule ? { googleOwner: hostOwner } : {}),
  });
  cleanups.push(() => db.close());
  cleanups.push(() => stream.close());
  cleanups.push(() => host.close());

  const device = async (principal: Principal) => {
    const frames: Frame[] = [];
    const ws = {
      send: (data: string) => frames.push(JSON.parse(data) as Frame),
      close: () => {},
      readyState: 1,
    } as unknown as WSContext;
    const handlers = createWsHandlers(host, principal);
    await handlers.onOpen(undefined as never, ws);
    const send = (frame: Record<string, unknown>) =>
      handlers.onMessage({ data: JSON.stringify(frame) } as MessageEvent, ws);
    const activity = () =>
      frames.filter((f) => f.type === "activity_snapshot" || f.type === "activity_delta");
    const snapshots = () => frames.filter((f) => f.type === "activity_snapshot");
    const deltas = () => frames.filter((f) => f.type === "activity_delta");
    const subscribe = async (sub: Record<string, unknown>) => {
      const before = snapshots().length;
      await send({ type: "activity_subscribe", ...sub });
      await until(() => snapshots().length > before, "the subscription's snapshot");
      return snapshots().at(-1)!;
    };
    return { frames, send, activity, snapshots, deltas, subscribe };
  };

  /** The REST routes as the auth guard serves them: the request's principal is set first. */
  const rest = (principal: Principal, over: ActivityStore = store) =>
    new Hono<AppEnv>()
      .use("*", async (c, next) => {
        c.set("principal", principal);
        await next();
      })
      .route(
        "/",
        createActivityRoutes({
          db,
          store: over,
          notifier: createActivityNotifier({ db, store, isWatched: () => false }),
          hostOwner,
        }),
      );

  return {
    db,
    store,
    stream,
    host,
    hostOwner,
    ship,
    home,
    mentor,
    penelope,
    release,
    device,
    rest,
  };
}

/** What a run subscription naming a run nobody ever recorded is answered. */
const unknownRun = (runId: string) => ({
  type: "activity_snapshot",
  view: "run",
  runId,
  lifecycles: [],
  highWaterSeq: {},
  spans: [],
  events: [],
});
const unknownSession = (sessionId: string) => ({
  type: "activity_snapshot",
  view: "session",
  sessionId,
  lifecycles: [],
  highWaterSeq: {},
  spans: [],
  events: [],
});
const emptyIndex = {
  type: "activity_snapshot",
  view: "index",
  lifecycles: [],
  highWaterSeq: {},
  spans: [],
  events: [],
};

/** Start Odysseus's turn from the ship and wait until its root and tool spans are open. */
async function startOwnersTurn(f: ReturnType<typeof fixture>) {
  const ship = await f.device(f.ship);
  await ship.subscribe({ view: "index" });
  await ship.send({ type: "chat_message", text: "Count the suitors" });
  await until(
    () => ship.deltas().some((d) => d.span?.kind === "tool" && d.span?.outcome === undefined),
    () => JSON.stringify(ship.frames),
  );
  const runId = ship.deltas().find((d) => d.span?.kind === "turn")!.runId as string;
  return { ship, runId };
}

/**
 * Penelope watches Odysseus's turn on one socket per view: subscribed before
 * the turn (everything arrives as deltas) and again while it runs (the open
 * run is in every snapshot's scope), then the turn finishes.
 */
async function outsiderWatchesOwnersTurn(view: "index" | "session" | "run") {
  const f = fixture();
  const scope = (runId: string) =>
    view === "index" ? {} : view === "session" ? { sessionId: SESSION } : { runId };
  const early = await f.device(f.penelope);
  if (view !== "run") await early.subscribe({ view, ...scope("") });

  const { ship, runId } = await startOwnersTurn(f);
  const late = await f.device(f.penelope);
  const snapshot = await late.subscribe({ view, ...scope(runId) });
  // The turn's lifecycle is a run of its own on the wire.
  const lifecycle =
    view === "run" ? await late.subscribe({ view, runId: `lifecycle:${runId}` }) : undefined;
  // What the same view names when nobody recorded it.
  const unknown =
    view === "index"
      ? undefined
      : await (
          await f.device(f.penelope)
        ).subscribe(
          view === "session"
            ? { view, sessionId: "never-a-session" }
            : { view, runId: "never-recorded" },
        );

  f.release();
  await until(
    () => ship.deltas().some((d) => d.span?.kind === "turn" && d.span?.outcome === "success"),
    () => JSON.stringify(ship.frames),
  );
  await until(() => f.store.openRootSpans().length === 0);
  f.stream.pump();
  // The turn's own login saw the deltas the outsider must not.
  expect(
    ship.deltas().some((d) => d.runId === runId),
    "OWNER_RECEIVED_THE_TURN",
  ).toBe(true);
  return { early, late, snapshot, lifecycle, unknown, runId };
}

/** Every Activity frame an outsider's socket received, snapshots and deltas alike, and every other frame. */
function expectNothingOfTheRun(sockets: Array<{ frames: Frame[] }>, runId: string) {
  for (const socket of sockets) {
    for (const frame of socket.frames.filter(
      (x) => x.type === "activity_snapshot" || x.type === "activity_delta",
    )) {
      expect(frame.type, "OUTSIDER_RECEIVES_NO_DELTA").toBe("activity_snapshot");
      expect(frame.spans, "OUTSIDER_SNAPSHOT_HAS_NO_SPAN").toEqual([]);
      expect(frame.events, "OUTSIDER_SNAPSHOT_HAS_NO_EVENT").toEqual([]);
      expect(frame.lifecycles, "OUTSIDER_SNAPSHOT_HAS_NO_LIFECYCLE").toEqual([]);
      expect(frame.highWaterSeq, "OUTSIDER_SNAPSHOT_HAS_NO_FLOOR").toEqual({});
    }
    // Nothing else the outsider was sent names the turn either (#4594 holds the live frames).
    for (const frame of socket.frames.filter((x) => x.type !== "activity_snapshot"))
      expect(JSON.stringify(frame), "OUTSIDER_NEVER_SEES_THE_RUN").not.toContain(runId);
  }
}

test("another account's index subscription receives no row or delta of the owner's turn", async () => {
  const { early, late, snapshot, runId } = await outsiderWatchesOwnersTurn("index");
  expect(snapshot, "OUTSIDER_INDEX_SNAPSHOT_EMPTY").toEqual(emptyIndex);
  expectNothingOfTheRun([early, late], runId);
});

test("another account's session subscription receives no row or delta of the owner's turn", async () => {
  const { early, late, snapshot, unknown, runId } = await outsiderWatchesOwnersTurn("session");
  // The owner's session is answered as a session nobody recorded.
  expect(unknown, "UNKNOWN_SESSION_SNAPSHOT_SHAPE").toEqual(unknownSession("never-a-session"));
  expect(snapshot, "OUTSIDER_SESSION_SNAPSHOT_IS_UNKNOWN").toEqual(unknownSession(SESSION));
  expectNothingOfTheRun([early, late], runId);
});

test("another account's run subscription receives no row or delta of the owner's turn", async () => {
  const { late, snapshot, lifecycle, unknown, runId } = await outsiderWatchesOwnersTurn("run");
  // The owner's run and its lifecycle are answered as a run nobody recorded.
  expect(unknown, "UNKNOWN_RUN_SNAPSHOT_SHAPE").toEqual(unknownRun("never-recorded"));
  expect(snapshot, "OUTSIDER_RUN_SNAPSHOT_IS_UNKNOWN").toEqual(unknownRun(runId));
  expect(lifecycle, "OUTSIDER_LIFECYCLE_SNAPSHOT_IS_UNKNOWN").toEqual(
    unknownRun(`lifecycle:${runId}`),
  );
  expectNothingOfTheRun([late], runId);
});

test("another login of the owner's account receives every row and delta of the owner's turn", async () => {
  const f = fixture();
  const homeEarly = await f.device(f.home);
  await homeEarly.subscribe({ view: "index" });
  const homeSessionEarly = await f.device(f.home);
  await homeSessionEarly.subscribe({ view: "session", sessionId: SESSION });

  const shipSession = await f.device(f.ship);
  await shipSession.subscribe({ view: "session", sessionId: SESSION });

  const { ship, runId } = await startOwnersTurn(f);

  const homeLate = await f.device(f.home);
  const lateIndex = await homeLate.subscribe({ view: "index" });
  const lateSession = await homeLate.subscribe({ view: "session", sessionId: SESSION });
  const lateRun = await homeLate.subscribe({ view: "run", runId });
  const shipRun = await (await f.device(f.ship)).subscribe({ view: "run", runId });

  f.release();
  await until(
    () => ship.deltas().some((d) => d.span?.kind === "turn" && d.span?.outcome === "success"),
    () => JSON.stringify(ship.frames),
  );
  await until(() => f.store.openRootSpans().length === 0);
  f.stream.pump();

  // The index stream: the same deltas, in the same order, as the turn's own login.
  const indexDeltas = homeEarly.deltas();
  expect(
    indexDeltas.map((d) => d.runId),
    "SAME_ACCOUNT_INDEX_DELTAS",
  ).toEqual(ship.deltas().map((d) => d.runId));
  expect(indexDeltas, "SAME_ACCOUNT_INDEX_DELTA_ROWS").toEqual(ship.deltas());
  expect(
    indexDeltas.some((d) => d.runId === `lifecycle:${runId}`),
    "SAME_ACCOUNT_LIFECYCLE_DELTAS",
  ).toBe(true);
  expect(
    indexDeltas.some((d) => d.span?.kind === "tool"),
    "SAME_ACCOUNT_TOOL_DELTAS",
  ).toBe(true);
  expect(
    indexDeltas.some((d) => d.event),
    "SAME_ACCOUNT_EVENT_DELTAS",
  ).toBe(true);

  // The session stream: everything the turn's own login received for it.
  const sessionDeltas = homeSessionEarly.deltas();
  expect(sessionDeltas.length, "SAME_ACCOUNT_SESSION_DELTAS_ARRIVE").toBeGreaterThan(0);
  expect(sessionDeltas, "SAME_ACCOUNT_SESSION_DELTA_ROWS").toEqual(shipSession.deltas());
  expect(
    sessionDeltas.some((d) => d.runId === runId && d.span?.kind === "tool"),
    "SAME_ACCOUNT_SESSION_TOOL_DELTA",
  ).toBe(true);

  // Snapshots while the turn ran: the open root, the run's spans and events.
  expect(
    lateIndex.spans.map((s: Frame) => s.runId),
    "SAME_ACCOUNT_INDEX_SNAPSHOT_ROOT",
  ).toEqual([runId]);
  expect(
    lateIndex.lifecycles.map((l: Frame) => l.turnId),
    "SAME_ACCOUNT_INDEX_SNAPSHOT_LIFECYCLE",
  ).toEqual([runId]);
  expect(
    lateSession.spans.map((s: Frame) => s.kind).sort(),
    "SAME_ACCOUNT_SESSION_SNAPSHOT_ROWS",
  ).toEqual(["tool", "turn"]);
  expect(lateRun.spans, "SAME_ACCOUNT_RUN_SNAPSHOT_ROWS").toEqual(shipRun.spans);
  expect(lateRun.events, "SAME_ACCOUNT_RUN_SNAPSHOT_EVENTS").toEqual(shipRun.events);
  expect(lateRun.spans.length, "SAME_ACCOUNT_RUN_SNAPSHOT_SPANS").toBe(2);
  // The run's deltas after the snapshot reach the second login too.
  expect(
    homeLate.deltas().some((d) => d.runId === runId && d.span?.outcome === "success"),
    "SAME_ACCOUNT_RUN_DELTA_AFTER_SNAPSHOT",
  ).toBe(true);
});

test("the spans-only index shows an authorized live tool without its events", async () => {
  const f = fixture();
  const { runId } = await startOwnersTurn(f);
  const own = await f.device(f.home);
  const other = await f.device(f.penelope);
  const index = { view: "index", spansOnly: true };
  const visible = await own.subscribe(index);
  const hidden = await other.subscribe(index);
  expect(visible.spans.map((s: Frame) => s.kind).sort()).toEqual(["tool", "turn"]);
  expect(visible.events).toEqual([]);
  expect(hidden.spans).toEqual([]);
  expect(hidden.highWaterSeq).toEqual({});
  f.release();
  await until(() => f.store.openRootSpans().length === 0);
  f.stream.pump();
  expect(own.deltas().some((d) => d.span?.kind === "tool" && d.span.outcome === "success")).toBe(
    true,
  );
  expect(own.deltas().some((d) => d.event || d.payloadSpanId)).toBe(false);
  expectNothingOfTheRun([other], runId);
});

test("the REST run list returns none of the owner's runs to another account", async () => {
  const f = fixture();
  const { runId } = await startOwnersTurn(f);
  const asPenelope = f.rest(f.penelope);
  const asHome = f.rest(f.home);

  // While the turn runs: a live root and its lifecycle.
  const liveOutsider = await (await asPenelope.request("/activity/runs")).json();
  expect(liveOutsider, "OUTSIDER_LIVE_LIST_EMPTY").toEqual({
    live: [],
    history: [],
    lifecycles: [],
  });
  const liveOwner = await (await asHome.request("/activity/runs")).json();
  expect(
    liveOwner.live.map((r: Frame) => r.runId),
    "SAME_ACCOUNT_LIVE_LIST",
  ).toEqual([runId]);

  f.release();
  await until(() => f.store.openRootSpans().length === 0);
  await until(() => f.store.runRollup?.(runId) != null);

  // Finished: its rollup is history.
  for (const path of [
    "/activity/runs",
    `/activity/runs?session=${SESSION}`,
    "/activity/runs?origin=session",
    "/activity/runs?status=success",
  ]) {
    const list = await (await asPenelope.request(path)).json();
    expect(list, "OUTSIDER_HISTORY_LIST_EMPTY").toEqual({ live: [], history: [], lifecycles: [] });
  }

  // A request the auth guard set no principal on reads nothing.
  const anonymous = createActivityRoutes({ db: f.db, store: f.store, hostOwner: f.hostOwner });
  const nobody = await (await anonymous.request("/activity/runs")).json();
  expect(nobody, "NO_PRINCIPAL_LISTS_NOTHING").toEqual({ live: [], history: [], lifecycles: [] });
  const stats = await anonymous.request("/activity/stats");
  expect(stats.status, "NO_PRINCIPAL_IS_NOT_THE_HOST_OWNER").toBe(403);

  // The owner's other login lists all of it.
  const owner = await (await asHome.request("/activity/runs")).json();
  expect(
    owner.history.map((r: Frame) => r.runId),
    "SAME_ACCOUNT_HISTORY_LIST",
  ).toEqual([runId]);
  expect(
    owner.lifecycles.map((l: Frame) => l.turnId),
    "SAME_ACCOUNT_LIFECYCLE_LIST",
  ).toEqual([runId]);
});

test("the REST run read returns none of the owner's runs to another account", async () => {
  const f = fixture();
  const { runId } = await startOwnersTurn(f);
  const asPenelope = f.rest(f.penelope);
  const asHome = f.rest(f.home);
  const unknownRead = async () => {
    const unknown = await asPenelope.request("/activity/runs/never-recorded");
    expect(unknown.status, "UNKNOWN_RUN_READ_404").toBe(404);
    return await unknown.json();
  };

  // A read of the owner's live run, then of its finished run, with and
  // without payloads: exactly what a read of an unknown run answers.
  const live = await asPenelope.request(`/activity/runs/${runId}`);
  expect(live.status, "OUTSIDER_LIVE_RUN_READ_404").toBe(404);
  expect(await live.json(), "OUTSIDER_LIVE_RUN_READ_IS_UNKNOWN").toEqual(await unknownRead());

  f.release();
  await until(() => f.store.openRootSpans().length === 0);
  await until(() => f.store.runRollup?.(runId) != null);

  for (const path of [`/activity/runs/${runId}`, `/activity/runs/${runId}?include=payloads`]) {
    const read = await asPenelope.request(path);
    expect(read.status, "OUTSIDER_RUN_READ_404").toBe(404);
    expect(await read.json(), "OUTSIDER_RUN_READ_IS_UNKNOWN").toEqual(await unknownRead());
  }

  // The owner's other login reads all of it.
  const detail = await asHome.request(`/activity/runs/${runId}?include=payloads`);
  expect(detail.status, "SAME_ACCOUNT_RUN_READ").toBe(200);
  const body = await detail.json();
  expect(body.spans.length, "SAME_ACCOUNT_RUN_READ_SPANS").toBe(2);
  expect(body.lifecycle.turnId, "SAME_ACCOUNT_RUN_READ_LIFECYCLE").toBe(runId);
});

test("host material reaches the owner only, and an agent sees neither it nor the owner's turn", async () => {
  const f = fixture();
  const homeIndex = await f.device(f.home);
  await homeIndex.subscribe({ view: "index" });
  const penelopeIndex = await f.device(f.penelope);
  await penelopeIndex.subscribe({ view: "index" });
  const mentorIndex = await f.device(f.mentor);
  await mentorIndex.subscribe({ view: "index" });

  // A scheduled job (the scheduled-jobs system principal) and a run nobody started.
  const cron = createActivityStore(f.db, { writer: "cron-test" });
  const scheduled = startCronSpan(f.db, cron, "loom");
  cron.startSpan({
    spanId: "native-stage:argo:root",
    runId: "native-stage:argo",
    name: "Native stage deletion",
    kind: "tool",
    origin: "session",
  });
  f.stream.pump();

  const hostRuns = [scheduled.runId, "native-stage:argo"];
  expect(
    homeIndex.deltas().map((d) => d.runId),
    "OWNER_RECEIVES_HOST_MATERIAL_DELTAS",
  ).toEqual(hostRuns);
  for (const socket of [penelopeIndex, mentorIndex])
    expect(socket.deltas(), "NON_OWNER_RECEIVES_NO_HOST_MATERIAL_DELTA").toEqual([]);

  const ownerSnapshot = await (await f.device(f.home)).subscribe({ view: "index" });
  expect(
    ownerSnapshot.spans.map((s: Frame) => s.runId).sort(),
    "OWNER_HOST_MATERIAL_SNAPSHOT",
  ).toEqual([...hostRuns].sort());
  for (const principal of [f.penelope, f.mentor]) {
    const snapshot = await (await f.device(principal)).subscribe({ view: "index" });
    expect(snapshot, "NON_OWNER_HOST_MATERIAL_SNAPSHOT_EMPTY").toEqual(emptyIndex);
    const run = await (
      await f.device(principal)
    ).subscribe({
      view: "run",
      runId: scheduled.runId,
    });
    expect(run, "NON_OWNER_HOST_RUN_IS_UNKNOWN").toEqual(unknownRun(scheduled.runId));
  }

  // The agent's view of the owner's turn: nothing, as for any other account.
  const { runId } = await startOwnersTurn(f);
  const agentRun = await (await f.device(f.mentor)).subscribe({ view: "run", runId });
  expect(agentRun, "AGENT_OWNER_RUN_IS_UNKNOWN").toEqual(unknownRun(runId));
  f.release();
  await until(() => f.store.openRootSpans().every((r) => r.runId !== runId));
  f.stream.pump();
  expect(mentorIndex.deltas(), "AGENT_RECEIVES_NO_OWNER_DELTA").toEqual([]);

  // REST: the same split, with both host runs finished into history.
  cron.endSpan(scheduled.rootSpanId, { outcome: "error", reason: "the loom unravelled" });
  cron.rollupRun(scheduled.runId);
  cron.endSpan("native-stage:argo:root", { outcome: "success" });
  cron.rollupRun("native-stage:argo");
  const ownerList = await (await f.rest(f.home).request("/activity/runs")).json();
  expect(
    [...ownerList.live, ...ownerList.history].map((r: Frame) => r.runId).sort(),
    "OWNER_HOST_MATERIAL_LIST",
  ).toEqual([...hostRuns, runId].sort());
  for (const principal of [f.penelope, f.mentor]) {
    const list = await (await f.rest(principal).request("/activity/runs")).json();
    expect(list, "NON_OWNER_HOST_MATERIAL_LIST_EMPTY").toEqual({
      live: [],
      history: [],
      lifecycles: [],
    });
    const read = await f.rest(principal).request(`/activity/runs/${scheduled.runId}`);
    expect(read.status, "NON_OWNER_HOST_RUN_READ_404").toBe(404);
  }
  const ownerRead = await f.rest(f.home).request(`/activity/runs/${scheduled.runId}`);
  expect(ownerRead.status, "OWNER_HOST_RUN_READ").toBe(200);
});

test("aggregates count only the caller's account, and host-wide ones answer the owner only", async () => {
  const f = fixture();
  const { runId } = await startOwnersTurn(f);
  f.release();
  await until(() => f.store.runRollup?.(runId) != null);
  const cron = createActivityStore(f.db, { writer: "cron-test" });
  const scheduled = startCronSpan(f.db, cron, "loom");
  cron.endSpan(scheduled.rootSpanId, { outcome: "error", reason: "the loom unravelled" });
  cron.rollupRun(scheduled.runId);
  generateActivityDigest(f.db, Date.now() + 1);
  const notifier = createActivityNotifier({ db: f.db, store: f.store, isWatched: () => false });
  await notifier.tick();
  expect(notifier.inbox().length, "INBOX_HOLDS_THE_FAILURE").toBeGreaterThan(0);

  // Rollups: the owner's account counts its turn and the host's job; nobody else counts either.
  const owner = await (await f.rest(f.home).request("/activity/rollups")).json();
  expect(
    owner.days.reduce((n: number, d: Frame) => n + d.runs, 0),
    "OWNER_ROLLUPS_COUNT_OWN_AND_HOST",
  ).toBe(2);
  expect(
    owner.sessions.map((s: Frame) => s.sessionId),
    "OWNER_ROLLUP_SESSIONS",
  ).toEqual([SESSION]);
  expect(
    owner.jobs.map((j: Frame) => j.jobName),
    "OWNER_ROLLUP_JOBS",
  ).toEqual(["loom"]);
  for (const principal of [f.penelope, f.mentor]) {
    const rollups = await (await f.rest(principal).request("/activity/rollups")).json();
    expect(rollups.days, "OUTSIDER_ROLLUP_DAYS_EMPTY").toEqual([]);
    expect(rollups.jobs, "OUTSIDER_ROLLUP_JOBS_EMPTY").toEqual([]);
    expect(rollups.sessions, "OUTSIDER_ROLLUP_SESSIONS_EMPTY").toEqual([]);
  }

  // Host-wide aggregates: the owner reads them, nobody else.
  const lastVisit = () => getSetting<number | null>(f.db, "activity.lastVisitAt", null);
  for (const principal of [f.penelope, f.mentor]) {
    const app = f.rest(principal);
    const stats = await app.request("/activity/stats");
    expect(stats.status, "OUTSIDER_STATS_FORBIDDEN").toBe(403);
    const inbox = await app.request("/activity/inbox");
    expect(inbox.status, "OUTSIDER_INBOX_FORBIDDEN").toBe(403);
    const ackAll = await app.request("/activity/inbox/ack-all", { method: "POST" });
    expect(ackAll.status, "OUTSIDER_INBOX_ACK_ALL_FORBIDDEN").toBe(403);
    const ackOne = await app.request(`/activity/inbox/${notifier.inbox()[0]!.id}/ack`, {
      method: "POST",
    });
    expect(ackOne.status, "OUTSIDER_INBOX_ACK_FORBIDDEN").toBe(403);
    const digest = await (await app.request("/activity/digest")).json();
    expect(digest.digest, "OUTSIDER_DIGEST_WITHHELD").toBeNull();
    const generated = await app.request("/activity/digest/generate", { method: "POST" });
    expect(generated.status, "OUTSIDER_DIGEST_GENERATE_FORBIDDEN").toBe(403);
    const dismissed = await app.request("/activity/digest/dismiss", { method: "POST" });
    expect(dismissed.status, "OUTSIDER_DIGEST_DISMISS_ANSWERS").toBe(200);
  }
  expect(notifier.inbox().length, "OUTSIDER_ACKS_CHANGED_NOTHING").toBeGreaterThan(0);
  expect(lastVisit(), "OUTSIDER_VISIT_LEAVES_OWNER_DIGEST_WINDOW").toBeNull();
  const ownerDigest = await (await f.rest(f.home).request("/activity/digest")).json();
  expect(ownerDigest.digest.runs, "OWNER_DIGEST").toBe(2);
  expect(lastVisit(), "OWNER_VISIT_MARKS_DIGEST_WINDOW").not.toBeNull();
  expect(ownerDigest.dismissedAt, "OUTSIDER_DISMISS_LEFT_OWNER_DIGEST").toBe(0);
  const ownerStats = await f.rest(f.home).request("/activity/stats");
  expect(ownerStats.status, "OWNER_STATS").toBe(200);
  const ownerInbox = await f.rest(f.home).request("/activity/inbox");
  expect(ownerInbox.status, "OWNER_INBOX").toBe(200);
});

test("a later login of the owner's account still reads a run whose login was pruned", async () => {
  const f = fixture();
  const { runId } = await startOwnersTurn(f);
  f.release();
  await until(() => f.store.runRollup?.(runId) != null);
  // The ship's login expired long ago and its row is gone: only the rollup
  // still says it was an owner login (migration 012). With nobody
  // subscribed, the stream forgets what it read of the run while it was live.
  f.db.query("DELETE FROM principals WHERE id = ?").run(f.ship.id);
  f.stream.dropFor(f.ship.id);
  f.stream.pump();
  expect(f.stream.subscriptionCount(), "NOBODY_SUBSCRIBED").toBe(0);

  const owner = await (await f.rest(f.home).request("/activity/runs")).json();
  expect(
    owner.history.map((r: Frame) => r.runId),
    "PRUNED_LOGIN_RUN_LISTED_TO_ACCOUNT",
  ).toEqual([runId]);
  expect(
    owner.lifecycles.map((l: Frame) => l.turnId),
    "PRUNED_LOGIN_LIFECYCLE_LISTED_TO_ACCOUNT",
  ).toEqual([runId]);
  const read = await f.rest(f.home).request(`/activity/runs/${runId}`);
  expect(read.status, "PRUNED_LOGIN_RUN_READ_BY_ACCOUNT").toBe(200);
  expect((await read.json()).lifecycle.turnId, "PRUNED_LOGIN_LIFECYCLE_READ_BY_ACCOUNT").toBe(
    runId,
  );
  const rollups = await (await f.rest(f.home).request("/activity/rollups")).json();
  expect(
    rollups.sessions.map((s: Frame) => s.sessionId),
    "PRUNED_LOGIN_RUN_COUNTED_FOR_ACCOUNT",
  ).toEqual([SESSION]);
  const run = await (await f.device(f.home)).subscribe({ view: "run", runId });
  expect(run.spans.length, "PRUNED_LOGIN_RUN_STREAMED_TO_ACCOUNT").toBe(2);

  // Penelope still reads nothing of it.
  const outsider = await (await f.rest(f.penelope).request("/activity/runs")).json();
  expect(outsider, "PRUNED_LOGIN_RUN_NOT_LISTED_TO_OUTSIDER").toEqual({
    live: [],
    history: [],
    lifecycles: [],
  });
  const outsiderRun = await (await f.device(f.penelope)).subscribe({ view: "run", runId });
  expect(outsiderRun, "PRUNED_LOGIN_RUN_NOT_STREAMED_TO_OUTSIDER").toEqual(unknownRun(runId));
});

test("an account's own runs reach that account and not the owner's logins, and its newer runs never crowd the owner's out of a page", async () => {
  const f = fixture();
  const { runId } = await startOwnersTurn(f);
  f.release();
  await until(() => f.store.runRollup?.(runId) != null);
  const homeIndex = await f.device(f.home);
  await homeIndex.subscribe({ view: "index" });
  const penelopeIndex = await f.device(f.penelope);
  await penelopeIndex.subscribe({ view: "index" });

  // Penelope's own work, newer than Odysseus's turn: a finished run, and a
  // turn the host accepted whose first record is a receipt before any root.
  const writer = createActivityStore(f.db, { writer: "loom-test" });
  writer.startSpan({
    spanId: "loom:turn",
    runId: "loom",
    name: "invoke_agent",
    kind: "turn",
    origin: "session",
    sessionId: "penelope-loom",
    principalId: f.penelope.id,
  });
  writer.endSpan("loom:turn", { outcome: "success" });
  writer.rollupRun("loom");
  createTurnLifecycle(
    writer,
    "shroud",
    "penelope-loom",
    Date.now(),
    () => {},
    undefined,
    f.penelope.id,
  );
  writer.startSpan({
    spanId: "shroud:index",
    runId: "shroud",
    parentSpanId: "shroud:turn",
    name: "Index update",
    kind: "tool",
    origin: "session",
    sessionId: "penelope-loom",
  });
  f.stream.pump();

  expect(
    penelopeIndex.deltas().map((d) => d.runId),
    "ACCOUNT_RECEIVES_OWN_RUN_DELTAS",
  ).toEqual(["loom", "loom", "lifecycle:shroud", "shroud"]);
  expect(homeIndex.deltas(), "OWNER_RECEIVES_NO_OTHER_ACCOUNT_DELTA").toEqual([]);

  const own = await (await f.rest(f.penelope).request("/activity/runs")).json();
  expect(
    own.history.map((r: Frame) => r.runId),
    "ACCOUNT_LISTS_OWN_RUN",
  ).toEqual(["loom"]);
  expect(
    own.lifecycles.map((l: Frame) => l.turnId),
    "ACCOUNT_LISTS_OWN_LIFECYCLE",
  ).toEqual(["shroud"]);
  const early = await f.rest(f.penelope).request("/activity/runs/shroud");
  expect(early.status, "ACCOUNT_READS_OWN_RUN_BEFORE_ITS_ROOT").toBe(200);
  const body = await early.json();
  expect(
    body.spans.map((span: Frame) => span.spanId),
    "ACCOUNT_READS_OWN_RECEIPT_BEFORE_ITS_ROOT",
  ).toEqual(["shroud:index"]);
  expect(body.lifecycle.turnId, "ACCOUNT_READS_OWN_LIFECYCLE").toBe("shroud");
  const run = await (await f.device(f.penelope)).subscribe({ view: "run", runId: "loom" });
  expect(run.spans.length, "ACCOUNT_STREAMS_OWN_RUN").toBe(1);

  for (const id of ["loom", "shroud"]) {
    const read = await f.rest(f.home).request(`/activity/runs/${id}`);
    expect(read.status, "OWNER_READS_NO_OTHER_ACCOUNT_RUN").toBe(404);
    const streamed = await (await f.device(f.home)).subscribe({ view: "run", runId: id });
    expect(streamed, "OWNER_STREAMS_NO_OTHER_ACCOUNT_RUN").toEqual(unknownRun(id));
  }

  for (const [reader, id] of [
    [f.home, runId],
    [f.penelope, "loom"],
  ] as const) {
    const routes = f.rest(reader);
    const listed = await (await routes.request("/activity/runs?include=spans&limit=1")).json();
    expect(listed.details).toEqual([await (await routes.request("/activity/runs/" + id)).json()]);
  }

  // One row a page: the owner's page holds the owner's own newest run.
  const page = await (await f.rest(f.home).request("/activity/runs?limit=1")).json();
  expect(
    page.history.map((r: Frame) => r.runId),
    "PAGE_HOLDS_CALLERS_RUN",
  ).toEqual([runId]);
  expect(
    page.lifecycles.map((l: Frame) => l.turnId),
    "PAGE_HOLDS_CALLERS_LIFECYCLE",
  ).toEqual([runId]);
});

test("a store that places no run holds every run as host material, and a subscription that brings no reader receives only its own runs", async () => {
  const f = fixture();
  const { runId } = await startOwnersTurn(f);
  f.release();
  await until(() => f.store.runRollup?.(runId) != null);

  // A store written before #5933: no audience reads, and `visible` ignored.
  const legacy = Object.create(f.store) as ActivityStore;
  Object.assign(legacy, {
    runPrincipal: undefined,
    recordedPrincipals: undefined,
    lifecycles: (sessionId?: string, limit?: number) => f.store.lifecycles(sessionId, limit),
    snapshotLifecycles: (scope: { turnId?: string; sessionId?: string; limit?: number }) =>
      f.store.snapshotLifecycles!({
        turnId: scope.turnId,
        sessionId: scope.sessionId,
        limit: scope.limit,
      }),
  });
  const owner = await (await f.rest(f.home, legacy).request("/activity/runs")).json();
  expect(
    owner.history.map((r: Frame) => r.runId),
    "UNPLACED_STORE_OWNER_LISTS_EVERY_RUN",
  ).toEqual([runId]);
  expect(
    owner.lifecycles.map((l: Frame) => l.turnId),
    "UNPLACED_STORE_OWNER_LISTS_EVERY_LIFECYCLE",
  ).toEqual([runId]);
  const ownerRollups = await (await f.rest(f.home, legacy).request("/activity/rollups")).json();
  expect(ownerRollups.sessions.length, "UNPLACED_STORE_OWNER_COUNTS_EVERY_RUN").toBe(1);
  const outsider = await (await f.rest(f.penelope, legacy).request("/activity/runs")).json();
  expect(outsider, "UNPLACED_STORE_OUTSIDER_LISTS_NOTHING").toEqual({
    live: [],
    history: [],
    lifecycles: [],
  });
  const read = await f.rest(f.penelope, legacy).request(`/activity/runs/${runId}`);
  expect(read.status, "UNPLACED_STORE_OUTSIDER_READ_404").toBe(404);
  const rollups = await (await f.rest(f.penelope, legacy).request("/activity/rollups")).json();
  expect(rollups.days, "UNPLACED_STORE_OUTSIDER_COUNTS_NOTHING").toEqual([]);

  const socket = () => {
    const frames: Frame[] = [];
    return {
      frames,
      ws: { send: (data: string) => frames.push(JSON.parse(data)) } as unknown as WSContext,
    };
  };
  const stream = createActivityStream(legacy);
  cleanups.push(() => stream.close());
  const viewer = (principal: Principal) =>
    activityViewer(principal, (run) => sameAccount(f.db, run, principal.id), f.hostOwner);
  const outsiderIndex = socket();
  const index = { type: "activity_subscribe", view: "index" } as const;
  stream.handleSubscribe(outsiderIndex.ws, index, f.penelope.id, false, viewer(f.penelope));
  expect(outsiderIndex.frames, "UNPLACED_STORE_OUTSIDER_INDEX_EMPTY").toEqual([emptyIndex]);
  const ownerIndex = socket();
  stream.handleSubscribe(ownerIndex.ws, index, f.home.id, false, viewer(f.home));
  expect(
    ownerIndex.frames[0].lifecycles.map((l: Frame) => l.turnId),
    "UNPLACED_STORE_OWNER_INDEX_LIFECYCLE",
  ).toEqual([runId]);

  // No reader: the subscription's own principal's runs, and nothing else.
  const own = socket();
  const other = socket();
  const view = { type: "activity_subscribe", view: "run", runId } as const;
  f.stream.handleSubscribe(own.ws, view, f.ship.id);
  f.stream.handleSubscribe(other.ws, view, f.home.id);
  expect(own.frames[0].spans.length, "NO_READER_RECEIVES_OWN_RUN").toBe(2);
  expect(other.frames, "NO_READER_RECEIVES_ONLY_ITS_OWN").toEqual([unknownRun(runId)]);
});

/**
 * The host's own runs on `f`, while they run: a scheduled job's (its system
 * principal's) and a native stage's receipt, which no principal started.
 */
function startHostMaterial(f: ReturnType<typeof fixture>) {
  const cron = createActivityStore(f.db, { writer: "cron-test" });
  const scheduled = startCronSpan(f.db, cron, "loom");
  cron.startSpan({
    spanId: "native-stage:argo:root",
    runId: "native-stage:argo",
    name: "Native stage deletion",
    kind: "tool",
    origin: "session",
  });
  const finish = () => {
    cron.endSpan(scheduled.rootSpanId, { outcome: "error", reason: "the loom unravelled" });
    cron.rollupRun(scheduled.runId);
    cron.endSpan("native-stage:argo:root", { outcome: "success" });
    cron.rollupRun("native-stage:argo");
  };
  return { scheduled: scheduled.runId, runs: [scheduled.runId, "native-stage:argo"], finish };
}

/**
 * Over the stream, `owner` receives the host's runs as deltas and in its
 * snapshots, and each of `others` receives nothing of them.
 */
async function hostMaterialStreams(
  f: ReturnType<typeof fixture>,
  owner: Principal,
  others: Principal[],
) {
  const ownerIndex = await f.device(owner);
  await ownerIndex.subscribe({ view: "index" });
  const otherIndexes = [];
  for (const principal of others) {
    const socket = await f.device(principal);
    await socket.subscribe({ view: "index" });
    otherIndexes.push(socket);
  }
  const host = startHostMaterial(f);
  f.stream.pump();

  expect(
    ownerIndex.deltas().map((d) => d.runId),
    "HOST_OWNER_RECEIVES_HOST_MATERIAL_DELTAS",
  ).toEqual(host.runs);
  for (const socket of otherIndexes)
    expect(socket.deltas(), "NOT_HOST_OWNER_RECEIVES_NO_HOST_MATERIAL_DELTA").toEqual([]);

  const snapshot = await (await f.device(owner)).subscribe({ view: "index" });
  expect(
    snapshot.spans.map((s: Frame) => s.runId).sort(),
    "HOST_OWNER_HOST_MATERIAL_SNAPSHOT",
  ).toEqual([...host.runs].sort());
  const run = await (await f.device(owner)).subscribe({ view: "run", runId: host.scheduled });
  expect(run.spans.length, "HOST_OWNER_STREAMS_HOST_RUN").toBeGreaterThan(0);
  for (const principal of others) {
    const index = await (await f.device(principal)).subscribe({ view: "index" });
    expect(index, "NOT_HOST_OWNER_HOST_MATERIAL_SNAPSHOT_EMPTY").toEqual(emptyIndex);
    const other = await (
      await f.device(principal)
    ).subscribe({
      view: "run",
      runId: host.scheduled,
    });
    expect(other, "NOT_HOST_OWNER_HOST_RUN_IS_UNKNOWN").toEqual(unknownRun(host.scheduled));
  }
}

/**
 * Over REST, each of `others` reads nothing of the host's runs and none of the
 * host-wide aggregates, and changes none of them; then `owner` reads them all
 * and acts on the digest and the inbox.
 */
async function hostMaterialReads(
  f: ReturnType<typeof fixture>,
  owner: Principal,
  others: Principal[],
) {
  const host = startHostMaterial(f);
  host.finish();
  generateActivityDigest(f.db, Date.now() + 1);
  const notifier = createActivityNotifier({ db: f.db, store: f.store, isWatched: () => false });
  await notifier.tick();
  const intents = notifier.inbox().length;
  expect(intents, "HOST_INBOX_HOLDS_THE_FAILURE").toBeGreaterThan(0);
  const lastVisit = () => getSetting<number | null>(f.db, "activity.lastVisitAt", null);

  for (const principal of others) {
    const app = f.rest(principal);
    const list = await (await app.request("/activity/runs")).json();
    expect(list, "NOT_HOST_OWNER_LISTS_NO_HOST_MATERIAL").toEqual({
      live: [],
      history: [],
      lifecycles: [],
    });
    const read = await app.request(`/activity/runs/${host.scheduled}`);
    expect(read.status, "NOT_HOST_OWNER_HOST_RUN_READ_404").toBe(404);
    const rollups = await (await app.request("/activity/rollups")).json();
    expect(rollups.jobs, "NOT_HOST_OWNER_COUNTS_NO_HOST_MATERIAL").toEqual([]);
    const stats = await app.request("/activity/stats");
    expect(stats.status, "NOT_HOST_OWNER_STATS_FORBIDDEN").toBe(403);
    expect(await stats.json(), "NOT_HOST_OWNER_STATS_ANSWER").toEqual({
      error: "Owner access required",
    });
    const inbox = await app.request("/activity/inbox");
    expect(inbox.status, "NOT_HOST_OWNER_INBOX_FORBIDDEN").toBe(403);
    const ackOne = await app.request(`/activity/inbox/${notifier.inbox()[0]!.id}/ack`, {
      method: "POST",
    });
    expect(ackOne.status, "NOT_HOST_OWNER_INBOX_ACK_FORBIDDEN").toBe(403);
    const ackAll = await app.request("/activity/inbox/ack-all", { method: "POST" });
    expect(ackAll.status, "NOT_HOST_OWNER_INBOX_ACK_ALL_FORBIDDEN").toBe(403);
    const digest = await (await app.request("/activity/digest")).json();
    expect(digest.digest, "NOT_HOST_OWNER_DIGEST_WITHHELD").toBeNull();
    const generated = await app.request("/activity/digest/generate", { method: "POST" });
    expect(generated.status, "NOT_HOST_OWNER_DIGEST_GENERATE_FORBIDDEN").toBe(403);
    await app.request("/activity/digest/dismiss", { method: "POST" });
  }
  expect(notifier.inbox().length, "NOT_HOST_OWNER_LEFT_THE_INBOX").toBe(intents);
  expect(lastVisit(), "NOT_HOST_OWNER_LEFT_THE_DIGEST_WINDOW").toBeNull();

  const app = f.rest(owner);
  const list = await (await app.request("/activity/runs")).json();
  expect(list.history.map((r: Frame) => r.runId).sort(), "HOST_OWNER_LISTS_HOST_MATERIAL").toEqual(
    [...host.runs].sort(),
  );
  const read = await app.request(`/activity/runs/${host.scheduled}`);
  expect(read.status, "HOST_OWNER_READS_HOST_RUN").toBe(200);
  const rollups = await (await app.request("/activity/rollups")).json();
  expect(
    rollups.jobs.map((j: Frame) => j.jobName),
    "HOST_OWNER_COUNTS_HOST_MATERIAL",
  ).toEqual(["loom"]);
  const stats = await app.request("/activity/stats");
  expect(stats.status, "HOST_OWNER_READS_STATS").toBe(200);
  const inbox = await app.request("/activity/inbox");
  expect(inbox.status, "HOST_OWNER_READS_INBOX").toBe(200);
  expect((await inbox.json()).intents.length, "HOST_OWNER_INBOX_HOLDS_THE_FAILURE").toBe(intents);
  const digest = await (await app.request("/activity/digest")).json();
  expect(digest.digest?.runs, "HOST_OWNER_READS_DIGEST").toBe(2);
  expect(digest.dismissedAt, "NOT_HOST_OWNER_LEFT_THE_DIGEST_UNDISMISSED").toBe(0);
  expect(lastVisit(), "HOST_OWNER_VISIT_MARKS_DIGEST_WINDOW").not.toBeNull();
  const generated = await app.request("/activity/digest/generate", { method: "POST" });
  expect(generated.status, "HOST_OWNER_GENERATES_DIGEST").toBe(200);
  await app.request("/activity/digest/dismiss", { method: "POST" });
  const dismissed = await (await app.request("/activity/digest")).json();
  expect(dismissed.dismissedAt, "HOST_OWNER_DISMISSES_DIGEST").toBeGreaterThan(0);
  const ackOne = await app.request(`/activity/inbox/${notifier.inbox()[0]!.id}/ack`, {
    method: "POST",
  });
  expect(ackOne.status, "HOST_OWNER_ACKS_INBOX").toBe(200);
  const ackAll = await app.request("/activity/inbox/ack-all", { method: "POST" });
  expect(ackAll.status, "HOST_OWNER_ACKS_ALL").toBe(200);
}

/** The operator under `mode`, as the auth guard resolves it. */
function operatorOf(f: ReturnType<typeof fixture>, mode: "none" | "tailscale"): Principal {
  return mode === "none"
    ? resolveAmbientPrincipal(f.db, "none", "No authentication", "No authentication")
    : resolveAmbientPrincipal(f.db, "tailscale", "100.101.102.103", "100.101.102.103");
}

for (const mode of ["none", "tailscale"] as const) {
  test(`under the ${mode} auth mode the operator receives host material over the stream, and a delegated agent does not`, async () => {
    const f = fixture(mode);
    await hostMaterialStreams(f, operatorOf(f, mode), [f.mentor]);
  });

  test(`under the ${mode} auth mode the operator reads host material, stats, the inbox and the digest over REST, and a delegated agent reads none of them`, async () => {
    const f = fixture(mode);
    await hostMaterialReads(f, operatorOf(f, mode), [f.mentor]);
  });
}

test("under the proxy auth mode a proxy user and a delegated agent receive no host material, stats, inbox or digest, and an owner login does", async () => {
  const streamed = fixture("proxy");
  await hostMaterialStreams(streamed, streamed.home, [streamed.penelope, streamed.mentor]);
  const read = fixture("proxy");
  await hostMaterialReads(read, read.home, [read.penelope, read.mentor]);
});

test("under the password auth mode an owner login receives host material, stats, the inbox and the digest, and a delegated agent does not", async () => {
  const streamed = fixture("password");
  await hostMaterialStreams(streamed, streamed.home, [streamed.mentor]);
  const read = fixture("password");
  await hostMaterialReads(read, read.home, [read.mentor]);
});

test("a WebSocket host built without the host's owner rule has no owner: its host material reaches no connection", async () => {
  const f = fixture("password", { ownerRule: false });
  const ownerIndex = await f.device(f.home);
  await ownerIndex.subscribe({ view: "index" });
  const host = startHostMaterial(f);
  f.stream.pump();
  expect(ownerIndex.deltas(), "NO_OWNER_RULE_SENDS_NO_HOST_MATERIAL_DELTA").toEqual([]);
  const snapshot = await (await f.device(f.home)).subscribe({ view: "index" });
  expect(snapshot, "NO_OWNER_RULE_HOST_MATERIAL_SNAPSHOT_EMPTY").toEqual(emptyIndex);
  const run = await (await f.device(f.home)).subscribe({ view: "run", runId: host.scheduled });
  expect(run, "NO_OWNER_RULE_HOST_RUN_IS_UNKNOWN").toEqual(unknownRun(host.scheduled));
});

test("a run read before anything attributes it is read again once attributed: its account receives its rows and the owner does not", async () => {
  const f = fixture();
  const homeIndex = await f.device(f.home);
  await homeIndex.subscribe({ view: "index" });
  const penelopeIndex = await f.device(f.penelope);
  await penelopeIndex.subscribe({ view: "index" });

  // A receipt lands before its turn is accepted or its root is written:
  // nothing yet names whose run it is, so it is host material.
  const writer = createActivityStore(f.db, { writer: "loom-test" });
  writer.startSpan({
    spanId: "shroud:index",
    runId: "shroud",
    parentSpanId: "shroud:turn",
    name: "Index update",
    kind: "tool",
    origin: "session",
    sessionId: "penelope-loom",
  });
  f.stream.pump();
  expect(
    homeIndex.deltas().map((d) => d.runId),
    "UNATTRIBUTED_RUN_IS_HOST_MATERIAL",
  ).toEqual(["shroud"]);
  const ownerBefore = homeIndex.deltas().length;

  // Then the host accepts the turn for Penelope and its root names her.
  createTurnLifecycle(
    writer,
    "shroud",
    "penelope-loom",
    Date.now(),
    () => {},
    undefined,
    f.penelope.id,
  );
  writer.startSpan({
    spanId: "shroud:turn",
    runId: "shroud",
    name: "invoke_agent",
    kind: "turn",
    origin: "session",
    sessionId: "penelope-loom",
    principalId: f.penelope.id,
  });
  writer.endSpan("shroud:index", { outcome: "success" });
  f.stream.pump();

  expect(
    penelopeIndex
      .deltas()
      .filter((d) => d.runId === "shroud")
      .map((d) => d.span?.spanId),
    "ATTRIBUTED_RUN_REACHES_ITS_ACCOUNT",
  ).toEqual(["shroud:turn", "shroud:index"]);
  expect(homeIndex.deltas().slice(ownerBefore), "OWNER_RECEIVES_NO_ATTRIBUTED_RUN_ROW").toEqual([]);

  // A snapshot taken now reads the attribution too.
  const own = await (await f.device(f.penelope)).subscribe({ view: "run", runId: "shroud" });
  expect(
    own.spans.map((s: Frame) => s.spanId).sort(),
    "ATTRIBUTED_RUN_SNAPSHOT_REACHES_ITS_ACCOUNT",
  ).toEqual(["shroud:index", "shroud:turn"]);
  const owner = await (await f.device(f.home)).subscribe({ view: "run", runId: "shroud" });
  expect(owner, "OWNER_ATTRIBUTED_RUN_SNAPSHOT_IS_UNKNOWN").toEqual(unknownRun("shroud"));
});

/**
 * Penelope's turns whose runs neither a root nor a rollup attributes (#5933),
 * and the host's own runs, which no record attributes at all, written by `f`'s
 * loom writer:
 * - `shroud`: her turn whose only span before a restart is an unattributed
 *   maintenance receipt. The restart's orphan sweep closes it into a rollup
 *   that names nobody.
 * - `weave`: her turn still running, whose open root names nobody.
 * - `harbour` and `argo`: a native stage's open root and a native stage's
 *   rollup, each naming nobody, with no accepted turn.
 * The host accepted `shroud` and `weave` for her.
 */
function loom(f: ReturnType<typeof fixture>) {
  const writer = createActivityStore(f.db, { writer: "loom-test" });
  const accept = (turnId: string) =>
    createTurnLifecycle(
      writer,
      turnId,
      "penelope-loom",
      Date.now(),
      () => {},
      undefined,
      f.penelope.id,
    );
  return {
    async shroud() {
      accept("shroud");
      writer.startSpan({
        spanId: "shroud:index",
        runId: "shroud",
        parentSpanId: "shroud:turn",
        name: "Index update",
        kind: "tool",
        origin: "session",
        sessionId: "penelope-loom",
        // Older than the host's runs, so a page of one is theirs unless chosen before its limit.
        startedAt: Date.now() - 60_000,
      });
      createActivityStore(f.db, { writer: "after-restart" }).sweepOwnOrphans();
      await until(() => f.store.runRollup?.("shroud") != null);
    },
    weave() {
      accept("weave");
      writer.startSpan({
        spanId: "weave:turn",
        runId: "weave",
        name: "invoke_agent",
        kind: "turn",
        origin: "session",
        sessionId: "penelope-loom",
      });
    },
    host() {
      writer.startSpan({
        spanId: "harbour:root",
        runId: "harbour",
        name: "Native stage deletion",
        kind: "tool",
        origin: "session",
      });
      writer.startSpan({
        spanId: "argo:root",
        runId: "argo",
        name: "Native stage deletion",
        kind: "tool",
        origin: "session",
      });
      writer.endSpan("argo:root", { outcome: "success" });
      writer.rollupRun("argo");
    },
  };
}

test("a run whose root or rollup names nobody is its accepted turn's: over REST its account lists, reads and counts it, and the owner does not", async () => {
  const f = fixture();
  const runs = loom(f);
  await runs.shroud();
  runs.weave();
  runs.host();

  const ownerApp = f.rest(f.home);
  const owner = await (await ownerApp.request("/activity/runs")).json();
  const ownerLive = owner.live.map((r: Frame) => r.runId);
  const ownerHistory = owner.history.map((r: Frame) => r.runId);
  expect(ownerLive.includes("weave"), "OWNER_LISTS_NO_ACCEPTED_LIVE_RUN").toBe(false);
  expect(ownerHistory.includes("shroud"), "OWNER_LISTS_NO_ACCEPTED_ROLLUP").toBe(false);
  // A run no record attributes is still the host's.
  expect(ownerLive, "OWNER_LISTS_UNATTRIBUTED_LIVE_RUN").toEqual(["harbour"]);
  expect(ownerHistory, "OWNER_LISTS_UNATTRIBUTED_ROLLUP").toEqual(["argo"]);
  for (const runId of ["shroud", "weave"])
    expect(
      (await ownerApp.request(`/activity/runs/${runId}`)).status,
      "OWNER_READ_OF_ACCEPTED_RUN_IS_UNKNOWN",
    ).toBe(404);
  for (const runId of ["harbour", "argo"])
    expect(
      (await ownerApp.request(`/activity/runs/${runId}`)).status,
      "OWNER_READS_UNATTRIBUTED_RUN",
    ).toBe(200);
  const ownerRollups = await (await ownerApp.request("/activity/rollups")).json();
  expect(ownerRollups.sessions, "OWNER_COUNTS_NO_ACCEPTED_RUN").toEqual([]);
  expect(
    ownerRollups.days.reduce((n: number, d: Frame) => n + d.runs, 0),
    "OWNER_COUNTS_UNATTRIBUTED_ROLLUP",
  ).toBe(1);

  const ownApp = f.rest(f.penelope);
  const own = await (await ownApp.request("/activity/runs")).json();
  expect(
    own.live.map((r: Frame) => r.runId),
    "ACCOUNT_LISTS_ACCEPTED_LIVE_RUN",
  ).toEqual(["weave"]);
  expect(
    own.history.map((r: Frame) => r.runId),
    "ACCOUNT_LISTS_ACCEPTED_ROLLUP",
  ).toEqual(["shroud"]);
  expect(
    [...own.live, ...own.history].map((r: Frame) => r.lifecycle?.turnId),
    "ACCOUNT_SUMMARIES_CARRY_THEIR_LIFECYCLES",
  ).toEqual(["weave", "shroud"]);
  expect(
    own.lifecycles.map((l: Frame) => l.turnId).sort(),
    "ACCOUNT_LISTS_ACCEPTED_LIFECYCLES",
  ).toEqual(["shroud", "weave"]);
  // Chosen before the limit: the newer host rollup never takes the page.
  const page = await (await ownApp.request("/activity/runs?limit=1")).json();
  expect(
    page.history.map((r: Frame) => r.runId),
    "ACCOUNT_PAGE_HOLDS_ACCEPTED_ROLLUP",
  ).toEqual(["shroud"]);
  for (const runId of ["shroud", "weave"])
    expect(
      (await ownApp.request(`/activity/runs/${runId}`)).status,
      "ACCOUNT_READS_ACCEPTED_RUN",
    ).toBe(200);
  for (const runId of ["harbour", "argo"])
    expect(
      (await ownApp.request(`/activity/runs/${runId}`)).status,
      "ACCOUNT_READ_OF_UNATTRIBUTED_RUN_IS_UNKNOWN",
    ).toBe(404);
  const ownRollups = await (await ownApp.request("/activity/rollups")).json();
  expect(
    ownRollups.sessions.map((s: Frame) => [s.sessionId, s.runs]),
    "ACCOUNT_COUNTS_ACCEPTED_RUN",
  ).toEqual([["penelope-loom", 1]]);
});

test("a run whose root or rollup names nobody is its accepted turn's: over the stream its account receives it, and the owner does not", async () => {
  const f = fixture();
  const runs = loom(f);
  // Swept before anyone subscribes, so its first read is of the rollup.
  await runs.shroud();
  const ownerIndex = await f.device(f.home);
  await ownerIndex.subscribe({ view: "index" });
  const ownIndex = await f.device(f.penelope);
  await ownIndex.subscribe({ view: "index" });

  const ownRun = await (await f.device(f.penelope)).subscribe({ view: "run", runId: "shroud" });
  expect(
    ownRun.spans.map((s: Frame) => s.spanId),
    "ACCOUNT_STREAMS_ACCEPTED_ROLLUP_RUN",
  ).toEqual(["shroud:index"]);
  const ownerRun = await (await f.device(f.home)).subscribe({ view: "run", runId: "shroud" });
  expect(ownerRun, "OWNER_ACCEPTED_ROLLUP_RUN_IS_UNKNOWN").toEqual(unknownRun("shroud"));

  runs.weave();
  runs.host();
  f.stream.pump();
  const rows = (socket: { deltas(): Frame[] }, runId: string) =>
    socket
      .deltas()
      .filter((d) => d.runId === runId)
      .map((d) => d.span?.spanId);
  expect(rows(ownIndex, "weave"), "ACCOUNT_RECEIVES_ACCEPTED_OPEN_ROOT").toEqual(["weave:turn"]);
  expect(rows(ownerIndex, "weave"), "OWNER_RECEIVES_NO_ACCEPTED_OPEN_ROOT").toEqual([]);
  expect(rows(ownerIndex, "harbour"), "OWNER_RECEIVES_UNATTRIBUTED_ROOT").toEqual(["harbour:root"]);
  expect(rows(ownIndex, "harbour"), "ACCOUNT_RECEIVES_NO_UNATTRIBUTED_ROOT").toEqual([]);

  const ownSnapshot = await (await f.device(f.penelope)).subscribe({ view: "index" });
  expect(
    ownSnapshot.spans.map((s: Frame) => s.runId),
    "ACCOUNT_INDEX_HOLDS_ACCEPTED_OPEN_ROOT",
  ).toEqual(["weave"]);
  const ownerSnapshot = await (await f.device(f.home)).subscribe({ view: "index" });
  expect(
    ownerSnapshot.spans.map((s: Frame) => s.runId),
    "OWNER_INDEX_HOLDS_ONLY_UNATTRIBUTED_ROOT",
  ).toEqual(["harbour"]);
});

test("a host-material run summary carries no lifecycle of another account's turn, live or in history", async () => {
  const f = fixture();
  const writer = createActivityStore(f.db, { writer: "loom-test" });
  // Two turns the host accepted for Penelope whose runs name the loom's
  // scheduled-jobs principal: host material, while their lifecycles stay hers.
  // No production path writes such a run (a turn's root names its accepted
  // principal); the summary's own lifecycle check is what this exercises.
  const system = scheduledJobsPrincipal(f.db);
  for (const turnId of ["loom-night", "loom-shift"]) {
    createTurnLifecycle(
      writer,
      turnId,
      "penelope-loom",
      Date.now(),
      () => {},
      undefined,
      f.penelope.id,
    );
    writer.startSpan({
      spanId: `${turnId}:root`,
      runId: turnId,
      name: "cron loom",
      kind: "cron",
      origin: "cron",
      jobName: "loom",
      sessionId: "penelope-loom",
      principalId: system.id,
    });
  }
  writer.endSpan("loom-night:root", { outcome: "error", reason: "the loom unravelled" });
  writer.rollupRun("loom-night");

  const owner = await (await f.rest(f.home).request("/activity/runs")).json();
  const live = owner.live.find((r: Frame) => r.runId === "loom-shift");
  expect(live, "OWNER_LISTS_SYSTEM_ROOTED_LIVE_RUN").toBeDefined();
  expect(live.lifecycle, "OWNER_LIVE_SUMMARY_CARRIES_NO_OTHER_ACCOUNT_LIFECYCLE").toBeUndefined();
  const history = owner.history.find((r: Frame) => r.runId === "loom-night");
  expect(history, "OWNER_LISTS_SYSTEM_ROOTED_ROLLUP").toBeDefined();
  expect(
    history.lifecycle,
    "OWNER_HISTORY_SUMMARY_CARRIES_NO_OTHER_ACCOUNT_LIFECYCLE",
  ).toBeUndefined();
  expect(owner.lifecycles, "OWNER_LISTS_NO_OTHER_ACCOUNT_LIFECYCLE").toEqual([]);
  expect(JSON.stringify(owner), "OWNER_LIST_NAMES_NO_OTHER_ACCOUNT_LIFECYCLE").not.toContain(
    "lifecycle:",
  );

  // Penelope's own list still carries both of her lifecycles.
  const own = await (await f.rest(f.penelope).request("/activity/runs")).json();
  expect(own.lifecycles.map((l: Frame) => l.turnId).sort(), "ACCOUNT_LISTS_OWN_LIFECYCLES").toEqual(
    ["loom-night", "loom-shift"],
  );
});

test("a run subscription to another account's run is answered exactly as one naming an unknown run, while the subscriber's own run is open", async () => {
  const f = fixture();
  const writer = createActivityStore(f.db, { writer: "loom-test" });
  writer.startSpan({
    spanId: "loom:turn",
    runId: "loom",
    name: "invoke_agent",
    kind: "turn",
    origin: "session",
    sessionId: "penelope-loom",
    principalId: f.penelope.id,
  });
  // The owner's own turn is open: an index view would list its root.
  const { runId } = await startOwnersTurn(f);

  const denied = await f.device(f.home);
  await denied.subscribe({ view: "run", runId: "loom" });
  const unknown = await f.device(f.home);
  await unknown.subscribe({ view: "run", runId: "never-recorded" });
  expect(JSON.stringify(denied.activity()), "DENIED_RUN_FRAMES_ARE_UNKNOWN_RUN_FRAMES").toBe(
    JSON.stringify(unknown.activity()).replaceAll("never-recorded", "loom"),
  );
  expect(denied.activity(), "DENIED_RUN_IS_AN_EMPTY_RUN_SNAPSHOT").toEqual([unknownRun("loom")]);

  f.release();
  await until(() => f.store.runRollup?.(runId) != null);
});

test("an unresolved lifecycle of a pruned owner login hides only itself: the account still lists the login's attributable lifecycles", async () => {
  const f = fixture();
  const { runId } = await startOwnersTurn(f);
  f.release();
  await until(() => f.store.runRollup?.(runId) != null);
  // A second turn of the same login, refused before any span or rollup was
  // written: only its lifecycle names the login.
  const writer = createActivityStore(f.db, { writer: "admission-test" });
  createTurnLifecycle(
    writer,
    "refused",
    SESSION,
    Date.now(),
    () => {},
    undefined,
    f.ship.id,
  ).finish("interrupted", "cancelled before admission");
  // The ship's login is pruned. The completed turn's rollup still says it
  // was an owner login (migration 012); the refused turn says nothing.
  f.db.query("DELETE FROM principals WHERE id = ?").run(f.ship.id);
  f.stream.dropFor(f.ship.id);
  f.stream.pump();
  expect(f.stream.subscriptionCount(), "NOBODY_SUBSCRIBED").toBe(0);

  const owner = await (await f.rest(f.home).request("/activity/runs")).json();
  expect(
    owner.lifecycles.map((l: Frame) => l.turnId),
    "PRUNED_LOGIN_KEEPS_ATTRIBUTABLE_LIFECYCLE",
  ).toEqual([runId]);
  // Chosen before the limit: the newer unresolved lifecycle never takes the page.
  const page = await (await f.rest(f.home).request("/activity/runs?limit=1")).json();
  expect(
    page.lifecycles.map((l: Frame) => l.turnId),
    "PRUNED_LOGIN_PAGE_HOLDS_ATTRIBUTABLE_LIFECYCLE",
  ).toEqual([runId]);
  const index = await (await f.device(f.home)).subscribe({ view: "index" });
  expect(
    index.lifecycles.map((l: Frame) => l.turnId),
    "PRUNED_LOGIN_INDEX_KEEPS_ATTRIBUTABLE_LIFECYCLE",
  ).toEqual([runId]);
  const session = await (await f.device(f.home)).subscribe({ view: "session", sessionId: SESSION });
  expect(
    session.lifecycles.map((l: Frame) => l.turnId),
    "PRUNED_LOGIN_SESSION_KEEPS_ATTRIBUTABLE_LIFECYCLE",
  ).toEqual([runId]);
});
