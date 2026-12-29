/**
 * A turn's `query_activity` reads only what the turn's account may read
 * (#5942), by the rule the Activity stream and REST reads follow (#5933): a
 * run reaches the account of the principal that started it, and host material
 * (the loom's scheduled job, a native stage's receipts, a run nobody started)
 * and the host-wide aggregates (the notification inbox, the stored digest)
 * reach the host's owner only. Odysseus signs in on the ship and again at
 * Ithaca, one owner account on two devices. Penelope reaches the host as a
 * proxy user and Mentor as a delegated agent: each is its own account. The
 * fixture's auth mode is `proxy` unless a test names another.
 *
 * Each turn runs through a real `WsHost` and calls the tool as both backends
 * do (`handleQueryActivity` over the turn's own bridge), and the host's
 * Activity runtime is the one `createApp` builds, so what a turn reads here is
 * what production answers its model.
 */
import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import type { Logger } from "@opentelemetry/api-logs";
import { handleQueryActivity, type StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import type { QueryActivityInput } from "@schlessera/brain-ui-sdk/tool-contracts";

import { until } from "../../../tests/helpers/until";
import { generateActivityDigest } from "../src/activity/digest";
import { createActivityRuntime } from "../src/activity/runtime";
import { createActivityStore } from "../src/activity/store";
import { createTurnLifecycle } from "../src/activity/turn-lifecycle";
import { createStaticBackendRegistry } from "../src/agent/backend";
import type { AppEnv } from "../src/app-env";
import { startCronSpan } from "../src/cron/activity";
import { createUiDb } from "../src/db/client";
import {
  createPrincipal,
  isUsablePrincipal,
  resolveAmbientPrincipal,
  resolvePrincipal,
  revokePrincipal,
  type Principal,
} from "../src/db/principals";
import { recordGovernanceEvent, type GovernanceEventPayload } from "../src/governance/events";
import type { AuthMode } from "../src/middleware/auth";
import { createActivityRoutes } from "../src/routes/activity";
import type { WSContext } from "../src/ws/clients";
import { createWsHandlers } from "../src/ws/connection";
import { WsHost } from "../src/ws/host";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { everyRun, hostOwnerRule } from "./helpers/activity-viewer";
import { makeFakeBackend, resultFrame } from "./helpers/fake-backend";
import { hostBrain } from "./helpers/host-brain";

type Frame = Record<string, any>;

const quietLog = { emit() {} } as unknown as Logger;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Every list and aggregate scope the tool has, with a window wide enough for every seeded record. */
const SCOPES: QueryActivityInput[] = [
  { scope: "running" },
  { scope: "recent", hoursBack: 2160, limit: 100 },
  { scope: "rollups", hoursBack: 2160 },
  { scope: "inbox", limit: 100 },
  { scope: "roadblocks", hoursBack: 2160, remedy: "all", limit: 100 },
];

/** One roadblock episode, signed with whose turn it is. */
function roadblock(signature: string): GovernanceEventPayload<"roadblock"> {
  return {
    category: "retry",
    family: "ithaca",
    signature,
    failures: [{ toolCallId: null, category: "retry", signature }],
    resolution: null,
    remedy: "capability",
    waste: { tokens: null, costUsd: null, ms: 10 },
    eventIds: [],
  };
}

/**
 * One host under `authMode`, whose owner is the principal the host's owner
 * rule admits, as `createApp` wires it. `authorized` replaces the host's live
 * authority check, for a test of what the query itself refuses.
 */
function fixture(
  authMode: AuthMode = "proxy",
  { authorized }: { authorized?: (principalId: string) => boolean } = {},
) {
  const db = createUiDb(":memory:");
  const runtime = createActivityRuntime(db, { log: quietLog });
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

  // Each account's finished run (with its failure reason), its open run and a
  // roadblock of its finished turn.
  const seed = createActivityStore(db, { writer: "ithaca-seed" });
  const open = (runId: string, principalId: string | undefined) =>
    seed.startSpan({
      spanId: `${runId}:root`,
      runId,
      name: "invoke_agent",
      kind: "turn",
      origin: "session",
      sessionId: `${runId}-session`,
      ...(principalId ? { principalId } : {}),
    });
  const finished = (runId: string, principalId: string | undefined, reason: string) => {
    open(runId, principalId);
    seed.endSpan(`${runId}:root`, { outcome: "error", reason });
    seed.rollupRun(runId);
  };
  const episode = (turnId: string | null, signature: string) =>
    recordGovernanceEvent(db, {
      kind: "roadblock",
      payload: roadblock(signature),
      sessionId: null,
      turnId,
      actor: turnId === null ? "server" : "interactive",
      model: null,
      profile: null,
    });

  finished("ship-voyage", ship.id, "the suitors feast in the hall");
  open("ship-watch", ship.id);
  episode("ship-voyage", "odysseus:the bow will not string");
  // A turn the host accepted for the ship and refused: only its lifecycle exists.
  createTurnLifecycle(seed, "ship-refused", null, Date.now(), () => {}, undefined, ship.id).finish(
    "denied",
  );

  finished("penelope-loom", penelope.id, "the shroud unwoven at night");
  open("penelope-watch", penelope.id);
  episode("penelope-loom", "penelope:the shroud unravels");

  finished("mentor-counsel", mentor.id, "Telemachus did not listen");
  open("mentor-watch", mentor.id);
  episode("mentor-counsel", "mentor:counsel unheeded");

  // Host material: the loom's scheduled job (a system principal's), a native
  // stage's receipts and an open run nobody started, and a roadblock no turn names.
  const loom = startCronSpan(db, seed, "loom");
  seed.endSpan(loom.rootSpanId, { outcome: "error", reason: "the loom job unravelled" });
  seed.rollupRun(loom.runId);
  episode(loom.runId, "loom:the job unravelled");
  finished("native-stage:argo", undefined, "Argos waits at the gate");
  open("harbour-watch", undefined);
  episode(null, "harbour:the writer gate stuck");

  const runs = {
    owner: ["ship-voyage", "ship-watch"],
    penelope: ["penelope-loom", "penelope-watch"],
    mentor: ["mentor-counsel", "mentor-watch"],
    host: [loom.runId, "native-stage:argo", "harbour-watch"],
  };
  const reasons = {
    owner: ["the suitors feast"],
    penelope: ["the shroud unwoven"],
    mentor: ["Telemachus did not listen"],
    host: ["the loom job unravelled", "Argos waits"],
  };
  const signatures = {
    owner: ["odysseus:the bow will not string"],
    penelope: ["penelope:the shroud unravels"],
    mentor: ["mentor:counsel unheeded"],
    host: ["harbour:the writer gate stuck", "loom:the job unravelled"],
  };

  /** The scopes the running turn asks and what it was answered; `turnId` is its own run. */
  let asking: QueryActivityInput[] = [];
  let answered: { turnId: string; texts: string[]; results: Frame[] } | undefined;
  let sessions = 0;
  const backend = makeFakeBackend({
    id: "fake",
    async startTurn(request: StartTurnRequest) {
      const sessionId = `ithaca-${++sessions}`;
      request.bridge.emit({ type: "session_info", sessionId, isNew: true });
      const texts: string[] = [];
      const results: Frame[] = [];
      for (const input of asking) {
        try {
          const text = await handleQueryActivity(input, request.bridge);
          texts.push(text);
          results.push(JSON.parse(text.split("\n").slice(2, -1).join("\n")) as Frame);
        } catch (error) {
          texts.push(String(error));
          results.push({ thrown: String(error) });
        }
      }
      answered = { turnId: request.turnId ?? "", texts, results };
      request.bridge.emit(resultFrame(sessionId));
    },
  });
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog: createSessionCatalog(() => db),
    activity: { store: runtime.store, stream: runtime.stream, query: runtime.query },
    // The host's owner, as `createApp` passes it (#5933).
    googleOwner: hostOwner,
    isPrincipalAuthorized:
      authorized ??
      ((id) => {
        const found = resolvePrincipal(db, id);
        return found !== null && isUsablePrincipal(found, Date.now());
      }),
  });
  cleanups.push(() => db.close());
  cleanups.push(() => runtime.close());
  cleanups.push(() => host.close());

  /** One turn of `principal`, calling the tool with `inputs`; its answers in order. */
  const ask = async (principal: Principal, inputs: QueryActivityInput[]) => {
    asking = inputs;
    answered = undefined;
    const frames: Frame[] = [];
    const ws = {
      send: (data: string) => frames.push(JSON.parse(data) as Frame),
      close: () => {},
      readyState: 1,
    } as unknown as WSContext;
    const handlers = createWsHandlers(host, principal);
    await handlers.onOpen(undefined as never, ws);
    await handlers.onMessage(
      {
        data: JSON.stringify({ type: "chat_message", text: "What has happened on Ithaca?" }),
      } as MessageEvent,
      ws,
    );
    await until(
      () => answered !== undefined,
      () => JSON.stringify(frames),
    );
    await until(
      () => frames.some((f) => f.type === "result"),
      () => JSON.stringify(frames),
    );
    return answered!;
  };

  /** The REST routes as the auth guard serves them to `principal`. */
  const rest = (principal: Principal) =>
    new Hono<AppEnv>()
      .use("*", async (c, next) => {
        c.set("principal", principal);
        await next();
      })
      .route(
        "/",
        createActivityRoutes({ db, store: runtime.store, notifier: runtime.notifier, hostOwner }),
      );

  return { db, runtime, ship, home, mentor, penelope, runs, reasons, signatures, ask, rest };
}

/** The inbox's failure intents and the stored digest, which only the host's owner reads. */
async function hostAggregates(f: ReturnType<typeof fixture>) {
  await f.runtime.notifier.tick();
  expect(f.runtime.notifier.inbox().length, "INBOX_HOLDS_THE_FAILURES").toBeGreaterThan(0);
  generateActivityDigest(f.db, Date.now() + 1);
}

/** The run ids the two list scopes named, apart from the asking turn's own run. */
function listed(answer: { turnId: string; results: Frame[] }) {
  const [running, recent] = answer.results;
  const others = (runs: Frame[]) =>
    runs.map((r) => r.runId as string).filter((id) => id !== answer.turnId);
  return {
    running: others(running!.running),
    recentRunning: others(recent!.running),
    finished: recent!.finished.map((r: Frame) => r.runId as string),
  };
}

/** What the tool answers a run nobody ever recorded. */
const unknownRun = (runId: string) => ({ error: `unknown run ${runId}` });

/**
 * `reader`'s turn reads its own account's runs and nothing else: no other
 * account's run and no host material, in any scope (#5942).
 */
async function readsOnlyItsOwn(
  f: ReturnType<typeof fixture>,
  reader: Principal,
  own: "penelope" | "mentor",
  label: string,
) {
  await hostAggregates(f);
  const others = (["owner", "penelope", "mentor", "host"] as const).filter((k) => k !== own);
  const foreign = others.flatMap((k) => f.runs[k]);
  const [ownFinished, ownOpen] = f.runs[own];
  const reads = [ownFinished!, ...foreign, "ship-refused", "never-recorded"];
  const answer = await f.ask(reader, [
    ...SCOPES,
    ...reads.map((runId) => ({ scope: "run" as const, runId })),
  ]);
  const [running, recent, rollups, inbox, roadblocks, ...runReads] = answer.results;
  for (const result of answer.results)
    expect(result.thrown, `${label}_TOOL_ANSWERS`).toBeUndefined();

  const lists = listed(answer);
  expect(lists.running, `${label}_RUNNING_HOLDS_ONLY_OWN_RUNS`).toEqual([ownOpen!]);
  expect(lists.recentRunning, `${label}_RECENT_RUNNING_HOLDS_ONLY_OWN_RUNS`).toEqual([ownOpen!]);
  expect(lists.finished, `${label}_RECENT_FINISHED_HOLDS_ONLY_OWN_RUNS`).toEqual([ownFinished!]);
  for (const run of [...running!.running, ...recent!.running, ...recent!.finished])
    expect(run.principalId, `${label}_EVERY_LISTED_RUN_IS_ITS_OWN`).toBe(reader.id);

  // Its own run reads in full; another account's, host material and the
  // owner's lifecycle-only turn are answered as a run nobody recorded.
  const [ownRead, ...otherReads] = runReads;
  expect(ownRead, `${label}_READS_ITS_OWN_RUN`).toMatchObject({
    runId: ownFinished,
    failureReason: expect.any(String),
  });
  for (const [index, read] of otherReads.entries())
    expect(read, `${label}_RUN_READ_OF_ANOTHER_IS_UNKNOWN`).toEqual(unknownRun(reads[index + 1]!));

  expect(rollups, `${label}_ROLLUPS_COUNT_OWN_RUNS`).toMatchObject({ runs: 1, failures: 1 });
  expect(rollups!.lastDigestAt, `${label}_ROLLUPS_HAVE_NO_DIGEST`).toBeUndefined();
  expect(inbox, `${label}_INBOX_EMPTY`).toEqual({ intents: [] });
  expect(
    roadblocks!.byCount.map((g: Frame) => g.signature),
    `${label}_ROADBLOCKS_ONLY_OWN`,
  ).toEqual(f.signatures[own]);
  expect(roadblocks, `${label}_ROADBLOCK_TOTALS_ONLY_OWN`).toMatchObject({
    episodes: 1,
    totalGroups: 1,
  });
  expect(roadblocks!.byCount[0].exampleTurnIds, `${label}_ROADBLOCK_EXAMPLES_ONLY_OWN`).toEqual([
    ownFinished,
  ]);

  // Nothing a list or an aggregate handed the model names another account's
  // run or host material. (A run read echoes the id the model asked for.)
  const text = answer.texts.slice(0, SCOPES.length).join("\n");
  for (const name of [
    ...foreign,
    ...others.flatMap((k) => f.signatures[k]),
    ...others.flatMap((k) => f.reasons[k]),
  ])
    expect(text, `${label}_TOOL_TEXT_NAMES_NOTHING_FOREIGN ${name}`).not.toContain(name);
}

test("a proxy user's turn reads only its own account's runs and no host material, in every query_activity scope", async () => {
  const f = fixture();
  await readsOnlyItsOwn(f, f.penelope, "penelope", "PROXY");
});

test("a delegated agent's turn reads only its own runs and no host material, in every query_activity scope", async () => {
  const f = fixture();
  await readsOnlyItsOwn(f, f.mentor, "mentor", "AGENT");
});

test("an owner turn reads through query_activity what the owner reads over REST", async () => {
  const f = fixture();
  await hostAggregates(f);
  // The other login of the owner's account asks: the ship's runs are its account's.
  // What it reads over REST, read before its turn starts so both see the same runs.
  const reads = [...f.runs.owner, ...f.runs.host, ...f.runs.penelope, ...f.runs.mentor];
  const restReads = await Promise.all(
    [...reads, "ship-refused"].map(
      async (runId) => (await f.rest(f.home).request(`/activity/runs/${runId}`)).status,
    ),
  );
  const list = await (await f.rest(f.home).request("/activity/runs")).json();
  const restRollups = await (await f.rest(f.home).request("/activity/rollups?days=90")).json();
  const digest = await (await f.rest(f.home).request("/activity/digest")).json();
  const restInbox = await (await f.rest(f.home).request("/activity/inbox")).json();
  const answer = await f.ask(f.home, [
    ...SCOPES,
    ...[...reads, "ship-refused"].map((runId) => ({ scope: "run" as const, runId })),
  ]);
  const [, , rollups, inbox, roadblocks, ...runReads] = answer.results;
  for (const result of answer.results) expect(result.thrown, "OWNER_TOOL_ANSWERS").toBeUndefined();

  // Runs: the same runs the owner lists over REST.
  const restRuns = [...list.live, ...list.history].map((r: Frame) => r.runId as string);
  const lists = listed(answer);
  expect([...lists.running, ...lists.finished].sort(), "OWNER_TOOL_RUNS_MATCH_REST").toEqual(
    restRuns.sort(),
  );
  expect(
    [...lists.running, ...lists.finished].sort(),
    "OWNER_READS_OWN_ACCOUNT_AND_HOST_MATERIAL",
  ).toEqual([...f.runs.owner, ...f.runs.host].sort());
  expect(lists.recentRunning.sort(), "OWNER_RECENT_RUNNING_MATCHES_RUNNING").toEqual(
    [...lists.running].sort(),
  );

  // Run reads: readable exactly when REST reads it.
  expect(
    runReads.map((read) => read.error === undefined),
    "OWNER_RUN_READS_MATCH_REST",
  ).toEqual(restReads.map((status) => status === 200));
  expect(runReads.at(-1), "OWNER_READS_ITS_LIFECYCLE_ONLY_TURN").toEqual({
    runId: "ship-refused",
  });

  // Aggregates: the same runs, the stored digest and the inbox the owner reads over REST.
  const restDays = restRollups.days.reduce((n: number, d: Frame) => n + d.runs, 0);
  expect(rollups!.runs, "OWNER_ROLLUPS_MATCH_REST").toBe(restDays);
  expect(rollups!.runs, "OWNER_ROLLUPS_COUNT_OWN_AND_HOST").toBe(3);
  expect(digest.digest, "OWNER_REST_DIGEST").not.toBeNull();
  expect(rollups!.lastDigestAt, "OWNER_ROLLUPS_NAME_THE_DIGEST").toBe(
    new Date(digest.digest.generatedAt).toISOString(),
  );
  expect(
    inbox!.intents.map((i: Frame) => i.runId),
    "OWNER_INBOX_MATCHES_REST",
  ).toEqual(restInbox.intents.map((i: Frame) => i.runId));
  expect(inbox!.intents.length, "OWNER_INBOX_HOLDS_INTENTS").toBeGreaterThan(0);

  // Roadblocks: its account's turns and host material, never another account's turns.
  expect(
    roadblocks!.byCount.map((g: Frame) => g.signature).sort(),
    "OWNER_ROADBLOCKS_OWN_AND_HOST",
  ).toEqual([...f.signatures.owner, ...f.signatures.host].sort());
});

test("under the none auth mode the operator's turn reads host material, and a delegated agent's does not", async () => {
  const f = fixture("none");
  await hostAggregates(f);
  const operator = resolveAmbientPrincipal(f.db, "none", "No authentication", "No authentication");
  const reads = f.runs.host.map((runId) => ({ scope: "run" as const, runId }));
  const answer = await f.ask(operator, [...SCOPES, ...reads]);
  const [, , rollups, inbox, roadblocks, ...runReads] = answer.results;
  const lists = listed(answer);
  expect([...lists.running, ...lists.finished].sort(), "OPERATOR_READS_HOST_MATERIAL").toEqual(
    [...f.runs.host].sort(),
  );
  for (const read of runReads) expect(read.error, "OPERATOR_READS_HOST_RUNS").toBeUndefined();
  expect(rollups!.lastDigestAt, "OPERATOR_READS_THE_DIGEST").toEqual(expect.any(String));
  expect(inbox!.intents.length, "OPERATOR_READS_THE_INBOX").toBeGreaterThan(0);
  expect(
    roadblocks!.byCount.map((g: Frame) => g.signature).sort(),
    "OPERATOR_READS_HOST_ROADBLOCKS",
  ).toEqual([...f.signatures.host].sort());

  await readsOnlyItsOwn(f, f.mentor, "mentor", "NONE_MODE_AGENT");
});

test("a turn whose principal was revoked reads nothing, answered as an empty record", async () => {
  // The host's live authority would stop the turn first; this is the query's own check.
  const f = fixture("proxy", { authorized: () => true });
  await hostAggregates(f);
  expect(revokePrincipal(f.db, f.mentor.id, Date.now()), "MENTOR_REVOKED").toEqual([f.mentor.id]);
  const answer = await f.ask(f.mentor, [...SCOPES, { scope: "run", runId: "mentor-counsel" }]);
  const [running, recent, rollups, inbox, roadblocks, run] = answer.results;
  expect(running, "REVOKED_TURN_READS_NO_RUNNING_RUN").toEqual({ running: [] });
  expect(recent, "REVOKED_TURN_READS_NO_RECENT_RUN").toMatchObject({ running: [], finished: [] });
  expect(rollups, "REVOKED_TURN_COUNTS_NO_RUN").toMatchObject({ runs: 0, failures: 0 });
  expect(rollups!.lastDigestAt, "REVOKED_TURN_READS_NO_DIGEST").toBeUndefined();
  expect(inbox, "REVOKED_TURN_READS_NO_INBOX").toEqual({ intents: [] });
  expect(roadblocks, "REVOKED_TURN_READS_NO_ROADBLOCK").toMatchObject({
    episodes: 0,
    totalGroups: 0,
    byCount: [],
  });
  expect(run, "REVOKED_TURN_READS_NO_RUN").toEqual(unknownRun("mentor-counsel"));
});

test("a caller whose principal the host does not know reads nothing, even through a reader that sees every run", async () => {
  const f = fixture();
  await hostAggregates(f);
  const caller = { principalId: "nobody-on-ithaca", viewer: () => everyRun("nobody-on-ithaca") };
  const answers = [...SCOPES, { scope: "run" as const, runId: "ship-voyage" }].map((query) =>
    f.runtime.query(query, caller as never),
  );
  const [running, recent, rollups, inbox, roadblocks, run] = answers as Frame[];
  expect(running, "UNKNOWN_PRINCIPAL_READS_NO_RUNNING_RUN").toEqual({ running: [] });
  expect(recent, "UNKNOWN_PRINCIPAL_READS_NO_RECENT_RUN").toMatchObject({
    running: [],
    finished: [],
  });
  expect(rollups, "UNKNOWN_PRINCIPAL_COUNTS_NO_RUN").toMatchObject({ runs: 0 });
  expect(rollups!.lastDigestAt, "UNKNOWN_PRINCIPAL_READS_NO_DIGEST").toBeUndefined();
  expect(inbox, "UNKNOWN_PRINCIPAL_READS_NO_INBOX").toEqual({ intents: [] });
  expect(roadblocks, "UNKNOWN_PRINCIPAL_READS_NO_ROADBLOCK").toMatchObject({ episodes: 0 });
  expect(run, "UNKNOWN_PRINCIPAL_READS_NO_RUN").toEqual(unknownRun("ship-voyage"));
});

/**
 * Penelope's turns whose runs neither a root nor a rollup attributes (#5933):
 * `penelope-shroud`, whose only span names nobody and was closed into a
 * rollup that names nobody, with a roadblock of its turn; and
 * `penelope-weave`, still running, whose open root names nobody. The host
 * accepted both for her, so both are hers.
 */
function acceptedUnattributed(f: ReturnType<typeof fixture>) {
  const writer = createActivityStore(f.db, { writer: "loom-seed" });
  for (const turnId of ["penelope-shroud", "penelope-weave"])
    createTurnLifecycle(
      writer,
      turnId,
      `${turnId}-session`,
      Date.now(),
      () => {},
      undefined,
      f.penelope.id,
    );
  writer.startSpan({
    spanId: "penelope-shroud:index",
    runId: "penelope-shroud",
    parentSpanId: "penelope-shroud:turn",
    name: "Index update",
    kind: "tool",
    origin: "session",
    sessionId: "penelope-shroud-session",
  });
  writer.endSpan("penelope-shroud:index", { outcome: "error", reason: "the shroud left unwoven" });
  writer.rollupRun("penelope-shroud");
  writer.startSpan({
    spanId: "penelope-weave:root",
    runId: "penelope-weave",
    name: "invoke_agent",
    kind: "turn",
    origin: "session",
    sessionId: "penelope-weave-session",
  });
  recordGovernanceEvent(f.db, {
    kind: "roadblock",
    payload: roadblock("penelope:the shroud left unwoven"),
    sessionId: null,
    turnId: "penelope-shroud",
    actor: "interactive",
    model: null,
    profile: null,
  });
  return { runs: ["penelope-shroud", "penelope-weave"] };
}

test("a proxy user's turn reads its accepted turn's run whose root or rollup names nobody, in recent, run and rollups, as REST lists it", async () => {
  const f = fixture();
  const seeded = acceptedUnattributed(f);
  const list = await (await f.rest(f.penelope).request("/activity/runs")).json();
  const answer = await f.ask(f.penelope, [
    ...SCOPES,
    ...seeded.runs.map((runId) => ({ scope: "run" as const, runId })),
  ]);
  const [, , rollups, , , shroud, weave] = answer.results;
  const lists = listed(answer);
  expect(lists.running.sort(), "PROXY_RUNNING_LISTS_ACCEPTED_OPEN_RUN").toEqual([
    "penelope-watch",
    "penelope-weave",
  ]);
  expect(lists.recentRunning.sort(), "PROXY_RECENT_RUNNING_LISTS_ACCEPTED_OPEN_RUN").toEqual([
    "penelope-watch",
    "penelope-weave",
  ]);
  expect(lists.finished.sort(), "PROXY_RECENT_LISTS_ACCEPTED_ROLLUP").toEqual([
    "penelope-loom",
    "penelope-shroud",
  ]);
  expect(shroud, "PROXY_READS_ACCEPTED_ROLLUP_RUN").toMatchObject({
    runId: "penelope-shroud",
    failureReason: "the shroud left unwoven",
  });
  expect(
    weave!.spans?.map((s: Frame) => s.spanId),
    "PROXY_READS_ACCEPTED_OPEN_RUN",
  ).toEqual(["penelope-weave:root"]);
  expect(rollups, "PROXY_ROLLUPS_COUNT_ACCEPTED_RUN").toMatchObject({ runs: 2, failures: 2 });
  // The tool places each run as the REST list does.
  expect([...lists.running, ...lists.finished].sort(), "PROXY_TOOL_RUNS_MATCH_REST").toEqual(
    [...list.live, ...list.history].map((r: Frame) => r.runId as string).sort(),
  );
});

test("an owner turn reads none of another account's accepted runs whose root or rollup names nobody, in recent, run and rollups", async () => {
  const f = fixture();
  const seeded = acceptedUnattributed(f);
  const answer = await f.ask(f.home, [
    ...SCOPES,
    ...seeded.runs.map((runId) => ({ scope: "run" as const, runId })),
  ]);
  const [, , rollups, , , ...runReads] = answer.results;
  const lists = listed(answer);
  expect(
    [...lists.running, ...lists.recentRunning, ...lists.finished].filter((runId) =>
      seeded.runs.includes(runId),
    ),
    "OWNER_LISTS_NO_ACCEPTED_RUN",
  ).toEqual([]);
  expect(
    [...lists.running, ...lists.finished].sort(),
    "OWNER_STILL_READS_ITS_OWN_AND_HOST",
  ).toEqual([...f.runs.owner, ...f.runs.host].sort());
  for (const [index, read] of runReads.entries())
    expect(read, "OWNER_READ_OF_ACCEPTED_RUN_IS_UNKNOWN").toEqual(unknownRun(seeded.runs[index]!));
  expect(rollups, "OWNER_ROLLUPS_COUNT_NO_ACCEPTED_RUN").toMatchObject({ runs: 3, failures: 3 });
  expect(answer.texts.join("\n"), "OWNER_TOOL_TEXT_NAMES_NO_ACCEPTED_RUN").not.toContain(
    "the shroud left unwoven",
  );
});

test("a roadblock of a turn whose run names nobody counts for the turn's account, not for the owner", async () => {
  const f = fixture();
  acceptedUnattributed(f);
  const roadblocksOf = async (principal: Principal) => {
    const answer = await f.ask(principal, [SCOPES[4]!]);
    return answer.results[0]!;
  };
  const own = await roadblocksOf(f.penelope);
  expect(
    own.byCount.map((g: Frame) => g.signature).sort(),
    "PROXY_ROADBLOCKS_COUNT_ACCEPTED_TURN",
  ).toEqual(["penelope:the shroud left unwoven", "penelope:the shroud unravels"]);
  const owner = await roadblocksOf(f.home);
  expect(
    owner.byCount.map((g: Frame) => g.signature).sort(),
    "OWNER_ROADBLOCKS_SKIP_ACCEPTED_TURN",
  ).toEqual([...f.signatures.owner, ...f.signatures.host].sort());
});
