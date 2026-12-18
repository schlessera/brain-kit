/**
 * A question whose grace window passed (#5691), live and replayed, through
 * the real handlers, store and MessageBubble.
 *
 * The card awaits its answer after the turn ended: it says so, distinctly
 * from a card whose turn ended for good, and its Submit answers the request
 * through the ordinary delivery path. When a later turn ends, it becomes an
 * ended card (#3356): Submit keeps the answer, and only Send as message sends.
 */
import { registerEndedQuestionDom, unregisterEndedQuestionDom } from "./ended-question-dom.js";
registerEndedQuestionDom();
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render as renderDom } from "@testing-library/react";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { ASK_DEFERRED_PAYLOAD } from "@schlessera/brain-ui-sdk/tool-contracts";
import { MessageBubble } from "../../src/components/chat/message-bubble.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider, useBrainUiRoot } from "../../src/root-context.js";
import { useStore } from "zustand";

let root: BrainUiRoot;
afterEach(cleanup);
afterEach(() => root.dispose());
afterAll(unregisterEndedQuestionDom);
beforeEach(() => {
  root = createBrainUiRoot({ storage: null });
  root.stores.chat.setState({
    buffers: {},
    draft: null,
    pendingDraftId: null,
    activeSessionId: null,
    runStates: {},
    deliveries: {},
  });
});

const TURN = "turn-ithaca";
const QUESTIONS = [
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
const TOOL = "mcp__brain-ui__ask_user";

function Asked({ onSubmit, onReask }: { onSubmit: () => void; onReask: (t: string) => void }) {
  const r = useBrainUiRoot();
  const message = useStore(r.stores.chat, (s) =>
    s.buffers.s1?.messages.find((m) => m.askUserExchanges?.length),
  );
  if (!message) return null;
  return (
    <MessageBubble
      message={message}
      onToolApproval={() => {}}
      onAskUserSubmit={onSubmit}
      onAskUserListSubmit={() => {}}
      onAskUserCancel={() => {}}
      onAskUserReask={onReask}
    />
  );
}

function mount() {
  const calls = { submit: 0, reask: [] as string[] };
  const view = renderDom(
    <BrainUiProvider root={root}>
      <Asked onSubmit={() => calls.submit++} onReask={(t) => calls.reask.push(t)} />
    </BrainUiProvider>,
  );
  return { view, calls };
}

const send = (frame: Record<string, unknown>) =>
  act(() => {
    root.connection.handleServerMessage({ sessionId: "s1", ...frame } as ServerMessage);
    root.connection.flushChatDeltas();
  });
const result = (turnId: string) =>
  send({ type: "result", turnId, outcome: "success", durationMs: 1, numTurns: 1, isError: false });

function deferredLive() {
  root.stores.chat.getState().setActiveSession("s1");
  send({
    type: "session_history",
    messages: [{ role: "user", content: "Plan the voyage", toolCalls: [] }],
  });
  send({ type: "status", status: "thinking", turnId: TURN });
  send({ type: "text_delta", text: "Before we sail: ", turnId: TURN });
  send({ type: "tool_use_start", toolUseId: "req-1", toolName: TOOL, turnId: TURN });
  send({
    type: "tool_use_complete",
    toolUseId: "req-1",
    toolName: TOOL,
    input: { questions: QUESTIONS },
    turnId: TURN,
  });
  send({ type: "ask_user_request", requestId: "req-1", questions: QUESTIONS, turnId: TURN });
  send({
    type: "tool_result",
    toolUseId: "req-1",
    output: JSON.stringify(ASK_DEFERRED_PAYLOAD),
    isError: false,
    turnId: TURN,
  });
  send({ type: "text_delta", text: "I will wait for your answer.", turnId: TURN });
  result(TURN);
}

const submitButton = (view: ReturnType<typeof renderDom>) =>
  view.getAllByRole("button").find((b) => (b.textContent ?? "").startsWith("Submit"))!;

test("live: the card awaits its answer after its turn ended, and its Submit answers the request", () => {
  deferredLive();
  const { view, calls } = mount();
  const card = view.container.querySelector("[data-ask-awaiting]")!;
  expect(card, "AWAITING_CARD_DRAWN").not.toBeNull();
  expect(view.container.querySelector("[data-ask-ended]"), "NOT_DRAWN_AS_ENDED").toBeNull();
  expect(card.textContent).toContain("Waiting for your answer");
  expect(card.textContent).not.toContain("before you answered");
  fireEvent.click(view.getByText("Pylos"));
  fireEvent.click(submitButton(view));
  expect(calls, "ANSWER_TAKES_THE_DELIVERY_PATH").toEqual({ submit: 1, reask: [] });
});

test("live: a later turn's end turns it into an ended card with Send as message", () => {
  deferredLive();
  send({ type: "text_delta", text: "Sailing on.", turnId: "turn-later" });
  result("turn-later");
  const { view, calls } = mount();
  expect(view.container.querySelector("[data-ask-awaiting]")).toBeNull();
  const card = view.container.querySelector("[data-ask-ended]")!;
  expect(card).not.toBeNull();
  expect(card.textContent).toContain("The turn ended before you answered");
  fireEvent.click(view.getByText("Pylos"));
  fireEvent.click(submitButton(view));
  expect(calls.submit, "ENDED_SUBMIT_SENDS_NOTHING").toBe(0);
});

test("replayed: ended until the host re-sends it as awaiting", () => {
  root.stores.chat.getState().setActiveSession("s1");
  send({
    type: "session_history",
    messages: [
      { role: "user", content: "Plan the voyage", toolCalls: [] },
      {
        role: "assistant",
        content: "I will wait for your answer.",
        toolCalls: [
          {
            id: "req-1",
            name: TOOL,
            input: { questions: QUESTIONS },
            output: JSON.stringify(ASK_DEFERRED_PAYLOAD),
            isError: false,
          },
        ],
      },
    ],
  });
  const { view } = mount();
  expect(view.container.querySelector("[data-ask-ended]")).not.toBeNull();
  send({
    type: "ask_user_request",
    requestId: "req-1",
    questions: QUESTIONS,
    turnId: TURN,
    awaiting: true,
  });
  expect(view.container.querySelector("[data-ask-ended]")).toBeNull();
  expect(view.container.querySelector("[data-ask-awaiting]")?.textContent).toContain(
    "Waiting for your answer",
  );
});
