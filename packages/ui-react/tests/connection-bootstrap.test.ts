/**
 * The page's first requests on a connection (#6278), against the shipped host
 * over real sockets: a host that takes them in the hello answers each once
 * without another round trip, and an older one is asked as before.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { until } from "../../../tests/helpers/until.js";
import { createStaticBackendRegistry } from "../../ui-server/src/agent/backend.js";
import { createRecordingObservability } from "../../ui-server/src/observability/index.js";
import { makeFakeBackend, resultFrame } from "../../ui-server/tests/helpers/fake-backend.js";
import { createFixtureApp } from "../../ui-server/tests/helpers/native-app-fixture.js";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import { followDigests, type PageDigests } from "./fixtures/page-digests.js";

type Frame = { type: string; [key: string]: unknown };
type Age = "current" | "before bootstrap" | "without a hello" | "with a gap";

const real = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
const Native = globalThis.WebSocket;
const cleanups: (() => unknown)[] = [];
let age: Age = "current";
let wires: Wire[];
let digests: PageDigests;
beforeEach(() => {
  digests = followDigests();
  age = "current";
  wires = [];
  Object.defineProperty(globalThis, "WebSocket", { ...real, value: Wire });
});
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    Object.defineProperty(globalThis, "WebSocket", real);
    await digests.restore();
  }
});

/** A real socket that records both ways, and can make the host an older one. */
class Wire extends Native {
  readonly out: Frame[] = [];
  readonly in: Frame[] = [];
  /** What had left when the host's first frame was handed over. */
  leftBeforeGreeting = 0;
  constructor(readonly target: string) {
    super(target);
    wires.push(this);
  }
  override send(data: string) {
    const frame = JSON.parse(data) as Frame;
    this.out.push({ ...frame });
    if (age.includes("hello") || age.includes("bootstrap")) delete frame.bootstrap;
    super.send(JSON.stringify(frame));
  }
  override set onmessage(handler: ((event: MessageEvent) => void) | null) {
    super.onmessage = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data)) as Frame;
      if (frame.type === "server_hello") {
        if (age === "without a hello") return;
        if (age === "before bootstrap") {
          const { helloBootstrap, inboxCatchUp, ...older } = frame.capabilities as object as Record<
            string,
            boolean
          >;
          expect({ helloBootstrap, inboxCatchUp }).toEqual({
            helloBootstrap: true,
            inboxCatchUp: true,
          });
          frame.capabilities = older;
        }
      }
      if (age === "with a gap" && frame.type === "inbox_catch_up")
        frame.sinceCursor = Number(frame.sinceCursor) + 1;
      if (this.in.length === 0) this.leftBeforeGreeting = this.out.length;
      this.in.push(frame);
      handler?.({ data: JSON.stringify(frame) } as MessageEvent);
    };
  }
  asked = (type: string) => this.out.filter((frame) => frame.type === type);
  got = (type: string) => this.in.filter((frame) => frame.type === type);
}

/** That many turns asking the way home. */
const voyage = (turns: number): SessionHistoryMessage[] =>
  Array.from({ length: turns }, () => [
    { role: "user" as const, content: "Where are we bound?", toolCalls: [] },
    { role: "assistant" as const, content: "Ithaca.", toolCalls: [] },
  ]).flat();

async function host(log = voyage(1)) {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-page-"));
  cleanups.push(() => rmSync(brain, { recursive: true, force: true }));
  const turn = { say: (_text: string) => {}, end: () => {}, running: false, said: "" };
  const backend = makeFakeBackend({
    id: "fake",
    getHistory: async () => [
      ...log,
      ...(turn.said ? [{ role: "assistant" as const, content: turn.said, toolCalls: [] }] : []),
    ],
    startTurn: async ({ bridge, prompt }) => {
      log.push({ role: "user", content: String(prompt), toolCalls: [] });
      bridge.emit({ type: "session_info", sessionId: "raft", isNew: true });
      turn.say = (text) => {
        turn.said += text;
        bridge.emit({ type: "text_delta", text });
      };
      turn.running = true;
      await new Promise<void>((resolve) => (turn.end = resolve));
      bridge.emit(resultFrame("raft"));
    },
  });
  const app = await createFixtureApp({
    config: testServerConfig({ brain, db: ":memory:" }, {}),
    dbPath: ":memory:",
    observability: createRecordingObservability(),
    registry: createStaticBackendRegistry([backend], backend.id),
  });
  cleanups.push(() => app.close());
  cleanups.push(() => turn.end());
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: app.fetch,
    websocket: app.websocket,
  });
  cleanups.push(() => server.stop(true));
  /** Another device starts the chat's turn. */
  const start = async () => {
    const device = new Native(`ws://127.0.0.1:${server.port}/ws`);
    cleanups.push(() => device.close());
    device.onopen = () => device.send(JSON.stringify({ type: "chat_message", text: "Row" }));
    await until(() => turn.running, "the turn");
  };
  return { log, turn, start, backendUrl: `http://127.0.0.1:${server.port}` };
}

const inbox = (root: BrainUiRoot) => root.stores.inbox.getState();
const said = (root: BrainUiRoot) =>
  root.stores.chat
    .getState()
    .buffers.raft?.messages.map((message) => message.content)
    .filter(Boolean);

/** The chat in view, restored on a first connection. */
async function open(backendUrl: string) {
  const root = createBrainUiRoot({ storage: null, config: { backendUrl } });
  cleanups.push(() => root.dispose());
  root.stores.chat.getState().setActiveSession("raft");
  root.connection.connect();
  await ready(root);
  return root;
}
async function ready(root: BrainUiRoot) {
  const wire = wires.at(-1)!;
  await until(
    () =>
      wire.got("session_history").length > 0 &&
      (age === "without a hello" || inbox(root).online) &&
      root.stores.chat.getState().buffers.raft?.historyConfirmed === true,
    "a restored chat and inbox",
  );
  // Whatever else was asked has been answered too.
  wire.send(JSON.stringify({ type: "ping", probeId: `end-${wires.length}` }));
  await until(() => wire.got("pong").length > 0, "the pong");
  // The page asks the host's list whether its chats are still there, and holds
  // what the new socket says about them until that answer. It is no socket frame.
  // A host without a hello names no login, so there the check stays open.
  await until(
    () => age === "without a hello" || root.stores.deletions.getState().validating.size === 0,
    "the chat check",
  );
  // And the page has the proof its next connection offers.
  await digests.settled();
  return wire;
}
async function reconnect(root: BrainUiRoot) {
  const count = wires.length;
  wires.at(-1)!.close(4000, "the harbour wall");
  await until(() => root.stores.connection.getState().wsStatus === "disconnected", "the drop");
  root.connection.reconnectNow();
  await until(() => wires.length > count, "another socket");
  return await ready(root);
}

test("a reconnect asks for everything in its hello, and each answer comes once", async () => {
  const { log, backendUrl } = await host();
  const root = await open(backendUrl);
  const first = wires[0]!;
  // Nobody has greeted this page yet, so it cannot say whose requests these are.
  expect(first.out[0]).not.toHaveProperty("bootstrap");
  expect(first.asked("session_resume")).toHaveLength(1);
  expect(first.target).toEndWith("/ws?explicitResume=1");

  log.push({ role: "assistant", content: "And past the Sirens.", toolCalls: [] });
  const next = await reconnect(root);
  expect(next.target).toEndWith("/ws?explicitResume=1");
  const { principalKey, requests } = next.out[0]!.bootstrap as {
    principalKey: string;
    requests: Frame[];
  };
  expect(principalKey).toBe(first.got("server_hello")[0]!.principalKey as string);
  expect(requests).toEqual([
    { type: "session_resume", sessionId: "raft", sinceIndex: 2, headDigest: expect.any(String) },
    {
      type: "activity_subscribe",
      view: "session",
      sessionId: "raft",
      includePayloads: false,
      includeLifecycleSubPhases: false,
    },
    { type: "inbox_subscribe", view: "actions", sinceCursor: 0, baseline: expect.any(String) },
    { type: "inbox_subscribe", view: "queue", sinceCursor: 0, baseline: expect.any(String) },
    expect.objectContaining({ type: "safety_read", target: { sessionId: "raft" } }),
  ]);
  for (const { type } of requests) expect(next.asked(type), type).toEqual([]);
  expect(next.got("session_history")).toMatchObject([{ incremental: true, startIndex: 2 }]);
  expect(next.got("inbox_catch_up").map((frame) => frame.view)).toEqual(["actions", "queue"]);
  expect(next.got("inbox_snapshot")).toEqual([]);
  expect(next.got("activity_snapshot")).toHaveLength(1);
  expect(next.got("error")).toEqual([]);
  expect(said(root)).toEqual(["Where are we bound?", "Ithaca.", "And past the Sirens."]);
  // This host keeps no safety history for the chat; its answer names the hello's own read.
  const { requestId } = requests[4]!;
  expect(next.got("safety_unavailable")).toMatchObject([{ requestId }]);
  expect(next.asked("safety_unsubscribe")).toEqual([]);
});

for (const old of ["before bootstrap", "without a hello"] as const)
  test(`a host ${old} is asked for each thing once, by frame`, async () => {
    const { backendUrl } = await host();
    const root = await open(backendUrl);
    age = old;
    const next = await reconnect(root);
    // The hello went alone; the requests wait for the host's first word.
    expect(next.leftBeforeGreeting).toBe(1);
    expect(next.out[0]).toHaveProperty("bootstrap");
    expect(next.asked("session_resume")).toHaveLength(1);
    expect(next.got("session_history")).toHaveLength(1);
    const subscribed = next.asked("inbox_subscribe");
    if (old === "without a hello") expect(subscribed).toEqual([]);
    else
      expect(subscribed).toEqual([
        { type: "inbox_subscribe", view: "actions" },
        { type: "inbox_subscribe", view: "queue" },
      ]);
    expect(next.asked("activity_subscribe")).toHaveLength(old === "without a hello" ? 0 : 1);
    expect(next.got("error")).toEqual([]);
    expect(said(root)).toEqual(["Where are we bound?", "Ithaca."]);
    // And a current host after it is asked in the hello again.
    age = "current";
    const third = await reconnect(root);
    expect(third.asked("session_resume")).toEqual([]);
    expect(third.got("session_history")).toHaveLength(1);
  });

test("a catch-up that would leave a gap is answered with a fresh subscription", async () => {
  const { backendUrl } = await host();
  const root = await open(backendUrl);
  age = "with a gap";
  const next = await reconnect(root);
  expect(next.asked("inbox_subscribe")).toEqual([
    { type: "inbox_subscribe", view: "actions" },
    { type: "inbox_subscribe", view: "queue" },
  ]);
  expect(next.got("inbox_snapshot").map((frame) => frame.view)).toEqual(["actions", "queue"]);
});

test("mid-turn one replay reattaches the answer, and it ends whole", async () => {
  const { turn, start, backendUrl } = await host();
  await start();
  const root = await open(backendUrl);
  turn.say("Past the ");
  await until(() => said(root)!.at(-1) === "Past the ", "the first words");
  const next = await reconnect(root);
  expect(next.got("session_history")).toHaveLength(1);
  expect(next.asked("session_resume")).toEqual([]);
  turn.say("Sirens.");
  await until(() => said(root)!.at(-1) === "Past the Sirens.", "the rest");
  expect(root.stores.chat.getState().buffers.raft!.isStreaming).toBe(true);
  turn.end();
  await until(() => !root.stores.chat.getState().buffers.raft!.isStreaming, "the end");
  expect(said(root)!.filter((text) => text.startsWith("Past"))).toEqual(["Past the Sirens."]);
});

test("a page with no chat in view leaves the running one's snapshot on, and asks for no chat", async () => {
  const { start, backendUrl } = await host();
  await start();
  const root = await open(backendUrl);
  root.stores.chat.getState().setActiveSession(null);
  const next = await reconnect(root);
  expect(next.target).toEndWith("/ws");
  const { requests } = next.out[0]!.bootstrap as { requests: Frame[] };
  expect(requests.map((request) => request.type)).toEqual(["inbox_subscribe", "inbox_subscribe"]);
  expect(next.got("session_history")).toHaveLength(1);
});

/** A chat chosen while the page is offline: nothing of it is held. */
async function chosenOffline(backendUrl: string, older: Age = "current") {
  const root = createBrainUiRoot({ storage: null, config: { backendUrl } });
  cleanups.push(() => root.dispose());
  root.connection.connect();
  await until(() => inbox(root).online, "the inbox");
  const count = wires.length;
  wires.at(-1)!.close(4000, "the harbour wall");
  await until(() => root.stores.connection.getState().wsStatus === "disconnected", "the drop");
  root.stores.chat.getState().setActiveSession("raft");
  age = older;
  root.connection.reconnectNow();
  await until(() => wires.length > count, "another socket");
  return { root, wire: await ready(root) };
}
const raft = (root: BrainUiRoot) => root.stores.chat.getState().buffers.raft!;

test("a long chat opens in the hello on its newest page, and later resumes are whole, then proven", async () => {
  const log = voyage(160);
  const { backendUrl } = await host(log);
  const { root, wire } = await chosenOffline(backendUrl);
  const asked = (wire.out[0]!.bootstrap as { requests: Frame[] }).requests[0]!;
  expect(asked).toEqual({
    type: "session_resume",
    sessionId: "raft",
    pageId: expect.any(String),
    limit: 100,
  });
  // The restoration that is due after the greeting is this same request.
  expect(wire.asked("session_resume")).toEqual([]);
  expect(wire.got("session_history")).toHaveLength(1);
  expect(wire.got("session_history")[0]).toMatchObject({
    pageId: asked.pageId,
    mode: "replace",
    startIndex: 220,
    totalMessages: 320,
    hasMore: true,
  });
  expect(wire.got("session_history")[0]).not.toHaveProperty("headDigest");
  expect(raft(root).messages).toHaveLength(100);

  // The page before it, on the same connection.
  root.connection.send({ type: "session_resume", sessionId: "raft", beforeIndex: 220, limit: 100 });
  await until(() => raft(root).messages.length === 200, "the older page");
  expect(wire.got("session_history")[1]).toMatchObject({ mode: "prepend", startIndex: 120 });
  expect(raft(root).historyPage).toMatchObject({ startIndex: 120 });

  // A part of a chat proves no prefix: the next connection reads all of it.
  const whole = await reconnect(root);
  const [resumed] = (whole.out[0]!.bootstrap as { requests: Frame[] }).requests;
  expect(resumed).toEqual({ type: "session_resume", sessionId: "raft" });
  expect(whole.got("session_history")).toHaveLength(1);
  expect(whole.got("session_history")[0]).not.toHaveProperty("incremental");
  await until(() => raft(root).messages.length === 320, "the whole chat");
  expect(raft(root).historyPage).toBeUndefined();

  // And the one after it only what was added.
  log.push({ role: "assistant", content: "And past the Sirens.", toolCalls: [] });
  const next = await reconnect(root);
  expect(next.got("session_history")).toMatchObject([{ incremental: true, startIndex: 320 }]);
  expect(raft(root).messages).toHaveLength(321);
  expect(said(root)!.at(-1)).toBe("And past the Sirens.");
});

test("a host before bootstrap is asked for a long chat's page once, by frame", async () => {
  const { backendUrl } = await host(voyage(160));
  const { root, wire } = await chosenOffline(backendUrl, "before bootstrap");
  expect(wire.leftBeforeGreeting).toBe(1);
  const [asked] = (wire.out[0]!.bootstrap as { requests: Frame[] }).requests;
  expect(asked).toHaveProperty("pageId");
  expect(wire.asked("session_resume")).toEqual([asked!]);
  expect(wire.got("session_history")).toMatchObject([{ pageId: asked!.pageId, startIndex: 220 }]);
  expect(raft(root).messages).toHaveLength(100);
});
