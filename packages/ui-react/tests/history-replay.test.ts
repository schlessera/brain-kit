/**
 * Incremental history in the page (#6277): a resume offers the proof of the
 * rows the page holds as the host sent them, and a reply that carries only
 * what follows them ends in the same transcript as a full replay. The host
 * half here is the real `sendSessionHistory`; the socket is a double.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { approvalRequestFrame } from "../../ui-server/src/ws/frames.js";
import { computeFixture } from "../../ui-server/tests/helpers/compute-host-fixture.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { createHistoryReplay } from "../src/ws-client/history-replay.js";
import { INPUT, KINDS, TOOL, type Kind, requestFrame } from "./ask-request-fixtures.js";
import type { AnswerPayload } from "../src/lib/answer-delivery/types.js";
import { replyToToolApproval } from "../src/lib/tool-approval.js";
import { ASK_DEFERRED_PAYLOAD } from "@schlessera/brain-ui-sdk/tool-contracts";
import { transcriptTimelineFor } from "../src/lib/transcript-timeline.js";
import { draftOwner } from "../src/lib/ask-exchanges.js";
import { takeComposerTextAsAnswer } from "../src/lib/ask-user-typed.js";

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
  hostAnswer = nothing;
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

/** Another login's account is asked for (#3231); this host gives none. */
const nothing = async (_url: string) => new Response(null, { status: 503 });
let hostAnswer = nothing;
function page() {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
    request: (url) => hostAnswer(url),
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

/** Resent requests arrive after history but before the running status (#6832).
 * The last send lost its receipt, so the page does not yet know it started. */
async function beforeReceipt({ failed = false, named = true, equal = false } = {}) {
  const prior = [LOG[0]!, answer("Ithaca.", named ? "t1" : undefined)];
  const { root, socket } = await reading(prior);
  const chat = root.stores.chat.getState;
  const buffer = () => chat().buffers.s1!;
  const sessionId = "s1";
  const send = (text: string, requestId: string) => {
    root.stores.drafts.getState().beginSend(
      {
        requestId,
        sessionId,
        text,
        draftId: "draft-" + requestId,
        attachments: [],
        message: { type: "chat_message", text, sessionId, requestId },
      },
      text,
    );
    chat().addUserMessage(sessionId, text, "typed", undefined, { requestId });
    chat().startAssistantMessage(sessionId, undefined, requestId);
  };
  const turnId = failed ? "two" : "one";
  const prompt = failed && !equal ? "And the tide?" : "Set sail";
  if (failed) {
    send("Set sail", "one");
    const scope = { sessionId, turnId: "one", requestId: "one" };
    socket.deliver({ type: "session_info", isNew: false, ...scope });
    socket.deliver({ type: "error", code: "BACKEND_ERROR", message: "No crew", ...scope });
    socket.deliver({ type: "status", status: "idle", sessionId, turnId: "one" });
    expect(buffer().messages.at(-1)?.failure?.message).toBe("No crew");
  }
  send(prompt, turnId);
  const replay = (rows: SessionHistoryMessage[], request: object, check: () => void) => {
    const next = reconnect(root, hello({ capabilities: { askReceipts: true } }));
    next.deliver({ type: "session_info", isNew: false, sessionId });
    for (const data of replyTo(next.resumes().at(-1)!, rows)) next.raw(data);
    next.deliver(request);
    check();
    next.deliver(request);
    check();
    next.deliver({ type: "status", status: "thinking", sessionId, turnId });
    check();
    return next;
  };
  return { root, buffer, prior, prompt, turnId, sessionId, replay };
}

const selections: Record<Kind, AnswerPayload> = {
  ask_user: { kind: "ask_user", answers: { "Which harbour first?": "Pylos" } },
  ask_user_list: { kind: "ask_user_list", answers: { oars: "Aboard", wine: "Missing" } },
  ask_user_rank: { kind: "ask_user_rank", order: ["scheria", "aeolia"], unchanged: false },
  ask_user_form: {
    kind: "ask_user_form",
    answers: { course: { value: "Coast" } },
    visibleNodes: ["course"],
  },
};

for (const kind of KINDS) {
  for (const named of [false, true]) {
    test(`#6832 ${kind} stays on its ${named ? "named" : "unnamed"} stream and closes with it`, async () => {
      const { root, socket } = await reading();
      const sessionId = "s1";
      const turnId = "crossing";
      const chat = root.stores.chat.getState;
      const buffer = () => chat().buffers.s1!;
      chat().startAssistantMessage(sessionId, named ? turnId : undefined);
      chat().appendText(sessionId, "Before we sail");
      const stream = buffer().messages.at(-1)!;
      const request = requestFrame(kind, "sail", turnId);
      socket.deliver(request);
      expect(buffer().messages.at(-1)?.id).toBe(stream.id);
      expect(buffer().messages.at(-1)?.askUserExchanges).toEqual([buffer().askUser!]);
      socket.deliver({ type: "status", status: "idle", sessionId, turnId });
      socket.deliver(request);
      expect(buffer().messages.flatMap((m) => m.askUserExchanges ?? [])).toMatchObject([
        { requestId: "sail", turnId, cancelled: true, terminal: true },
      ]);
    });
  }

  test(`#6832 a dismissed ${kind} stays closed when its saved tool is replayed`, async () => {
    const { root, buffer, prior, prompt, turnId, sessionId, replay } = await beforeReceipt();
    const requestId = "sail";
    const request = requestFrame(kind, requestId, turnId);
    const tool = { id: requestId, name: TOOL[kind], input: INPUT[kind] };
    const saved = [
      ...prior,
      user(prompt),
      { ...answer("Before we sail", turnId), toolCalls: [tool] },
    ];
    replay(saved, request, () => expect(buffer().askUser?.requestId).toBe(requestId));
    root.stores.chat.getState().cancelAskUser(sessionId, requestId);
    replay(saved, request, () => {
      expect(
        buffer().messages.flatMap((m) => m.askUserExchanges ?? []),
        "STILL_DISMISSED",
      ).toMatchObject([{ requestId, turnId, cancelled: true }]);
      expect(buffer().askUser).toBeNull();
    });
  });

  for (const scenario of ["R1", "R2", "R3", "R3 equal prompts"] as const) {
    test(`#6832 ${scenario} keeps one ${kind} on its turn until the tool takes the draft`, async () => {
      const { root, buffer, prior, prompt, turnId, sessionId, replay } = await beforeReceipt({
        failed: scenario !== "R1",
        equal: scenario === "R3 equal prompts",
      });
      const requestId = "sail";
      const request = requestFrame(kind, requestId, turnId);
      const saved = [...prior, user(prompt, turnId)];
      const history = scenario.startsWith("R3") ? saved : prior;
      const check = () => {
        const owners = buffer().messages.flatMap((m) => (m.askUserExchanges ?? []).map(() => m));
        expect(
          owners.map((m) => m.turnId ?? m.streamTurnId),
          "QUESTION_ROW",
        ).toEqual([turnId]);
        expect(owners[0]!.askUserExchanges![0]).toBe(buffer().askUser!);
        if (history === saved) {
          const at = buffer().messages.findLastIndex(
            (m) => m.role === "user" && m.content === prompt,
          );
          expect(at).toBeGreaterThanOrEqual(0);
          expect(buffer().messages.indexOf(owners[0]!)).toBeGreaterThan(at);
        }
      };
      replay(history, request, check);
      const live = buffer().askUser!;
      expect(live).toMatchObject({ requestId, turnId });
      replay(history, request, check);
      expect(buffer().askUser).toBe(live);
      // The next history can publish just the prompt, replacing the shell.
      if (history === prior) {
        replay(saved, request, check);
        expect(buffer().askUser, "PROMPT_KEEPS_DRAFT").toBe(live);
      }
      const tool = { id: requestId, name: TOOL[kind], input: INPUT[kind] };
      const next = replay(
        [...saved, { ...answer("Before we sail", turnId), toolCalls: [tool] }],
        request,
        check,
      );
      const owner = buffer().messages.find((m) => m.toolCalls.some((t) => t.id === requestId));
      expect(owner?.askUserExchanges?.[0], "KEEP_SELECTION").toBe(live);
      expect(
        await root.answers.submit({
          requestId: live.requestId,
          turnId: live.turnId,
          sessionId,
          payload: selections[kind],
        }),
      ).toBe("admitted");
      next.deliver(request);
      expect(buffer().askUser?.answeredAt).toBeNumber();
      const replies = next.sent
        .map((raw) => JSON.parse(raw))
        .filter((f) => f.type.endsWith("_response"));
      expect(replies).toHaveLength(1);
      expect(replies[0]).toMatchObject({ type: kind + "_response", requestId, turnId, sessionId });
    });
  }
}

for (const named of [false, true]) {
  test(`#6832 ${named ? "control" : "R4"} approval leaves the previous answer alone`, async () => {
    const { root, buffer, prior, prompt, turnId, sessionId, replay } = await beforeReceipt({
      named,
    });
    const tool = { id: "wax", name: "Write", input: { file_path: "wax.md" } };
    const request = {
      type: "tool_approval_request",
      sessionId,
      turnId,
      toolUseId: tool.id,
      toolName: tool.name,
      input: tool.input,
    };
    const check = () => {
      const owners = buffer().messages.flatMap((m) =>
        m.toolCalls.filter((t) => t.id === tool.id).map(() => m),
      );
      expect(
        owners.map((m) => m.turnId ?? m.streamTurnId),
        "APPROVAL_ROW",
      ).toEqual([turnId]);
      expect(owners[0]!.toolCalls[0]!.status).toBe("pending_approval");
    };
    replay(prior, request, check);
    replay(prior, request, check);
    const next = replay(
      [...prior, user(prompt, turnId), { ...answer("Before we sail", turnId), toolCalls: [tool] }],
      request,
      check,
    );
    const owner = buffer().messages.find((m) => m.content === "Before we sail")!;
    expect(
      replyToToolApproval(
        root,
        sessionId,
        (f) => root.connection.send(f),
        owner.toolCalls[0]!,
        true,
      ),
    ).toBe(true);
    expect(
      next.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "tool_approval"),
    ).toEqual([{ type: "tool_approval", toolUseId: tool.id, turnId, channel: "card" }]);
  });
}

test("#6832 an earlier saved tool id does not move new requests onto the finished turn", async () => {
  const { root, socket } = await reading([
    LOG[0]!,
    {
      ...LOG[1]!,
      toolCalls: [
        {
          id: "sail",
          name: TOOL.ask_user,
          input: INPUT.ask_user,
          output: JSON.stringify({ answers: { "Which harbour first?": "Pylos" } }),
        },
        { id: "wax", name: "Write", input: { file_path: "wax.md" }, output: "Written" },
      ],
    },
  ]);
  const messages = () => root.stores.chat.getState().buffers.s1!.messages;
  const earlier = messages()[1]!;
  socket.deliver(requestFrame("ask_user", "sail", "two"));
  socket.deliver({
    type: "tool_approval_request",
    turnId: "two",
    sessionId: "s1",
    toolUseId: "wax",
    toolName: "Write",
    input: { file_path: "wax.md" },
  });
  expect(messages()[1], "EARLIER_TOOL_UNTOUCHED").toBe(earlier);
  expect(messages().at(-1)).toMatchObject({
    turnId: "two",
    askUserExchanges: [{ requestId: "sail", turnId: "two" }],
    toolCalls: [{ id: "wax", status: "pending_approval" }],
  });
});

const waxApproval = (turnId: string) => ({
  type: "tool_approval_request",
  sessionId: "s1",
  turnId,
  toolUseId: "wax",
  toolName: "Write",
  input: { file_path: "wax.md" },
});

test("#6832 both pending questions on a prompt survive every running status", async () => {
  const rows = [user("Set sail")];
  const { root } = await reading(rows);
  const buffer = () => root.stores.chat.getState().buffers.s1!;
  const cards = () => buffer().messages.flatMap((m) => m.askUserExchanges ?? []);
  const requests = [
    requestFrame("ask_user", "sail", "one"),
    requestFrame("ask_user_list", "stores", "one"),
  ];
  const resume = () => {
    const next = reconnect(root, hello({ capabilities: { askReceipts: true } }));
    for (const data of replyTo(next.resumes().at(-1)!, rows)) next.raw(data);
    for (const request of requests) next.deliver(request);
    expect(cards().map((e) => e.requestId)).toEqual(["sail", "stores"]);
    next.deliver({ type: "status", sessionId: "s1", turnId: "one", status: "thinking" });
    expect(
      cards().map((e) => e.requestId),
      "BOTH_QUESTIONS",
    ).toEqual(["sail", "stores"]);
    return next;
  };
  resume();
  const first = cards();
  const next = resume();
  for (const [i, card] of cards().entries()) {
    expect(card).toBe(first[i]);
    expect(
      await root.answers.submit({
        requestId: card.requestId,
        sessionId: "s1",
        turnId: "one",
        payload: card.list ? selections.ask_user_list : selections.ask_user,
      }),
    ).toBe("admitted");
  }
  expect(
    next.sent
      .map((raw) => JSON.parse(raw))
      .filter((f) => f.type.endsWith("_response"))
      .map((f) => [f.requestId, f.turnId]),
  ).toEqual([
    ["sail", "one"],
    ["stores", "one"],
  ]);
});

for (const kind of KINDS) {
  test(`#6832 an unnamed tool keeps its dismissed ${kind} on replay`, async () => {
    const { root, buffer, prior, prompt, turnId, sessionId, replay } = await beforeReceipt();
    const tool = { id: "sail", name: TOOL[kind], input: INPUT[kind] };
    const saved = [...prior, user(prompt), { ...answer("Before we sail"), toolCalls: [tool] }];
    const request = requestFrame(kind, tool.id, turnId);
    replay(saved, request, () => expect(buffer().askUser?.requestId).toBe(tool.id));
    root.stores.chat.getState().cancelAskUser(sessionId, tool.id);
    replay(saved, request, () => {
      expect(
        buffer().messages.flatMap((m) => m.askUserExchanges ?? []),
        "UNNAMED_DISMISSED",
      ).toMatchObject([{ requestId: tool.id, turnId, cancelled: true }]);
      expect(buffer().askUser).toBeNull();
    });
  });
}

test("#6832 approval before question preserves the draft when the prompt replaces its shell", async () => {
  const { root, buffer, prior, prompt, turnId, sessionId, replay } = await beforeReceipt();
  const request = requestFrame("ask_user", "sail", turnId);
  replay(prior, request, () => {});
  const draft = buffer().askUser!;
  expect(draft.requestId).toBe("sail");
  const next = reconnect(root, hello({ capabilities: { askReceipts: true } }));
  for (const data of replyTo(next.resumes().at(-1)!, [...prior, user(prompt)])) next.raw(data);
  next.deliver(waxApproval(turnId));
  next.deliver(request);
  next.deliver({ type: "status", sessionId, turnId, status: "thinking" });
  expect(buffer().askUser, "APPROVAL_KEEPS_DRAFT").toBe(draft);
  expect(buffer().messages.at(-1)).toMatchObject({
    turnId,
    toolCalls: [{ id: "wax", status: "pending_approval" }],
    askUserExchanges: [{ requestId: "sail", turnId }],
  });
});

test("#6832 a deferred card without its tool does not take another turn's deltas", async () => {
  const { root, socket } = await reading([user("Set sail", "two")]);
  const delta = (text: string) =>
    socket.deliver({ type: "text_delta", sessionId: "s1", turnId: "two", text });
  delta("Before");
  socket.deliver({ ...requestFrame("ask_user", "sail", "one"), awaiting: true });
  delta(" we sail");
  socket.deliver({
    type: "thinking_delta",
    sessionId: "s1",
    turnId: "two",
    text: "Check the wax.",
  });
  socket.deliver({
    type: "tool_use_start",
    sessionId: "s1",
    turnId: "two",
    toolUseId: "rope",
    toolName: "Read",
  });
  root.connection.flushChatDeltas();
  const rows = root.stores.chat.getState().buffers.s1!.messages;
  const owner = rows.find((m) => m.askUserExchanges?.length)!;
  expect(owner.askUserExchanges).toMatchObject([{ turnId: "one", awaiting: true }]);
  expect(owner.content, "DEFERRED_SHELL_EMPTY").toBe("");
  expect(rows.at(-1)).toMatchObject({
    turnId: "two",
    content: "Before we sail",
    isStreaming: true,
    thinking: "Check the wax.",
    toolCalls: [{ id: "rope", name: "Read" }],
  });
});

const completed = {
  ...answer("Ithaca."),
  toolCalls: [
    {
      id: "sail",
      name: TOOL.ask_user,
      input: INPUT.ask_user,
      output: JSON.stringify({ answers: { "Which harbour first?": "Pylos" } }),
    },
    { id: "wax", name: "Write", input: { file_path: "wax.md" }, output: "Written" },
  ],
};

test("#6832 a reused approval id leaves an unnamed earlier result intact", async () => {
  const { root, socket } = await reading([user("Where?"), completed, user("Set sail")]);
  const rows = () => root.stores.chat.getState().buffers.s1!.messages;
  const earlier = rows()[1]!;
  socket.deliver(waxApproval("two"));
  expect(rows()[1], "KEEP_EARLIER_RESULT").toBe(earlier);
  expect(rows().at(-1)).toMatchObject({
    turnId: "two",
    toolCalls: [{ id: "wax", status: "pending_approval" }],
  });
  expect(
    replyToToolApproval(
      root,
      "s1",
      (f) => root.connection.send(f),
      rows().at(-1)!.toolCalls[0]!,
      false,
    ),
  ).toBe(true);
  expect(rows()[1]!.toolCalls[1]).toMatchObject({ status: "complete", output: "Written" });
});

test("#6832 a reused ask id after another prompt gets a new card beside an unnamed outcome", async () => {
  const history = [user("Where?"), completed, user("Set sail")];
  const { root, socket } = await reading(history);
  const buffer = () => root.stores.chat.getState().buffers.s1!;
  const earlier = buffer().messages[1]!.askUserExchanges![0]!;
  socket.deliver(requestFrame("ask_user", "sail", "two"));
  expect(buffer().askUser, "NEW_QUESTION_AFTER_RESULT").toMatchObject({
    requestId: "sail",
    turnId: "two",
  });
  expect(buffer().messages.at(-1)!.askUserExchanges).toEqual([buffer().askUser!]);
  expect(buffer().messages[1]!.askUserExchanges![0]).toBe(earlier);
  expect(earlier.answers).toEqual({ "Which harbour first?": "Pylos" });
  const draft = buffer().askUser;
  const next = reconnect(root, hello({ capabilities: { askReceipts: true } }));
  for (const data of replyTo(next.resumes().at(-1)!, history)) next.raw(data);
  next.deliver(requestFrame("ask_user", "sail", "two"));
  next.deliver({ type: "status", sessionId: "s1", turnId: "two", status: "thinking" });
  expect(buffer().askUser, "REUSED_DRAFT").toBe(draft);
  expect(buffer().messages[1]!.askUserExchanges![0]!.turnId).toBeUndefined();
  expect(
    await root.answers.submit({
      sessionId: "s1",
      turnId: "two",
      requestId: "sail",
      payload: selections.ask_user,
    }),
  ).toBe("admitted");
  expect(
    next.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === "ask_user_response"),
  ).toMatchObject([{ requestId: "sail", turnId: "two" }]);
});

for (const status of ["idle", "cancelled", "result"]) {
  test(`#6832 after ${status} a stale approval cannot become actionable`, async () => {
    const { root, socket } = await reading(LOG);
    const scope = { sessionId: "s1", turnId: "t2" };
    socket.deliver(
      status === "result"
        ? {
            type: "result",
            ...scope,
            outcome: "success",
            durationMs: 0,
            numTurns: 1,
            isError: false,
          }
        : { type: "status", ...scope, status },
    );
    const cards = () =>
      root.stores.chat
        .getState()
        .buffers.s1!.messages.flatMap((m) =>
          m.toolCalls.filter((t) => t.status === "pending_approval"),
        );
    socket.deliver(waxApproval("t2"));
    expect(cards(), "NO_ENDED_APPROVAL").toEqual([]);
    socket.deliver(waxApproval("t3"));
    expect(cards()).toMatchObject([{ id: "wax", approvalTurnId: "t3" }]);
  });
}

/** One real client with the host's history sender and its resume ordering.
 * The same page may request history more than once on one connection. */
function replayingCards() {
  const { root, socket } = page();
  const chat = root.stores.chat.getState;
  const sessionId = "s1";
  socket.deliver(hello({ capabilities: { askReceipts: true } }));
  chat().setActiveSession(sessionId);
  const buffer = () => chat().buffers.s1!;
  const cards = () => buffer().messages.flatMap((m) => m.askUserExchanges ?? []);
  const approvals = () =>
    buffer().messages.flatMap((m) => m.toolCalls.filter((t) => t.status === "pending_approval"));
  const history = (rows: SessionHistoryMessage[]) => {
    for (const data of replyTo(socket.resumes().at(-1)!, rows)) socket.raw(data);
  };
  const status = (turnId: string, status = "thinking") =>
    socket.deliver({ type: "status", sessionId, turnId, status });
  const resume = (rows: SessionHistoryMessage[], ...requests: object[]) => {
    history(rows);
    for (const request of requests) {
      socket.deliver(request);
      socket.deliver(request);
    }
    status("two");
  };
  const submit = (turnId = "two") =>
    root.answers.submit({ sessionId, requestId: "sail", turnId, payload: selections.ask_user });
  const answers = () =>
    socket.sent.map((raw) => JSON.parse(raw)).filter((frame) => frame.type === "ask_user_response");
  return {
    root,
    socket,
    chat,
    sessionId,
    buffer,
    cards,
    approvals,
    history,
    status,
    resume,
    submit,
    answers,
  };
}
const sailTool = { id: "sail", name: TOOL.ask_user, input: INPUT.ask_user };
const deferredSail = { ...sailTool, output: JSON.stringify(ASK_DEFERRED_PAYLOAD) };
const sailRequest = requestFrame("ask_user", "sail", "two");
const sailPrompt = user("Set sail");
const splitStep = {
  ...answer("Check the wax"),
  toolCalls: [sailTool, { id: "wax", name: "Write", input: { file_path: "wax.md" } }],
};

test("#6832 both requests move from a shell to the saved step of a split reply", async () => {
  const { root, sessionId, resume, buffer, cards, approvals, submit, answers } = replayingCards();
  const requests = [waxApproval("two"), sailRequest];
  resume([sailPrompt], ...requests);
  const draft = buffer().askUser!;
  expect(draft.requestId).toBe("sail");
  for (let i = 0; i < 2; i++) {
    resume(
      [sailPrompt, answer("Before we sail"), splitStep, answer("Waiting", "two")],
      ...requests,
    );
    expect([cards().length, approvals().length], "ONE_SAVED_STEP").toEqual([1, 1]);
    expect(buffer().messages[2]!.askUserExchanges![0]).toBe(draft);
    expect(buffer().messages[2]!.toolCalls[1]).toBe(approvals()[0]!);
    expect(buffer().messages[1]!.toolCalls).toEqual([]);
  }
  expect(
    replyToToolApproval(root, sessionId, (f) => root.connection.send(f), approvals()[0]!, false),
  ).toBe(true);
  expect(await submit()).toBe("admitted");
  expect(answers()).toMatchObject([{ requestId: "sail", turnId: "two" }]);
});

test("#6832 publishing a prompt before its tool keeps the timeline in transcript order", () => {
  const { root, resume, buffer } = replayingCards();
  // An earlier ask makes the shared timeline order split messages even
  // before the running turn publishes its own tool.
  const prior = [
    user("Where?"),
    { ...completed, turnId: "one", toolCalls: [{ ...completed.toolCalls[0]!, id: "first" }] },
  ];
  const timeline = transcriptTimelineFor(root.stores.chat).state;
  const rows = [...prior, sailPrompt];
  for (const history of [
    prior,
    rows,
    [...rows, { ...answer("Before we sail"), toolCalls: [sailTool] }],
  ]) {
    for (let i = 0; i < 2; i++) {
      resume(history, sailRequest);
      const indices = timeline
        .getState()
        .entries.flatMap((e) => (e.kind === "message" && e.sessionId === "s1" ? [e.index] : []));
      expect(indices, "PROMPT_BEFORE_CARD").toEqual([...indices].sort((a, b) => a - b));
    }
  }
  expect(buffer().messages.map((m) => m.content)).toEqual(
    [...prior, sailPrompt, answer("Before we sail")].map((m) => m.content),
  );
});

for (const kind of KINDS) {
  const request = requestFrame(kind, "sail", "two");
  const tool = { id: "sail", name: TOOL[kind], input: INPUT[kind] };
  test(`#6832 a dismissed ${kind} stays dismissed over repeated prompt-only resumes`, () => {
    const { resume, chat, sessionId, buffer, cards } = replayingCards();
    resume([sailPrompt], request);
    chat().cancelAskUser(sessionId, "sail");
    for (let i = 0; i < 3; i++) resume([sailPrompt], request);
    expect(buffer().askUser, "NO_REOPEN_ON_SECOND_RESUME").toBeNull();
    expect(cards()).toMatchObject([{ requestId: "sail", cancelled: true }]);
  });
  test(`#6832 a growing unnamed tool keeps the draft and dismissal of ${kind}`, () => {
    const { resume, chat, sessionId, buffer, cards } = replayingCards();
    const saved = (text: string, extra = false) => [
      sailPrompt,
      {
        ...answer(text),
        toolCalls: extra ? [tool, { id: "rope", name: "Read", input: {} }] : [tool],
      },
    ];
    resume(saved("Before"), request);
    const draft = buffer().askUser!;
    expect(draft.requestId).toBe("sail");
    resume(saved("Before we sail"), request);
    expect(buffer().askUser, "EXTENDED_STEP_DRAFT").toBe(draft);
    chat().cancelAskUser(sessionId, "sail");
    resume(saved("Before we sail", true), request);
    expect(buffer().askUser, "EXTENDED_STEP_DISMISSAL").toBeNull();
    expect(cards()).toMatchObject([{ cancelled: true }]);
  });
  test(`#6832 a matching deferred tool needs fresh confirmation and then keeps the ${kind} draft`, () => {
    const { resume, history, socket, status, cards, buffer } = replayingCards();
    const awaiting = { ...request, awaiting: true };
    resume([sailPrompt], awaiting);
    const live = buffer().askUser!;
    expect(live.awaiting).toBe(true);
    for (let i = 0; i < 2; i++) {
      history([
        sailPrompt,
        { ...answer("Before we sail"), toolCalls: [{ ...tool, output: deferredSail.output }] },
      ]);
      expect(cards()[0]?.awaiting).toBeFalsy();
      expect(buffer().askUser).toBeNull();
      socket.deliver(awaiting);
      status("two", "idle");
      expect(cards(), "ONE_DEFERRED_CARD").toHaveLength(1);
      expect(cards()[0], "CONFIRMED_DRAFT").toBe(live);
      expect(buffer().askUser).toBe(live);
    }
  });
  test(`#6832 ended history never reopens ${kind} even if an old request arrives`, () => {
    const { status, history, socket, cards, buffer } = replayingCards();
    status("two", "idle");
    history([sailPrompt, { ...answer("Before we sail", "two"), toolCalls: [tool] }]);
    expect(cards(), "HISTORY_STAYS_ENDED").toMatchObject([{ terminal: true, cancelled: true }]);
    socket.deliver(request);
    status("two", "idle");
    expect(cards(), "HISTORY_STAYS_ENDED").toMatchObject([{ terminal: true, cancelled: true }]);
    expect(buffer().askUser).toBeNull();
  });
}

test("#6832 a finished unnamed result cannot take a reused approval before its prompt", () => {
  const { root, sessionId, resume, buffer, approvals } = replayingCards();
  for (let i = 0; i < 2; i++) {
    resume([user("Where?"), completed], waxApproval("two"));
    expect(buffer().messages[1]!.toolCalls[1], "ORIGINAL_WAX_RESULT").toMatchObject({
      status: "complete",
      output: "Written",
    });
    expect(approvals()).toHaveLength(1);
    expect(buffer().messages[2]).toMatchObject({
      turnId: "two",
      toolCalls: [{ approvalTurnId: "two" }],
    });
  }
  expect(
    replyToToolApproval(root, sessionId, (f) => root.connection.send(f), approvals()[0]!, false),
  ).toBe(true);
});

for (const [label, rows] of [
  ["split answer", [user("Where?"), completed, answer("Home.", "one")]],
  [
    "terminal deferral",
    [user("Where?"), { ...answer("Wait."), toolCalls: [deferredSail] }, sailPrompt],
  ],
] satisfies [string, SessionHistoryMessage[]][]) {
  test(`#6832 a new direct question can reuse the ID of an earlier ${label}`, async () => {
    const { resume, buffer, submit, answers, cards } = replayingCards();
    for (let i = 0; i < 2; i++) {
      resume([...rows], sailRequest);
      expect(buffer().askUser, "NEW_DIRECT_QUESTION").toMatchObject({
        requestId: "sail",
        turnId: "two",
      });
      expect(buffer().askUser!.terminal, "DIRECT_NOT_DEFERRED").toBeUndefined();
      expect(cards()).toHaveLength(2);
      expect(buffer().messages.at(-1)?.askUserExchanges?.[0]).toBe(buffer().askUser!);
    }
    expect(await submit()).toBe("admitted");
    expect(answers()).toMatchObject([{ requestId: "sail", turnId: "two" }]);
  });
}

test("#6832 an accepted receipt belongs only to its original request and turn", async () => {
  const { history, status, sessionId, resume, socket, buffer, chat, submit, answers } =
    replayingCards();
  const first = requestFrame("ask_user", "sail", "one");
  history([user("Where?")]);
  socket.deliver(first);
  status("one");
  expect(await submit("one")).toBe("admitted");
  const { submissionId } = answers()[0]!;
  socket.deliver({
    type: "ask_answer_receipt",
    sessionId,
    turnId: "one",
    requestId: "sail",
    submissionId,
    state: "accepted",
  });
  expect(chat().deliveries.sail?.state).toBe("answered");
  expect(await submit("one")).toBe("ignored");
  for (let i = 0; i < 2; i++)
    resume([user("Where?"), { ...completed, turnId: "one" }, sailPrompt], sailRequest);
  expect(buffer().askUser).toMatchObject({ turnId: "two", requestId: "sail" });
  expect(
    takeComposerTextAsAnswer(chat(), sessionId, "Ithaca", () => {}),
    "NEW_TYPED_ANSWER",
  ).toBe(true);
  expect(await submit(), "NEW_ANSWER_ADMITTED").toBe("admitted");
  expect(answers().map((f) => f.turnId)).toEqual(["one", "two"]);
  expect(answers()[1].submissionId).not.toBe(submissionId);
  expect(chat().deliveries.sail?.state).toBe("awaiting");
});

test("#6832 a result for a shell cannot overwrite the earlier use of the tool ID", () => {
  const { resume, socket, buffer } = replayingCards();
  resume([user("Where?"), completed, sailPrompt], sailRequest);
  const earlier = buffer().messages[1]!.toolCalls[0]!;
  socket.deliver({
    type: "tool_result",
    sessionId: "s1",
    turnId: "two",
    toolUseId: "sail",
    output: JSON.stringify({ answers: { "Which harbour first?": "Ithaca" } }),
    isError: false,
  });
  expect(buffer().messages[1]!.toolCalls[0], "EARLIER_TOOL_RESULT").toBe(earlier);
});

test("#6832 a previous awaiting question cannot take an unnamed stream with a newer running status", () => {
  const { socket, status, buffer, root } = replayingCards();
  socket.deliver({ type: "session_info", sessionId: "s1", isNew: false });
  status("two");
  expect(buffer().messages.at(-1)?.isStreaming).toBe(true);
  socket.deliver({ ...requestFrame("ask_user", "sail", "one"), awaiting: true });
  socket.deliver({ type: "text_delta", sessionId: "s1", turnId: "two", text: "Before we sail" });
  root.connection.flushChatDeltas();
  expect(buffer().messages.at(-1)?.askUserExchanges, "AWAITING_NOT_ON_LIVE_STREAM").toBeUndefined();
  expect(buffer().messages.at(-1)).toMatchObject({ turnId: "two", content: "Before we sail" });
  expect(buffer().messages[0]).toMatchObject({
    turnId: "one",
    askUserExchanges: [{ awaiting: true }],
  });
});

for (const closure of ["answered", "ended", "revoked"] as const) {
  test(`#6832 a restored approval closed as ${closure} survives repeated prompt-only history`, () => {
    const { resume, chat, sessionId, approvals, root } = replayingCards();
    resume([sailPrompt], waxApproval("two"));
    chat().closeRestoredApprovals(sessionId, [{ toolUseId: "wax", closure }]);
    const drawn = approvals()[0]!;
    expect(drawn.readOnly).toBe(closure);
    for (let i = 0; i < 3; i++) resume([sailPrompt], waxApproval("two"));
    expect(
      approvals().filter((t) => !t.readOnly),
      "NO_CLOSED_APPROVAL_REOPENED",
    ).toEqual([]);
    expect(approvals()).toMatchObject([{ readOnly: closure }]);
    expect(replyToToolApproval(root, sessionId, (f) => root.connection.send(f), drawn, false)).toBe(
      false,
    );
  });
}

test("#6832 an earlier accepted receipt cannot close a new late answer", () => {
  const { socket, resume, buffer, sessionId } = replayingCards();
  resume([sailPrompt], { ...sailRequest, awaiting: true });
  const pending = buffer().askUser!;
  expect(pending.awaiting).toBe(true);
  socket.deliver({
    type: "ask_answer_receipt",
    sessionId,
    turnId: "one",
    requestId: "sail",
    submissionId: "earlier-submission",
    state: "accepted",
  });
  expect(buffer().askUser, "OLD_RECEIPT_IGNORED").toBe(pending);
  expect(buffer().messages.at(-1)?.source).not.toBe("ask_answer");
});

test("#6832 a late deferred tool result cannot defer the next request", () => {
  const { socket, resume, buffer, sessionId } = replayingCards();
  resume([user("Where?"), completed, sailPrompt], sailRequest);
  const pending = buffer().askUser!;
  expect(pending.turnId).toBe("two");
  socket.deliver({
    type: "tool_result",
    sessionId,
    turnId: "one",
    toolUseId: "sail",
    output: deferredSail.output,
    isError: false,
  });
  expect(buffer().askUser, "OLD_DEFERRAL_IGNORED").toBe(pending);
});

const namedStep = { ...splitStep, turnId: "two" };
const savedDeferred = { ...answer("Wait.", "two"), toolCalls: [deferredSail] };
const lateRequest = { ...sailRequest, awaiting: true };

function sailing() {
  const page = replayingCards();
  const frame = (msg: object, turnId = "two") =>
    page.socket.deliver({ sessionId: page.sessionId, turnId, ...msg });
  const result = (toolUseId: string, output: string, turnId = "two") =>
    frame({ type: "tool_result", toolUseId, output, isError: false }, turnId);
  const tool = ({ id, name, input }: (typeof splitStep.toolCalls)[number], turnId = "two") => {
    frame({ type: "tool_use_start", toolUseId: id, toolName: name }, turnId);
    frame({ type: "tool_use_complete", toolUseId: id, toolName: name, input }, turnId);
  };
  const info = () => page.socket.deliver({ type: "session_info", sessionId: "s1", isNew: false });
  info();
  return { ...page, frame, tool, result, info };
}

test("#6832 live tools move to a later saved step without a second copy", () => {
  const h = sailing();
  h.history([sailPrompt]);
  h.status("two");
  h.frame({ type: "text_delta", text: "Before we sail" });
  for (const call of splitStep.toolCalls) h.tool(call);
  h.socket.deliver(waxApproval("two"));
  h.socket.deliver(sailRequest);
  const draft = h.buffer().askUser!;
  for (let i = 0; i < 2; i++) {
    h.info();
    h.resume(
      [sailPrompt, answer("Before we sail"), splitStep, answer("Wait.", "two")],
      waxApproval("two"),
      sailRequest,
    );
    expect(
      h.buffer().messages.map((m) => m.toolCalls.map((t) => t.id)),
      "LIVE_STEP_ONCE",
    ).toEqual([[], [], ["sail", "wax"], []]);
    expect(
      h.buffer().messages.map((m) => m.content),
      "SAVED_STEP_TEXT",
    ).toEqual([sailPrompt.content, "Before we sail", splitStep.content, "Wait."]);
    expect(h.cards()).toEqual([draft]);
    expect(h.approvals()).toHaveLength(1);
  }
  expect(
    replyToToolApproval(
      h.root,
      h.sessionId,
      (f) => h.root.connection.send(f),
      h.approvals()[0]!,
      false,
    ),
  ).toBe(true);
});

const firstTrip = [user("Where?"), { ...completed, turnId: "one" }];
async function firstAnswer(received: boolean) {
  const h = sailing();
  h.history([firstTrip[0]!]);
  h.socket.deliver(requestFrame("ask_user", "sail", "one"));
  h.status("one");
  expect(await h.submit("one")).toBe("admitted");
  const receipt = () =>
    h.frame(
      {
        type: "ask_answer_receipt",
        requestId: "sail",
        submissionId: h.answers()[0].submissionId,
        state: "accepted",
      },
      "one",
    );
  if (received) receipt();
  h.status("one", "idle");
  h.info();
  return { ...h, receipt };
}

for (const named of [true, false]) {
  test(`#6832 a named accepted answer can precede a reused ID and an unsaved prompt, named row=${named}`, async () => {
    const h = await firstAnswer(true);
    for (let i = 0; i < 2; i++) {
      h.resume(named ? firstTrip : [user("Where?"), completed], sailRequest);
      expect(h.buffer().askUser?.turnId, "UNSAVED_REUSE").toBe("two");
      expect(h.cards()).toMatchObject([
        { answers: { "Which harbour first?": "Pylos" } },
        { turnId: "two" },
      ]);
    }
  });
}

test("#6832 a complete live result leaves a later turn free to ask for approval", () => {
  const h = sailing();
  h.history([firstTrip[0]!]);
  h.status("one");
  h.frame({ type: "text_delta", text: "Ithaca." }, "one");
  h.tool(splitStep.toolCalls[1]!, "one");
  h.result("wax", "Written", "one");
  h.status("one", "idle");
  h.chat().addUserMessage(h.sessionId, "Set sail", "typed");
  h.status("two");
  h.frame({ type: "text_delta", text: "The wax" });
  h.root.connection.flushChatDeltas();
  h.socket.deliver(waxApproval("two"));
  expect(h.approvals(), "LIVE_APPROVAL_REUSE").toHaveLength(1);
  expect(h.buffer().messages.at(-1)?.toolCalls[0]).toBe(h.approvals()[0]!);
  expect(h.buffer().messages[1]?.toolCalls[0]?.output).toBe("Written");
});

for (const replay of [false, true]) {
  test(`#6832 a completed approval stays complete after a duplicate, replay=${replay}`, () => {
    const h = sailing();
    h.resume([sailPrompt], waxApproval("two"));
    const drawn = h.approvals()[0]!;
    h.result("wax", "Written");
    if (replay) {
      h.info();
      h.resume([sailPrompt], waxApproval("two"));
    } else h.socket.deliver(waxApproval("two"));
    expect(h.approvals(), "WRITTEN_STAYS_COMPLETE").toEqual([]);
    expect(h.buffer().messages.flatMap((m) => m.toolCalls)).toMatchObject([
      { id: "wax", output: "Written" },
    ]);
    expect(
      replyToToolApproval(h.root, h.sessionId, (f) => h.root.connection.send(f), drawn, false),
    ).toBe(false);
  });
}

test("#6832 a stale deferral cannot take a reconstructed step before its request", () => {
  const h = sailing();
  h.history([sailPrompt, splitStep, answer("Wait.", "two")]);
  h.status("two");
  h.result("sail", deferredSail.output, "one");
  h.socket.deliver(sailRequest);
  expect(
    takeComposerTextAsAnswer(h.chat(), h.sessionId, "Ithaca", () => {}),
    "STEP_OWNER",
  ).toBe(true);
});

test("#6832 a direct question keeps its draft across the grace window and saved result", () => {
  const h = sailing();
  h.resume([sailPrompt], sailRequest);
  const initial = h.buffer().askUser!;
  h.info();
  h.history([sailPrompt, savedDeferred]);
  expect(h.buffer().askUser).toBeNull();
  h.socket.deliver(lateRequest);
  h.status("two", "idle");
  expect(h.cards()).toMatchObject([{ turnId: "two", awaiting: true }]);
  expect(draftOwner(h.cards()[0]!), "CONFIRMED_GRACE_DRAFT").toBe(initial);
  expect(takeComposerTextAsAnswer(h.chat(), h.sessionId, "Ithaca", () => {})).toBe(false);
});

test("#6832 an ended tool remains terminal when status settles a shorter replay", () => {
  const h = sailing();
  const rows = [sailPrompt, namedStep];
  h.history(rows);
  h.status("two", "idle");
  h.chat().addUserMessage(h.sessionId, "What about the wax?", "typed");
  h.info();
  h.history(rows);
  expect(h.cards()[0]?.terminal).toBe(true);
  h.status("three");
  expect(h.cards()[0]?.terminal, "SHORT_REPLAY_ENDED").toBe(true);
  expect(h.buffer().askUser).toBeNull();
});

test("#6832 a missing receipt leaves a different turn's submission independent", async () => {
  const h = await firstAnswer(false);
  h.resume([...firstTrip, sailPrompt], sailRequest);
  let submission: ReturnType<typeof h.root.answers.submit> | undefined;
  expect(
    takeComposerTextAsAnswer(h.chat(), h.sessionId, "Ithaca", (a) => {
      submission = h.root.answers.submit(a);
    }),
  ).toBe(true);
  expect(await submission, "MISSING_RECEIPT_ADMITTED").toBe("admitted");
  expect(h.answers().map((a) => a.turnId)).toEqual(["one", "two"]);
  h.receipt();
  expect(h.chat().deliveries.sail).toMatchObject({ turnId: "two", state: "awaiting" });
  expect(h.buffer().askUser?.answers).toEqual({ "Which harbour first?": "Ithaca" });
  expect(await h.submit()).toBe("ignored");
});

test("#6832 a dismissed late answer survives a duplicate awaiting confirmation", () => {
  const h = sailing();
  h.resume([sailPrompt, savedDeferred], lateRequest);
  h.status("two", "idle");
  expect(
    h.root.connection.send({
      type: "ask_user_cancel",
      requestId: "sail",
      reason: "User dismissed",
      turnId: "two",
    }),
  ).toBe(true);
  h.chat().cancelAskUser(h.sessionId, "sail");
  h.root.answers.dismissed("sail");
  h.info();
  h.history([sailPrompt, savedDeferred]);
  h.socket.deliver(lateRequest);
  h.status("two", "idle");
  expect(h.cards()[0]?.cancelled, "LATE_DISMISSAL").toBe(true);
  expect(h.buffer().askUser).toBeNull();
});

test("#6832 a direct question cannot take an unnamed unanswered tool across a prompt", () => {
  const h = sailing();
  const question = "Which port next?";
  const request = {
    ...sailRequest,
    questions: [{ ...(INPUT.ask_user.questions as object[])[0], question }],
  };
  for (let i = 0; i < 2; i++) {
    h.resume([user("Where?"), splitStep, sailPrompt], request);
    expect(h.buffer().askUser?.questions[0]?.question, "DIRECT_AFTER_PROMPT").toBe(question);
    expect(h.buffer().messages.at(-1)?.askUserExchanges?.[0]).toBe(h.buffer().askUser!);
    expect(h.cards()[0]?.turnId).toBeUndefined();
    expect(h.cards()[0]?.terminal, "NO_STALE_EDITOR").toBe(true);
  }
});

for (const cut of [false, true]) {
  test(`#6832 reconnect greeting keeps the question and approval before history, cut=${cut}`, () => {
    const h = sailing();
    const requests = [waxApproval("two"), sailRequest];
    h.resume([sailPrompt], ...requests);
    h.chat().cancelAskUser(h.sessionId, "sail");
    h.chat().closeRestoredApprovals(h.sessionId, [{ toolUseId: "wax", closure: "answered" }]);
    if (cut) {
      h.info();
      h.history([sailPrompt]);
    }
    const next = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
    const info = { type: "session_info", sessionId: "s1", isNew: false };
    const running = { type: "status", status: "thinking", sessionId: "s1", turnId: "two" };
    next.deliver({ ...info, turnId: "two" });
    next.deliver(running);
    for (const request of requests) next.deliver(request);
    next.deliver(info);
    for (const raw of replyTo(next.resumes().at(-1)!, [sailPrompt])) next.raw(raw);
    for (const request of requests) next.deliver(request);
    next.deliver(running);
    expect([h.cards()[0]?.cancelled, h.approvals()[0]?.readOnly], "RECONNECT_CLOSURES").toEqual([
      true,
      "answered",
    ]);
  });
}

for (const kind of KINDS) {
  for (const saved of [false, true]) {
    test(`#6832 a different client answers ${kind}, saved=${saved}`, () => {
      const h = sailing();
      const request = requestFrame(kind, "sail", "two");
      const tool = { id: "sail", name: TOOL[kind], input: INPUT[kind] };
      h.resume(saved ? [sailPrompt, { ...namedStep, toolCalls: [tool] }] : [sailPrompt], request);
      const selection = selections[kind];
      const { kind: _, ...payload } = selection;
      h.result("sail", JSON.stringify(payload), "one");
      expect(h.buffer().askUser?.turnId).toBe("two");
      h.result("sail", JSON.stringify(payload));
      h.socket.deliver(request);
      expect(h.buffer().askUser, "PEER_RESULT_SETTLED").toBeNull();
      expect(h.cards()).toMatchObject([
        selection.kind === "ask_user_form" ? { formAnswers: selection.answers } : payload,
      ]);
      expect(h.answers()).toEqual([]);
    });
  }
}

test("#6832 a live request never moves onto a different turn's earlier saved step", () => {
  const h = sailing();
  h.history([sailPrompt]);
  h.status("two");
  h.frame({ type: "text_delta", text: "Before we sail" });
  for (const call of splitStep.toolCalls) h.tool(call);
  h.socket.deliver(waxApproval("two"));
  h.socket.deliver(sailRequest);
  h.info();
  h.resume(
    [sailPrompt, answer("Before we sail"), answer("Wait.", "one")],
    waxApproval("two"),
    sailRequest,
  );
  const old = h.buffer().messages[1]!;
  expect(old.toolCalls, "NO_TOOLS_ON_EARLIER_STEP").toEqual([]);
  expect(old.askUserExchanges).toBeUndefined();
  expect(h.buffer().messages.at(-1)).toMatchObject({
    turnId: "two",
    askUserExchanges: [{ requestId: "sail" }],
  });
  expect(h.approvals()).toHaveLength(1);
});

const askTool = (kind: Kind, input: Record<string, unknown> = INPUT[kind], output?: string) => ({
  id: "sail",
  name: TOOL[kind],
  input,
  ...(output === undefined ? {} : { output }),
});
const resultOf = (kind: Kind) => {
  const { kind: _, ...payload } = selections[kind];
  return JSON.stringify(payload);
};
/** The same kind of question under the same ID, about something else. */
const OTHER: Record<Kind, Record<string, unknown>> = {
  ask_user: {
    questions: [{ ...(INPUT.ask_user.questions as object[])[0], question: "Which port next?" }],
  },
  ask_user_list: { ...INPUT.ask_user_list, prompt: "Which sails are mended?" },
  ask_user_rank: { ...INPUT.ask_user_rank, prompt: "Rank the crossings" },
  ask_user_form: { ...INPUT.ask_user_form, prompt: "Plan the landing" },
};
const editors = (h: ReturnType<typeof sailing>) =>
  h.cards().filter((e) => !e.answers && !e.order && !e.formAnswers && !e.cancelled && !e.terminal);

for (const cutOutput of [false, true]) {
  for (const named of [true, false]) {
    test(`#6832 a later chunk cannot leave the first turn's answer on the next question, cut=${cutOutput}, named=${named}`, async () => {
      const h = await firstAnswer(true);
      const saved = {
        ...answer("Where next?"),
        toolCalls: [
          {
            ...sailTool,
            ...(cutOutput
              ? { outputCut: true as const }
              : { output: JSON.stringify({ answers: { "Which harbour first?": "Scheria" } }) }),
          },
        ],
      };
      for (let i = 0; i < 2; i++) {
        h.history([
          named ? firstTrip[0]! : user("Where?"),
          named ? firstTrip[1]! : completed,
          sailPrompt,
          saved,
        ]);
        h.socket.deliver({
          type: "session_history",
          sessionId: "s1",
          append: true,
          messages: [answer("Scheria it is.", "two")],
        });
        const [first, second] = h.cards();
        expect(h.cards()).toHaveLength(2);
        expect(first!.answers).toEqual({ "Which harbour first?": "Pylos" });
        expect(second!.turnId, "CHUNKED_OWNER").not.toBe("one");
        expect(second, "CHUNKED_ANSWER").toMatchObject(
          cutOutput ? { answerWithheld: true } : { answers: { "Which harbour first?": "Scheria" } },
        );
        h.status("two", "idle");
        h.info();
      }
    });
  }
}

test("#6832 a page chunk that names the turn corrects an answer given to its question early", async () => {
  const h = await firstAnswer(true);
  // The bounded first reply does not carry its own tool.
  h.history([
    user("Where?"),
    answer("Ithaca."),
    sailPrompt,
    { ...answer("Next?"), toolCalls: [sailTool] },
  ]);
  h.socket.deliver({
    type: "session_history",
    sessionId: "s1",
    append: true,
    messages: [answer("Waiting.", "two")],
  });
  expect(h.cards(), "NAMED_AFTER_BINDING").toHaveLength(1);
  expect(h.cards()[0]!.answers, "NAMED_AFTER_BINDING").toBeUndefined();
  h.socket.deliver(sailRequest);
  expect(h.buffer().askUser).toMatchObject({ requestId: "sail", turnId: "two" });
});

for (const kind of KINDS) {
  const request = requestFrame(kind, "sail", "two");
  const other = { ...request, ...OTHER[kind] };
  test(`#6832 a completed unnamed ${kind} never hides a new one before its prompt is saved`, () => {
    const h = sailing();
    const rows = [
      user("Where?"),
      { ...answer("Ithaca."), toolCalls: [askTool(kind, INPUT[kind], resultOf(kind))] },
    ];
    let draft: unknown;
    for (let i = 0; i < 3; i++) {
      h.resume(rows, request);
      expect(h.buffer().askUser, "UNSAVED_NEW_QUESTION").toMatchObject({ turnId: "two" });
      expect(h.cards(), "UNSAVED_NEW_QUESTION").toHaveLength(2);
      expect(h.cards()[0]!.turnId).toBeUndefined();
      expect(h.buffer().messages.at(-1)!.askUserExchanges![0]).toBe(h.buffer().askUser!);
      draft ??= h.buffer().askUser;
      expect(h.buffer().askUser, "UNSAVED_DRAFT").toBe(draft as never);
      h.info();
    }
  });
  for (const named of [true, false]) {
    test(`#6832 an unanswered earlier ${kind} loses its editor to the new question, named=${named}`, () => {
      const h = sailing();
      const rows = [
        user("Where?"),
        { ...answer("Ithaca.", named ? "one" : undefined), toolCalls: [askTool(kind)] },
      ];
      for (let i = 0; i < 2; i++) {
        h.resume(rows, other);
        expect(editors(h), "ONE_EDITOR").toHaveLength(1);
        expect(editors(h)[0]).toBe(h.buffer().askUser!);
        expect(JSON.stringify(h.buffer().askUser), "OWN_QUESTION").toContain(
          JSON.stringify(Object.values(OTHER[kind])[0]).slice(1, -1),
        );
        expect(h.buffer().askUser!.turnId).toBe("two");
        h.info();
      }
    });
  }
  test(`#6832 an earlier ${kind} this page once saw pending gives way to the new question`, () => {
    const h = sailing();
    const rows = [user("Where?"), { ...answer("Ithaca.", "one"), toolCalls: [askTool(kind)] }];
    for (const [turnId, pending] of [
      ["one", { ...request, turnId: "one" }],
      ["two", other],
    ] as const) {
      // Its end was missed offline, and the new prompt is not saved yet.
      const next = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
      for (const raw of replyTo(next.resumes().at(-1)!, rows)) next.raw(raw);
      next.deliver(pending);
      expect(h.buffer().askUser?.turnId, "PENDING_TURN").toBe(turnId);
    }
    expect(editors(h), "ONE_EDITOR").toHaveLength(1);
  });
  for (const saved of [false, true]) {
    test(`#6832 another client's dismissal closes ${kind}, saved=${saved}`, () => {
      const h = sailing();
      h.resume(
        saved ? [sailPrompt, { ...namedStep, toolCalls: [askTool(kind)] }] : [sailPrompt],
        request,
      );
      const dismiss = (turnId: string) =>
        h.frame(
          { type: "tool_result", toolUseId: "sail", output: "User dismissed", isError: true },
          turnId,
        );
      dismiss("one");
      expect(h.buffer().askUser?.turnId, "OTHER_TURN_KEEPS").toBe("two");
      dismiss("two");
      expect(h.buffer().askUser, "PEER_DISMISSAL").toBeNull();
      h.socket.deliver(request);
      expect(h.buffer().askUser, "PEER_DISMISSAL").toBeNull();
      expect(h.cards()).toMatchObject([{ cancelled: true }]);
      expect(takeComposerTextAsAnswer(h.chat(), "s1", "Ithaca", () => {})).toBe(false);
      h.status("two", "idle");
      expect(h.cards()[0]!.terminal, "DISMISSED_NOT_ENDED").toBeUndefined();
    });
  }
}

test("#6832 a refused duplicate and a turn's end keep the question's own state", () => {
  const h = sailing();
  h.resume([sailPrompt], sailRequest);
  const fail = (output: string) =>
    h.frame({ type: "tool_result", toolUseId: "sail", output, isError: true });
  fail("Duplicate ask-user request id");
  expect(h.buffer().askUser, "DUPLICATE_REFUSED").toMatchObject({ requestId: "sail" });
  fail("Turn timed out");
  expect(h.buffer().askUser).toBeNull();
  h.frame({
    type: "result",
    outcome: "cancelled",
    outcomeDetail: "host_timeout",
    durationMs: 0,
    numTurns: 1,
    isError: true,
  });
  expect(h.cards(), "ENDED_KEEPS_EDITOR").toMatchObject([{ terminal: true }]);
});

for (const kind of KINDS) {
  for (const twice of [false, true]) {
    test(`#6832 a history cut before its requests keeps the ${kind} draft, twice=${twice}`, () => {
      const h = sailing();
      const request = requestFrame(kind, "sail", "two");
      const prior = [user("Where?"), answer("Ithaca.", "one")];
      h.resume(prior, request, waxApproval("two"));
      const draft = h.buffer().askUser!;
      let last = h.socket;
      for (let i = 0; i < (twice ? 2 : 1); i++) {
        last = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
        for (const raw of replyTo(last.resumes().at(-1)!, [...prior, sailPrompt])) last.raw(raw);
      }
      last = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
      for (const raw of replyTo(last.resumes().at(-1)!, [
        ...prior,
        sailPrompt,
        { ...answer("Before we sail"), toolCalls: [askTool(kind)] },
      ]))
        last.raw(raw);
      last.deliver(waxApproval("two"));
      last.deliver(request);
      expect(h.buffer().askUser && draftOwner(h.buffer().askUser!), "CUT_DRAFT").toBe(draft);
      expect(h.cards()).toHaveLength(1);
    });
  }
}

for (const closure of ["answered", "ended", "revoked"] as const) {
  test(`#6832 a history cut before its requests keeps the dismissal and the ${closure} approval`, () => {
    const h = sailing();
    const prior = [user("Where?"), answer("Ithaca.", "one")];
    h.resume(prior, waxApproval("two"), sailRequest);
    h.chat().cancelAskUser(h.sessionId, "sail");
    h.chat().closeRestoredApprovals(h.sessionId, [{ toolUseId: "wax", closure }]);
    const drawn = h.approvals()[0]!;
    for (let i = 0; i < 2; i++) {
      const cut = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
      for (const raw of replyTo(cut.resumes().at(-1)!, [...prior, sailPrompt])) cut.raw(raw);
    }
    for (let i = 0; i < 2; i++) {
      const next = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
      for (const raw of replyTo(next.resumes().at(-1)!, [...prior, sailPrompt])) next.raw(raw);
      next.deliver(waxApproval("two"));
      next.deliver(sailRequest);
      next.deliver({ type: "status", sessionId: "s1", turnId: "two", status: "thinking" });
      expect(h.buffer().askUser, "CUT_DISMISSAL").toBeNull();
      expect(h.cards()).toMatchObject([{ cancelled: true }]);
      expect(h.approvals(), "CUT_CLOSURE").toMatchObject([{ readOnly: closure }]);
      expect(
        replyToToolApproval(h.root, "s1", (f) => h.root.connection.send(f), drawn, false),
      ).toBe(false);
    }
  });
}

for (const approved of [true, false]) {
  test(`#6832 an earlier decided approval without a result leaves the next turn's own, approved=${approved}`, () => {
    const h = sailing();
    h.history([user("Where?")]);
    h.socket.deliver(waxApproval("one"));
    h.status("one");
    h.chat().resolveToolApproval(h.sessionId, "wax", approved);
    h.status("one", "idle");
    h.chat().addUserMessage(h.sessionId, "Set sail", "typed");
    h.status("two");
    h.frame({ type: "text_delta", text: "The wax" });
    h.root.connection.flushChatDeltas();
    h.socket.deliver(waxApproval("two"));
    expect(h.approvals(), "AFTER_DECIDED").toHaveLength(1);
    expect(h.buffer().messages.at(-1)!.toolCalls[0]).toBe(h.approvals()[0]!);
    expect(h.buffer().messages[1]!.toolCalls[0]!.status).toBe(approved ? "approved" : "denied");
  });
}

test("#6832 a new result never lands on an earlier unnamed question", () => {
  const h = sailing();
  h.resume([user("Where?"), { ...answer("Ithaca."), toolCalls: [sailTool] }, sailPrompt], {
    ...sailRequest,
    ...OTHER.ask_user,
  });
  h.result("sail", JSON.stringify({ answers: { "Which port next?": "Pylos" } }));
  expect(h.buffer().messages[1]!.toolCalls[0]!.output, "EARLIER_UNANSWERED_ROW").toBeUndefined();
  expect(h.cards().at(-1)).toMatchObject({ answers: { "Which port next?": "Pylos" } });
  expect(h.cards()[0]!.answers).toBeUndefined();
});

for (const [label, tool] of [
  ["another tool", { id: "wax", name: "Read", input: { file_path: "wax.md" } }],
  ["another file", { id: "wax", name: "Write", input: { file_path: "oars.md" } }],
] as const) {
  test(`#6832 an unfinished historical row for ${label} is not replaced by a new approval`, () => {
    const h = sailing();
    const rows = [user("Where?"), { ...answer("Ithaca."), toolCalls: [tool] }];
    for (let i = 0; i < 2; i++) {
      h.resume([...rows], waxApproval("two"));
      expect(h.buffer().messages[1]!.toolCalls[0], "UNFINISHED_ROW").toMatchObject({
        name: tool.name,
        input: tool.input,
        status: "complete",
      });
      expect(h.approvals(), "UNFINISHED_ROW").toMatchObject([{ approvalTurnId: "two" }]);
      expect(h.buffer().messages.at(-1)!.toolCalls[0]).toBe(h.approvals()[0]!);
      h.info();
    }
  });
}

const chartApproval = (turnId: string) => ({
  ...waxApproval(turnId),
  input: { file_path: "chart.md" },
});
type Sailing = ReturnType<typeof sailing>;
/** The approvals the owner can still answer, as input and turn. */
const answerable = (h: Sailing) =>
  h.approvals().flatMap((t) => (t.readOnly ? [] : [[t.input.file_path, t.approvalTurnId]]));
const replies = (socket: Socket) =>
  socket.sent
    .map((raw) => JSON.parse(raw) as { type: string; toolUseId?: string; turnId?: string })
    .filter((f) => f.type === "tool_approval" || f.type === "tool_denial")
    .map((f) => [f.type, f.toolUseId, f.turnId]);
const press = (h: Sailing, tool = h.approvals().find((t) => !t.readOnly)!, approved = true) =>
  replyToToolApproval(h.root, h.sessionId, (f) => h.root.connection.send(f), tool, approved);
const cardFor = (h: Sailing, file: string) =>
  h
    .buffer()
    .messages.flatMap((m) => m.toolCalls)
    .find((t) => t.input.file_path === file)!;
function again(h: Sailing, rows: SessionHistoryMessage[], ...frames: object[]): Socket {
  const next = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
  for (const raw of replyTo(next.resumes().at(-1)!, rows)) next.raw(raw);
  for (const frame of frames) next.deliver(frame);
  return next;
}
const running = (turnId?: string, status = "thinking") => ({
  type: "status",
  sessionId: "s1",
  ...(turnId ? { turnId } : {}),
  status,
});
/** Turn one drew text and an approval, then the page lost the host. */
function waitingOnWax(text = "The wax") {
  const h = sailing();
  h.history([user("Where?")]);
  h.status("one");
  if (text) {
    h.frame({ type: "text_delta", text }, "one");
    h.root.connection.flushChatDeltas();
  }
  h.socket.deliver(waxApproval("one"));
  return h;
}

const savedWax = { id: "wax", name: "Write", input: { file_path: "wax.md" } };
for (const [label, rows] of [
  ["only the earlier prompt", [user("Where?")]],
  ["both prompts", [user("Where?"), user("Next?")]],
  ["both prompts named", [user("Where?", "one"), user("Next?", "two")]],
  ["the earlier reply", [user("Where?"), { ...answer("The wax", "one"), toolCalls: [savedWax] }]],
] as [string, SessionHistoryMessage[]][]) {
  for (const text of ["The wax", ""]) {
    for (const approved of [true, false]) {
      test(`#6832 a reconnect shows the current turn's approval, saved=${label}, text=${!!text}, approved=${approved}`, () => {
        const h = waitingOnWax(text);
        const earlier = h.approvals()[0]!;
        const next = again(h, rows, chartApproval("two"), running("two"));
        expect(answerable(h), "CURRENT_REQUEST").toEqual([["chart.md", "two"]]);
        expect(h.approvals().at(-1)!.input.file_path, "CURRENT_LAST").toBe("chart.md");
        expect(press(h, earlier, approved), "EARLIER_CONTROL").toBe(false);
        expect(replies(next)).toEqual([]);
        expect(press(h, undefined, approved)).toBe(true);
        expect(replies(next), "OWN_TURN").toEqual([
          [approved ? "tool_approval" : "tool_denial", "wax", "two"],
        ]);
        expect(cardFor(h, "chart.md").status, "ANSWERED_CARD").toBe(
          approved ? "approved" : "denied",
        );
        expect(["approved", "denied"]).not.toContain(cardFor(h, "wax.md")?.status);
        // The answer and its result stay on the card it was given on.
        next.deliver({
          type: "tool_result",
          sessionId: "s1",
          turnId: "two",
          toolUseId: "wax",
          output: "Charted",
          isError: false,
        });
        expect(cardFor(h, "chart.md").output, "OWN_RESULT").toBe("Charted");
        expect(cardFor(h, "wax.md")?.output).toBeUndefined();
        // Another reconnect that still lacks turn one brings nothing back.
        again(h, rows, running("two"));
        expect(answerable(h), "NOTHING_REOPENS").toEqual([]);
      });
    }
  }
}

test("#6832 a later turn on one connection replaces an approval left open", () => {
  const h = waitingOnWax();
  const earlier = h.approvals()[0]!;
  h.frame(
    { type: "result", outcome: "success", durationMs: 0, numTurns: 1, isError: false },
    "one",
  );
  h.status("two");
  h.socket.deliver(chartApproval("two"));
  expect(answerable(h), "CURRENT_REQUEST").toEqual([["chart.md", "two"]]);
  expect(press(h, earlier)).toBe(false);
  expect(press(h)).toBe(true);
  expect(replies(h.socket)).toEqual([["tool_approval", "wax", "two"]]);
});

test("#6832 an identical request of a later turn is not answered by the earlier card", () => {
  const h = waitingOnWax();
  const earlier = h.approvals()[0]!;
  h.status("one", "idle");
  h.status("two");
  h.socket.deliver(waxApproval("two"));
  expect(press(h, earlier), "OTHER_TURN").toBe(false);
  expect(answerable(h)).toEqual([["wax.md", "two"]]);
  expect(press(h)).toBe(true);
  expect(replies(h.socket)).toEqual([["tool_approval", "wax", "two"]]);
});

for (const named of [true, false]) {
  for (const outcome of ["granted", "denied", "expired"] as const) {
    test(`#6832 a settled request sent again leaves the current one alone, outcome=${outcome}, history names it=${named}`, () => {
      const h = waitingOnWax();
      if (outcome !== "expired") press(h, undefined, outcome === "granted");
      h.frame({ type: "tool_resolution", toolUseId: "wax", outcome }, "one");
      const rows = [
        user("Where?"),
        ...(named ? [{ ...answer("The wax", "one"), toolCalls: [savedWax] }] : []),
      ];
      const next = again(h, rows, running(undefined, "idle"), running("two"));
      next.deliver(chartApproval("two"));
      expect(answerable(h)).toEqual([["chart.md", "two"]]);
      const current = h.approvals().find((t) => !t.readOnly)!;
      for (let i = 0; i < 2; i++) next.deliver(waxApproval("one"));
      expect(answerable(h), "CURRENT_REQUEST").toEqual([["chart.md", "two"]]);
      next.deliver({
        type: "tool_resolution",
        sessionId: "s1",
        turnId: "one",
        toolUseId: "wax",
        outcome,
      });
      expect(answerable(h), "OTHER_RESOLUTION").toEqual([["chart.md", "two"]]);
      expect(press(h, current)).toBe(true);
      expect(replies(next), "OWN_TURN").toEqual([["tool_approval", "wax", "two"]]);
      next.deliver(waxApproval("one"));
      expect(answerable(h), "NOTHING_REOPENS").toEqual([]);
    });
  }
}

test("#6832 a card without its turn never takes the turn of another chat's request", () => {
  const h = waitingOnWax();
  h.chat().setMessages("s2", []);
  const next = again(h, [user("Where?")]);
  expect(h.approvals()[0]!.approvalTurnId).toBeUndefined();
  next.deliver({ ...chartApproval("two"), sessionId: "s2" });
  const card = h.approvals()[0]!;
  press(h, card);
  expect(replies(next), "OTHER_CHAT").toEqual([]);
  // A chat this page never opened keeps no card, but its request still counts.
  const last = again(h, [user("Where?")]);
  last.deliver({ ...chartApproval("three"), sessionId: "s3" });
  press(h, h.approvals()[0]!);
  expect(replies(last), "UNOPENED_CHAT").toEqual([]);
});

/** The second turn has begun its reply, so its request is drawn live in it. */
function liveChart(h: Sailing, input = chartApproval("two").input, ended = true) {
  if (ended) h.status("one", "idle");
  h.status("two");
  h.frame({ type: "text_delta", text: "The chart" }, "two");
  h.root.connection.flushChatDeltas();
  h.socket.deliver({ ...chartApproval("two"), input });
  const card = h.approvals().find((t) => !t.readOnly)!;
  expect(card.approvalTurnId, "LIVE_CARD").toBeUndefined();
  return card;
}

for (const [ended, drawn] of [
  [true, "live"],
  [false, "live"],
  [true, "restored"],
] as const) {
  test(`#6832 a late request of an earlier turn leaves the current card its own turn, ended=${ended}, ${drawn}`, () => {
    const h = waitingOnWax();
    liveChart(h, undefined, ended);
    let socket = h.socket;
    if (drawn === "restored") {
      socket = again(h, [user("Where?")], chartApproval("two"), running("two"));
      socket.deliver(running("one", "idle"));
      expect(answerable(h)).toEqual([["chart.md", "two"]]);
    }
    socket.deliver(waxApproval("one"));
    expect(h.approvals().filter((t) => !t.readOnly)).toHaveLength(1);
    expect(press(h)).toBe(true);
    expect(replies(socket), "OWN_TURN").toEqual([["tool_approval", "wax", "two"]]);
    expect(cardFor(h, "chart.md").status).toBe("approved");
  });
}

test("#6832 a live card of a later turn that asks the same is not answered by the earlier one", () => {
  const h = waitingOnWax();
  const earlier = h.approvals()[0]!;
  const current = liveChart(h, waxApproval("two").input);
  expect(press(h, earlier), "OTHER_TURN").toBe(false);
  expect(replies(h.socket)).toEqual([]);
  expect(press(h, current)).toBe(true);
  expect(replies(h.socket)).toHaveLength(1);
});

for (const [saved, cut] of [
  [true, false],
  [false, false],
  [false, true],
]) {
  test(`#6832 a closed request that named no turn never closes a different one, saved=${saved}, cut=${cut}`, () => {
    const h = sailing();
    const rows = [
      user("Where?"),
      ...(saved ? [{ ...answer("The wax"), toolCalls: [savedWax] }] : []),
    ];
    h.history(rows);
    const { turnId: _, ...unnamed } = waxApproval("one");
    h.socket.deliver(unnamed);
    h.frame({ type: "tool_resolution", toolUseId: "wax", outcome: "expired" });
    expect(answerable(h)).toEqual([]);
    // Lost again after the history, before the host sent its requests.
    if (cut) again(h, rows);
    again(h, rows, chartApproval("two"), running("two"));
    expect(answerable(h), "CURRENT_REQUEST").toEqual([["chart.md", "two"]]);
  });
}

test("#6832 an answer never marks an unconfirmed card under the same ID", () => {
  const h = waitingOnWax();
  const { chat } = h.root.stores;
  const [row] = h.buffer().messages.slice(-1);
  const stale = {
    ...row!,
    id: "stale",
    isStreaming: false,
    toolCalls: [{ ...h.approvals()[0]!, restored: true as const, readOnly: "unlisted" as const }],
  };
  chat.setState({
    buffers: { s1: { ...h.buffer(), messages: [stale, ...h.buffer().messages] } },
  });
  h.chat().resolveToolApproval("s1", "wax", true);
  h.chat().markApprovalUnbound("s1", "wax");
  expect(h.approvals()[0], "UNCONFIRMED_CARD").toEqual(stale.toolCalls[0]!);
});

test("#6832 a live card keeps its own turn when another chat uses its ID", () => {
  const h = waitingOnWax();
  h.chat().setMessages("s2", []);
  h.socket.deliver({ ...chartApproval("two"), sessionId: "s2" });
  expect(press(h)).toBe(true);
  expect(replies(h.socket), "OWN_TURN").toEqual([["tool_approval", "wax", "one"]]);
});

test("#6832 unrelated approvals stay answerable beside a replaced one", () => {
  const h = sailing();
  h.history([user("Where?")]);
  const oars = { ...waxApproval("two"), toolUseId: "oars", input: { file_path: "oars.md" } };
  h.socket.deliver(waxApproval("one"));
  h.status("one", "idle");
  h.socket.deliver(oars);
  h.socket.deliver(chartApproval("two"));
  h.status("two");
  expect(answerable(h).sort()).toEqual([
    ["chart.md", "two"],
    ["oars.md", "two"],
  ]);
  expect(press(h, cardFor(h, "oars.md"), false)).toBe(true);
  expect(replies(h.socket)).toEqual([["tool_denial", "oars", "two"]]);
  expect(answerable(h)).toEqual([["chart.md", "two"]]);
});

const pylos = JSON.stringify({ answers: { "Which harbour first?": "Pylos" } });
const texts = (h: Sailing) =>
  h
    .buffer()
    .messages.filter((m) => m.role === "assistant")
    .map((m) => m.content);
for (const [label, request, tool, output] of [
  ["answered question", sailRequest, sailTool, pylos],
  ["deferred question", sailRequest, sailTool, JSON.stringify(ASK_DEFERRED_PAYLOAD)],
  ["approval", waxApproval("two"), savedWax, "Written"],
] as const) {
  for (const requestFirst of [true, false]) {
    for (const ends of ["idle", "running", "finished before the reconnect"] as const) {
      test(`#6832 one reply stays one reply after a prompt-only reload, ${label}, request first=${requestFirst}, ${ends}`, () => {
        const h = sailing();
        if (requestFirst) {
          h.status("two");
          h.socket.deliver(request);
        }
        h.history([sailPrompt]);
        h.socket.deliver(request);
        h.status("two");
        if (label === "approval") press(h);
        h.result(tool.id, output);
        const finished = ends === "finished before the reconnect";
        h.frame({ type: "text_delta", text: finished ? "To Pylos then." : "To Py" });
        h.root.connection.flushChatDeltas();
        if (finished) h.status("two", "idle");
        const over = ends !== "running";
        const saved = {
          ...answer(over ? "To Pylos then." : "To Pylos", over ? "two" : undefined),
          toolCalls: [{ ...tool, output }],
        };
        const next = again(
          h,
          [sailPrompt, saved],
          over ? running(undefined, "idle") : running("two"),
        );
        if (!over) {
          next.deliver({ type: "text_delta", sessionId: "s1", turnId: "two", text: " then." });
          h.root.connection.flushChatDeltas();
        }
        expect(texts(h), "ONE_REPLY").toEqual(["To Pylos then."]);
        expect(
          h.buffer().messages.flatMap((m) => m.toolCalls.map((t) => [t.id, t.output])),
          "ONE_TOOL",
        ).toEqual([[tool.id, output]]);
        expect(h.cards()).toHaveLength(label === "approval" ? 0 : 1);
        // A second full replay changes nothing.
        again(
          h,
          [sailPrompt, { ...saved, content: "To Pylos then.", turnId: "two" }],
          running(undefined, "idle"),
        );
        expect(texts(h), "ONE_REPLY_AGAIN").toEqual(["To Pylos then."]);
      });
    }
  }
}

test("#6832 a reply under way keeps its text when only its question is saved", () => {
  const h = sailing();
  h.history([sailPrompt]);
  h.socket.deliver(sailRequest);
  h.status("two");
  h.result("sail", pylos);
  h.frame({ type: "text_delta", text: "To Py" });
  h.root.connection.flushChatDeltas();
  const step = { ...answer(""), toolCalls: [{ ...sailTool, output: pylos }] };
  const next = again(h, [sailPrompt, step], running("two"));
  next.deliver({ type: "text_delta", sessionId: "s1", turnId: "two", text: "los" });
  h.root.connection.flushChatDeltas();
  expect(texts(h).join(""), "LIVE_TEXT").toBe("To Pylos");
  again(h, [sailPrompt, step, answer("To Pylos then.", "two")], running(undefined, "idle"));
  expect(texts(h).join(""), "SAVED_TEXT").toBe("To Pylos then.");
  expect(h.cards()).toHaveLength(1);
});

for (const steps of [1, 2]) {
  for (const cut of [1, 2, 3, 4]) {
    if (cut === 4 && steps === 1) continue;
    test(`#6832 a reply stays one reply when history comes in chunks, steps=${steps}, cut=${cut}`, () => {
      const earlier = [user("Where?", "one"), answer("Ithaca.", "one")];
      const h = sailing();
      h.history([...earlier, sailPrompt]);
      h.socket.deliver(sailRequest);
      h.status("two");
      h.result("sail", pylos);
      h.frame({ type: "text_delta", text: "To Py" });
      h.root.connection.flushChatDeltas();
      const tools = { toolCalls: [{ ...sailTool, output: pylos }] };
      const rows = [
        ...earlier,
        sailPrompt,
        ...(steps === 1
          ? [{ ...answer("To Pylos then.", "two"), ...tools }]
          : [{ ...answer(""), ...tools }, answer("To Pylos then.", "two")]),
      ];
      const next = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
      for (const [append, messages] of [
        [false, rows.slice(0, cut)],
        [true, rows.slice(cut)],
      ] as const)
        next.deliver({
          type: "session_history",
          sessionId: "s1",
          messages,
          ...(append ? { append } : {}),
        });
      next.deliver(running(undefined, "idle"));
      expect(texts(h).join(""), "ONE_REPLY").toBe("Ithaca.To Pylos then.");
      expect(h.cards(), "ONE_CARD").toHaveLength(1);
      expect(h.cards()[0]!.answers).toEqual({ "Which harbour first?": "Pylos" });
    });
  }
}

test("#6832 a restored question joins only its own turn's reply", () => {
  const h = sailing();
  h.history([sailPrompt]);
  h.socket.deliver(sailRequest);
  h.status("two");
  h.result("sail", pylos);
  h.status("two", "idle");
  h.status("three");
  h.frame({ type: "text_delta", text: "Watch" }, "three");
  h.root.connection.flushChatDeltas();
  const saved = {
    ...answer("To Pylos then.", "two"),
    toolCalls: [{ ...sailTool, output: pylos }],
  };
  const next = again(h, [sailPrompt, saved], running("three"));
  next.deliver({ type: "text_delta", sessionId: "s1", turnId: "three", text: " the strait." });
  h.root.connection.flushChatDeltas();
  expect(texts(h), "TWO_TURNS").toEqual(["To Pylos then.", "Watch the strait."]);
});

for (const named of [true, false]) {
  test(`#6832 a restored question stays when only its reply's text is saved, named=${named}`, () => {
    const h = sailing();
    h.history([sailPrompt]);
    h.socket.deliver(sailRequest);
    h.status("two");
    h.socket.deliver({ ...sailRequest, requestId: "crew" });
    h.result("sail", pylos);
    h.frame({ type: "text_delta", text: "To Py" });
    h.root.connection.flushChatDeltas();
    again(h, [sailPrompt, answer("To Pylos", named ? "two" : undefined)], running("two"));
    expect(texts(h).join(""), "ONE_REPLY").toBe("To Pylos");
    expect(h.cards().map((e) => e.requestId)).toEqual(["sail", "crew"]);
  });
}

test("#6832 an earlier turn's reply saved late does not take the current one", () => {
  const h = sailing();
  h.history([user("Where?")]);
  h.socket.deliver(sailRequest);
  h.status("two");
  h.result("sail", pylos);
  h.frame({ type: "text_delta", text: "To Py" });
  h.root.connection.flushChatDeltas();
  const rows = [user("Where?"), answer("Ithaca.", "one")];
  const next = again(h, rows, running("two"));
  next.deliver({ type: "text_delta", sessionId: "s1", turnId: "two", text: "los" });
  h.root.connection.flushChatDeltas();
  expect(texts(h).join("|"), "BOTH_REPLIES").toContain("To Pylos");
  expect(texts(h)).toContain("Ithaca.");
});

test("#6832 a running reply saved in steps keeps its live text", () => {
  const h = sailing();
  h.history([sailPrompt]);
  h.socket.deliver(sailRequest);
  h.status("two");
  h.result("sail", pylos);
  h.frame({ type: "text_delta", text: "To Pylos" });
  h.root.connection.flushChatDeltas();
  const step = { ...answer(""), toolCalls: [{ ...sailTool, output: pylos }] };
  const next = again(h, [sailPrompt, step, answer("To Py")], running("two"));
  next.deliver({ type: "text_delta", sessionId: "s1", turnId: "two", text: " then." });
  h.root.connection.flushChatDeltas();
  expect(texts(h).join(""), "STEPS").toBe("To Pylos then.");
  expect(h.cards()).toHaveLength(1);
});

/** What a model asks a compute run for, every field used. */
const COMPUTE_RUN = {
  provider: "boat-small",
  argv: ["survey", "--coast"],
  cwd: "notes",
  env: { WIND: "north", CREW: "20" },
  source: ["notes/route.md", "notes/raft.md"],
  artifacts: [{ path: "out/chart.svg", max_bytes: 2048 }, { path: "out/log.txt" }],
  lease_seconds: 600,
  retain: false,
};
/** The approval frame the real compute host raises for `input`. Nothing runs: the card is denied. */
async function computeApproval(input: object, toolName: string, files: string[] = []) {
  const f = computeFixture();
  try {
    for (const file of files) {
      mkdirSync(join(f.brain, file, ".."), { recursive: true });
      writeFileSync(join(f.brain, file), "Rocks.\n");
    }
    await f.begin("two");
    const decide = () => ({ behavior: "deny" as const, message: "Not now." });
    const turn = f.turn("two", { toolName: () => toolName, decide });
    await f.host.forTurn(turn)({ tool: "brain_compute_run", input, toolUseId: "survey" } as never);
    expect(f.cards, "HOST_CARD").toHaveLength(1);
    const frame = approvalRequestFrame(f.cards[0]!.request, true);
    const { source } = frame.input as { source: { files: unknown } };
    expect(Array.isArray(source.files), "HOST_SHAPE").toBe(true);
    return { ...frame, sessionId: "s1", turnId: "two" };
  } finally {
    await f.close();
  }
}
const surveyRows = (h: Sailing) =>
  h.buffer().messages.flatMap((m) => m.toolCalls.filter((t) => t.id === "survey"));
const COAST = Array.from({ length: 300 }, (_, i) => `coast/${String(i).padStart(3, "0")}.md`);

for (const toolName of ["mcp__brain-ui__brain_compute_run", "brain_compute_run"]) {
  for (const [label, input, files, content] of [
    ["every field", COMPUTE_RUN, [], "Surveying."],
    ["no optional field", { provider: "boat-small", argv: ["survey"] }, [], "Surveying."],
    // Too large for one frame, so the host sends only the first files of the call.
    ["shortened", { ...COMPUTE_RUN, source: COAST.toReversed() }, COAST, "Wave. ".repeat(100_000)],
  ] as const) {
    for (const approved of [true, false]) {
      test(`#6832 a waiting compute run stays one call after a reload, ${toolName}, ${label}, approved=${approved}`, async () => {
        const card = await computeApproval(input, toolName, [...files]);
        const saved = { id: "survey", name: toolName, input };
        const rows = [user("Survey"), { ...answer(content), toolCalls: [saved] }];
        const h = sailing();
        let next = again(h, rows, card, running("two"));
        next = again(h, rows, card, card, running("two"));
        expect(
          surveyRows(h).map((t) => [t.status, t.readOnly, t.input]),
          "ONE_CALL_WAITING",
        ).toEqual([["pending_approval", undefined, card.input]]);
        if (label === "shortened") {
          const sent = JSON.stringify(next.resumes().length && replyTo(next.resumes()[0]!, rows));
          expect(sent, "HOST_SHORTENED").not.toContain("coast/000.md");
        }
        expect(press(h, surveyRows(h)[0]!, approved)).toBe(true);
        expect(replies(next), "OWN_TURN").toEqual([
          [approved ? "tool_approval" : "tool_denial", "survey", "two"],
        ]);
        const output = approved ? "Started" : "Denied by user";
        next.deliver({
          type: "tool_result",
          sessionId: "s1",
          turnId: "two",
          toolUseId: "survey",
          output,
          isError: !approved,
        });
        const done = () => surveyRows(h).map((t) => [t.status, t.output]);
        expect(done(), "ONE_CALL_DONE").toEqual([["complete", output]]);
        again(
          h,
          [rows[0]!, { ...rows[1]!, turnId: "two", toolCalls: [{ ...saved, output }] }],
          running(undefined, "idle"),
        );
        expect(done(), "ONE_CALL_SAVED").toEqual([["complete", output]]);
      });
    }
  }
}

test("#6832 a compute approval never takes the row of a saved call that asked something else", async () => {
  const tool = "brain_compute_run";
  const card = await computeApproval(COMPUTE_RUN, tool);
  const plain = await computeApproval({ provider: "boat-small", argv: COMPUTE_RUN.argv }, tool);
  const { cwd: _c, ...noCwd } = COMPUTE_RUN;
  const { env: _e, ...noEnv } = COMPUTE_RUN;
  const { source: _s, ...noSource } = COMPUTE_RUN;
  const { artifacts: _a, ...noArtifacts } = COMPUTE_RUN;
  const base = { provider: "boat-small", argv: COMPUTE_RUN.argv };
  const other: [string, object, object, string?][] = [
    // The provider kind on the card is no instance name.
    ["instance", card, { ...COMPUTE_RUN, provider: "boat" }],
    ["command", card, { ...COMPUTE_RUN, argv: ["survey", "--harbour"] }],
    ["directory", card, { ...COMPUTE_RUN, cwd: "out" }],
    ["no directory", card, noCwd],
    ["variable", card, { ...COMPUTE_RUN, env: { TIDE: "low" } }],
    ["no variable", card, noEnv],
    ["file", card, { ...COMPUTE_RUN, source: ["notes/route.md", "notes/crew.md"] }],
    ["no file", card, noSource],
    ["artifact", card, { ...COMPUTE_RUN, artifacts: [{ path: "out/log.txt" }] }],
    [
      "artifact size",
      card,
      { ...COMPUTE_RUN, artifacts: [{ path: "out/chart.svg", max_bytes: 4096 }] },
    ],
    ["no artifact", card, noArtifacts],
    ["lease", card, { ...COMPUTE_RUN, lease_seconds: 900 }],
    ["retention", card, { ...COMPUTE_RUN, retain: true }],
    ["a file the request has not", plain, { ...base, source: ["notes/raft.md"] }],
    ["a variable the request has not", plain, { ...base, env: { CREW: "20" } }],
    ["an artifact the request has not", plain, { ...base, artifacts: [{ path: "out/log.txt" }] }],
    ["another turn", card, COMPUTE_RUN, "one"],
  ];
  const kept: unknown[] = [];
  for (const [label, frame, input, turnId] of other) {
    const h = sailing();
    const saved = { id: "survey", name: tool, input: input as Record<string, unknown> };
    // The prompt of the running turn is not saved yet.
    const rows = [user("Survey", turnId), { ...answer("Surveying.", turnId), toolCalls: [saved] }];
    const next = again(h, rows, frame, running("two"));
    const calls = surveyRows(h);
    const own = calls.at(-1)!;
    kept.push([label, calls.length, calls[0]!.status, calls[0]!.input === own.input, own.status]);
    expect(press(h, own)).toBe(true);
    expect(replies(next), label).toEqual([["tool_approval", "survey", "two"]]);
  }
  expect(kept, "OTHER_CALL_KEPT").toEqual(
    other.map(([label]) => [label, 2, "complete", false, "pending_approval"]),
  );
});

test("#6832 only a compute run is read as a host-built compute card", async () => {
  const card = await computeApproval(COMPUTE_RUN, "brain_compute_run");
  const h = sailing();
  const saved = { id: "survey", name: "Write", input: COMPUTE_RUN };
  const rows = [user("Survey"), { ...answer("Surveying."), toolCalls: [saved] }];
  again(h, rows, { ...card, toolName: "Write" }, running("two"));
  expect(surveyRows(h), "OTHER_TOOL").toHaveLength(2);
});

test("#6832 a compute run drawn live stays one call when the page comes back", async () => {
  const tool = "brain_compute_run";
  const card = await computeApproval(COMPUTE_RUN, tool);
  const saved = { id: "survey", name: tool, input: COMPUTE_RUN };
  const h = sailing();
  h.history([user("Survey")]);
  h.status("two");
  h.tool(saved);
  h.socket.deliver(card);
  const waiting = () => surveyRows(h).map((t) => [t.status, t.readOnly, t.input]);
  expect(waiting()).toEqual([["pending_approval", undefined, card.input]]);
  const rows = [user("Survey"), { ...answer(""), toolCalls: [saved] }];
  const next = again(h, rows, card, running("two"));
  expect(waiting(), "ONE_CALL_WAITING").toEqual([["pending_approval", undefined, card.input]]);
  expect(press(h, surveyRows(h)[0]!)).toBe(true);
  expect(replies(next), "OWN_TURN").toEqual([["tool_approval", "survey", "two"]]);
});

/** A page left while "Itha" was being written, on a new socket. The turn it
 * showed has ended. The page may not know its turn, or have text of it. */
function leftMidReply(known = "named") {
  const h = replayingCards();
  h.history([user("Where?", "one")]);
  h.status("one");
  h.chat().startAssistantMessage(h.sessionId, known === "named" ? "one" : undefined);
  if (known !== "empty") h.chat().appendText(h.sessionId, "Itha");
  const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
  const history = (rows: SessionHistoryMessage[]) => {
    for (const data of replyTo(socket.resumes().at(-1)!, rows)) socket.raw(data);
  };
  const running = (turnId: string, status = "thinking") =>
    socket.deliver({ type: "status", sessionId: h.sessionId, turnId, status });
  const say = (turnId: string, text: string) => {
    socket.deliver({ type: "text_delta", sessionId: h.sessionId, turnId, text });
    h.root.connection.flushChatDeltas();
  };
  /** Each row: its turn, text and cards. A row still being written ends in "…". */
  const rows = () =>
    h
      .buffer()
      .messages.map((m) =>
        [
          ...(m.role === "user" ? [">"] : [m.turnId ?? m.streamTurnId].filter(Boolean)),
          ...(m.content ? [m.content] : []),
          ...m.toolCalls.map((t) => `[${t.id}]`),
          ...(m.askUserExchanges ?? []).map((e) => `{${e.requestId}}`),
          ...(m.isStreaming ? ["…"] : []),
        ].join(" "),
      );
  return { ...h, socket, history, running, say, rows };
}
const EARLIER = [user("Where?", "one"), answer("Ithaca.", "one")];
const REQUESTS: [name: string, card: string, frames: object[]][] = [
  ...KINDS.map((kind): [string, string, object[]] => [
    kind,
    "{sail}",
    [requestFrame(kind, "sail", "two")],
  ]),
  ["approval", "[wax]", [waxApproval("two")]],
  ["approval and question", "[wax] {sail}", [waxApproval("two"), sailRequest]],
];
/** What the host sends around the history: with one running chat it names the
 * turn first, with more it re-sends the requests alone. */
const ARRIVALS = {
  "requests first": (ask: () => void, _run: () => void) => ask(),
  "the turn first": (ask: () => void, run: () => void) => (run(), ask()),
  "the turn alone first": (_ask: () => void, run: () => void) => run(),
  "nothing first": () => {},
};
for (const [name, card, frames] of REQUESTS)
  for (const [arrival, before] of Object.entries(ARRIVALS))
    for (const known of ["named", "unnamed", "empty"])
      test(`#6832 a later turn's ${name} leaves one copy of the ended reply: ${arrival}, ${known}`, () => {
        const h = leftMidReply(known);
        const ask = () => frames.forEach((frame) => h.socket.deliver(frame));
        const run = () => h.running("two");
        before(ask, run);
        const settled = ["> Where?", "one Ithaca.", `two ${card}`];
        for (let i = 0; i < 2; i++) {
          h.history(EARLIER);
          ask();
          run();
          expect(h.rows(), "ONE_EARLIER_REPLY").toEqual(settled);
        }
        h.say("two", "Aye");
        expect(h.rows(), "OWN_REPLY").toEqual([...settled, "two Aye …"]);
        // Its prompt is saved before its reply.
        h.history([...EARLIER, sailPrompt]);
        ask();
        run();
        expect(h.rows(), "CARD_AFTER_PROMPT").toEqual([
          "> Where?",
          "one Ithaca.",
          "> Set sail",
          `two Aye ${card} …`,
        ]);
        h.history([...EARLIER, sailPrompt, answer("Aye aye.", "two")]);
        h.running("two", "idle");
        expect(
          h.rows().map((row) => row.replace(/ [[{].*/, "")),
          "ONE_LATER_REPLY",
        ).toEqual(["> Where?", "one Ithaca.", "> Set sail", "two Aye aye."]);
      });

for (const known of ["named", "unnamed", "empty"])
  test(`#6832 a draft moves with its question off a reply history gives to another turn, ${known}`, async () => {
    const h = leftMidReply(known);
    h.socket.deliver(waxApproval("two"));
    h.socket.deliver(sailRequest);
    const draft = h.buffer().askUser!;
    h.history(EARLIER);
    expect(h.rows().at(-1), "MOVED_AT_ONCE").toBe("two [wax] {sail}");
    h.socket.deliver(waxApproval("two"));
    h.socket.deliver(sailRequest);
    h.running("two");
    expect(h.buffer().askUser, "SAME_DRAFT").toBe(draft);
    expect(h.cards(), "ONE_QUESTION").toEqual([draft]);
    expect(h.approvals(), "ONE_APPROVAL").toHaveLength(1);
    expect(
      replyToToolApproval(
        h.root,
        h.sessionId,
        (f) => h.root.connection.send(f),
        h.approvals()[0]!,
        true,
      ),
    ).toBe(true);
    expect(await h.submit(), "ANSWERABLE").toBe("admitted");
    expect(
      h.socket.sent
        .map((raw) => JSON.parse(raw))
        .filter((f) => ["ask_user_response", "tool_approval"].includes(f.type)),
      "OWN_TURN",
    ).toMatchObject([
      { toolUseId: "wax", turnId: "two" },
      { requestId: "sail", turnId: "two" },
    ]);
  });

test("#6832 a question waiting after its unsaved turn leaves one copy of the ended reply", () => {
  const h = leftMidReply();
  const waiting = { ...sailRequest, awaiting: true };
  h.socket.deliver(waiting);
  h.history(EARLIER);
  h.socket.deliver(waiting);
  h.socket.deliver({ type: "status", sessionId: h.sessionId, status: "idle" });
  expect(h.rows(), "ONE_EARLIER_REPLY").toEqual(["> Where?", "one Ithaca.", "two {sail}"]);
  expect(h.cards()).toMatchObject([{ requestId: "sail", turnId: "two", awaiting: true }]);
  expect(h.buffer().isStreaming).toBe(false);
});

for (const known of ["named", "unnamed", "empty"])
  test(`#6832 an ended reply in a later chunk is reconciled past a later turn's request, ${known}`, () => {
    const h = leftMidReply(known);
    for (const frame of [waxApproval("two"), { ...sailRequest, awaiting: true }]) {
      h.socket.deliver(frame);
      h.socket.deliver({
        type: "session_history",
        sessionId: h.sessionId,
        messages: EARLIER.slice(0, 1),
      });
      h.socket.deliver({
        type: "session_history",
        sessionId: h.sessionId,
        messages: EARLIER.slice(1),
        append: true,
      });
      h.socket.deliver(frame);
      h.running("two");
      expect(h.rows().slice(0, 2), "ONE_EARLIER_REPLY").toEqual(["> Where?", "one Ithaca."]);
      expect(h.rows(), "ONE_SHELL").toHaveLength(3);
    }
  });

const LEG = user("Sail on");
for (const [saved, rows] of Object.entries({
  prompt: [LEG],
  step: [LEG, answer("Oars")],
  reply: [LEG, answer("Oars", "three")],
}))
  test(`#6832 a waiting question of an unsaved turn does not split the live reply, saved ${saved}`, () => {
    const h = replayingCards();
    h.history([...EARLIER, LEG]);
    h.status("three");
    h.chat().startAssistantMessage(h.sessionId, "three");
    h.chat().appendText(h.sessionId, "Oars");
    const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
    const waiting = { ...sailRequest, awaiting: true };
    socket.deliver(waiting);
    for (let i = 0; i < 2; i++) {
      for (const data of replyTo(socket.resumes().at(-1)!, [...EARLIER, ...rows])) socket.raw(data);
      socket.deliver(waiting);
      socket.deliver({ type: "status", sessionId: "s1", turnId: "three", status: "thinking" });
      socket.deliver({ type: "text_delta", sessionId: "s1", turnId: "three", text: " out" });
      h.root.connection.flushChatDeltas();
    }
    const [, , prompt, live, card, ...rest] = h.buffer().messages;
    expect(rest, "NO_SECOND_COPY").toEqual([]);
    expect(prompt).toMatchObject({ role: "user", content: "Sail on" });
    expect(live, "LIVE_REPLY").toMatchObject({ content: "Oars out out", isStreaming: true });
    expect(card, "NO_TEXT_IN_CARD").toMatchObject({ content: "", turnId: "two" });
    expect(h.cards()).toMatchObject([{ requestId: "sail", awaiting: true }]);
    socket.deliver({ type: "status", sessionId: "s1", turnId: "three", status: "idle" });
    expect(h.buffer().messages[3]!.isStreaming, "REPLY_ENDS").toBe(false);
  });

for (const known of ["named", "unnamed"])
  for (const [name, own, saved] of [
    ["its own reply to the same words", "Sail on", [answer("Oars", "two")]],
    ["another step to the same words", "Sail on", [answer("Pylos first.")]],
    ["only its own prompt", "Set sail", []],
    ["its own prompt and a step", "Set sail", [answer("Oars")]],
  ] as const)
    test(`#6832 a waiting question stays above a later ${known} reply when history has ${name}`, () => {
      const h = replayingCards();
      h.history([...EARLIER, LEG]);
      h.status("three");
      h.chat().startAssistantMessage(h.sessionId, known === "named" ? "three" : undefined);
      h.chat().appendText(h.sessionId, "Oars");
      const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
      const waiting = { ...sailRequest, awaiting: true };
      socket.deliver(waiting);
      const rows = [...EARLIER, user(own), ...saved];
      for (const data of replyTo(socket.resumes().at(-1)!, rows)) socket.raw(data);
      socket.deliver(waiting);
      socket.deliver({ type: "status", sessionId: "s1", turnId: "three", status: "thinking" });
      const messages = h.buffer().messages;
      const card = messages.findIndex((m) => m.askUserExchanges?.length);
      expect(messages[2], "OWN_PROMPT").toMatchObject({ role: "user", content: own });
      expect(card, "BELOW_OWN_PROMPT").toBeGreaterThan(2);
      expect(messages.at(-1), "LIVE_REPLY_LAST").toMatchObject({
        content: "Oars",
        isStreaming: true,
      });
      expect(card, "ABOVE_LIVE_REPLY").toBeLessThan(messages.length - 1);
      expect(h.cards(), "ONE_QUESTION").toHaveLength(1);
    });

test("#6832 a later turn's question in one chat leaves another chat's running reply alone", () => {
  const h = leftMidReply();
  respond(h.socket, [], { status: "idle" });
  h.chat().setActiveSession("s2");
  h.socket.deliver({ type: "session_history", sessionId: "s2", messages: [user("Row", "four")] });
  h.socket.deliver({ type: "status", sessionId: "s2", turnId: "four", status: "thinking" });
  h.socket.deliver({ type: "text_delta", sessionId: "s2", turnId: "four", text: "Rowing" });
  h.root.connection.flushChatDeltas();
  const other = h.chat().buffers.s2!.messages;
  h.socket.deliver(sailRequest);
  h.history(EARLIER);
  h.socket.deliver(sailRequest);
  h.running("two");
  expect(h.chat().buffers.s2!.messages, "OTHER_CHAT").toBe(other);
  expect(other.at(-1)).toMatchObject({ content: "Rowing", isStreaming: true });
});

/** A turn runs on after its question is deferred: other calls of the same
 * step finish, and later ones are refused. Each row says its turn, text, tool
 * results, question and the turn its Retry sends again. "lost" counts results
 * whose call the page has not drawn, such as that of a question not saved yet. */
function turnFrames(h: ReturnType<typeof replayingCards>, socket: Socket) {
  const frame = (turnId: string, body: object) =>
    socket.deliver({ sessionId: h.sessionId, turnId, ...body });
  return {
    frame,
    call: (turnId: string, id: string, output: string) => {
      const call = { toolUseId: id, toolName: "Write" };
      frame(turnId, { type: "tool_use_start", ...call });
      frame(turnId, {
        type: "tool_input_delta",
        toolUseId: id,
        partialJson: `{"file_path":"${id}.md"}`,
      });
      frame(turnId, { type: "tool_use_complete", ...call, input: { file_path: `${id}.md` } });
      frame(turnId, { type: "tool_result", toolUseId: id, output, isError: false });
    },
    say: (turnId: string, text: string, type = "text_delta") => {
      frame(turnId, { type, text });
      h.root.connection.flushChatDeltas();
    },
    fail: (turnId: string) =>
      frame(turnId, {
        type: "result",
        outcome: "error",
        isError: true,
        durationMs: 0,
        numTurns: 1,
        failure: { errorClass: "overloaded", message: "The oracle is busy." },
        retryOfTurnId: turnId,
        retrySentAt: 7,
      }),
    replies: () =>
      h
        .buffer()
        .messages.filter((m) => m.role === "assistant")
        .map((m) =>
          [
            m.turnId ?? m.streamTurnId ?? "?",
            m.content,
            ...m.toolCalls.map(
              (t) =>
                `[${t.id}:${t.inputJson && "input:"}${t.input.file_path}:${t.output ?? t.status}]`,
            ),
            ...(m.askUserExchanges ?? []).map((e) => `{${e.requestId}}`),
            ...(m.nestedResults ? [`lost ${m.nestedResults}`] : []),
            ...(m.failure ? ["failed"] : []),
            ...(m.retryOfTurnId ? [`retry ${m.retryOfTurnId} ${m.retrySentAt}`] : []),
          ]
            .filter(Boolean)
            .join(" "),
        ),
  };
}
const OARS = "[oars:input:oars.md:Stowed]";
const deferredResult = {
  type: "tool_result",
  toolUseId: "sail",
  output: JSON.stringify(ASK_DEFERRED_PAYLOAD),
  isError: false,
};

for (const kind of KINDS)
  for (const reconnects of [0, 2])
    test(`#6832 a turn keeps its later calls and failure after its ${kind} is deferred, ${reconnects} reconnects`, () => {
      const h = replayingCards();
      const request = requestFrame(kind, "sail", "two");
      const rows = [...EARLIER, sailPrompt];
      h.history(rows);
      h.socket.deliver(request);
      h.status("two");
      let { socket } = h;
      turnFrames(h, socket).frame("two", deferredResult);
      for (let i = 0; i < reconnects; i++) {
        socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
        for (const data of replyTo(socket.resumes().at(-1)!, rows)) socket.raw(data);
        socket.deliver({ ...request, awaiting: true });
        socket.deliver({ type: "status", sessionId: "s1", turnId: "two", status: "thinking" });
      }
      const turn = turnFrames(h, socket);
      turn.call("two", "oars", "Stowed");
      const lost = reconnects ? "" : " lost 1";
      expect(turn.replies(), "OWN_CALL").toEqual(["one Ithaca.", `two ${OARS} {sail}${lost}`]);
      turn.fail("two");
      expect(turn.replies(), "OWN_RETRY").toEqual([
        "one Ithaca.",
        `two ${OARS} {sail}${lost} failed retry two 7`,
      ]);
      expect(h.cards(), "STILL_AWAITING").toMatchObject([{ turnId: "two", awaiting: true }]);
    });

test("#6832 a turn that ends after its question is deferred leaves the earlier reply alone", () => {
  const h = replayingCards();
  h.history([...EARLIER, sailPrompt]);
  const earlier = h.buffer().messages[1]!;
  h.socket.deliver(sailRequest);
  h.status("two");
  const turn = turnFrames(h, h.socket);
  turn.frame("two", deferredResult);
  turn.call("two", "oars", "Stowed");
  turn.say("two", "I will wait.");
  turn.call("two", "wax", "Refused");
  turn.frame("two", {
    type: "result",
    outcome: "success",
    isError: false,
    durationMs: 0,
    numTurns: 1,
  });
  expect(turn.replies(), "OWN_CALLS").toEqual([
    "one Ithaca.",
    `two ${OARS} {sail} lost 1`,
    "two I will wait. [wax:input:wax.md:Refused]",
  ]);
  // The next message is a new turn, with its own reply, call and Retry.
  h.chat().addUserMessage(h.sessionId, "Row");
  h.chat().startAssistantMessage(h.sessionId);
  turn.say("three", "Rowing");
  turn.call("three", "mast", "Raised");
  turn.fail("three");
  expect(turn.replies().slice(1), "FOLLOW_UP").toEqual([
    `two ${OARS} {sail} lost 1`,
    "two I will wait. [wax:input:wax.md:Refused]",
    "three Rowing [mast:input:mast.md:Raised] failed retry three 7",
  ]);
  expect(h.buffer().messages[1], "EARLIER_REPLY").toBe(earlier);
});

for (const known of ["three", undefined])
  test(`#6832 a waiting question below the live reply takes none of its frames, ${known ?? "unnamed"}`, () => {
    const h = replayingCards();
    h.history([...EARLIER, LEG]);
    h.status("three");
    h.chat().startAssistantMessage(h.sessionId, known);
    h.chat().appendText(h.sessionId, "Oars");
    const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
    const turn = turnFrames(h, socket);
    const waiting = { ...sailRequest, awaiting: true };
    for (let i = 0; i < 2; i++) {
      socket.deliver(waiting);
      for (const data of replyTo(socket.resumes().at(-1)!, [...EARLIER, LEG])) socket.raw(data);
      socket.deliver(waiting);
      turn.frame("three", { type: "status", status: "thinking" });
    }
    const live = () => h.buffer().messages.find((m) => m.isStreaming)!;
    turn.frame("three", {
      type: "status",
      status: "thinking",
      retry: { attempt: 1, maxAttempts: 3, delayMs: 1, errorClass: "overloaded" },
    });
    expect(live().retry, "OWN_WAIT").toMatchObject({ attempt: 1 });
    turn.say("three", "Heave", "thinking_delta");
    expect(live().turnId, "NAMED_BY_TEXT").toBe("three");
    turn.say("three", " out");
    turn.call("three", "oars", "Stowed");
    expect(live().thinking, "OWN_THINKING").toBe("Heave");
    turn.frame("three", { type: "tool_result", toolUseId: "nested", output: "Ho", isError: false });
    expect(turn.replies(), "OWN_FRAMES").toEqual([
      "one Ithaca.",
      `three Oars out ${OARS} lost 1`,
      "two {sail}",
    ]);
    turn.fail("three");
    // The turn that ended is the latest: its Retry is offered on the last row.
    expect(turn.replies(), "OWN_RETRY").toEqual([
      "one Ithaca.",
      "two {sail}",
      `three Oars out ${OARS} lost 1 failed retry three 7`,
    ]);
    expect(
      h.buffer().messages.map((m) => m.role),
      "ABOVE_ITS_PROMPT",
    ).toEqual(["user", "assistant", "assistant", "user", "assistant"]);
    expect(h.root.connection.retryTurn("three"), "RETRY_SENT").toBe("sent");
  });

for (const ends of ["success", "failure"])
  test(`#6832 an ended question stands above the whole later turn, ${ends}`, () => {
    const h = replayingCards();
    h.history([...EARLIER, LEG]);
    h.status("three");
    h.chat().startAssistantMessage(h.sessionId, "three");
    h.chat().appendText(h.sessionId, "Oars");
    const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
    const turn = turnFrames(h, socket);
    const replay = (rows: SessionHistoryMessage[]) => {
      for (const data of replyTo(socket.resumes().at(-1)!, rows)) socket.raw(data);
    };
    socket.deliver({ ...sailRequest, awaiting: true });
    // Its first step is saved, and names no turn.
    replay([...EARLIER, LEG, answer("Oars")]);
    socket.deliver({ ...sailRequest, awaiting: true });
    turn.frame("three", { type: "status", status: "thinking" });
    turn.call("three", "oars", "Stowed");
    h.chat().startAssistantMessage(h.sessionId, "three");
    turn.say("three", "Done.");
    h.chat().addUserMessage(h.sessionId, "And then?");
    if (ends === "failure") turn.fail("three");
    else
      turn.frame("three", {
        type: "result",
        outcome: "success",
        isError: false,
        durationMs: 0,
        numTurns: 1,
      });
    const order = () =>
      h
        .buffer()
        .messages.map((m) =>
          m.role === "user" ? `> ${m.content}` : m.askUserExchanges?.length ? "card" : m.content,
        );
    const settled = ["> Where?", "Ithaca.", "card", "> Sail on", "Oars", "Done.", "> And then?"];
    expect(order(), "ABOVE_WHOLE_TURN").toEqual(settled);
    expect(h.cards(), "ENDED").toMatchObject([{ turnId: "two", terminal: true }]);
    // A turn that ended already changes nothing.
    const { messages } = h.buffer();
    h.chat().endAwaitingQuestions(h.sessionId, "three");
    expect(h.buffer().messages, "ONCE").toBe(messages);
  });

test("#6832 an ended question stands above a reply the host never named", () => {
  const h = replayingCards();
  h.history([...EARLIER, LEG]);
  h.status("three");
  h.chat().startAssistantMessage(h.sessionId);
  h.chat().appendText(h.sessionId, "Oars");
  const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
  socket.deliver({ ...sailRequest, awaiting: true });
  for (const data of replyTo(socket.resumes().at(-1)!, [...EARLIER, LEG])) socket.raw(data);
  socket.deliver({ ...sailRequest, awaiting: true });
  turnFrames(h, socket).fail("three");
  expect(
    h.buffer().messages.map((m) => (m.askUserExchanges?.length ? "card" : m.content)),
    "ABOVE_UNNAMED",
  ).toEqual(["Where?", "Ithaca.", "card", "Sail on", "Oars"]);
  expect(h.root.connection.retryTurn("three"), "RETRY_SENT").toBe("sent");
});

test("#6832 an earlier turn's end leaves the running turn's question below it", () => {
  const h = leftMidReply();
  h.socket.deliver(sailRequest);
  const turn = turnFrames(h, h.socket);
  turn.fail("one");
  expect(turn.replies(), "STILL_BELOW").toEqual(["one Itha failed retry one 7", "two {sail}"]);
  expect(h.cards()[0]!.terminal).toBeUndefined();
});

test("#6832 a deferred turn's frames pass a stale reply still drawn as running", () => {
  const h = leftMidReply();
  h.socket.deliver(sailRequest);
  const turn = turnFrames(h, h.socket);
  turn.frame("two", deferredResult);
  const stale = h.buffer().messages[1]!;
  turn.call("two", "oars", "Stowed");
  turn.say("two", "I will wait.");
  turn.fail("two");
  expect(turn.replies(), "OWN_ROW").toEqual([
    "one Itha",
    `two I will wait. ${OARS} {sail} lost 1 failed retry two 7`,
  ]);
  expect(h.buffer().messages[1], "STALE_ROW").toMatchObject({
    content: stale.content,
    toolCalls: [],
  });
});

test("#6832 deltas of two turns in one frame stay with their turns", () => {
  const h = leftMidReply();
  h.socket.deliver(sailRequest);
  const turn = turnFrames(h, h.socket);
  turn.frame("two", deferredResult);
  const frames: (() => void)[] = [];
  const raf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
  Object.defineProperty(globalThis, "requestAnimationFrame", {
    configurable: true,
    writable: true,
    value: (callback: () => void) => frames.push(callback),
  });
  try {
    turn.frame("one", { type: "text_delta", text: "ca." });
    turn.frame("two", { type: "text_delta", text: "I will wait." });
    h.root.connection.flushChatDeltas();
  } finally {
    if (raf) Object.defineProperty(globalThis, "requestAnimationFrame", raf);
    else Reflect.deleteProperty(globalThis, "requestAnimationFrame");
  }
  expect(turn.replies(), "OWN_TEXT").toEqual(["one Ithaca.", "two I will wait. {sail} lost 1"]);
});

const succeeded = {
  type: "result",
  outcome: "success",
  isError: false,
  durationMs: 0,
  numTurns: 1,
};

for (const kind of KINDS)
  for (const saved of [false, true])
    for (const early of [false, true])
      for (const fails of [false, true])
        test(`#6832 a sent reply without text yet takes its own turn's waiting ${kind}, prompt saved=${saved}, request first=${early}, fails=${fails}`, () => {
          const h = replayingCards();
          h.history(EARLIER);
          h.chat().addUserMessage(h.sessionId, "Set sail", "typed", undefined, { requestId: "r2" });
          h.chat().startAssistantMessage(h.sessionId, undefined, "r2");
          h.status("two");
          const reply = h.buffer().messages[3]!;
          const request = { ...requestFrame(kind, "sail", "two"), awaiting: true };
          let { socket } = h;
          for (let i = 0; i < 2; i++) {
            socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
            if (early) socket.deliver(request);
            const rows = saved ? [...EARLIER, sailPrompt] : EARLIER;
            for (const data of replyTo(socket.resumes().at(-1)!, rows)) socket.raw(data);
            socket.deliver(request);
            socket.deliver({ type: "status", sessionId: "s1", turnId: "two", status: "thinking" });
            expect(turnFrames(h, socket).replies(), "ONE_REPLY").toEqual([
              "one Ithaca.",
              "two {sail}",
            ]);
          }
          const turn = turnFrames(h, socket);
          turn.say("two", "I will wait.");
          turn.call("two", "oars", "Stowed");
          expect(h.buffer().messages.map((m) => m.role)).toEqual([
            "user",
            "assistant",
            "user",
            "assistant",
          ]);
          expect(h.buffer().messages[3], "SAME_ROW").toMatchObject({
            id: reply.id,
            requestId: "r2",
          });
          if (fails) turn.fail("two");
          else turn.frame("two", succeeded);
          expect(turn.replies(), "OWN_FRAMES").toEqual([
            "one Ithaca.",
            `two I will wait. ${OARS} {sail}${fails ? " failed retry two 7" : ""}`,
          ]);
          expect(h.cards(), "STILL_AWAITING").toMatchObject([{ turnId: "two", awaiting: true }]);
        });

test("#6832 a running status leaves an older turn's waiting question its own row", () => {
  const h = replayingCards();
  h.history(EARLIER);
  h.socket.deliver({ ...requestFrame("ask_user", "sail", "zero"), awaiting: true });
  h.chat().addUserMessage(h.sessionId, "Set sail");
  h.chat().startAssistantMessage(h.sessionId);
  h.status("two");
  const turn = turnFrames(h, h.socket);
  turn.say("two", "Rowing");
  expect(turn.replies(), "OWN_ROWS").toEqual(["one Ithaca.", "zero {sail}", "two Rowing"]);
});

/** A saved call to Write `id`.md, as `turnFrames` draws it. */
const savedCall = (id: string, output?: string, isError = false) => ({
  id,
  name: "Write",
  input: { file_path: `${id}.md` },
  ...(output === undefined ? {} : { output, isError }),
});
const step = (content: string, calls: ReturnType<typeof savedCall>[], turnId?: string) => ({
  ...answer(content, turnId),
  toolCalls: calls,
});
const STOWED = savedCall("oars", "Stowed");

/** The page joins between two saved steps, so the approval gets a shell. */
function settledShell(approved: boolean, before = [STOWED]) {
  const h = replayingCards();
  h.history([...EARLIER, sailPrompt, step("Oars first.", before)]);
  h.socket.deliver({
    type: "tool_approval_request",
    sessionId: "s1",
    turnId: "two",
    toolUseId: "wax",
    toolName: "Write",
    input: { file_path: "wax.md" },
  });
  h.status("two");
  const turn = turnFrames(h, h.socket);
  const output = approved ? "Waxed" : "Denied by the captain";
  turn.frame("two", { type: "tool_result", toolUseId: "wax", output, isError: !approved });
  turn.frame("two", succeeded);
  h.status("two", "idle");
  h.chat().addUserMessage(h.sessionId, "And then?", "typed", undefined, { requestId: "r3" });
  h.chat().startAssistantMessage(h.sessionId, undefined, "r3");
  h.status("three");
  const resume = (rows: SessionHistoryMessage[]) => {
    const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
    for (const data of replyTo(socket.resumes().at(-1)!, rows)) socket.raw(data);
    socket.deliver({ type: "status", sessionId: "s1", turnId: "three", status: "thinking" });
    return turnFrames(h, socket);
  };
  return { h, resume, wax: savedCall("wax", output, !approved) };
}
const drawnCalls = (h: ReturnType<typeof replayingCards>, id: string) =>
  h.buffer().messages.flatMap((m) => m.toolCalls.filter((t) => t.id === id));

for (const approved of [true, false])
  for (const saved of [false, true])
    for (const named of [false, true])
      for (const split of [false, true])
        test(`#6832 a settled approval is drawn once while a follow-up runs, approved=${approved}, follow-up saved=${saved}, named=${named}, own step=${split}`, () => {
          const { h, resume, wax } = settledShell(approved);
          const turnId = named ? "two" : undefined;
          const reply = split
            ? [step("Oars first.", [STOWED]), step("", [wax], turnId)]
            : [step("Oars first.", [STOWED, wax], turnId)];
          const rows = [...EARLIER, sailPrompt, ...reply, ...(saved ? [user("And then?")] : [])];
          const drawn = h.buffer().messages[3]!.id;
          for (let i = 0; i < 2; i++) {
            const turn = resume(rows);
            expect(drawnCalls(h, "wax"), "ONE_CARD").toHaveLength(1);
            expect(h.buffer().messages[3]!.id, "SAME_ROW").toBe(drawn);
            expect(drawnCalls(h, "wax")[0]).toMatchObject({
              output: wax.output,
              isError: !approved,
            });
            expect(h.buffer().messages.at(-2), "FOLLOW_UP").toMatchObject({ content: "And then?" });
            expect(h.buffer().messages.at(-1), "RUNNING").toMatchObject({
              isStreaming: true,
              toolCalls: [],
            });
            turn.say("three", "Row. ");
          }
          expect(h.buffer().messages.at(-1)!.content).toBe("Row. Row. ");
        });

for (const [name, calls] of [
  ["not saved yet", [STOWED]],
  ["saved with other input", [STOWED, { ...savedCall("wax", "Waxed"), input: { file_path: "x" } }]],
] as const)
  test(`#6832 a settled approval ${name} keeps its card beside a follow-up`, () => {
    const { h, resume } = settledShell(true);
    resume([...EARLIER, sailPrompt, step("Oars first.", [...calls])]);
    expect(
      drawnCalls(h, "wax").filter((t) => t.input.file_path === "wax.md"),
      "KEPT",
    ).toHaveLength(1);
  });

test("#6832 a settled approval is not an earlier call saved under its ID", () => {
  const before = [STOWED, savedCall("wax", "Waxed yesterday")];
  const { h, resume } = settledShell(true, before);
  resume([...EARLIER, sailPrompt, step("Oars first.", before)]);
  expect(
    drawnCalls(h, "wax").map((t) => t.output),
    "BOTH_CALLS",
  ).toEqual(["Waxed yesterday", "Waxed"]);
});

test("#6832 a settled approval stays when the step below an earlier call with its ID is saved", () => {
  const h = replayingCards();
  const before = [STOWED, savedCall("wax", "Waxed yesterday")];
  const rows = [...EARLIER, sailPrompt, step("Oars first.", before)];
  h.history(rows);
  h.status("two");
  h.socket.deliver({
    type: "tool_approval_request",
    sessionId: "s1",
    turnId: "two",
    toolUseId: "wax",
    toolName: "Write",
    input: { file_path: "wax.md" },
  });
  const turn = turnFrames(h, h.socket);
  turn.frame("two", { type: "tool_result", toolUseId: "wax", output: "Waxed", isError: false });
  turn.say("two", "Row. ");
  const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
  for (const data of replyTo(socket.resumes().at(-1)!, [...rows, step("Mast. ", [])]))
    socket.raw(data);
  expect(
    drawnCalls(h, "wax").map((t) => t.output),
    "BOTH_CALLS",
  ).toEqual(["Waxed yesterday", "Waxed"]);
});

test("#6832 a running status never moves a request to a reply that has a turn", () => {
  const h = replayingCards();
  h.history([...EARLIER, sailPrompt]);
  h.socket.deliver({ ...sailRequest, awaiting: true });
  h.chat().startAssistantMessage(h.sessionId, "three");
  const rows = h.buffer().messages;
  h.chat().joinRunningReply(h.sessionId, "two");
  expect(h.buffer().messages, "NAMED_REPLY").toBe(rows);
});

const WAITED = "I will wait. ";
/** The page sent "Set sail" and left before the host named its turn. That turn
 * asked, deferred its question and ended. The host sends the question again
 * before the history it belongs to. */
function endedWhileAway(kind: Kind, greeting: "idle" | "other") {
  const h = replayingCards();
  h.history(EARLIER);
  h.status("one", "idle");
  const send = (text: string) => {
    h.chat().addUserMessage(h.sessionId, text);
    h.chat().startAssistantMessage(h.sessionId);
  };
  send("Set sail");
  const waiting = { ...requestFrame(kind, "sail", "two"), awaiting: true };
  const tool = { ...sailTool, name: TOOL[kind], input: INPUT[kind] };
  const call = { ...tool, output: JSON.stringify(ASK_DEFERRED_PAYLOAD), isError: false };
  const ended = { ...answer(WAITED, "two"), toolCalls: [call] };
  const resume = (rows: SessionHistoryMessage[], running?: string, chunk = rows.length) => {
    const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
    if (greeting === "idle") socket.deliver({ type: "status", status: "idle" });
    else {
      const other = { sessionId: "s9", turnId: "nine" };
      socket.deliver({ type: "session_info", isNew: false, ...other });
      socket.deliver({ type: "status", status: "thinking", ...other });
    }
    socket.deliver(waiting);
    for (const raw of replyTo(socket.resumes().at(-1)!, rows)) {
      const frame = JSON.parse(raw) as ServerSessionHistory;
      const { messages } = frame;
      socket.deliver({ ...frame, messages: messages.slice(0, chunk), done: chunk >= rows.length });
      if (chunk < rows.length)
        socket.deliver({ ...frame, messages: messages.slice(chunk), append: true });
    }
    socket.deliver(waiting);
    const status = running ? { turnId: running, status: "thinking" } : { status: "idle" };
    socket.deliver({ type: "status", sessionId: h.sessionId, ...status });
    return socket;
  };
  /** Every row after the earlier exchange, a running one with "...". */
  const drawn = () =>
    h
      .buffer()
      .messages.slice(2)
      .map(
        (m) =>
          `${m.role === "user" ? "> " : ""}${m.content}${(m.askUserExchanges ?? []).map((e) => `{${e.requestId}:${e.turnId}}`).join()}${m.isStreaming ? "..." : ""}`,
      );
  return { h, send, resume, ended, drawn };
}

const steps = (ended: SessionHistoryMessage) => [answer("Oars. "), ended];
for (const kind of KINDS)
  for (const greeting of ["idle", "other"] as const)
    for (const [name, first, saved, want] of [
      ["its reply", (e) => [e], (e) => [e], [`${WAITED}{sail:two}`]],
      ["its reply in steps", steps, steps, ["Oars. ", `${WAITED}{sail:two}`]],
      ["only its prompt", () => [], (e) => [e], ["{sail:two}"]],
    ] as [
      string,
      (ended: SessionHistoryMessage) => SessionHistoryMessage[],
      (ended: SessionHistoryMessage) => SessionHistoryMessage[],
      string[],
    ][])
      test(`#6832 ${kind} of a turn that ended while the page was away has one reply, ${greeting}, saved ${name}`, () => {
        const { h, send, resume, ended, drawn } = endedWhileAway(kind, greeting);
        const rows = [...EARLIER, sailPrompt];
        resume([...rows, ...first(ended)]);
        expect(drawn(), "ONE_REPLY").toEqual(["> Set sail", ...want]);
        expect(h.buffer().isStreaming, "NOTHING_RUNS").toBe(false);
        rows.push(...saved(ended));
        const reply = saved(ended).length > 1 ? want : [`${WAITED}{sail:two}`];
        // The same words again are another prompt.
        send("Set sail");
        h.status("three");
        const again = user("Set sail");
        for (let i = 0; i < 2; i++) {
          resume([...rows, again], "three");
          expect(drawn().slice(0, reply.length + 2), "PROMPT_ONCE").toEqual([
            "> Set sail",
            ...reply,
            "> Set sail",
          ]);
          expect(
            drawn().filter((row) => row.startsWith(">")),
            "TWO_PROMPTS",
          ).toHaveLength(2);
        }
        resume([...rows, again, answer("Done.", "three")]);
        expect(drawn(), "BOTH_TURNS").toEqual(["> Set sail", ...reply, "> Set sail", "Done."]);
        expect(h.buffer().askUser, "STILL_OPEN").toMatchObject({
          requestId: "sail",
          turnId: "two",
        });
      });

test("#6832 a question before its history keeps what the page drew of its reply", () => {
  const { h, resume, ended, drawn } = endedWhileAway("ask_user", "idle");
  const turn = turnFrames(h, h.socket);
  turn.say("two", "I will ");
  const id = h.buffer().messages.at(-1)!.id;
  resume([...EARLIER, sailPrompt, ended], undefined, 3);
  expect(drawn(), "ONE_REPLY").toEqual(["> Set sail", `${WAITED}{sail:two}`]);
  expect(h.buffer().messages.at(-1)!.id, "SAME_ROW").toBe(id);
});

test("#6832 a question before its history keeps its draft and is answered on its own turn", async () => {
  const { h, resume, ended } = endedWhileAway("ask_user", "idle");
  resume([...EARLIER, sailPrompt]);
  const draft = draftOwner(h.cards()[0]!);
  const socket = resume([...EARLIER, sailPrompt, ended]);
  expect(draftOwner(h.cards()[0]!), "SAME_DRAFT").toBe(draft);
  expect(await h.submit(), "ANSWERABLE").toBe("admitted");
  const sent = socket.sent.map((raw) => JSON.parse(raw) as { type: string });
  expect(
    sent.filter((frame) => frame.type === "ask_user_response"),
    "OWN_TURN",
  ).toMatchObject([{ requestId: "sail", turnId: "two" }]);
});

test("#6832 a later turn that runs after a joined reply gets a row of its own", () => {
  const { h, resume, ended } = endedWhileAway("ask_user", "idle");
  const socket = resume([...EARLIER, sailPrompt, ended], "three");
  const turn = turnFrames(h, socket);
  turn.say("three", "Oars");
  turn.frame("three", succeeded);
  turn.frame("three", { type: "status", status: "idle" });
  expect(turn.replies(), "OWN_ROW").toEqual([
    "one Ithaca.",
    expect.stringMatching(/^two I will wait\. .*\{sail\}$/),
    "three Oars",
  ]);
  expect(
    h.buffer().messages.some((m) => m.isStreaming),
    "ALL_ENDED",
  ).toBe(false);
});

for (const sent of [true, false])
  test(`#6832 an idle status joins a question that came after its history with its empty reply, prompt drawn=${sent}`, () => {
    const h = replayingCards();
    h.history(EARLIER);
    if (sent) h.chat().addUserMessage(h.sessionId, "Set sail");
    h.chat().startAssistantMessage(h.sessionId);
    h.socket.deliver({ ...sailRequest, awaiting: true });
    const rows = () =>
      h.buffer().messages.map((m) => (m.askUserExchanges?.length ? "card" : m.content));
    const prompt = sent ? ["Set sail"] : [];
    expect(rows(), "ASKED_ABOVE").toEqual(["Where?", "Ithaca.", "card", ...prompt, ""]);
    h.socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    expect(rows(), "ONE_REPLY").toEqual(["Where?", "Ithaca.", ...prompt, "card"]);
  });

test("#6832 an idle status leaves a question that is not the empty reply's in its own row", () => {
  const h = replayingCards();
  const waiting = { ...sailRequest, awaiting: true };
  const rows = () => h.buffer().messages;
  const settle = () => h.socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
  // It stands right below the prompt it answers.
  h.history([...EARLIER, sailPrompt]);
  h.socket.deliver(waiting);
  h.chat().addUserMessage(h.sessionId, "And then?");
  h.chat().startAssistantMessage(h.sessionId);
  settle();
  expect(
    rows().map((m) => (m.askUserExchanges?.length ? "card" : m.content)),
    "OTHER_PROMPT",
  ).toEqual(["Where?", "Ithaca.", "Set sail", "card", "And then?", ""]);
});

for (const [name, change] of [
  ["has drawn text", (h) => h.chat().appendText(h.sessionId, "Oars")],
  ["has a turn", (h) => h.chat().stampTurn(h.sessionId, "three")],
  [
    "stands on a page that starts later",
    (h) =>
      h.root.stores.chat.setState(({ buffers }) => ({
        buffers: {
          ...buffers,
          s1: {
            ...buffers.s1!,
            historyPage: { startIndex: 4, totalMessages: 7, rangeDigest: "sails" },
          },
        },
      })),
  ],
] as [string, (h: ReturnType<typeof replayingCards>) => void][])
  test(`#6832 an idle status leaves a question beside a reply that ${name}`, () => {
    const h = replayingCards();
    h.history([...EARLIER, sailPrompt]);
    h.chat().startAssistantMessage(h.sessionId);
    h.socket.deliver({ ...sailRequest, awaiting: true });
    change(h);
    h.socket.deliver({ type: "status", sessionId: "s1", status: "idle" });
    expect(
      h.buffer().messages.filter((m) => m.role === "assistant" && m.askUserExchanges?.length),
      "OWN_ROW",
    ).toMatchObject([{ turnShell: true, turnId: "two" }]);
    expect(h.buffer().messages, "BOTH_ROWS").toHaveLength(5);
  });

test("#6832 an idle status of another turn leaves a waiting question alone", () => {
  const h = replayingCards();
  h.history([...EARLIER, sailPrompt]);
  h.chat().startAssistantMessage(h.sessionId);
  h.socket.deliver({ ...sailRequest, awaiting: true });
  h.status("three", "cancelled");
  expect(h.buffer().messages, "BOTH_ROWS").toHaveLength(5);
});

test("#6832 a settled approval is not another turn's saved call", () => {
  const { h, resume, wax } = settledShell(true);
  resume([...EARLIER, sailPrompt, step("Oars first.", [STOWED, wax], "other")]);
  expect(drawnCalls(h, "wax"), "BOTH_TURNS").toHaveLength(2);
});

test("#6832 a later call in a question's row is drawn once when its step is saved", () => {
  const h = replayingCards();
  const rows = [...EARLIER, sailPrompt, step("Oars first.", [STOWED])];
  h.history(rows);
  h.socket.deliver({ ...sailRequest, awaiting: true });
  h.status("two");
  turnFrames(h, h.socket).call("two", "wax", "Waxed");
  h.socket.deliver({ sessionId: "s1", turnId: "two", ...succeeded });
  h.status("two", "idle");
  h.chat().addUserMessage(h.sessionId, "And then?");
  h.chat().startAssistantMessage(h.sessionId);
  h.status("three");
  const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
  const saved = [...rows.slice(0, 3), step("Oars first.", [STOWED, savedCall("wax", "Waxed")])];
  for (const data of replyTo(socket.resumes().at(-1)!, saved)) socket.raw(data);
  socket.deliver({ ...sailRequest, awaiting: true });
  socket.deliver({ type: "status", sessionId: "s1", turnId: "three", status: "thinking" });
  expect(drawnCalls(h, "wax"), "ONE_CALL").toHaveLength(1);
  expect(h.cards(), "ONE_QUESTION").toHaveLength(1);
});

for (const [name, before, after, first, latest, rest, named] of [
  // The page came back after the reply began, and never saw its start.
  ["start", "Wax. ", "Rope. Mast. ", "Oars. Wax. Rope. ", "Mast. ", "Mast. "],
  // It was away in the middle of the reply.
  ["middle", "Oars. ", "Mast. ", "Oars. Wax. Rope. ", "Mast. ", "Mast. "],
  ["middle, still growing", "Oars. ", "Mast. Row. ", "Oars. Wax. ", "Mast. ", "Mast. Row. "],
  // All it drew is saved, and it never saw the step after.
  ["later step", "Wax. ", "", "Oars. Wax. ", "Mast. ", "Mast. ", "two"],
  // The saved steps are all text it missed. What it drew is not saved yet.
  ["nothing repeated", "Hull. ", "Row. ", "Oars. Wax. ", "Mast. ", "Mast. Hull. Row. "],
] as const)
  test(`#6832 a running reply that missed text repeats none of its saved steps: ${name}`, () => {
    const h = replayingCards();
    const rows = [...EARLIER, sailPrompt];
    h.history(rows);
    h.chat().startAssistantMessage(h.sessionId);
    h.status("two");
    const turn = turnFrames(h, h.socket);
    turn.say("two", before);
    turn.call("two", "oars", "Stowed");
    if (after) turn.say("two", after);
    const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
    const saved = [
      ...rows,
      step(first, [STOWED]),
      step(latest, [savedCall("wax", "Waxed")], named),
    ];
    for (const data of replyTo(socket.resumes().at(-1)!, saved)) socket.raw(data);
    socket.deliver({ type: "status", sessionId: "s1", turnId: "two", status: "thinking" });
    expect(
      h
        .buffer()
        .messages.slice(3)
        .map((m) => m.content),
      "TEXT_ONCE",
    ).toEqual([first, rest]);
    expect(drawnCalls(h, "oars"), "CALL_ONCE").toHaveLength(1);
  });

const ELIDED = "x".repeat(300);
/** `drawn` lists the text and calls the page saw. A call starts with `#`. */
const missedText: [
  name: string,
  drawn: string[],
  saved: [text: string, ...calls: string[]][],
  want: string[],
  options?: { first?: [string, ...string[]][]; ended?: boolean; thinking?: boolean },
][] = [
  [
    "an ended reply keeps its last step",
    ["Oars. ", "#a", "Mast. ", "#b"],
    [["Oars. Wax. ", "a"], ["Rope. Mast. ", "b"], ["Row home. "]],
    ["Oars. Wax. #a", "Rope. Mast. #b", "Row home. "],
    { ended: true },
  ],
  [
    "an ended reply it drew across two steps",
    ["Oars. ", "Mast. "],
    [["Oars. Wax. ", "a"], ["Rope. Mast. "]],
    ["Oars. Wax. #a", "Rope. Mast. "],
    { ended: true },
  ],
  [
    "a running reply after a step without text",
    ["#a", "Oars. ", "Row. "],
    [["", "a"], ["Oars. Wax. "]],
    ["#a", "Oars. Wax. Row. "],
  ],
  [
    "words that a saved step also has",
    ["Oars. ", "the mast is up. "],
    [["Oars. Wax the rope. ", "a"], ["Row past the rocks. "]],
    ["Oars. Wax the rope. #a", "Row past the rocks. the mast is up. "],
  ],
  [
    "a long piece from the middle of a step",
    ["Stow the last rope below. ", "Row north. "],
    [["Wax it. Stow the last rope below. Then rest. ", "a"], ["Wake the crew. "]],
    ["Wax it. Stow the last rope below. Then rest. #a", "Wake the crew. Row north. "],
  ],
  [
    "a piece that goes on past the saved text",
    ["Oars. ", "Wake the crew. Row north. "],
    [["Oars. Wax. ", "a"], ["Wake the crew. "]],
    ["Oars. Wax. #a", "Wake the crew. Row north. "],
  ],
  [
    "a clipped block in an earlier step",
    [`Oars. ${ELIDED}`, "#a", "Wax. ", "Row. "],
    [["Oars. \n…[300 chars elided]", "a"], ["Wax. "]],
    ["Oars. \n…[300 chars elided]#a", "Wax. Row. "],
  ],
  [
    "a clipped block in the last step",
    ["Wax. ", "#a", `Oars. ${ELIDED}`, "Row. "],
    [["Wax. ", "a"], ["Oars. \n…[300 chars elided]"]],
    ["Wax. #a", `Oars. ${ELIDED}Row. `],
  ],
  [
    "a step drawn before the row, and grown since",
    ["Wax. ", "Rope. "],
    [["Oars. Wax. ", "a", "b"], ["Rope. Mast. "]],
    ["Oars. Wax. #a#b", "Rope. Mast. "],
    { first: [["Oars. ", "a"]] },
  ],
  [
    "a call in a step drawn before the row, and grown since",
    ["#b", "Rope. "],
    [["Oars. ", "a", "b"], ["Rope. Mast. "]],
    ["Oars. #a#b", "Rope. Mast. "],
    { first: [["Oars. ", "a"]] },
  ],
  [
    "a call it missed, before one not saved yet",
    ["Oars. ", "#c", "Row. "],
    [
      ["Oars. ", "a"],
      ["Wax. ", "b"],
    ],
    ["Oars. #a", "Wax. Row. #b#c"],
  ],
  [
    "a call saved before in a step drawn above",
    ["Row. "],
    [["Row. ", "a"], ["Mast. "]],
    ["Row. #a", "Mast. Row. "],
    { first: [["Row. ", "a"]] },
  ],
  [
    "one step that grew below a step drawn above",
    ["Wax. ", "Row. "],
    [["Oars. ", "a"], ["Wax. Rope. "]],
    ["Oars. #a", "Wax. Rope. Row. "],
    { first: [["Oars. ", "a"]] },
  ],
  ["a very short step", ["#a", "Ay. Row. "], [["", "a"], ["Ay."]], ["#a", "Ay. Row. "]],
  [
    "one letter that the saved text ends with",
    ["Oars. ", "now rest. "],
    [["Oars. Wax. ", "a"], ["Row on"]],
    ["Oars. Wax. #a", "Row onnow rest. "],
  ],
  [
    "a clipped block it saw only the start of",
    ["Wax. ", "#a", "Oars. "],
    [["Wax. ", "a"], ["Oars. \n…[300 chars elided]"]],
    ["Wax. #a", "Oars. \n…[300 chars elided]"],
  ],
  [
    "thinking",
    ["Oars. ", "Mast. Row. "],
    [["Oars. Wax. ", "a"], ["Mast. "]],
    ["Oars. Wax. #a", "Mast. Row. "],
    { thinking: true },
  ],
];
for (const [name, drawn, saved, want, { first = [], ended, thinking } = {}] of missedText)
  test(`#6832 text missed while the page was away repeats and hides nothing saved: ${name}`, () => {
    const h = replayingCards();
    const rows = [...EARLIER, sailPrompt];
    const steps = (list: [string, ...string[]][], turnId?: string) =>
      list.map(([text, ...ids], i) => ({
        ...step(
          thinking ? "" : text,
          ids.map((id) => savedCall(id, "Done")),
          i === list.length - 1 ? turnId : undefined,
        ),
        ...(thinking ? { thinking: text } : {}),
      }));
    h.history([...rows, ...steps(first)]);
    if (!first.length) h.chat().startAssistantMessage(h.sessionId);
    h.status("two");
    const turn = turnFrames(h, h.socket);
    for (const event of drawn)
      if (event.startsWith("#")) turn.call("two", event.slice(1), "Done");
      else turn.say("two", event, thinking ? "thinking_delta" : undefined);
    const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
    const replay = [...rows, ...steps(saved, ended ? "two" : undefined)];
    for (const data of replyTo(socket.resumes().at(-1)!, replay)) socket.raw(data);
    socket.deliver({
      type: "status",
      sessionId: "s1",
      turnId: "two",
      status: ended ? "idle" : "thinking",
    });
    expect(
      h
        .buffer()
        .messages.slice(3)
        .map(
          (m) =>
            (thinking ? (m.thinking ?? "") : m.content) +
            m.toolCalls.map((t) => `#${t.id}`).join(""),
        ),
      "SAVED_ONCE",
    ).toEqual(want);
  });

test("#6832 a running reply never takes the text of another prompt's reply", () => {
  const h = replayingCards();
  h.history([...EARLIER, sailPrompt]);
  h.chat().startAssistantMessage(h.sessionId);
  const turn = turnFrames(h, h.socket);
  turn.say("two", "Hull. ");
  const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
  const saved = [...EARLIER, user("Who rows?"), step("Oars. ", [STOWED]), step("Wax. ", [])];
  for (const data of replyTo(socket.resumes().at(-1)!, saved)) socket.raw(data);
  expect(
    h.buffer().messages.filter((m) => m.content.includes("Wax. ") && m.content !== "Wax. "),
    "OTHER_REPLY",
  ).toEqual([]);
});

for (const kind of ["question", "approval"] as const)
  test(`#6832 another client's ${kind} stays with its turn when this page's message is queued`, () => {
    const h = replayingCards();
    h.history([...EARLIER, sailPrompt]);
    h.socket.deliver(
      kind === "question"
        ? sailRequest
        : {
            type: "tool_approval_request",
            sessionId: "s1",
            turnId: "two",
            toolUseId: "wax",
            toolName: "Write",
            input: { file_path: "wax.md" },
          },
    );
    // This page sends before it hears that the other client's turn runs.
    h.chat().addUserMessage(h.sessionId, "And then?", "typed", undefined, { requestId: "mine" });
    h.chat().startAssistantMessage(h.sessionId, undefined, "mine");
    h.status("two");
    const entry = { id: "f1", requestId: "mine", text: "And then?", source: "typed", queuedAt: 1 };
    h.socket.deliver({ type: "session_queue", sessionId: "s1", followUps: [entry] });
    turnFrames(h, h.socket).say("two", "Oars.");
    const rows = h.buffer().messages.slice(2);
    expect(
      rows.map((m) => [m.role, m.content]),
      "QUEUED_MESSAGE_LEFT",
    ).toEqual([
      ["user", "Set sail"],
      ["assistant", "Oars."],
    ]);
    expect(rows[1]!.turnId, "OWN_TURN").toBe("two");
    expect((kind === "question" ? h.cards() : h.approvals()).length, "ONE_CARD").toBe(1);
  });

for (const named of [true, false])
  test(`#6832 a prompt saved in other words still takes its reply, named=${named}`, () => {
    const h = replayingCards();
    h.history([...EARLIER, sailPrompt]);
    h.chat().startAssistantMessage(h.sessionId);
    turnFrames(h, h.socket).say("two", named ? "Hull. " : "Oars. Hull. ");
    const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
    const steps = [step("Oars. ", [STOWED]), step("Wax. ", [], named ? "two" : undefined)];
    for (const data of replyTo(socket.resumes().at(-1)!, [...EARLIER, user("Set sail."), ...steps]))
      socket.raw(data);
    expect(
      h
        .buffer()
        .messages.slice(3)
        .map((m) => m.content),
      "REWORDED_PROMPT",
    ).toEqual(["Oars. ", "Wax. Hull. "]);
  });

test("#6832 a reply without a prompt never takes the text saved after another turn", () => {
  const h = replayingCards();
  h.history([...EARLIER]);
  h.chat().startAssistantMessage(h.sessionId);
  turnFrames(h, h.socket).say("two", "Hull. ");
  const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
  for (const data of replyTo(socket.resumes().at(-1)!, [...EARLIER, step("Oars. ", [])]))
    socket.raw(data);
  expect(h.buffer().messages.at(-1)!.content, "NO_PROMPT").toBe("Oars. ");
});

test("#6832 a call without a place in the text survives a later step", () => {
  const h = replayingCards();
  const rows = [...EARLIER, sailPrompt];
  h.history(rows);
  h.chat().startAssistantMessage(h.sessionId);
  turnFrames(h, h.socket).say("two", "Oars. ");
  const first = {
    ...step("Oars. Wax. ", [STOWED]),
    parts: [{ kind: "text", text: "Oars. Wax. " }],
  };
  for (const steps of [[first], [step("Oars. Wax. ", []), step("Rope. ", [])]]) {
    const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
    for (const data of replyTo(socket.resumes().at(-1)!, [
      ...rows,
      ...steps,
    ] as SessionHistoryMessage[]))
      socket.raw(data);
  }
  expect(drawnCalls(h, "oars"), "CALL_KEPT").toHaveLength(1);
});

/** What the page shows below `EARLIER`: each prompt, and each reply's text,
 * calls and questions. */
const drawnRows = (h: ReturnType<typeof replayingCards>) =>
  h
    .buffer()
    .messages.slice(2)
    .map((m) =>
      [
        m.content,
        ...m.toolCalls.map((t) => `[${t.id}]`),
        ...(m.askUserExchanges ?? []).map((e) => `{${e.requestId}}`),
      ].join(""),
    );
/** The page comes back: history, the requests that wait, then the status. */
function comeBack(
  h: ReturnType<typeof replayingCards>,
  rows: SessionHistoryMessage[],
  frames: object[] = [],
  greeting: object[] = [],
) {
  const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
  for (const frame of greeting) socket.deliver(frame);
  for (const data of replyTo(socket.resumes().at(-1)!, rows)) socket.raw(data);
  for (const frame of frames) socket.deliver(frame);
  return turnFrames(h, socket);
}
const status = (turnId: string | undefined, value: string) => ({
  type: "status",
  sessionId: "s1",
  status: value,
  ...(turnId ? { turnId } : {}),
});

/** Turn "two" says "Oars. ", makes a call, and says "Mast. ". The host saves
 * two steps. The page drew one reply. */
function severalSteps(ended = true) {
  const h = replayingCards();
  h.history([...EARLIER, sailPrompt]);
  h.chat().startAssistantMessage(h.sessionId);
  h.status("two");
  const turn = turnFrames(h, h.socket);
  turn.say("two", "Oars. ");
  turn.call("two", "oars", "Stowed");
  turn.say("two", "Mast. ");
  if (ended) turn.frame("two", { ...succeeded });
  return { h, turn };
}
const TWO_STEPS = [...EARLIER, sailPrompt, step("Oars. ", [STOWED]), step("Mast. ", [], "two")];
const TWO_DRAWN = ["Set sail", "Oars. [oars]", "Mast. "];

for (const [name, frames] of [
  ["nothing runs", [status(undefined, "idle")]],
  ["a later turn runs", [status("three", "thinking")]],
] as [string, object[]][])
  test(`#6832 an ended reply is drawn once in the steps history saved, ${name}`, () => {
    const { h } = severalSteps();
    for (const again of [1, 2]) {
      comeBack(h, TWO_STEPS, frames);
      expect(drawnRows(h).slice(0, 3), `STEPS_ONCE ${again}`).toEqual(TWO_DRAWN);
    }
  });

test("#6832 a reply saved in several steps leaves the next turn's prompt and live text alone", () => {
  const { h, turn } = severalSteps();
  h.chat().addUserMessage(h.sessionId, "And then?");
  h.chat().startAssistantMessage(h.sessionId);
  comeBack(h, TWO_STEPS, [status("three", "thinking")]).say("three", "Hull. ");
  expect(drawnRows(h), "NEXT_PROMPT").toEqual([...TWO_DRAWN, "And then?", "Hull. "]);
  comeBack(h, [...TWO_STEPS, user("And then?")], [status("three", "thinking")]);
  expect(drawnRows(h), "NEXT_TEXT").toEqual([...TWO_DRAWN, "And then?", "Hull. "]);
  expect(turn).toBeDefined();
});

test("#6832 a question keeps its draft when its row and the text below it become one", () => {
  const h = replayingCards();
  const rows = [...EARLIER, sailPrompt];
  h.history([...rows, { ...answer("Oars. "), toolCalls: [sailTool] }]);
  h.socket.deliver(sailRequest);
  h.status("two");
  const draft = draftOwner(h.buffer().askUser!);
  const turn = turnFrames(h, h.socket);
  turn.frame("two", deferredResult);
  turn.say("two", "Mast. ");
  turn.frame("two", { ...succeeded });
  const saved = { ...answer("Oars. Mast. ", "two"), toolCalls: [deferredSail] };
  const waiting = { ...sailRequest, awaiting: true };
  comeBack(h, [...rows, saved, user("And then?")], [waiting, status("three", "thinking")]);
  expect(drawnRows(h), "FOLDED").toEqual(["Set sail", "Oars. Mast. [sail]{sail}", "And then?"]);
  expect(draftOwner(h.cards()[0]!), "FOLDED_DRAFT").toBe(draft);
});

test("#6832 an ended reply whose rows repeat each other keeps all its saved text", () => {
  const h = replayingCards();
  const rows = [...EARLIER, sailPrompt];
  h.history([...rows, step("", [STOWED])]);
  h.status("two");
  const turn = turnFrames(h, h.socket);
  turn.say("two", "Oars. ");
  turn.call("two", "wax", "Waxed");
  turn.say("two", "Row. ");
  const calls = [STOWED, savedCall("wax", "Waxed")];
  comeBack(h, [...rows, step("Oars. ", calls)], [status("two", "thinking")]);
  const whole = "Oars. Row. Mast. ";
  comeBack(h, [...rows, step(whole, calls, "two")], [status(undefined, "idle")]);
  expect(drawnRows(h), "ALL_SAVED").toEqual(["Set sail", `${whole}[oars][wax]`]);
});

test("#6832 a question whose turn the host stopped is not opened again by its saved call", () => {
  const h = replayingCards();
  const rows = [...EARLIER, sailPrompt, { ...answer("Oars. "), toolCalls: [sailTool] }];
  h.history(rows);
  h.socket.deliver(sailRequest);
  h.status("two");
  h.chat().endTurnQuestions(h.sessionId, "two", "timeout");
  comeBack(h, rows, [status("three", "thinking")]);
  expect(h.cards(), "HOST_ENDED").toMatchObject([{ terminal: true, endedBy: "timeout" }]);
});

test("#6832 steps the page already drew keep their rows when the turn ends", () => {
  const h = replayingCards();
  const rows = [...EARLIER, sailPrompt, step("Oars. ", [STOWED])];
  h.history(rows);
  h.status("two");
  const turn = turnFrames(h, h.socket);
  turn.say("two", "Mast. ");
  turn.call("two", "wax", "Waxed");
  turn.say("two", "Row. ");
  turn.frame("two", { ...succeeded });
  const drawn = h.buffer().messages.map((m) => m.id);
  const saved = [step("Mast. ", [savedCall("wax", "Waxed")]), step("Row. ", [], "two")];
  comeBack(h, [...rows, ...saved, user("And then?")], [status("three", "thinking")]);
  expect(drawnRows(h), "STEPS_BELOW").toEqual([
    "Set sail",
    "Oars. [oars]",
    "Mast. [wax]",
    "Row. ",
    "And then?",
  ]);
  const ids = h.buffer().messages.map((m) => m.id);
  expect(ids[3], "DRAWN_STEP").toBe(drawn[3]!);
  expect(ids[5], "DRAWN_END").toBe(drawn[4]!);
});

test("#6832 a turn without a prompt takes no rows of the turn above it", () => {
  const { h } = severalSteps();
  h.status("three");
  const turn = turnFrames(h, h.socket);
  turn.say("three", "Hull. ");
  turn.call("three", "wax", "Waxed");
  turn.say("three", "Row. ");
  turn.frame("three", { ...succeeded });
  const saved = [step("Hull. ", [savedCall("wax", "Waxed")]), step("Row. ", [], "three")];
  h.chat().addUserMessage(h.sessionId, "And then?");
  h.chat().startAssistantMessage(h.sessionId);
  turn.say("four", "Deck. ");
  comeBack(h, [...TWO_STEPS, ...saved], [status("four", "thinking")]);
  expect(drawnRows(h), "NO_PROMPT_BETWEEN").toEqual([
    ...TWO_DRAWN,
    "Hull. [wax]",
    "Row. ",
    "And then?",
    "Deck. ",
  ]);
});

test("#6832 a reply that ended while away is drawn in its steps above the next prompt", () => {
  const { h } = severalSteps(false);
  comeBack(h, [...TWO_STEPS, user("And then?")], [status("three", "thinking")]);
  expect(drawnRows(h), "ENDED_AWAY").toEqual([...TWO_DRAWN, "And then?"]);
});

test("#6832 a chunk that ends a turn places what an earlier chunk drew", () => {
  const { h } = severalSteps();
  h.chat().addUserMessage(h.sessionId, "And then?");
  h.chat().startAssistantMessage(h.sessionId);
  const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
  const [frame] = replyTo(socket.resumes().at(-1)!, TWO_STEPS).map((raw) => JSON.parse(raw));
  socket.deliver({ ...frame, messages: TWO_STEPS.slice(0, 4), done: false });
  socket.deliver({ ...frame, messages: TWO_STEPS.slice(4), append: true });
  socket.deliver(status("three", "thinking"));
  expect(drawnRows(h), "CHUNKS").toEqual([...TWO_DRAWN, "And then?", ""]);
});

for (const kind of KINDS)
  test(`#6832 a waiting ${kind} is drawn once when its reply is saved in several steps`, () => {
    const h = replayingCards();
    h.history([...EARLIER, sailPrompt]);
    h.chat().startAssistantMessage(h.sessionId);
    h.status("two");
    const turn = turnFrames(h, h.socket);
    const request = requestFrame(kind, "sail", "two");
    const tool = { toolUseId: "sail", toolName: TOOL[kind] };
    turn.say("two", "Oars. ");
    turn.call("two", "oars", "Stowed");
    turn.frame("two", { type: "tool_use_start", ...tool });
    turn.frame("two", { type: "tool_use_complete", ...tool, input: INPUT[kind] });
    h.socket.deliver(request);
    turn.frame("two", deferredResult);
    h.chat().addUserMessage(h.sessionId, "Row", "typed", undefined, { requestId: "queued" });
    const asked = { ...deferredSail, name: TOOL[kind], input: INPUT[kind] };
    const rows = [
      ...EARLIER,
      sailPrompt,
      step("Oars. ", [STOWED]),
      { ...answer("", "two"), toolCalls: [asked] },
    ];
    const waiting = { ...request, awaiting: true };
    const queue = {
      type: "session_queue",
      sessionId: "s1",
      followUps: [
        { id: "next", requestId: "queued", text: "Row", queuedAt: 1, delivery: "after_turn" },
      ],
    };
    for (const again of [1, 2]) {
      comeBack(h, rows, [waiting, queue, status(undefined, "idle")], [waiting]);
      expect(drawnRows(h), `ONE_CARD ${again}`).toEqual([
        "Set sail",
        "Oars. [oars]",
        "[sail]{sail}",
      ]);
      expect(h.cards(), "STILL_WAITS").toMatchObject([{ turnId: "two", awaiting: true }]);
    }
  });

for (const later of [false, true])
  test(`#6832 rows of an ended turn become the one row it is saved as${later ? ", above a later turn" : ""}`, () => {
    const h = replayingCards();
    const rows = [...EARLIER, sailPrompt];
    h.history([...rows, step("Oars. ", [])]);
    h.socket.deliver(sailRequest);
    h.status("two");
    turnFrames(h, h.socket).say("two", "Mast. ");
    if (later) {
      turnFrames(h, h.socket).frame("two", { ...succeeded });
      h.chat().addUserMessage(h.sessionId, "And then?");
      h.chat().startAssistantMessage(h.sessionId);
    }
    const saved = { ...answer("Oars. Mast. ", "two"), toolCalls: [deferredSail] };
    const below = later ? ["And then?", "Hull. "] : [];
    for (const again of [1, 2]) {
      const history = later && again === 2 ? [...rows, saved, user("And then?")] : [...rows, saved];
      const turn = comeBack(h, history, [status("three", "thinking")]);
      if (later && again === 1) turn.say("three", "Hull. ");
      expect(drawnRows(h), `ONE_ROW ${again}`).toEqual([
        "Set sail",
        "Oars. Mast. [sail]{sail}",
        ...below,
      ]);
    }
  });

for (const [name, first, drawn, below, latest, rest] of [
  ["one letter", "Oars. a", ["Oars. ", "a", "#oars"], "Mast. ", "Mast. ", "Mast. "],
  ["a missed start", "Oars. a", ["a", "#oars"], "Mast. Row. ", "Mast. ", "Mast. Row. "],
  ["a missed middle", "Oars. Wax. a", ["Oars. ", "a", "#oars"], "Ma", "Ma", "Ma"],
  ["a missed opening", "Oars. a", ["a", "#oars"], "Row. ", "Mast. Row. ", "Mast. Row. "],
  [
    "a missed opening, more to come",
    "Oars. a",
    ["a", "#oars"],
    "Row. Hull",
    "Mast. Row. ",
    "Mast. Row. Hull",
  ],
] as [string, string, string[], string, string, string][])
  test(`#6832 short text above a saved call is saved with it: ${name}`, () => {
    const h = replayingCards();
    const rows = [...EARLIER, sailPrompt];
    h.history(rows);
    h.chat().startAssistantMessage(h.sessionId);
    h.status("two");
    const turn = turnFrames(h, h.socket);
    for (const text of drawn)
      if (text === "#oars") turn.call("two", "oars", "Stowed");
      else turn.say("two", text);
    turn.say("two", below);
    const parts = [
      { kind: "text" as const, text: first },
      { kind: "tool" as const, toolIndex: 0 },
    ];
    const saved = [{ ...step(first, [STOWED]), parts }, step(latest, [])];
    comeBack(h, [...rows, ...saved], [status("two", "thinking")]);
    expect(drawnRows(h), "SHORT_ONCE").toEqual(["Set sail", `${first}[oars]`, rest]);
  });

for (const [name, saved, want] of [
  ["missed", "Oars. ", "Oars. Mast. Row. [oars]"],
  ["saved in full", "Oars. Mast. Row. ", "Oars. Mast. Row. [oars]"],
  ["clipped", "\n…[300 chars elided]", "Mast. Row. [oars]"],
] as [string, string, string][])
  test(`#6832 text below a saved call survives when the text above it was ${name}`, () => {
    const h = replayingCards();
    const rows = [...EARLIER, sailPrompt];
    h.history(rows);
    h.chat().startAssistantMessage(h.sessionId);
    h.status("two");
    const turn = turnFrames(h, h.socket);
    turn.call("two", "oars", "Stowed");
    turn.say("two", "Mast. Row. ");
    const parts = [
      { kind: "text" as const, text: saved },
      { kind: "tool" as const, toolIndex: 0 },
    ];
    for (const again of ["once", "twice"]) {
      comeBack(h, [...rows, { ...step(saved, [STOWED]), parts }], [status("two", "thinking")]);
      expect(drawnRows(h), `UNSAVED_KEPT ${again}`).toEqual(["Set sail", want]);
    }
    expect(
      h
        .buffer()
        .messages.at(-1)!
        .parts.map((p) => (p.kind === "text" ? p.text : "#")),
      "MISSED_ABOVE",
    ).toEqual(name === "missed" ? ["Oars. ", "#", "Mast. Row. "] : expect.any(Array));
  });

test("#6832 a call saved before it starts is drawn once, and later text survives", () => {
  const h = replayingCards();
  const saved = step("Oars. ", [STOWED, savedCall("wax")]);
  const rows = [...EARLIER, sailPrompt, saved];
  h.history([...EARLIER, sailPrompt]);
  h.chat().startAssistantMessage(h.sessionId);
  h.status("two");
  const first = turnFrames(h, h.socket);
  first.say("two", "Oars. ");
  first.call("two", "oars", "Stowed");
  const turn = comeBack(h, rows, [status("two", "thinking")]);
  turn.call("two", "wax", "Waxed");
  expect(drawnRows(h), "STARTED_ONCE").toEqual(["Set sail", "Oars. [oars][wax]"]);
  expect(drawnCalls(h, "wax"), "STARTED").toMatchObject([{ status: "complete", output: "Waxed" }]);
  turn.say("two", "Mast. ");
  comeBack(h, rows, [status("two", "thinking")]);
  expect(drawnRows(h), "TEXT_KEPT").toEqual(["Set sail", "Oars. Mast. [oars][wax]"]);
});

test("#6832 a finished call with a later call's ID is not started again", () => {
  const { h, turn } = severalSteps(false);
  turn.call("two", "oars", "Stowed twice");
  expect(drawnCalls(h, "oars"), "BOTH_CALLS").toMatchObject([
    { output: "Stowed" },
    { output: "Stowed twice" },
  ]);
});

for (const kind of KINDS)
  for (const greeting of [
    "",
    ", greeted idle",
    ", greeted idle and asked again",
    ", greeted idle before its call is saved",
  ])
    test(`#6832 a ${kind} on a saved step stays open after a reconnect${greeting}`, () => {
      const h = replayingCards();
      const rows = [...EARLIER, sailPrompt];
      const asked = { id: "sail", name: TOOL[kind], input: INPUT[kind] };
      const request = requestFrame(kind, "sail", "two");
      h.history([...rows, step("Oars. ", [STOWED])]);
      const turn = turnFrames(h, h.socket);
      const tool = { toolUseId: "sail", toolName: TOOL[kind] };
      turn.frame("two", { type: "tool_use_start", ...tool });
      turn.frame("two", { type: "tool_use_complete", ...tool, input: INPUT[kind] });
      h.socket.deliver(request);
      expect(drawnRows(h), "ON_ITS_CALL").toEqual(["Set sail", "Oars. [oars][sail]{sail}"]);
      const draft = draftOwner(h.buffer().askUser!);
      const saved = {
        ...answer("Oars. "),
        toolCalls: greeting.endsWith("saved") ? [STOWED] : [STOWED, asked],
      };
      const greets = [
        ...(greeting ? [status(undefined, "idle")] : []),
        ...(greeting.endsWith("again") ? [request] : []),
      ];
      comeBack(h, [...rows, saved], [request, status("two", "thinking")], greets);
      expect(h.cards(), "STILL_OPEN").toHaveLength(1);
      expect(h.cards()[0]!.cancelled ?? h.cards()[0]!.terminal, "STILL_OPEN").toBeUndefined();
      expect(h.buffer().askUser, "ANSWERABLE").toMatchObject({ requestId: "sail", turnId: "two" });
      expect(draftOwner(h.buffer().askUser!), "DRAFT_KEPT").toBe(draft);
    });

test("#6832 an approval stands on its own call when the page missed that the turn above it ended", () => {
  const { h, turn } = severalSteps(false);
  const call = { toolUseId: "wax", toolName: "Write" };
  // The page is back, and its history is not here yet.
  h.socket.deliver({ type: "session_info", sessionId: "s1", turnId: "three", isNew: false });
  turn.frame("three", { type: "tool_use_start", ...call });
  turn.frame("three", { type: "tool_use_complete", ...call, input: { file_path: "wax.md" } });
  h.socket.deliver(waxApproval("three"));
  expect(drawnCalls(h, "wax"), "ONE_APPROVAL").toMatchObject([
    { status: "pending_approval", requestTurnId: "three" },
  ]);
  expect(drawnRows(h), "OTHER_REPLY_KEPT").toEqual(["Set sail", "Oars. Mast. [oars]", "[wax]"]);
  expect(h.approvals(), "ANSWERS_ITS_TURN").toHaveLength(1);
});

for (const [name, input, output] of [
  ["another command", "bow.md", undefined],
  ["a finished call", "wax.md", "Waxed"],
] as const)
  test(`#6832 an approval leaves ${name} with its ID where it is`, () => {
    const { h, turn } = severalSteps(false);
    const call = { toolUseId: "wax", toolName: "Write" };
    turn.frame("two", { type: "tool_use_start", ...call });
    turn.frame("two", { type: "tool_use_complete", ...call, input: { file_path: input } });
    if (output) turn.frame("two", { type: "tool_result", ...call, output, isError: false });
    h.socket.deliver({ type: "session_info", sessionId: "s1", turnId: "three", isNew: false });
    h.socket.deliver(waxApproval("three"));
    expect(drawnCalls(h, "wax"), "OTHER_CALL_KEPT").toMatchObject([
      { status: "complete", input: { file_path: input } },
      { status: "pending_approval", input: { file_path: "wax.md" } },
    ]);
  });

test("#6832 a question takes its call off a reply that names another turn", () => {
  const { h, turn } = severalSteps(false);
  const call = { toolUseId: "sail", toolName: TOOL.ask_user };
  h.socket.deliver({ type: "session_info", sessionId: "s1", turnId: "three", isNew: false });
  turn.frame("three", { type: "tool_use_start", ...call });
  turn.frame("three", { type: "tool_use_complete", ...call, input: INPUT.ask_user });
  h.socket.deliver(requestFrame("ask_user", "sail", "three"));
  expect(drawnRows(h), "OWN_QUESTION_ROW").toEqual([
    "Set sail",
    "Oars. Mast. [oars]",
    "[sail]{sail}",
  ]);
});

test("#6832 a question the reader dismissed stays dismissed after a reconnect", () => {
  const h = replayingCards();
  const rows = [...EARLIER, sailPrompt, { ...answer("Oars. "), toolCalls: [sailTool] }];
  h.history(rows);
  h.socket.deliver(sailRequest);
  h.status("two");
  h.chat().cancelAskUser(h.sessionId, "sail");
  comeBack(h, rows, [sailRequest, status("two", "thinking")], [status(undefined, "idle")]);
  expect(h.cards(), "DISMISSED").toMatchObject([{ cancelled: true }]);
});

test("#6832 a question's row keeps a later call that history does not hold", () => {
  const h = replayingCards();
  const rows = [...EARLIER, sailPrompt];
  h.history(rows);
  h.socket.deliver(sailRequest);
  h.status("two");
  const turn = turnFrames(h, h.socket);
  turn.frame("two", deferredResult);
  turn.call("two", "wax", "Waxed");
  const waiting = { ...sailRequest, awaiting: true };
  comeBack(h, rows, [waiting, status("two", "thinking")], [waiting]);
  expect(drawnCalls(h, "wax"), "CALL_KEPT").toHaveLength(1);
  expect(h.cards(), "ONE_QUESTION").toHaveLength(1);
});

for (const [name, late] of [
  ["came after the message", true],
  ["was there before the message", false],
] as [string, boolean][])
  test(`#6832 text of a turn whose question ${name} goes to that turn's own row`, () => {
    const h = replayingCards();
    h.history(EARLIER);
    const waiting = { ...sailRequest, awaiting: true };
    const send = () => {
      h.chat().addUserMessage(h.sessionId, "Row", "typed", undefined, { requestId: "sent" });
      h.chat().startAssistantMessage(h.sessionId, undefined, "sent");
    };
    if (late) send();
    h.socket.deliver(waiting);
    if (!late) send();
    turnFrames(h, h.socket).say("two", "Rowing");
    expect(drawnRows(h), "OWN_TEXT").toEqual(
      late ? ["Row", "Rowing{sail}"] : ["Rowing{sail}", "Row", ""],
    );
  });

for (const [name, request, row] of [
  ["a question", sailRequest, "{sail}"],
  ["a deferred question", { ...sailRequest, awaiting: true }, "{sail}"],
  ["an approval", waxApproval("two"), "[wax]"],
] as [string, object, string][])
  for (const running of [true, false])
    test(`#6832 ${name} sent before history keeps one prompt below a reply saved in steps, running=${running}`, () => {
      const { h } = severalSteps();
      h.socket.deliver(status(undefined, "idle"));
      h.chat().addUserMessage(h.sessionId, "Row", "typed", undefined, { requestId: "sent" });
      h.chat().startAssistantMessage(h.sessionId, undefined, "sent");
      const own = { ...request, turnId: "three" };
      const saved = [step("Oars. ", [STOWED]), step("Mast. ", [], "two"), user("Row")];
      const state = status("three", "thinking");
      comeBack(h, [...EARLIER, sailPrompt, ...saved], [own, state], running ? [own, state] : [own]);
      expect(drawnRows(h), "ONE_PROMPT").toEqual([
        "Set sail",
        "Oars. [oars]",
        "Mast. ",
        "Row",
        row,
      ]);
    });

for (const waits of [true, false])
  test(`#6832 a reply whose end the page missed stays above the next turn's question, deferred=${waits}`, () => {
    const { h, turn } = severalSteps(false);
    turn.call("two", "hull", "Dry");
    turn.say("two", "Keel. ");
    const first = [
      ...EARLIER,
      sailPrompt,
      step("Oars. ", [STOWED]),
      step("Mast. ", [savedCall("hull", "Dry")]),
    ];
    const state = status("two", "thinking");
    comeBack(h, first, [state], [state]).say("two", "Pitch. ");
    const own = { ...sailRequest, turnId: "three", ...(waits ? { awaiting: true } : {}) };
    const saved = [
      ...first,
      step("Keel. Wax. Pitch. ", [], "two"),
      user("Row"),
      step("Pull. ", [savedCall("rope", "Tied")]),
      { ...answer(""), toolCalls: [waits ? deferredSail : sailTool] },
    ];
    comeBack(h, saved, [own, status("three", "thinking")], [own]);
    expect(drawnRows(h), "ENDED_ABOVE").toEqual([
      "Set sail",
      "Oars. [oars]",
      "Mast. [hull]",
      "Keel. Wax. Pitch. ",
      "Row",
      "Pull. [rope]",
      "[sail]{sail}",
    ]);
  });

for (const [name, before, after] of [
  ["alone", [], []],
  ["below an earlier step", ["Oars first."], []],
  ["above another saved step", ["Oars first."], ["keel"]],
] as [string, string[], string[]][])
  test(`#6832 a later call stays below an approval history has saved, ${name}`, () => {
    const h = replayingCards();
    const above = before.map((text) => step(text, [STOWED]));
    h.history([...EARLIER, sailPrompt, ...above]);
    h.socket.deliver(waxApproval("two"));
    h.status("two");
    const turn = turnFrames(h, h.socket);
    turn.frame("two", { type: "tool_result", toolUseId: "wax", output: "Waxed", isError: false });
    for (const id of [...after, "hull"]) turn.call("two", id, "Done");
    const steps = [
      ...above,
      step("", [savedCall("wax", "Waxed")]),
      ...after.map((id) => step("", [savedCall(id, "Done")])),
    ];
    for (const state of [status("two", "thinking"), status(undefined, "idle")]) {
      comeBack(h, [...EARLIER, sailPrompt, ...steps], [state], [state]);
      if (state.turnId)
        expect(drawnCalls(h, "hull"), "LATER_CALL").toMatchObject([{ output: "Done" }]);
      for (const id of ["wax", ...after]) expect(drawnCalls(h, id), "ONCE").toHaveLength(1);
    }
  });

/** The page drew an approval and the call after it in one row. */
function approvalAndCall() {
  const h = replayingCards();
  h.history([...EARLIER, sailPrompt]);
  h.socket.deliver(waxApproval("two"));
  h.status("two");
  const turn = turnFrames(h, h.socket);
  turn.frame("two", { type: "tool_result", toolUseId: "wax", output: "Waxed", isError: false });
  turn.call("two", "hull", "Done");
  return { h, turn };
}

test("#6832 an approval and a later call saved in two steps are drawn once below a follow-up", () => {
  const { h, turn } = approvalAndCall();
  turn.frame("two", { ...succeeded });
  h.status("two", "idle");
  const steps = [step("", [savedCall("wax", "Waxed")]), step("", [savedCall("hull", "Done")])];
  const rows = [...EARLIER, sailPrompt, ...steps, user("Row")];
  for (const _ of [1, 2]) {
    comeBack(h, rows, [status("three", "thinking")], [status("three", "thinking")]);
    for (const id of ["wax", "hull"]) expect(drawnCalls(h, id), "ONCE").toHaveLength(1);
  }
});

test("#6832 an approval does not take a saved call that has another input", () => {
  const { h } = approvalAndCall();
  const other = { ...savedCall("wax", "Read"), input: { file_path: "sail.md" } };
  const state = status("two", "thinking");
  comeBack(h, [...EARLIER, sailPrompt, step("", [other])], [state], [state]);
  expect(h.buffer().messages[3]!.toolCalls, "OTHER_INPUT").toMatchObject([other]);
});

for (const waits of [true, false])
  test(`#6832 a question's row that a reconnect kept joins its reply once saved, deferred=${waits}`, () => {
    const h = replayingCards();
    h.history([...EARLIER, sailPrompt]);
    h.socket.deliver(sailRequest);
    h.status("two");
    const turn = turnFrames(h, h.socket);
    const output = waits ? deferredSail.output : JSON.stringify({ answers: { course: "Pylos" } });
    turn.frame("two", { ...deferredResult, output });
    turn.call("two", "wax", "Waxed");
    const state = status("two", "thinking");
    const asks = waits ? [{ ...sailRequest, awaiting: true }] : [];
    const next = comeBack(h, [...EARLIER, sailPrompt], [...asks, state], [state, ...asks]);
    next.say("two", "Rowing. ");
    const reply = {
      ...answer("Rowing. "),
      toolCalls: [{ ...sailTool, output }, savedCall("wax", "Waxed")],
    };
    next.say("two", "Pulling. ");
    comeBack(h, [...EARLIER, sailPrompt, reply], [...asks, state], [state, ...asks]);
    expect(
      h
        .buffer()
        .messages.map((m) => m.content)
        .slice(-2),
      "ONE_REPLY",
    ).toEqual(["Set sail", "Rowing. Pulling. "]);
    expect(drawnCalls(h, "wax"), "ONE_CALL").toHaveLength(1);
    expect(h.cards(), "ONE_CARD").toHaveLength(1);
  });

for (const steps of [1, 2])
  test(`#6832 a later turn's call is drawn once when it comes before history says a reply ended, steps=${steps}`, () => {
    const { h } = severalSteps(false);
    const reply =
      steps === 1
        ? [step("Oars. Mast. ", [STOWED], "two")]
        : [step("Oars. ", [STOWED]), step("Mast. ", [], "two")];
    const saved = step("", [savedCall("hull", "Dry")]);
    const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
    socket.deliver({ type: "status", status: "idle" });
    turnFrames(h, socket).call("three", "hull", "Dry");
    const rows = [...EARLIER, sailPrompt, ...reply, user("Row"), saved];
    for (const data of replyTo(socket.resumes().at(-1)!, rows)) socket.raw(data);
    socket.deliver(status("three", "thinking"));
    expect(drawnRows(h), "LATER_TURN_CALL").toEqual([
      "Set sail",
      ...(steps === 1 ? ["Oars. Mast. [oars]"] : ["Oars. [oars]", "Mast. "]),
      "Row",
      "[hull]",
    ]);
  });

for (const text of ["", "Oars. "])
  test(`#6832 a call history has not saved stays when the page missed the calls before it, text=${!!text}`, () => {
    const h = replayingCards();
    h.history([...EARLIER, sailPrompt]);
    h.status("two");
    if (text) turnFrames(h, h.socket).say("two", text);
    const socket = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
    socket.deliver(status("two", "thinking"));
    turnFrames(h, socket).call("two", "hull", "Dry");
    for (const at of [1, 2]) {
      const calls = [STOWED, ...(at === 2 ? [savedCall("hull", "Dry")] : [])];
      const rows = [...EARLIER, sailPrompt, step("Oars. ", calls)];
      const resume = at === 1 ? socket : reconnect(h.root, hello());
      for (const data of replyTo(resume.resumes().at(-1)!, rows)) resume.raw(data);
      resume.deliver(status("two", "thinking"));
      expect(drawnRows(h), `UNSAVED_CALL ${at}`).toEqual(["Set sail", "Oars. [oars][hull]"]);
    }
  });

for (const [name, last, drawn] of [
  ["in one row", step("Oars. Mast. ", [STOWED, deferredSail as never], "two"), 1],
  ["in steps", { ...answer("Mast. ", "two"), toolCalls: [deferredSail] }, 2],
] as [string, SessionHistoryMessage, number][])
  test(`#6832 a deferred question sent before history joins the started reply that asked it, saved ${name}`, () => {
    const h = replayingCards();
    const started = step("Oars. ", [STOWED]);
    h.history(EARLIER);
    h.chat().addUserMessage(h.sessionId, "Set sail", "typed", undefined, { requestId: "sent" });
    h.chat().startAssistantMessage(h.sessionId, undefined, "sent");
    comeBack(h, [...EARLIER, sailPrompt, started], [status("two", "thinking")]);
    const rows = [...EARLIER, sailPrompt, ...(drawn === 2 ? [started] : []), last];
    for (const _ of [1, 2]) {
      const waiting = { ...sailRequest, awaiting: true };
      comeBack(
        h,
        rows,
        [waiting, status(undefined, "idle")],
        [{ type: "status", status: "idle" }, waiting],
      );
      expect(drawnRows(h), "STARTED_REPLY").toEqual([
        "Set sail",
        ...(drawn === 2
          ? ["Oars. [oars]", "Mast. [sail]{sail}"]
          : ["Oars. Mast. [oars][sail]{sail}"]),
      ]);
    }
  });

test("#6832 a waiting question does not join a saved reply with other text", () => {
  const h = replayingCards();
  h.history(EARLIER);
  h.chat().addUserMessage(h.sessionId, "Sail on", "typed", undefined, { requestId: "sent" });
  h.chat().startAssistantMessage(h.sessionId, undefined, "sent");
  comeBack(h, [...EARLIER, user("Sail on"), answer("Oars. ")], [status(undefined, "thinking")]);
  const waiting = { ...sailRequest, awaiting: true };
  const rows = [...EARLIER, user("Sail on"), answer("Pylos first. ", "two")];
  comeBack(
    h,
    rows,
    [waiting, status(undefined, "idle")],
    [{ type: "status", status: "idle" }, waiting],
  );
  const asked = h.buffer().messages.filter((m) => m.askUserExchanges?.length);
  expect(asked.map((m) => m.content).join(), "OTHER_REPLY").not.toContain("Oars");
  expect(h.cards(), "ONE_QUESTION").toHaveLength(1);
});

test("#6832 a running reply does not join another reply to the same words", () => {
  const h = replayingCards();
  h.history([...EARLIER, user("Sail on")]);
  h.status("three");
  const turn = turnFrames(h, h.socket);
  turn.say("three", "Rowing. ");
  turn.call("three", "hull", "Dry");
  const state = status("three", "thinking");
  comeBack(h, [...EARLIER, user("Sail on"), step("Pylos first. ", [STOWED])], [state], [state]);
  expect(
    drawnRows(h)
      .filter((row) => /Pylos/.test(row))
      .join(),
    "OTHER_REPLY",
  ).toBe("Pylos first. [oars]");
});

/** What a local server answers a dismissal it cannot act on with, before the question again (#3136). */
const dismissalRefused = (extra: object = {}) => ({
  type: "error",
  code: "CAPABILITY_UNAVAILABLE",
  message: "The brain folder was replaced",
  requestId: "sail",
  ...extra,
});
/** What the page's Dismiss does, once its cancel went out. */
function dismissSail(h: Sailing, sessionId = h.sessionId, turnId = "two", requestId = "sail") {
  const reason = "User dismissed";
  expect(
    h.root.connection.send({ type: "ask_user_cancel", requestId, reason, turnId }),
    "DISMISSAL_SENT",
  ).toBe(true);
  h.chat().cancelAskUser(sessionId, requestId);
  h.root.answers.dismissed(requestId);
}
/** Another chat on the page, whose turn is "pylos". */
function otherChat(h: Sailing, other = "s2") {
  h.chat().setMessages(other, []);
  h.chat().addUserMessage(other, "Set sail from Pylos", "typed");
  const cards = () => h.chat().buffers[other]!.messages.flatMap((m) => m.askUserExchanges ?? []);
  return { other, cards };
}
const openCard = (h: Sailing) => h.cards().filter((e) => !e.cancelled && !e.terminal);

for (const kind of KINDS) {
  for (const late of [false, true]) {
    const asked = { ...requestFrame(kind, "sail", "two"), ...(late ? { awaiting: true } : {}) };
    const answerIt = async (h: Sailing, socket = h.socket) => {
      const payload = selections[kind];
      expect(
        await h.root.answers.submit({
          sessionId: h.sessionId,
          requestId: "sail",
          turnId: "two",
          payload,
        }),
        "RESTORED_TAKES_ANSWER",
      ).toBe("admitted");
      // A form's answer leaves without the questions it showed.
      const fields =
        payload.kind === "ask_user_rank" ? { order: payload.order } : { answers: payload.answers };
      expect(
        socket.sent
          .map((raw) => JSON.parse(raw))
          .filter((frame) => /^ask_user.*_response$/.test(frame.type)),
        "RESTORED_ANSWER_SENT",
      ).toMatchObject([{ requestId: "sail", turnId: "two", ...fields }]);
    };

    test(`#3136 a refused dismissal opens its ${kind} card again, late=${late}`, async () => {
      const h = sailing();
      h.history([sailPrompt]);
      h.status("two");
      h.socket.deliver(asked);
      if (late) h.status("two", "idle");
      const owner = draftOwner(h.buffer().askUser!);
      for (let i = 0; i < 2; i++) {
        dismissSail(h);
        h.socket.deliver(dismissalRefused());
        expect(h.cards(), "ERROR_ALONE_OPENS_NOTHING").toMatchObject([{ cancelled: true }]);
        h.socket.deliver(asked);
        expect(openCard(h), "REFUSED_DISMISSAL_RESTORED").toHaveLength(1);
        expect(h.cards(), "ONE_CARD").toHaveLength(1);
        expect(h.buffer().askUser, "RESTORED_IN_SLOT").toBe(h.cards()[0]!);
        expect(draftOwner(h.cards()[0]!), "RESTORED_DRAFT").toBe(owner);
        expect(!!h.cards()[0]!.awaiting, "RESTORED_AWAITING").toBe(late);
      }
      await answerIt(h);
      // The refusal is used up: the question once more leaves the answer alone.
      h.socket.deliver(asked);
      expect(openCard(h).filter((e) => !(e.answers || e.order || e.formAnswers))).toEqual([]);
    });

    test(`#3136 a dismissal that was not refused keeps ${kind} closed, late=${late}`, () => {
      const h = sailing();
      h.history([sailPrompt]);
      h.status("two");
      h.socket.deliver(asked);
      // Another request's refusal, one that names none and another code are not this one's.
      const others = [
        dismissalRefused({ requestId: "moor" }),
        dismissalRefused({ requestId: undefined }),
        dismissalRefused({ code: "RATE_LIMITED" }),
      ];
      // Nor is a refusal from before this dismissal.
      h.socket.deliver(dismissalRefused());
      dismissSail(h);
      h.socket.deliver(asked);
      expect(h.cards(), "REPLAY_ALONE_OPENS_NOTHING").toMatchObject([{ cancelled: true }]);
      for (const other of others) {
        h.socket.deliver(other);
        h.socket.deliver(asked);
        expect(h.cards(), `STAYS_DISMISSED ${JSON.stringify(other)}`).toMatchObject([
          { cancelled: true },
        ]);
      }
      // One refusal restores one dismissal. The next, which went through, stays.
      h.socket.deliver(dismissalRefused());
      h.socket.deliver(asked);
      expect(openCard(h), "REFUSED_DISMISSAL_RESTORED").toHaveLength(1);
      dismissSail(h);
      for (let i = 0; i < 2; i++) h.socket.deliver(asked);
      expect(h.cards(), "LATER_DISMISSAL_KEPT").toMatchObject([{ cancelled: true }]);
    });

    for (const cut of [false, true]) {
      test(`#3136 a refused dismissal opens ${kind} after a reconnect, late=${late}, cut=${cut}`, async () => {
        const h = sailing();
        h.resume([sailPrompt], asked);
        const owner = draftOwner(h.buffer().askUser!);
        dismissSail(h);
        // The connection ends between the refusal and the question.
        h.socket.deliver(dismissalRefused());
        if (cut) {
          h.info();
          h.history([sailPrompt]);
        }
        const next = reconnect(h.root, hello({ capabilities: { askReceipts: true } }));
        next.deliver({ type: "session_info", sessionId: "s1", isNew: false });
        for (const raw of replyTo(next.resumes().at(-1)!, [sailPrompt])) next.raw(raw);
        // The host may send the question for the greeting and for the resume.
        for (let i = 0; i < 2; i++) {
          next.deliver(asked);
          expect(openCard(h), "RESTORED_AFTER_RECONNECT").toHaveLength(1);
          expect(h.cards(), "ONE_CARD").toHaveLength(1);
          expect(draftOwner(h.cards()[0]!), "RESTORED_DRAFT").toBe(owner);
        }
        next.deliver(status("two", late ? "idle" : "thinking"));
        expect(openCard(h), "RESTORED_AFTER_REPLAY").toHaveLength(1);
        await answerIt(h, next);
      });
    }
  }

  test(`#3136 a turn's or a provider's own failure is no refusal of ${kind}'s dismissal`, () => {
    for (const extra of [
      { sessionId: "s1", turnId: "three" },
      { failure: { errorClass: "server_error", message: "No crew" } },
    ]) {
      const h = sailing();
      const asked = { ...requestFrame(kind, "sail", "two"), awaiting: true };
      h.history([sailPrompt]);
      h.status("two");
      h.socket.deliver(asked);
      h.status("two", "idle");
      dismissSail(h);
      h.socket.deliver(dismissalRefused(extra));
      h.socket.deliver(asked);
      expect(openCard(h), `FAILURE_IS_NO_REFUSAL ${JSON.stringify(extra)}`).toEqual([]);
    }
  });

  test(`#3136 a refused dismissal leaves an answered ${kind} card answered`, async () => {
    const h = sailing();
    const request = requestFrame(kind, "sail", "two");
    h.history([sailPrompt]);
    h.status("two");
    h.socket.deliver(request);
    expect(
      await h.root.answers.submit({
        sessionId: h.sessionId,
        requestId: "sail",
        turnId: "two",
        payload: selections[kind],
      }),
    ).toBe("admitted");
    const before = h.cards();
    h.socket.deliver(dismissalRefused());
    h.socket.deliver(request);
    expect(h.cards(), "ANSWER_KEPT").toEqual(before);
  });

  for (const outcome of ["answered", "dismissed"] as const) {
    test(`#3136 a refused dismissal leaves ${kind} closed once its call was ${outcome}`, () => {
      const h = sailing();
      const request = requestFrame(kind, "sail", "two");
      h.history([sailPrompt]);
      h.status("two");
      h.tool({ id: "sail", name: TOOL[kind], input: INPUT[kind] });
      h.socket.deliver(request);
      dismissSail(h);
      const isError = outcome === "dismissed";
      const output = isError ? "User dismissed" : resultOf(kind);
      h.frame({ type: "tool_result", toolUseId: "sail", output, isError });
      h.socket.deliver(dismissalRefused());
      h.socket.deliver(request);
      expect(
        openCard(h).filter((e) => !(e.answers || e.order || e.formAnswers)),
        "FINISHED_CALL_KEPT",
      ).toEqual([]);
    });
  }

  test(`#3136 a refused dismissal of ${kind} leaves an earlier use of its id closed`, () => {
    const h = sailing();
    h.history([user("Where?")]);
    h.status("one");
    h.socket.deliver(requestFrame(kind, "sail", "one"));
    dismissSail(h, h.sessionId, "one");
    h.status("one", "idle");
    h.chat().addUserMessage(h.sessionId, "Set sail", "typed");
    h.status("two");
    const request = requestFrame(kind, "sail", "two");
    h.socket.deliver(request);
    // An earlier use that opened would be ended by the later one.
    const turns = () => h.cards().map((e) => [e.turnId, !!e.cancelled, !!e.terminal]);
    const both = (closed: boolean) => [
      ["one", true, false],
      ["two", closed, false],
    ];
    expect(turns(), "TWO_USES").toEqual(both(false));
    dismissSail(h);
    h.socket.deliver(dismissalRefused());
    expect(turns()).toEqual(both(true));
    h.socket.deliver(request);
    expect(turns(), "EARLIER_USE_KEPT").toEqual(both(false));
  });

  test(`#3136 a refused dismissal of ${kind} opens no other chat's card`, () => {
    const h = sailing();
    h.history([sailPrompt]);
    h.status("two");
    const { other, cards: elsewhere } = otherChat(h);
    h.socket.deliver(requestFrame(kind, "sail", "pylos", other));
    dismissSail(h, other, "pylos");
    h.socket.deliver(requestFrame(kind, "sail", "two"));
    dismissSail(h);
    expect(elsewhere()).toMatchObject([{ turnId: "pylos", cancelled: true }]);
    h.socket.deliver(dismissalRefused());
    h.socket.deliver(requestFrame(kind, "sail", "two"));
    expect(openCard(h), "REFUSED_DISMISSAL_RESTORED").toHaveLength(1);
    h.socket.deliver(requestFrame(kind, "sail", "pylos", other));
    expect(elsewhere(), "OTHER_CHAT_KEPT").toMatchObject([{ turnId: "pylos", cancelled: true }]);
  });

  for (const dropped of [false, true]) {
    const comesBack = (h: Sailing) =>
      dropped ? reconnect(h.root, hello({ capabilities: { askReceipts: true } })) : h.socket;

    test(`#3136 another chat's ${kind} request does not take a refusal when it comes first, dropped=${dropped}`, () => {
      const h = sailing();
      h.history([sailPrompt]);
      h.status("two");
      const { other, cards: elsewhere } = otherChat(h);
      h.socket.deliver(requestFrame(kind, "sail", "pylos", other));
      dismissSail(h, other, "pylos");
      h.socket.deliver(requestFrame(kind, "sail", "two"));
      dismissSail(h);
      h.socket.deliver(dismissalRefused());
      const socket = comesBack(h);
      for (let i = 0; i < 2; i++) {
        socket.deliver(requestFrame(kind, "sail", "pylos", other));
        expect(elsewhere(), "FIRST_OTHER_CHAT_KEPT").toMatchObject([
          { turnId: "pylos", cancelled: true },
        ]);
        expect(openCard(h), "OTHER_REQUEST_OPENS_NOTHING").toEqual([]);
      }
      socket.deliver(requestFrame(kind, "sail", "two"));
      expect(openCard(h), "REFUSAL_NOT_TAKEN").toHaveLength(1);
      expect(elsewhere(), "OTHER_CHAT_KEPT").toMatchObject([{ turnId: "pylos", cancelled: true }]);
    });

    test(`#3136 an earlier turn's ${kind} request does not take a refusal when it comes first, dropped=${dropped}`, () => {
      const h = sailing();
      h.history([user("Where?")]);
      h.status("one");
      h.socket.deliver(requestFrame(kind, "sail", "one"));
      dismissSail(h, h.sessionId, "one");
      h.status("one", "idle");
      h.chat().addUserMessage(h.sessionId, "Set sail", "typed");
      h.status("two");
      h.socket.deliver(requestFrame(kind, "sail", "two"));
      dismissSail(h);
      h.socket.deliver(dismissalRefused());
      const turns = () => h.cards().map((e) => [e.turnId, !!e.cancelled, !!e.terminal]);
      const both = (closed: boolean) => [
        ["one", true, false],
        ["two", closed, false],
      ];
      const socket = comesBack(h);
      // On one connection the page takes only a waiting question of a turn that ended.
      const earlier = {
        ...requestFrame(kind, "sail", "one"),
        ...(dropped ? {} : { awaiting: true }),
      };
      for (let i = 0; i < 2; i++) {
        socket.deliver(earlier);
        expect(turns(), "FIRST_EARLIER_USE_KEPT").toEqual(both(true));
      }
      socket.deliver(requestFrame(kind, "sail", "two"));
      expect(turns(), "REFUSAL_NOT_TAKEN").toEqual(both(false));
    });

    for (const first of ["sail", "moor"])
      test(`#3136 two refused dismissals of ${kind} both open, dropped=${dropped}, first=${first}`, () => {
        const h = sailing();
        const sail = requestFrame(kind, "sail", "two");
        h.resume([sailPrompt], sail);
        const { other, cards: elsewhere } = otherChat(h);
        const moor = requestFrame(kind, "moor", "pylos", other);
        dismissSail(h);
        h.socket.deliver(dismissalRefused());
        const socket = comesBack(h);
        socket.deliver(moor);
        dismissSail(h, other, "pylos", "moor");
        socket.deliver(dismissalRefused({ requestId: "moor" }));
        // A message the host refused is no dismissal.
        socket.deliver(dismissalRefused({ requestId: "message" }));
        expect([...openCard(h), ...elsewhere().filter((e) => !e.cancelled)]).toEqual([]);
        for (const request of first === "sail" ? [sail, moor] : [moor, sail])
          socket.deliver(request);
        expect(openCard(h), "FIRST_REFUSAL_KEPT").toHaveLength(1);
        expect(h.cards(), "ONE_CARD").toHaveLength(1);
        expect(elsewhere(), "SECOND_REFUSAL_KEPT").toHaveLength(1);
        expect(elsewhere()[0]!.cancelled, "SECOND_REFUSAL_KEPT").toBeUndefined();
      });
  }
}

// On a host that deletes chats the page checks a chat again, and its frames wait for that (#3231).
for (const [when, cuts] of [
  ["on the same connection", 0],
  ["after a reconnect", 1],
  ["after a second connection was lost during its check", 2],
] as const)
  test(`#3136 a refused dismissal opens its card once its chat is checked, ${when}`, async () => {
    let list = Promise.resolve();
    hostAnswer = async (url) => {
      const { pathname } = new URL(url, "https://ithaca-harbour.example");
      if (!pathname.endsWith("/sessions")) return nothing(url);
      await list;
      return Response.json({ sessions: [{ id: "s1", title: "Set sail" }] });
    };
    const h = sailing();
    const asked = requestFrame("ask_user", "sail", "two");
    h.resume([sailPrompt], asked);
    const { deletions } = h.root.stores;
    const checking = () => deletions.getState().validating.has("s1");
    const checked = async () => {
      for (let i = 0; i < 200 && checking(); i++)
        await new Promise<void>((resolve) => setImmediate(resolve));
      expect(checking(), "CHECK_ENDS").toBe(false);
    };
    const capable = hello({ capabilities: { askReceipts: true, chatDeletion: true } });
    h.socket.deliver(capable);
    await checked();
    const owner = draftOwner(h.cards()[0]!);
    dismissSail(h);
    const held = Promise.withResolvers<void>();
    list = held.promise;
    // As a draft read of this chat starts one.
    if (!cuts) void deletions.validate(["s1"]);
    // The host's refusal of a dismissal names no chat, so no check holds it back.
    h.socket.deliver(dismissalRefused());
    let { socket } = h;
    for (let i = 0; i < Math.max(cuts, 1); i++) {
      if (cuts) socket = reconnect(h.root, capable);
      expect(checking(), "CHECK_UNDER_WAY").toBe(true);
      socket.deliver(asked);
      expect(h.cards(), "WAITS_FOR_THE_CHECK").toMatchObject([{ cancelled: true }]);
    }
    held.resolve();
    await checked();
    expect(openCard(h), "OPENS_AFTER_THE_CHECK").toHaveLength(1);
    expect(h.cards(), "ONE_CARD").toHaveLength(1);
    expect(draftOwner(h.cards()[0]!), "RESTORED_DRAFT").toBe(owner);
    // The refusal is used up: the next dismissal, which went through, stays.
    dismissSail(h);
    socket.deliver(asked);
    expect(h.cards(), "LATER_DISMISSAL_KEPT").toMatchObject([{ cancelled: true }]);
  });
