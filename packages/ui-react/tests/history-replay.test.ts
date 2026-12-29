/**
 * Incremental history in the page (#6277): a resume offers the proof of the
 * rows the page holds as the host sent them, and a reply that carries only
 * what follows them ends in the same transcript as a full replay. The host
 * half here is the real `sendSessionHistory`; the socket is a double.
 */
import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test";
import {
  INCREMENTAL_HISTORY_CAPABILITY,
  PROTOCOL_REV,
  type ClientSessionResume,
  type ServerSessionHistory,
  type SessionHistoryMessage,
  type StateRoomObservation,
} from "@schlessera/brain-ui-sdk/protocol";
import { sendSessionHistory } from "../../ui-server/src/ws/history.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { createHistoryReplay } from "../src/ws-client/history-replay.js";

interface Resume {
  type: string;
  sessionId: string;
  sinceIndex?: number;
  headDigest?: string;
  pageId?: string;
  limit?: number;
}

class Socket {
  static last: Socket;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  sent: string[] = [];
  constructor() {
    Socket.last = this;
  }
  send(raw: string) {
    this.sent.push(raw);
  }
  close() {
    this.readyState = 3;
  }
  deliver(frame: unknown) {
    this.raw(JSON.stringify(frame));
  }
  raw(data: string) {
    this.onmessage?.({ data } as MessageEvent);
  }
  resumes(sessionId = "s1") {
    return this.sent
      .map((raw) => JSON.parse(raw) as Resume)
      .filter((frame) => frame.type === "session_resume" && frame.sessionId === sessionId);
  }
}

const realSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
const roots: BrainUiRoot[] = [];
let hashes: Promise<ArrayBuffer>[] = [];
let digest: Mock<typeof crypto.subtle.digest>;
beforeEach(() => {
  const original = crypto.subtle.digest.bind(crypto.subtle);
  digest = spyOn(crypto.subtle, "digest").mockImplementation(((...args: [string, Uint8Array]) => {
    const hash = original(...(args as Parameters<typeof original>));
    hashes.push(hash);
    return hash;
  }) as typeof crypto.subtle.digest);
});
afterEach(() => {
  digest.mockRestore();
  hashes = [];
  try {
    for (const root of roots.splice(0)) root.dispose();
  } finally {
    if (realSocket) Object.defineProperty(globalThis, "WebSocket", realSocket);
    else delete (globalThis as { WebSocket?: unknown }).WebSocket;
  }
});

/** Every digest the page asked for has been read, and what it asked for next. */
async function hashed() {
  for (let seen = -1; seen !== hashes.length;) {
    seen = hashes.length;
    await Promise.all(hashes);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }
}

const hello = (extra: object = {}, incremental = true) => ({
  type: "server_hello",
  protocolRev: PROTOCOL_REV,
  capabilities: incremental ? { [INCREMENTAL_HISTORY_CAPABILITY]: true } : {},
  principalKey: "odysseus",
  ...extra,
});
const user = (content: string, turnId?: string): SessionHistoryMessage => ({
  role: "user",
  content,
  toolCalls: [],
  ...(turnId ? { turnId } : {}),
});
const answer = (content: string, turnId?: string): SessionHistoryMessage => ({
  ...user(content, turnId),
  role: "assistant",
});
const LOG = [
  user("Where are we bound?", "t1"),
  answer("Ithaca.", "t1"),
  user("And the Sirens?", "t2"),
  answer("Wax for the crew.", "t2"),
];
const NEXT = [user("And me?", "t3"), answer("Bind me to the mast.", "t3")];

function page() {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
    // Another login's account is asked for (#3231); this host gives none.
    request: async () => new Response(null, { status: 503 }),
  });
  roots.push(root);
  root.connection.connect();
  return { root, socket: opened() };
}
function opened(greeting: object | null = hello()): Socket {
  const socket = Socket.last;
  socket.readyState = 1;
  socket.onopen?.();
  if (greeting) socket.deliver(greeting);
  return socket;
}
function reconnect(root: BrainUiRoot, greeting: object | null = hello()): Socket {
  const old = Socket.last;
  old.readyState = 3;
  old.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  root.connection.reconnectNow();
  expect(Socket.last).not.toBe(old);
  return opened(greeting);
}

/** The host's frames for one resume, as its handler sends them. */
function replyTo(
  resume: Resume,
  rows: SessionHistoryMessage[],
  sessionId = "s1",
  stateRoom?: StateRoomObservation,
) {
  const raw: string[] = [];
  sendSessionHistory(
    { send: (data: string) => void raw.push(data) } as never,
    sessionId,
    rows,
    stateRoom,
    undefined,
    resume.pageId ? (resume as ClientSessionResume) : undefined,
    null,
    { resume },
  );
  return raw;
}
function respond(
  socket: Socket,
  rows: SessionHistoryMessage[],
  status: object = { status: "idle" },
  sessionId = "s1",
  stateRoom?: StateRoomObservation,
) {
  const raw = replyTo(socket.resumes(sessionId).at(-1)!, rows, sessionId, stateRoom);
  for (const data of raw) socket.raw(data);
  socket.deliver({ type: "status", sessionId, ...status });
  return raw.map((data) => JSON.parse(data) as ServerSessionHistory);
}

/** s1 in view with `rows` read from the host and proven. */
async function reading(rows = LOG) {
  const { root, socket } = page();
  root.stores.chat.getState().setActiveSession("s1");
  respond(socket, rows);
  await hashed();
  return { root, socket };
}
const drawn = (root: BrainUiRoot, sessionId = "s1") =>
  root.stores.chat
    .getState()
    .buffers[sessionId]!.messages.map(({ role, content }) => ({ role, content }));
const shown = (rows: SessionHistoryMessage[]) =>
  rows.map(({ role, content }) => ({ role, content }));

test("a reconnect offers the held rows, and an unchanged history arrives without any", async () => {
  const { root, socket } = await reading();
  expect(socket.resumes()).toEqual([{ type: "session_resume", sessionId: "s1" }]);
  const next = reconnect(root);
  expect(next.resumes()).toEqual([
    {
      type: "session_resume",
      sessionId: "s1",
      sinceIndex: 4,
      headDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    },
  ]);
  const ids = root.stores.chat.getState().buffers.s1!.messages.map((message) => message.id);
  const [frame] = respond(next, LOG);
  expect(frame).toMatchObject({ unchanged: true, messages: [] });
  expect(drawn(root)).toEqual(shown(LOG));
  expect(root.stores.chat.getState().buffers.s1!.messages.map((message) => message.id)).toEqual(
    ids,
  );
});

test("rows added while away arrive alone, and the next reconnect offers all of them", async () => {
  const { root } = await reading();
  const [frame] = respond(reconnect(root), [...LOG, ...NEXT]);
  expect(frame).toMatchObject({ incremental: true, messages: NEXT });
  expect(drawn(root)).toEqual(shown([...LOG, ...NEXT]));
  await hashed();
  expect(reconnect(root).resumes()[0]!.sinceIndex).toBe(6);
});

test("a suffix in chunks ends as a full replay in chunks does", async () => {
  const suffix = Array.from({ length: 24 }, (_, i) => answer(`${i} ${"oar ".repeat(12_000)}`));
  const { root } = await reading();
  const frames = respond(reconnect(root), [...LOG, ...suffix]);
  expect(frames.length).toBeGreaterThan(2);
  const incremental = drawn(root);
  const { root: other } = await reading([...LOG, ...suffix]);
  expect(incremental).toEqual(drawn(other));
  expect(root.stores.chat.getState().buffers.s1!.replay).toBeFalsy();
});

test("rows edited on the host arrive whole and replace the held ones", async () => {
  const { root } = await reading();
  const edited = [user("Where are we bound, truly?", "t1"), ...LOG.slice(1)];
  const next = reconnect(root);
  const [frame] = respond(next, edited);
  expect(frame!.messages).toEqual(edited);
  expect(drawn(root)).toEqual(shown(edited));
  expect(next.resumes()).toHaveLength(1);
});

test("a turn that runs on after its rows were read is not offered, and its rows are read again", async () => {
  const { root, socket } = page();
  root.stores.chat.getState().setActiveSession("s1");
  const running = [...LOG, user("And me?", "t3"), answer("Bind", "t3")];
  respond(socket, running, { status: "thinking", turnId: "t3" });
  await hashed();
  const next = reconnect(root);
  expect(next.resumes()[0]!.sinceIndex).toBe(4);
  const [frame] = respond(next, [...LOG, ...NEXT]);
  expect(frame).toMatchObject({ incremental: true, startIndex: 4 });
  expect(drawn(root)).toEqual(shown([...LOG, ...NEXT]));
});

test("a frame that rewrites an older turn offers only what came before it", async () => {
  const { root, socket } = await reading();
  socket.deliver({
    type: "message_links",
    sessionId: "s1",
    turnId: "t2",
    links: [{ from: "a.md", to: "b.md" }],
  });
  await hashed();
  expect(reconnect(root).resumes()[0]!.sinceIndex).toBe(2);
});

test("the host's own snapshot on connect does not spend the offer", async () => {
  const { root } = await reading();
  const next = reconnect(root);
  next.deliver({ type: "session_history", sessionId: "s1", messages: LOG });
  const [frame] = respond(next, [...LOG, ...NEXT]);
  expect(frame).toMatchObject({ incremental: true });
  expect(next.resumes()).toHaveLength(1);
  expect(drawn(root)).toEqual(shown([...LOG, ...NEXT]));
});

for (const [name, change] of Object.entries({
  "another start": { startIndex: 3 },
  "a count that is too small": { totalMessages: 4 },
  "nothing after the held rows": { messages: [], totalMessages: 4 },
  "no digest": { headDigest: undefined },
  "an unchanged mark with another digest": {
    incremental: undefined,
    unchanged: true,
    messages: [],
    totalMessages: 4,
  },
})) {
  test(`a partial reply with ${name} is not shown, and one full replay is asked for`, async () => {
    const { root } = await reading();
    const next = reconnect(root);
    const [good] = replyTo(next.resumes()[0]!, [...LOG, ...NEXT]);
    const bad = { ...JSON.parse(good!), ...change };
    next.deliver(bad);
    expect(drawn(root)).toEqual(shown(LOG));
    expect(next.resumes().slice(1)).toEqual([{ type: "session_resume", sessionId: "s1" }]);
    // A host that keeps answering so is not asked in a circle.
    next.deliver(bad);
    expect(next.resumes()).toHaveLength(2);
    respond(next, [...LOG, ...NEXT]);
    expect(drawn(root)).toEqual(shown([...LOG, ...NEXT]));
  });
}

test("a suffix whose digest does not come out is read again in full", async () => {
  const { root } = await reading();
  const next = reconnect(root);
  const [good] = replyTo(next.resumes()[0]!, [...LOG, ...NEXT]);
  next.deliver({ ...JSON.parse(good!), headDigest: "0".repeat(64) });
  await hashed();
  expect(next.resumes().slice(1)).toEqual([{ type: "session_resume", sessionId: "s1" }]);
  respond(next, LOG);
  await hashed();
  expect(drawn(root)).toEqual(shown(LOG));
  expect(reconnect(root).resumes()[0]!.sinceIndex).toBe(4);
});

test("a suffix the host's status cuts short is read again in full", async () => {
  const suffix = Array.from({ length: 24 }, (_, i) => answer(`${i} ${"oar ".repeat(12_000)}`));
  const { root } = await reading();
  const next = reconnect(root);
  const raw = replyTo(next.resumes()[0]!, [...LOG, ...suffix]);
  next.raw(raw[0]!);
  next.deliver({ type: "status", sessionId: "s1", status: "idle" });
  expect(next.resumes().slice(1)).toEqual([{ type: "session_resume", sessionId: "s1" }]);
  respond(next, [...LOG, ...suffix]);
  expect(drawn(root)).toEqual(shown([...LOG, ...suffix]));
});

test("a socket lost between chunks leaves the next one to offer nothing it does not hold", async () => {
  const suffix = Array.from({ length: 24 }, (_, i) => answer(`${i} ${"oar ".repeat(12_000)}`));
  const { root } = await reading();
  const next = reconnect(root);
  next.raw(replyTo(next.resumes()[0]!, [...LOG, ...suffix])[0]!);
  await hashed();
  const third = reconnect(root);
  expect(third.resumes()[0]!.sinceIndex).toBe(4);
  respond(third, [...LOG, ...suffix]);
  expect(drawn(root)).toEqual(shown([...LOG, ...suffix]));
});

test("a second request while the first is unanswered offers nothing", async () => {
  const { root } = await reading();
  const next = reconnect(root);
  root.connection.send({ type: "session_resume", sessionId: "s1" });
  expect(next.resumes().map((resume) => resume.sinceIndex)).toEqual([4, undefined]);
});

test("a host without the capability is offered nothing once it has said so", async () => {
  const { root, socket } = await reading();
  // A second chat, read before the drop and asked for only after the hello.
  root.stores.chat.getState().setMessages("s2", []);
  root.connection.send({ type: "session_resume", sessionId: "s2" });
  respond(socket, LOG, undefined, "s2");
  await hashed();
  const next = reconnect(root, hello({}, false));
  // Sent as the socket opened, before the host was known: it ignores the proof.
  expect(next.resumes()).toHaveLength(1);
  next.deliver({ type: "session_history", sessionId: "s1", messages: [...LOG, ...NEXT] });
  next.deliver({ type: "status", sessionId: "s1", status: "idle" });
  expect(drawn(root)).toEqual(shown([...LOG, ...NEXT]));
  root.connection.send({ type: "session_resume", sessionId: "s2" });
  expect(next.resumes("s2")).toEqual([{ type: "session_resume", sessionId: "s2" }]);
});

test("another login's connection reuses nothing the first one read", async () => {
  const { root } = await reading();
  const next = reconnect(root, null);
  // The first login's request waits in the hello (#6278); this host answers another one.
  const { bootstrap } = JSON.parse(next.sent[0]!);
  expect(bootstrap).toMatchObject({ principalKey: "odysseus", requests: [{ sinceIndex: 4 }] });
  const [good] = replyTo(bootstrap.requests[0], [...LOG, ...NEXT]);
  next.deliver(hello({ principalKey: "telemachus" }));
  next.raw(good!);
  expect(drawn(root)).toEqual(shown(LOG));
  expect(next.resumes().slice(1)).toEqual([{ type: "session_resume", sessionId: "s1" }]);
});

test("without a digest API every replay is full", async () => {
  digest.mockImplementation(() => Promise.reject(new Error("insecure context")));
  const { root } = await reading();
  expect(reconnect(root).resumes()).toEqual([{ type: "session_resume", sessionId: "s1" }]);
});

test("a history the host's digest does not match is shown, and never offered", async () => {
  const { root, socket } = page();
  root.stores.chat.getState().setActiveSession("s1");
  const [good] = replyTo({ type: "session_resume", sessionId: "s1" }, LOG);
  socket.deliver({ ...JSON.parse(good!), headDigest: "0".repeat(64) });
  socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
  await hashed();
  expect(drawn(root)).toEqual(shown(LOG));
  expect(reconnect(root).resumes()).toEqual([{ type: "session_resume", sessionId: "s1" }]);
});

const room = (usedBytes: number, observedAt: number) => ({
  usedBytes,
  allowanceBytes: 1_000,
  observedAt,
});

for (const more of [[], NEXT])
  test(`a ${more.length ? "suffix" : "history without new rows"} brings its state room, and an older one never replaces a live one`, async () => {
    const { root } = await reading();
    const next = reconnect(root);
    const [frame] = respond(next, [...LOG, ...more], undefined, "s1", room(400, 2_000));
    expect(frame).toHaveProperty(more.length ? "incremental" : "unchanged", true);
    expect(root.stores.chat.getState().stateRooms.s1!.observation).toMatchObject(room(400, 2_000));
    next.deliver({
      type: "result",
      sessionId: "s1",
      outcome: "success",
      costUsd: 0,
      durationMs: 1,
      numTurns: 1,
      isError: false,
      stateRoom: room(600, 3_000),
    });
    await hashed();
    const third = reconnect(root);
    expect(third.resumes()[0]).toHaveProperty("headDigest");
    respond(third, [...LOG, ...more], undefined, "s1", room(500, 2_500));
    expect(root.stores.chat.getState().stateRooms.s1!.observation).toMatchObject(room(600, 3_000));
  });

test("a chat whose transcript left the page is read whole again", async () => {
  const { root } = await reading();
  const chat = root.stores.chat.getState();
  chat.setActiveSession(null);
  for (let i = 0; i < 12; i++) root.stores.chat.getState().setMessages(`other-${i}`, []);
  expect(root.stores.chat.getState().buffers.s1).toBeUndefined();
  root.stores.chat.getState().setMessages("s1", []);
  root.connection.send({ type: "session_resume", sessionId: "s1" });
  expect(Socket.last.resumes().at(-1)).toEqual({ type: "session_resume", sessionId: "s1" });
});

/**
 * A turn that streams text, a tool with output and a pending approval over a
 * drop, with a message of the reader's own that the host has not stored.
 */
async function voyage(incremental: boolean) {
  const { root, socket } = page();
  root.stores.chat.getState().setActiveSession("s1");
  if (incremental) respond(socket, LOG);
  else socket.deliver({ type: "session_history", sessionId: "s1", messages: LOG });
  socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
  await hashed();
  const turn = { sessionId: "s1", turnId: "t3" };
  root.stores.chat.getState().addUserMessage("s1", "And me?");
  root.stores.chat.getState().startAssistantMessage("s1");
  socket.deliver({ type: "session_info", ...turn, isNew: false });
  socket.deliver({ type: "text_delta", ...turn, text: "Bind me " });
  root.connection.flushChatDeltas();
  const next = reconnect(root);
  const tool = {
    id: "rope",
    name: "Bash",
    input: { command: "knot --bowline" },
    output: "tied",
    status: "complete",
  };
  const stored: SessionHistoryMessage[] = [
    ...LOG,
    user("And me?", "t3"),
    { ...answer("Bind me to the mast", "t3"), toolCalls: [tool as never] },
  ];
  if (incremental)
    expect(respond(next, stored, { status: "thinking", turnId: "t3" })[0]!.incremental).toBe(true);
  else {
    next.deliver({ type: "session_history", sessionId: "s1", messages: stored });
    next.deliver({ type: "status", sessionId: "s1", status: "thinking", turnId: "t3" });
  }
  next.deliver({
    type: "tool_approval_request",
    ...turn,
    toolUseId: "wax",
    toolName: "Bash",
    input: { command: "seal --ears crew" },
    kind: "command",
  });
  next.deliver({ type: "text_delta", ...turn, text: ", and row." });
  root.connection.flushChatDeltas();
  const buffer = root.stores.chat.getState().buffers.s1!;
  return JSON.parse(
    JSON.stringify(buffer, (key, value: unknown) =>
      key === "id" && typeof value === "string" && value !== "rope" && value !== "wax"
        ? "id"
        : /(At|timestamp|Ms|lastAccess|lastTouched)$/i.test(key)
          ? 0
          : value,
    ),
  ) as { messages: { content: string }[] };
}

test("a live turn with a tool, an approval and an unsent-looking message ends as a full replay ends", async () => {
  const incremental = await voyage(true);
  expect(incremental.messages.at(-1)!.content).toContain("Bind me to the mast, and row.");
  expect(incremental).toEqual(await voyage(false));
});

test("a page that opens a chat with every row is offered once whole, never part of one (#6706)", async () => {
  const paging = hello({
    capabilities: { [INCREMENTAL_HISTORY_CAPABILITY]: true, historyPaging: true },
  });
  const long = Array.from({ length: 30 }, (_, i) => user(`${i} ${"x".repeat(50_000)}`));
  const { root, socket } = page();
  socket.deliver(paging);
  root.stores.chat.getState().setActiveSession("s1");
  const request = socket.resumes().at(-1)!;
  expect(request.pageId).toBeString();
  const chunks = replyTo(request, long);
  expect(chunks.length).toBeGreaterThan(2);
  // Lost after its first chunk: neither shown nor held.
  socket.raw(chunks[0]!);
  await hashed();
  const second = reconnect(root, paging);
  const again = second.resumes().at(-1)!;
  expect(again.pageId).toBeString();
  expect(again).not.toHaveProperty("sinceIndex");
  respond(second, long);
  expect(root.stores.chat.getState().buffers.s1!.messages).toHaveLength(30);
  await hashed();
  const third = reconnect(root, paging);
  expect(third.resumes().at(-1)).toMatchObject({ sinceIndex: 30 });
  expect(third.resumes().at(-1)).not.toHaveProperty("pageId");
  // A chat long enough to open on its newest rows proves nothing.
  const many = Array.from({ length: 300 }, (_, i) => user(`Oar ${i}`));
  root.stores.chat.getState().setActiveSession("s2");
  respond(third, many, undefined, "s2");
  expect(root.stores.chat.getState().buffers.s2!.messages).toHaveLength(100);
  await hashed();
  const fourth = reconnect(root, paging);
  expect(fourth.resumes("s2").at(-1)).toEqual({ type: "session_resume", sessionId: "s2" });
});

// With deletion and changes of login (#3231).

/** The replay alone, holding LOG as proven rows of s1. */
async function replaying() {
  const { root } = page();
  root.stores.chat.getState().setActiveSession("s1");
  const socket = {
    hello: "received" as const,
    capabilities: { [INCREMENTAL_HISTORY_CAPABILITY]: true } as Record<string, boolean>,
    principalKey: "odysseus" as string | null,
  };
  const full: string[] = [];
  const replay = createHistoryReplay(root, {
    socket: () => socket,
    requestFull: (sessionId) => void full.push(sessionId),
  });
  const ask = () => {
    let sent!: ClientSessionResume;
    replay.resume({ type: "session_resume", sessionId: "s1" }, (msg) => ((sent = msg), true));
    return sent;
  };
  const reply = (resume: ClientSessionResume, rows: SessionHistoryMessage[]) =>
    replyTo(resume, rows).map((raw) => JSON.parse(raw) as ServerSessionHistory);
  for (const frame of reply(ask(), LOG)) replay.receive(frame);
  await hashed();
  return { root, socket, replay, full, ask, reply };
}

test("a proof is offered only on a connection of the login that read the rows", async () => {
  const { socket, ask } = await replaying();
  expect(ask()).toHaveProperty("sinceIndex", 4);
  const other = await replaying();
  other.socket.principalKey = "circe";
  // Asked by the page before the replay itself was handed the greeting.
  expect(other.ask()).toEqual({ type: "session_resume", sessionId: "s1" });
  expect(socket.principalKey).toBe("odysseus");
});

test("a partial reply that ends after its chat was deleted asks the host for nothing", async () => {
  const { root, replay, full, ask, reply } = await replaying();
  const frames = reply(ask(), [...LOG, ...NEXT]);
  expect(frames).toMatchObject([{ incremental: true }]);
  root.stores.deletions.retire({ sessionId: "s1", historyOwnerIds: [] });
  for (const frame of frames) replay.receive(frame);
  await hashed();
  expect(full).toEqual([]);
  replay.dispose();
});
