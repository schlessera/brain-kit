import {
  FIRST_PARTY_FAILURE_CLASSES,
  stateRoomEligible,
  HOST_TIMEOUT_OUTCOME_DETAIL,
  hostStopFromOutcomeDetail,
} from "@schlessera/brain-ui-sdk/protocol";
import { hostRefusalToolOutput, hostStopToolOutput } from "../../lib/host-stop.js";
import { sentBelow } from "../../lib/send-order.js";
import { ownImageCount } from "../../lib/photo-set.js";
import { unfoldPrompts } from "../../stores/chat-slices/folded-prompts.js";
import { beforeReplay, holdsCancelled } from "../../stores/chat-slices/unsaved-failures.js";
import { unownedReplyIndex } from "../../stores/chat-slices/turn-reply.js";
import {
  GOOGLE_CALENDAR_ANSWERED_SCHEMA,
  GOOGLE_READ_ANSWERED_SCHEMA,
  isAskDeferredOutput,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { ChatMessage, ToolCall, SessionChat } from "../../stores/chat-store.js";
import type {
  ServerMessage,
  SessionHistoryMessage,
  TurnFailure,
} from "@schlessera/brain-ui-sdk/protocol";
import { formSpecFromInput, reconstructAskUserExchanges } from "../../lib/ask-history.js";
import { bridgePrefixOf } from "../../lib/bridge-tools.js";
import { declaredBridgeTool } from "../../lib/tool-names.js";
import { replayedStatsSections } from "../../lib/stats/context-text.js";
import type { DispatchContext, ServerMessageHandlerMap } from "./types.js";

type ChatFrame =
  | "text_delta"
  | "thinking_delta"
  | "tool_use_start"
  | "tool_input_delta"
  | "tool_use_complete"
  | "tool_approval_request"
  | "google_calendar_answered"
  | "google_read_answered"
  | "tool_result"
  | "ask_user_request"
  | "ask_user_list_request"
  | "ask_user_rank_request"
  | "ask_user_form_request"
  | "result"
  | "retry_receipt"
  | "ask_answer_receipt"
  | "message_blocks"
  | "message_links"
  | "turn_journal"
  | "usage"
  | "local_exchange_result"
  | "session_history"
  | "status";

let historyMessageCounter = 0;
function historyId() {
  return `hist-${++historyMessageCounter}-${Date.now()}`;
}

function convertHistoryMessage(
  msg: SessionHistoryMessage,
  prefix: string | null | undefined,
): ChatMessage {
  // Fallback for history without chronological parts: synthesize the legacy
  // grouped order (thinking, tools, text).
  const parts = msg.parts ?? [
    ...(msg.thinking ? [{ kind: "thinking", text: msg.thinking } as const] : []),
    ...msg.toolCalls.map((_, i) => ({ kind: "tool", toolIndex: i }) as const),
    ...(msg.content ? [{ kind: "text", text: msg.content } as const] : []),
  ];
  const toolCalls = msg.toolCalls.map((tc): ToolCall => {
    const bridgeTool = declaredBridgeTool(tc.name, prefix);
    return {
      id: tc.id,
      name: tc.name,
      ...(bridgeTool !== undefined ? { bridgeTool } : {}),
      input: tc.input,
      inputJson: JSON.stringify(tc.input, null, 2),
      output: tc.output,
      // The host cut this output to fit the replay bound (#4652); the row says so.
      ...(tc.outputCut ? { outputCut: true as const } : {}),
      isError: tc.isError,
      status: "complete",
      ...(tc.policyChange ? { policyChange: tc.policyChange } : {}),
    };
  });
  const askUserExchanges = reconstructAskUserExchanges(toolCalls);
  const images = ownImageCount(msg);
  return {
    id: historyId(),
    fromHistory: true,
    role: msg.role,
    content: msg.content,
    thinking: msg.thinking,
    toolCalls,
    parts,
    isStreaming: false,
    timestamp: Date.now(),
    ...(askUserExchanges ? { askUserExchanges } : {}),
    ...(msg.files?.length ? { files: msg.files } : {}),
    ...(msg.attachmentFiles?.length ? { attachmentFiles: msg.attachmentFiles } : {}),
    ...(images > 0 ? { attachmentCount: images } : {}),
    ...(msg.blocks && msg.blocks.length > 0 ? { blocks: msg.blocks } : {}),
    // Absent means typed: an older host never sends it, and a newer one
    // leaves it off typed messages.
    ...(msg.role === "user" ? { source: msg.source ?? "typed" } : {}),
    ...(msg.role === "user" && msg.thinkingLevel !== undefined
      ? { thinkingLevel: msg.thinkingLevel, effectiveThinkingLevel: msg.effectiveThinkingLevel }
      : {}),
    ...localAnswerFields(msg),
    // The host-proven turn this answer ended (#964); never guessed.
    ...(msg.role === "assistant" && msg.turnId ? { turnId: msg.turnId } : {}),
    ...(msg.role === "assistant" && msg.journal ? { journal: msg.journal } : {}),
    // The failure that ended the turn (#575), drawn as it was live.
    ...(msg.role === "assistant" && msg.failure
      ? {
          failure: msg.failure,
          retryOfTurnId: msg.retryOfTurnId,
          ...(msg.retryOfTurnId && msg.retrySentAt !== undefined
            ? { retrySentAt: msg.retrySentAt }
            : {}),
          ...(msg.retryOfTurnId && msg.retryText !== undefined ? { retryText: msg.retryText } : {}),
        }
      : {}),
    // A Retry-on destination's first message (#5692), within its own text.
    ...(msg.role === "user" && msg.retried && msg.retried.offset <= msg.content.length
      ? { retried: msg.retried }
      : {}),
    // The runtime's own note that the turn stopped (#3356): a status, never
    // the agent's words, and never a fresh alert on replay.
    ...(msg.role === "assistant" && msg.runtimeNotice && !msg.failure
      ? { runtimeNotice: { cause: msg.runtimeNotice.cause } }
      : {}),
  };
}

/**
 * What a failed turn shows when its terminal frame names no failure: an
 * older host, or a turn that stopped for a reason other than the provider.
 * Never nothing — an error outcome with an empty row is the bug (#191).
 */
function unreportedFailure(outcomeDetail: string | undefined): TurnFailure {
  return {
    errorClass: FIRST_PARTY_FAILURE_CLASSES.unknown,
    message: outcomeDetail
      ? `The turn ended with an error (${outcomeDetail}).`
      : "The turn ended with an error.",
  };
}

/**
 * A replayed local exchange's answer (#582), drawn as it was live. An answer
 * for a command this client does not know, or one it cannot read, replays
 * as the empty assistant message it is on the wire.
 */
function localAnswerFields(msg: SessionHistoryMessage): Partial<ChatMessage> {
  const local = msg.role === "assistant" ? msg.localAnswer : undefined;
  if (!local || local.command !== "stats") return {};
  const sections = replayedStatsSections(local.answer);
  if (!sections) return {};
  return {
    statsAnswer: sections,
    localExchange: {
      id: local.exchangeId,
      command: local.command,
      prompt: "",
      answer: local.answer,
      context: "",
      saved: "saved",
    },
  };
}

/** Reads against an existing tail have no closing status. A changed
 * range can replace the tail. Both modes are independent of turn state. */
export function isOlderHistory(
  msg: ServerMessage,
  buffer: SessionChat | null | undefined,
): boolean {
  return msg.type === "session_history" && !!msg.mode && !!buffer?.historyPage;
}

/** Map a frame to the run-state its session should show in the session list. */
export function runStateForFrame(msg: ServerMessage): "streaming" | "queued" | "idle" {
  if (msg.type === "result" || msg.type === "error") return "idle";
  if (msg.type === "status") {
    if (msg.status === "queued") return "queued";
    if (msg.status === "idle" || msg.status === "cancelled") return "idle";
  }
  return "streaming";
}

/**
 * Whether the open reply is that of a message the host has not answered yet,
 * and this end is about something before it (#6269): a chat takes the next
 * message once a turn's result is in, and the turn's closing status, or the
 * answer to a history request, can still be on its way. Neither ends that
 * reply, nor takes the message out of the chat. An end that names the message,
 * or that names no turn and closes no history, is not one of these.
 */
function sentSince(
  msg: Extract<ServerMessage, { type: "status" }>,
  context: DispatchContext,
): boolean {
  const chat = context.buffer();
  const reply = chat?.messages.at(-1);
  if (reply?.role !== "assistant" || !reply.isStreaming || !reply.requestId) return false;
  if (reply.turnId || reply.streamTurnId || msg.requestId === reply.requestId) return false;
  if (!context.frameTurnId && !chat?.replay) return false;
  return context.stores.drafts.getState().sends[reply.requestId]?.state === "pending";
}

/** The messages of this chat that the host has given no receipt for: they are drawn apart from the transcript. */
const unreceipted = (context: DispatchContext) =>
  Object.values(context.stores.drafts.getState().sends)
    .filter(
      (send) =>
        send.sessionId === context.key &&
        (send.state === "pending" || send.state === "unconfirmed"),
    )
    .map(({ text, requestId }) => ({ text, below: sentBelow(context.stores, requestId) }));

/** The history before a request that is sent again. One whose turn ended, and that only
 * `awaits` its answer, does not say what runs. */
const settleBeforeRequest = (context: DispatchContext, awaits = false) =>
  context.state.finishHistoryReplay(
    context.key,
    "requests",
    context.runningTurn ?? (awaits ? undefined : context.frameTurnId),
    unreceipted(context),
  );

export const chatFrameHandlers = {
  google_calendar_answered: (msg, context) => {
    const answer = GOOGLE_CALENDAR_ANSWERED_SCHEMA.safeParse(msg.answer);
    if (
      !answer.success ||
      answer.data.sessionId !== msg.sessionId ||
      answer.data.turnId !== msg.turnId
    )
      return;
    context.state.addCalendarAnswer(context.key, answer.data);
  },
  // A Google read the host answered without a card (#5215, #4207): a
  // session-only display record for this chat's transcript, kept once by id.
  // It never joins a message, so nothing sent to the host can carry it.
  google_read_answered: (msg, context) => {
    const answer = GOOGLE_READ_ANSWERED_SCHEMA.safeParse(msg.answer);
    if (!answer.success || answer.data.sessionId !== msg.sessionId) return;
    context.state.addGoogleReadAnswer(context.key, answer.data);
  },
  text_delta: (msg, context) => {
    // Opening the bubble stays immediate — the first token should show a
    // message starting, and every later delta needs isStreaming to be true.
    context.state.openTurnReply(context.key, context.frameTurnId);
    if (context.frameTurnId) context.state.stampTurn(context.key, context.frameTurnId);
    context.enqueueDelta(context.key, "text", msg.text, context.frameTurnId);
  },
  thinking_delta: (msg, context) => {
    context.state.openTurnReply(context.key, context.frameTurnId);
    if (context.frameTurnId) context.state.stampTurn(context.key, context.frameTurnId);
    context.enqueueDelta(context.key, "thinking", msg.text, context.frameTurnId);
  },
  tool_use_start: (msg, context) => {
    // A tool call INSIDE a subagent nests under its Agent entry, rendered
    // from the activity stream — putting it in the flat transcript would
    // interleave fan-out work with the main turn's steps.
    if (msg.parentToolUseId) return;
    // As a delta does. A page that reconnects can get a turn's tool before the history that shows
    // its answer: an earlier turn's finished answer is not the one that uses it (#6269).
    context.state.openTurnReply(context.key, context.frameTurnId, msg.toolUseId);
    context.state.startToolCall(context.key, msg.toolUseId, msg.toolName, context.frameTurnId);
    // As a delta does: a tool-only reply still belongs to its turn (#4565).
    if (context.frameTurnId)
      context.state.stampToolTurn(context.key, msg.toolUseId, context.frameTurnId);
  },
  tool_input_delta: (msg, context) => {
    context.state.appendToolInput(context.key, msg.partialJson, context.frameTurnId);
  },
  tool_use_complete: (msg, context) => {
    // Subagent tool calls render nested (activity stream), and the flat
    // store's name-based fallback match must never see them.
    if (msg.parentToolUseId) return;
    context.state.completeToolCall(
      context.key,
      msg.toolUseId,
      msg.toolName,
      msg.input,
      context.frameTurnId,
    );
  },
  tool_approval_request: (msg, context) => {
    // The host resends pending approvals after all history chunks (#1259).
    // Finish that replay before restoring its card, so the later running
    // status cannot replace it with history that has no tool entry yet.
    settleBeforeRequest(context);
    context.state.requestToolApproval(
      context.key,
      msg.toolUseId,
      msg.toolName,
      msg.input,
      msg.description,
      msg.kind,
      msg.rememberable,
      context.frameTurnId,
      msg.display,
      {
        ...(msg.sourceToolUseId ? { sourceToolUseId: msg.sourceToolUseId } : {}),
        ...(msg.revision ? { revision: msg.revision } : {}),
        ...(msg.origin ? { origin: msg.origin } : {}),
        ...(msg.network ? { network: msg.network } : {}),
        ...(context.runningTurn ? { runningTurn: context.runningTurn } : {}),
      },
    );
  },
  tool_result: (msg, context) => {
    // A tool the host cut short shows the host's stop, not the runtime's
    // refusal text (#4565), and a tool whose result is the host relay's
    // refusal shows the host's account (#5690); the model already received
    // that text as written.
    context.state.setToolResult(
      context.key,
      msg.toolUseId,
      msg.hostStop
        ? hostStopToolOutput(msg.hostStop)
        : msg.hostRefusal
          ? hostRefusalToolOutput(msg.hostRefusal)
          : msg.output,
      msg.isError,
      msg.policyChange,
      msg.hostStop,
      context.frameTurnId,
    );
    // A subagent's step that caused a session-grant card: the grant list reads again (#5215).
    context.state.noteGoogleGrantCallResult(context.key, msg.toolUseId);
    // A question whose grace window passed: its card awaits the answer (#5691).
    if (!msg.isError && isAskDeferredOutput(msg.output))
      context.state.deferAskExchange(context.key, msg.toolUseId, false, context.frameTurnId);
    // Once the agent receives the ask_user tool result, the exchange is
    // complete — drop any leftover ask_user UI state.
    const ask = context.buffer()?.askUser;
    if (
      ask?.requestId === msg.toolUseId &&
      (!context.frameTurnId || !ask.turnId || ask.turnId === context.frameTurnId) &&
      (ask.answers || ask.order || ask.formAnswers || ask.cancelled)
    ) {
      context.state.clearAskUser(context.key);
    }
  },
  // The request frame's turn is the binding the answer must carry (#910).
  ask_user_request: (msg, context) => {
    settleBeforeRequest(context, msg.awaiting);
    context.state.setAskUserRequest(
      context.key,
      msg.requestId,
      msg.questions,
      context.frameTurnId,
      msg.awaiting,
      context.runningTurn,
    );
    if (msg.awaiting)
      context.state.deferAskExchange(context.key, msg.requestId, true, context.frameTurnId);
  },
  ask_user_list_request: (msg, context) => {
    settleBeforeRequest(context, msg.awaiting);
    const { prompt, scale, items, allowSkip, notes } = msg;
    context.state.setAskUserListRequest(
      context.key,
      msg.requestId,
      {
        prompt,
        scale,
        items,
        allowSkip,
        notes,
      },
      context.frameTurnId,
      msg.awaiting,
      context.runningTurn,
    );
    if (msg.awaiting)
      context.state.deferAskExchange(context.key, msg.requestId, true, context.frameTurnId);
  },
  ask_user_rank_request: (msg, context) => {
    settleBeforeRequest(context, msg.awaiting);
    const { prompt, items, cutoff } = msg;
    context.state.setAskUserRankRequest(
      context.key,
      msg.requestId,
      { prompt, items, ...(cutoff !== undefined ? { cutoff } : {}) },
      context.frameTurnId,
      msg.awaiting,
      context.runningTurn,
    );
    if (msg.awaiting)
      context.state.deferAskExchange(context.key, msg.requestId, true, context.frameTurnId);
  },
  ask_user_form_request: (msg, context) => {
    settleBeforeRequest(context, msg.awaiting);
    context.state.setAskUserFormRequest(
      context.key,
      msg.requestId,
      formSpecFromInput({ prompt: msg.prompt, nodes: msg.nodes }),
      context.frameTurnId,
      msg.awaiting,
      context.runningTurn,
    );
    if (msg.awaiting)
      context.state.deferAskExchange(context.key, msg.requestId, true, context.frameTurnId);
  },
  result: (msg, context) => {
    if (context.key !== null && msg.stateRoom && stateRoomEligible(msg.failure))
      context.state.setStateRoom(context.key, msg.stateRoom);
    if (context.key !== null) context.state.setContextSize(context.key, msg.contextSize);
    // The host's hard turn limit ended it (#3356): the conversation says so,
    // and its open questions say why they closed.
    const timedOut =
      msg.outcome === "cancelled" && msg.outcomeDetail === HOST_TIMEOUT_OUTCOME_DETAIL;
    // The host itself stopped it (#4565): the conversation, and the
    // questions it closed, name that instead of an unexplained end.
    const hostStop =
      msg.outcome === "cancelled" ? hostStopFromOutcomeDetail(msg.outcomeDetail) : undefined;
    // A later turn ended: the chat's earlier deferred questions are no longer
    // answerable as themselves (#5691), as the host ends them.
    if (context.frameTurnId) context.state.endAwaitingQuestions(context.key, context.frameTurnId);
    // Only a result that names its turn can say why that turn's questions closed.
    context.state.endTurnQuestions(
      context.key,
      context.frameTurnId,
      timedOut
        ? "timeout"
        : hostStop !== undefined && context.frameTurnId
          ? "host_stop"
          : undefined,
    );
    if (timedOut)
      context.state.setTurnNotice(context.key, { cause: "timeout" }, context.frameTurnId);
    if (hostStop !== undefined)
      context.state.setTurnNotice(
        context.key,
        { cause: "host_stop", hostStop },
        context.frameTurnId,
      );
    // A tool the runtime never answered before it stopped shows the host's
    // account, not an empty finished card.
    if (hostStop) {
      // Every message of this turn (a diagnostic, then more text, splits
      // it), or the reply no turn owns yet. Without a turn id on the frame
      // nothing establishes which reply it ends.
      const messages = context.buffer()?.messages ?? [];
      const owned = context.frameTurnId
        ? messages.filter(
            (m) => m.role === "assistant" && (m.turnId ?? m.streamTurnId) === context.frameTurnId,
          )
        : [];
      const fallback =
        owned.length || !context.frameTurnId
          ? -1
          : unownedReplyIndex(messages, context.frameTurnId);
      const replies = owned.length ? owned : fallback === -1 ? [] : [messages[fallback]!];
      for (const tool of replies.flatMap((m) => m.toolCalls)) {
        if (tool.output === undefined && tool.status !== "denied")
          context.state.setToolResult(
            context.key,
            tool.id,
            hostStopToolOutput(hostStop),
            true,
            undefined,
            hostStop,
            context.frameTurnId,
          );
      }
    }
    context.state.finishAssistantMessage(context.key);
    // An absent outcome is the legacy wire, where `isError` alone decides.
    const failed = msg.outcome === "error" || (msg.outcome === undefined && msg.isError);
    if (failed) {
      // The terminal frame's failure is the fullest account, so it replaces
      // whatever a diagnostic `error` frame recorded first; without one, a
      // failure already shown stands.
      context.state.failAssistantMessage(
        context.key,
        msg.failure ?? unreportedFailure(msg.outcomeDetail),
        context.frameTurnId,
        msg.failure !== undefined,
      );
    }
    if (failed)
      context.state.setRetryHandle(
        context.key,
        msg.retryOfTurnId,
        msg.retrySentAt,
        context.frameTurnId,
      );
    context.resyncIfNeeded(
      msg.sessionId,
      msg.outcome === "cancelled" ? context.frameTurnId : undefined,
    );
  },
  // Receipts are connection-wide: they never reach a session's demux.
  retry_receipt: (msg, context) => context.retryReceipt(msg),
  ask_answer_receipt: (msg, context) => context.answerReceipt(msg),
  message_blocks: (msg, context) => {
    // Arrives after `result`, for the turn's own assistant message. An
    // answer never waits on it: the markdown is already on screen, and this
    // only says which spans to draw as blocks (D42). Targeted by the turn
    // the frame belongs to: a queued follow-up may already have opened a
    // newer assistant message by the time the pass returns.
    context.state.setMessageBlocks(context.key, msg.blocks, context.frameTurnId);
  },
  message_links: (msg, context) => {
    // The host saved the turn's answer linking promoted copies (#1698); the
    // streamed text still links turn temp. Any time around the result.
    context.state.rewriteMessageLinks(context.key, msg.links, context.frameTurnId);
  },
  usage: (msg, context) => {
    if (!msg.budget) return;
    const buffer = context.key === null ? context.state.draft : context.state.buffers[context.key];
    const current =
      buffer?.journals?.[msg.turnId] ??
      buffer?.messages.findLast(
        (message) => (message.turnId ?? message.streamTurnId) === msg.turnId,
      )?.journal;
    if (current?.budget && current.budget.observedAt > msg.observedAt) return;
    context.state.setTurnJournal(context.key, msg.turnId, {
      ...(current ?? {
        state: "unrecorded",
        changedFiles: null,
        steeringFiles: null,
        costUsd: null,
        costIsEstimate: null,
        profile: null,
        actor: null,
        model: null,
        policyHash: null,
        sharedAttribution: false,
        observedAt: null,
      }),
      budget: msg.budget,
    });
  },
  turn_journal: (msg, context) => {
    const buffer = context.key === null ? context.state.draft : context.state.buffers[context.key];
    const current =
      buffer?.journals?.[msg.turnId] ??
      buffer?.messages.findLast(
        (message) => (message.turnId ?? message.streamTurnId) === msg.turnId,
      )?.journal;
    const budget =
      current?.budget &&
      (!msg.journal.budget || current.budget.observedAt > msg.journal.budget.observedAt)
        ? current.budget
        : msg.journal.budget;
    context.state.setTurnJournal(context.key, msg.turnId, {
      ...msg.journal,
      ...(budget ? { budget } : {}),
    });
  },
  local_exchange_result: (msg, context) => {
    context.state.markLocalExchange(msg.exchangeId, msg.saved ? "saved" : "unsaved", msg.reason);
  },
  session_history: (msg, context) => {
    const buffer = context.key === null ? context.state.draft : context.state.buffers[context.key];
    const prefix = bridgePrefixOf(context.stores, context.key);
    const received = msg.messages.map((entry) => {
      const message = convertHistoryMessage(entry, prefix);
      if (!message.turnId) return message;
      const old =
        buffer?.journals?.[message.turnId] ??
        buffer?.messages.findLast(
          (prior) => (prior.turnId ?? prior.streamTurnId) === message.turnId,
        )?.journal;
      if (
        !old?.budget ||
        (message.journal?.budget && message.journal.budget.observedAt >= old.budget.observedAt)
      )
        return message;
      return {
        ...message,
        journal: {
          ...(message.journal ?? {
            state: "unrecorded" as const,
            changedFiles: null,
            steeringFiles: null,
            costUsd: null,
            costIsEstimate: null,
            profile: null,
            actor: null,
            model: null,
            policyHash: null,
            sharedAttribution: false,
            observedAt: null,
          }),
          budget: old.budget,
        },
      };
    });
    const page =
      msg.hasMore && msg.startIndex && msg.totalMessages && msg.rangeDigest
        ? {
            startIndex: msg.startIndex,
            totalMessages: msg.totalMessages,
            rangeDigest: msg.rangeDigest,
          }
        : undefined;
    const sent = unreceipted(context).map(({ text }) => text);
    if (context.key !== null && isOlderHistory(msg, buffer)) {
      const replace = msg.mode === "replace";
      const { startIndex } = buffer!.historyPage!;
      const older = replace
        ? [
            ...received.slice(0, startIndex),
            ...unfoldPrompts(received.slice(startIndex), buffer!.messages, { sent }),
          ]
        : received;
      context.state.applyOlderHistory(context.key, older, replace, page);
      context.state.joinAskAnswers(context.key);
      if (msg.stateRoom) context.state.setStateRoom(context.key, msg.stateRoom, true);
      context.state.setContextSize(context.key, msg.contextSize);
      return;
    }
    const before = msg.append ? buffer?.replay?.received : [];
    const drawn = buffer?.replay ? beforeReplay(buffer) : (buffer?.messages ?? []);
    const converted = before ? unfoldPrompts(received, drawn, { before, sent }) : received;
    if (msg.append) {
      context.state.appendMessages(context.key, converted);
      context.state.joinAskAnswers(context.key);
    } else {
      // First (replacing) chunk = fresh authoritative transcript. Cancel any
      // pending reconnect resync so we don't redundantly re-fetch it, and
      // mark this session cold-resumed so idle-status handling doesn't loop.
      context.state.setMessages(context.key, converted, page);
      context.state.joinAskAnswers(context.key);
      if (context.key !== null) context.state.setStateRoom(context.key, msg.stateRoom, true);
      if (context.key !== null) context.state.setContextSize(context.key, msg.contextSize);
      context.markHistoryReplaced(context.key);
    }
    if (context.key !== null) {
      context.state.noteHistoryChunk(context.key);
      context.state.noteHistoryLoaded(context.key);
    }
  },
  status: (msg, context) => {
    const ended = msg.status === "idle" || msg.status === "cancelled";
    // Asked before the replay below is closed.
    const unheard = ended && sentSince(msg, context);
    // Both a resume and the host's connect snapshot send their scoped status
    // after all history chunks. A queued request is not that answer.
    if (context.frameSessionId && msg.status !== "queued") {
      // A read that began before a turn was cancelled can lack what the next one has, so
      // what the page drew of that turn is compared with the last read that is due (#1717).
      // Until then the rows are in their places, as below a request.
      const buffer = context.buffer();
      const waits =
        !!buffer && holdsCancelled(buffer) && context.readsAgain(context.frameSessionId);
      // The turn an end names is over, so only another status names the running one.
      context.state.finishHistoryReplay(
        context.key,
        waits ? "requests" : !ended || unheard,
        ended ? undefined : context.frameTurnId,
        unreceipted(context),
      );
      if (context.key !== null) context.state.noteHistorySettled(context.key);
    }
    if (!ended && msg.status !== "queued" && context.frameTurnId)
      context.state.joinRunningReply(context.key, context.frameTurnId);
    // A model call the runtime is retrying: the turn is alive, and says why
    // it is waiting (#575). Any other progress means the retry is behind it.
    if (msg.status === "thinking" || msg.status === "tool_executing") {
      context.state.setRetry(context.key, msg.retry ?? null, context.frameTurnId);
    }
    // Only finish streaming if this buffer actually started it
    if (ended && !unheard && context.buffer()?.isStreaming) {
      context.state.joinRunningReply(context.key, context.frameTurnId);
      context.state.finishAssistantMessage(context.key);
    }
    // A session that finished while we were offline never delivers its
    // `result` — the idle status on reconnect is the cue to resync. Keyed to
    // THIS frame's session: a background session settling must not consume
    // (or trigger) the active session's pending resync.
    if (msg.status === "idle" || msg.status === "cancelled") {
      context.state.endTurnQuestions(context.key, context.frameTurnId);
      const current = context.stores.chat.getState();
      context.resyncIfNeeded(
        context.frameSessionId ?? current.activeSessionId,
        msg.status === "cancelled" ? context.frameTurnId : undefined,
      );
      // The selected session's history is still unconfirmed (#1328): the
      // host is idle, so no snapshot is coming. Only the active session's
      // own (or an unscoped legacy) idle counts.
      if (!context.frameSessionId || context.frameSessionId === current.activeSessionId) {
        context.restoreIfNeeded(context.frameSessionId ?? null);
      }
    }
  },
} satisfies ServerMessageHandlerMap<ChatFrame>;
