/**
 * Messages (#1361): the user's message, the assistant's streamed text,
 * thinking and tool calls, and the per-message annotations a turn adds
 * while it runs.
 */
import type { ChatKey, ChatState, SessionChat, ToolCall } from "../chat-state.js";
import type { ChatSliceContext } from "./buffers.js";
import { appendPart, withoutRetry } from "./buffers.js";
import { findTool, toolIdentity } from "./tool-identity.js";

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

    setRetryHandle: (key, retryOfTurnId, retrySentAt) =>
      mutateLastAssistant(key, (last) => ({
        ...last,
        retryOfTurnId,
        retrySentAt: retryOfTurnId ? retrySentAt : undefined,
      })),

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

    appendText: (key, text) =>
      mutateLastAssistant(key, (last) => ({
        ...withoutRetry(last),
        content: last.content + text,
        parts: appendPart(last.parts, "text", text),
      })),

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

    appendThinking: (key, text) =>
      mutateLastAssistant(key, (last) => ({
        ...withoutRetry(last),
        thinking: (last.thinking || "") + text,
        parts: appendPart(last.parts, "thinking", text),
      })),

    startToolCall: (key, toolUseId, toolName, turnId) =>
      mutateLastAssistant(key, (last) => ({
        ...last,
        parts: [...last.parts, { kind: "tool", toolIndex: last.toolCalls.length }],
        toolCalls: [
          ...last.toolCalls,
          {
            id: toolUseId,
            name: toolName,
            input: {},
            inputJson: "",
            ...toolIdentity(toolUseId, turnId),
            status: "streaming",
            startedAt: Date.now(),
          },
        ],
      })),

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

    setToolResult: (key, toolUseId, output, isError, policyChange, hostStop, turnId) =>
      mutateBuffer(key, (chat) => {
        const call = findTool(chat.messages, toolUseId, turnId);
        if (call === "stale") return {};
        const holder = call?.holder ?? chat.messages.findLastIndex((m) => m.role === "assistant");
        if (holder < 0) return {};
        const message = chat.messages[holder]!;
        if (!call) {
          const nestedResults = (message.nestedResults ?? 0) + 1;
          return { messages: ctx.replaceMessage(chat, holder, { ...message, nestedResults }) };
        }
        const tool = message.toolCalls[call.index]!;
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
        return { messages: ctx.replaceMessage(chat, holder, { ...message, toolCalls }) };
      }),
  };
}
