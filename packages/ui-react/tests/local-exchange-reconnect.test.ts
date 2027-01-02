/**
 * A `/stats` answer saved while a turn runs (#2589). The host replays it below
 * that turn's calls, as a user row and an answer no turn owns. It is not the
 * prompt of a newer turn: the calls above it are still the running turn's.
 */
import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  PROTOCOL_REV,
  type LocalExchange,
  type SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { workerHostBoundary } from "../../host-runtime/src/server/worker-launcher.js";
import { until } from "../../../tests/helpers/until.js";
import { createStaticBackendRegistry } from "../../ui-server/src/agent/backend.js";
import { createUiDb } from "../../ui-server/src/db/client.js";
import { createPrincipal } from "../../ui-server/src/db/principals.js";
import { createWsHandlers } from "../../ui-server/src/ws/connection.js";
import { WsHost } from "../../ui-server/src/ws/host.js";
import { spliceLocalExchanges } from "../../ui-server/src/ws/local-exchanges.js";
import { createSessionCatalog } from "../../ui-server/src/ws/session-catalog.js";
import { makeFakeBackend, resultFrame } from "../../ui-server/tests/helpers/fake-backend.js";
import { hostBrain } from "../../ui-server/tests/helpers/host-brain.js";
import { replyToToolApproval } from "../src/lib/tool-approval.js";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root.js";
import type { ToolCall } from "../src/stores/chat-state.js";

class Socket {
  static latest: Socket;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror = null;
  sent: string[] = [];
  /** The host on the other end, where a test runs one. */
  receive: (raw: string) => void = () => {};
  constructor() {
    Socket.latest = this;
  }
  send(raw: string) {
    this.sent.push(raw);
    this.receive(raw);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  close() {
    this.readyState = 3;
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
  }
  deliver(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
}

const realSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
const cleanup: (() => void)[] = [];
afterEach(() => {
  try {
    for (const close of cleanup.splice(0).reverse()) close();
  } finally {
    if (realSocket) Object.defineProperty(globalThis, "WebSocket", realSocket);
    else delete (globalThis as { WebSocket?: unknown }).WebSocket;
  }
});

function client(): BrainUiRoot {
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const root = createBrainUiRoot({
    storage: null,
    config: { backendUrl: "https://ithaca-harbour.example" },
  });
  cleanup.push(() => root.dispose());
  root.connection.connect();
  return root;
}
const rows = (root: BrainUiRoot) => root.stores.chat.getState().buffers.s1!.messages;
const calls = (root: BrainUiRoot) => rows(root).flatMap((row) => row.toolCalls);
type Drawn = [id: string, name: string, status: ToolCall["status"], output?: string];
const drawn = (root: BrainUiRoot) =>
  calls(root).map((call): Drawn => [call.id, call.name, call.status, call.output]);

const ANSWER = [{ kind: "tiles", source: "corpus", tiles: [{ label: "Documents", value: "412" }] }];
const exchange = (id: string, answer: unknown = ANSWER): LocalExchange => ({
  id,
  command: "stats",
  prompt: "Stats",
  answer,
  context: "Documents: 412",
});

describe("the host's own replay", () => {
  /** One real host with a turn that stays open, and pages that connect to it. */
  function harbour() {
    // The scripted backend starts no worker, so the host's sandbox is not asked for.
    const probe = Object.getOwnPropertyDescriptor(workerHostBoundary, "probe")!;
    workerHostBoundary.probe = () => ({ ok: true });
    // A resumed chat also reads its recovery state over HTTP. Only the socket is under test.
    const fetches = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
    globalThis.fetch = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    cleanup.push(() => {
      Object.defineProperty(workerHostBoundary, "probe", probe);
      Object.defineProperty(globalThis, "fetch", fetches);
    });
    const db: Database = createUiDb(":memory:");
    const transcript: SessionHistoryMessage[] = [];
    let turn: StartTurnRequest | undefined;
    let finish = () => {};
    const backend = makeFakeBackend({
      id: "fake",
      capabilities: { permissions: true },
      getHistory: async () => structuredClone(transcript),
      async startTurn(request) {
        turn = request;
        request.bridge.emit({
          type: "session_info",
          sessionId: "s1",
          isNew: true,
          providerId: "fake",
        });
        transcript.push({ role: "user", content: request.prompt, toolCalls: [] });
        await new Promise<void>((resolve) => (finish = resolve));
        request.bridge.emit(resultFrame("s1"));
      },
    });
    const host = new WsHost({
      brainPath: hostBrain(),
      registry: createStaticBackendRegistry([backend], backend.id),
      catalog: createSessionCatalog(() => db),
      isPrincipalValid: () => true,
      isPrincipalAuthorized: () => true,
    });
    const principal = createPrincipal(db, {
      authMethod: "password",
      label: "Odysseus",
      ttlSeconds: 3600,
    });
    cleanup.push(() => {
      finish();
      host.close();
      db.close();
    });
    const frames: { type: string; [key: string]: unknown }[] = [];
    const dial = () => {
      const socket = Socket.latest;
      const ws = {
        raw: {},
        close() {},
        send(data: string) {
          if (socket.readyState !== 1) return;
          frames.push(JSON.parse(data));
          socket.onmessage?.({ data } as MessageEvent);
        },
      };
      const handlers = createWsHandlers(host, principal);
      socket.receive = (raw) =>
        void handlers.onMessage(new MessageEvent("message", { data: raw }), ws);
      socket.open();
      handlers.onOpen?.(new Event("open"), ws);
      return () => {
        socket.drop();
        handlers.onClose?.(new CloseEvent("close", { code: 1006 }), ws);
      };
    };
    return { host, transcript, frames, dial, turn: () => turn!, started: () => turn !== undefined };
  }

  for (const page of ["the same page", "a new page"] as const) {
    for (const name of ["Read", "Write"] as const) {
      test(`${name} keeps its card and takes its result after ${page} reconnects below /stats`, async () => {
        const sea = harbour();
        let root = client();
        let leave = sea.dial();
        // Sent while the figures still load, so the turn starts before they are saved.
        root.connection.send({ type: "chat_message", text: "Check the raft", requestId: "raft" });
        await until(sea.started, "the turn starts");
        const input = { path: "raft.md" };
        const { bridge } = sea.turn();
        const scope = { sessionId: "s1", toolUseId: "wax", toolName: name };
        bridge.emit({ type: "tool_use_start", ...scope });
        bridge.emit({ type: "tool_use_complete", ...scope, input });
        sea.transcript.push({
          role: "assistant",
          content: "",
          toolCalls: [{ id: "wax", name, input }],
        });
        root.connection.send({ type: "local_exchange", sessionId: "s1", exchange: exchange("x1") });
        await until(
          () => sea.frames.some((frame) => frame.type === "local_exchange_result"),
          "the figures are saved",
        );

        leave();
        sea.frames.length = 0;
        if (page === "a new page") root = client();
        else root.connection.reconnectNow();
        leave = sea.dial();
        root.stores.chat.getState().setActiveSession("s1");
        if (!sea.frames.some((frame) => frame.type === "session_history"))
          root.connection.send({ type: "session_resume", sessionId: "s1" });
        await until(
          () => sea.frames.some((frame) => frame.type === "session_history"),
          "history replays",
        );
        const replay = sea.frames.find((frame) => frame.type === "session_history")!
          .messages as SessionHistoryMessage[];
        // The host's order, and it names no turn for the one that still runs.
        expect(
          replay.map((row) => [row.role, row.toolCalls.length, !!row.localAnswer, row.turnId]),
        ).toEqual([
          ["user", 0, false, undefined],
          ["assistant", 1, false, undefined],
          ["user", 0, false, undefined],
          ["assistant", 0, true, undefined],
        ]);

        if (name === "Write") {
          const decided = bridge.requestPermission({
            toolUseId: "wax",
            toolName: name,
            input,
            kind: "tool",
          });
          await until(
            () => sea.frames.some((frame) => frame.type === "tool_approval_request"),
            "the host asks",
          );
          expect(calls(root).map((call) => [call.id, call.status])).toEqual([
            ["wax", "pending_approval"],
          ]);
          expect(
            replyToToolApproval(root, "s1", (m) => root.connection.send(m), calls(root)[0]!, true),
          ).toBe(true);
          expect((await decided).behavior).toBe("allow");
        }
        bridge.emit({
          type: "tool_result",
          sessionId: "s1",
          toolUseId: "wax",
          output: "Mast sound",
          isError: false,
        });
        await until(
          () => sea.frames.some((frame) => frame.type === "tool_result"),
          "the result is sent",
        );
        expect(calls(root).map((call) => [call.id, call.name, call.output])).toEqual([
          ["wax", name, "Mast sound"],
        ]);
      });
    }
  }
});

describe("where a saved exchange sits", () => {
  const ask = (content: string): SessionHistoryMessage => ({
    role: "user",
    content,
    toolCalls: [],
  });
  const step = (turnId?: string, output?: string): SessionHistoryMessage => ({
    role: "assistant",
    content: "",
    toolCalls: [
      { id: "wax", name: "Write", input: { path: "raft.md" }, ...(output && { output }) },
    ],
    ...(turnId && { turnId }),
  });
  const splice = (
    messages: SessionHistoryMessage[],
    exchanges: LocalExchange[],
    carriers: [string, number][] = [],
  ) =>
    spliceLocalExchanges(
      messages,
      exchanges.map((entry, seq) => ({ ...entry, seq, delivered: carriers.length > 0 })),
      new Map(carriers),
    );
  function replayed(messages: SessionHistoryMessage[]) {
    const root = client();
    const socket = Socket.latest;
    socket.open();
    socket.deliver({ type: "server_hello", protocolRev: PROTOCOL_REV, capabilities: {} });
    root.stores.chat.getState().setActiveSession("s1");
    socket.deliver({ type: "session_history", sessionId: "s1", messages });
    return { root, ...turn(socket, "t2") };
  }
  const turn = (socket: Socket, turnId: string) => {
    const scope = { sessionId: "s1", turnId, toolUseId: "wax" };
    const call = { ...scope, toolName: "Write", input: { path: "raft.md" } };
    return {
      thinking: () =>
        socket.deliver({ type: "status", sessionId: "s1", turnId, status: "thinking" }),
      request: () => socket.deliver({ type: "tool_approval_request", ...call }),
      result: () =>
        socket.deliver({ type: "tool_result", ...scope, output: "Mast sound", isError: false }),
    };
  };
  /** The running turn asks, then reports: one card, with its result. */
  function settles(live: ReturnType<typeof replayed>, before: Drawn[] = []) {
    live.request();
    expect(drawn(live.root)).toEqual([...before, ["wax", "Write", "pending_approval", undefined]]);
    live.result();
    expect(calls(live.root).map((call) => call.output)).toEqual([
      ...before.map((row) => row[3]),
      "Mast sound",
    ]);
  }

  const places = {
    "one exchange": splice([ask("Raft"), step()], [exchange("x1")]),
    "several exchanges": splice([ask("Raft"), step()], [exchange("x1"), exchange("x2")]),
    // Drawn as an empty answer: this client cannot read its figures.
    "an unreadable exchange": splice([ask("Raft"), step()], [exchange("x1", "gibberish")]),
  };
  for (const [place, messages] of Object.entries(places)) {
    for (const status of [true, false]) {
      test(`${place} below a running call is not a new turn · status first=${status}`, () => {
        const live = replayed(messages);
        if (status) live.thinking();
        settles(live);
      });
    }
  }

  for (const figures of ["loading", "sent"] as const) {
    test(`the page's own /stats, ${figures}, below a replayed call is not a new turn`, () => {
      const live = replayed([ask("Raft"), step()]);
      const chat = live.root.stores.chat.getState();
      chat.addUserMessage("s1", "Stats");
      chat.startAssistantMessage("s1");
      chat.setStatsAnswer("s1", []);
      if (figures === "sent") {
        chat.setLocalExchange("s1", { ...exchange("x1"), saved: "pending" });
        chat.finishAssistantMessage("s1");
      }
      settles(live);
    });
  }

  test("a prompt still separates turns when an exchange sits before it", () => {
    const live = replayed(
      splice([ask("Raft"), step(undefined, "Old"), ask("Sail")], [exchange("x1")], [["x1", 2]]),
    );
    live.thinking();
    settles(live, [["wax", "Write", "complete", "Old"]]);
  });

  test("a prompt still separates turns when an exchange sits after it", () => {
    const live = replayed(
      splice([ask("Raft"), step(undefined, "Old"), ask("Sail")], [exchange("x1")]),
    );
    live.thinking();
    settles(live, [["wax", "Write", "complete", "Old"]]);
  });

  test("a call the host names for an older turn stays that turn's", () => {
    const live = replayed(splice([ask("Raft"), step("t1", "Old")], [exchange("x1")]));
    live.thinking();
    live.result();
    expect(drawn(live.root)).toEqual([["wax", "Write", "complete", "Old"]]);
    live.request();
    expect(drawn(live.root)).toEqual([
      ["wax", "Write", "complete", "Old"],
      ["wax", "Write", "pending_approval", undefined],
    ]);
  });
});
