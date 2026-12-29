// History pages (#6706) of a chat that is being checked or deleted (#3231).
// A page belongs to the read that asked for it, so it must meet that read
// again once the host says the chat is live, and never a closed one.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { ClientMessage, SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { until } from "../../../tests/helpers/until.js";

const SHIP = "odysseus-ship";
const LOOM = "penelope-loom";

class Socket {
  static last: Socket;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  sent: {
    type: string;
    sessionId?: string;
    pageId?: string;
    beforeIndex?: number;
    bootstrap?: { requests: { type: string; view?: string; sessionId?: string }[] };
  }[] = [];
  constructor() {
    Socket.last = this;
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  close() {
    this.readyState = 3;
  }
  deliver(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
}

const voyage: SessionHistoryMessage[] = Array.from({ length: 300 }, (_, i) => ({
  role: i % 2 ? "assistant" : "user",
  content: `Ithaca ${i}`,
  toolCalls: [],
}));
const native = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
let root: BrainUiRoot;
/** The host's answer to the session list, held until a test releases it. */
let list: PromiseWithResolvers<string[]>;

beforeEach(() => {
  Object.defineProperty(globalThis, "WebSocket", {
    value: Socket,
    configurable: true,
    writable: true,
  });
  list = Promise.withResolvers();
  root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
    request: async (url) => {
      const path = new URL(url).pathname;
      if (path === "/api/sessions") {
        const ids = await list.promise;
        return Response.json({ sessions: ids.map((id) => ({ id })), retainedConversations: [] });
      }
      // An empty history proves nothing either way.
      if (path.startsWith("/api/sessions/")) return Response.json({ messages: [] });
      return Response.json({});
    },
  });
  root.connection.connect();
  greeted();
});
afterEach(() => {
  root.dispose();
  if (native) Object.defineProperty(globalThis, "WebSocket", native);
  else Reflect.deleteProperty(globalThis, "WebSocket");
});

function greeted() {
  Socket.last.readyState = 1;
  Socket.last.onopen?.();
  Socket.last.deliver({
    type: "server_hello",
    protocolRev: 5,
    principalKey: "odysseus",
    capabilities: {
      chatDeletion: true,
      historyPaging: true,
      activity: true,
      draftSaveAndSend: true,
    },
  });
}
/** The next connection, and what its hello asks for about a chat. */
function reconnected() {
  const old = Socket.last;
  old.readyState = 3;
  old.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  root.connection.reconnectNow();
  expect(Socket.last, "ANOTHER_SOCKET").not.toBe(old);
  greeted();
  const requests = Socket.last.sent[0]!.bootstrap?.requests ?? [];
  return requests.filter((r) => r.sessionId).map((r) => r.type);
}
const deleted = () =>
  Socket.last.deliver({
    type: "chat_retired",
    sessionId: SHIP,
    historyOwnerIds: [],
    generation: 1,
  });

const buffer = () => root.stores.chat.getState().buffers[SHIP];
const drawn = () => buffer()?.messages.map((m) => m.content);
const texts = (from: number, to = 300) => voyage.slice(from, to).map((m) => m.content);
const asked = () =>
  Socket.last.sent.filter((f) => f.type === "session_resume" && f.sessionId === SHIP);
const checking = () => root.stores.deletions.getState().validating.has(SHIP);
const idle = () => Socket.last.deliver({ type: "status", sessionId: SHIP, status: "idle" });
const tail = (chunk = {}) => ({
  type: "session_history",
  sessionId: SHIP,
  pageId: asked().at(-1)!.pageId,
  mode: "replace",
  totalMessages: 300,
  startIndex: 200,
  chunkIndex: 200,
  hasMore: true,
  rangeDigest: "a".repeat(64),
  messages: voyage.slice(200),
  ...chunk,
});
const older = (chunk = {}) => ({
  ...tail(),
  mode: "prepend",
  startIndex: 100,
  chunkIndex: 100,
  rangeDigest: "b".repeat(64),
  messages: voyage.slice(100, 200),
  ...chunk,
});
const readEarlier = () =>
  root.connection.send({ type: "session_resume", sessionId: SHIP, beforeIndex: 200, limit: 100 });

/** The last hundred messages are on screen. */
function open() {
  root.stores.chat.getState().setActiveSession(SHIP);
  Socket.last.deliver(tail());
  idle();
  expect(drawn(), "OPENED_ON_THE_LAST_PAGE").toEqual(texts(200));
}
async function live() {
  list.resolve([SHIP, LOOM]);
  await until(() => !checking());
}

test("a long chat opened while it is checked shows its first page from the one read", async () => {
  root.stores.chat.getState().setActiveSession(SHIP);
  void root.stores.deletions.validate([SHIP]);
  expect(asked(), "PAGED_READ").toMatchObject([{ limit: 100 }]);
  Socket.last.deliver(tail({ messages: voyage.slice(200, 250) }));
  Socket.last.deliver(tail({ append: true, chunkIndex: 250, messages: voyage.slice(250) }));
  idle();
  expect(drawn() ?? [], "NOTHING_BEFORE_THE_ANSWER").toEqual([]);
  await live();
  expect(drawn(), "FIRST_PAGE_SHOWN").toEqual(texts(200));
  expect(asked(), "ONE_READ_IS_ENOUGH").toHaveLength(1);
});

test("earlier messages that arrive while the chat is checked are added once it is live", async () => {
  open();
  void root.stores.deletions.validate([SHIP]);
  expect(readEarlier()).toBe(true);
  Socket.last.deliver(older({ messages: voyage.slice(100, 150) }));
  Socket.last.deliver(older({ append: true, chunkIndex: 150, messages: voyage.slice(150, 200) }));
  expect(drawn(), "NOTHING_BEFORE_THE_ANSWER").toEqual(texts(200));
  await live();
  expect(drawn(), "EARLIER_MESSAGES_ADDED").toEqual(texts(100));
  expect(buffer()?.historyPage, "NOT_STILL_LOADING").toMatchObject({ startIndex: 100 });
  expect(buffer()?.historyPage?.status).toBeUndefined();
});

test("earlier messages dropped by a check without an answer can be asked for again", async () => {
  open();
  void root.stores.deletions.validate([SHIP]);
  readEarlier();
  Socket.last.deliver(older());
  list.resolve([]);
  await until(() => buffer()?.historyPage?.status === "failed", "RETRY_OFFERED");
  expect(checking(), "STILL_UNCERTAIN").toBe(true);
  expect(drawn(), "NOTHING_ADDED").toEqual(texts(200));
  list = Promise.withResolvers();
  list.resolve([SHIP]);
  await root.stores.deletions.recheck();
  expect(checking()).toBe(false);
  expect(readEarlier(), "RETRY_ASKS_AGAIN").toBe(true);
  Socket.last.deliver(older());
  expect(drawn()).toEqual(texts(100));
});

for (const ending of ["deleted elsewhere", "put under a check"] as const)
  test(`a full replay staged for a paged chat that is ${ending} is not shown`, async () => {
    open();
    const seen: number[] = [];
    // A host answers a mid-turn reconnect with the whole transcript.
    Socket.last.deliver({ type: "session_history", sessionId: SHIP, messages: voyage });
    const off = root.stores.chat.subscribe((s) => {
      seen.push(s.buffers[SHIP]?.messages.length ?? 0);
    });
    if (ending === "deleted elsewhere") deleted();
    else void root.stores.deletions.validate([SHIP]);
    // Any next frame ends the staging, also one for another chat.
    Socket.last.deliver({ type: "status", sessionId: LOOM, status: "thinking" });
    off();
    expect(Math.max(0, ...seen), "STAGED_REPLAY_NEVER_PUBLISHED").toBeLessThanOrEqual(100);
    expect(root.stores.chat.getState().runStates[LOOM], "OTHER_CHAT_GOES_ON").toBe("streaming");
    if (ending === "deleted elsewhere") return expect(buffer()).toBeUndefined();
    await live();
    expect(drawn(), "SHOWN_ONCE_LIVE").toEqual(texts(0));
  });

test("a page still arriving when its chat is deleted leaves nothing behind", () => {
  open();
  readEarlier();
  Socket.last.deliver(older({ messages: voyage.slice(100, 150) }));
  deleted();
  Socket.last.deliver(older({ append: true, chunkIndex: 150, messages: voyage.slice(150, 200) }));
  idle();
  expect(buffer(), "NO_TRANSCRIPT").toBeUndefined();
  expect(readEarlier(), "NO_FURTHER_READ").toBe(false);
});

// What a connection asks for in its hello (#6278) leaves before any other
// frame, and past the fence every other frame meets.
test("a reconnect asks for the chat in view, and only for its history while it is checked", () => {
  open();
  expect(reconnected(), "LIVE_CHAT").toEqual(["session_resume", "activity_subscribe"]);
  Socket.last.deliver({ type: "session_history", sessionId: SHIP, messages: voyage });
  idle();
  void root.stores.deletions.validate([SHIP]);
  expect(reconnected(), "CHECKED_CHAT").toEqual(["session_resume"]);
});

for (const ending of ["deleted elsewhere", "being deleted here"] as const)
  test(`a reconnect asks for nothing of a chat ${ending} that is still selected`, () => {
    open();
    if (ending === "deleted elsewhere") deleted();
    else spyOn(root.stores.deletions, "hidden").mockImplementation((key) => key === SHIP);
    root.stores.chat.setState({ activeSessionId: SHIP });
    expect(reconnected()).toEqual([]);
  });

test("a message saved and sent in one frame meets the deletion fence as any other", async () => {
  open();
  const text = "Row on";
  const requestId = "row-on";
  const send = () =>
    root.connection.send({
      type: "draft_save_and_send",
      draftId: "draft-ship",
      ifMatch: 0,
      idempotencyKey: "save-1",
      save: { sessionId: SHIP, text: "", attachmentIds: [], snapshots: [] },
      message: { type: "chat_message", sessionId: SHIP, text, requestId },
    } as ClientMessage);
  const left = () => Socket.last.sent.filter((f) => f.type === "draft_save_and_send").length;
  void root.stores.deletions.validate([SHIP]);
  expect(send(), "CHECKED_CHAT").toBe(false);
  await live();
  expect(send(), "LIVE_CHAT").toBe(true);
  deleted();
  expect(send(), "DELETED_CHAT").toBe(false);
  expect(left(), "SENT_ONCE").toBe(1);
});
