import { registerGoogleApprovalDom, unregisterGoogleApprovalDom } from "./google-approval-dom.js";
registerGoogleApprovalDom();
import { afterAll, afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import * as framerMotion from "framer-motion";
import type { ReactNode } from "react";
import type { ClientMessage } from "@schlessera/brain-ui-sdk/protocol";
import {
  GOOGLE_MAIL_APPROVAL_SCHEMA,
  type GoogleMailApproval,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { ApprovalCard, approvalOutcome } from "../../src/components/activity/approval-card.js";
import { ActivityPage } from "../../src/components/activity/activity-page.js";
import { SubagentView } from "../../src/components/chat/subagent-view.js";
import { ToolPermissionCard } from "../../src/components/chat/tool-permission-card.js";
import { expectTimelineApproval } from "./timeline-approval.js";
import { openTimelineRow, timelineHeader, visibleElement } from "./timeline-row.js";
import { ToolMessage } from "../tool-message.js";
import { googleCalendarApprovalProps } from "../../src/components/chat/google-calendar-approval.js";
import { calendarApprovalTime } from "../../src/components/chat/renderers/calendar-mapping.js";
import { googleMailApprovalProps } from "../../src/components/chat/google-mail-approval.js";
import { activeChat, useChatStore, type ToolCall } from "../../src/stores/chat-store.js";
import { replyToToolApproval } from "../../src/lib/tool-approval.js";
import { createConversationPermissions } from "../../src/voice/conversation-permissions.js";
import { GMAIL_TOOL_NAMES } from "@schlessera/brain-ui-sdk/tool-contracts";
import { calendarApproval, guest, other, owner } from "../fixtures/calendar-approval.js";
import { googleApproval } from "../fixtures/google-approval.js";
import { WsHost } from "../../../ui-server/src/ws/host.js";
import { handleClientMessage as dispatch } from "../../../ui-server/src/ws/dispatch.js";
import { createStaticBackendRegistry } from "../../../ui-server/src/agent/backend.js";
import { createSessionCatalog } from "../../../ui-server/src/ws/session-catalog.js";
import { createUiDb } from "../../../ui-server/src/db/client.js";
import { createActivityStore } from "../../../ui-server/src/activity/store.js";
import { createActivityStream } from "../../../ui-server/src/activity/stream.js";
import { recordGovernanceEvent } from "../../../ui-server/src/governance/events.js";
import { makeFakeBackend } from "../../../ui-server/tests/helpers/fake-backend.js";
import { hostBrain } from "../../../ui-server/tests/helpers/host-brain.js";
import { testAuthorization, testPrincipal } from "../../../ui-server/tests/helpers/principal.js";

const roots: BrainUiRoot[] = [];
/**
 * The root's provider with animations skipped, as `gmail-tools.test.tsx` draws it: a row that settles
 * animates its details closed, and happy-dom rejects a cancelled animation's `finished` promise, which a
 * test that ends mid-animation would leave to the next. Read through the namespace, for the reason given there.
 */
const MotionConfig = (framerMotion as Partial<typeof framerMotion>).MotionConfig;
const Provided = ({ root, children }: { root: BrainUiRoot; children: ReactNode }) => (
  <BrainUiProvider root={root}>
    {MotionConfig ? <MotionConfig skipAnimations>{children}</MotionConfig> : children}
  </BrainUiProvider>
);
/** A Google read card's choice, or a mail card's standing flag, as a card hands it to the reply path. */
type Choice = boolean | { choice: string; forSession?: boolean };
/** The request the store holds under `id` now: what a card drawn from the current store hands the reply path. */
function held(root: BrainUiRoot, id: string): ToolCall {
  return (
    activeChat(root.stores.chat.getState())
      .messages.flatMap((m) => m.toolCalls)
      .find((call) => call.id === id) ?? {
      id,
      name: "",
      input: {},
      inputJson: "",
      status: "pending_approval",
    }
  );
}
/** Undone after each test, last first: a socket scene's connection lease and the `WebSocket` it replaced. */
const teardowns: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const undo of teardowns.splice(0).reverse()) undo();
  for (const root of roots.splice(0)) root.dispose();
});
afterAll(unregisterGoogleApprovalDom);

function scene(
  input: Record<string, unknown> = googleApproval(),
  timeline = false,
  sessionId: string | null = null,
  surface?: "actions" | "subagent" | "restored",
) {
  const inTimeline = timeline && (surface === undefined || surface === "restored");
  const toolName =
    input.operation === "calendar.event.respond"
      ? "brain_google_calendar_respond"
      : String(input.operation).startsWith("calendar.")
        ? "brain_google_calendar_event"
        : "brain_google_gmail_modify";
  const root = createBrainUiRoot({
    storage: null,
    request: async () => {
      throw new Error("No approval lookup");
    },
  });
  roots.push(root);
  root.stores.ui.getState().setSingleKeyShortcuts(true);
  if (sessionId) root.stores.chat.getState().setActiveSession(sessionId);
  if (sessionId && surface === "restored") {
    root.connection.handleServerMessage({
      type: "session_history",
      sessionId,
      messages: [{ role: "user", content: "Prepare the voyage home", toolCalls: [] }],
    });
    root.connection.handleServerMessage({
      type: "tool_approval_request",
      sessionId,
      turnId: "turn-ithaca",
      toolUseId: "google-card",
      toolName,
      input,
      kind: "google",
      rememberable: false,
    });
  } else {
    root.stores.chat
      .getState()
      .requestToolApproval(
        sessionId,
        "google-card",
        toolName,
        input,
        undefined,
        "google",
        false,
        "turn-ithaca",
      );
  }
  const span = {
    spanId: "ithaca-agent",
    runId: "ithaca-run",
    kind: "subagent" as const,
    origin: "session" as const,
    name: "Agent",
    startedAt: 0,
  };
  const child = {
    ...span,
    spanId: "google-card",
    parentSpanId: span.spanId,
    kind: "tool" as const,
    name: "gmail",
  };
  root.stores.activity.setState({
    spans: { [span.runId]: { [span.spanId]: span, [child.spanId]: child } },
    spanRun: { [span.spanId]: span.runId, [child.spanId]: child.runId },
  });
  const sent: ClientMessage[] = [];
  root.connection.send = (frame) => {
    sent.push(frame);
    return true;
  };
  const reply = (drawn: ToolCall, approved: boolean, always?: boolean, forSession?: Choice) =>
    replyToToolApproval(root, sessionId, root.connection.send, drawn, approved, always, forSession);
  /** A press on a card drawn for the request the store holds now. */
  const decide = (id: string, approved: boolean, always?: boolean, forSession?: Choice) =>
    reply(held(root, id), approved, always, forSession);
  function View() {
    const messages = useChatStore((s) => activeChat(s).messages);
    const calls = messages.flatMap((m) => m.toolCalls);
    if (surface === "subagent") return <SubagentView spanId={span.spanId} onApproval={reply} />;
    if (surface === "actions")
      return (
        <ApprovalCard
          tool={calls[0]!}
          origin="Ithaca"
          keys
          onDecide={(approved, always, scope, choice) => {
            const answer = approvalOutcome(
              calls[0],
              "google-card",
              approved,
              always,
              scope,
              choice,
            );
            if (answer.frame) root.connection.send(answer.frame);
          }}
        />
      );
    return inTimeline ? (
      <ToolMessage live toolCalls={calls} onApproval={reply} />
    ) : (
      <ToolPermissionCard toolCall={calls[0]!} onApproval={reply} />
    );
  }
  const view = render(
    <BrainUiProvider root={root}>
      <View />
      <textarea data-composer />
    </BrainUiProvider>,
  );
  if (inTimeline) expectTimelineApproval(view.container, "google-card");
  return {
    root,
    sent,
    view,
    decide,
    card: () => view.container.querySelector<HTMLElement>("[data-approval-card]")!,
  };
}

test.each([false, true])("standing choice uses the exact offered flag, tainted=%s", (tainted) => {
  const input = googleApproval("gmail.modify", tainted);
  expect(GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(input).success).toBe(true);
  const s = scene(input);
  fireEvent.click(s.view.getByRole("button", { name: tainted ? /for this chat/ : /Always allow/ }));
  expect(s.sent).toEqual([
    {
      type: "tool_approval",
      toolUseId: "google-card",
      channel: "card",
      turnId: "turn-ithaca",
      ...(tainted ? { forSession: true } : { always: true }),
    },
  ]);
});

test.each(["gmail.draft.send", "gmail.trash"] as const)(
  "%s has no allow key or standing choice, but d denies",
  (operation) => {
    const s = scene(googleApproval(operation, true));
    expect(s.view.container.querySelector("[data-kit-approval-card]")).not.toBeNull();
    expect(s.view.queryByRole("button", { name: /Always allow|for this chat/ })).toBeNull();
    fireEvent.keyDown(s.card(), { key: "a" });
    expect(s.sent).toEqual([]);
    fireEvent.keyDown(s.card(), { key: "d" });
    expect(s.sent).toEqual([
      {
        type: "tool_denial",
        toolUseId: "google-card",
        channel: "card",
        turnId: "turn-ithaca",
        message: "Denied by user",
      },
    ]);
  },
);
test.each(["gmail.draft.send", "gmail.trash"] as const)(
  "%s allows once with neither standing flag",
  (operation) => {
    const s = scene(googleApproval(operation));
    const allow = s.view.container.querySelector<HTMLElement>(
      "[data-kit-approval-actions] :is(button, [role=button])",
    )!;
    fireEvent.click(allow);
    expect(s.sent).toEqual([
      { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
    ]);
  },
);
test("a send card maps exactly the send_message fields: From the account, Gmail's signature off, no Reply-To or send-as row", () => {
  const base = googleApproval("gmail.draft.send") as Extract<
    GoogleMailApproval,
    { operation: "gmail.draft.send" }
  >;
  const card = { ...base, payload: { ...base.payload, thread_id: "18abc123" } };
  expect(GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(card).success).toBe(true);
  const props = googleMailApprovalProps(card);
  expect(props, "MAPPER_SEND_FIELDS").toEqual({
    tainted: false,
    operation: "gmail.draft.send",
    effect: "irreversible",
    threadId: "18abc123",
    recipientMatches: [
      { field: "to", address: "penelope@ithaca.example", entry: "*@ithaca.example" },
    ],
    message: {
      from: { address: "odysseus@ithaca.example", displayName: null },
      to: [{ address: "penelope@ithaca.example", displayName: null }],
      cc: [],
      bcc: [],
      subject: "The voyage home",
      body: "Penelope,\n\nThe crew is ready to sail.\nOdysseus",
    },
  });
  const shown = scene(card).view.container;
  expect(
    shown.querySelector("[data-google-signature-off]")?.textContent,
    "RENDER_SEND_SIGNATURE_OFF",
  ).toBe("Your connected account. Gmail's signature is off.");
  expect(
    [...shown.querySelectorAll(".bk-gma-env > dt")].map((dt) => dt.textContent),
    "RENDER_SEND_NO_REPLY_TO",
  ).toEqual(["From", "To", "Subject", "In reply to"]);
  expect(shown.querySelector("[data-google-thread-id]")?.textContent, "RENDER_SEND_THREAD").toBe(
    "18abc123",
  );
  // A payload with a Reply-To or a send-as is no send card: the schema refuses both before the card.
  const replyTo = {
    ...card,
    payload: {
      ...card.payload,
      message: { ...card.payload.message, reply_to: [card.payload.message.from] },
    },
  };
  expect(GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(replyTo).success, "SCHEMA_SEND_NO_REPLY_TO").toBe(
    false,
  );
  expect(
    GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse({
      ...card,
      payload: { ...card.payload, send_as: card.payload.message.from },
    }).success,
    "SCHEMA_SEND_NO_SEND_AS",
  ).toBe(false);
  expect(
    GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse({
      ...card,
      operation: "gmail.draft.delete",
      payload: { draft_id: "r123", digest: "a".repeat(64) },
    }).success,
    "SCHEMA_NO_DRAFT_DELETE",
  ).toBe(false);
});
test("a reply card carries the original Google quotes, and an update card why its undo is unavailable, into the props and onto the screen", () => {
  const base = googleApproval("gmail.draft.save") as Extract<
    GoogleMailApproval,
    { operation: "gmail.draft.save" }
  >;
  const original = "The loom is still not finished.\nCome home before the last of the wool.";
  const reply = {
    ...base,
    payload: {
      ...base.payload,
      action: "reply" as const,
      thread_id: "18abc123",
      quoted_original: {
        appended_by: "google" as const,
        message_id: "18abc123",
        body_text: original,
      },
    },
  };
  const undo = { reason: "snapshot_not_restorable" as const, fields: ["body" as const] };
  const update = {
    ...base,
    effect: "irreversible" as const,
    offers: { allow_always: false, allow_for_session: false },
    payload: {
      ...base.payload,
      action: "update" as const,
      draft_id: "r123",
      undo_unavailable: undo,
    },
  };
  expect([
    GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(reply).success,
    GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(update).success,
  ]).toEqual([true, true]);
  expect(googleMailApprovalProps(reply), "MAPPER_QUOTED_ORIGINAL").toMatchObject({
    action: "reply",
    quotedOriginal: { messageId: "18abc123", body: original },
  });
  expect(googleMailApprovalProps(update), "MAPPER_UNDO_UNAVAILABLE").toMatchObject({
    action: "update",
    undoUnavailable: undo,
  });
  // Neither appears where the host sent neither.
  expect(googleMailApprovalProps(base), "MAPPER_NEITHER").toMatchObject({
    quotedOriginal: null,
    undoUnavailable: null,
  });
  const shown = scene(reply);
  const quoted = shown.view.container.querySelector("[data-google-quoted-original]");
  expect(quoted, "RENDER_QUOTED_ORIGINAL").not.toBeNull();
  expect(quoted!.textContent, "RENDER_QUOTED_ORIGINAL_TEXT").toContain(
    "Come home before the last of the wool.",
  );
  expect(quoted!.textContent).toContain("Quoted by Google");
  cleanup();
  expect(
    scene(update).view.container.querySelector("[data-google-undo-unavailable]")?.textContent,
    "RENDER_UNDO_UNAVAILABLE",
  ).toBe("Brain can't undo this: Gmail won't take the draft's old body back as it was.");
});

test("a reversible card with no offer has no standing choice", () => {
  const input = googleApproval();
  input.offers = { allow_always: false, allow_for_session: false };
  const s = scene(input);
  expect(s.view.container.textContent).toContain("Only your mailbox");
  expect(s.view.queryByRole("button", { name: /Always allow|for this chat/ })).toBeNull();
  act(() => {
    s.decide("google-card", true, true, true);
  });
  expect(s.sent).toEqual([
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ]);
});
/** A trash the host can undo (#6003). */
const restorableTrash = (tainted = false) =>
  ({ ...googleApproval("gmail.trash", tainted), effect: "reversible" }) as GoogleMailApproval;
test.each([false, true])(
  "a trash the host can undo has no allow key in the chat (tainted %p): a sends nothing, d denies, its button allows",
  (tainted) => {
    pointer(true);
    const s = scene(restorableTrash(tainted));
    const labels = approvalButtons(s.card()).map(
      (button) => button.querySelector("span")?.textContent ?? "",
    );
    expect(labels.slice(0, 2), "CHAT_TRASH_PRINTS_D_ONLY").toEqual([
      "Move 1 to Trash",
      "Don't trash d",
    ]);
    fireEvent.keyDown(s.card(), { key: "a" });
    expect(s.sent, "CHAT_TRASH_A_UNBOUND").toEqual([]);
    fireEvent.keyDown(s.card(), { key: "d" });
    expect(s.sent, "CHAT_TRASH_D_DENIES").toMatchObject([{ type: "tool_denial" }]);
    const other = scene(restorableTrash(tainted));
    fireEvent.click(approvalButtons(other.card())[0]!);
    expect(other.sent, "CHAT_TRASH_BUTTON_ALLOWS").toEqual([
      { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
    ]);
  },
);
test("a trash the host can undo shows as reversible, says how, and still has no standing choice", () => {
  const input = { ...googleApproval("gmail.trash"), effect: "reversible" } as GoogleMailApproval;
  expect(GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(input).success).toBe(true);
  expect(googleMailApprovalProps(input).effect, "MAPPER_TRASH_EFFECT").toBe("reversible");
  const s = scene(input);
  expect(s.view.container.textContent, "RENDER_TRASH_RESTORABLE").toContain(
    "Brain records how to put them back.",
  );
  expect(s.view.queryByRole("button", { name: /Always allow|for this chat/ })).toBeNull();
  act(() => {
    s.decide("google-card", true, true, true);
  });
  expect(s.sent, "TRASH_NO_STANDING_REPLY").toEqual([
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ]);
});
test.each(["double press", "key plus press"])(
  "local answer-once guard: %s before the store settles",
  (gesture) => {
    const root = createBrainUiRoot({ storage: null });
    roots.push(root);
    root.stores.ui.getState().setSingleKeyShortcuts(true);
    const replies: unknown[] = [];
    const tool = {
      id: "g",
      name: "brain_google_gmail_modify",
      status: "pending_approval" as const,
      approvalKind: "google" as const,
      input: googleApproval(),
      inputJson: "",
    };
    const view = render(
      <BrainUiProvider root={root}>
        <ToolPermissionCard
          toolCall={tool}
          onApproval={(drawn, ...args) => {
            replies.push([drawn.id, ...args]);
          }}
        />
      </BrainUiProvider>,
    );
    const card = view.container.querySelector<HTMLElement>("[data-approval-card]")!;
    const allow = view.container.querySelector<HTMLElement>(
      "[data-kit-approval-actions] :is(button, [role=button])",
    )!;
    if (gesture === "double press") fireEvent.click(allow);
    else fireEvent.keyDown(card, { key: "a" });
    fireEvent.click(allow);
    expect(replies).toEqual([["g", true, undefined]]);
  },
);
test("reversible a plus a press sends exactly one frame", () => {
  const s = scene();
  const card = s.card();
  const allow = s.view.container.querySelector<HTMLElement>(
    "[data-kit-approval-actions] :is(button, [role=button])",
  )!;
  fireEvent.keyDown(card, { key: "a" });
  fireEvent.click(allow);
  expect(s.sent).toEqual([
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ]);
  expect(s.card()).toBeNull();
});
/** The host's end of the socket (#5471): what the real client sent, and the frames the host delivers. */
class HostSocket {
  static last: HostSocket | undefined;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];
  constructor(readonly url = "") {
    HostSocket.last = this;
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
}

/** A `google` card this client reads as neither a read nor a mail write, and that does not name itself a read (#5471). */
const UNREADABLE = { operation: "gmail.modify", payload: { message_ids: ["invalid"] } };
/** A `google` card that names itself a read but does not read as one (#5366, #5483): its `choices` are not a list. */
const UNREADABLE_READ = {
  request: "read",
  operation: "gmail.thread.get",
  tool: "get_thread",
  arguments: { threadId: "ithaca-loom-thread" },
  choices: "ALLOW_ONCE",
  sessionGrant: true,
};
/** The chat's one answer to a card it cannot read, as the host receives it: the client echoes the request's turn (#5478). */
const DENIAL: Extract<ClientMessage, { type: "tool_denial" }> = {
  type: "tool_denial",
  toolUseId: "google-card",
  message: "Denied by user",
  channel: "card",
  turnId: "turn-ithaca",
};
/** The words of the kit's card for a Google approval the app cannot read (`GoogleUnreadableApprovalCard`). */
const UNREADABLE_WORDS =
  "Approval needed. This app cannot read what this Google tool would do, so you can only refuse it.";

/**
 * The open chat "ithaca" on a connected client (#5471, #5478). The turn and the card both arrive over the
 * socket, through the real client: a `google` request it cannot read reaches the chat only if the client
 * keeps it. `frame` adds fields to the approval request. The card, its drill-in or its subagent step answers
 * through the chat's reply path (`replyToToolApproval`, as `ChatPage` binds it) and the client's own `send`.
 * The `actions` surface is the Actions pane (#5548): the real `ActivityPage`, which answers through its own
 * `decideApproval` and the same client. With `history`, the chat's history arrives instead of a live turn, so
 * the card is raised with no live turn on screen and the chat marks it restored.
 * `cards` draws every call's chat card on its own, with no timeline (and none of its motion) around them.
 * `answers` is each approval or denial that reached the socket. With `hello`, the host first says its
 * protocol revision, so a host that requires every reply to name its turn (rev 3 on) is known as one,
 * and the `capabilities` it advertises.
 */
function socketScene(
  input: Record<string, unknown>,
  surface: "card" | "cards" | "timeline" | "subagent" | "actions",
  frame: Record<string, unknown> = {},
  history = false,
  hello?: number,
  capabilities: Record<string, boolean> = {},
) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    writable: true,
    value: HostSocket,
  });
  teardowns.push(() => {
    if (descriptor) Object.defineProperty(globalThis, "WebSocket", descriptor);
    else Reflect.deleteProperty(globalThis, "WebSocket");
  });
  const root = createBrainUiRoot({
    storage: null,
    request: async () => {
      throw new Error("No approval lookup");
    },
  });
  roots.push(root);
  root.stores.chat.getState().setActiveSession("ithaca");
  teardowns.push(root.connection.connect());
  const socket = HostSocket.last!;
  act(() => {
    socket.open();
    if (hello !== undefined)
      socket.deliver({ type: "server_hello", protocolRev: hello, capabilities });
    if (history)
      socket.deliver({
        type: "session_history",
        sessionId: "ithaca",
        messages: [{ role: "user", content: "Prepare the voyage home", toolCalls: [] }],
      });
    else {
      socket.deliver({
        type: "text_delta",
        text: "Tidying the hall's mail",
        sessionId: "ithaca",
        turnId: "turn-ithaca",
      });
      root.connection.flushChatDeltas();
    }
    socket.deliver({
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "google-card",
      toolName: "brain_google_gmail_modify",
      input,
      kind: "google",
      ...frame,
    });
  });
  if (history) {
    // The history is a `session_history` the client takes, so the scene's chat confirms it (#5599).
    expect(root.stores.connection.getState().lastError, "SCENE_HISTORY_NOT_DROPPED").toBeNull();
    expect(
      root.stores.chat.getState().buffers.ithaca?.historyConfirmed,
      "SCENE_HISTORY_CONFIRMED",
    ).toBe(true);
  }
  const span = {
    spanId: "ithaca-agent",
    runId: "ithaca-run",
    kind: "subagent" as const,
    origin: "session" as const,
    name: "Agent",
    startedAt: 0,
  };
  const child = {
    ...span,
    spanId: "google-card",
    parentSpanId: span.spanId,
    kind: "tool" as const,
    name: "gmail",
  };
  root.stores.activity.setState({
    spans: { [span.runId]: { [span.spanId]: span, [child.spanId]: child } },
    spanRun: { [span.spanId]: span.runId, [child.spanId]: child.runId },
  });
  const reply = (drawn: ToolCall, approved: boolean, always?: boolean, choice?: Choice) =>
    replyToToolApproval(
      root,
      "ithaca",
      (frame) => root.connection.send(frame),
      drawn,
      approved,
      always,
      choice,
    );
  /** A press on a card drawn for the request the store holds now. */
  const decide = (id: string, approved: boolean, always?: boolean, choice?: Choice) =>
    reply(held(root, id), approved, always, choice);
  function View() {
    const messages = useChatStore((s) => activeChat(s).messages);
    const calls = messages.flatMap((m) => m.toolCalls);
    if (surface === "subagent") return <SubagentView spanId={span.spanId} onApproval={reply} />;
    if (surface === "actions") return <ActivityPage />;
    if (surface === "cards")
      return (
        <>
          {calls.map((call) => (
            <ToolPermissionCard key={call.id} toolCall={call} onApproval={reply} />
          ))}
        </>
      );
    return surface === "timeline" ? (
      <ToolMessage live toolCalls={calls} onApproval={reply} />
    ) : calls[0] ? (
      <ToolPermissionCard toolCall={calls[0]} onApproval={reply} />
    ) : null;
  }
  const view = render(
    <Provided root={root}>
      <View />
      <textarea data-composer />
    </Provided>,
  );
  if (surface === "timeline") expectTimelineApproval(view.container, "google-card");
  const answers = () =>
    socket.sent
      .map((frame) => JSON.parse(frame) as ClientMessage)
      .filter((frame) => frame.type === "tool_approval" || frame.type === "tool_denial");
  return {
    root,
    socket,
    view,
    decide,
    answers,
    card: () => view.container.querySelector<HTMLElement>("[data-approval-card]"),
  };
}

test.each(["card", "timeline", "subagent"] as const)(
  "parse failure keeps raw input visible and offers only Deny, which sends one denial (%s)",
  (surface) => {
    const s = socketScene(UNREADABLE, surface);
    const card = s.card();
    expect(card, "UNREADABLE_CARD_DRAWN").not.toBeNull();
    expect(card!.textContent, "UNREADABLE_RAW_INPUT").toContain("invalid");
    expect(card!.textContent, "UNREADABLE_APPROVAL_NEEDED").toContain("Approval needed");
    expect(
      within(card!)
        .queryAllByRole("button")
        .map((button) => button.getAttribute("aria-label") ?? button.textContent),
      "UNREADABLE_ONLY_DENY",
    ).toEqual(["Don't allow"]);
    fireEvent.click(within(card!).getByRole("button", { name: "Don't allow" }));
    expect(s.answers(), "UNREADABLE_DENY_SENDS_ONE_DENIAL").toEqual([DENIAL]);
    expect(s.card(), "UNREADABLE_SETTLED_BY_DENIAL").toBeNull();
  },
);
test.each([
  ["neither shape", UNREADABLE],
  [
    "a read it cannot read",
    { request: "read", operation: "gmail.thread.get", payload: { thread: "invalid" } },
  ],
] as const)(
  "no path sends an approval for a Google card that parses as %s, and its denial still goes",
  (_shape, input) => {
    const s = socketScene(input, "card");
    for (const [always, choice] of [
      [undefined, undefined],
      [true, undefined],
      [undefined, true],
      [true, true],
      [undefined, { choice: "ALLOW_ONCE" }],
    ] as const) {
      let accepted: unknown;
      act(() => {
        accepted = s.decide("google-card", true, always, choice);
      });
      expect(accepted, `UNREADABLE_ALLOW_REFUSED ${JSON.stringify([always, choice])}`).toBe(false);
    }
    expect(s.answers(), "UNREADABLE_NO_APPROVAL_FRAME").toEqual([]);
    expect(s.card(), "UNREADABLE_STILL_ANSWERABLE").not.toBeNull();
    let denied: unknown;
    act(() => {
      denied = s.decide("google-card", false);
    });
    expect(denied, "UNREADABLE_DENIAL_ACCEPTED").toBe(true);
    expect(s.answers(), "UNREADABLE_DENIAL_AFTER_REFUSED_ALLOW").toEqual([DENIAL]);
  },
);
test("a readable mail card on the same socket still offers Allow and sends one approval", () => {
  const s = socketScene(googleApproval(), "card");
  fireEvent.click(
    s.card()!.querySelector<HTMLElement>("[data-kit-approval-actions] :is(button, [role=button])")!,
  );
  expect(s.answers(), "READABLE_MAIL_ALLOW_SENDS").toEqual([
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ]);
});

// #5599: a host that requires every reply to name its turn refuses an answer to a request the client
// holds no turn for. The client keeps that guard; the card says why, stays answerable, and its chat
// asks the host for the request again, whose announcement brings the turn.
test("an unreadable Google approval with no turn says why its answer did not go, asks the host again, and its next answer goes (#5599)", async () => {
  const s = socketScene(UNREADABLE, "card", { turnId: undefined }, false, 5);
  // The chat's history has arrived, so it is not restoring: a resume now is the chat's own request,
  // not the restoration's, which a socket asks once.
  act(() => {
    const chat = s.root.stores.chat.getState();
    chat.setMessages("ithaca", activeChat(chat).messages);
  });
  expect(
    s.root.stores.chat.getState().buffers.ithaca?.historyConfirmed,
    "a confirmed history",
  ).toBe(true);
  const resumes = () =>
    s.socket.sent
      .map((frame) => JSON.parse(frame) as ClientMessage)
      .filter((frame) => frame.type === "session_resume");
  const deny = () => within(s.card()!).getByRole("button", { name: "Don't allow" });
  const unsent = () => s.card()?.querySelector("[data-google-unreadable-unsent]") ?? null;
  const before = resumes().length;
  fireEvent.click(deny());
  expect(s.answers(), "UNBOUND_DENIAL_NOT_SENT").toEqual([]);
  expect(unsent()?.textContent ?? null, "UNBOUND_CARD_SAYS_WHY").toBe(
    "Your answer wasn't sent: this request came without the turn it belongs to, so the host could not take it. Brain asked the host to send the request again. Press Don't allow again.",
  );
  expect(unsent()?.getAttribute("role"), "UNBOUND_SAID_AS_AN_ALERT").toBe("alert");
  expect(
    deny().hasAttribute("disabled") || deny().getAttribute("aria-disabled") === "true",
    "UNBOUND_CARD_STAYS_ANSWERABLE",
  ).toBe(false);
  await act(async () => {});
  expect(resumes().slice(before), "UNBOUND_ASKS_HOST_AGAIN").toEqual([
    { type: "session_resume", sessionId: "ithaca" },
  ]);
  // The host announces the pending request again, with its turn.
  act(() =>
    s.socket.deliver({
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "google-card",
      toolName: "brain_google_gmail_modify",
      input: UNREADABLE,
      kind: "google",
    }),
  );
  expect(unsent(), "UNBOUND_CLEARED_BY_ANNOUNCEMENT").toBeNull();
  fireEvent.click(deny());
  expect(s.answers(), "UNBOUND_THEN_BOUND_DENIAL_GOES").toEqual([DENIAL]);
  expect(s.card(), "UNBOUND_THEN_SETTLED").toBeNull();
});

// #5599: a host that can announce one pending request again is asked for that request alone, so the
// recovery replays none of the chat's history.
test("an unreadable Google approval with no turn asks a host that offers it for that request alone, replays no history, and its next answer goes (#5599)", async () => {
  const s = socketScene(UNREADABLE, "card", { turnId: undefined }, false, 5, {
    approvalResend: true,
  });
  act(() => {
    const chat = s.root.stores.chat.getState();
    chat.setMessages("ithaca", activeChat(chat).messages);
  });
  const frames = () => s.socket.sent.map((frame) => JSON.parse(frame) as ClientMessage);
  const asked = (type: ClientMessage["type"]) => frames().filter((frame) => frame.type === type);
  const deny = () => within(s.card()!).getByRole("button", { name: "Don't allow" });
  const unsent = () => s.card()?.querySelector("[data-google-unreadable-unsent]") ?? null;
  const resumes = asked("session_resume").length;
  fireEvent.click(deny());
  expect(s.answers(), "UNBOUND_RESEND_DENIAL_NOT_SENT").toEqual([]);
  expect(unsent(), "UNBOUND_RESEND_CARD_SAYS_WHY").not.toBeNull();
  await act(async () => {});
  expect(asked("session_resume").length - resumes, "UNBOUND_REPLAYS_NO_HISTORY").toBe(0);
  expect(asked("approval_resend"), "UNBOUND_ASKS_FOR_THE_REQUEST").toEqual([
    { type: "approval_resend", sessionId: "ithaca", toolUseId: "google-card" },
  ]);
  // The host announces the pending request again, with its turn.
  act(() =>
    s.socket.deliver({
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "google-card",
      toolName: "brain_google_gmail_modify",
      input: UNREADABLE,
      kind: "google",
    }),
  );
  expect(unsent(), "UNBOUND_RESEND_CLEARED_BY_ANNOUNCEMENT").toBeNull();
  fireEvent.click(deny());
  expect(s.answers(), "UNBOUND_RESEND_THEN_BOUND_DENIAL_GOES").toEqual([DENIAL]);
  expect(s.card(), "UNBOUND_RESEND_THEN_SETTLED").toBeNull();
});

// #5478: the socket keeps a Google approval it cannot read, and only that, for its refusal.
test("a Google approval the client cannot read, sent over the socket, reaches the chat as a refuse-only card (#5478)", () => {
  const s = socketScene(UNREADABLE, "card", {
    revision: "ithaca-rev-1",
    rememberable: true,
    description: "Weave the shroud",
    origin: "https://ithaca.example:443",
    sourceToolUseId: "ithaca-step",
    display: { github: { poster: null, target: null } },
  });
  const card = s.card();
  expect(card, "SOCKET_UNREADABLE_CARD_DRAWN").not.toBeNull();
  expect(
    card!.querySelector("[data-google-unreadable-approval]"),
    "SOCKET_UNREADABLE_KIT_CARD",
  ).not.toBeNull();
  expect(
    card!.querySelector("[data-google-unreadable-input]")?.textContent ?? "",
    "SOCKET_UNREADABLE_RAW_INPUT",
  ).toContain("invalid");
  expect(
    within(card!)
      .queryAllByRole("button")
      .map((button) => button.getAttribute("aria-label") ?? button.textContent),
    "SOCKET_UNREADABLE_ONLY_DENY",
  ).toEqual(["Don't allow"]);
  expect(
    s.root.stores.connection.getState().lastError,
    "SOCKET_UNREADABLE_NOT_REPORTED_DROPPED",
  ).toBeNull();
  // The client kept the request's identity and nothing else of the frame. Its turn is the client's,
  // stamped on the reply below.
  const tool = activeChat(s.root.stores.chat.getState())
    .messages.flatMap((m) => m.toolCalls)
    .find((call) => call.id === "google-card")!;
  expect(
    { kind: tool.approvalKind, revision: tool.approvalRevision, input: tool.input },
    "SOCKET_UNREADABLE_KEPT",
  ).toEqual({ kind: "google", revision: "ithaca-rev-1", input: UNREADABLE });
  expect(
    [
      tool.approvalDescription,
      tool.approvalOrigin,
      tool.approvalSourceToolUseId,
      tool.approvalDisplay,
    ],
    "SOCKET_UNREADABLE_NOTHING_ELSE_KEPT",
  ).toEqual([undefined, undefined, undefined, undefined]);
  fireEvent.click(within(card!).getByRole("button", { name: "Don't allow" }));
  expect(s.answers(), "SOCKET_UNREADABLE_ONE_DENIAL_ECHOES_TURN").toEqual([
    { ...DENIAL, revision: "ithaca-rev-1" },
  ]);
  expect(s.card(), "SOCKET_UNREADABLE_SETTLED").toBeNull();
});
test.each([
  [
    "an approval request of another kind",
    {
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "bad-tool",
      toolName: "Write",
      kind: "tool",
      input: "not a record",
    },
  ],
  [
    "a Google request whose input is not a record",
    {
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "bad-google",
      toolName: "brain_google_gmail_modify",
      kind: "google",
      input: "invalid",
    },
  ],
  [
    "a Google request with no tool name",
    {
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "bad-google",
      kind: "google",
      input: UNREADABLE,
    },
  ],
  [
    "a readable Google request broken elsewhere",
    {
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "bad-google",
      toolName: "brain_google_gmail_modify",
      kind: "google",
      input: googleApproval(),
      description: 7,
    },
  ],
  ["another frame", { type: "text_delta", sessionId: "ithaca", turnId: "turn-ithaca", text: 7 }],
] as const)("a malformed frame is still dropped and reported: %s (#5478)", (_name, malformed) => {
  const s = socketScene(googleApproval(), "card");
  act(() => s.root.stores.connection.getState().clearError());
  act(() => s.socket.deliver(malformed));
  expect(s.root.stores.connection.getState().lastError?.code, "MALFORMED_FRAME_REPORTED").toBe(
    "PROTOCOL_ERROR",
  );
  const ids = activeChat(s.root.stores.chat.getState())
    .messages.flatMap((m) => m.toolCalls)
    .map((call) => call.id);
  expect(ids, "MALFORMED_FRAME_DROPPED").toEqual(["google-card"]);
});

// #5483: a card that names itself a read but does not read as one is drawn by the kit, over the real client.
test.each(["card", "timeline", "subagent"] as const)(
  "a self-named read the app cannot read is the kit's refuse-only card, and Don't allow sends one denial (%s)",
  (surface) => {
    const s = socketScene(UNREADABLE_READ, surface);
    const card = s.card();
    expect(card, "READ_FALLBACK_CARD_DRAWN").not.toBeNull();
    expect(
      card!.querySelector("[data-google-unreadable-approval]"),
      "READ_FALLBACK_KIT_CARD",
    ).not.toBeNull();
    expect(
      card!.querySelector("[data-google-unreadable-input]")?.textContent ?? "",
      "READ_FALLBACK_RAW_INPUT",
    ).toContain("ithaca-loom-thread");
    const words = [...card!.querySelectorAll("p")].map((p) => p.textContent ?? "");
    expect(words, "READ_FALLBACK_WORDS").toEqual([UNREADABLE_WORDS]);
    expect(words.join(" "), "READ_FALLBACK_NAMES_NO_SENDER_OR_CAUSE").not.toMatch(
      /\basked\b|\bsent\b|cannot show|\ba read\b|mail|because/i,
    );
    expect(
      within(card!)
        .queryAllByRole("button")
        .map((button) => button.getAttribute("aria-label") ?? button.textContent),
      "READ_FALLBACK_ONLY_DENY",
    ).toEqual(["Don't allow"]);
    fireEvent.click(within(card!).getByRole("button", { name: "Don't allow" }));
    expect(s.answers(), "READ_FALLBACK_ONE_PLAIN_DENIAL").toEqual([DENIAL]);
    expect(s.card(), "READ_FALLBACK_SETTLED").toBeNull();
  },
);
test.each([
  [true, true],
  [false, true],
  [true, false],
] as const)(
  "a self-named read the app cannot read prints d only with a fine pointer (%p) and setting (%p), and d denies once (#5483)",
  (fine, enabled) => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query === "(any-pointer: fine)" && fine,
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }),
    });
    try {
      const s = socketScene(UNREADABLE_READ, "timeline");
      act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(enabled));
      const deny = within(s.card()!).getByRole("button", { name: "Don't allow" });
      expect(deny.querySelector("span")?.textContent, "READ_FALLBACK_DENY_KEY_PRINTED").toBe(
        fine && enabled ? "Don't allow d" : "Don't allow",
      );
      fireEvent.keyDown(s.card()!, { key: "a" });
      expect(s.answers(), "READ_FALLBACK_NO_ALLOW_KEY").toEqual([]);
      fireEvent.keyDown(s.card()!, { key: "d" });
      expect(s.answers(), "READ_FALLBACK_D_DENIES").toEqual(enabled ? [DENIAL] : []);
    } finally {
      cleanup();
      if (descriptor) Object.defineProperty(window, "matchMedia", descriptor);
      else Reflect.deleteProperty(window, "matchMedia");
    }
  },
);
test.each([true, false])(
  "a self-named read the app cannot read says restored only when the chat marked it, restored=%p (#5483)",
  (restored) => {
    const card = restored
      ? scene(UNREADABLE_READ, false, "ithaca", "restored").card()
      : socketScene(UNREADABLE_READ, "card").card();
    expect(
      card?.querySelector("[data-google-unreadable-approval]"),
      "READ_FALLBACK_KIT_CARD",
    ).not.toBeNull();
    expect(within(card!).queryByText("restored") !== null, "READ_FALLBACK_RESTORED_ON_CARD").toBe(
      restored,
    );
  },
);
// The chat store marks a card raised with no live turn on screen restored; the socket scene's turn is live.
test.each([true, false])(
  "a Google card the app cannot read says restored on the card only when the chat marked it, restored=%p",
  (restored) => {
    const card = restored
      ? scene(UNREADABLE, false, "ithaca", "restored").card()
      : socketScene(UNREADABLE, "card").card();
    expect(card, "UNREADABLE_CARD_DRAWN").not.toBeNull();
    expect(within(card!).queryByText("restored") !== null, "UNREADABLE_RESTORED_ON_CARD").toBe(
      restored,
    );
    expect(
      card!.querySelector("[data-google-unreadable-approval]"),
      "UNREADABLE_KIT_CARD_WIRED",
    ).not.toBeNull();
  },
);
test("parse failure has an unknown effect, so no single-key allow, but d denies", () => {
  const s = scene({ operation: "gmail.draft.send", payload: { message_ids: ["invalid"] } });
  expect(s.view.container.textContent).toContain("Approval needed");
  fireEvent.keyDown(s.card(), { key: "a" });
  expect(s.sent).toEqual([]);
  fireEvent.keyDown(s.card(), { key: "d" });
  expect(s.sent).toEqual([
    {
      type: "tool_denial",
      toolUseId: "google-card",
      channel: "card",
      turnId: "turn-ithaca",
      message: "Denied by user",
    },
  ]);
});
test.each([
  ["answered", "answered on another device"],
  ["ended", "ended with the turn"],
  ["unlisted", ""],
  ["revoked", "no longer yours to answer"],
] as const)("restored Google card closes as %s with no live presentation", (closure, word) => {
  const s = scene(googleApproval(), true);
  expect(s.card()).not.toBeNull();
  act(() => {
    if (closure === "revoked") s.root.stores.chat.getState().revokeRestoredApprovals();
    else
      s.root.stores.chat
        .getState()
        .closeRestoredApprovals(null, [{ toolUseId: "google-card", closure }]);
  });
  // Revocation replaces the request ID.
  const row = visibleElement(s.view.container, "[data-tool-call]");
  const header = within(row).getByRole("button", { name: /^brain_google/ });
  expect(
    word ? visibleElement(row, "[data-restored-closure]").textContent : header.textContent,
  ).toContain(word || "brain_google_gmail_modify");
  expect(s.view.container.querySelector("[data-kit-approval-card]")).toBeNull();
  expect(s.card()).toBeNull();
  expect(
    s.view.queryByRole("button", { name: /Always allow|for this chat|Archive|Deny/ }),
  ).toBeNull();
  expect(s.view.container.textContent).not.toContain("Approval needed");
  expect(s.decide("google-card", true, true)).toBe(false);
  expect(s.sent).toEqual([]);
});
test("a read-only Google card cannot render controls even outside the timeline", () => {
  const s = scene();
  expect(s.card()).not.toBeNull();
  act(() => {
    s.root.stores.chat
      .getState()
      .closeRestoredApprovals(null, [{ toolUseId: "google-card", closure: "ended" }]);
  });
  expect(s.card()).toBeNull();
  expect(s.sent).toEqual([]);
});
test.each([false, true])(
  "dispatch rejects an unoffered or conflicting standing flag, tainted=%s",
  (tainted) => {
    const s = scene(googleApproval("gmail.modify", tainted));
    act(() => {
      s.decide("google-card", true, true, true);
    });
    expect(s.sent).toEqual([
      { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
    ]);
  },
);

test("voice denial followed by a stale card press sends exactly one denial", () => {
  const s = scene(googleApproval(), false, "ithaca");
  const voice = createConversationPermissions(
    s.root,
    s.root.connection.send,
    () => ({ active: true, sessionId: "ithaca", micOn: true, quiet: false, isolated: true }),
    () => {},
    () => {},
  );
  try {
    act(() => {
      voice.frame({
        type: "tool_approval_request",
        sessionId: "ithaca",
        turnId: "turn-ithaca",
        toolUseId: "google-card",
        toolName: "brain_google_gmail_modify",
        kind: "google",
        input: googleApproval(),
      });
      voice.input({
        kind: "input_fragment",
        utteranceId: "refusal",
        sequence: 0,
        origin: "user",
        text: "brain, stop",
        finalization: "final",
        certainty: "known",
        confidence: 1,
      });
    });
    expect(s.decide("google-card", true, true)).toBe(false);
    expect(s.sent).toEqual([
      {
        type: "tool_denial",
        toolUseId: "google-card",
        turnId: "turn-ithaca",
        channel: "voice",
        message: "Heard “brain, stop”.",
      },
    ]);
    expect(s.card()).toBeNull();
  } finally {
    voice.dispose();
  }
});
test.each(["idle", "cancelled"] as const)(
  "turn %s expires the Google card through the conversation receipt",
  (status) => {
    const s = scene(googleApproval(), true, "ithaca");
    const voice = createConversationPermissions(
      s.root,
      s.root.connection.send,
      () => ({ active: true, sessionId: "ithaca", micOn: true, quiet: false, isolated: true }),
      () => {},
      () => {},
    );
    try {
      act(() => {
        voice.frame({
          type: "tool_approval_request",
          sessionId: "ithaca",
          turnId: "turn-ithaca",
          toolUseId: "google-card",
          toolName: "brain_google_gmail_modify",
          kind: "google",
          input: googleApproval(),
        });
      });
      expect(s.card()).not.toBeNull();
      act(() => {
        voice.frame({ type: "status", sessionId: "ithaca", turnId: "turn-ithaca", status });
      });
      expect(s.card()).toBeNull();
      expect(
        visibleElement(s.view.container, "[data-voice-permission-receipt]").textContent,
      ).toContain(status === "cancelled" ? "Cancelled" : "Expired");
      expect(s.sent).toEqual([]);
    } finally {
      voice.dispose();
    }
  },
);
test("a host result withdraws the Google card, and late delivery cannot reopen a closed card", () => {
  const s = scene(googleApproval(), true);
  expect(s.card()).not.toBeNull();
  act(() => {
    s.root.stores.chat.getState().setToolResult(null, "google-card", "Approval expired", true);
  });
  expect(s.card()).toBeNull();
  act(() => {
    s.root.stores.chat
      .getState()
      .closeRestoredApprovals(null, [{ toolUseId: "google-card", closure: "ended" }]);
    s.root.stores.chat
      .getState()
      .requestToolApproval(
        null,
        "google-card",
        "brain_google_gmail_modify",
        googleApproval(),
        undefined,
        "google",
      );
  });
  expect(visibleElement(s.view.container, "[data-restored-closure]").textContent).toContain(
    "ended with the turn",
  );
  expect(s.card()).toBeNull();
  expect(s.sent).toEqual([]);
});
test("send-list refusal uses approved copy in the tool row without changing stored output", () => {
  const s = scene(googleApproval("gmail.draft.send"), true);
  const output = JSON.stringify({
    ok: false,
    tool: GMAIL_TOOL_NAMES.send,
    error: { code: "policy_denied", reason: "recipient_not_allowed", message: "Host refusal" },
  });
  act(() => {
    s.root.stores.chat
      .getState()
      .requestToolApproval(
        null,
        "google-card",
        GMAIL_TOOL_NAMES.send,
        googleApproval("gmail.draft.send"),
        undefined,
        "google",
      );
    s.root.stores.chat.getState().setToolResult(null, "google-card", output, true);
  });
  // Completion collapses the details. Open the actual row to inspect its error.
  const row = openTimelineRow(s.view.container, "google-card", /.+/);
  expect(visibleElement(row, "pre").textContent).toContain(
    "Not sent: one recipient isn't on your send list.",
  );
  expect(activeChat(s.root.stores.chat.getState()).messages[0]!.toolCalls[0]!.output).toBe(output);
});
test("the send preview maps the full host payload and label ids stay unnamed", () => {
  const s = scene(googleApproval("gmail.draft.send", true));
  expect(s.view.container.textContent).toContain("penelope@ithaca.example");
  expect(s.view.container.textContent).toContain("*@ithaca.example");
  expect(s.view.container.textContent).toContain("ithaca");
  expect(s.view.container.textContent).toContain("The voyage home");
  expect(s.view.container.textContent).toContain("The crew is ready to sail.");
  expect(s.view.container.querySelector("[data-google-taint-banner]")).not.toBeNull();
  const m = scene();
  expect(m.view.container.textContent).toContain("Label_12");
});

test.each([false, true])(
  "dispatch drops the other taint's standing flag, tainted=%s",
  (tainted) => {
    const s = scene(googleApproval("gmail.modify", tainted));
    act(() => {
      s.decide("google-card", true, tainted || undefined, !tainted || undefined);
    });
    expect(s.sent).toEqual([
      { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
    ]);
  },
);
test("a failed send leaves the card answerable for a later press", () => {
  const s = scene();
  const allow = s.view.container.querySelector<HTMLElement>(
    "[data-kit-approval-actions] :is(button, [role=button])",
  )!;
  s.root.connection.send = () => false;
  fireEvent.click(allow);
  expect(s.sent).toEqual([]);
  expect(s.card()).not.toBeNull();
  s.root.connection.send = (frame) => {
    s.sent.push(frame);
    return true;
  };
  fireEvent.click(allow);
  expect(s.sent).toEqual([
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ]);
});
test.each([
  [true, true],
  [false, true],
  [true, false],
] as const)(
  "a Google card the app cannot read prints d only with a fine pointer (%p) and setting (%p)",
  (fine, enabled) => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query === "(any-pointer: fine)" && fine,
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }),
    });
    try {
      const s = scene(UNREADABLE);
      act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(enabled));
      const deny = within(s.card()).getByRole("button", { name: "Don't allow" });
      expect(deny.querySelector("span")?.textContent, "UNREADABLE_DENY_KEY_PRINTED").toBe(
        fine && enabled ? "Don't allow d" : "Don't allow",
      );
    } finally {
      cleanup();
      if (descriptor) Object.defineProperty(window, "matchMedia", descriptor);
      else Reflect.deleteProperty(window, "matchMedia");
    }
  },
);
test.each(["gmail.modify", "gmail.draft.save"] as const)(
  "reversible %s can deny with d",
  (operation) => {
    const s = scene(googleApproval(operation));
    fireEvent.keyDown(s.card(), { key: "d" });
    expect(s.sent).toEqual([
      {
        type: "tool_denial",
        toolUseId: "google-card",
        message: "Denied by user",
        channel: "card",
        turnId: "turn-ithaca",
      },
    ]);
  },
);
test.each([
  [true, true],
  [false, true],
  [true, false],
] as const)("keys print only with a fine pointer (%s) and setting (%s)", (fine, enabled) => {
  const descriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query === "(any-pointer: fine)" && fine,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
  });
  try {
    const s = scene();
    act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(enabled));
    const actions = s.view.container.querySelector("[data-kit-approval-actions]")!;
    expect(
      [...actions.querySelectorAll("button, [role=button]")].map((button) =>
        / [ad]$/.test(button.querySelector("span")?.textContent ?? ""),
      ),
    ).toEqual([fine && enabled, fine && enabled]);
    if (!enabled) {
      fireEvent.keyDown(s.card(), { key: "a" });
      expect(s.sent).toEqual([]);
      fireEvent.click(actions.querySelector<HTMLElement>("button, [role=button]")!);
    } else fireEvent.keyDown(s.card(), { key: "a" });
    expect(s.sent).toEqual([
      { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
    ]);
  } finally {
    cleanup();
    if (descriptor) Object.defineProperty(window, "matchMedia", descriptor);
    else Reflect.deleteProperty(window, "matchMedia");
  }
});

test.each([false, true])("dispatch drops an unoffered standing flag, tainted=%s", (tainted) => {
  const input = googleApproval("gmail.modify", tainted);
  input.offers = { allow_always: false, allow_for_session: false };
  const s = scene(input);
  act(() => {
    s.decide("google-card", true, !tainted || undefined, tainted || undefined);
  });
  expect(s.sent).toEqual([
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ]);
});

test("host tool_resolution withdraws a Google approval without needing its result", () => {
  const s = scene(googleApproval(), true, "ithaca");
  expect(s.card()).not.toBeNull();
  act(() =>
    s.root.connection.handleServerMessage({
      type: "tool_resolution",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "google-card",
      outcome: "expired",
      channel: "card",
      reason: "turn_ended",
    }),
  );
  expect(s.card()).toBeNull();
  expect(visibleElement(s.view.container, "[data-restored-closure]").textContent).toContain(
    "ended with the turn",
  );
  expect(s.decide("google-card", true)).toBe(false);
  expect(s.sent).toEqual([]);
});

for (const surface of ["card", "timeline", "restored", "actions", "subagent"] as const)
  for (const shape of ["read", "mail"] as const)
    test(`google shape renders ${shape} in ${surface}`, () => {
      const input =
        shape === "read"
          ? {
              request: "read",
              operation: "gmail.thread.get",
              tool: "get_thread",
              arguments: { threadId: "18abc123" },
              choices: ["ALLOW_ONCE", "DENY_ONCE"],
              sessionGrant: true,
            }
          : googleApproval();
      const s = scene(
        input,
        surface === "timeline" || surface === "restored",
        surface === "restored" ? "ithaca" : null,
        surface === "card" || surface === "timeline" ? undefined : surface,
      );
      expect(
        s.view.container.querySelector("[data-google-read-approval]") !== null,
        "GOOGLE_READ_RENDER_ROUTE",
      ).toBe(shape === "read");
      expect(
        s.view.container.querySelector("[data-kit-approval-card]") !== null,
        "GOOGLE_MAIL_RENDER_ROUTE",
      ).toBe(shape === "mail");
      act(() => {
        s.decide(
          "google-card",
          true,
          shape === "read",
          shape === "mail" ? { choice: "ALLOW_ONCE" } : undefined,
        );
      });
      expect(s.sent, "GOOGLE_UI_CROSS_ANSWER_NO_FRAME").toEqual([]);
      if (shape === "read" && (surface === "timeline" || surface === "restored")) {
        fireEvent.click(s.view.getByRole("button", { name: /^Allow once$/ }));
        expect(s.sent, "GOOGLE_READ_ALLOW_ONCE_SENDS_ITS_CHOICE").toEqual([
          {
            type: "tool_approval",
            toolUseId: "google-card",
            updatedInput: { choice: "ALLOW_ONCE" },
            turnId: "turn-ithaca",
            channel: "card",
          },
        ]);
        expect(
          visibleElement(
            s.view.container,
            "[data-google-read-approval][data-answered] [data-google-answered-text]",
          ).textContent,
          "GOOGLE_READ_TIMELINE_RECEIPT",
        ).toContain("Allowed once");
      }
      if (surface === "actions") {
        const tool = activeChat(s.root.stores.chat.getState()).messages.flatMap(
          (m) => m.toolCalls,
        )[0]!;
        expect(
          approvalOutcome(
            tool,
            tool.id,
            true,
            shape === "read",
            undefined,
            shape === "mail" ? { choice: "ALLOW_ONCE" } : undefined,
          ).frame,
          "GOOGLE_ACTIONS_CROSS_ANSWER_NO_FRAME",
        ).toBeNull();
      }
    });

/* ── #5548: the Actions pane draws a Google approval the client cannot read as the chat does ── */

/** Settles the page's own loads, which this scene's root refuses. */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}
/** A card's buttons by accessible name: the kit's deny key, when printed, is a hint after the label. */
const buttonNames = (card: HTMLElement) =>
  within(card)
    .queryAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent);
/** Both Google requests this client cannot read, each with a value of its raw input. */
const PANE_UNREADABLE = [
  ["neither shape", UNREADABLE, "invalid"],
  ["a self-named read", UNREADABLE_READ, "ithaca-loom-thread"],
] as const;

test.each(PANE_UNREADABLE)(
  "the Actions pane draws a Google approval the client cannot read (%s) as the kit's refuse-only card, with its raw input (#5548)",
  async (_shape, input, raw) => {
    const s = socketScene(input, "actions");
    await settle();
    const card = s.card();
    expect(card, "PANE_UNREADABLE_CARD_DRAWN").not.toBeNull();
    const kit = card!.querySelector<HTMLElement>("[data-google-unreadable-approval]");
    expect(kit, "PANE_UNREADABLE_KIT_CARD").not.toBeNull();
    expect(
      kit!.querySelector("[data-google-unreadable-input]")?.textContent ?? "",
      "PANE_UNREADABLE_RAW_INPUT",
    ).toContain(raw);
    expect(
      [...kit!.querySelectorAll("p")].map((p) => p.textContent ?? ""),
      "PANE_UNREADABLE_WORDS",
    ).toEqual([UNREADABLE_WORDS]);
    expect(buttonNames(card!), "PANE_UNREADABLE_ONLY_DENY").toEqual(["Don't allow"]);
    expect(card!.textContent, "PANE_UNREADABLE_ORIGIN_KEPT").toContain("session ithaca");
    expect(s.answers(), "PANE_UNREADABLE_NOTHING_SENT_YET").toEqual([]);
  },
);

test.each(PANE_UNREADABLE)(
  "Don't allow on the Actions pane sends the chat's plain denial for a Google approval the client cannot read (%s), frame for frame (#5548)",
  async (_shape, input) => {
    const frame = { revision: "ithaca-rev-1" };
    const chat = socketScene(input, "card", frame);
    fireEvent.click(within(chat.card()!).getByRole("button", { name: "Don't allow" }));
    expect(chat.answers(), "CHAT_DENIAL_IS_PLAIN").toEqual([
      { ...DENIAL, revision: "ithaca-rev-1" },
    ]);
    const pane = socketScene(input, "actions", frame);
    await settle();
    fireEvent.click(within(pane.card()!).getByRole("button", { name: "Don't allow" }));
    await settle();
    expect(pane.answers(), "PANE_DENIAL_IS_CHATS").toEqual(chat.answers());
    const tool = activeChat(pane.root.stores.chat.getState())
      .messages.flatMap((m) => m.toolCalls)
      .find((call) => call.id === "google-card");
    expect(tool?.status, "PANE_UNREADABLE_DENIED").toBe("denied");
    expect(pane.card(), "PANE_UNREADABLE_SETTLED").toBeNull();
  },
);

test.each([
  [true, true],
  [false, true],
  [true, false],
] as const)(
  "the Actions pane's card for a Google approval the client cannot read prints d only with a fine pointer (%p) and setting (%p), and d denies once as in the chat (#5548)",
  async (fine, enabled) => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: (query: string) => ({
        matches: query === "(any-pointer: fine)" && fine,
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }),
    });
    try {
      const s = socketScene(UNREADABLE, "actions");
      act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(enabled));
      await settle();
      const deny = within(s.card()!).getByRole("button", { name: "Don't allow" });
      expect(deny.querySelector("span")?.textContent, "PANE_UNREADABLE_DENY_KEY_PRINTED").toBe(
        fine && enabled ? "Don't allow d" : "Don't allow",
      );
      fireEvent.keyDown(s.card()!, { key: "a" });
      expect(s.answers(), "PANE_UNREADABLE_NO_ALLOW_KEY").toEqual([]);
      fireEvent.keyDown(s.card()!, { key: "d" });
      expect(s.answers(), "PANE_UNREADABLE_D_DENIES").toEqual(enabled ? [DENIAL] : []);
    } finally {
      cleanup();
      if (descriptor) Object.defineProperty(window, "matchMedia", descriptor);
      else Reflect.deleteProperty(window, "matchMedia");
    }
  },
);

test.each([true, false])(
  "the Actions pane's card for a Google approval the client cannot read says restored only when the chat marked it, restored=%p (#5548)",
  async (restored) => {
    const s = socketScene(UNREADABLE, "actions", {}, restored);
    await settle();
    const tool = activeChat(s.root.stores.chat.getState())
      .messages.flatMap((m) => m.toolCalls)
      .find((call) => call.id === "google-card");
    expect(tool?.restored === true, "PANE_UNREADABLE_CHAT_MARKED_RESTORED").toBe(restored);
    const kit = s.card()?.querySelector<HTMLElement>("[data-google-unreadable-approval]");
    expect(kit, "PANE_UNREADABLE_KIT_CARD").not.toBeNull();
    expect(within(kit!).queryByText("restored") !== null, "PANE_UNREADABLE_RESTORED_ON_CARD").toBe(
      restored,
    );
  },
);

test.each([
  [
    "read",
    {
      request: "read",
      operation: "gmail.thread.get",
      tool: "get_thread",
      arguments: { threadId: "ithaca-loom-thread" },
      choices: ["ALLOW_ONCE", "DENY_ONCE"],
      sessionGrant: true,
    },
    "[data-google-read-approval]",
    (card: HTMLElement) => within(card).getByRole("button", { name: "Allow once" }),
    {
      type: "tool_approval",
      toolUseId: "google-card",
      updatedInput: { choice: "ALLOW_ONCE" },
      channel: "card",
      turnId: "turn-ithaca",
    },
  ],
  [
    "mail",
    googleApproval(),
    "[data-google-mail-approval]",
    (card: HTMLElement) =>
      card.querySelector<HTMLElement>("[data-kit-approval-actions] :is(button, [role=button])")!,
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ],
] as const)(
  "a readable Google %s approval on the Actions pane is unchanged: its own kit card, and its answer as before (#5548)",
  async (shape, input, own, allow, sent) => {
    const s = socketScene(input, "actions");
    act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(true));
    await settle();
    const card = s.card()!;
    expect(card.querySelector(own), "PANE_READABLE_OWN_KIT_CARD").not.toBeNull();
    expect(
      card.querySelector("[data-google-unreadable-approval]"),
      "PANE_READABLE_NOT_UNREADABLE",
    ).toBeNull();
    if (shape === "read") {
      // A read card answers only with Google's choices, never a single key; the `d` bound above is the unreadable card's alone.
      fireEvent.keyDown(card, { key: "a" });
      fireEvent.keyDown(card, { key: "d" });
      expect(s.answers(), "PANE_READABLE_NO_SINGLE_KEY").toEqual([]);
    }
    fireEvent.click(allow(card));
    await settle();
    expect(s.answers(), "PANE_READABLE_ANSWER_SENDS").toEqual([sent]);
  },
);

/* ── #5560: a pane decision rereads its request, raw input is plain and bounded, single keys skip repeats and compositions ── */

/** A fine or coarse pointer for one test, undone after it. */
function pointer(fine: boolean) {
  const descriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query === "(any-pointer: fine)" && fine,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
  });
  teardowns.push(() => {
    if (descriptor) Object.defineProperty(window, "matchMedia", descriptor);
    else Reflect.deleteProperty(window, "matchMedia");
  });
}
/** The card's own actions, with approval first when offered. */
const approvalButtons = (card: HTMLElement) => {
  const actions = visibleElement(card, "[data-kit-approval-actions]");
  const buttons = within(actions).getAllByRole("button", { name: /.+/ });
  expect(buttons, "APPROVAL_AND_REFUSAL_VISIBLE").toHaveLength(2);
  for (const button of buttons)
    expect(
      button.closest(':disabled, [aria-disabled="true"], [inert]') === null,
      "OPERABLE_APPROVAL_ACTION",
    ).toBe(true);
  return buttons;
};
/** The host raises the same card again, as `revision` and with `input`. */
const reraise = (input: Record<string, unknown>, revision: string) => ({
  type: "tool_approval_request",
  sessionId: "ithaca",
  turnId: "turn-ithaca",
  toolUseId: "google-card",
  toolName: "brain_google_gmail_modify",
  input,
  kind: "google",
  revision,
});

test.each(["card", "actions"] as const)(
  "two presses of a mail card's refusal that land before the page redraws send one denial (%s) (#5560)",
  async (surface) => {
    const s = socketScene(googleApproval(), surface);
    await settle();
    const deny = approvalButtons(s.card()!)[1]!;
    // Both presses reach the card as it was drawn: the first answer has not redrawn the page yet.
    act(() => {
      deny.click();
      deny.click();
    });
    await settle();
    expect(s.answers(), "STALE_DENIAL_SENDS_ONCE").toEqual([DENIAL]);
  },
);

test("two presses of a network card's Allow once on the Actions pane, both before it redraws as Sending, send one approval (#5560)", async () => {
  const s = socketScene(googleApproval(), "actions");
  act(() =>
    s.socket.deliver({
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "ithaca-net",
      toolName: "Network",
      input: {},
      kind: "tool",
      origin: "https://ithaca.example:443",
      revision: "net-rev-1",
      network: {
        transport: "http",
        scheme: "https",
        host: "ithaca.example",
        port: 443,
        scopes: ["once"],
      },
    }),
  );
  await settle();
  const allowOnce = s.view.getByRole("button", { name: "Allow once" });
  // The first press marks the card Sending in the store; the second lands on the card as it was drawn before that.
  act(() => {
    allowOnce.click();
    allowOnce.click();
  });
  await settle();
  expect(s.answers(), "PANE_STALE_NETWORK_ALLOW_SENDS_ONCE").toEqual([
    {
      type: "tool_approval",
      toolUseId: "ithaca-net",
      revision: "net-rev-1",
      networkScope: "once",
      channel: "card",
      turnId: "turn-ithaca",
    },
  ]);
});

test.each([
  [
    "one this app cannot read",
    UNREADABLE,
    (card: HTMLElement) => within(card).getByRole("button", { name: "Don't allow" }),
  ],
  [
    "another mail write",
    googleApproval("gmail.trash"),
    (card: HTMLElement) => approvalButtons(card)[1]!,
  ],
] as const)(
  "an Allow or a refusal on the Actions pane that lands after the host replaced its request with %s sends nothing, and the redrawn card answers the new request (#5560)",
  async (_change, input, refusal) => {
    const s = socketScene(googleApproval(), "actions", { revision: "ithaca-rev-1" });
    await settle();
    const [allow, deny] = approvalButtons(s.card()!);
    // The new request arrives, and both presses land on the card as it was drawn before it. The app could
    // refuse an Allow of a request it cannot read for that reason alone; only the drawn request stops the
    // refusal from denying a request nobody saw.
    act(() => {
      s.socket.deliver(reraise(input, "ithaca-rev-2"));
      allow!.click();
      deny!.click();
    });
    await settle();
    expect(s.answers(), "PANE_STALE_PRESS_SENDS_NOTHING").toEqual([]);
    const tool = activeChat(s.root.stores.chat.getState())
      .messages.flatMap((m) => m.toolCalls)
      .find((call) => call.id === "google-card");
    expect([tool?.status, tool?.approvalRevision], "PANE_CHANGED_REQUEST_STILL_PENDING").toEqual([
      "pending_approval",
      "ithaca-rev-2",
    ]);
    fireEvent.click(refusal(s.card()!));
    await settle();
    expect(s.answers(), "PANE_REDRAWN_CARD_ANSWERS_NEW_REQUEST").toEqual([
      { ...DENIAL, revision: "ithaca-rev-2" },
    ]);
  },
);

/** A long command, one line per voyage: a Google request this app cannot read may carry anything. */
const LONG_COMMAND = `unweave ${"the shroud by night\n".repeat(200)}`;
/** Raw input nothing on this side vouches for (#5560): a repository path and markup, a long command, many fields. */
const HOSTILE = [
  [
    "a path and markup",
    { operation: "gmail.modify", note: "notes/ithaca.md", markup: "<img src=x onerror=alert(1)>" },
  ],
  ["a long command", { operation: "gmail.modify", command: LONG_COMMAND, note: "notes/ithaca.md" }],
  [
    "many fields",
    {
      operation: "gmail.modify",
      ...Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`suitor_${i + 1}`, `notes/suitor-${i + 1}.md`]),
      ),
    },
  ],
] as const;
/** How many of a raw input's fields a card draws before it counts the rest. */
const RAW_FIELDS = 12;
/** How many characters of one raw value a card draws before it counts the rest. */
const RAW_VALUE_CAP = 4_000;

for (const [where, surface, read] of [
  ["the chat", "card", false],
  ["the chat's read fallback", "card", true],
  ["the Actions pane", "actions", false],
] as const) {
  test.each(HOSTILE)(
    `raw input with %s renders as bounded plain text in ${where} (#5560)`,
    async (_shape, hostile) => {
      const input: Record<string, unknown> = read ? { request: "read", ...hostile } : hostile;
      const s = socketScene(input, surface);
      await settle();
      const region = s.card()?.querySelector<HTMLElement>("[data-google-unreadable-input]") ?? null;
      expect(region, "RAW_INPUT_REGION_DRAWN").not.toBeNull();
      expect(region!.querySelectorAll("a, [href]").length, "RAW_INPUT_NO_LINK").toBe(0);
      expect(region!.querySelector("img"), "RAW_INPUT_MARKUP_ESCAPED").toBeNull();
      expect(
        [region!.style.maxHeight, region!.style.overflowY],
        "RAW_INPUT_HEIGHT_CLAMPED",
      ).toEqual(["256px", "auto"]);
      const fields = Object.keys(input);
      const drawn = [...region!.querySelectorAll("[data-plain-input-field]")].map(
        (row) => row.firstElementChild?.textContent,
      );
      expect(drawn, "RAW_INPUT_FIELDS_UP_TO_CAP").toEqual(
        fields.slice(0, RAW_FIELDS).map((key) => `${key}:`),
      );
      expect(
        region!.querySelector("[data-plain-input-more]")?.textContent ?? null,
        "RAW_INPUT_REST_COUNTED",
      ).toBe(fields.length > RAW_FIELDS ? `${fields.length - RAW_FIELDS} more fields` : null);
      for (const [key, value] of Object.entries(input).slice(0, RAW_FIELDS)) {
        expect(region!.textContent, `RAW_INPUT_VALUE_AS_TEXT ${key}`).toContain(
          String(value).slice(0, RAW_VALUE_CAP),
        );
      }
    },
  );
}

test.each(["cards", "actions"] as const)(
  "a held d, or a d inside a composition, denies at most the focused one of two pending cards, once (%s) (#5560)",
  async (surface) => {
    const s = socketScene(UNREADABLE, surface);
    act(() =>
      s.socket.deliver({
        type: "tool_approval_request",
        sessionId: "ithaca",
        turnId: "turn-ithaca",
        toolUseId: "google-card-2",
        toolName: "brain_google_gmail_modify",
        input: UNREADABLE,
        kind: "google",
      }),
    );
    await settle();
    const cards = () => [...s.view.container.querySelectorAll<HTMLElement>("[data-approval-card]")];
    expect(cards().length, "TWO_PENDING_CARDS").toBe(2);
    act(() => cards()[0]!.focus());
    // A d that is part of an IME composition is text being typed, never an answer.
    fireEvent.keyDown(cards()[0]!, { key: "d", isComposing: true });
    expect(s.answers(), "COMPOSING_D_DENIES_NOTHING").toEqual([]);
    // A held d: one press, then the key's repeats, wherever focus went after the first answer.
    fireEvent.keyDown(cards()[0]!, { key: "d" });
    for (let i = 0; i < 3; i++)
      fireEvent.keyDown(document.activeElement!, { key: "d", repeat: true });
    await settle();
    expect(
      s.answers().map((frame) => frame.toolUseId),
      "HELD_D_DENIES_FOCUSED_CARD_ONCE",
    ).toEqual(["google-card"]);
    expect(cards().length, "OTHER_CARD_STILL_PENDING").toBe(1);
  },
);

test.each([
  ["gmail.modify", true, true, null],
  ["gmail.modify", false, true, null],
  ["gmail.modify", true, false, null],
  ["gmail.trash", true, true, null],
  ["gmail.trash", false, true, null],
  ["gmail.trash", true, true, "reversible"],
  ["gmail.trash", false, true, "reversible"],
] as const)(
  "the Actions pane's %s card prints only keys it binds, only with a fine pointer (%p) and setting (%p), restorable: %p (#5560)",
  async (operation, fine, enabled, effect) => {
    pointer(fine);
    const s = socketScene(effect ? restorableTrash() : googleApproval(operation), "actions");
    act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(enabled));
    await settle();
    const card = s.card()!;
    const printed = approvalButtons(card)
      .map((button) => / ([ad])$/.exec(button.querySelector("span")?.textContent ?? "")?.[1])
      .filter(Boolean);
    const bound = operation === "gmail.modify" ? ["a", "d"] : ["d"];
    expect(printed, "PANE_MAIL_PRINTS_ONLY_BOUND_KEYS").toEqual(fine && enabled ? bound : []);
    // An irreversible card, and any trash, has no allow key, printed or bound (M4, #6003).
    fireEvent.keyDown(card, { key: "a" });
    const allowed: Extract<ClientMessage, { type: "tool_approval" }>[] =
      operation === "gmail.modify" && enabled
        ? [
            {
              type: "tool_approval",
              toolUseId: "google-card",
              channel: "card",
              turnId: "turn-ithaca",
            },
          ]
        : [];
    expect(s.answers(), "PANE_MAIL_A_AS_BOUND").toEqual(allowed);
    if (allowed.length === 0) {
      fireEvent.keyDown(card, { key: "d" });
      expect(s.answers(), "PANE_MAIL_D_AS_BOUND").toEqual(enabled ? [DENIAL] : []);
    }
  },
);

/* ── #5560 review round: every card answers only the request it drew, settled Google rows stay inert, Enter and Space answer once ── */

/** The same JSON value with every object's fields in the reverse order. */
function reordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reordered);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([key, field]) => [key, reordered(field)]),
  );
}
/** The request the store holds for the card now: its status and revision. */
const standing = (s: ReturnType<typeof socketScene>) => {
  const tool = held(s.root, "google-card");
  return [tool.status, tool.approvalRevision];
};
/** A Google read card for one thread, as the host raises it. */
const readFor = (threadId: string) => ({
  request: "read",
  operation: "gmail.thread.get",
  tool: "get_thread",
  arguments: { threadId },
  choices: ["ALLOW_ONCE", "DENY_ONCE"],
  sessionGrant: true,
});
/** Each way a chat mail card can allow: its Allow, its standing choice, and its `a`. */
const ALLOW_GESTURES = [
  ["Allow", (card: HTMLElement) => fireEvent.click(approvalButtons(card)[0]!)],
  [
    "the standing choice",
    (card: HTMLElement) =>
      fireEvent.click(within(card).getByRole("button", { name: /Always allow/ })),
  ],
  ["a", (card: HTMLElement) => fireEvent.keyDown(card, { key: "a" })],
] as const;

for (const [surface, history] of [
  ["card", false],
  ["timeline", false],
  ["subagent", false],
  ["card", true],
] as const) {
  const where = history ? "a restored chat card" : `the chat's ${surface}`;
  test.each(ALLOW_GESTURES)(
    `%s on ${where} that lands after the host replaced its mail write with another sends nothing, and the redrawn card answers the new request (#5560)`,
    async (_gesture, press) => {
      const s = socketScene(googleApproval(), surface, { revision: "ithaca-rev-1" }, history);
      const card = s.card()!;
      act(() => {
        s.socket.deliver(reraise(googleApproval("gmail.trash"), "ithaca-rev-2"));
        press(card);
      });
      await settle();
      expect(s.answers(), "CHAT_STALE_ALLOW_SENDS_NOTHING").toEqual([]);
      expect(standing(s), "CHAT_CHANGED_REQUEST_STILL_PENDING").toEqual([
        "pending_approval",
        "ithaca-rev-2",
      ]);
      fireEvent.click(approvalButtons(s.card()!)[1]!);
      expect(s.answers(), "CHAT_REDRAWN_CARD_ANSWERS_NEW_REQUEST").toEqual([
        { ...DENIAL, revision: "ithaca-rev-2" },
      ]);
    },
  );
}

test.each([
  ["one this app cannot read", UNREADABLE],
  ["another mail write", googleApproval("gmail.trash")],
] as const)(
  "a refusal on a chat mail card that lands after the host replaced it with %s denies nothing (#5560)",
  async (_change, input) => {
    const s = socketScene(googleApproval(), "card", { revision: "ithaca-rev-1" });
    const deny = approvalButtons(s.card()!)[1]!;
    act(() => {
      s.socket.deliver(reraise(input, "ithaca-rev-2"));
      deny.click();
    });
    await settle();
    expect(s.answers(), "CHAT_STALE_DENIAL_DENIES_NOTHING").toEqual([]);
    expect(standing(s), "CHAT_REPLACEMENT_STILL_PENDING").toEqual([
      "pending_approval",
      "ithaca-rev-2",
    ]);
  },
);

/** One field of the request changed, its revision not: each is still another request. */
const SAME_REVISION_CHANGES = [
  [
    "its input",
    {
      input: {
        ...googleApproval(),
        payload: {
          message_ids: ["18abc999"],
          add_label_ids: ["Label_12"],
          remove_label_ids: ["INBOX"],
        },
      },
    },
  ],
  ["its tool", { toolName: "brain_google_gmail_draft" }],
  ["its kind", { kind: "tool" }],
] as const;
for (const surface of ["card", "actions"] as const) {
  test.each(SAME_REVISION_CHANGES)(
    `an Allow that lands after the host changed only %s, under the same revision, sends nothing (${surface}) (#5560)`,
    async (_field, change) => {
      const s = socketScene(googleApproval(), surface, { revision: "ithaca-rev-1" });
      await settle();
      const allow = approvalButtons(s.card()!)[0]!;
      act(() => {
        s.socket.deliver({ ...reraise(googleApproval(), "ithaca-rev-1"), ...change });
        allow.click();
      });
      await settle();
      expect(s.answers(), "SAME_REVISION_CHANGE_SENDS_NOTHING").toEqual([]);
      expect(standing(s), "SAME_REVISION_CHANGE_STILL_PENDING").toEqual([
        "pending_approval",
        "ithaca-rev-1",
      ]);
    },
  );
  test(`an Allow that lands after the host raised the same request again, its fields in another order, still answers it (${surface}) (#5560)`, async () => {
    const s = socketScene(googleApproval(), surface, { revision: "ithaca-rev-1" });
    await settle();
    const allow = approvalButtons(s.card()!)[0]!;
    act(() => {
      s.socket.deliver(
        reraise(reordered(googleApproval()) as Record<string, unknown>, "ithaca-rev-1"),
      );
      allow.click();
    });
    await settle();
    expect(s.answers(), "REORDERED_INPUT_IS_SAME_REQUEST").toEqual([
      {
        type: "tool_approval",
        toolUseId: "google-card",
        channel: "card",
        turnId: "turn-ithaca",
        revision: "ithaca-rev-1",
      },
    ]);
  });
}

test.each(["card", "timeline"] as const)(
  "a Google read choice that lands after the host asked about another thread sends nothing, and the redrawn card answers the new one (%s) (#5560)",
  async (surface) => {
    const s = socketScene(readFor("ithaca-loom-thread"), surface, { revision: "ithaca-rev-1" });
    const allowOnce = within(s.card()!).getByRole("button", { name: "Allow once" });
    act(() => {
      s.socket.deliver(reraise(readFor("ithaca-suitors-thread"), "ithaca-rev-2"));
      allowOnce.click();
    });
    await settle();
    expect(s.answers(), "CHAT_STALE_READ_CHOICE_SENDS_NOTHING").toEqual([]);
    expect(standing(s), "CHAT_READ_REPLACEMENT_STILL_PENDING").toEqual([
      "pending_approval",
      "ithaca-rev-2",
    ]);
    fireEvent.click(within(s.card()!).getByRole("button", { name: "Allow once" }));
    expect(s.answers(), "CHAT_REDRAWN_READ_CARD_ANSWERS").toEqual([
      {
        type: "tool_approval",
        toolUseId: "google-card",
        updatedInput: { choice: "ALLOW_ONCE" },
        revision: "ithaca-rev-2",
        turnId: "turn-ithaca",
        channel: "card",
      },
    ]);
  },
);

/** A mail card's Allow, and the refusal of a card that only refuses. */
const mailAllow = (card: HTMLElement) => approvalButtons(card)[0]!;
const dontAllow = (card: HTMLElement) => within(card).getByRole("button", { name: "Don't allow" });
const readAllowOnce = (card: HTMLElement) =>
  within(card).getByRole("button", { name: "Allow once" });
/** What a card a refused press can leave focus on is called (#5579): an approval of its tool, or a read card's own question. */
const TOOL_CARD = "Approval: brain_google_gmail_modify";
const READ_CARD = "Google asks: Read this email thread?";
/** Brain's own cards, the training warning (#5127) and the note card (#5126), as the host raises them, and what each is called. */
const TRAINING = {
  request: "training",
  recipient: {
    kind: "model",
    backend: "claude",
    origin: "https://api.anthropic.com",
    billing: "subscription",
    vendor: "anthropic",
  },
  account: "odysseus@example.com",
};
const NOTE = {
  request: "note_body",
  check: "copy",
  path: "notes/voyage-to-pylos.md",
  words: 112,
  preview: [
    {
      field: "content",
      text: "Telemachus, the ship is provisioned and the crew will be at the harbour at first light.",
    },
  ],
  omitted: 0,
};
const TRAINING_CARD = "Brain asks: Send your Google results to Anthropic?";
const NOTE_CARD = "Brain asks: Save copied Google text in your brain?";

test.each([
  [
    "card",
    "a mail write",
    "one this app cannot read",
    googleApproval(),
    UNREADABLE,
    mailAllow,
    TOOL_CARD,
  ],
  [
    "card",
    "one this app cannot read",
    "a mail write",
    UNREADABLE,
    googleApproval(),
    dontAllow,
    TOOL_CARD,
  ],
  [
    "actions",
    "a mail write",
    "one this app cannot read",
    googleApproval(),
    UNREADABLE,
    mailAllow,
    TOOL_CARD,
  ],
  [
    "actions",
    "one this app cannot read",
    "a mail write",
    UNREADABLE,
    googleApproval(),
    dontAllow,
    TOOL_CARD,
  ],
  // #5579: a read card and a mail card are different components, in the timeline and behind the direct card.
  [
    "card",
    "a mail write",
    "a read",
    googleApproval(),
    readFor("ithaca-loom-thread"),
    mailAllow,
    READ_CARD,
  ],
  [
    "card",
    "a read",
    "a mail write",
    readFor("ithaca-loom-thread"),
    googleApproval(),
    readAllowOnce,
    TOOL_CARD,
  ],
  [
    "timeline",
    "a mail write",
    "a read",
    googleApproval(),
    readFor("ithaca-loom-thread"),
    mailAllow,
    READ_CARD,
  ],
  [
    "timeline",
    "a read",
    "a mail write",
    readFor("ithaca-loom-thread"),
    googleApproval(),
    readAllowOnce,
    TOOL_CARD,
  ],
  [
    "card",
    "a read it cannot read",
    "a read",
    UNREADABLE_READ,
    readFor("ithaca-loom-thread"),
    dontAllow,
    READ_CARD,
  ],
  [
    "card",
    "a read",
    "a read it cannot read",
    readFor("ithaca-loom-thread"),
    UNREADABLE_READ,
    readAllowOnce,
    TOOL_CARD,
  ],
  [
    "actions",
    "a mail write",
    "a read",
    googleApproval(),
    readFor("ithaca-loom-thread"),
    mailAllow,
    READ_CARD,
  ],
  [
    "actions",
    "a read",
    "a mail write",
    readFor("ithaca-loom-thread"),
    googleApproval(),
    readAllowOnce,
    TOOL_CARD,
  ],
  // #5604 item 13: Brain's own cards are named focus targets too, in the Actions pane and in the transcript.
  [
    "actions",
    "a read",
    "Brain's training warning",
    readFor("ithaca-loom-thread"),
    TRAINING,
    readAllowOnce,
    TRAINING_CARD,
  ],
  [
    "actions",
    "a read",
    "Brain's note card",
    readFor("ithaca-loom-thread"),
    NOTE,
    readAllowOnce,
    NOTE_CARD,
  ],
  [
    "timeline",
    "a read",
    "Brain's training warning",
    readFor("ithaca-loom-thread"),
    TRAINING,
    readAllowOnce,
    TRAINING_CARD,
  ],
  [
    "timeline",
    "a read",
    "Brain's note card",
    readFor("ithaca-loom-thread"),
    NOTE,
    readAllowOnce,
    NOTE_CARD,
  ],
] as const)(
  "in the %s, a refused press on %s redrawn as %s leaves focus on the card, named as the card, never on the page (#5560, #5579)",
  async (surface, _from, _to, drawn, replacement, control, name) => {
    const s = socketScene(drawn, surface, { revision: "ithaca-rev-1" });
    await settle();
    const pressed = control(s.card()!);
    act(() => pressed.focus());
    expect(document.activeElement === pressed, "PRESSED_CONTROL_FOCUSED").toBe(true);
    act(() => {
      s.socket.deliver(reraise(replacement, "ithaca-rev-2"));
      pressed.click();
    });
    await settle();
    expect(s.answers(), "REFUSED_PRESS_SENDS_NOTHING").toEqual([]);
    expect(pressed.isConnected, "PRESSED_CONTROL_REDRAWN_AWAY").toBe(false);
    const focused = document.activeElement;
    expect(
      focused === s.card()
        ? "the card"
        : !focused || focused === document.body
          ? "the page"
          : focused.outerHTML.slice(0, 80),
      "REFUSED_PRESS_FOCUS_ON_CARD",
    ).toBe("the card");
    // The element focus came back to is announced as the card: a group, by the card's name.
    const named = within(s.view.container).queryAllByRole("group", { name });
    expect(
      named.includes(focused as HTMLElement)
        ? name
        : `${focused?.getAttribute("role")} "${focused?.getAttribute("aria-label") ?? ""}"`,
      "REFUSED_PRESS_FOCUS_NAMED",
    ).toBe(name);
  },
);

/** The chat's group around a read card, whatever state the card is in. */
const readRow = (s: ReturnType<typeof socketScene>) =>
  visibleElement(s.view.container, "[data-google-read-row]");
/** The name a group is announced by: its role and its label, as the transcript reads it. */
const announced = (s: ReturnType<typeof socketScene>, element: HTMLElement) =>
  within(s.view.container).queryAllByRole("group").includes(element)
    ? element.getAttribute("aria-label")
    : `${element.getAttribute("role")} "${element.getAttribute("aria-label") ?? ""}"`;

test.each([
  ["timeline", "Allow once", "Google read approval: allowed once, read thread"],
  [
    "timeline",
    "Allow for this session, Brain",
    "Google read approval: allowed for this session, read thread",
  ],
  ["timeline", "Don't allow", "Google read approval: not allowed, read thread"],
] as const)(
  "in the %s, a read card answered %p is a group named by its outcome and what was read, never as still asking (#5588)",
  async (surface, press, name) => {
    const s = socketScene(readFor("ithaca-loom-thread"), surface);
    await settle();
    expect(announced(s, readRow(s)), "READ_ROW_PENDING_NAME").toBe(READ_CARD);
    fireEvent.click(within(s.card()!).getByRole("button", { name: press }));
    await settle();
    expect(
      readRow(s).querySelector("[data-google-read-approval][data-answered]"),
      "READ_ROW_ANSWERED",
    ).not.toBeNull();
    expect(announced(s, readRow(s)), "READ_ROW_ANSWERED_NAME").toBe(name);
  },
);

test("a read card the host closed is a group named by how it closed and what was read, in the words its line draws (#5588)", async () => {
  const s = socketScene(readFor("ithaca-loom-thread"), "timeline");
  await settle();
  act(() =>
    s.socket.deliver({
      type: "tool_resolution",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "google-card",
      outcome: "expired",
      channel: "card",
      reason: "turn_ended",
    }),
  );
  await settle();
  expect(
    visibleElement(readRow(s), "[data-google-answered-text]").textContent,
    "READ_ROW_CLOSED_LINE",
  ).toMatch(/^Ended without an answer · Read thread/);
  expect(announced(s, readRow(s)), "READ_ROW_CLOSED_NAME").toBe(
    "Google read approval: ended without an answer, read thread",
  );
});

/** The host's settled outcome for the read card, as it reaches every connection that asked for one (#957). */
const readGranted = (extra: Record<string, unknown> = {}) => ({
  type: "tool_resolution",
  sessionId: "ithaca",
  turnId: "turn-ithaca",
  toolUseId: "google-card",
  outcome: "granted",
  channel: "card",
  ...extra,
});

test.each([
  ["Allow once", "Allowed once"],
  ["Allow for this session, Brain", "Allowed for this session"],
] as const)(
  "a read card answered %p whose answer never left reads Withheld, as the host's resolution says (#5604 item 9)",
  async (press, allowed) => {
    const s = socketScene(readFor("ithaca-loom-thread"), "timeline");
    await settle();
    fireEvent.click(within(s.card()!).getByRole("button", { name: press }));
    await settle();
    // The host took the owner's answer: the card says what was chosen.
    act(() => s.socket.deliver(readGranted()));
    await settle();
    const line = () => visibleElement(readRow(s), "[data-google-answered-text]").textContent;
    expect(line(), "READ_CARD_ALLOWED_BEFORE_WITHHELD").toMatch(
      new RegExp(`^${allowed} · Read thread`),
    );
    // Then the request carrying it was stopped before it reached Google: the host says so under the card's id.
    act(() => s.socket.deliver(readGranted({ withheld: { reason: "recipient_restricted" } })));
    await settle();
    expect(line(), "READ_CARD_WITHHELD_LINE").toMatch(/^Withheld · Read thread/);
    expect(
      readRow(s).querySelector("[data-google-read-approval]")!.hasAttribute("data-withheld"),
      "READ_CARD_WITHHELD_MARKED",
    ).toBe(true);
    expect(announced(s, readRow(s)), "READ_CARD_WITHHELD_NAME").toBe(
      "Google read approval: withheld, read thread",
    );
    fireEvent.click(within(readRow(s)).getByRole("button", { name: /^Withheld · Read thread/ }));
    expect(
      visibleElement(readRow(s), "[data-google-answer-withheld]").textContent,
      "READ_CARD_WITHHELD_CAUSE",
    ).toBe("recipient_restricted");
    // A mark is only ever added: a later resolution without it, a late reply's, leaves the card withheld.
    act(() => s.socket.deliver(readGranted()));
    await settle();
    expect(line(), "READ_CARD_WITHHELD_STAYS").toMatch(/^Withheld · Read thread/);
  },
);

/**
 * A host as the server builds it (#5604 item 68): its own handlers answer this tab's frames, and everything they send
 * reaches the tab's socket. `audit`: the host keeps Activity over a database whose `google_call` line names the read
 * card a withheld answer marked (#5604 item 67), as after a restart; otherwise its memory holds the card's marked
 * outcome.
 */
function readHost(from: "memory" | "audit") {
  const db = createUiDb(":memory:");
  teardowns.push(() => db.close());
  db.run("INSERT INTO sessions(id,title,created_at,last_active_at) VALUES ('ithaca','Voyage',0,0)");
  const backend = makeFakeBackend({
    id: "claude",
    // The chat's history ends before the answer on screen: its turn still runs.
    getHistory: async () => [{ role: "user", content: "Prepare the voyage home", toolCalls: [] }],
  });
  const store = createActivityStore(db, { writer: "ithaca-read-host" });
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([backend], "claude"),
    catalog: createSessionCatalog(() => db),
    ...(from === "audit"
      ? { activity: { store, stream: createActivityStream(store), governanceDb: db } }
      : {}),
  });
  teardowns.push(() => host.close());
  if (from === "memory") {
    host.coordinator.recordApprovalOutcome("google-card", {
      outcome: "granted",
      principalId: testPrincipal().id,
      turnId: "turn-ithaca",
      sessionId: "ithaca",
      channel: "card",
    });
    host.coordinator.markApprovalWithheld("google-card", "turn-ithaca", {
      reason: "stale_authority",
    });
  } else
    recordGovernanceEvent(db, {
      kind: "google_call",
      payload: {
        callId: "call-loom",
        tool: "brain_google_gmail_read",
        operation: "gmail.thread.get",
        view: null,
        outcome: "refused",
        code: "approval_denied",
        reason: "stale_authority",
        approvals: [
          {
            tool: "get_thread",
            answeredBy: "card",
            choice: null,
            reason: "stale_authority",
            withheld: true,
            toolUseId: "google-card",
          },
        ],
      },
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      actor: "interactive",
      model: null,
      profile: null,
    });
  /**
   * The host's end of `socket`: what its handlers send reaches that socket, each withheld mark with the chat's run
   * and streaming state just before and just after the tab took it (#5604 item 75).
   */
  const connect = (socket: HostSocket, root: BrainUiRoot) => {
    const marks: Array<{ before: unknown; after: unknown }> = [];
    const run = () => {
      const chat = root.stores.chat.getState();
      return {
        run: chat.runStates.ithaca ?? "idle",
        streaming: chat.buffers.ithaca?.isStreaming ?? false,
      };
    };
    const ws = {
      send: (text: string) => {
        const frame = JSON.parse(text) as { type: string; withheld?: unknown };
        if (frame.type !== "tool_resolution" || frame.withheld === undefined)
          return socket.deliver(frame);
        const before = run();
        socket.deliver(frame);
        marks.push({ before, after: run() });
      },
    };
    host.clients.add(ws, testPrincipal().id);
    /**
     * Hands the host the frames this tab has sent on `socket` so far, as the socket would. Only those: the host here
     * runs no turn, so its answer to the resume ends the chat's stream, and the read the tab's reconnect healing sends
     * after that replaces the transcript with a history that holds no read card.
     */
    const relay = async () => {
      for (const text of socket.sent.slice()) {
        const frame = JSON.parse(text) as ClientMessage;
        if (frame.type !== "client_hello" && frame.type !== "session_resume") continue;
        await act(() =>
          dispatch(host, ws, frame, {
            principal: testPrincipal(),
            authorization: testAuthorization(),
          }),
        );
      }
    };
    return { relay, marks };
  };
  return { connect };
}

test.each(["memory", "audit"] as const)(
  "a read card that missed its withheld mark while its socket was down takes it from the host's replay once the tab connects again and resumes the chat, from the host's %s, and the mark leaves the chat's run and streaming state as they were (#5604 items 56, 67, 68 and 75)",
  async (from) => {
    const s = socketScene(readFor("ithaca-loom-thread"), "timeline");
    // The chat's history arrives while its turn streams: it keeps what is drawn, and the chat's restoration is done,
    // so on reconnect only the tab's reconnect healing asks for the chat again, reattaching to the running turn.
    act(() =>
      s.socket.deliver({
        type: "session_history",
        sessionId: "ithaca",
        messages: [{ role: "user", content: "Prepare the voyage home", toolCalls: [] }],
      }),
    );
    await settle();
    expect(
      s.root.stores.chat.getState().buffers.ithaca?.historyConfirmed,
      "the chat's history is loaded before the socket drops",
    ).toBe(true);
    fireEvent.click(within(s.card()!).getByRole("button", { name: "Allow once" }));
    await settle();
    act(() => s.socket.deliver(readGranted()));
    await settle();
    const line = () => visibleElement(readRow(s), "[data-google-answered-text]").textContent;
    expect(line(), "MISSED_CARD_ALLOWED").toMatch(/^Allowed once · Read thread/);
    expect(
      s.root.stores.chat.getState().buffers.ithaca?.isStreaming,
      "the chat's turn is streaming when the socket drops",
    ).toBe(true);
    // The socket drops, and the marked frame goes out while it is down. The tab connects again on a new socket.
    act(() => s.socket.close(1006, ""));
    s.root.connection.reconnectNow();
    const reopened = HostSocket.last!;
    expect(reopened, "MISSED_CARD_NEW_SOCKET").not.toBe(s.socket);
    act(() => reopened.open());
    // The tab's frames on the new socket reach a host built as the server builds it: its hello, which asks for host
    // outcomes, and the resume its reconnect healing sends for the chat it shows. Everything the host's handlers send
    // back reaches the new socket.
    expect(
      reopened.sent
        .map((text) => JSON.parse(text) as ClientMessage)
        .filter((frame) => frame.type === "client_hello" || frame.type === "session_resume"),
      "MISSED_CARD_RECONNECT_FRAMES",
    ).toEqual([
      expect.objectContaining({
        type: "client_hello",
        capabilities: expect.objectContaining({ toolResolution: true }),
      }),
      { type: "session_resume", sessionId: "ithaca" },
    ]);
    const tab = readHost(from).connect(reopened, s.root);
    await tab.relay();
    await settle();
    expect(line(), "MISSED_CARD_REPLAYED_WITHHELD").toMatch(/^Withheld · Read thread/);
    // The mark changes the card only: the chat's run and streaming state are what they were just before it.
    expect(tab.marks.length, "MISSED_CARD_MARK_RELAYED").toBeGreaterThan(0);
    for (const mark of tab.marks)
      expect(mark.after, "MISSED_CARD_MARK_KEEPS_RUN_STATE").toEqual(mark.before);
  },
);

test("a withheld mark changes no denied read card and no card answered elsewhere (#5604 item 9)", async () => {
  const denied = socketScene(readFor("ithaca-loom-thread"), "timeline");
  await settle();
  fireEvent.click(within(denied.card()!).getByRole("button", { name: "Don't allow" }));
  await settle();
  act(() => denied.socket.deliver(readGranted({ withheld: { reason: "recipient_restricted" } })));
  await settle();
  expect(
    visibleElement(readRow(denied), "[data-google-answered-text]").textContent,
    "READ_CARD_DENIAL_NOT_WITHHELD",
  ).toMatch(/^Not allowed · Read thread/);
  // A denial is sent unchecked: the chat keeps no mark for it.
  expect(
    activeChat(denied.root.stores.chat.getState())
      .messages.flatMap((m) => m.toolCalls)
      .find((t) => t.id === "google-card")?.googleWithheld,
    "READ_CARD_DENIAL_STORE_UNMARKED",
  ).toBeUndefined();
  const elsewhere = socketScene(readFor("ithaca-loom-thread"), "timeline");
  await settle();
  act(() => elsewhere.socket.deliver(readGranted()));
  act(() =>
    elsewhere.socket.deliver(readGranted({ withheld: { reason: "recipient_restricted" } })),
  );
  await settle();
  expect(
    visibleElement(readRow(elsewhere), "[data-google-answered-text]").textContent,
    "READ_CARD_ELSEWHERE_NOT_WITHHELD",
  ).toMatch(/^Answered on another device · Read thread/);
});

/** The chat's group around one of Brain's own cards, whatever state the card is in. */
const brainRow = (s: ReturnType<typeof socketScene>, kind: "training" | "note") =>
  visibleElement(s.view.container, `[data-google-${kind}-row]`);

test.each([
  [
    "training",
    "Proceed: Anthropic does not train on my data",
    TRAINING,
    TRAINING_CARD,
    "Brain's training warning: confirmed, Google to Anthropic",
  ],
  [
    "training",
    "Don't send, nothing reaches Google",
    TRAINING,
    TRAINING_CARD,
    "Brain's training warning: not sent, Google to Anthropic",
  ],
  [
    "note",
    "Write it once with the copied text",
    NOTE,
    NOTE_CARD,
    "Brain's note card: written, copied text",
  ],
  [
    "note",
    "Don't write, nothing enters your brain",
    NOTE,
    NOTE_CARD,
    "Brain's note card: not written, copied text",
  ],
] as const)(
  "in the timeline, Brain's %s card is a group named as the card while it asks, and answered %p, by its outcome (#5579, #5588, #5604 item 13)",
  async (kind, press, input, pending, name) => {
    const s = socketScene(input, "timeline");
    await settle();
    expect(announced(s, brainRow(s, kind)), "BRAIN_ROW_PENDING_NAME").toBe(pending);
    fireEvent.click(within(s.card()!).getByRole("button", { name: press }));
    await settle();
    expect(brainRow(s, kind).querySelector("[data-answered]"), "BRAIN_ROW_ANSWERED").not.toBeNull();
    expect(announced(s, brainRow(s, kind)), "BRAIN_ROW_ANSWERED_NAME").toBe(name);
  },
);

test.each([
  ["training", TRAINING, "Brain's training warning: ended without an answer, Google to Anthropic"],
  ["note", NOTE, "Brain's note card: ended without an answer, copied text"],
] as const)(
  "Brain's %s card the host closed is a group named by how it closed, in the words its line draws (#5588, #5604 item 13)",
  async (kind, input, name) => {
    const s = socketScene(input, "timeline");
    await settle();
    act(() =>
      s.socket.deliver({
        type: "tool_resolution",
        sessionId: "ithaca",
        turnId: "turn-ithaca",
        toolUseId: "google-card",
        outcome: "expired",
        channel: "card",
        reason: "turn_ended",
      }),
    );
    await settle();
    expect(
      visibleElement(brainRow(s, kind), `[data-google-${kind}-line]`).textContent,
      "BRAIN_ROW_CLOSED_LINE",
    ).toMatch(/^Ended without an answer · /);
    expect(announced(s, brainRow(s, kind)), "BRAIN_ROW_CLOSED_NAME").toBe(name);
  },
);

/** Raw input with a repository path and markup in it: as a Google row's, it must stay text. */
const LURE = {
  operation: "gmail.modify",
  note: "notes/ithaca.md",
  markup: "<img src=x onerror=alert(1)>",
};

test.each([
  [
    "a Gmail write it refused",
    "brain_google_gmail_modify",
    googleApproval(),
    (card: HTMLElement) => approvalButtons(card)[1]!,
    "Label_12",
  ],
  [
    "an unknown Google tool it refused",
    "brain_google_calendar_insert",
    LURE,
    (card: HTMLElement) => within(card).getByRole("button", { name: "Don't allow" }),
    "notes/ithaca.md",
  ],
] as const)(
  "once settled, %s keeps its raw input as plain text in its row (#5560)",
  async (_what, toolName, input, refusal, shown) => {
    const s = socketScene(input, "timeline", { toolName });
    fireEvent.click(refusal(s.card()!));
    await settle();
    expect(s.card(), "SETTLED_GOOGLE_ROW_CARD_GONE").toBeNull();
    const row = openTimelineRow(s.view.container, "google-card", /.+/);
    const inputView = visibleElement(row, "[data-plain-input]");
    expect(row.querySelectorAll("a, [href]").length, "SETTLED_GOOGLE_ROW_NO_LINK").toBe(0);
    expect(row.querySelector("img"), "SETTLED_GOOGLE_ROW_MARKUP_ESCAPED").toBeNull();
    expect(inputView.textContent, "SETTLED_GOOGLE_ROW_INPUT_SHOWN").toContain(shown);
  },
);

test("a restored Google card closed by the host keeps its raw input as plain text in its row (#5560)", () => {
  const s = scene(LURE, true, "ithaca", "restored");
  expect(s.card(), "RESTORED_GOOGLE_CARD_DRAWN").not.toBeNull();
  act(() =>
    s.root.stores.chat
      .getState()
      .closeRestoredApprovals("ithaca", [{ toolUseId: "google-card", closure: "ended" }]),
  );
  expect(s.card(), "RESTORED_GOOGLE_CARD_CLOSED").toBeNull();
  // A closed card stays pending in the store, so its row stays open.
  const { row } = timelineHeader(s.view.container, "google-card", /^brain_google/);
  expect(visibleElement(row, "[data-plain-input]").textContent).toContain(LURE.note);
  expect(row.querySelectorAll("a, [href]").length, "SETTLED_GOOGLE_ROW_NO_LINK").toBe(0);
});

test.each([
  ["a Gmail write", "mcp__brain-ui__brain_google_gmail_modify", true],
  ["another tool", "ithaca_ledger", false],
] as const)(
  "a row restored from history for %s draws its input as plain text only if it is a Google tool's (#5560)",
  async (_what, name, google) => {
    const root = createBrainUiRoot({ storage: null });
    roots.push(root);
    root.stores.chat.getState().setActiveSession("ithaca");
    act(() =>
      root.connection.handleServerMessage({
        type: "session_history",
        sessionId: "ithaca",
        messages: [
          { role: "user", content: "Tidy the hall's mail", toolCalls: [] },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "stored", name, input: { note: "notes/ithaca.md" }, output: "done" }],
            parts: [{ kind: "tool", toolIndex: 0 }],
          },
        ],
      }),
    );
    function View() {
      const messages = useChatStore((s) => activeChat(s).messages);
      return (
        <ToolMessage
          live
          toolCalls={messages.flatMap((m) => m.toolCalls)}
          onApproval={() => false}
        />
      );
    }
    const view = render(
      <Provided root={root}>
        <View />
      </Provided>,
    );
    const row = openTimelineRow(
      view.container,
      "stored",
      google ? /^brain_google/ : /^ithaca_ledger/,
    );
    const input = visibleElement(row, google ? "[data-plain-input]" : "a[href]");
    expect(input.textContent).toContain("notes/ithaca.md");
    expect(
      row.querySelector("[data-plain-input]") !== null,
      "HISTORY_ROW_PLAIN_ONLY_FOR_GOOGLE",
    ).toBe(google);
    expect(row.querySelectorAll("a[href]").length > 0, "HISTORY_ROW_LINKS_ONLY_FOR_OTHERS").toBe(
      !google,
    );
  },
);

test.each([
  [
    "the chat's mail card",
    "card",
    googleApproval(),
    (card: HTMLElement) => approvalButtons(card)[0]!,
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ],
  [
    "the chat's card for a request it cannot read",
    "card",
    UNREADABLE,
    (card: HTMLElement) => within(card).getByRole("button", { name: "Don't allow" }),
    DENIAL,
  ],
  [
    "the chat's read card",
    "card",
    readFor("ithaca-loom-thread"),
    (card: HTMLElement) => within(card).getByRole("button", { name: "Allow once" }),
    {
      type: "tool_approval",
      toolUseId: "google-card",
      updatedInput: { choice: "ALLOW_ONCE" },
      turnId: "turn-ithaca",
      channel: "card",
    },
  ],
  [
    "the pane's mail card",
    "actions",
    googleApproval(),
    (card: HTMLElement) => approvalButtons(card)[0]!,
    { type: "tool_approval", toolUseId: "google-card", channel: "card", turnId: "turn-ithaca" },
  ],
  [
    "the pane's card for a request it cannot read",
    "actions",
    UNREADABLE,
    (card: HTMLElement) => within(card).getByRole("button", { name: "Don't allow" }),
    DENIAL,
  ],
] as const)(
  "Enter or Space held down, or pressed inside a composition, on %s answers nothing; a fresh Enter answers once (#5560)",
  async (_where, surface, input, control, answer) => {
    const s = socketScene(input, surface);
    await settle();
    const pressButtonKey = (target: HTMLElement, init: KeyboardEventInit) => {
      const allowed = fireEvent.keyDown(target, init);
      if (
        allowed &&
        (init.key === "Enter" || init.key === " ") &&
        target.tagName === "BUTTON" &&
        !(target as HTMLButtonElement).disabled
      ) {
        fireEvent.click(target);
      }
    };
    const button = control(s.card()!);
    act(() => button.focus());
    for (const key of ["Enter", " "]) {
      pressButtonKey(button, { key, repeat: true });
      expect(s.answers(), `HELD_${key === "Enter" ? "ENTER" : "SPACE"}_ANSWERS_NOTHING`).toEqual(
        [],
      );
      pressButtonKey(button, { key, isComposing: true });
      expect(
        s.answers(),
        `COMPOSING_${key === "Enter" ? "ENTER" : "SPACE"}_ANSWERS_NOTHING`,
      ).toEqual([]);
    }
    pressButtonKey(button, { key: "Enter" });
    await settle();
    expect(s.answers(), "FRESH_ENTER_ANSWERS_ONCE").toEqual([answer]);
  },
);

test("the pane's network card Allow once ignores a held or composing Enter, and a fresh one answers once (#5560)", async () => {
  const s = socketScene(googleApproval(), "actions");
  act(() =>
    s.socket.deliver({
      type: "tool_approval_request",
      sessionId: "ithaca",
      turnId: "turn-ithaca",
      toolUseId: "ithaca-net",
      toolName: "Network",
      input: {},
      kind: "tool",
      origin: "https://ithaca.example:443",
      revision: "net-rev-1",
      network: {
        transport: "http",
        scheme: "https",
        host: "ithaca.example",
        port: 443,
        scopes: ["once"],
      },
    }),
  );
  await settle();
  const pressButtonKey = (target: HTMLElement, init: KeyboardEventInit) => {
    const allowed = fireEvent.keyDown(target, init);
    if (
      allowed &&
      (init.key === "Enter" || init.key === " ") &&
      target.tagName === "BUTTON" &&
      !(target as HTMLButtonElement).disabled
    ) {
      fireEvent.click(target);
    }
  };
  const allowOnce = s.view.getByRole("button", { name: "Allow once" });
  act(() => allowOnce.focus());
  pressButtonKey(allowOnce, { key: "Enter", repeat: true });
  pressButtonKey(allowOnce, { key: "Enter", isComposing: true });
  expect(s.answers(), "PANE_NETWORK_HELD_OR_COMPOSING_ENTER_NOTHING").toEqual([]);
  pressButtonKey(allowOnce, { key: "Enter" });
  await settle();
  expect(s.answers(), "PANE_NETWORK_FRESH_ENTER_ONCE").toEqual([
    {
      type: "tool_approval",
      toolUseId: "ithaca-net",
      revision: "net-rev-1",
      networkScope: "once",
      channel: "card",
      turnId: "turn-ithaca",
    },
  ]);
});

test.each([
  ["once, origin and session", ["once", "origin", "session"], "allow once"],
  ["origin and session", ["origin", "session"], "allow this site"],
  ["session only", ["session"], "allow all sites"],
] as const)(
  "the pane's network card with %s prints the scope a selects, and a selects it (#5560)",
  async (_scopes, scopes, hint) => {
    pointer(true);
    const s = socketScene(googleApproval(), "actions");
    act(() => s.root.stores.ui.getState().setSingleKeyShortcuts(true));
    act(() =>
      s.socket.deliver({
        type: "tool_approval_request",
        sessionId: "ithaca",
        turnId: "turn-ithaca",
        toolUseId: "ithaca-net",
        toolName: "Network",
        input: {},
        kind: "tool",
        origin: "https://ithaca.example:443",
        revision: "net-rev-1",
        network: { transport: "http", scheme: "https", host: "ithaca.example", port: 443, scopes },
      }),
    );
    await settle();
    const card = [...s.view.container.querySelectorAll<HTMLElement>("[data-approval-card]")].find(
      (el) => el.textContent?.includes("Network"),
    )!;
    const printed = card.querySelector('[aria-hidden="true"] span')?.textContent ?? "";
    expect(printed, "NETWORK_HINT_NAMES_SELECTED_SCOPE").toBe(`${hint} a`);
    fireEvent.keyDown(card, { key: "a" });
    await settle();
    expect(
      s.answers().map((frame) => (frame.type === "tool_approval" ? frame.networkScope : null)),
      "NETWORK_A_SELECTS_HINTED_SCOPE",
    ).toEqual([scopes[0]]);
  },
);

test("a raw value past the cap puts only the cap in the page, and counts the rest (#5560)", async () => {
  // Under the client's frame cap, far over the value cap.
  const huge = "Penelope weaves by day. ".repeat(40_000);
  const s = socketScene({ operation: "gmail.modify", shroud: huge }, "card");
  const region = s.card()!.querySelector<HTMLElement>("[data-google-unreadable-input]")!;
  const field = [...region.querySelectorAll("[data-plain-input-field]")].find(
    (row) => row.firstElementChild?.textContent === "shroud:",
  )!;
  const value = field.lastElementChild!;
  const cut = value.querySelector("[data-plain-input-cut]");
  expect(
    (value.textContent ?? "").length - (cut?.textContent ?? "").length,
    "RAW_VALUE_CAPPED",
  ).toBe(RAW_VALUE_CAP);
  expect(cut?.textContent, "RAW_VALUE_REST_COUNTED").toBe(
    ` … ${huge.length - RAW_VALUE_CAP} more characters`,
  );
  expect(value.textContent!.startsWith(huge.slice(0, RAW_VALUE_CAP)), "RAW_VALUE_START_SHOWN").toBe(
    true,
  );
  expect(region.textContent!.length, "RAW_INPUT_DOM_BOUNDED").toBeLessThan(RAW_VALUE_CAP + 200);
});

for (const surface of ["chat", "actions"] as const) {
  for (const action of ["create", "update", "delete", "respond"] as const) {
    test(`Calendar ${action} in ${surface} shows the exact decision and echoes it once`, async () => {
      const input = calendarApproval(action);
      const toolName =
        action === "respond" ? "brain_google_calendar_respond" : "brain_google_calendar_event";
      const s = socketScene(
        input,
        surface === "chat" ? "timeline" : "actions",
        { toolName, revision: "ithaca-rev-1" },
        false,
        3,
      );
      await settle();
      const body = visibleElement(s.card()!, "[data-google-calendar-approval]");
      expect(body?.getAttribute("data-google-calendar-approval"), "CALENDAR_CARD").toBe(
        input.operation,
      );
      expect(body!.textContent).toContain(guest);
      expect(body!.textContent).toContain(owner);
      expect(body!.textContent).toContain("Google emails all attendees");
      expect(body!.textContent).toContain("1 guest");
      expect(body!.querySelector("[data-kit-approval-always]")).toBeNull();
      if (action !== "create") {
        expect(body!.textContent).toContain("This event only");
        expect(body!.textContent, "CALENDAR_EVENT_TARGET").toContain('Event ID "raft"');
      } else expect(body!.textContent).not.toContain("Event ID");
      if (action === "update") {
        expect(
          body!.querySelector('[data-change="removed"]')?.parentElement?.textContent,
        ).toContain(guest);
        expect(body!.querySelector('[data-change="added"]')?.parentElement?.textContent).toContain(
          other,
        );
        expect(body!.textContent).toContain("Ramla Bay");
        expect(body!.textContent).toContain("The cave");
      }
      if (action === "respond") {
        expect(body!.textContent).toContain("At dawn.");
        expect(body!.textContent).toContain("The raft sails at seven.");
      }
      fireEvent.keyDown(s.card()!, { key: "a" });
      expect(s.answers()).toEqual([]);
      fireEvent.click(approvalButtons(body)[0]!);
      await settle();
      expect(s.answers(), "CALENDAR_ECHO").toEqual([
        {
          type: "tool_approval",
          toolUseId: "google-card",
          turnId: "turn-ithaca",
          revision: "ithaca-rev-1",
          channel: "card",
          updatedInput: input,
        },
      ]);
    });
  }
  test(`Calendar malformed or journal-only cards in ${surface} offer denial only`, () => {
    for (const broken of [
      { ...calendarApproval("create"), offers: { allow_always: true, allow_for_session: false } },
      {
        ...calendarApproval("delete"),
        payload: { ...calendarApproval("delete").payload, scope: "series" },
      },
      {
        ...calendarApproval("delete"),
        payload: {
          ...calendarApproval("delete").payload,
          compensation: true,
          previousAttendees: undefined,
          notification: "none",
        },
      },
    ]) {
      const s = scene(broken, true, "ithaca", surface === "actions" ? surface : undefined);
      expect(s.card().querySelector("[data-google-calendar-approval]")).toBeNull();
      fireEvent.keyDown(s.card(), { key: "a" });
      expect(s.decide("google-card", true)).toBe(false);
      expect(s.sent).toEqual([]);
      fireEvent.keyDown(s.card(), { key: "d" });
      expect(s.sent[0]?.type).toBe("tool_denial");
    }
  });
}
test("Calendar rejects an altered, stale or standing decision in both dispatch paths", () => {
  const input = calendarApproval("update");
  const s = scene(input, true, "ithaca");
  const drawn = held(s.root, "google-card");
  const edited = structuredClone(drawn);
  edited.input = { ...input, payload: { ...input.payload, notification: "none" } };
  expect(replyToToolApproval(s.root, "ithaca", s.root.connection.send, edited, true)).toBe(false);
  expect(
    replyToToolApproval(
      s.root,
      "ithaca",
      s.root.connection.send,
      { ...drawn, approvalTurnId: "other-turn" },
      true,
    ),
  ).toBe(false);
  expect(s.decide("google-card", true, true)).toBe(false);
  expect(s.decide("google-card", true, undefined, true)).toBe(false);
  expect(approvalOutcome(drawn, drawn.id, true, true).frame).toBeNull();
  expect(approvalOutcome(drawn, drawn.id, true, undefined, undefined, true).frame).toBeNull();
  expect(s.sent).toEqual([]);
  act(() => {
    expect(s.decide("google-card", false)).toBe(true);
  });
  expect(s.sent[0]?.type).toBe("tool_denial");
  expect(replyToToolApproval(s.root, "ithaca", s.root.connection.send, drawn, true)).toBe(false);
});

test("Calendar separates local-part case, ignores domain case and never guesses guest zones", () => {
  const input = calendarApproval("update");
  const distinct = "Penelope@ithaca.example";
  input.payload.attendees = ["odysseus@ITHACA.EXAMPLE", distinct];
  const props = googleCalendarApprovalProps(input);
  expect(props.ownerListed).toBe(true);
  expect(props.guests, "CALENDAR_AUDIENCE").toEqual([
    { address: distinct, change: "added" },
    { address: guest, change: "removed" },
  ]);
  expect(props.guestTimes).toBeUndefined();
  const self = calendarApproval("create");
  self.payload.attendees = [owner];
  self.payload.notification = "none";
  const s = scene(self, true, "ithaca");
  expect(s.card().textContent).toContain("No guests.");
  expect(s.card().textContent).toContain("No one is emailed");
  expect(s.card().textContent).toContain("Listed attendee");
  expect(s.card().textContent).toContain("Calendar sharing can’t be verified");
});

test("Calendar shows civil days with exclusive end and timed events with exact offsets", () => {
  expect(
    calendarApprovalTime("2026-07-12", "2026-07-13", "America/Los_Angeles"),
    "CALENDAR_CIVIL",
  ).toBe("Sun, 12 Jul 2026 · All day");
  const timed = calendarApprovalTime(
    "2026-07-12T11:00:00+02:00",
    "2026-07-12T11:30:00+02:00",
    "UTC",
  );
  expect(timed).toContain("09:00–09:30 (UTC)");
  expect(timed).toContain("2026-07-12T11:00:00+02:00 – 2026-07-12T11:30:00+02:00");
});

test("Calendar approval binds the requesting tool and revision", () => {
  const input = calendarApproval("respond");
  const s = scene(input, true, "ithaca");
  const drawn = held(s.root, "google-card");
  const chat = s.root.stores.chat.getState();
  const request = (name: string) =>
    act(() =>
      chat.requestToolApproval(
        "ithaca",
        drawn.id,
        name,
        input,
        undefined,
        "google",
        false,
        "turn-ithaca",
        undefined,
        { revision: "rev-2" },
      ),
    );
  request("brain_google_calendar_event");
  expect(s.card().querySelector("[data-google-calendar-approval]")).toBeNull();
  expect(s.decide(drawn.id, true)).toBe(false);
  request(drawn.name);
  expect(replyToToolApproval(s.root, "ithaca", s.root.connection.send, drawn, true)).toBe(false);
  expect(s.sent).toEqual([]);
  act(() => {
    expect(s.decide(drawn.id, true)).toBe(true);
  });
  expect(s.sent).toEqual([
    {
      type: "tool_approval",
      toolUseId: drawn.id,
      turnId: "turn-ithaca",
      channel: "card",
      revision: "rev-2",
      updatedInput: input,
    },
  ]);
});

test("Calendar disambiguates otherwise identical events on the same calendar", () => {
  const first = calendarApproval("delete");
  first.payload.calendar = "loom@ithaca.example";
  const second = structuredClone(first);
  second.payload.eventId = "sail";
  second.payload.snapshot = "b".repeat(64);
  const target = (input: typeof first) => googleCalendarApprovalProps(input).calendar;
  expect(target(first), "CALENDAR_DUPLICATE_TARGET").not.toBe(target(second));
  expect(target(first)).toBe('Calendar ID "loom@ithaca.example" · Event ID "raft"');
  expect(target(second)).toBe('Calendar ID "loom@ithaca.example" · Event ID "sail"');
});

for (const surface of ["timeline", "actions"] as const) {
  for (const change of ["attendee", "revision"] as const) {
    test(`Calendar ${surface} releases an old press without answering a changed ${change}`, async () => {
      const input = calendarApproval("create");
      const toolName = "brain_google_calendar_event";
      const s = socketScene(input, surface, { toolName, revision: "rev-1" }, false, 3);
      await settle();
      const allow = () =>
        approvalButtons(visibleElement(s.card()!, "[data-google-calendar-approval]"))[0]!;
      const pressed = allow();
      fireEvent.pointerDown(pressed);
      const replacement = structuredClone(input);
      if (change === "attendee") replacement.payload.attendees = [owner, other];
      const revision = change === "revision" ? "rev-2" : "rev-1";
      act(() => s.socket.deliver({ ...reraise(replacement, revision), toolName }));
      await settle();
      fireEvent.pointerUp(pressed);
      fireEvent.click(pressed);
      expect(s.answers(), "CALENDAR_PRESS_CHANGED").toEqual([]);
      expect(pressed.isConnected).toBe(false);
      fireEvent.click(allow());
      await settle();
      expect(s.answers()).toEqual([
        {
          type: "tool_approval",
          toolUseId: "google-card",
          channel: "card",
          turnId: "turn-ithaca",
          revision,
          updatedInput: replacement,
        },
      ]);
    });
  }
  for (const toolName of [
    "brain_google_calendar_event",
    "mcp__brain-ui__brain_google_calendar_respond",
  ]) {
    test(`Calendar ${surface} denies mail-shaped input on ${toolName}`, async () => {
      const s = socketScene(googleApproval(), surface, { toolName }, false, 3);
      await settle();
      const card = s.card()!;
      expect(card.querySelector("[data-kit-approval-always]") !== null, "CALENDAR_NO_MAIL").toBe(
        false,
      );
      const drawn = held(s.root, "google-card");
      expect(approvalOutcome(drawn, drawn.id, true, true).frame).toBeNull();
      expect(s.decide(drawn.id, true, true)).toBe(false);
      fireEvent.keyDown(card, { key: "a" });
      expect(s.answers()).toEqual([]);
      fireEvent.keyDown(card, { key: "d" });
      await settle();
      expect(s.answers()).toEqual([DENIAL]);
    });
  }
}

const calendarRead = {
  request: "read",
  operation: "calendar.events.get",
  tool: "get_event",
  arguments: { calendarId: "primary", eventId: "raft" },
  choices: ["ALLOW_ONCE", "DENY_ONCE"],
  sessionGrant: true,
};
const sessionChoice = { choice: "ALLOW_ONCE", forSession: true };
for (const surface of ["card", "timeline", "actions"] as const) {
  for (const [toolName, input, choice] of [
    ["brain_google_calendar_event", calendarRead, sessionChoice],
    ["mcp__brain-ui__brain_google_calendar_respond", calendarRead, sessionChoice],
    ["brain_google_calendar_event", NOTE, { choice: "WRITE_ONCE" }],
  ] as const) {
    test(`Calendar ${surface} refuses ${input.request} on ${toolName}`, async () => {
      const s = socketScene(input, surface, { toolName }, false, 3);
      await settle();
      const card = s.card()!;
      const drawn = held(s.root, "google-card");
      expect(
        approvalOutcome(drawn, drawn.id, true, undefined, undefined, choice).frame,
        "CALENDAR_NO_READ",
      ).toBeNull();
      expect(s.decide(drawn.id, true, undefined, choice)).toBe(false);
      expect(s.decide(drawn.id, true)).toBe(false);
      expect(card.querySelector("[data-google-unreadable-approval]")).not.toBeNull();
      fireEvent.keyDown(card, { key: "a" });
      expect(s.answers()).toEqual([]);
      fireEvent.keyDown(card, { key: "d" });
      await settle();
      expect(s.answers()).toEqual([DENIAL]);
    });
  }
}
test("Calendar reads retain session grants and a write tool can still raise a training warning", () => {
  for (const [toolName, input, answer] of [
    ["brain_google_calendar_read", calendarRead, sessionChoice],
    ["brain_google_calendar_event", TRAINING, { choice: "PROCEED" }],
  ] as const) {
    const s = socketScene(input, "timeline", { toolName }, false, 3);
    const drawn = held(s.root, "google-card");
    const frame = approvalOutcome(drawn, drawn.id, true, undefined, undefined, answer).frame;
    const expected: Extract<ClientMessage, { type: "tool_approval" }> = {
      type: "tool_approval",
      toolUseId: drawn.id,
      channel: "card",
      updatedInput: { choice: answer.choice },
      ...(input === calendarRead ? { forSession: true } : {}),
    };
    expect(frame).toEqual(expected);
    act(() => {
      expect(s.decide(drawn.id, true, undefined, answer)).toBe(true);
    });
    expect(s.answers()).toEqual([{ ...expected, turnId: "turn-ithaca" }]);
  }
});

test("Calendar approval shows the correct civil date when an offset crosses into year 10000", () => {
  expect(
    calendarApprovalTime("9999-12-31T23:00:00-03:00", "9999-12-31T23:30:00-03:00", "UTC"),
    "CALENDAR_FIVE_DIGIT_YEAR",
  ).toContain("Sat, 1 Jan 10000 02:00–02:30 (UTC)");
});

test("Calendar approval distinguishes the year before AD 1 and preserves two-digit years", () => {
  expect(
    calendarApprovalTime("0001-01-01T00:00:00+03:00", "0001-01-01T00:30:00+03:00", "UTC"),
    "CALENDAR_FIRST_YEAR",
  ).toContain("Sun, 31 Dec 1 BC 21:00–21:30 (UTC)");
  expect(calendarApprovalTime("0099-01-01T00:00:00Z", "0099-01-01T00:30:00Z", "UTC")).toContain(
    "Thu, 1 Jan 99 00:00–00:30 (UTC)",
  );
});
