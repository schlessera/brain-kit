/**
 * A message that acts on a session admits only a principal whose account owns that chat (#5931), by the rule chat
 * deletion and the HTTP chat routes already use (`chatOwnedBy`): `session_resume` and everything it replays,
 * `chat_message` (a follow-up delivered or queued, a message joining a start, a start on a known session, a
 * handoff's source), `cancel` with or without a session, and `handoff_prepare`'s source. A session outside the
 * caller's account is answered exactly as a session that does not exist.
 *
 * Odysseus signs in on the ship and again at Ithaca, one account on two devices. Penelope reaches the host as a
 * proxy user and Mentor as a delegated agent: each is its own account. Every connection is a real `WsHost`
 * connection (`createWsHandlers`), as in #4594's `ws-turn-audience.test.ts`, so what a socket received is what
 * production sends it.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerHostBoundary } from "@schlessera/brain-host-runtime/internal";
import type { ServerMessage, SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type {
  AgentBackend,
  BackendBridge,
  StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";
import { until } from "../../../tests/helpers/until";
import { createActivityStore } from "../src/activity/store";
import { createOffloopActivityStore } from "../src/activity/store-writes";
import { createActivityStream } from "../src/activity/stream";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createRecordingObservability } from "../src/observability/index";
import { createUiDb } from "../src/db/client";
import {
  createPrincipal,
  isUsablePrincipal,
  resolveAmbientPrincipal,
  resolvePrincipal,
  type Principal,
} from "../src/db/principals";
import { openSqliteWriter } from "../src/db/write-worker";
import { recordGovernanceEvent } from "../src/governance/events";
import type { WSContext } from "../src/ws/clients";
import { createWsHandlers } from "../src/ws/connection";
import { WsHost } from "../src/ws/host";
import { createSessionCatalog } from "../src/ws/session-catalog";
import type { AuthMode } from "../src/middleware/auth";
import { hostBrain } from "./helpers/host-brain";

const SESSION = "ithaca-voyage";
/** An id no catalog, coordinator or backend knows: what an unknown session is told is the reference. */
const UNKNOWN = "voyage-never-sailed";
/** What the host tells a caller of a session it does not have (`requireKnownSession`). */
const NOT_AVAILABLE =
  "This conversation is not available on this host. Start a New conversation; your draft is kept.";
const HISTORY: SessionHistoryMessage[] = [
  { role: "user", content: "Set sail for Ithaca", toolCalls: [] },
  { role: "assistant", content: "The suitors crowd the hall at Ithaca.", toolCalls: [] },
];
const SUMMARY = "Odysseus sails for Ithaca; the suitors wait in the hall.";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Frame = ServerMessage & Record<string, unknown>;

/**
 * `activity`: the host keeps Activity over the same database, so a resume reads a chat's audit lines. `authMode`: the
 * host's auth mode, which places a chat with no ownership record (#5940), as `createApp` gives it to the catalog.
 */
async function fixture(options: { activity?: boolean; authMode?: AuthMode } = {}) {
  const db = createUiDb(":memory:");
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
  /** The ids each new chat takes, in start order; a resumed chat keeps its own. */
  const names = [SESSION, "loom-of-penelope", "hall-of-aeolus", "isle-of-calypso"];
  /** Chats this backend holds a transcript for. */
  const held = new Set<string>();
  const starts: StartTurnRequest[] = [];
  const histories: string[] = [];
  const followUps: string[] = [];
  const bridges: BackendBridge[] = [];
  /** Ends each started interactive turn, in start order, as its backend would on its own. */
  const finishers: (() => void)[] = [];
  /** While set, a start on a known session waits in routing (`resolveTurnTarget` lists profiles). */
  let routing: Promise<void> | undefined;
  /** While set, a new chat's turn runs before its backend names the session. */
  let announcing: Promise<void> | undefined;
  const backend: AgentBackend = {
    id: "fake",
    bridgeToolPrefix: "",
    capabilities: {
      resume: true,
      permissions: true,
      thinking: false,
      attachments: false,
      askUser: true,
      costReporting: false,
      concurrentSessions: true,
      followUp: true,
      autonomous: true,
    },
    async followUp({ sessionId, prompt }) {
      followUps.push(`${sessionId}: ${prompt}`);
    },
    async listProfiles() {
      await routing;
      return [{ id: "default", label: "Default" }];
    },
    async startTurn(request: StartTurnRequest) {
      starts.push(request);
      const { bridge, signal } = request;
      if (request.autonomous) {
        // The handoff summary: nonpersistent, it names no session.
        bridge.emit({ type: "text_delta", text: SUMMARY });
        bridge.emit({
          type: "result",
          sessionId: "summary",
          isError: false,
          outcome: "success",
          durationMs: 1,
          numTurns: 1,
        });
        return;
      }
      if (request.sessionId === undefined) await announcing;
      const sessionId = request.sessionId ?? names.shift()!;
      held.add(sessionId);
      bridge.emit({
        type: "session_info",
        sessionId,
        isNew: request.sessionId === undefined,
        providerId: "default",
      });
      bridges.push(bridge);
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        finishers.push(resolve);
      });
    },
    async listSessions() {
      return [];
    },
    async getHistory(sessionId: string) {
      histories.push(sessionId);
      return held.has(sessionId) ? HISTORY : [];
    },
  };
  const pricing = {
    resolve: () => ({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      estimate: false,
      source: "snapshot" as const,
    }),
  };
  const store = createActivityStore(db, { writer: "session-ownership", pricing });
  const observability = createRecordingObservability();
  const host = new WsHost({
    brainPath: hostBrain(),
    observability,
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog: createSessionCatalog(
      () => db,
      undefined,
      undefined,
      undefined,
      options.authMode ? { authMode: options.authMode } : {},
    ),
    googleOwner: (principal) => principal.kind === "owner",
    // As `createApp` wires it: a typed request from a usable principal binds the chat it creates to it (#3337).
    isPrincipalAuthorized: (id) => {
      const current = resolvePrincipal(db, id);
      return current !== null && isUsablePrincipal(current, Date.now());
    },
    ...(options.activity
      ? { activity: { store, stream: createActivityStream(store), governanceDb: db } }
      : {}),
  });
  // The summary run's worker-host probe: no worker starts here.
  const probe = spyOn(workerHostBoundary, "probe").mockReturnValue({ ok: true } as never);
  cleanups.push(() => db.close());
  cleanups.push(() => host.close());
  cleanups.push(() => probe.mockRestore());

  const device = async (principal: Principal) => {
    const frames: Frame[] = [];
    const ws: WSContext = { send: (data: string) => frames.push(JSON.parse(data) as Frame) };
    const handlers = createWsHandlers(host, principal);
    await handlers.onOpen(undefined as never, ws);
    const send = (frame: Record<string, unknown>) =>
      handlers.onMessage({ data: JSON.stringify(frame) } as MessageEvent, ws);
    let probes = 0;
    /** Every frame this socket sent before now has reached its handler: a ping is answered after them. */
    const flush = async () => {
      const probeId = `probe-${++probes}`;
      send({ type: "ping", probeId });
      await until(
        () => frames.some((frame) => frame.type === "pong" && frame.probeId === probeId),
        `${principal.label}'s pong`,
      );
    };
    send({
      type: "client_hello",
      protocolRev: 5,
      capabilities: { toolResolution: true, followUpQueue: true, followUpActions: true },
    });
    await flush();
    /** What this socket received in answer to `frame`, once `settled` holds of it (and every pong dropped). */
    const answer = async (
      frame: Record<string, unknown>,
      settled: (frames: Frame[]) => boolean,
      what: string,
    ) => {
      const from = frames.length;
      send(frame);
      await until(
        () => settled(frames.slice(from)),
        () => ({ what, frames: frames.slice(from) }),
      );
      await flush();
      return frames.slice(from).filter((x) => x.type !== "pong");
    };
    return {
      principal,
      frames,
      send,
      flush,
      answer,
      of: <T extends ServerMessage["type"]>(type: T) =>
        frames.filter((frame) => frame.type === type) as (Frame & { type: T })[],
    };
  };
  return {
    db,
    host,
    /** The WARNs the host logged about chat ownership it could not read. */
    unreadable: () =>
      observability.logs
        .find({ scope: "ws" })
        .filter((record) => String(record.body).startsWith("chat ownership unreadable")),
    starts,
    histories,
    followUps,
    bridges,
    finishers,
    ship,
    home,
    mentor,
    penelope,
    held,
    device,
    holdRouting() {
      let open!: () => void;
      routing = new Promise<void>((resolve) => {
        open = resolve;
      });
      return () => {
        routing = undefined;
        open();
      };
    },
    holdAnnouncement() {
      let open!: () => void;
      announcing = new Promise<void>((resolve) => {
        open = resolve;
      });
      return () => {
        announcing = undefined;
        open();
      };
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Device = Awaited<ReturnType<Fixture["device"]>>;

/** Odysseus starts a turn on the ship; it resolves once the turn's session is named and its row is stored. */
async function startVoyage(f: Fixture, ship: Device) {
  ship.send({ type: "chat_message", text: "Set sail for Ithaca", requestId: "voyage-1" });
  await until(() => f.bridges.length === 1 && ship.of("session_info").length === 1, "the turn");
  await f.host.catalog.settled?.();
  const turnId = ship.of("session_info")[0]!.turnId as string;
  expect(turnId, "VOYAGE_TURN_ID").toBeString();
  return { bridge: f.bridges[0]!, turnId };
}

/** Odysseus's voyage, ended: the chat is known and idle. */
async function finishedVoyage(f: Fixture, ship: Device) {
  await startVoyage(f, ship);
  f.finishers[0]!();
  await until(() => !f.host.coordinator.bySession.has(SESSION), "the voyage to end");
  await f.host.catalog.settled?.();
}

/** `frames` with every mention of `from` read as `to`: what a session's answer is, said of another id. */
const renamed = (frames: readonly Frame[], from: string, to: string) =>
  frames.map((frame) => JSON.stringify(frame).replaceAll(from, to));

/** A resume's answer has ended: its refusal, or the replay's closing status. */
const resumeSettled = (sessionId: string) => (frames: Frame[]) =>
  frames.some((x) => (x.type === "error" || x.type === "status") && x.sessionId === sessionId);

test("another account's session_resume of a chat is told exactly what an unknown session is told, and is replayed nothing of it", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  const { bridge } = await startVoyage(f, ship);
  // A pending card and a queued follow-up: the replay would carry both.
  void bridge.requestPermission({
    toolUseId: "sail",
    toolName: "Bash",
    input: { command: "hoist the sail" },
    kind: "tool",
  });
  await until(() => ship.of("tool_approval_request").length === 1, "the card");
  ship.send({ type: "chat_message", text: "Bring the bow", sessionId: SESSION, requestId: "bow" });
  await until(() => ship.of("session_queue").length > 0, "the queued follow-up");
  const reads = f.histories.filter((id) => id === SESSION).length;

  for (const [label, outsider] of [
    ["PENELOPE", penelope],
    ["MENTOR", mentor],
  ] as const) {
    const foreign = await outsider.answer(
      { type: "session_resume", sessionId: SESSION },
      resumeSettled(SESSION),
      `${label}'s resume`,
    );
    const unknown = await outsider.answer(
      { type: "session_resume", sessionId: UNKNOWN },
      resumeSettled(UNKNOWN),
      `${label}'s unknown resume`,
    );
    expect(unknown, `${label}_UNKNOWN_RESUME_IS_SESSION_NOT_FOUND`).toEqual([
      { type: "error", sessionId: UNKNOWN, code: "SESSION_NOT_FOUND", message: NOT_AVAILABLE },
    ]);
    // Byte for byte, every frame: no session_info, history, queue, status, card or mark.
    expect(renamed(foreign, SESSION, UNKNOWN), `${label}_RESUME_ANSWERED_AS_UNKNOWN`).toEqual(
      renamed(unknown, SESSION, UNKNOWN),
    );
  }
  expect(f.histories.filter((id) => id === SESSION).length, "FOREIGN_RESUME_READS_NO_HISTORY").toBe(
    reads,
  );

  // Another login of the owner's account is replayed the chat.
  const replay = await home.answer(
    { type: "session_resume", sessionId: SESSION },
    resumeSettled(SESSION),
    "Ithaca's resume",
  );
  const types = new Set(replay.map((x) => x.type));
  for (const type of [
    "session_info",
    "session_history",
    "tool_approval_request",
    "session_queue",
    "status",
  ] as const)
    expect(types.has(type), `HOME_RESUME_REPLAYS_${type.toUpperCase()}`).toBe(true);
});

/** One withheld card answer, as its call's audit line records it (`GoogleReadApprovalAudit`). */
const withheldCard = (toolUseId: string) => ({
  tool: "get_thread",
  answeredBy: "card",
  choice: null,
  reason: "stale_authority",
  withheld: true,
  toolUseId,
});

test("another account's session_resume of a Google chat replays no withheld card mark, from the host's memory or the chat's audit", async () => {
  const f = await fixture({ activity: true });
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope);
  const { turnId } = await startVoyage(f, ship);
  // The loom's mark is held in memory and in the audit; the hall's only in the audit, as after an eviction.
  f.host.coordinator.recordApprovalOutcome("google-read-loom", {
    outcome: "granted",
    principalId: f.ship.id,
    turnId,
    sessionId: SESSION,
    channel: "card",
  });
  f.host.coordinator.markApprovalWithheld("google-read-loom", turnId, {
    reason: "stale_authority",
  });
  for (const [callId, card] of [
    ["call-loom", "google-read-loom"],
    ["call-hall", "google-read-hall"],
  ] as const)
    recordGovernanceEvent(f.db, {
      kind: "google_call",
      payload: {
        callId,
        tool: "brain_google_gmail_read",
        operation: "gmail.thread.get",
        view: null,
        outcome: "refused",
        code: "approval_denied",
        reason: "stale_authority",
        approvals: [withheldCard(card)] as never,
      },
      sessionId: SESSION,
      turnId,
      actor: "interactive",
      model: null,
      profile: null,
    });

  const foreign = await penelope.answer(
    { type: "session_resume", sessionId: SESSION },
    resumeSettled(SESSION),
    "Penelope's resume",
  );
  expect(
    foreign.filter((x) => x.type === "tool_resolution"),
    "FOREIGN_RESUME_REPLAYS_NO_WITHHELD_MARK",
  ).toEqual([]);
  expect(foreign, "FOREIGN_GOOGLE_RESUME_ANSWERED_AS_UNKNOWN").toEqual([
    { type: "error", sessionId: SESSION, code: "SESSION_NOT_FOUND", message: NOT_AVAILABLE },
  ]);

  // The owner's other login is replayed both marks, the memory's and the audit's.
  const own = await home.answer(
    { type: "session_resume", sessionId: SESSION },
    resumeSettled(SESSION),
    "Ithaca's resume",
  );
  expect(
    own
      .filter((x) => x.type === "tool_resolution")
      .map((x) => x.toolUseId)
      .sort(),
    "HOME_RESUME_REPLAYS_MEMORY_AND_AUDIT_MARKS",
  ).toEqual(["google-read-hall", "google-read-loom"]);
});

test("another account's chat_message naming a chat delivers, queues, records and starts nothing in it", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  await startVoyage(f, ship);
  const running = f.host.coordinator.bySession.get(SESSION)!;
  expect(running.backendStarted, "VOYAGE_TAKES_LIVE_FOLLOW_UPS").toBe(true);
  const owners = () => [ship.frames.length, home.frames.length];
  const before = owners();
  /** The sender's answer, or (where nothing would answer it) the effect it would have had on the chat. */
  const refusedOr = (effect: () => boolean) => (frames: Frame[]) =>
    effect() || frames.some((x) => x.type === "error" || x.type === "status");

  for (const [label, outsider] of [
    ["PENELOPE", penelope],
    ["MENTOR", mentor],
  ] as const) {
    // A live follow-up: no requestId, so it would join the running turn.
    expect(
      await outsider.answer(
        { type: "chat_message", text: "Leave the suitors be", sessionId: SESSION },
        refusedOr(() => f.followUps.length > 0),
        `${label}'s follow-up`,
      ),
      `${label}_FOLLOW_UP_ANSWERED_AS_UNKNOWN`,
    ).toEqual([
      { type: "error", sessionId: SESSION, code: "SESSION_NOT_FOUND", message: NOT_AVAILABLE },
    ]);
    // A queued message, carrying an exchange the next prompt would take.
    expect(
      await outsider.answer(
        {
          type: "chat_message",
          text: "Weave the shroud",
          sessionId: SESSION,
          requestId: `${label}-queued`,
          localExchanges: [
            {
              id: `${label}-exchange`,
              command: "loom",
              prompt: "Loom",
              answer: { threads: 3 },
              context: "The shroud is unwoven each night.",
            },
          ],
        },
        refusedOr(() => running.queue.length > 0),
        `${label}'s queued message`,
      ),
      `${label}_QUEUED_MESSAGE_ANSWERED_AS_UNKNOWN`,
    ).toEqual([
      {
        type: "error",
        sessionId: SESSION,
        requestId: `${label}-queued`,
        code: "SESSION_NOT_FOUND",
        message: NOT_AVAILABLE,
      },
    ]);
  }
  await ship.flush();
  await home.flush();
  expect(f.followUps, "FOREIGN_FOLLOW_UP_DELIVERS_NOTHING").toEqual([]);
  expect(running.queue.length, "FOREIGN_MESSAGE_QUEUES_NOTHING").toBe(0);
  await f.host.catalog.settled?.();
  expect(
    f.host.catalog.takePendingLocalExchanges?.(SESSION) ?? [],
    "FOREIGN_MESSAGE_RECORDS_NO_EXCHANGE",
  ).toEqual([]);
  // Two frames each: the flushes' pongs, nothing of the outsiders' messages.
  expect(owners(), "OWNERS_SEE_NOTHING_OF_FOREIGN_MESSAGES").toEqual([
    before[0]! + 1,
    before[1]! + 1,
  ]);

  // A message joining a start on the known chat, and another account's cancel of that start.
  f.finishers[0]!();
  await until(() => !f.host.coordinator.bySession.has(SESSION), "the voyage to end");
  const open = f.holdRouting();
  ship.send({ type: "chat_message", text: "Home at last", sessionId: SESSION, requestId: "home" });
  await until(() => f.host.coordinator.startingBySession.has(SESSION), "the start");
  const starting = f.host.coordinator.startingBySession.get(SESSION)!;
  expect(
    await penelope.answer(
      { type: "chat_message", text: "Unravel it", sessionId: SESSION, requestId: "join" },
      refusedOr(() => starting.queue.length > 0),
      "Penelope's message to the start",
    ),
    "FOREIGN_MESSAGE_TO_A_START_ANSWERED_AS_UNKNOWN",
  ).toEqual([
    {
      type: "error",
      sessionId: SESSION,
      requestId: "join",
      code: "SESSION_NOT_FOUND",
      message: NOT_AVAILABLE,
    },
  ]);
  expect(starting.queue.length, "FOREIGN_MESSAGE_JOINS_NO_START").toBe(0);
  penelope.send({ type: "cancel", sessionId: SESSION });
  await penelope.flush();
  expect(starting.cancelled, "FOREIGN_CANCEL_LEAVES_THE_START").toBe(false);
  open();
  await until(() => f.bridges.length === 2, "the second turn");
  f.finishers[1]!();
  await until(() => !f.host.coordinator.bySession.has(SESSION), "the second turn to end");

  // A start on the known, idle chat.
  const starts = f.starts.length;
  expect(
    await penelope.answer(
      { type: "chat_message", text: "Sail it myself", sessionId: SESSION, requestId: "start" },
      refusedOr(() => f.starts.length > starts),
      "Penelope's start",
    ),
    "FOREIGN_START_ANSWERED_AS_UNKNOWN",
  ).toEqual([
    {
      type: "error",
      sessionId: SESSION,
      requestId: "start",
      code: "SESSION_NOT_FOUND",
      message: NOT_AVAILABLE,
    },
  ]);
  await f.host.catalog.settled?.();
  expect(f.starts.length, "FOREIGN_MESSAGE_STARTS_NO_TURN").toBe(starts);
});

test("another account's deletion of a pending follow-up is answered as for an unknown chat, and leaves it pending", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  await startVoyage(f, ship);
  await ship.answer(
    { type: "chat_message", text: "Trim the sail", sessionId: SESSION, requestId: "sail" },
    (frames) => frames.some((x) => x.type === "session_queue"),
    "the queued message",
  );
  const running = f.host.coordinator.bySession.get(SESSION)!;
  const { followUpId } = running.queue[0]!;
  const refused = (sessionId: string) => [
    {
      type: "follow_up_refused" as const,
      sessionId,
      followUpId: followUpId!,
      action: "withdraw" as const,
      code: "not_pending" as const,
      message: "This follow-up is no longer pending.",
    },
  ];
  await home.flush();
  const owners = [ship.frames.length, home.frames.length];
  for (const [label, outsider] of [
    ["PENELOPE", penelope],
    ["MENTOR", mentor],
  ] as const)
    for (const sessionId of [SESSION, "no-such-voyage"])
      expect(
        await outsider.answer(
          { type: "follow_up_withdraw", sessionId, followUpId },
          (frames) => frames.length > 0,
          `${label}'s deletion in ${sessionId}`,
        ),
        `${label}_DELETION_IN_${sessionId}_ANSWERED_AS_UNKNOWN`,
      ).toEqual(refused(sessionId));
  expect(
    running.queue.map((entry) => entry.followUpId),
    "FOREIGN_DELETION_LEAVES_THE_FOLLOW_UP",
  ).toEqual([followUpId]);
  expect(
    await penelope.answer(
      {
        type: "follow_up_move",
        sessionId: SESSION,
        followUpId: followUpId!,
        moveId: "mv-1",
        to: "first",
      },
      (frames) => frames.length > 0,
      "PENELOPE's move",
    ),
    "PENELOPE_MOVE_ANSWERED_AS_UNKNOWN",
  ).toEqual([{ ...refused(SESSION)[0]!, action: "move" as const, moveId: "mv-1" }]);
  await ship.flush();
  await home.flush();
  expect([ship.frames.length, home.frames.length], "OWNERS_SEE_NOTHING_OF_IT").toEqual(
    owners.map((n) => n + 1),
  );

  // The owner's other device may delete it.
  const answer = await home.answer(
    { type: "follow_up_withdraw", sessionId: SESSION, followUpId },
    (frames) => frames.some((x) => x.type === "session_queue"),
    "the owner's deletion",
  );
  expect(answer).toMatchObject([{ type: "session_queue", followUps: [] }]);
  expect(running.queue).toEqual([]);
});

test("another account's cancel, with or without a session, leaves a chat's turn running; a sole-turn cancel considers only the caller's own turns", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope),
    mentor = await f.device(f.mentor);
  await startVoyage(f, ship);
  const voyage = f.host.coordinator.bySession.get(SESSION)!;
  ship.send({ type: "chat_message", text: "Bring the bow", sessionId: SESSION, requestId: "bow" });
  await until(() => voyage.queue.length === 1, "the queued follow-up");

  for (const [label, outsider] of [
    ["PENELOPE", penelope],
    ["MENTOR", mentor],
  ] as const) {
    const from = outsider.frames.length;
    outsider.send({ type: "cancel", sessionId: SESSION });
    outsider.send({ type: "cancel", sessionId: UNKNOWN });
    outsider.send({ type: "cancel" });
    await outsider.flush();
    // What an unknown session's cancel is told: nothing.
    expect(
      outsider.frames.slice(from).filter((x) => x.type !== "pong"),
      `${label}_CANCEL_ANSWERED_AS_UNKNOWN`,
    ).toEqual([]);
  }
  expect(voyage.cancelled, "FOREIGN_CANCEL_LEAVES_TURN_RUNNING").toBe(false);
  expect(voyage.abortController.signal.aborted, "FOREIGN_CANCEL_ABORTS_NOTHING").toBe(false);
  expect(voyage.queue.length, "FOREIGN_CANCEL_KEEPS_THE_QUEUE").toBe(1);

  // Two turns now run: the ship's, and Penelope's own. A cancel without a session takes only the sender's.
  penelope.send({ type: "chat_message", text: "Weave by day", requestId: "loom" });
  await until(() => f.bridges.length === 2, "Penelope's turn");
  const loom = [...f.host.coordinator.running].find((turn) => turn !== voyage)!;
  const from = penelope.frames.length;
  penelope.send({ type: "cancel" });
  await penelope.flush();
  expect(
    penelope.frames.slice(from).filter((x) => x.type === "error"),
    "OWN_SOLE_CANCEL_IS_NOT_AMBIGUOUS",
  ).toEqual([]);
  expect(loom.cancelled, "OWN_SOLE_CANCEL_TAKES_OWN_TURN").toBe(true);
  expect(voyage.cancelled, "OWN_SOLE_CANCEL_LEAVES_ANOTHER_ACCOUNTS_TURN").toBe(false);

  // Another login of the owner's account stops the ship's turn without naming it.
  home.send({ type: "cancel" });
  await home.flush();
  expect(voyage.cancelled, "HOME_SOLE_CANCEL_STOPS_THE_VOYAGE").toBe(true);
});

test("a cancel without a session, before a new chat's session is named, takes the turn only for its starter's account", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope);
  const open = f.holdAnnouncement();
  ship.send({ type: "chat_message", text: "Set sail for Ithaca", requestId: "voyage-1" });
  await until(() => f.starts.length === 1, "the turn's start");
  const voyage = [...f.host.coordinator.running][0]!;
  expect(voyage.sessionId, "TURN_HAS_NO_SESSION_YET").toBeNull();
  const from = penelope.frames.length;
  penelope.send({ type: "cancel" });
  await penelope.flush();
  expect(voyage.cancelled, "FOREIGN_SOLE_CANCEL_LEAVES_UNNAMED_TURN").toBe(false);
  expect(
    penelope.frames.slice(from).filter((x) => x.type !== "pong"),
    "FOREIGN_SOLE_CANCEL_OF_UNNAMED_TURN_ANSWERED_AS_NOTHING_RUNNING",
  ).toEqual([]);
  home.send({ type: "cancel" });
  await home.flush();
  expect(voyage.cancelled, "HOME_SOLE_CANCEL_STOPS_UNNAMED_TURN").toBe(true);
  open();
});

test("a chat whose ownership cannot be read refuses every caller as an unknown chat, and the host logs the cause's class", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship);
  await startVoyage(f, ship);
  const voyage = f.host.coordinator.bySession.get(SESSION)!;
  const read = spyOn(f.host.catalog, "sessionOwnedBy").mockImplementation(() => {
    throw new RangeError("The ownership rows could not be read");
  });
  cleanups.push(() => read.mockRestore());
  expect(
    await ship.answer(
      { type: "session_resume", sessionId: SESSION },
      resumeSettled(SESSION),
      "the ship's resume",
    ),
    "UNREADABLE_OWNERSHIP_REFUSES_RESUME",
  ).toEqual([
    { type: "error", sessionId: SESSION, code: "SESSION_NOT_FOUND", message: NOT_AVAILABLE },
  ]);
  ship.send({ type: "cancel", sessionId: SESSION });
  await ship.flush();
  expect(voyage.cancelled, "UNREADABLE_OWNERSHIP_CANCELS_NOTHING").toBe(false);
  expect(
    f.unreadable().map((record) => [record.severity, record.attributes]),
    "UNREADABLE_OWNERSHIP_LOGGED_BY_CLASS",
  ).toEqual([
    ["WARN", { "session.id": SESSION, "error.class": "RangeError" }],
    ["WARN", { "session.id": SESSION, "error.class": "RangeError" }],
  ]);
});

test("another account's handoff_prepare naming a chat as its source reads no history and drafts no summary", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope);
  await finishedVoyage(f, ship);
  const reads = f.histories.filter((id) => id === SESSION).length;
  const drafted = (handoffId: string) => (frames: Frame[]) =>
    frames.some((x) => x.type === "handoff_draft" && x.handoffId === handoffId);

  const foreign = await penelope.answer(
    { type: "handoff_prepare", handoffId: "penelope-draft", sourceSessionId: SESSION, turns: 1 },
    drafted("penelope-draft"),
    "Penelope's draft",
  );
  const unknown = await penelope.answer(
    { type: "handoff_prepare", handoffId: "penelope-draft", sourceSessionId: UNKNOWN, turns: 1 },
    drafted("penelope-draft"),
    "Penelope's unknown draft",
  );
  expect(unknown, "UNKNOWN_SOURCE_IS_NOT_KNOWN").toEqual([
    {
      type: "handoff_draft",
      handoffId: "penelope-draft",
      state: "failed",
      message: "This chat isn't known to this server.",
    },
  ]);
  expect(foreign, "FOREIGN_HANDOFF_PREPARE_ANSWERED_AS_UNKNOWN").toEqual(unknown);
  expect(
    f.histories.filter((id) => id === SESSION).length,
    "FOREIGN_HANDOFF_PREPARE_READS_NO_HISTORY",
  ).toBe(reads);
  expect(
    f.starts.filter((start) => start.autonomous),
    "FOREIGN_HANDOFF_PREPARE_RUNS_NO_SUMMARY",
  ).toEqual([]);

  // Another login of the owner's account has it drafted.
  const own = await home.answer(
    { type: "handoff_prepare", handoffId: "ithaca-draft", sourceSessionId: SESSION, turns: 1 },
    drafted("ithaca-draft"),
    "Ithaca's draft",
  );
  expect(own, "HOME_HANDOFF_PREPARE_DRAFTS_THE_SUMMARY").toMatchObject([
    { type: "handoff_draft", handoffId: "ithaca-draft", state: "ready", text: SUMMARY },
  ]);
});

test("another account's handoff from a chat is refused as one from an unknown source", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship),
    home = await f.device(f.home),
    penelope = await f.device(f.penelope);
  await finishedVoyage(f, ship);
  const starts = f.starts.length;
  const reads = f.histories.filter((id) => id === SESSION).length;
  // Each request its own key (a repeated key answers its first outcome), under one requestId.
  const handoff = (sourceSessionId: string, handoffId: string, requestId = handoffId) => ({
    type: "chat_message",
    text: "Carry on from the hall",
    providerId: "default",
    requestId,
    handoff: { handoffId, sourceSessionId, references: [] },
  });
  const answered = (requestId: string) => (frames: Frame[]) =>
    frames.some(
      (x) =>
        ((x.type === "error" || x.type === "session_info") && x.requestId === requestId) ||
        (x.type === "handoff_receipt" && x.handoffId === requestId),
    );
  const foreign = await penelope.answer(
    handoff(SESSION, "penelope-handoff-1", "penelope-handoff"),
    answered("penelope-handoff"),
    "Penelope's handoff",
  );
  const unknown = await penelope.answer(
    handoff(UNKNOWN, "penelope-handoff-2", "penelope-handoff"),
    answered("penelope-handoff"),
    "Penelope's unknown handoff",
  );
  expect(unknown, "UNKNOWN_HANDOFF_SOURCE_IS_REJECTED").toEqual([
    {
      type: "error",
      code: "HANDOFF_REJECTED",
      message: "The source chat isn't known to this server.",
      requestId: "penelope-handoff",
    },
  ]);
  expect(foreign, "FOREIGN_HANDOFF_ANSWERED_AS_UNKNOWN_SOURCE").toEqual(unknown);
  await f.host.catalog.settled?.();
  expect(f.starts.length, "FOREIGN_HANDOFF_STARTS_NOTHING").toBe(starts);
  expect(
    f.histories.filter((id) => id === SESSION).length,
    "FOREIGN_HANDOFF_READS_NO_HISTORY",
  ).toBe(reads);

  // Another login of the owner's account hands the chat off.
  await home.answer(
    handoff(SESSION, "ithaca-handoff"),
    () => f.bridges.length === 2,
    "Ithaca's handoff",
  );
  expect(f.starts.length, "HOME_HANDOFF_STARTS_THE_DESTINATION").toBe(starts + 1);
});

test("another login of the owner's account resumes, follows up in and cancels the owner's chat", async () => {
  const f = await fixture();
  const ship = await f.device(f.ship),
    home = await f.device(f.home);
  await startVoyage(f, ship);
  const voyage = f.host.coordinator.bySession.get(SESSION)!;
  const replay = await home.answer(
    { type: "session_resume", sessionId: SESSION },
    resumeSettled(SESSION),
    "Ithaca's resume",
  );
  expect(
    replay.some((x) => x.type === "session_info" && x.sessionId === SESSION),
    "SECOND_LOGIN_RESUMES",
  ).toBe(true);
  home.send({ type: "chat_message", text: "And the suitors?", sessionId: SESSION });
  await until(() => f.followUps.length === 1, "the live follow-up");
  expect(f.followUps, "SECOND_LOGIN_FOLLOWS_UP").toEqual([`${SESSION}: And the suitors?`]);
  home.send({ type: "chat_message", text: "Bring the bow", sessionId: SESSION, requestId: "bow" });
  await until(() => voyage.queue.length === 1, "the queued follow-up");
  home.send({ type: "cancel", sessionId: SESSION });
  await home.flush();
  expect(voyage.cancelled, "SECOND_LOGIN_CANCELS").toBe(true);
});

/**
 * A single-account host in each auth mode the tests can set up keeps acting on its own chats: `none` (one ambient
 * principal for every connection), `tailscale` (one ambient principal per device address, here two tabs of one
 * device) and `passkey` (two owner logins). `password` is the two-login case above; `proxy` is per upstream user.
 */
for (const mode of ["none", "tailscale", "passkey"] as const)
  test(`a single-account host in auth mode ${mode} resumes, follows up in and cancels its own chat from a second connection`, async () => {
    const f = await fixture();
    const [first, second] =
      mode === "passkey"
        ? [1, 2].map((n) =>
            createPrincipal(f.db, {
              authMethod: "passkey",
              label: `Odysseus ${n}`,
              ttlSeconds: 3600,
            }),
          )
        : [1, 2].map(() =>
            mode === "none"
              ? resolveAmbientPrincipal(f.db, "none", "No authentication", "No authentication")
              : resolveAmbientPrincipal(f.db, "tailscale", "100.64.0.7", "100.64.0.7"),
          );
    const a = await f.device(first!),
      b = await f.device(second!);
    a.send({ type: "chat_message", text: "Set sail for Ithaca", requestId: "voyage-1" });
    await until(() => f.bridges.length === 1 && a.of("session_info").length === 1, "the turn");
    await f.host.catalog.settled?.();
    const voyage = f.host.coordinator.bySession.get(SESSION)!;
    const replay = await b.answer(
      { type: "session_resume", sessionId: SESSION },
      resumeSettled(SESSION),
      "the second connection's resume",
    );
    expect(
      replay.some((x) => x.type === "session_info" && x.sessionId === SESSION),
      `${mode.toUpperCase()}_RESUMES_OWN_CHAT`,
    ).toBe(true);
    b.send({ type: "chat_message", text: "And the suitors?", sessionId: SESSION });
    await until(() => f.followUps.length === 1, "the live follow-up");
    expect(f.followUps, `${mode.toUpperCase()}_FOLLOWS_UP_IN_OWN_CHAT`).toEqual([
      `${SESSION}: And the suitors?`,
    ]);
    b.send({ type: "cancel" });
    await b.flush();
    expect(voyage.cancelled, `${mode.toUpperCase()}_CANCELS_OWN_CHAT`).toBe(true);
  });

/**
 * A chat with no ownership record (one from before #3337 bound typed chats to their creator, or one only a backend
 * holds) is the owner's account's in the host's auth mode (#5940, ruling A): under proxy auth an owner login resumes
 * it, and a proxy user is told exactly what an unknown session is told. Each mode is covered in
 * `unowned-mixed-chats.test.ts`.
 */
test("a chat with no ownership record is resumed by the owner's account only", async () => {
  const f = await fixture({ authMode: "proxy" });
  const penelope = await f.device(f.penelope),
    home = await f.device(f.home);
  f.db.run(
    "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES ('aeolus-bag','The bag of winds',0,0,'fake')",
  );
  f.held.add("aeolus-bag");
  const replay = await home.answer(
    { type: "session_resume", sessionId: "aeolus-bag" },
    resumeSettled("aeolus-bag"),
    "Ithaca's resume of the unowned chat",
  );
  expect(
    replay.some((x) => x.type === "session_info" && x.sessionId === "aeolus-bag"),
    "UNOWNED_CHAT_RESUMED_BY_THE_OWNER_LOGIN",
  ).toBe(true);
  const foreign = await penelope.answer(
    { type: "session_resume", sessionId: "aeolus-bag" },
    resumeSettled("aeolus-bag"),
    "Penelope's resume of the unowned chat",
  );
  const unknown = await penelope.answer(
    { type: "session_resume", sessionId: UNKNOWN },
    resumeSettled(UNKNOWN),
    "Penelope's unknown resume",
  );
  expect(
    renamed(foreign, "aeolus-bag", UNKNOWN),
    "UNOWNED_CHAT_ANSWERED_AS_UNKNOWN_TO_A_PROXY_USER",
  ).toEqual(renamed(unknown, UNKNOWN, UNKNOWN));
});

/**
 * The creator binding commits with the session's row on the write worker (#3337, #2850). Until it lands, the
 * catalog's ownership read answers from the pending row, so the window between `session_info` and that commit never
 * admits another account.
 */
test("a new chat's ownership is read from its pending row until its creator binding commits", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-pending-owner-"));
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  cleanups.push(() => db.close());
  cleanups.push(() => writer.close());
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
  const penelope = resolveAmbientPrincipal(db, "proxy", "penelope", "Penelope");
  const catalog = createSessionCatalog(() => db, undefined, undefined, {
    writer,
    pricing: { resolve: () => null },
    store: createOffloopActivityStore(db, writer),
  });
  catalog.persistSessionStub(SESSION, "Set sail for Ithaca", null, "fake", ship.id, "voyage");
  // Synchronously, before the worker has committed anything.
  expect(
    db.query("SELECT 1 FROM chat_session_owners WHERE session_id=?").get(SESSION),
    "BINDING_STILL_PENDING",
  ).toBeNull();
  expect(catalog.sessionOwnedBy?.(SESSION, penelope.id), "PENDING_BINDING_REFUSES_OUTSIDER").toBe(
    false,
  );
  expect(catalog.sessionOwnedBy?.(SESSION, home.id), "PENDING_BINDING_ADMITS_SECOND_LOGIN").toBe(
    true,
  );
  await catalog.settled?.();
  expect(
    db.query("SELECT 1 FROM chat_session_owners WHERE session_id=?").get(SESSION),
    "BINDING_COMMITTED",
  ).not.toBeNull();
  expect(catalog.sessionOwnedBy?.(SESSION, penelope.id), "COMMITTED_BINDING_REFUSES_OUTSIDER").toBe(
    false,
  );
  expect(catalog.sessionOwnedBy?.(SESSION, ship.id), "COMMITTED_BINDING_ADMITS_CREATOR").toBe(true);
  expect(catalog.sessionOwnedBy?.(UNKNOWN, penelope.id), "NO_RECORD_IS_UNKNOWN").toBeNull();
});

/**
 * The write worker commits on its own connection, so it can land between the catalog's two synchronous reads: the
 * ownership read that still saw no binding, and the row read that decides whether a pending creator applies. The
 * row and its binding commit together, so a committed row means the binding can be read too (#5931 review F1).
 */
test("a creator binding that commits between the ownership read and the row read still refuses another account", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-binding-race-"));
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  cleanups.push(() => db.close());
  cleanups.push(() => writer.close());
  const ship = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus on the ship",
    ttlSeconds: 3600,
  });
  const penelope = resolveAmbientPrincipal(db, "proxy", "penelope", "Penelope");
  const binding = () =>
    db.query("SELECT 1 FROM chat_session_owners WHERE session_id=?").get(SESSION);
  // The row read waits, blocking this thread, until the worker's commit is visible: the commit lands mid-check.
  let midCheck: (() => void) | null = null;
  let firstReadSawNoBinding = null as boolean | null;
  let committedBeforeRowRead = null as boolean | null;
  const racing = new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "query") return typeof value === "function" ? value.bind(target) : value;
      return (sql: string) => {
        if (
          midCheck &&
          sql.startsWith("SELECT provider_id AS providerId, backend_id AS backendId FROM sessions")
        ) {
          const run = midCheck;
          midCheck = null;
          firstReadSawNoBinding = !binding();
          run();
        }
        return target.query(sql);
      };
    },
  });
  const catalog = createSessionCatalog(() => racing, undefined, undefined, {
    writer,
    pricing: { resolve: () => null },
    store: createOffloopActivityStore(db, writer),
  });
  catalog.persistSessionStub(SESSION, "Set sail for Ithaca", null, "fake", ship.id, "voyage");
  midCheck = () => {
    const deadline = Date.now() + 10_000;
    while (!binding() && Date.now() < deadline) {
      /* The worker commits on its own thread. */
    }
    committedBeforeRowRead = !!binding();
  };
  const answer = catalog.sessionOwnedBy?.(SESSION, penelope.id);
  expect(firstReadSawNoBinding, "RACE_OWNERSHIP_READ_RAN_BEFORE_THE_COMMIT").toBe(true);
  expect(committedBeforeRowRead, "RACE_COMMIT_LANDED_MID_CHECK").toBe(true);
  expect(answer, "COMMIT_BETWEEN_READS_REFUSES_OUTSIDER").toBe(false);
  expect(catalog.sessionOwnedBy?.(SESSION, ship.id), "COMMIT_BETWEEN_READS_ADMITS_CREATOR").toBe(
    true,
  );
  await catalog.settled?.();
});
