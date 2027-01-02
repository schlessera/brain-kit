/**
 * A busy session on a stubbed connection, for the tests of its pending
 * follow-ups. A test file calls `closeRoots` after each of its tests.
 */
import { expect } from "bun:test";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";

export class Socket {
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
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  close() {
    this.readyState = 3;
    this.onclose?.({ code: 1000 } as CloseEvent);
  }
  deliver(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
}
const roots: BrainUiRoot[] = [];
/** What the test found in place of the stub, whole: a global can be an accessor, or absent. */
let found: { descriptor: PropertyDescriptor | undefined } | undefined;
export function closeRoots() {
  for (const root of roots.splice(0)) root.dispose();
  if (!found) return;
  if (found.descriptor) Object.defineProperty(globalThis, "WebSocket", found.descriptor);
  else Reflect.deleteProperty(globalThis, "WebSocket");
  found = undefined;
}

export const S = "sess-ithaca";
export const winds = {
  id: "fu-winds",
  requestId: "req-winds",
  text: "Ask Aeolus about the west wind",
  queuedAt: 1,
};
export const bag = {
  id: "fu-bag",
  requestId: "req-bag",
  text: "Keep the bag of winds shut",
  queuedAt: 2,
};

/** A session with one answer streaming, as a busy session looks. */
export function busy() {
  found ??= { descriptor: Object.getOwnPropertyDescriptor(globalThis, "WebSocket") };
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    writable: true,
    value: Socket,
  });
  const root = createBrainUiRoot({
    storage: null,
    storagePrefix: "follow-up-test",
    // A changed login asks which account it is; anything else is an unplanned request.
    request: (url, init) =>
      new URL(url).pathname === "/api/vpn-check"
        ? Promise.resolve(Response.json({ vpn: true, accountKey: null }))
        : fetch(url, init),
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  roots.push(root);
  root.connection.connect();
  const socket = Socket.instances.at(-1)!;
  socket.open();
  socket.deliver({
    type: "server_hello",
    protocolRev: 5,
    capabilities: { chatRequestAck: true, followUpQueue: true },
  });
  const chat = root.stores.chat.getState();
  chat.setActiveSession(S);
  socket.deliver({
    type: "session_history",
    sessionId: S,
    messages: [{ role: "user", content: "Chart the way home", toolCalls: [] }],
  });
  socket.deliver({ type: "session_info", sessionId: S, isNew: false, turnId: "turn-1" });
  socket.deliver({
    type: "text_delta",
    sessionId: S,
    turnId: "turn-1",
    text: "Plotting the course",
  });
  // Selecting the session asked for its history (#1328), which the replay
  // above answered. The tests below count the reads that come after it.
  const opened = socket.sent.filter((raw) => JSON.parse(raw).type === "session_resume");
  expect(opened.map((raw) => JSON.parse(raw))).toEqual([{ type: "session_resume", sessionId: S }]);
  socket.sent.splice(socket.sent.indexOf(opened[0]!), 1);
  return { root, socket };
}
export const messages = (root: BrainUiRoot) => root.stores.chat.getState().buffers[S]!.messages;
export const pending = (root: BrainUiRoot) => root.stores.followUp.getState().pending[S] ?? [];
export const users = (root: BrainUiRoot) =>
  messages(root)
    .filter((m) => m.role === "user")
    .map((m) => m.content);
