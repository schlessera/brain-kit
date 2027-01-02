// Text, thinking and tool input deltas are coalesced into one store write per animation
// frame. These tests pin the two properties that makes safe: a burst becomes a
// single write, and nothing ever reorders.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { useChatStore, activeChat } from "../src/stores/chat-store";
import { lastAssistantIndices } from "../src/stores/chat-slices/buffers";
import { defaultRoot } from "../src/default-root";
import type { TurnJournalSummary } from "@schlessera/brain-ui-sdk/protocol";

const { handleServerMessage, flushChatDeltas } = defaultRoot.connection;

/** Frame callbacks the handler queued, run only when a test says to. */
let frames: FrameRequestCallback[] = [];
const originalRaf = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");

function paint(): void {
  const due = frames;
  frames = [];
  for (const cb of due) cb(0);
}

beforeEach(() => {
  flushChatDeltas();
  frames = [];
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  }) as typeof requestAnimationFrame;
  useChatStore.setState({
    buffers: {},
    draft: null,
    activeSessionId: null,
    runStates: {},
  });
});

afterEach(() => {
  if (originalRaf) Object.defineProperty(globalThis, "requestAnimationFrame", originalRaf);
  else delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
});

function delta(text: string): void {
  handleServerMessage({ type: "text_delta", text } as ServerMessage);
}

describe("delta batching", () => {
  test("a burst of deltas within one frame becomes a single store write", () => {
    delta("Hello");
    delta(" there");
    delta(", world");

    // The bubble opens immediately — the first token should show a message
    // starting — but the text has not landed yet.
    expect(activeChat(useChatStore.getState()).messages).toHaveLength(1);
    expect(activeChat(useChatStore.getState()).messages[0].content).toBe("");

    const writes: string[] = [];
    const unsubscribe = useChatStore.subscribe((state) => {
      writes.push(activeChat(state).messages[0].content);
    });
    try {
      paint();
      expect(writes).toEqual(["Hello there, world"]);
    } finally {
      unsubscribe();
    }

    const msg = activeChat(useChatStore.getState()).messages[0];
    expect(msg.content).toBe("Hello there, world");
    // The resulting part remains coalesced as well.
    expect(msg.parts).toEqual([{ kind: "text", text: "Hello there, world" }]);
  });

  test("thinking and text keep their arrival order through a batch", () => {
    handleServerMessage({ type: "thinking_delta", text: "let me " } as ServerMessage);
    handleServerMessage({ type: "thinking_delta", text: "check" } as ServerMessage);
    delta("The answer");
    handleServerMessage({ type: "thinking_delta", text: "hmm" } as ServerMessage);
    delta(" is 42");

    paint();

    const msg = activeChat(useChatStore.getState()).messages[0];
    expect(msg.parts).toEqual([
      { kind: "thinking", text: "let me check" },
      { kind: "text", text: "The answer" },
      { kind: "thinking", text: "hmm" },
      { kind: "text", text: " is 42" },
    ]);
    expect(msg.content).toBe("The answer is 42");
    expect(msg.thinking).toBe("let me checkhmm");
  });

  test("a non-delta frame lands after the text that preceded it, not before", () => {
    delta("Reading the file");
    // No paint: the text is still buffered when the tool call arrives.
    handleServerMessage({
      type: "tool_use_start",
      toolUseId: "t1",
      toolName: "Read",
    } as ServerMessage);
    delta("Done");
    paint();

    const msg = activeChat(useChatStore.getState()).messages[0];
    expect(msg.parts).toEqual([
      { kind: "text", text: "Reading the file" },
      { kind: "tool", toolIndex: 0 },
      { kind: "text", text: "Done" },
    ]);
  });

  test("deltas for different sessions stay in their own buffers", () => {
    const store = useChatStore.getState();
    store.setMessages("A", []);
    store.setMessages("B", []);

    handleServerMessage({ type: "text_delta", text: "for A", sessionId: "A" } as ServerMessage);
    handleServerMessage({ type: "text_delta", text: "for B", sessionId: "B" } as ServerMessage);
    handleServerMessage({ type: "text_delta", text: " more A", sessionId: "A" } as ServerMessage);
    paint();

    const state = useChatStore.getState();
    expect(state.buffers.A.messages[0].content).toBe("for A more A");
    expect(state.buffers.B.messages[0].content).toBe("for B");
  });

  test("any non-delta frame applies whatever was still buffered", () => {
    delta("half a sentence");
    // A hidden tab never gets an animation frame, so the buffer must not
    // depend on one to drain.
    handleServerMessage({ type: "status", status: "idle" } as ServerMessage);

    expect(activeChat(useChatStore.getState()).messages[0].content).toBe("half a sentence");
  });
});

// A host stamps `turnId` on every turn-scoped frame (#4739), so the batching
// above has to hold for stamped frames too, and so does every write that
// changes nothing.
describe("writes that change nothing", () => {
  function notifications(run: () => void): number {
    let count = 0;
    const unsubscribe = useChatStore.subscribe(() => {
      count++;
    });
    try {
      run();
    } finally {
      unsubscribe();
    }
    return count;
  }

  test("tool input coalesces into one write and stays with its own call across flushes", () => {
    delta("Ithaca");
    const start = (toolUseId: string) =>
      handleServerMessage({ type: "tool_use_start", toolUseId, toolName: "Read" } as ServerMessage);
    const input = (toolUseId: string, partialJson: string) =>
      handleServerMessage({ type: "tool_input_delta", toolUseId, partialJson });
    const message = () => activeChat(useChatStore.getState()).messages[0]!;
    start("a");
    const chunks = Array.from({ length: 50 }, (_, i) => String(i));
    expect(notifications(() => chunks.forEach((s) => input("a", s)))).toBe(0);
    expect(notifications(paint)).toBe(1);
    expect(message().toolCalls[0]!.inputJson).toBe(chunks.join(""));
    input("a", "!");
    handleServerMessage({
      type: "tool_use_complete",
      toolUseId: "a",
      toolName: "Read",
      input: {},
    } as ServerMessage);
    expect(message().toolCalls[0]!.inputJson).toBe(chunks.join("") + "!");
    delta("Home");
    start("b");
    input("b", "[]");
    flushChatDeltas();
    expect(message().toolCalls.map((t) => t.inputJson)).toEqual([chunks.join("") + "!", "[]"]);
    expect(message().parts).toEqual([
      { kind: "text", text: "Ithaca" },
      { kind: "tool", toolIndex: 0 },
      { kind: "text", text: "Home" },
      { kind: "tool", toolIndex: 1 },
    ]);
  });

  test("interleaved flat tools keep input in arrival order by id across boundaries", () => {
    delta("Ithaca");
    for (const toolUseId of ["a", "b"]) {
      handleServerMessage({ type: "tool_use_start", toolUseId, toolName: "Read" });
    }
    const input = (toolUseId: string, partialJson: string) =>
      handleServerMessage({ type: "tool_input_delta", toolUseId, partialJson });
    const chunks = () =>
      activeChat(useChatStore.getState()).messages[0]!.toolCalls.map((t) => t.inputJson);
    const writes: string[][] = [];
    const stop = useChatStore.subscribe(() => writes.push(chunks()));
    try {
      input("a", "Ith");
      input("a", "aca");
      input("b", "Tr");
      input("a", "!");
      input("absent", "lost");
      input("b", "oy");
      expect(writes).toEqual([]);
      handleServerMessage({
        type: "tool_use_complete",
        toolUseId: "a",
        toolName: "Read",
        input: {},
      });
      expect(writes).toEqual([
        ["Ithaca", ""],
        ["Ithaca", "Tr"],
        ["Ithaca!", "Tr"],
        ["Ithaca!", "Troy"],
        ["Ithaca!", "Troy"],
      ]);
      input("a", "late");
      input("b", "!");
      paint();
      expect(chunks()).toEqual(["Ithaca!", "Troy!"]);
    } finally {
      stop();
    }
  });

  const messages = () => useChatStore.getState().buffers.A!.messages;
  const start = (toolUseId: string, turnId?: string) =>
    handleServerMessage({
      type: "tool_use_start",
      sessionId: "A",
      turnId,
      toolUseId,
      toolName: "Read",
    });
  const input = (toolUseId: string, partialJson: string, turnId?: string) =>
    handleServerMessage({
      type: "tool_input_delta",
      sessionId: "A",
      turnId,
      toolUseId,
      partialJson,
    });
  const complete = (toolUseId: string, turnId?: string, parentToolUseId?: string) =>
    handleServerMessage({
      type: "tool_use_complete",
      sessionId: "A",
      turnId,
      toolUseId,
      toolName: "Read",
      input: { path: turnId ?? "Ithaca" },
      parentToolUseId,
    });

  for (const kind of ["text_delta", "thinking_delta"] as const) {
    test(`a diagnostic split before paint keeps input and completion with the call before ${kind}`, () => {
      useChatStore.getState().setMessages("A", []);
      const scope = { sessionId: "A", turnId: "turn-1" };
      stampedDelta("Ithaca");
      handleServerMessage({ type: "error", ...scope, code: "ERROR", message: "Storm" });
      start("chart", scope.turnId);
      input("chart", "Str", scope.turnId);
      input("chart", "ait", scope.turnId);
      handleServerMessage({ type: kind, ...scope, text: "Troy" });
      stampedDelta("Home");
      expect(messages()).toHaveLength(2);
      expect(messages()[0]!.toolCalls[0]!.inputJson).toBe("");
      paint();
      expect(messages()[0]!.toolCalls[0]!.inputJson).toBe("Strait");
      expect(messages()[1]!.parts).toEqual(
        kind === "text_delta"
          ? [{ kind: "text", text: "TroyHome" }]
          : [
              { kind: "thinking", text: "Troy" },
              { kind: "text", text: "Home" },
            ],
      );
      input("chart", "!", scope.turnId);
      complete("chart", scope.turnId);
      expect(messages()[0]!.toolCalls[0]).toMatchObject({
        status: "complete",
        input: { path: scope.turnId },
        inputJson: "Strait!",
      });
      expect(messages()[1]!.toolCalls).toEqual([]);
    });
  }

  for (const late of ["completion", "result"] as const) {
    test(`a late ${late} for a reused ID cannot close a new turn's call`, () => {
      useChatStore.getState().setMessages("A", []);
      stampedDelta("Ithaca");
      start("chart", "turn-1");
      complete("chart", "turn-1");
      handleServerMessage({ type: "status", sessionId: "A", turnId: "turn-1", status: "idle" });
      start("chart", "turn-2");
      if (late === "completion") complete("chart", "turn-1");
      else
        handleServerMessage({
          type: "tool_result",
          sessionId: "A",
          turnId: "turn-1",
          toolUseId: "chart",
          isError: false,
          output: "Troy",
        });
      input("chart", "Strait", "turn-2");
      flushChatDeltas();
      expect(messages().at(-1)!.toolCalls.at(-1)).toMatchObject({
        status: "streaming",
        inputJson: "Strait",
      });
      complete("chart", "turn-2");
      expect(messages().at(-1)!.toolCalls.at(-1)).toMatchObject({
        status: "complete",
        input: { path: "turn-2" },
      });
    });
  }

  for (const late of ["duplicate", "nested", "ambiguous"] as const)
    test(`a ${late} completion cannot consume another same-name call`, () => {
      useChatStore.getState().setMessages("A", []);
      stampedDelta("Ithaca");
      start("chart", "turn-1");
      start("log", "turn-1");
      if (late === "ambiguous") complete("unknown", "turn-1");
      complete("chart", "turn-1");
      if (late === "duplicate") complete("chart", "turn-1");
      if (late === "nested") complete("nested", "turn-1", "voyage");
      input("log", "Strait", "turn-1");
      paint();
      expect(messages()[0]!.toolCalls.map((t) => [t.id, t.status, t.inputJson])).toEqual([
        ["chart", "complete", ""],
        ["log", "streaming", "Strait"],
      ]);
    });

  test("a single unambiguous provider ID transition accepts an unstamped start only once", () => {
    useChatStore.getState().setMessages("A", []);
    stampedDelta("Ithaca");
    start("temporary");
    input("temporary", "Strait", "turn-1");
    complete("chart", "turn-1");
    start("log", "turn-1");
    complete("temporary", "turn-1");
    input("log", "Home");
    complete("log");
    expect(messages()[0]!.toolCalls.map((t) => [t.id, t.status, t.inputJson])).toEqual([
      ["chart", "complete", "Strait"],
      ["log", "complete", "Home"],
    ]);
  });

  function stampedDelta(text: string): void {
    handleServerMessage({
      type: "text_delta",
      text,
      sessionId: "A",
      turnId: "turn-1",
    } as ServerMessage);
  }

  test("stamped deltas after the first frame write the store once per animation frame", () => {
    useChatStore.getState().setMessages("A", []);
    stampedDelta("Hello");
    paint();
    const N = 50;
    expect(
      notifications(() => {
        for (let i = 0; i < N; i++) stampedDelta(` ${i}`);
      }),
    ).toBe(0);
    expect(notifications(() => paint())).toBe(1);
    const msg = useChatStore.getState().buffers.A!.messages[0]!;
    expect(msg.turnId).toBe("turn-1");
    expect(msg.content).toBe("Hello" + Array.from({ length: N }, (_, i) => ` ${i}`).join(""));
  });

  test("stampTurn, setRetry and finishHistoryReplay notify nobody when they change nothing", () => {
    const store = useChatStore.getState();
    store.setMessages("A", []);
    store.startAssistantMessage("A", "turn-1");
    store.stampTurn("A", "turn-1");
    const before = useChatStore.getState().buffers.A;
    expect(before!.messages[0]!.turnId).toBe("turn-1");
    expect(notifications(() => store.stampTurn("A", "turn-1"))).toBe(0);
    expect(notifications(() => store.stampTurn("A", "turn-2"))).toBe(0);
    expect(before!.messages[0]!.retry).toBeUndefined();
    expect(notifications(() => store.setRetry("A", null))).toBe(0);
    expect(before!.replay).toBeUndefined();
    expect(notifications(() => store.finishHistoryReplay("A"))).toBe(0);
    // Nothing was touched, so the buffer's place in the eviction order holds.
    expect(useChatStore.getState().buffers.A).toBe(before);
  });

  test("a call that changes nothing still stamps a journal receipt the message is missing", () => {
    const receipt = { state: "complete", changedFiles: 1 } as unknown as TurnJournalSummary;
    const store = useChatStore.getState();
    store.setMessages("A", []);
    store.startAssistantMessage("A", "turn-1");
    store.stampTurn("A", "turn-1");
    // A replay chunk replaces messages with a direct set that never restamps.
    const buffer = useChatStore.getState().buffers.A!;
    useChatStore.setState({ buffers: { A: { ...buffer, journals: { "turn-1": receipt } } } });
    expect(useChatStore.getState().buffers.A!.messages[0]!.journal).toBeUndefined();

    expect(notifications(() => store.setRetry("A", null))).toBe(1);
    const msg = useChatStore.getState().buffers.A!.messages[0]!;
    expect(msg.journal).toBe(receipt);
    expect(msg.journalLive).toBe(true);
    // Stamped now, so the same call is a no-op again.
    expect(notifications(() => store.setRetry("A", null))).toBe(0);
  });
});

test("the journal index agrees with the forward scan for replay and retry", () => {
  const store = useChatStore.getState();
  store.setMessages("A", []);
  store.startAssistantMessage("A");
  const base = useChatStore.getState().buffers.A!.messages[0]!;
  const messages = [
    { ...base, turnId: "a" },
    { ...base, streamTurnId: "b" },
    { ...base, streamTurnId: "a" },
    { ...base, turnId: "b", streamTurnId: "a" },
    base,
  ];
  const last = lastAssistantIndices(messages);
  messages.forEach((message, index) => {
    const turn = message.turnId ?? message.streamTurnId;
    const visible =
      !turn ||
      !messages
        .slice(index + 1)
        .some(
          (later) => later.role === "assistant" && (later.turnId ?? later.streamTurnId) === turn,
        );
    expect(!turn || last.get(turn) === index).toBe(visible);
  });
});
