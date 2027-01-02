/**
 * Messages (#1361): the user's message, the assistant's streamed text,
 * thinking and tool calls, and the per-message annotations a turn adds
 * while it runs.
 */
import { isAskDeferredOutput } from "@schlessera/brain-ui-sdk/tool-contracts";
import { settleReceivedAsk } from "./ask-user.js";
import type { ChatKey, ChatState, SessionChat, ToolCall } from "../chat-state.js";
import type { ChatSliceContext } from "./buffers.js";
import {
  appendPart,
  isLaterTurn,
  laterTurnOf,
  markLater,
  markLaterCall,
  withoutRetry,
} from "./buffers.js";
import { callTurn, findTool, toolIdentity } from "./tool-identity.js";
import { requestReplyIndex, supersededRow, toolTurnAt } from "./turn-reply.js";

type MessagesSliceSlice = Pick<
  ChatState,
  | "setMessageEffort"
  | "setRetryHandle"
  | "markRetried"
  | "addUserMessage"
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

export function createMessagesSlice(ctx: ChatSliceContext): MessagesSliceSlice {
  const { set, nextId, mutateBuffer, mutateLastAssistant } = ctx;
  function updateCall(
    key: ChatKey,
    id: string | undefined,
    turnId: string | undefined,
    update: (tool: ToolCall) => ToolCall,
    transition?: Pick<ToolCall, "name" | "input">,
  ) {
    mutateBuffer(key, (chat) => {
      const call = findTool(chat.messages, id, turnId, transition);
      if (!call || call === "stale") return {};
      const message = chat.messages[call.holder]!;
      if (id !== undefined && message.toolCalls[call.index]!.status !== "streaming") return {};
      const toolCalls = [...message.toolCalls];
      toolCalls[call.index] = update(toolCalls[call.index]!);
      return { messages: ctx.replaceMessage(chat, call.holder, { ...message, toolCalls }) };
    });
  }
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
    addUserMessage: (key, text, source, attachments, effort, files, attachmentFiles) =>
      mutateBuffer(
        key,
        (chat) => ({
          messages: [
            ...chat.messages,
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
              ...(files?.length ? { files } : {}),
              ...(attachmentFiles?.length ? { attachmentFiles } : {}),
              ...(attachments && attachments.length > 0
                ? { attachments, attachmentCount: attachments.length }
                : {}),
            },
          ],
        }),
        true,
      ),

    startAssistantMessage: (key, turnId, requestId) =>
      mutateBuffer(key, (chat) => ({
        messages: [
          ...chat.messages,
          {
            id: nextId(),
            role: "assistant",
            content: "",
            thinking: "",
            toolCalls: [],
            parts: [],
            isStreaming: true,
            timestamp: Date.now(),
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
            ...toolIdentity(toolUseId, turnId),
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
              laterTurnOf(t) === later &&
              [undefined, turnId].includes(callTurn(t)),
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

    appendToolInput: (key, partialJson, toolUseId, turnId) =>
      updateCall(key, toolUseId, turnId, (tool) => ({
        ...tool,
        ...toolIdentity(tool.id, turnId, tool),
        inputJson: tool.inputJson + partialJson,
      })),

    completeToolCall: (key, toolUseId, toolName, input, turnId) =>
      updateCall(
        key,
        toolUseId,
        turnId,
        (tool) => ({
          ...tool,
          ...toolIdentity(toolUseId, turnId, tool),
          id: toolUseId,
          input,
          status: "complete",
          startedAt: Date.now(),
        }),
        { name: toolName, input },
      ),

    setToolResult: (key, toolUseId, output, isError, policyChange, hostStop, turnId) => {
      mutateBuffer(key, (chat) => {
        const call = findTool(chat.messages, toolUseId, turnId);
        if (call === "stale") return {};
        if (!call) {
          // A nested call's result counts on its own turn's reply.
          const own = turnId ? requestReplyIndex(chat.messages, turnId) : -1;
          const holder =
            own !== -1 ? own : chat.messages.findLastIndex((m) => m.role === "assistant");
          if (holder < 0) return {};
          const message = chat.messages[holder]!;
          const nestedResults = (message.nestedResults ?? 0) + 1;
          return { messages: ctx.replaceMessage(chat, holder, { ...message, nestedResults }) };
        }
        const message = chat.messages[call.holder]!;
        const tool = message.toolCalls[call.index]!;
        // A new shell can receive a result before its saved tool arrives.
        // A matching id in a finished reply does not make it the holder.
        if (
          turnId &&
          message.fromHistory &&
          !(callTurn(tool) ?? laterTurnOf(tool) ?? toolTurnAt(chat.messages, call.holder, tool)) &&
          (tool.output !== undefined ||
            tool.outputCut ||
            tool.isError ||
            supersededRow(chat.messages, call.holder, toolUseId, turnId))
        )
          return {};
        const toolCalls = message.toolCalls.with(call.index, {
          ...tool,
          ...toolIdentity(toolUseId, turnId, tool),
          output,
          isError,
          ...(policyChange ? { policyChange } : {}),
          ...(hostStop ? { hostStop } : {}),
          status: "complete",
          endedAt: Date.now(),
        });
        return { messages: ctx.replaceMessage(chat, call.holder, { ...message, toolCalls }) };
      });
      // The host's stop ends a question with its turn, not with this result.
      if (hostStop || (!isError && (!output || isAskDeferredOutput(output)))) return;
      mutateBuffer(key, (chat) => settleReceivedAsk(chat, toolUseId, output, turnId, isError));
    },
  };
}
