/**
 * A tool whose result is the host relay's refusal (#5690), live: the frames a
 * real host sends, through the real handlers, store and MessageBubble. The
 * tool card shows the host's account, never the runtime's text that reads as
 * a failed sign-in, while the host relay refused for another cause; without the host's marker it shows the result as
 * written.
 */
import { registerHostStopDom, unregisterHostStopDom } from "./host-stop-dom.js";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render as renderDom } from "@testing-library/react";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { useStore } from "zustand";
import { MessageBubble } from "../../src/components/chat/message-bubble.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider, useBrainUiRoot } from "../../src/root-context.js";

/** What the Claude runtime returns as WebFetch's result when the relay refuses its model call. */
const RUNTIME_REFUSAL =
  "Failed to authenticate. API Error: 403 Inference network admission refused";
const HOST_ACCOUNT = "The host refused this model request (the turn was cancelled).";
const scoped = { sessionId: "s1", turnId: "turn-ithaca" };

let root: BrainUiRoot;
afterEach(cleanup);
afterEach(() => root.dispose());
beforeAll(registerHostStopDom);
afterAll(unregisterHostStopDom);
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

function Live() {
  const r = useBrainUiRoot();
  const message = useStore(r.stores.chat, (s) =>
    s.buffers.s1?.messages.findLast((m) => m.role === "assistant"),
  );
  return message ? (
    <MessageBubble
      message={message}
      onToolApproval={() => {}}
      onAskUserSubmit={() => {}}
      onAskUserListSubmit={() => {}}
      onAskUserCancel={() => {}}
    />
  ) : null;
}

function fetched(hostRefusal?: string) {
  const send = (frame: ServerMessage) =>
    act(() => {
      root.connection.handleServerMessage(frame);
    });
  root.stores.chat.getState().setActiveSession("s1");
  send({
    type: "session_history",
    sessionId: "s1",
    messages: [{ role: "user", content: "Read the harbour notice", toolCalls: [] }],
  } as ServerMessage);
  send({ type: "status", status: "thinking", ...scoped } as ServerMessage);
  send({
    type: "text_delta",
    text: "Checking the harbour notice. ",
    ...scoped,
  } as ServerMessage);
  send({
    type: "tool_use_start",
    toolUseId: "fetch",
    toolName: "WebFetch",
    ...scoped,
  } as ServerMessage);
  send({
    type: "tool_use_complete",
    toolUseId: "fetch",
    toolName: "WebFetch",
    input: { url: "https://ithaca.example/harbour" },
    ...scoped,
  } as ServerMessage);
  const view = renderDom(
    <BrainUiProvider root={root}>
      <Live />
    </BrainUiProvider>,
  );
  send({
    type: "tool_result",
    toolUseId: "fetch",
    output: RUNTIME_REFUSAL,
    isError: true,
    ...(hostRefusal ? { hostRefusal } : {}),
    ...scoped,
  } as ServerMessage);
  const card = view.container.querySelector('[data-tool-call="fetch"]')!;
  act(() => {
    fireEvent.click(card.querySelector("button")!);
  });
  return card;
}

test("a tool whose result is the host relay's refusal shows the host's account, not the runtime's text", () => {
  const card = fetched(HOST_ACCOUNT);
  expect(card.textContent, "TOOL_CARD_SHOWS_HOST_REFUSAL").toContain(
    `${HOST_ACCOUNT} This tool's result is that refusal.`,
  );
  expect(card.textContent, "NO_AUTH_FAILURE_TEXT").not.toContain("Failed to authenticate");
});

test("without the host's marker the tool shows its result as written", () => {
  const card = fetched();
  expect(card.textContent).toContain(RUNTIME_REFUSAL);
  expect(card.textContent).not.toContain("The host refused");
});
