/**
 * When a session counts as ready again (#577): only once the host's replay
 * for the selected session has ended on this socket. The client, its stores
 * and its frame handling are real; the socket is scripted. The browser proof
 * is `connection-diagnostics-runtime.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  HISTORY_PAGING_CAPABILITY,
  PROTOCOL_REV,
  type ClientMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { connectionMetrics } from "../src/lib/connection-metrics.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { connectionLogOf } from "../src/ws-client/connection-log.js";

class Socket {
  static instances: Socket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  sent: string[] = [];
  constructor() {
    Socket.instances.push(this);
  }
  send(raw: string) {
    this.sent.push(raw);
  }
  close() {
    this.readyState = 3;
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }
  deliver(...frames: unknown[]) {
    for (const frame of frames) this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
  resumes() {
    return this.sent
      .map((raw) => JSON.parse(raw) as ClientMessage)
      .flatMap((frame) => (frame.type === "session_resume" ? [frame] : []));
  }
}
const realSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
const roots: BrainUiRoot[] = [];
afterEach(() => {
  try {
    for (const root of roots.splice(0)) root.dispose();
  } finally {
    if (realSocket) Object.defineProperty(globalThis, "WebSocket", realSocket);
    else delete (globalThis as { WebSocket?: unknown }).WebSocket;
  }
});

const VOYAGE = "odysseus-voyage";
const LOOM = "penelope-loom";
const info = (sessionId = VOYAGE, more = {}) => ({
  type: "session_info",
  sessionId,
  isNew: false,
  ...more,
});
const turns = (answer = "Penelope still weaves by day at Ithaca.") => [
  { role: "user", content: "What news from home?", toolCalls: [] },
  { role: "assistant", content: answer, toolCalls: [] },
];
const history = (sessionId = VOYAGE, more = {}) => ({
  type: "session_history",
  sessionId,
  messages: turns(),
  ...more,
});
const status = (status: string, sessionId: string | undefined = VOYAGE, more = {}) => ({
  type: "status",
  status,
  sessionId,
  ...more,
});
const greeting = { type: "status", status: "idle" };

function open(capabilities = {}): Socket {
  const socket = Socket.instances.at(-1)!;
  socket.readyState = 1;
  socket.onopen?.();
  socket.deliver({ type: "server_hello", protocolRev: PROTOCOL_REV, capabilities }, greeting);
  return socket;
}
/** The voyage in view, replayed and ready. */
function ready() {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(root);
  const log = connectionLogOf(root);
  const states = () =>
    log.store.getState().events.flatMap((event) => (event.type === "session" ? [event] : []));
  const now = () => log.store.getState().live.session;
  const recovery = () =>
    connectionMetrics(log.store.getState(), performance.now()).outages.at(-1)?.recovery.state;
  root.connection.connect();
  const socket = open();
  expect(now()).toBe("none");
  root.stores.chat.getState().setActiveSession(VOYAGE);
  expect(now()).toBe("resync");
  socket.deliver(info(), history(), status("idle"));
  expect(now()).toBe("ready");
  const reconnect = () => {
    Socket.instances.at(-1)!.drop();
    expect(now()).toBe("none");
    root.connection.reconnectNow();
    return open();
  };
  return { root, socket, log, now, states, recovery, reconnect };
}

describe("a reconnect of an idle session", () => {
  test("is ready once, at the status that ends its own replay", () => {
    const { reconnect, now, states, recovery } = ready();
    const before = states().filter((event) => event.state === "ready").length;
    const socket = reconnect();
    expect(socket.resumes()).toHaveLength(1);
    // Neither the open socket, the hello, nor the host's greeting is an answer.
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
    socket.deliver(info());
    expect(now()).toBe("resync");
    socket.deliver(history(), history(VOYAGE, { append: true }));
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
    socket.deliver(status("queued"));
    expect(now()).toBe("resync");
    socket.deliver(status("idle"));
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
    socket.deliver(status("idle"));
    expect(states().filter((event) => event.state === "ready")).toHaveLength(before + 1);
  });

  test("a replay lost with its socket counts for nothing on the next one", () => {
    const { reconnect, now, recovery } = ready();
    reconnect().deliver(info(), history());
    const socket = reconnect();
    socket.deliver(status("idle"));
    expect([now(), recovery()]).toEqual(["resync", "pending"]);
    socket.deliver(info(), history(), status("idle"));
    expect([now(), recovery()]).toEqual(["ready", "measured"]);
  });

  test("a background session's replay does not make the selected one ready", () => {
    const { reconnect, now } = ready();
    const socket = reconnect();
    socket.deliver(info(LOOM), history(LOOM), status("idle", LOOM));
    expect(now()).toBe("resync");
  });

  for (const code of ["SESSION_LOAD_ERROR", "SESSION_NOT_FOUND"])
    test(`${code} for the replay reports no readiness`, () => {
      const { reconnect, now, recovery } = ready();
      const socket = reconnect();
      socket.deliver(info(), { type: "error", code, message: "No tablet", sessionId: VOYAGE });
      expect([now(), recovery()]).toEqual(["none", "unreported"]);
      socket.deliver(status("idle"));
      expect(now()).toBe("none");
    });
});

test("a reconnect in a running turn is ready only after the replay that follows its end", () => {
  const { root, socket, reconnect, now, recovery } = ready();
  const chat = root.stores.chat.getState();
  chat.startAssistantMessage(VOYAGE);
  chat.appendText(VOYAGE, "The wind turns");
  expect(now()).toBe("ready");
  socket.deliver(status("thinking", VOYAGE, { turnId: "wind-turn" }));
  const next = reconnect();
  // The host's snapshot of the running turn comes beside the answer to the resume.
  next.deliver(info(VOYAGE, { turnId: "wind-turn" }), info());
  next.deliver(history(), status("thinking", VOYAGE, { turnId: "wind-turn" }));
  expect(now()).toBe("resync");
  next.deliver(history(), status("thinking", VOYAGE, { turnId: "wind-turn" }));
  expect([now(), recovery()]).toEqual(["resync", "pending"]);
  next.deliver(status("idle", VOYAGE, { turnId: "wind-turn" }));
  expect(next.resumes(), "the turn's end asks for the whole answer").toHaveLength(2);
  expect([now(), recovery()]).toEqual(["resync", "pending"]);
  next.deliver(info(), history(), status("idle"));
  expect([now(), recovery()]).toEqual(["ready", "measured"]);
});

describe("changing the session", () => {
  test("before the lost one is ready interrupts its recovery, whatever the new one does", () => {
    const { root, reconnect, now, recovery, log } = ready();
    const socket = reconnect();
    root.stores.chat.getState().setActiveSession(LOOM);
    expect(recovery()).toBe("interrupted");
    expect(log.store.getState().events.at(-1)).toMatchObject({ type: "session", switched: true });
    socket.deliver(info(), history(), status("idle"));
    expect(now(), "the voyage's late replay").toBe("resync");
    socket.deliver(info(LOOM), history(LOOM), status("idle", LOOM));
    expect([now(), recovery()]).toEqual(["ready", "interrupted"]);
  });

  test("while the socket is down interrupts it too, and a draft has nothing to be ready", () => {
    const { root, socket, now, recovery } = ready();
    socket.drop();
    root.stores.chat.getState().setActiveSession(null);
    expect(recovery()).toBe("interrupted");
    root.connection.reconnectNow();
    open();
    expect(now()).toBe("none");
  });
});

test("a cold open in pages is ready when the last page is drawn and its status came", () => {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const { root, now } = ready();
  Socket.instances.at(-1)!.drop();
  root.connection.reconnectNow();
  const socket = open({ [HISTORY_PAGING_CAPABILITY]: true });
  socket.deliver(info(), history(), status("idle"));
  root.stores.chat.getState().setActiveSession(LOOM);
  const { pageId } = socket.resumes().at(-1)!;
  expect(pageId).toBeString();
  const part = (chunkIndex: number, more = {}) =>
    history(LOOM, {
      pageId,
      mode: "replace",
      startIndex: 0,
      totalMessages: 4,
      hasMore: false,
      chunkIndex,
      ...more,
    });
  socket.deliver(info(LOOM), part(0));
  expect(now()).toBe("resync");
  // A turn elsewhere reports in between; the page is still incomplete.
  socket.deliver(status("thinking", LOOM));
  expect(now()).toBe("resync");
  socket.deliver(part(2, { append: true }));
  expect(now()).toBe("resync");
  socket.deliver(status("idle", LOOM));
  expect(now()).toBe("ready");
});

test("a page the client refuses is replaced, and only its replacement counts", () => {
  const { root, now } = ready();
  Socket.instances.at(-1)!.drop();
  root.connection.reconnectNow();
  const socket = open({ [HISTORY_PAGING_CAPABILITY]: true });
  root.stores.chat.getState().setActiveSession(LOOM);
  const asked = socket.resumes().length;
  const { pageId } = socket.resumes().at(-1)!;
  socket.deliver(
    info(LOOM),
    history(LOOM, { pageId, mode: "replace", startIndex: 7, totalMessages: 2, chunkIndex: 7 }),
  );
  expect(socket.resumes()).toHaveLength(asked + 1);
  // Its status ends nothing, and the restoration asks once more on an idle host.
  socket.deliver(status("idle", LOOM));
  expect(socket.resumes()).toHaveLength(asked + 2);
  expect(now()).toBe("resync");
  socket.deliver(info(LOOM), info(LOOM), history(LOOM), status("idle", LOOM));
  expect(now(), "one of the two replays is still due").toBe("resync");
  socket.deliver(history(LOOM), status("idle", LOOM));
  expect(now()).toBe("ready");
});

test("a lock ends the session's readiness and the recovery it was in", async () => {
  const { root, reconnect, now, recovery } = ready();
  reconnect().deliver(info());
  await root.authLock.expire("Odysseus signed out", true);
  expect(now()).toBe("none");
  // The gate does this once the protected page is gone.
  root.authLock.dropContext();
  expect([now(), recovery()]).toEqual(["none", "interrupted"]);
});
