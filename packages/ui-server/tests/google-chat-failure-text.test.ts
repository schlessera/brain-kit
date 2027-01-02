/**
 * #5537's rule outside Activity (#5612 item 28): in a chat that holds Google
 * data, a backend's text can repeat what the model read. The host log's
 * "turn failed" record (`reportTurnFailed`) then keeps only its code, whatever
 * ended the turn (the host's time limit included, review F1), and the host
 * work receipt a live conversation keeps (and returns to its voice provider)
 * keeps only the failure's class from a fixed list, never the error's own
 * name (review F2), nor an error frame's text (review F5). A history that
 * cannot be read, and a follow-up the backend refuses, log no text either
 * (review F4). A mark that cannot be read counts as one. Outside such a chat
 * each keeps the message, as before.
 *
 * Through `runSession` on a real `WsHost` with a real ui.db Activity store
 * and recording observability, and through the host's real socket handlers
 * (session resume, and the live conversation with a keyless voice provider).
 */
import { afterEach, expect, test } from "bun:test";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import {
  BackendRequestError,
  type AgentBackend,
  type BackendCapabilities,
} from "@schlessera/brain-ui-sdk/server";
import type { HostWorkOutcome } from "../src/ws/turns.js";
import { createUiDb } from "../src/db/client.js";
import { createActivityStore } from "../src/activity/store.js";
import { createActivityStream } from "../src/activity/stream.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createGoogleHistoryAdmission } from "../src/google/training.js";
import { queryGovernanceEvents, recordGovernanceEvent } from "../src/governance/events.js";
import { createRecordingObservability } from "../src/observability/index.js";
import type { WSContext } from "../src/ws/clients.js";
import { createWsHandlers } from "../src/ws/connection.js";
import { WsHost } from "../src/ws/host.js";
import { handleChatMessage, runSession } from "../src/ws/run-session.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import type { SessionCatalog } from "../src/ws/session-catalog.js";
import { FailureReplay } from "../src/ws/turn-failures.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { fakeLiveProvider, SILENCE } from "./helpers/live-conversation.js";
import { testAuthorization, testPrincipal } from "./helpers/principal.js";
import { until } from "../../../tests/helpers/until";
import { hostBrain } from "./helpers/host-brain.js";

/** Text a Gmail result carried, which the runtime's failure repeats. */
const MARKER = "ODYSSEUSMAILMARKER28c4";
const SESSION = "ithaca-failure-text";
const MESSAGE = `The runtime could not start: the hall thread says ${MARKER}`;
/** What the receipt keeps in such a chat: the failure's class, never its text. */
const RECEIPT_REASON =
  "The runtime reported an error (Error). Its text is not kept in a chat that holds Google data.";
/** What it keeps when the failure's class is not one the host knows, or there is no error at all: no class. */
const RECEIPT_FALLBACK =
  "The runtime reported an error. Its text is not kept in a chat that holds Google data.";

type Chat = "marked" | "unreadable" | "none";
const CHATS: readonly Chat[] = ["marked", "unreadable", "none"];

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface HostOptions {
  /** Serve a live conversation through the keyless voice provider. */
  conversation?: boolean;
  /** The backend's start; by default it rejects with `MESSAGE`. */
  startTurn?: AgentBackend["startTurn"];
  followUp?: AgentBackend["followUp"];
  capabilities?: Partial<BackendCapabilities>;
  getHistory?: (sessionId: string) => Promise<SessionHistoryMessage[]>;
  turnTimeoutMs?: number;
  /** Replaces the catalog's settlement, which a session resume awaits first. */
  catalogSettled?: () => Promise<void>;
  /** The backend's profile list, which routing a resumed chat reads (#5612 item 51). */
  listProfiles?: AgentBackend["listProfiles"];
  /** The host's session cap, which a chat message reads before it routes (#5612 item 51). */
  maxConcurrentSessions?: () => number;
  /**
   * The host's Google history check, as `createApp` wires it (#5612 item 52): a failed read of a chat's mark it is
   * told of is kept in this ui.db as the `google_mark_unreadable` governance event. Its gate is never consulted here.
   */
  googleHistory?: true;
  /** The backend's id; `pi` by default. A voice turn needs one that declares a voice posture (#5612 item 61). */
  backendId?: "pi" | "claude";
  /** Replaces the catalog's write of a turn's failure record (#5612 item 79). */
  recordTurnFailure?: NonNullable<ReturnType<typeof createSessionCatalog>["recordTurnFailure"]>;
}

/** A host whose backend fails as `options` say, on a chat `SESSION` marked as `chat` says. */
function chatHost(chat: Chat, options: HostOptions = {}) {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db),
    stream = createActivityStream(store),
    observability = createRecordingObservability();
  const live = fakeLiveProvider();
  let entered = 0;
  const start =
    options.startTurn ??
    (async () => {
      throw new Error(MESSAGE);
    });
  const backendId = options.backendId ?? "pi";
  const backend = makeFakeBackend({
    id: backendId,
    async startTurn(request) {
      entered++;
      return await start(request);
    },
    ...(options.followUp ? { followUp: options.followUp } : {}),
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    ...(options.getHistory ? { getHistory: options.getHistory } : {}),
  });
  if (options.listProfiles) backend.listProfiles = options.listProfiles;
  const catalog = createSessionCatalog(() => db);
  catalog.persistSessionStub(SESSION, "Ithaca", backendId, backendId);
  if (options.catalogSettled) catalog.settled = options.catalogSettled;
  if (options.recordTurnFailure) catalog.recordTurnFailure = options.recordTurnFailure;
  if (chat === "marked")
    db.query(
      "INSERT INTO google_chat_markers (session_id, account, marked_at) VALUES (?, ?, ?)",
    ).run(SESSION, "odysseus@example.com", Date.parse("2026-07-12T09:05:00Z"));
  if (chat === "unreadable")
    db.run("ALTER TABLE google_chat_markers RENAME TO google_chat_markers_moved");
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([backend], backendId),
    catalog,
    activity: { store, stream, governanceDb: db },
    observability,
    ...(options.conversation ? { conversationProvider: live.provider } : {}),
    ...(options.turnTimeoutMs !== undefined ? { turnTimeoutMs: options.turnTimeoutMs } : {}),
    ...(options.maxConcurrentSessions
      ? { maxConcurrentSessions: options.maxConcurrentSessions }
      : {}),
    ...(options.googleHistory
      ? {
          googleHistory: createGoogleHistoryAdmission({
            gate: {
              retained: async () => null,
              holds: () => null,
            },
            accounts: () => [],
            record: (event) => recordGovernanceEvent(db, event),
          }),
        }
      : {}),
  });
  cleanups.push(async () => {
    await host.close();
    stream.close();
    db.close();
  });
  return { host, observability, live, db, entered: () => entered };
}

/** Whether any row the host stored repeats the backend's text: Activity, receipts and governance alike. */
function storedMarker(db: ReturnType<typeof createUiDb>): boolean {
  const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name: string;
  }[];
  return tables.some(({ name }) =>
    JSON.stringify(db.query(`SELECT * FROM "${name}"`).all()).includes(MARKER),
  );
}

/** One request through `runSession`, as host work: what its receipt settled first. */
async function runWork(host: WsHost) {
  const settled: { outcome: HostWorkOutcome; reason: string | undefined }[] = [];
  await runSession(host, {
    authorization: testAuthorization("odysseus"),
    text: "Read Penelope's letter again.",
    sessionId: SESSION,
    attachments: [],
    work: {
      posture: "interactive",
      started() {},
      observe() {},
      // As the live conversation's work does: the first settlement is the receipt's, and later ones change nothing.
      settle(outcome, detail) {
        if (settled.length === 0) settled.push({ outcome, reason: detail?.reason });
      },
    },
  });
  return settled;
}

/** The "turn failed" records' codes and `error` attributes. */
function turnFailed(
  observability: ReturnType<typeof createRecordingObservability>,
): { code: unknown; error: unknown }[] {
  return observability.logs
    .find({ body: "turn failed" })
    .map((record) => ({ code: record.attributes.code, error: record.attributes.error }));
}

/** Whether anything the host logged repeats the backend's text. */
function loggedMarker(observability: ReturnType<typeof createRecordingObservability>): boolean {
  return JSON.stringify(observability.logs.records()).includes(MARKER);
}

for (const chat of CHATS)
  test(`a backend start that rejects in a ${chat} chat: the host log and the work receipt`, async () => {
    const { host, observability, entered } = chatHost(chat);
    const settled = await runWork(host);
    expect(entered(), "FAILURE_TEXT_BACKEND_ENTERED").toBe(1);
    const failed = observability.logs.find({ body: "turn failed" });
    expect(
      failed.map((record) => record.attributes.code),
      `FAILURE_TEXT_LOG_KEEPS_CODE ${chat}`,
    ).toEqual(["BACKEND_ERROR"]);
    expect(
      failed[0]!.attributes.error as string | undefined,
      `FAILURE_TEXT_LOG_WITHHOLDS_TEXT ${chat}`,
    ).toBe(chat === "none" ? MESSAGE : undefined);
    expect(settled, `FAILURE_TEXT_RECEIPT_KEEPS_CLASS ${chat}`).toEqual([
      { outcome: "error", reason: chat === "none" ? MESSAGE : RECEIPT_REASON },
    ]);
    expect(
      JSON.stringify([observability.logs.records(), settled]).includes(MARKER),
      `FAILURE_TEXT_KEEPS_NO_BACKEND_TEXT ${chat}`,
    ).toBe(chat === "none");
  });

// Review F1: the host's time limit ends the turn, so the receipt keeps the host's reason; the backend's rejection that
// unwinds it is still the backend's text, and the log withholds it because the chat holds Google data, whatever reason
// the receipt keeps.
for (const chat of CHATS)
  test(`a backend start that rejects when the host's time limit ends it, in a ${chat} chat, logs no text there`, async () => {
    const { host, observability, entered } = chatHost(chat, {
      // Admission takes milliseconds; the backend is entered long before this.
      turnTimeoutMs: 1_000,
      async startTurn(request) {
        await new Promise<void>((resolve) => {
          if (request.signal?.aborted) resolve();
          else request.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new Error(MESSAGE);
      },
    });
    const settled = await runWork(host);
    expect(entered(), "TIMEOUT_BACKEND_ENTERED").toBe(1);
    expect(observability.logs.find({ body: "turn timed out" }).length, "TIMEOUT_FIRED").toBe(1);
    expect(settled, `TIMEOUT_RECEIPT_KEEPS_HOST_REASON ${chat}`).toEqual([
      { outcome: "cancelled", reason: "Turn timed out" },
    ]);
    expect(turnFailed(observability), `TIMEOUT_LOG_WITHHOLDS_TEXT ${chat}`).toEqual([
      { code: "BACKEND_ERROR", error: chat === "none" ? MESSAGE : undefined },
    ]);
    expect(loggedMarker(observability), `TIMEOUT_LOG_KEEPS_NO_BACKEND_TEXT ${chat}`).toBe(
      chat === "none",
    );
  });

// #5612 item 51: routing a resumed chat reads its backend's profiles, so a routing failure's text can be the backend's.
// In a chat that holds Google data the host log keeps its code, the work receipt its class, and Activity the fixed
// reason; nothing the host stores repeats it. The client that sent the request is still told.
for (const chat of CHATS)
  test(`a routing failure in a ${chat} chat keeps the backend's text out of the host log, the receipt and Activity`, async () => {
    let armed = false;
    const { host, observability, db, entered } = chatHost(chat, {
      listProfiles: async () => {
        if (armed) throw new Error(MESSAGE);
        return [{ id: "pi", label: "PI" }];
      },
    });
    armed = true;
    const settled = await runWork(host);
    expect(entered(), `ROUTING_FAILURE_NO_BACKEND_ENTERED ${chat}`).toBe(0);
    expect(turnFailed(observability), `ROUTING_FAILURE_LOG_KEEPS_CODE ${chat}`).toEqual([
      { code: "BACKEND_ERROR", error: chat === "none" ? MESSAGE : undefined },
    ]);
    expect(settled, `ROUTING_FAILURE_RECEIPT_KEEPS_CLASS ${chat}`).toEqual([
      { outcome: "error", reason: chat === "none" ? MESSAGE : RECEIPT_REASON },
    ]);
    expect(loggedMarker(observability), `ROUTING_FAILURE_LOG_KEEPS_NO_BACKEND_TEXT ${chat}`).toBe(
      chat === "none",
    );
    expect(storedMarker(db), `ROUTING_FAILURE_STORES_NO_BACKEND_TEXT ${chat}`).toBe(
      chat === "none",
    );
  });

// #5612 item 57: work queued behind a start whose routing fails settles with that failure as the start's own does: its
// class in a chat that holds Google data, the failure's text elsewhere; never as merely removed from the queue.
for (const chat of CHATS)
  test(`a routing failure in a ${chat} chat settles the work queued behind it as it settles its own`, async () => {
    let armed = false,
      asked = false,
      fail!: () => void;
    const failing = new Promise<void>((resolve) => (fail = resolve));
    const { host, entered } = chatHost(chat, {
      listProfiles: async () => {
        if (!armed) return [{ id: "pi", label: "PI" }];
        asked = true;
        await failing;
        throw new Error(MESSAGE);
      },
    });
    armed = true;
    const first = runWork(host);
    await until(() => asked);
    const queued: { outcome: HostWorkOutcome; reason: string | undefined }[] = [];
    await handleChatMessage(host, { send: () => {} } as unknown as WSContext, {
      authorization: testAuthorization("odysseus"),
      text: "And the suitors' replies?",
      sessionId: SESSION,
      attachments: [],
      work: {
        posture: "interactive",
        started() {},
        observe() {},
        settle(outcome, detail) {
          queued.push({ outcome, reason: detail?.reason });
        },
      },
    });
    expect(queued, `ROUTING_FAILURE_QUEUED_WAITS ${chat}`).toEqual([]);
    fail();
    const settled = await first;
    const reason = chat === "none" ? MESSAGE : RECEIPT_REASON;
    expect(entered(), `ROUTING_FAILURE_QUEUED_NO_BACKEND_ENTERED ${chat}`).toBe(0);
    expect(settled, `ROUTING_FAILURE_START_SETTLED ${chat}`).toEqual([
      { outcome: "error", reason },
    ]);
    // #5612 item 65: the whole array, so a settlement repeated or reordered fails here. The failure settles the work
    // first; its queue lease then settles it once more on leaving the queue, a repeat `HostWork` treats as a no-op
    // (`leaseFor`, `packages/ui-server/src/ws/run-session.ts`).
    expect(queued, `ROUTING_FAILURE_QUEUED_SETTLED_WITH_FAILURE ${chat}`).toEqual([
      { outcome: "error", reason },
      { outcome: "cancelled", reason: "Removed from the session queue before it ran" },
    ]);
  });

// #5612 item 79: the queued request above is settled by the test's own recording work, which hides whether the host's
// work treats a repeated settlement as a no-op. Here the queued request is a live conversation's, whose work is the
// host's own: its receipt keeps the failure the routing failure settled it with, and the queue lease's later
// settlement as removed changes nothing.
for (const chat of CHATS)
  test(`a routing failure in a ${chat} chat settles a live conversation's request queued behind it once, with the failure`, async () => {
    let armed = false,
      asked = false,
      fail!: () => void;
    const failing = new Promise<void>((resolve) => (fail = resolve));
    const { host, live } = chatHost(chat, {
      conversation: true,
      listProfiles: async () => {
        if (!armed) return [{ id: "pi", label: "PI" }];
        asked = true;
        await failing;
        throw new Error(MESSAGE);
      },
    });
    armed = true;
    const first = runWork(host);
    await until(() => asked);
    const { allReceipts } = await liveRequest(host, live, false, () => fail());
    await first;
    const reason = chat === "none" ? MESSAGE : RECEIPT_REASON;
    // Whatever the host sends after the failure, the receipt the client keeps is the failure's.
    await until(() => allReceipts().at(-1)?.state !== "queued");
    expect(
      allReceipts()
        .filter((receipt) => receipt.state !== "queued" && receipt.state !== "running")
        .map((receipt) => ({ state: receipt.state, reason: receipt.reason })),
      `LIVE_QUEUED_SETTLED_ONCE_WITH_THE_FAILURE ${chat}`,
    ).toEqual([{ state: "error", reason }]);
  });

// #5612 item 87: a settlement other than a failure is kept once too. A live conversation's request that meets a full
// session queue is refused, and its queue lease then settles it again as removed; the receipt keeps the refusal.
test("a live conversation's request refused by a full session queue is settled once, as refused", async () => {
  let hold!: () => void;
  const held = new Promise<void>((resolve) => (hold = resolve));
  let started = 0;
  const { host, live } = chatHost("none", {
    conversation: true,
    startTurn: async () => {
      if (++started === 1) await held;
    },
  });
  const first = runWork(host);
  await until(() => started === 1);
  for (let n = 0; n < 50; n++)
    await handleChatMessage(host, { send: () => {} } as unknown as WSContext, {
      authorization: testAuthorization("odysseus"),
      text: `Count ship ${n + 1}.`,
      sessionId: SESSION,
      attachments: [],
    });
  const { allReceipts } = await liveRequest(host, live, false);
  // Let a second settlement, were it kept, reach the client.
  await Bun.sleep(10);
  expect(
    allReceipts()
      .filter((receipt) => receipt.state !== "queued" && receipt.state !== "running")
      .map((receipt) => ({ state: receipt.state, reason: receipt.reason })),
    "LIVE_QUEUE_FULL_SETTLED_ONCE_AS_REFUSED",
  ).toEqual([{ state: "refused", reason: "This session's queue is full." }]);
  hold();
  await first;
});

// #5612 item 51: a live conversation's request whose chat message fails before any turn settles its work with the
// failure. In a chat that holds Google data its receipt keeps only the failure's class. It never started a turn, so the
// voice provider is returned nothing.
for (const chat of CHATS)
  test(`a live conversation's request whose chat message fails, in a ${chat} chat, keeps only its class there`, async () => {
    const { host, live, entered } = chatHost(chat, {
      conversation: true,
      maxConcurrentSessions: () => {
        throw new Error(MESSAGE);
      },
    });
    const { receipts, returned } = await liveRequest(host, live, false);
    const reason = chat === "none" ? MESSAGE : RECEIPT_REASON;
    expect(entered(), `CHAT_MESSAGE_FAILURE_NO_BACKEND_ENTERED ${chat}`).toBe(0);
    expect(receipts.at(-1), `CHAT_MESSAGE_FAILURE_RECEIPT ${chat}`).toMatchObject({
      state: "error",
      reason,
    });
    expect(returned, `CHAT_MESSAGE_FAILURE_RETURNS_NOTHING ${chat}`).toEqual([]);
    expect(
      JSON.stringify([receipts, returned]).includes(MARKER),
      `CHAT_MESSAGE_FAILURE_KEEPS_NO_BACKEND_TEXT ${chat}`,
    ).toBe(chat === "none");
  });

// Review F2: an error's `name` is the backend's to set. Only a class from the host's fixed list is named.
test("a rejection's class is named only from the host's fixed list, never from the error's own name", async () => {
  const cases: { error: () => Error; reason: string; label: string }[] = [
    {
      label: "ERROR_NAME_IS_BACKEND_TEXT",
      error: () => Object.assign(new Error("Nothing to see."), { name: `Mail${MARKER}` }),
      reason: RECEIPT_FALLBACK,
    },
    {
      label: "ERROR_NAME_PLATFORM_CLASS",
      error: () => new TypeError(MESSAGE),
      reason: RECEIPT_REASON.replace("(Error)", "(TypeError)"),
    },
    {
      label: "ERROR_NAME_HOST_CLASS",
      error: () => new BackendRequestError(MESSAGE),
      reason: RECEIPT_REASON.replace("(Error)", "(BackendRequestError)"),
    },
    {
      // A host class's name set to backend text is still the host's class.
      label: "ERROR_NAME_HOST_CLASS_RENAMED",
      error: () => Object.assign(new BackendRequestError(MESSAGE), { name: `Mail${MARKER}` }),
      reason: RECEIPT_REASON.replace("(Error)", "(BackendRequestError)"),
    },
  ];
  for (const { error, reason, label } of cases) {
    const { host, observability } = chatHost("marked", {
      async startTurn() {
        throw error();
      },
    });
    expect(await runWork(host), label).toEqual([{ outcome: "error", reason }]);
    expect(loggedMarker(observability), `${label} LOG`).toBe(false);
  }
});

/**
 * One spoken request through the live conversation's real socket handlers: its receipts and what the voice provider
 * received. A request that never started a turn returns nothing to the voice provider (`returns` false).
 */
async function liveRequest(
  host: WsHost,
  live: ReturnType<typeof fakeLiveProvider>,
  returns = true,
  /** Called once the request's receipt says it is queued, when it is (#5612 item 79). */
  whenQueued?: () => void,
) {
  const handlers = createWsHandlers(host, testPrincipal());
  const sent: string[] = [];
  const ws = { send: (data: string) => sent.push(data) } as WSContext;
  const frames = (type: string): any[] =>
    sent.map((text) => JSON.parse(text)).filter((frame) => frame.type === type);
  const send = (frame: Record<string, unknown>) =>
    handlers.onMessage(
      {
        data: JSON.stringify(
          frame.type === "conversation_start"
            ? { ...frame, disclosed: host.conversations!.profile(false) }
            : frame,
        ),
      } as MessageEvent,
      ws,
    );
  await handlers.onOpen(undefined as never, ws);
  send({ type: "conversation_start", sessionId: SESSION });
  await until(() => frames("conversation_opened").length === 1);
  const opened = frames("conversation_opened")[0];
  send({
    type: "conversation_audio",
    conversationId: opened.conversationId,
    epoch: 1,
    utteranceId: "u1",
    sequence: 0,
    rate: 16_000,
    pcm: SILENCE,
  });
  await until(() => live.sessions[0]!.audio.length === 1);
  live.sessions[0]!.emit({
    kind: "input_fragment",
    utteranceId: "u1",
    sequence: 0,
    text: "Read Penelope's letter again.",
    finalization: "final",
    certainty: "unknown",
    origin: "user",
  });
  await until(() => frames("conversation_event").length === 1);
  send({
    type: "conversation_commit",
    conversationId: opened.conversationId,
    epoch: 1,
    utteranceId: "u1",
    requestId: "r1",
    text: "Read Penelope's letter again.",
  });
  if (whenQueued) {
    await until(() => frames("conversation_work").some((frame) => frame.state === "queued"));
    whenQueued();
  }
  await until(() =>
    frames("conversation_work").some(
      (frame) => frame.state !== "queued" && frame.state !== "running",
    ),
  );
  if (returns) await until(() => live.sessions[0]!.returned.length === 1);
  return {
    receipts: frames("conversation_work"),
    /** Every receipt so far, read when asked. */
    allReceipts: () => frames("conversation_work"),
    returned: live.sessions[0]!.returned.map(({ result }) => result),
  };
}

// The live-conversation receipt, as its client sees it and as the voice provider receives the failed result.
test("a live conversation's request whose backend start rejects in a marked chat keeps no backend text", async () => {
  const { host, live } = chatHost("marked", { conversation: true });
  const { receipts, returned } = await liveRequest(host, live);
  expect(receipts.at(-1), "LIVE_RECEIPT_KEEPS_CLASS").toMatchObject({
    state: "error",
    reason: RECEIPT_REASON,
  });
  expect(returned, "LIVE_RESULT_KEEPS_CLASS").toEqual([
    { outcome: "error", facts: RECEIPT_REASON, delivery: "quiet" },
  ]);
  expect(
    JSON.stringify([receipts, returned]).includes(MARKER),
    "LIVE_RECEIPT_KEEPS_NO_BACKEND_TEXT",
  ).toBe(false);
});

// Review F2, as the voice provider receives it.
test("a live conversation's rejection whose error names itself with backend text keeps no class", async () => {
  const { host, live } = chatHost("marked", {
    conversation: true,
    async startTurn() {
      throw Object.assign(new Error("Nothing to see."), { name: `Mail${MARKER}` });
    },
  });
  const { receipts, returned } = await liveRequest(host, live);
  expect(receipts.at(-1), "LIVE_ERROR_NAME_RECEIPT_FALLBACK").toMatchObject({
    state: "error",
    reason: RECEIPT_FALLBACK,
  });
  expect(returned, "LIVE_ERROR_NAME_RESULT_FALLBACK").toEqual([
    { outcome: "error", facts: RECEIPT_FALLBACK, delivery: "quiet" },
  ]);
});

// Review F5: a backend that emits only an error frame and resolves has no result; the receipt is an error, and its
// reason is the frame's text only outside a chat that holds Google data. The error frame itself still reaches the
// owner's own client.
for (const chat of CHATS)
  test(`a live conversation's turn that ends on only an error frame, in a ${chat} chat`, async () => {
    const { host, live } = chatHost(chat, {
      conversation: true,
      async startTurn(request) {
        request.bridge.emit({ type: "error", code: "agent_error", message: MESSAGE });
      },
    });
    const { receipts, returned } = await liveRequest(host, live);
    const reason = chat === "none" ? MESSAGE : RECEIPT_FALLBACK;
    expect(receipts.at(-1), `ERROR_FRAME_RECEIPT ${chat}`).toMatchObject({
      state: "error",
      reason,
    });
    expect(returned, `ERROR_FRAME_RESULT ${chat}`).toEqual([
      { outcome: "error", facts: reason, delivery: "quiet" },
    ]);
    expect(
      JSON.stringify([receipts, returned]).includes(MARKER),
      `ERROR_FRAME_KEEPS_NO_BACKEND_TEXT ${chat}`,
    ).toBe(chat === "none");
  });

// Review F4: a resumed chat whose history cannot be read, or which cannot be looked up, logs the failure without its
// text in a chat that holds Google data. The client is told the host's own words either way.
for (const chat of CHATS)
  for (const failing of ["history", "lookup"] as const)
    test(`a session resume whose ${failing} read fails, in a ${chat} chat, logs no text there`, async () => {
      const { host, observability } = chatHost(
        chat,
        failing === "history"
          ? {
              async getHistory() {
                throw new Error(MESSAGE);
              },
            }
          : { catalogSettled: async () => Promise.reject(new Error(MESSAGE)) },
      );
      const handlers = createWsHandlers(host, testPrincipal());
      const sent: string[] = [];
      const ws = { send: (data: string) => sent.push(data) } as WSContext;
      await handlers.onOpen(undefined as never, ws);
      handlers.onMessage(
        { data: JSON.stringify({ type: "session_resume", sessionId: SESSION }) } as MessageEvent,
        ws,
      );
      await until(() => turnFailed(observability).length === 1);
      const text = chat === "none" ? MESSAGE : undefined;
      expect(turnFailed(observability), `RESUME_TURN_FAILED_LOG ${failing} ${chat}`).toEqual([
        { code: "SESSION_LOAD_ERROR", error: text },
      ]);
      expect(
        observability.logs
          .find({ body: "session resume" })
          .map((record): { outcome: unknown; error: unknown } => ({
            outcome: record.attributes.outcome,
            error: record.attributes.error,
          })),
        `RESUME_LOG ${failing} ${chat}`,
      ).toEqual([{ outcome: "error", error: text }]);
      expect(
        loggedMarker(observability),
        `RESUME_LOG_KEEPS_NO_BACKEND_TEXT ${failing} ${chat}`,
      ).toBe(chat === "none");
      expect(
        sent.join("\n").includes(MARKER),
        `RESUME_CLIENT_TOLD_NO_TEXT ${failing} ${chat}`,
      ).toBe(false);
    });

// #5612 item 61: a turn's history reads for its replay record (before it starts, and for its boundary once it ends)
// read the backend; one that fails is logged at WARN without its text in a chat that holds Google data, keeping the
// failure's class from the host's fixed list. A mark that cannot be read counts as one.
for (const chat of CHATS)
  test(`a turn whose replay history read fails, in a ${chat} chat, logs no text there`, async () => {
    const { host, observability } = chatHost(chat, {
      async getHistory() {
        throw new Error(MESSAGE);
      },
    });
    await runWork(host);
    const reads = observability.logs
      .find({ body: "turn failure could not be recorded for replay" })
      .map((record) => ({
        session: record.attributes["session.id"],
        error: record.attributes.error,
        errorClass: record.attributes["error.class"],
      }));
    expect(reads.length, `REPLAY_READ_FAILED ${chat}`).toBeGreaterThan(0);
    expect(new Set(reads.map((read) => JSON.stringify(read))), `REPLAY_READ_LOG ${chat}`).toEqual(
      new Set([
        JSON.stringify(
          chat === "none"
            ? { session: SESSION, error: MESSAGE }
            : { session: SESSION, errorClass: "Error" },
        ),
      ]),
    );
    expect(loggedMarker(observability), `REPLAY_READ_LOG_KEEPS_NO_BACKEND_TEXT ${chat}`).toBe(
      chat === "none",
    );
  });

// #5612 item 65: the test above fails the first history read, so the turn records no failure and the failure record's
// read is never reached. Here the first read succeeds and the turn fails: the read for its failure record fails, and in
// a chat that holds Google data it is logged with its class and no text, as the boundary read after it is.
for (const chat of CHATS)
  test(`a turn whose failure-record history read fails, in a ${chat} chat, logs no text there`, async () => {
    let reads = 0;
    const { host, observability } = chatHost(chat, {
      async startTurn(request) {
        request.bridge.emit({
          type: "result",
          sessionId: SESSION,
          numTurns: 1,
          durationMs: 1,
          isError: true,
          outcome: "error",
          failure: { errorClass: "server_error", message: "The model call failed." },
        });
      },
      async getHistory() {
        if (++reads === 1) return [];
        throw new Error(MESSAGE);
      },
    });
    await runWork(host);
    expect(reads, `FAILURE_RECORD_READ_REACHED ${chat}`).toBe(3);
    const logged: unknown[] = observability.logs
      .find({ body: "turn failure could not be recorded for replay" })
      .map((record) => ({
        session: record.attributes["session.id"],
        error: record.attributes.error,
        errorClass: record.attributes["error.class"],
      }));
    // The failure record's read, then the boundary's: each logged once.
    expect(logged, `FAILURE_RECORD_READ_LOG ${chat}`).toEqual(
      Array.from({ length: 2 }, () =>
        chat === "none"
          ? { session: SESSION, error: MESSAGE, errorClass: undefined }
          : { session: SESSION, error: undefined, errorClass: "Error" },
      ),
    );
    expect(loggedMarker(observability), `FAILURE_RECORD_READ_KEEPS_NO_BACKEND_TEXT ${chat}`).toBe(
      chat === "none",
    );
  });

// #5612 item 79: the test above fails the failure record's read, before its write. Here the reads succeed and the turn's
// failure is in its history, so the failure record is written; that write fails, and is logged as the read is: its
// class and no text in a chat that holds Google data.
for (const chat of CHATS)
  test(`a turn whose failure-record write fails, in a ${chat} chat, logs no text there`, async () => {
    let reads = 0;
    const failure = { errorClass: "server_error", message: "The model call failed." };
    const written: unknown[] = [];
    const { host, observability } = chatHost(chat, {
      async startTurn(request) {
        request.bridge.emit({
          type: "result",
          sessionId: SESSION,
          numTurns: 1,
          durationMs: 1,
          isError: true,
          outcome: "error",
          failure,
        });
      },
      async getHistory() {
        if (++reads === 1) return [];
        return [
          { role: "user", content: "Read Penelope's letter again.", toolCalls: [] },
          { role: "assistant", content: "", toolCalls: [], failure },
        ] as unknown as SessionHistoryMessage[];
      },
      recordTurnFailure(_sessionId, _backendId, record) {
        written.push(record.failure);
        throw new Error(MESSAGE);
      },
    });
    await runWork(host);
    expect(written, `FAILURE_RECORD_WRITE_REACHED ${chat}`).toEqual([failure]);
    const logged: unknown[] = observability.logs
      .find({ body: "turn failure could not be recorded for replay" })
      .map((record) => ({
        session: record.attributes["session.id"],
        error: record.attributes.error,
        errorClass: record.attributes["error.class"],
      }));
    expect(logged, `FAILURE_RECORD_WRITE_LOG ${chat}`).toEqual([
      chat === "none"
        ? { session: SESSION, error: MESSAGE, errorClass: undefined }
        : { session: SESSION, error: undefined, errorClass: "Error" },
    ]);
    expect(loggedMarker(observability), `FAILURE_RECORD_WRITE_KEEPS_NO_BACKEND_TEXT ${chat}`).toBe(
      chat === "none",
    );
  });

// #5612 item 61: that read is the helper's when the chat's mark cannot be read, so its cause is kept as the
// `google_mark_unreadable` event, `read` `host_log`, attributed to the replayed turn and its actor.
for (const posture of ["interactive", "voice"] as const)
  test(`an unreadable mark on a ${posture} turn's replay history read is kept for that turn and actor`, async () => {
    const { host, observability, db } = chatHost("unreadable", {
      googleHistory: true,
      // Pi declares no voice posture, so the voice turn runs on a Claude-shaped backend.
      backendId: "claude",
      async getHistory() {
        throw new Error(MESSAGE);
      },
    });
    const turns: string[] = [];
    await runSession(host, {
      authorization: testAuthorization("odysseus"),
      text: "Read Penelope's letter again.",
      sessionId: SESSION,
      attachments: [],
      work: {
        posture,
        started(turnId) {
          turns.push(turnId);
        },
        observe() {},
        settle() {},
      },
    });
    expect(turns, "REPLAY_MARK_ONE_TURN").toHaveLength(1);
    expect(hostLogMarks(db), `REPLAY_MARK_KEPT_FOR_TURN_AND_ACTOR ${posture}`).toEqual([
      { read: "host_log", sessionId: SESSION, turnId: turns[0], actor: posture },
    ]);
    expect(loggedMarker(observability), `REPLAY_MARK_KEEPS_NO_BACKEND_TEXT ${posture}`).toBe(false);
  });

// #5612 item 61: a check of the chat that itself fails withholds the text, as a mark that cannot be read does.
test("a replay history read whose chat check throws logs no text", async () => {
  const observability = createRecordingObservability();
  const replay = new FailureReplay(
    { recordTurnBoundary: () => true } as unknown as SessionCatalog,
    observability.logger("turn"),
    50,
    () => {
      throw new Error("The chat check failed.");
    },
  );
  const backend = {
    id: "pi",
    getHistory: async () => {
      throw new Error(MESSAGE);
    },
  } as unknown as AgentBackend;
  const recording = await replay.begin(
    backend,
    SESSION,
    "turn-ithaca",
    new AbortController().signal,
  );
  await recording.finish(SESSION);
  const reads = observability.logs.find({ body: "turn failure could not be recorded for replay" });
  expect(reads.length, "REPLAY_CHECK_THROWS_READ_FAILED").toBeGreaterThan(0);
  expect(
    reads.some((record) => "error" in record.attributes),
    "REPLAY_CHECK_THROWS_WITHHOLDS",
  ).toBe(false);
  expect(
    reads.map((record) => record.attributes["error.class"]),
    "REPLAY_CHECK_THROWS_KEEPS_CLASS",
  ).toEqual(reads.map(() => "Error"));
});

// Review F4: a follow-up the backend refuses while its turn runs is logged without the refusal's text in a chat that
// holds Google data.
for (const chat of CHATS)
  test(`a follow-up the backend refuses, in a ${chat} chat, logs no text there`, async () => {
    let release: (() => void) | undefined;
    const { host, observability } = chatHost(chat, {
      capabilities: { followUp: true },
      async startTurn() {
        await new Promise<void>((resolve) => (release = resolve));
      },
      async followUp() {
        throw new Error(MESSAGE);
      },
    });
    cleanups.push(() => release?.());
    const authorization = testAuthorization("odysseus");
    const first = runSession(host, {
      authorization,
      text: "Read Penelope's letter again.",
      sessionId: SESSION,
      attachments: [],
    });
    await until(() => host.coordinator.bySession.get(SESSION)?.backendStarted === true);
    // A message to the running session, as a client's chat_message hands it over.
    await handleChatMessage(host, { send: () => {} } as unknown as WSContext, {
      authorization,
      text: "And the suitors' replies?",
      sessionId: SESSION,
      attachments: [],
    });
    await until(() => turnFailed(observability).length === 1);
    expect(turnFailed(observability), `FOLLOWUP_LOG ${chat}`).toEqual([
      { code: "FOLLOWUP_FAILED", error: chat === "none" ? MESSAGE : undefined },
    ]);
    expect(loggedMarker(observability), `FOLLOWUP_LOG_KEEPS_NO_BACKEND_TEXT ${chat}`).toBe(
      chat === "none",
    );
    release?.();
    await first;
  });

// #5612 item 52: on those helper paths, the resume and a follow-up refused once its turn's recorder is gone, a mark that
// cannot be read keeps its cause where the owner reads it, as the host's other reads of a mark keep theirs: the
// `google_mark_unreadable` governance event, `read` `host_log`, once per chat and read. Never the backend's text.
test("an unreadable mark on a resume and on a follow-up past its turn's recorder is kept as google_mark_unreadable, read host_log", async () => {
  let releaseTurn: (() => void) | undefined, refuseFollowUp: (() => void) | undefined;
  // Only the resume's history read fails: the turn's own boundary reads stay out of this test.
  let historyFails = false;
  const { host, observability, db } = chatHost("unreadable", {
    googleHistory: true,
    capabilities: { followUp: true },
    async startTurn() {
      await new Promise<void>((resolve) => (releaseTurn = resolve));
    },
    async followUp() {
      await new Promise<void>((resolve) => (refuseFollowUp = resolve));
      throw new Error(MESSAGE);
    },
    async getHistory() {
      if (historyFails) throw new Error(MESSAGE);
      return [];
    },
  });
  cleanups.push(() => {
    releaseTurn?.();
    refuseFollowUp?.();
  });
  // The turn's own recorder keeps its read (`activity_turn`); these are the helper paths' reads.
  const kept = () => hostLogMarks(db);
  // A follow-up handed to the running turn, refused by the backend only once that turn ended and its recorder went.
  const authorization = testAuthorization("odysseus");
  const first = runSession(host, {
    authorization,
    text: "Read Penelope's letter again.",
    sessionId: SESSION,
    attachments: [],
  });
  await until(() => host.coordinator.bySession.get(SESSION)?.backendStarted === true);
  const turnId = host.coordinator.bySession.get(SESSION)!.turnId;
  await handleChatMessage(host, { send: () => {} } as unknown as WSContext, {
    authorization,
    text: "And the suitors' replies?",
    sessionId: SESSION,
    attachments: [],
  });
  await until(() => refuseFollowUp !== undefined);
  const running = host.coordinator.bySession.get(SESSION)!;
  releaseTurn!();
  await first;
  expect(running.recorder, "HOST_LOG_FOLLOW_UP_PAST_ITS_RECORDER").toBeUndefined();
  refuseFollowUp!();
  // The harness records the event as the read fails, before the failure is logged.
  await until(() => turnFailed(observability).some((record) => record.code === "FOLLOWUP_FAILED"));
  expect(kept(), "HOST_LOG_FOLLOW_UP_MARK_KEPT").toEqual([
    { read: "host_log", sessionId: SESSION, turnId, actor: "interactive" },
  ]);
  // A resume whose history read fails, in the same chat: the same read, already kept for this chat, is not kept twice.
  historyFails = true;
  const handlers = createWsHandlers(host, testPrincipal());
  const ws = { send: () => {} } as unknown as WSContext;
  await handlers.onOpen(undefined as never, ws);
  handlers.onMessage(
    { data: JSON.stringify({ type: "session_resume", sessionId: SESSION }) } as MessageEvent,
    ws,
  );
  await until(() =>
    turnFailed(observability).some((record) => record.code === "SESSION_LOAD_ERROR"),
  );
  expect(kept(), "HOST_LOG_MARK_KEPT_ONCE_PER_CHAT_AND_READ").toEqual([
    { read: "host_log", sessionId: SESSION, turnId, actor: "interactive" },
  ]);
  // #5612 item 62: the event keeps the read's own cause, and each read that failed is the helper's WARN too.
  expect(hostLogCauses(db), "HOST_LOG_MARK_KEEPS_THE_READS_CAUSE").toEqual([UNREADABLE_CAUSE]);
  expect(markWarnings(observability), "HOST_LOG_MARK_WARNS_EACH_READ").toEqual([
    MARK_WARNING,
    MARK_WARNING,
  ]);
  expect(loggedMarker(observability), "HOST_LOG_KEEPS_NO_BACKEND_TEXT").toBe(false);
  expect(
    JSON.stringify(
      queryGovernanceEvents(db, { kinds: ["google_mark_unreadable"], limit: 10 }),
    ).includes(MARKER),
    "HOST_LOG_MARK_EVENT_KEEPS_NO_BACKEND_TEXT",
  ).toBe(false);
});

// #5612 item 52: a resume is a read of its own, with no turn: in a chat no other read kept, the resume keeps its cause.
test("an unreadable mark on a resume alone is kept as google_mark_unreadable, read host_log, with no turn", async () => {
  const { host, observability, db } = chatHost("unreadable", {
    googleHistory: true,
    async getHistory() {
      throw new Error(MESSAGE);
    },
  });
  const handlers = createWsHandlers(host, testPrincipal());
  const ws = { send: () => {} } as unknown as WSContext;
  await handlers.onOpen(undefined as never, ws);
  handlers.onMessage(
    { data: JSON.stringify({ type: "session_resume", sessionId: SESSION }) } as MessageEvent,
    ws,
  );
  await until(() => turnFailed(observability).length === 1);
  expect(hostLogMarks(db), "HOST_LOG_RESUME_MARK_KEPT").toEqual([
    { read: "host_log", sessionId: SESSION, turnId: null, actor: "interactive" },
  ]);
  // #5612 item 62: the read's own cause, and the helper's WARN.
  expect(hostLogCauses(db), "HOST_LOG_RESUME_MARK_KEEPS_THE_READS_CAUSE").toEqual([
    UNREADABLE_CAUSE,
  ]);
  expect(markWarnings(observability), "HOST_LOG_RESUME_MARK_WARNS").toEqual([MARK_WARNING]);
});

/** What reading the mark of an `unreadable` chat fails with: its table was moved away. */
const UNREADABLE_CAUSE = {
  errorClass: "SQLiteError:SQLITE_ERROR",
  message: "no such table: google_chat_markers",
};
/** The helper's WARN for such a read: the chat and the failure's class from the host's fixed list, no text (#5612 item 89). */
const MARK_WARNING = { "session.id": SESSION, "error.class": "SQLiteError" };

/** The causes the helper paths' `google_mark_unreadable` events kept, oldest first. */
function hostLogCauses(db: ReturnType<typeof createUiDb>) {
  return queryGovernanceEvents(db, { kinds: ["google_mark_unreadable"], limit: 100 })
    .map((event) => event.payload as { read: string; errorClass: string; message: string })
    .filter((payload) => payload.read === "host_log")
    .map(({ errorClass, message }) => ({ errorClass, message }));
}

/** The WARNs `chatHoldsGoogleData` logged for a mark it could not read. */
function markWarnings(observability: ReturnType<typeof createRecordingObservability>) {
  return observability.logs
    .find({
      body: "Google chat mark unreadable; the host log keeps no failure text for this chat",
      severity: "WARN",
    })
    .map((record) => record.attributes);
}

/** The `google_mark_unreadable` events the helper paths kept (`read` `host_log`), oldest first. */
function hostLogMarks(db: ReturnType<typeof createUiDb>) {
  return queryGovernanceEvents(db, { kinds: ["google_mark_unreadable"], limit: 100 })
    .map((event) => ({
      read: (event.payload as { read: string }).read,
      sessionId: event.sessionId,
      turnId: event.turnId,
      actor: event.actor,
    }))
    .filter((event) => event.read === "host_log");
}
