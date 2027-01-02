/**
 * Messages (#1361): the user's message, the assistant's streamed text,
 * thinking and tool calls, and the per-message annotations a turn adds
 * while it runs.
 */
import { isAskDeferredOutput } from "@schlessera/brain-ui-sdk/tool-contracts";
import { settleReceivedAsk } from "./ask-user.js";
import type { ChatMessage, ChatState, SessionChat, ToolCall } from "../chat-state.js";
import type { ChatSliceContext } from "./buffers.js";
import {
  appendPart,
  isLaterTurn,
  laterTurnOf,
  markLater,
  markLaterCall,
  revokeAttachmentUrls,
  withoutRetry,
} from "./buffers.js";
import { claimPrompt } from "./claimed-prompts.js";
import { answerAlone, timesAsked } from "./unsaved-failures.js";

type MessagesSliceSlice = Pick<
  ChatState,
  | "setMessageEffort"
  | "setRetryHandle"
  | "markRetried"
  | "addUserMessage"
  | "claimUserMessage"
  | "noteAsked"
  | "startAssistantMessage"
  | "appendText"
  | "setStatsAnswer"
  | "setLocalExchange"
  | "markLocalExchange"
  | "appendThinking"
  | "startToolCall"
  | "appendToolInput"
  | "completeToolCall"
  | "setToolResult"
>;

const emptyReply = (id: string): ChatMessage => ({
  id,
  role: "assistant",
  content: "",
  thinking: "",
  toolCalls: [],
  parts: [],
  isStreaming: true,
  timestamp: Date.now(),
});

export function createMessagesSlice(ctx: ChatSliceContext): MessagesSliceSlice {
  const { set, get, nextId, mutateBuffer, mutateToolHolder, mutateLastAssistant } = ctx;
  return {
    setMessageEffort(key, requestId, thinkingLevel, effectiveThinkingLevel) {
      mutateBuffer(key, (chat) => ({
        messages: chat.messages.map((message) =>
          message.role === "user" && message.requestId === requestId
            ? {
                ...message,
                thinkingLevel,
                ...(effectiveThinkingLevel !== undefined ? { effectiveThinkingLevel } : {}),
              }
            : message,
        ),
      }));
    },

    markRetried(key, requestId, retried, carried) {
      mutateBuffer(key, (chat) => ({
        messages: chat.messages.map((message) =>
          message.role === "user" && message.requestId === requestId
            ? { ...message, retried, ...carried }
            : message,
        ),
      }));
    },

    setRetryHandle: (key, retryOfTurnId, retrySentAt, turnId) =>
      mutateLastAssistant(
        key,
        (last) => ({
          ...last,
          retryOfTurnId,
          retrySentAt: retryOfTurnId ? retrySentAt : undefined,
        }),
        undefined,
        turnId,
      ),

    // createIfMissing: a user-initiated send must never be dropped, even when
    // the active session's buffer hasn't been materialized yet (cold start
    // racing the history replay).
    addUserMessage: (key, text, source, attachments, effort, files, attachmentFiles, turnId) =>
      mutateBuffer(
        key,
        (chat) => ({
          messages: chat.messages.toSpliced(
            answerAlone(chat.messages, turnId) ?? chat.messages.length,
            0,
            {
              id: nextId(),
              role: "user",
              content: text,
              toolCalls: [],
              parts: [],
              isStreaming: false,
              timestamp: Date.now(),
              source: source ?? "typed",
              ...effort,
              ...(effort?.requestId && (key === null || chat.historyConfirmed)
                ? { sentBelow: timesAsked(chat.messages, text) }
                : {}),
              ...(files?.length ? { files } : {}),
              ...(attachmentFiles?.length ? { attachmentFiles } : {}),
              ...(attachments && attachments.length > 0
                ? { attachments, attachmentCount: attachments.length }
                : {}),
            },
          ),
        }),
        true,
      ),

    claimUserMessage(key, claim) {
      const chat = key === null ? get().draft : get().buffers[key];
      const next = chat && claimPrompt(chat.messages, claim, () => emptyReply(nextId()));
      if (next) mutateBuffer(key, () => next);
      return !!next;
    },

    noteAsked: (key, requestId, turn) =>
      mutateBuffer(key, ({ messages, asked }) => {
        const own = messages.find((m) => m.role === "user" && m.requestId === requestId);
        if (!own) return {};
        if (asked) revokeAttachmentUrls([asked.prompt], messages);
        return { asked: { turn, prompt: own } };
      }),

    startAssistantMessage: (key, turnId, requestId) =>
      mutateBuffer(key, (chat) => ({
        messages: [
          ...chat.messages,
          {
            ...emptyReply(nextId()),
            ...(turnId ? { turnId } : {}),
            ...(requestId ? { requestId } : {}),
          },
        ],
        isStreaming: true,
      })),

    appendText: (key, text, turnId) =>
      mutateLastAssistant(
        key,
        (last) => ({
          ...withoutRetry(last),
          content: last.content + text,
          parts: appendPart(last.parts, "text", text, isLaterTurn(last, turnId)),
        }),
        undefined,
        turnId,
      ),

    setStatsAnswer: (key, sections) =>
      mutateLastAssistant(key, (last) => ({ ...last, statsAnswer: sections })),

    setLocalExchange: (key, exchange) =>
      mutateLastAssistant(key, (last) => ({ ...last, localExchange: exchange })),

    markLocalExchange: (exchangeId, saved, reason) =>
      set((state) => {
        const mark = (chat: SessionChat): SessionChat | null => {
          const index = chat.messages.findIndex((m) => m.localExchange?.id === exchangeId);
          if (index === -1) return null;
          const messages = [...chat.messages];
          const current = messages[index]!;
          const { reason: _previous, ...exchange } = current.localExchange!;
          messages[index] = {
            ...current,
            localExchange: { ...exchange, saved, ...(reason ? { reason } : {}) },
          };
          return { ...chat, messages };
        };
        const draft = state.draft ? mark(state.draft) : null;
        if (draft) return { draft };
        for (const [key, chat] of Object.entries(state.buffers)) {
          const marked = mark(chat);
          if (marked) return { buffers: { ...state.buffers, [key]: marked } };
        }
        return state;
      }),

    appendThinking: (key, text, turnId) =>
      mutateLastAssistant(
        key,
        (last) => ({
          ...withoutRetry(last),
          thinking: (last.thinking || "") + text,
          parts: appendPart(last.parts, "thinking", text, isLaterTurn(last, turnId)),
        }),
        undefined,
        turnId,
      ),

    startToolCall: (key, toolUseId, toolName, turnId) =>
      mutateLastAssistant(
        key,
        (last) => {
          const later = isLaterTurn(last, turnId) ? turnId : undefined;
          const started: ToolCall = {
            id: toolUseId,
            name: toolName,
            input: {},
            inputJson: "",
            status: "streaming",
            startedAt: Date.now(),
          };
          const call = markLaterCall(started, later);
          // A step can be saved, and loaded here, before its calls start. Another
          // turn's call with this id is not that call.
          const saved = last.toolCalls.findIndex(
            (t) =>
              t.id === toolUseId &&
              t.status === "complete" &&
              t.output === undefined &&
              laterTurnOf(t) === later,
          );
          if (saved !== -1 && turnId)
            return { ...last, toolCalls: last.toolCalls.with(saved, call) };
          return {
            ...last,
            parts: [
              ...last.parts,
              markLater(
                { kind: "tool", toolIndex: last.toolCalls.length },
                later === undefined ? undefined : 0,
              ),
            ],
            toolCalls: [...last.toolCalls, call],
          };
        },
        undefined,
        turnId,
      ),

    appendToolInput: (key, partialJson, turnId) =>
      mutateLastAssistant(
        key,
        (last) => {
          if (last.toolCalls.length === 0) return last;
          const tools = [...last.toolCalls];
          const lastTool = tools[tools.length - 1];
          tools[tools.length - 1] = {
            ...lastTool,
            inputJson: lastTool.inputJson + partialJson,
          };
          return { ...last, toolCalls: tools };
        },
        undefined,
        turnId,
      ),

    completeToolCall: (key, toolUseId, toolName, input, turnId) =>
      mutateLastAssistant(
        key,
        (last) => {
          let index = last.toolCalls.findLastIndex(
            (t) => t.id === toolUseId && t.status === "streaming",
          );
          if (index < 0)
            index = last.toolCalls.findLastIndex(
              (t) => t.name === toolName && t.status === "streaming",
            );
          if (index < 0) return last;
          const toolCalls = [...last.toolCalls];
          toolCalls[index] = {
            ...toolCalls[index]!,
            id: toolUseId,
            input,
            status: "complete",
            startedAt: Date.now(),
          };
          return { ...last, toolCalls };
        },
        undefined,
        turnId,
      ),

    setToolResult: (key, toolUseId, output, isError, policyChange, hostStop, turnId) => {
      mutateToolHolder(
        key,
        toolUseId,
        (last) => {
          const index = last.toolCalls.findLastIndex((t) => t.id === toolUseId);
          if (index < 0) return { ...last, nestedResults: (last.nestedResults ?? 0) + 1 };
          return {
            ...last,
            toolCalls: last.toolCalls.map((t, i) =>
              i === index
                ? {
                    ...t,
                    output,
                    isError,
                    ...(policyChange ? { policyChange } : {}),
                    ...(hostStop ? { hostStop } : {}),
                    status: "complete" as const,
                    endedAt: Date.now(),
                  }
                : t,
            ),
          };
        },
        turnId,
        laterTurnOf,
      );
      // The host's stop ends a question with its turn, not with this result.
      if (hostStop || (!isError && (!output || isAskDeferredOutput(output)))) return;
      mutateBuffer(key, (chat) => settleReceivedAsk(chat, toolUseId, output, turnId, isError));
    },
  };
}
