import { dropReplay } from "../stores/chat-slices/transcript.js";
import { separateOpenApprovals } from "../stores/chat-slices/turn-reply.js";
import { failedHere } from "../stores/chat-slices/unsaved-failures.js";
import type {
  ClientMessage,
  ConsumerServerMessage,
  InboxView,
  ServerMessage,
  ServerLocationRequest,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  HANDOFF_ATTACHMENTS_CAPABILITY,
  HANDOFF_RETRY_CAPABILITY,
} from "@schlessera/brain-ui-sdk/protocol";
import { sentBelow } from "../lib/send-order.js";
import type { BrainUiServices } from "../root.js";
import { restorationOf, type ChatState, type ChatKey } from "../stores/chat-state.js";
import type { SessionChat } from "../stores/chat-store.js";
import { dispatchServerMessage } from "../hooks/websocket-handlers/index.js";
import { isOlderHistory, runStateForFrame } from "../hooks/websocket-handlers/chat.js";
import type { DispatchContext } from "../hooks/websocket-handlers/types.js";
import type { HistoryPages } from "./history-pages.js";
import { sessionActivity } from "./session-activity.js";
import type { DeltaBuffer } from "./delta-buffer.js";
import type { ReconnectHealing } from "./reconnect.js";
import type { RestorationDriver } from "./restoration.js";
import type { createSessionReadiness } from "./session-readiness.js";
import type { TurnRetries } from "./turn-retry.js";
import type { FollowUpPlacement } from "./follow-ups.js";
import { refusalReason } from "../lib/turn-failure-core.js";
import type { AccountServices } from "./account.js";
import type { createConversationClient } from "../voice/conversation-client.js";

type InboundConversation = Pick<
  ReturnType<typeof createConversationClient>,
  "frame" | "receive" | "historyOwnerFor" | "state"
>;

interface InboundDeps {
  disposed: () => boolean;
  conversation: InboundConversation;
  adoption: ReturnType<typeof createConversationClient>["adoption"];
  deltas: DeltaBuffer;
  pages?: Pick<HistoryPages, "receive" | "discard">;
  healing: ReconnectHealing;
  restoration: Pick<RestorationDriver, "restoreIfNeeded" | "onDiscard">;
  readiness: Pick<
    ReturnType<typeof createSessionReadiness>,
    "arrived" | "frame" | "discarded" | "readsAgain"
  >;
  retries: Pick<TurnRetries, "receipt">;
  followUps: FollowUpPlacement;
  services: AccountServices;
  /** The gated outbound path. */
  send: (message: ClientMessage) => boolean;
  /** The host continues an inbox view from a cursor (#6278). */
  catchesUpInbox: () => boolean;
  /** The raw socket, for the activity subscription the host expects unconditionally. */
  socketSend: (message: ClientMessage) => void;
  requestBrowserLocation: (msg: ServerLocationRequest) => void;
}

/**
 * Frames that feed their own store and never touch chat state, routed
 * before the per-session demux. Activity stream frames, local exchange
 * results (#582: one names its message by exchange id, wherever that message
 * is) and handoff answers (#61: they name the review that asked) — and the
 * connection's own frames: retry and answer receipts, a session's queue
 * report (#1002) and a refused change to it (#6568), which say nothing about
 * run state either.
 */
const CONNECTION_WIDE = new Set<ServerMessage["type"]>([
  "retry_receipt",
  "ask_answer_receipt",
  "session_queue",
  "follow_up_refused",
  "scope_decision_receipt",
  "server_hello",
  "activity_snapshot",
  "activity_delta",
  "inbox_snapshot",
  "inbox_catch_up",
  "inbox_delta",
  "draft_save_receipt",
  "local_exchange_result",
  "handoff_draft",
  "handoff_receipt",
  "network_grants",
  "network_turns",
  "network_rule_review",
]);

/**
 * The voice conversation's own frames (#3389), dispatched connection-wide at
 * the point the conversation client sees every frame. Nothing after that
 * reads them: they carry no chat state, run state or request receipt.
 * `tool_resolution` is the conversation client's too, but it continues to the
 * demux, which records its session's run state before dispatching it once.
 */
const CONVERSATION_OWNED = new Set<ServerMessage["type"]>([
  "dialogue_history",
  "conversation_opened",
  "conversation_closed",
  "conversation_event",
  "conversation_work",
  "conversation_output",
  "conversation_permission",
]);

/** What a resume sends again of finished turns. None of it says which turn is running. */
const SAYS_NO_TURN = new Set<ServerMessage["type"]>([
  "message_blocks",
  "message_links",
  "turn_journal",
  "usage",
  "google_calendar_answered",
  "google_read_answered",
  "tool_resolution",
]);

const WRITES = new Set<ServerMessage["type"]>(["text_delta", "thinking_delta", "tool_use_start"]);

type Question = Extract<
  ConsumerServerMessage,
  {
    type:
      | "ask_user_request"
      | "ask_user_list_request"
      | "ask_user_rank_request"
      | "ask_user_form_request";
  }
>;

const isAwaitingQuestion = (msg: ConsumerServerMessage): msg is Question =>
  (msg.type === "ask_user_request" ||
    msg.type === "ask_user_list_request" ||
    msg.type === "ask_user_rank_request" ||
    msg.type === "ask_user_form_request") &&
  msg.awaiting === true;

/**
 * Every inbound frame, in order: the voice conversation's prefilter (its own
 * frames go from there straight to the map), the restoration and
 * turn-boundary prefilter, request receipts, then the typed handler map —
 * once for connection-wide frames, or after the demux has found the frame's
 * session buffer. The map is the single routing table.
 */
export function createInbound(root: BrainUiServices, deps: InboundDeps) {
  // A connect snapshot may answer after its captured turn ended on this socket.
  const endedTurns = new Map<string, Set<string>>();
  /** The turn each session is running, as this socket's own frames say. */
  const runningTurns = new Map<string, string>();
  /** Questions that wait for the frame that says which turn is running. */
  const heldQuestions = new Map<string, ConsumerServerMessage[]>();

  /**
   * Lazily open a session-scoped activity subscription (live subagent rows,
   * server-stamped tool timing). Idempotent per connection; the subscribed set
   * resets when a new socket's server_hello arrives.
   */
  function ensureActivitySubscription(sessionId: string | null | undefined): void {
    if (!sessionId) return;
    const activity = root.stores.activity.getState();
    if (!activity.supported || activity.subscribed[sessionId]) return;
    activity.markSubscribed(sessionId);
    // Its snapshot carries OPEN runs and has the finished ones read (`applySessionSnapshot`).
    deps.socketSend(sessionActivity(sessionId));
  }

  /**
   * Durable Queue/Actions (#684). Repeating a subscribe re-snapshots it, or
   * has the host send what changed since the last one (#6278). It
   * goes through the client's public `send`, the same path a card's decision
   * frame takes, so both share one transport and one connected check.
   */
  function subscribeInbox(view: InboxView, fresh = false): void {
    const inbox = root.stores.inbox.getState();
    if (!inbox.supported) return;
    const since = !fresh && deps.catchesUpInbox() ? inbox.continuation(view) : undefined;
    deps.send({ type: "inbox_subscribe", view, ...since });
  }

  function context(
    state: ChatState,
    key: ChatKey,
    frameSessionId: string | undefined,
    frameTurnId: string | undefined,
    buffer: () => SessionChat | null | undefined,
  ): DispatchContext {
    return {
      stores: root.stores,
      state,
      frameSessionId,
      frameTurnId,
      runningTurn: frameSessionId ? runningTurns.get(frameSessionId) : undefined,
      key,
      buffer,
      enqueueDelta: deps.deltas.enqueue,
      ensureActivitySubscription,
      subscribeInbox,
      requestBrowserLocation: deps.requestBrowserLocation,
      resyncIfNeeded: deps.healing.resyncIfNeeded,
      restoreIfNeeded: deps.restoration.restoreIfNeeded,
      markHistoryReplaced: deps.healing.markHistoryReplaced,
      readsAgain: deps.readiness.readsAgain,
      retryReceipt: deps.retries.receipt,
      answerReceipt: (msg) => {
        // An answer to a question whose turn ended starts the next turn in
        // its chat (#5691): the receipt names that chat, whichever is open.
        if (msg.state === "accepted" && msg.sessionId)
          root.stores.chat.getState().answeredAwaiting(msg.sessionId, msg.requestId, msg.turnId);
        // Closed after it was accepted: lost before its turn, the question
        // ended meanwhile (#6497).
        else if (msg.state === "closed" && msg.sessionId)
          root.stores.chat
            .getState()
            .lateAnswerClosed(
              msg.sessionId,
              msg.requestId,
              msg.submissionId,
              msg.reason ?? "not_recognized",
              msg.turnId,
            );
        deps.services.answers.receipt(msg);
      },
      draftSaved: (msg) => deps.services.drafts.saveReceipt(msg),
      queueReport: deps.followUps.queueReport,
      followUpEdits: deps.followUps.edits,
      conversation: deps.conversation.receive,
    };
  }

  /** Dispatch a frame once, outside the per-session demux. */
  function dispatchConnectionWide(msg: ConsumerServerMessage): void {
    const state = root.stores.chat.getState();
    const key = state.activeSessionId;
    dispatchServerMessage(
      msg,
      context(state, key, undefined, undefined, () =>
        key === null ? state.draft : state.buffers[key],
      ),
    );
  }

  /**
   * Does this frame announce the identity of the conversation THIS client just
   * started?
   *
   * The old test was `session_info || result` for any unknown session, which
   * adopted whichever arrived first — an older background turn finishing, or
   * another client's new session, would capture the user's draft and bind it to
   * a transcript they never wrote. `draftId` is minted per draft turn and echoed
   * on `session_info`, so a match is proof.
   *
   * A server too old to echo it sends no `draftId`, and the pre-existing
   * behaviour applies rather than the draft never binding at all: correctness
   * where the information exists, compatibility where it does not.
   */
  function isOurDraftAnnouncement(state: ChatState, msg: ServerMessage): boolean {
    // A terminal result has no draft correlation. Another client's turn may
    // finish before our session_info arrives, so it can never claim our draft.
    if (msg.type !== "session_info") return false;
    const pending = state.pendingDraftId;
    if (msg.draftId) return msg.draftId === pending;
    // A resumed session (a late answer to opening or restoring one, #1328)
    // is never the conversation a draft is starting.
    if (msg.isNew === false) return false;
    // Known contextual work stays excluded after leave; only active voice may
    // exclude unknown requests by capability. A retained profile is historical.
    const voice = deps.conversation.state.getState();
    if (msg.requestId && voice.work[msg.requestId]?.provenance === "contextual") return false;
    if (voice.active && voice.profile?.capabilities.contextualTasks === "supported") return false;
    // No echo to compare against.
    return true;
  }

  /**
   * Restoration failures and turn boundaries, before the frame is routed.
   * Returns false when the frame is fully handled here.
   */
  function prefilter(msg: ServerMessage): boolean {
    const { sessionId, turnId } = msg as { sessionId?: string; turnId?: string };
    if (
      msg.type === "error" &&
      msg.code === "SESSION_NOT_FOUND" &&
      sessionId &&
      !msg.requestId &&
      !turnId &&
      !msg.failure
    ) {
      deps.deltas.flush();
      if (sessionId === deps.healing.reattaching()) deps.healing.endReattach();
      root.stores.chat
        .getState()
        .failRestore(sessionId, { reason: "missing", message: msg.message });
      return false;
    }
    // A history read failing does not cancel a turn or disprove drawn content.
    if (
      msg.type === "error" &&
      msg.code === "SESSION_LOAD_ERROR" &&
      sessionId &&
      !msg.requestId &&
      !turnId &&
      !msg.failure
    ) {
      deps.deltas.flush();
      root.stores.connection.getState().reportError(msg.code, msg.message);
      if (sessionId === deps.healing.reattaching()) deps.healing.endReattach();
      // The selected session stays selected, and sending into it stays
      // blocked: the view says it could not be restored instead (#1328).
      if (restorationOf(root.stores.chat.getState())?.sessionId === sessionId) {
        root.stores.chat
          .getState()
          .failRestore(sessionId, { reason: "error", message: msg.message });
      }
      return false;
    }
    // A snapshot taken before the turn ended can arrive after its result.
    // Only an explicitly deferred request still takes an answer then.
    if (
      sessionId &&
      turnId &&
      endedTurns.get(sessionId)?.has(turnId) &&
      (msg.type === "tool_approval_request" ||
        ((msg.type === "ask_user_request" ||
          msg.type === "ask_user_list_request" ||
          msg.type === "ask_user_rank_request" ||
          msg.type === "ask_user_form_request") &&
          !msg.awaiting))
    ) {
      if (msg.type === "tool_approval_request") separateApprovals(msg.toolUseId);
      return false;
    }
    if (msg.type === "status") {
      deps.deltas.flush();
      const live = sessionId
        ? root.stores.chat.getState().buffers[sessionId]?.messages.at(-1)
        : undefined;
      const currentTurn = live?.streamTurnId ?? live?.turnId;
      if (
        live?.isStreaming &&
        currentTurn &&
        sessionId &&
        turnId &&
        turnId !== currentTurn &&
        endedTurns.get(sessionId)?.has(turnId)
      )
        return false;
    }
    if (
      sessionId &&
      turnId &&
      (msg.type === "result" ||
        (msg.type === "status" && (msg.status === "idle" || msg.status === "cancelled")))
    ) {
      const ended = endedTurns.get(sessionId) ?? new Set<string>();
      ended.add(turnId);
      endedTurns.set(sessionId, ended);
    }
    return true;
  }

  /** A frame of this socket that is never applied. */
  function discarded(msg: ServerMessage): void {
    deps.readiness.discarded(msg);
    // It may have said which turn runs, or that none does.
    const { sessionId } = msg as { sessionId?: string };
    if (sessionId) runningTurns.delete(sessionId);
  }

  /**
   * A frame for a chat being deleted is dropped, and one for a chat still
   * being checked waits: `again` runs once the host says it is live.
   */
  function withheld(msg: ServerMessage, again: () => void, adopted?: string): boolean {
    const deletions = root.stores.deletions;
    const scope = msg as { sessionId?: string; ownerId?: string };
    if (deletions.fencedFrame(scope)) {
      discarded(msg);
      return true;
    }
    const key = deletions.validatingFrame(scope);
    if (!key || key === adopted) return false;
    const opens = root.stores.connection.getState().socketOpens;
    const history =
      msg.type === "session_history" || (msg.type === "status" && msg.status === "idle");
    const asked = history ? deps.restoration.onDiscard(key) : undefined;
    const pageId = msg.type === "session_history" ? msg.pageId : undefined;
    const current = () => opens === root.stores.connection.getState().socketOpens;
    deletions.defer(
      key,
      () => {
        if (current()) again();
      },
      () => {
        asked?.();
        if (pageId) deps.pages?.discard(pageId);
        if (current()) discarded(msg);
      },
    );
    return true;
  }

  function handleServerMessage(msg: ServerMessage): void {
    // Once, in the order the host sent them: what waits for a check is applied later.
    deps.readiness.arrived(msg);
    route(msg);
  }

  function route(msg: ServerMessage): void {
    if (deps.disposed() || root.authLock.state.getState().phase !== "active") return;
    // Retire before a non-delta frame could flush the retired chat's queued
    // text, or an earlier read's staged history.
    if (msg.type === "chat_retired") {
      dispatchConnectionWide(msg);
      deps.services.safety.frame(msg);
      return;
    }
    const deletions = root.stores.deletions;
    let adopted: string | undefined;
    if (msg.type === "server_hello") deletions.hello(msg);
    else {
      if (deletions.fencedFrame(msg as { sessionId?: string; ownerId?: string })) {
        discarded(msg);
        return;
      }
      // A retained owner can disappear from the list when its first
      // native session adopts it. Only the matching snapshot read on
      // this socket can prove that transition. Publish the native binding
      // before releasing any work that was waiting on its old key.
      if (msg.type === "dialogue_history") adopted = deps.adoption(msg);
      if (adopted && (deletions.blocked(adopted) || deletions.known(adopted))) return;
      if (adopted && !deletions.mine(adopted)) adopted = undefined;
      // Before paging stages it: the read a page belongs to must still be
      // open when the frame comes back.
      if (withheld(msg, () => route(msg), adopted)) return;
    }
    // Paging can hand on a transcript it staged from earlier frames, whose
    // chat may have been closed or put under a check since.
    const deliver = (frame: ServerMessage): void => {
      if (frame !== msg && withheld(frame, () => deliver(frame))) return;
      deps.readiness.frame(frame, () => dispatch(frame, frame === msg ? adopted : undefined));
    };
    if (deps.pages) deps.pages.receive(msg, deliver);
    else deliver(msg);
  }

  function dispatch(msg: ServerMessage, adopted?: string): void {
    // The SDK client consumes `pong` for liveness and never hands one on, so
    // the map has no entry for it (#3389). Neither does a frame fed in here.
    if (msg.type === "pong") return;
    const deletions = root.stores.deletions;
    // Voice frames bypass handleFrame; flush earlier backend text before observing them.
    if (msg.type.startsWith("conversation_")) deps.deltas.flush();
    const routed = deps.conversation.frame(msg);
    if (!routed) return;
    msg = routed;
    if (CONVERSATION_OWNED.has(msg.type)) {
      dispatchConnectionWide(msg);
      if (adopted) deletions.adopted(adopted);
      return;
    }
    if (deps.services.safety.frame(msg)) return;
    // No status has to follow a replay that the host gives up, and `prefilter` ends its error.
    if (msg.type === "error") releaseQuestions(msg);
    if (!prefilter(msg)) return;
    noteRunningTurn(msg);
    if (!holdQuestion(msg)) {
      releaseQuestions(msg);
      handleFrame(msg);
    }
    // A lagging snapshot can also reconstruct an open tool without a
    // request frame. Apply the same terminal evidence to its saved reply.
    if (msg.type === "session_history" && msg.sessionId) {
      const ended = endedTurns.get(msg.sessionId);
      if (ended?.size) root.stores.chat.getState().endTurnQuestions(msg.sessionId, ended);
    }
    // After the demux, so a draft that just became this session is already
    // the session in view and is not mistaken for unwatched work.
    if (msg.type === "server_hello") {
      deps.services.trackers.hello(msg);
      deps.services.drafts.hello(msg);
      deps.services.attachmentReads.hello(msg);
      root.stores.handoff
        .getState()
        .setAttachmentsSupported(msg.capabilities?.[HANDOFF_ATTACHMENTS_CAPABILITY] === true);
      root.stores.handoff
        .getState()
        .setRetrySupported(msg.capabilities?.[HANDOFF_RETRY_CAPABILITY] === true);
      // Resume reports even an empty queue. Revalidate retained background
      // pills too; the selected session already reattaches on connection.
      for (const sessionId of Object.keys(root.stores.followUp.getState().pending)) {
        if (sessionId !== root.stores.chat.getState().activeSessionId)
          deps.send({ type: "session_resume", sessionId });
      }
    } else {
      deps.services.trackers.frame(msg);
      deps.services.attachmentReads.frame(msg);
    }
  }

  /**
   * Which turn a session is running. The host resends a pending approval
   * before the status that names its turn, so the first one says it too.
   */
  function noteRunningTurn(msg: ServerMessage): void {
    const { sessionId, turnId } = msg as { sessionId?: string; turnId?: string };
    if (!sessionId) return;
    const running = runningTurns.get(sessionId);
    if (
      msg.type === "result" ||
      (msg.type === "status" && (msg.status === "idle" || msg.status === "cancelled"))
    ) {
      if (!turnId || turnId === running) runningTurns.delete(sessionId);
      return;
    }
    if (!turnId) return;
    if (
      msg.type === "session_info" ||
      (msg.type === "status" && msg.status !== "queued") ||
      (msg.type === "tool_approval_request" && !running)
    )
      runningTurns.set(sessionId, turnId);
    // The host holds one request under an ID across its chats. An open card
    // of another chat is not that request.
    if (msg.type === "tool_approval_request") separateApprovals(msg.toolUseId, sessionId);
  }

  /**
   * The host sends a question whose turn ended before the status that names the
   * running turn, and the history is settled before its card is drawn. A failure
   * that only this page has can be in the running turn's words, and nothing but
   * that name tells the two apart (#577). Keep the question until it is here.
   */
  function holdQuestion(msg: ConsumerServerMessage): boolean {
    if (!isAwaitingQuestion(msg) || !msg.sessionId || runningTurns.has(msg.sessionId)) return false;
    const chat = root.stores.chat.getState().buffers[msg.sessionId];
    if (!chat?.replay || chat.replay.requests) return false;
    if (![...chat.messages, ...chat.replay.base.messages].some(failedHere)) return false;
    heldQuestions.set(msg.sessionId, [...(heldQuestions.get(msg.sessionId) ?? []), msg]);
    return true;
  }

  /** Draws the questions that waited for `msg`, in their order, before it is handled. */
  function releaseQuestions(msg: ConsumerServerMessage): void {
    const { sessionId, turnId } = msg as { sessionId?: string; turnId?: string };
    const held = sessionId && heldQuestions.get(sessionId);
    if (!held || CONNECTION_WIDE.has(msg.type) || SAYS_NO_TURN.has(msg.type)) return;
    if (msg.type === "status" && msg.status === "queued") return;
    heldQuestions.delete(sessionId);
    // Only the running turn writes.
    if (turnId && WRITES.has(msg.type)) runningTurns.set(sessionId, turnId);
    for (const question of held) handleFrame(question);
  }

  /** Keep the open cards under `toolUseId`, except those of the chat the
   * request goes to, from being answered as a request they do not show. */
  function separateApprovals(toolUseId: string, except?: string): void {
    const chat = root.stores.chat;
    const { buffers } = chat.getState();
    const next = { ...buffers };
    let changed = false;
    for (const [id, buffer] of Object.entries(buffers)) {
      if (id === except) continue;
      const messages = separateOpenApprovals(buffer.messages, toolUseId);
      if (messages === buffer.messages) continue;
      next[id] = { ...buffer, messages };
      changed = true;
    }
    if (changed) chat.setState({ buffers: next });
  }

  /** Request receipts: a send accepted, refused or failed after it ran. */
  function trackRequest(msg: ServerMessage, state: ChatState): void {
    if (
      (msg.type === "session_info" || (msg.type === "status" && msg.status === "queued")) &&
      msg.requestId
    ) {
      state.setChatReceipt(msg.requestId, "accepted", msg.sessionId);
      if (msg.type === "status") root.stores.followUp.getState().markAccepted(msg.requestId);
      // Before the demux below: a new conversation's draft must already be
      // its session's when the view follows the session there.
      if (msg.type === "session_info") {
        const pending = root.stores.drafts.getState().sends[msg.requestId];
        if (pending?.sessionId && deps.conversation.historyOwnerFor(pending.sessionId))
          root.stores.drafts
            .getState()
            .associateVoice(pending.draftId, msg.sessionId, msg.requestId, pending.sessionId);
      }
      const { turnId } = msg as { turnId?: string };
      const turn = turnId ? { turnId } : {};
      if (deps.services.drafts.receipt(msg.requestId, "accepted", msg.sessionId, undefined, turn))
        state.clearChatReceipt(msg.requestId);
      // A follow-up sent as the session went idle runs at once, never queued:
      // its turn is starting now, so it is the agent's (#1002).
      if (msg.type === "session_info") {
        const below = sentBelow(root.stores, msg.requestId);
        const started = root.stores.followUp.getState().takeLocal(msg.requestId);
        if (started) deps.followUps.place({ ...started, sessionId: msg.sessionId, ...turn }, below);
      }
    } else if (msg.type === "error" && !msg.requestId) {
      deps.services.drafts.error(msg);
    }
    if (msg.type === "error" && msg.requestId) {
      state.setChatReceipt(msg.requestId, "refused", msg.sessionId);
      // A turn-scoped error in a session means the request ran there: it was
      // accepted, then failed. One with no session left nothing to return to,
      // so its words come back to the draft, as a refusal's do.
      if (
        deps.services.drafts.receipt(
          msg.requestId,
          msg.turnId && msg.sessionId ? "accepted" : "refused",
          msg.sessionId,
          refusalReason(msg),
          { turnId: msg.turnId, failed: true },
        )
      )
        state.clearChatReceipt(msg.requestId);
      root.stores.handoff.getState().noteRefusal(msg.requestId, msg.message);
      // A refused follow-up was never pending; the composer keeps its draft.
      // A turn-scoped error is not a refusal: the follow-up's turn started
      // and failed before it named itself, so the message is the agent's and
      // belongs above that failure.
      const below = sentBelow(root.stores, msg.requestId);
      const ran =
        msg.turnId && msg.sessionId
          ? root.stores.followUp.getState().takeLocal(msg.requestId)
          : null;
      if (ran)
        deps.followUps.place(
          { ...ran, sessionId: msg.sessionId!, turnId: msg.turnId! },
          below,
          true,
        );
      else root.stores.followUp.getState().dropLocal(msg.requestId);
    }
  }

  /** The run state and reattach bookkeeping of a scoped frame. Returns false to drop the frame. */
  function noteRunState(
    msg: ServerMessage,
    state: ChatState,
    frameSessionId: string | undefined,
  ): boolean {
    if (
      msg.type === "status" &&
      frameSessionId &&
      msg.status !== "queued" &&
      msg.status !== "idle" &&
      msg.status !== "cancelled"
    ) {
      // Any resumed buffer may have missed an old turn ending, including a
      // background session reopened after reconnect. New turns get new answers.
      // The new turn's request can already stand below the old answer.
      const live = state.buffers[frameSessionId]?.messages.findLast((m) => !m.turnShell);
      const oldTurn = live?.streamTurnId ?? live?.turnId;
      if (msg.turnId && live?.isStreaming && oldTurn && oldTurn !== msg.turnId)
        state.finishAssistantMessage(frameSessionId);
    }
    const reattachSessionId = deps.healing.reattaching();
    if (msg.type === "status" && reattachSessionId !== null) {
      // The host's own answer for the session being reattached settles it.
      // A queued status (another request waiting) names no running turn:
      // the reattach waits for one that does, or that ends it.
      if (frameSessionId === reattachSessionId && msg.status !== "queued") {
        deps.healing.endReattach();
      }
      // The host greets every connection with an unscoped idle, also while
      // this session's turn is still running beside others. That greeting is
      // not about the session in view; the reattach's answer is (#1013).
      else if (!frameSessionId && state.activeSessionId === reattachSessionId) return false;
    }
    if (frameSessionId) {
      // Reading earlier messages says nothing about a live turn or its queue.
      if (isOlderHistory(msg, state.buffers[frameSessionId])) return true;
      // `detail` on a queued status is the host's queue-pressure note; it rides
      // along so the session's badge can show WHY it is queued deep.
      const queueNote = msg.type === "status" && msg.status === "queued" ? msg.detail : undefined;
      // `message_blocks` arrives AFTER the turn's result (D42), and
      // `message_links` may (#1698); neither may reopen a finished session
      // or touch a queued follow-up that may already be running, so they
      // take no part in run state. Nor does a Google answered record (#4207),
      // which session resume replays for finished turns, or a read card's
      // withheld mark (#5604 item 56), which resume and a client's hello
      // replay for finished turns.
      if (
        msg.type !== "message_blocks" &&
        msg.type !== "message_links" &&
        msg.type !== "turn_journal" &&
        msg.type !== "usage" &&
        msg.type !== "google_calendar_answered" &&
        msg.type !== "google_read_answered" &&
        !(msg.type === "tool_resolution" && msg.withheld) &&
        !(msg.type === "error" && msg.requestId && !msg.turnId)
      ) {
        state.setRunState(frameSessionId, runStateForFrame(msg), queueNote);
      }
    }
    return true;
  }

  /** The buffer a scoped frame lands in, or undefined when it has none. */
  function bufferKeyFor(
    msg: ServerMessage,
    state: ChatState,
    frameSessionId: string | undefined,
  ): ChatKey | undefined {
    if (!frameSessionId) {
      // A handoff's own request that never named its new chat (#5692): refused before it existed. Its answer is the
      // sheet's or the failure card's, never a turn of the source chat in view.
      const requestId = (msg as { requestId?: string }).requestId;
      if (requestId && root.stores.handoff.getState().sentRequestIds.includes(requestId))
        return undefined;
      return state.activeSessionId; // null = the draft view
    }
    if (state.buffers[frameSessionId]) return frameSessionId;
    if (
      msg.type === "session_info" &&
      msg.draftId &&
      root.stores.handoff.getState().pendingSend?.draftId === msg.draftId
    ) {
      // A handoff destination (#61) just got its identity. It has no draft
      // buffer to adopt, so open one holding the reviewed text the host was
      // sent, and let the turn's frames stream into it like any session.
      const handoff = root.stores.handoff.getState();
      const sent = handoff.pendingSend!;
      // An earlier send of this review created it (an uncertain send, then an edit and another): what it carried
      // is not what was sent last, so the destination opens from its own history instead (#5708).
      if (msg.requestId && msg.requestId !== sent.requestId) {
        handoff.noteCreated(sent.handoffId, frameSessionId, false);
        return undefined;
      }
      state.setMessages(frameSessionId, []);
      state.addUserMessage(
        frameSessionId,
        sent.text,
        "handoff",
        undefined,
        { requestId: sent.requestId },
        undefined,
        sent.attachmentFiles,
      );
      // A Retry-on's first message reads as the retried request, as its replay will (#5692).
      if (sent.retried)
        state.markRetried(frameSessionId, sent.requestId, sent.retried, {
          ...(sent.files?.length ? { files: sent.files } : {}),
          ...(sent.attachmentCount ? { attachmentCount: sent.attachmentCount } : {}),
        });
      state.startAssistantMessage(frameSessionId, undefined, sent.requestId);
      handoff.noteCreated(sent.handoffId, frameSessionId, true);
      return frameSessionId;
    }
    if (msg.type === "session_info" && msg.draftId && state.detachedDrafts[msg.draftId]) {
      // A new conversation the reader left before it was answered (#951):
      // its transcript becomes that session's, and the view stays put.
      state.bindDetachedDraft(msg.draftId, frameSessionId);
      return frameSessionId;
    }
    if (state.draft && isOurDraftAnnouncement(state, msg)) {
      // A draft run just got its server identity: adopt the draft buffer.
      state.bindDraftSession(frameSessionId);
      return frameSessionId;
    }
    if (msg.type === "session_info" && frameSessionId === state.activeSessionId) {
      // The ACTIVE session announced itself but has no buffer yet — the cold
      // reattach case (PWA relaunch mid-turn; the server may skip the history
      // frame when a first turn has no history yet). Materialize the buffer so
      // this session_info and every following delta land instead of vanishing.
      state.setActiveSession(frameSessionId);
      return frameSessionId;
    }
    // History replay may create a buffer (cold resume / reattach).
    if (msg.type === "session_history") return frameSessionId;
    // Scoped frame for a session with no buffer (never opened, or evicted):
    // the badge above is all we track. The transcript heals via
    // session_resume when the user opens it.
    return undefined;
  }

  function handleFrame(msg: ConsumerServerMessage): void {
    // Every frame that is not itself a delta must see the transcript fully
    // applied: the demux below reads buffer state, and the store records parts in
    // arrival order, so a tool call landing ahead of buffered text would reorder
    // the message.
    if (msg.type !== "text_delta" && msg.type !== "thinking_delta") deps.deltas.flush();
    if (CONNECTION_WIDE.has(msg.type)) {
      dispatchConnectionWide(msg);
      return;
    }
    const state = root.stores.chat.getState();
    trackRequest(msg, state);

    // Parallel-session demux (per-session buffers). Every frame is scoped by
    // sessionId; a scoped frame lands in ITS session's buffer, so a background
    // session's transcript keeps accumulating while another one is in view.
    // Frames without a sessionId (legacy single-session servers, or a new
    // session's pre-binding frames) apply to the buffer in view.
    const frameSessionId = (msg as { sessionId?: string }).sessionId;
    if (!noteRunState(msg, state, frameSessionId)) return;
    // A permission outcome is the voice client's, whether or not its session
    // has a buffer here; only its run state belongs to the demux.
    if (msg.type === "tool_resolution") {
      dispatchConnectionWide(msg);
      return;
    }
    const key = bufferKeyFor(msg, state, frameSessionId);
    if (key === undefined) return;
    if (
      (msg.type === "session_info" || msg.type === "status") &&
      msg.requestId &&
      msg.thinkingLevel !== undefined
    ) {
      root.stores.chat
        .getState()
        .setMessageEffort(key, msg.requestId, msg.thinkingLevel, msg.effectiveThinkingLevel);
    }
    dispatchServerMessage(
      msg,
      context(state, key, frameSessionId, (msg as { turnId?: string }).turnId, () => {
        const s = root.stores.chat.getState();
        return key === null ? s.draft : s.buffers[key];
      }),
    );
  }

  return {
    handleServerMessage,
    /** A chat was closed: its frames are dropped from here on, and the next read sends it again. */
    forget(sessionId: string): void {
      runningTurns.delete(sessionId);
      heldQuestions.delete(sessionId);
    },
    /** A new socket: turns ended on the previous one no longer filter its frames. */
    resetTurns(): void {
      endedTurns.clear();
      runningTurns.clear();
      // The next socket sends them again.
      heldQuestions.clear();
      // A connect greeting may send status before re-announcing cards.
      // It cannot settle an interrupted replay from the previous socket,
      // whose drafts and closures the next one still has to give back.
      const chat = root.stores.chat;
      const buffers = { ...chat.getState().buffers };
      let interrupted = false;
      for (const [id, buffer] of Object.entries(buffers)) {
        if (!buffer.replay) continue;
        buffers[id] = dropReplay(buffer);
        interrupted = true;
      }
      if (interrupted) chat.setState({ buffers });
    },
  };
}
