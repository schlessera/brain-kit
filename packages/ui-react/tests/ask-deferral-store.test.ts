/**
 * A deferred question in the client (#5691): the card awaits its answer after
 * its turn ended, ends as the host ends it, and is rebuilt from history as
 * answered from the late answer's message, or as ended until the host says it
 * still awaits.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  AskUserQuestion,
  ServerMessage,
  SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { ASK_DEFERRED_PAYLOAD, askAnswerMessage } from "@schlessera/brain-ui-sdk/tool-contracts";
import { createBrainUiRoot, type BrainUiRoot } from "../src/root";
import { takeComposerTextAsAnswer } from "../src/lib/ask-user-typed";

let root: BrainUiRoot;
const SID = "odysseus-harbour";
const QUESTIONS: AskUserQuestion[] = [
  {
    question: "Which harbour first?",
    header: "Harbour",
    multiSelect: false,
    options: [
      { label: "Ithaca", description: "Home" },
      { label: "Pylos", description: "Nestor’s court" },
    ],
  },
];
const DEFERRED = JSON.stringify(ASK_DEFERRED_PAYLOAD);

// Each case reuses the turn ids. The connection remembers ended turns
// even after a buffer is cleared, so give each case its own connection.
beforeEach(() => {
  root = createBrainUiRoot({ storage: null });
  root.stores.chat.getState().setActiveSession(SID);
});
afterEach(() => root.dispose());
const frame = (msg: Record<string, unknown>) =>
  root.connection.handleServerMessage({ sessionId: SID, ...msg } as ServerMessage);
const exchange = (requestId: string) =>
  root.stores.chat
    .getState()
    .buffers[SID]!.messages.flatMap((m) => m.askUserExchanges ?? [])
    .find((e) => e.requestId === requestId);
const result = (turnId: string) =>
  frame({ type: "result", turnId, outcome: "success", durationMs: 1, numTurns: 1, isError: false });

/** A live turn asks, the window passes, and the model ends its turn. */
function deferredLive(requestId = "toolu_ask", turnId = "turn-1") {
  frame({ type: "text_delta", turnId, text: "Before we sail: " });
  frame({
    type: "tool_use_start",
    turnId,
    toolUseId: requestId,
    toolName: "mcp__brain-ui__ask_user",
  });
  frame({
    type: "tool_use_complete",
    turnId,
    toolUseId: requestId,
    toolName: "mcp__brain-ui__ask_user",
    input: { questions: QUESTIONS },
  });
  frame({ type: "ask_user_request", turnId, requestId, questions: QUESTIONS });
  frame({ type: "tool_result", turnId, toolUseId: requestId, output: DEFERRED, isError: false });
  frame({ type: "text_delta", turnId, text: "I will wait for your answer." });
  result(turnId);
  root.connection.flushChatDeltas();
}

describe("a deferred question, live", () => {
  test("outlives its turn's end as awaiting, and takes no composer text", () => {
    deferredLive();
    expect(exchange("toolu_ask")).toMatchObject({ deferred: true, awaiting: true });
    expect(exchange("toolu_ask")?.terminal).toBeUndefined();
    expect(exchange("toolu_ask")?.cancelled).toBeUndefined();
    // An idle status after the result ends nothing either.
    frame({ type: "status", turnId: "turn-1", status: "idle" });
    expect(exchange("toolu_ask")).toMatchObject({ awaiting: true });
    const sent: unknown[] = [];
    const state = root.stores.chat.getState();
    expect(takeComposerTextAsAnswer(state, SID, "Ithaca", (a) => sent.push(a))).toBe(false);
    expect(sent, "COMPOSER_TEXT_IS_AN_ORDINARY_MESSAGE").toEqual([]);
  });

  test("ends when a later turn in the chat ends", () => {
    deferredLive();
    frame({ type: "text_delta", turnId: "turn-2", text: "Sailing on." });
    result("turn-2");
    expect(exchange("toolu_ask")).toMatchObject({ terminal: true, cancelled: true });
    expect(exchange("toolu_ask")?.awaiting).toBeUndefined();
  });

  test("ends when a later turn asks again", () => {
    deferredLive();
    frame({ type: "text_delta", turnId: "turn-2", text: "One more." });
    frame({
      type: "ask_user_request",
      turnId: "turn-2",
      requestId: "toolu_ask_2",
      questions: QUESTIONS,
    });
    expect(exchange("toolu_ask")).toMatchObject({ terminal: true });
    expect(exchange("toolu_ask_2")?.awaiting).toBeUndefined();
  });

  test("an accepted answer marks the turn it starts and stops awaiting", () => {
    deferredLive();
    root.stores.chat
      .getState()
      .submitAskUserAnswers(SID, "toolu_ask", { [QUESTIONS[0]!.question]: "Ithaca" });
    frame({
      type: "ask_answer_receipt",
      requestId: "toolu_ask",
      submissionId: "sub-1",
      state: "accepted",
      turnId: "turn-1",
    });
    const messages = root.stores.chat.getState().buffers[SID]!.messages;
    expect(messages.at(-1)).toMatchObject({ role: "user", source: "ask_answer" });
    expect(exchange("toolu_ask")?.awaiting).toBeUndefined();
    // A replayed receipt adds nothing.
    frame({
      type: "ask_answer_receipt",
      requestId: "toolu_ask",
      submissionId: "sub-1",
      state: "accepted",
      turnId: "turn-1",
    });
    expect(root.stores.chat.getState().buffers[SID]!.messages).toHaveLength(messages.length);
    // The answer turn's end leaves the answered card answered.
    frame({ type: "text_delta", turnId: "turn-2", text: "Ithaca it is." });
    result("turn-2");
    expect(exchange("toolu_ask")).toMatchObject({
      answers: { [QUESTIONS[0]!.question]: "Ithaca" },
    });
    expect(exchange("toolu_ask")?.terminal).toBeUndefined();
  });
});

describe("a late answer queued behind a turn still finishing", () => {
  test("its turn's start replaces the answer's message instead of drawing it twice", () => {
    deferredLive();
    root.stores.chat
      .getState()
      .submitAskUserAnswers(SID, "toolu_ask", { [QUESTIONS[0]!.question]: "Ithaca" });
    frame({
      type: "ask_answer_receipt",
      requestId: "toolu_ask",
      submissionId: "sub-1",
      state: "accepted",
      turnId: "turn-1",
    });
    const text = askAnswerMessage("toolu_ask", { kind: "ask_user", answers: { q1: "Ithaca" } });
    frame({ type: "session_queue", followUps: [] });
    frame({
      type: "session_queue",
      followUps: [],
      started: {
        id: "queued-answer",
        turnId: "turn-2",
        text,
        source: "ask_answer",
        queuedAt: 0,
      },
    });
    const answers = root.stores.chat
      .getState()
      .buffers[SID]!.messages.filter((m) => m.source === "ask_answer");
    expect(answers, "ONE_ANSWER_MESSAGE").toHaveLength(1);
    expect(answers[0]!.content).toBe(text);
  });
});

describe("a late answer lost before its turn (#6497)", () => {
  const PAYLOAD = { kind: "ask_user" as const, answers: { [QUESTIONS[0]!.question]: "Ithaca" } };

  /** The card answered from here, the host's receipt accepted, as the answer queue leaves it. */
  function answeredHere(submissionId = "sub-1") {
    deferredLive();
    const state = root.stores.chat.getState();
    state.submitAskUserAnswers(SID, "toolu_ask", PAYLOAD.answers);
    state.setDelivery("toolu_ask", {
      requestId: "toolu_ask",
      submissionId,
      sessionId: SID,
      state: "answered",
      payload: PAYLOAD,
      submittedAt: 1,
    });
    frame({
      type: "ask_answer_receipt",
      requestId: "toolu_ask",
      submissionId,
      state: "accepted",
      turnId: "turn-1",
    });
    expect(root.stores.chat.getState().buffers[SID]!.messages.at(-1)).toMatchObject({
      source: "ask_answer",
    });
  }
  const answerMessages = () =>
    root.stores.chat.getState().buffers[SID]!.messages.filter((m) => m.source === "ask_answer");

  test("the host re-sending it as awaiting, after the stopped turn's end, opens the card again", () => {
    answeredHere();
    // The turn it queued behind was stopped; its end ends nothing here.
    frame({ type: "text_delta", turnId: "turn-2", text: "Checking the rigging" });
    frame({
      type: "result",
      turnId: "turn-2",
      outcome: "cancelled",
      durationMs: 1,
      numTurns: 1,
      isError: false,
    });
    frame({
      type: "ask_user_request",
      turnId: "turn-1",
      requestId: "toolu_ask",
      questions: QUESTIONS,
      awaiting: true,
    });
    expect(exchange("toolu_ask"), "CARD_AWAITS_AGAIN").toMatchObject({
      deferred: true,
      awaiting: true,
    });
    expect(exchange("toolu_ask")?.answers, "LOST_ANSWER_CLEARED").toBeUndefined();
    expect(exchange("toolu_ask")?.terminal).toBeUndefined();
    expect(root.stores.chat.getState().deliveries.toolu_ask, "NOT_SHOWN_ANSWERED").toBeUndefined();
    expect(answerMessages(), "ANSWER_MESSAGE_WITHDRAWN").toEqual([]);
  });

  for (const outcome of ["awaiting again", "closed"] as const) {
    test(`lost after its turn was announced, the answer's message leaves the transcript (${outcome})`, () => {
      answeredHere();
      // Its turn started: the started message replaced the receipt's.
      const text = askAnswerMessage("toolu_ask", {
        kind: "ask_user",
        answers: { q1: "Ithaca" },
      });
      frame({
        type: "session_queue",
        followUps: [],
        started: { id: "queued-answer", turnId: "turn-2", text, source: "ask_answer", queuedAt: 0 },
      });
      expect(answerMessages()).toHaveLength(1);
      // The turn failed before the backend read it: the host gives the question back.
      if (outcome === "awaiting again")
        frame({
          type: "ask_user_request",
          turnId: "turn-1",
          requestId: "toolu_ask",
          questions: QUESTIONS,
          awaiting: true,
        });
      else
        frame({
          type: "ask_answer_receipt",
          requestId: "toolu_ask",
          submissionId: "sub-1",
          state: "closed",
          reason: "ended",
          turnId: "turn-1",
        });
      expect(answerMessages(), "STARTED_ANSWER_MESSAGE_WITHDRAWN").toEqual([]);
    });
  }

  test("on another device, the started answer message leaves when the host says the question awaits again", () => {
    deferredLive();
    const text = askAnswerMessage("toolu_ask", { kind: "ask_user", answers: { q1: "Ithaca" } });
    frame({
      type: "session_queue",
      followUps: [],
      started: { id: "queued-answer", turnId: "turn-2", text, source: "ask_answer", queuedAt: 0 },
    });
    expect(answerMessages()).toHaveLength(1);
    frame({
      type: "ask_user_request",
      turnId: "turn-1",
      requestId: "toolu_ask",
      questions: QUESTIONS,
      awaiting: true,
    });
    expect(answerMessages(), "PHANTOM_ANSWER_WITHDRAWN").toEqual([]);
    expect(exchange("toolu_ask")).toMatchObject({ awaiting: true });
  });

  test("on another device, the started answer message leaves when the sender is told the question ended", () => {
    deferredLive();
    const text = askAnswerMessage("toolu_ask", { kind: "ask_user", answers: { q1: "Ithaca" } });
    frame({
      type: "session_queue",
      followUps: [],
      started: { id: "queued-answer", turnId: "turn-2", text, source: "ask_answer", queuedAt: 0 },
    });
    expect(answerMessages()).toHaveLength(1);
    // This device holds no delivery for that submission: another tab or device of the login sent it.
    frame({
      type: "ask_answer_receipt",
      requestId: "toolu_ask",
      submissionId: "sub-elsewhere",
      state: "closed",
      reason: "ended",
      turnId: "turn-1",
    });
    expect(answerMessages(), "PHANTOM_ANSWER_WITHDRAWN_ON_END").toEqual([]);
    expect(
      root.stores.chat.getState().deliveries.toolu_ask,
      "NO_DELIVERY_INVENTED",
    ).toBeUndefined();
  });

  test("another device's answer that went through keeps its message on a closed receipt that is not an end", () => {
    deferredLive();
    const text = askAnswerMessage("toolu_ask", { kind: "ask_user", answers: { q1: "Ithaca" } });
    frame({
      type: "session_queue",
      followUps: [],
      started: { id: "queued-answer", turnId: "turn-2", text, source: "ask_answer", queuedAt: 0 },
    });
    frame({
      type: "ask_answer_receipt",
      requestId: "toolu_ask",
      submissionId: "sub-here",
      state: "closed",
      reason: "answered_elsewhere",
      turnId: "turn-1",
    });
    expect(answerMessages(), "ANSWER_THAT_WENT_THROUGH_KEPT").toHaveLength(1);
  });

  test("a re-sent awaiting request that crosses an answer not yet confirmed leaves that answer", () => {
    deferredLive();
    const state = root.stores.chat.getState();
    state.submitAskUserAnswers(SID, "toolu_ask", PAYLOAD.answers);
    state.setDelivery("toolu_ask", {
      requestId: "toolu_ask",
      submissionId: "sub-1",
      sessionId: SID,
      state: "awaiting",
      payload: PAYLOAD,
      submittedAt: 1,
    });
    frame({
      type: "ask_user_request",
      turnId: "turn-1",
      requestId: "toolu_ask",
      questions: QUESTIONS,
      awaiting: true,
    });
    expect(exchange("toolu_ask")?.answers).toEqual(PAYLOAD.answers);
    expect(root.stores.chat.getState().deliveries.toolu_ask?.state).toBe("awaiting");
  });

  test("closed after it was accepted, the card offers Send as message with the answer", () => {
    answeredHere();
    frame({
      type: "ask_answer_receipt",
      requestId: "toolu_ask",
      submissionId: "sub-1",
      state: "closed",
      reason: "ended",
      turnId: "turn-1",
    });
    expect(root.stores.chat.getState().deliveries.toolu_ask).toMatchObject({
      state: "closed",
      reason: "ended",
      payload: PAYLOAD,
    });
    expect(exchange("toolu_ask")?.answers).toEqual(PAYLOAD.answers);
    expect(answerMessages(), "ANSWER_MESSAGE_WITHDRAWN").toEqual([]);
    // Another submission's receipt changes nothing.
    root.stores.chat.getState().setDelivery("toolu_ask", {
      requestId: "toolu_ask",
      submissionId: "sub-1",
      sessionId: SID,
      state: "answered",
      payload: PAYLOAD,
      submittedAt: 1,
    });
    frame({
      type: "ask_answer_receipt",
      requestId: "toolu_ask",
      submissionId: "sub-other",
      state: "closed",
      reason: "ended",
      turnId: "turn-1",
    });
    expect(root.stores.chat.getState().deliveries.toolu_ask?.state, "OTHER_SUBMISSION").toBe(
      "answered",
    );
  });
});

describe("a deferred question, replayed", () => {
  const asked: SessionHistoryMessage[] = [
    { role: "user", content: "Ask me where to sail", toolCalls: [] },
    {
      role: "assistant",
      content: "I will wait for your answer.",
      toolCalls: [
        {
          id: "toolu_ask",
          name: "mcp__brain-ui__ask_user",
          input: { questions: QUESTIONS },
          output: DEFERRED,
          isError: false,
        },
      ],
    },
  ];

  test("reads as ended until the host re-sends it as awaiting", () => {
    root.connection.handleServerMessage({
      type: "session_history",
      sessionId: SID,
      messages: asked,
    });
    expect(exchange("toolu_ask")).toMatchObject({ deferred: true, terminal: true });
    expect(exchange("toolu_ask")?.answers).toBeUndefined();
    frame({
      type: "ask_user_request",
      turnId: "turn-1",
      requestId: "toolu_ask",
      questions: QUESTIONS,
      awaiting: true,
    });
    expect(exchange("toolu_ask")).toMatchObject({
      deferred: true,
      awaiting: true,
      turnId: "turn-1",
    });
    expect(exchange("toolu_ask")?.terminal).toBeUndefined();
  });

  test("is answered from the late answer's message, which draws as the answer's turn", () => {
    root.connection.handleServerMessage({
      type: "session_history",
      sessionId: SID,
      messages: [
        ...asked,
        {
          role: "user",
          content: askAnswerMessage("toolu_ask", {
            kind: "ask_user",
            answers: { q1: "Pylos" },
            notes: { q1: "Ask Nestor" },
          }),
          source: "ask_answer",
          toolCalls: [],
        },
        { role: "assistant", content: "Pylos it is.", toolCalls: [] },
      ],
    });
    expect(exchange("toolu_ask")).toMatchObject({
      answers: { [QUESTIONS[0]!.question]: "Pylos" },
      annotations: { [QUESTIONS[0]!.question]: { notes: "Ask Nestor" } },
    });
    expect(exchange("toolu_ask")?.terminal).toBeUndefined();
  });

  test("a typed message shaped like an answer answers nothing", () => {
    root.connection.handleServerMessage({
      type: "session_history",
      sessionId: SID,
      messages: [
        ...asked,
        {
          role: "user",
          content: askAnswerMessage("toolu_ask", { kind: "ask_user", answers: { q1: "Pylos" } }),
          toolCalls: [],
        },
      ],
    });
    expect(exchange("toolu_ask")?.answers).toBeUndefined();
  });
});
