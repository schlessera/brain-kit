/**
 * Messages (#1361): the user's message, the assistant's streamed text,
 * thinking and tool calls, and the per-message annotations a turn adds
 * while it runs.
 */
import type { ChatKey, ChatMessage, ChatState, SessionChat, ToolCall } from "../chat-state.js";
import type { ChatSliceContext } from "./buffers.js";
import { appendPart, withoutRetry } from "./buffers.js";

// A reconnected answer may still bear a previous turn's stamp. Keep the
// tool's own start on the live call through immutable updates, out of JSON.
const inputTurn = Symbol("inputTurn");
const initialId = Symbol("initialId");
type LiveTool = ToolCall & { [inputTurn]?: string; [initialId]?: string };

function sameTurn(tool: LiveTool, turnId?: string) {
  return !turnId || !tool[inputTurn] || tool[inputTurn] === turnId;
}

// A diagnostic can end a bubble before its queued input lands. Find the
// call itself, even when text has already opened the next bubble. The usual
// case stops at the last tool. An already known ID never falls back by name.
function streamingCall(
  messages: ChatMessage[],
  id: string | undefined,
  turnId?: string,
  name?: string,
) {
  let candidate: { holder: number; index: number } | undefined;
  let ambiguous = false;
  for (let holder = messages.length - 1; holder >= 0; holder--) {
    const message = messages[holder]!;
    if (message.role !== "assistant") continue;
    const tools = message.toolCalls;
    // Direct store callers can still append to the last call.
    if (id === undefined) return tools.length ? { holder, index: tools.length - 1 } : undefined;
    for (let index = tools.length - 1; index >= 0; index--) {
      const tool: LiveTool = tools[index]!;
      const live = tool.status === "streaming" && sameTurn(tool, turnId);
      if (tool.id === id || tool[initialId] === id) return live ? { holder, index } : undefined;
      // Some providers finalize the ID on completion. Only a single
      // streaming call in this turn can own such a transition.
      if (live && tool.name === name) {
        if (candidate) ambiguous = true;
        candidate = { holder, index };
      }
    }
  }
  return ambiguous ? undefined : candidate;
}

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
  const { set, nextId, mutateBuffer, mutateToolHolder, mutateLastAssistant } = ctx;
  function updateCall(
    key: ChatKey,
    id: string | undefined,
    turnId: string | undefined,
    update: (tool: ToolCall) => ToolCall,
    name?: string,
  ) {
    mutateBuffer(key, (chat) => {
      const call = streamingCall(chat.messages, id, turnId, name);
      if (!call) return {};
      const message = chat.messages[call.holder]!;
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
            ...(turnId ? { [inputTurn]: turnId } : {}),
            status: "streaming",
            startedAt: Date.now(),
          },
        ],
      })),

    appendToolInput: (key, partialJson, toolUseId, turnId) =>
      updateCall(key, toolUseId, turnId, (tool) => ({
        ...tool,
        inputJson: tool.inputJson + partialJson,
      })),

    completeToolCall: (key, toolUseId, toolName, input, turnId) =>
      updateCall(
        key,
        toolUseId,
        turnId,
        (tool) => ({
          ...tool,
          ...(tool.id !== toolUseId ? { [initialId]: tool.id } : {}),
          id: toolUseId,
          input,
          status: "complete",
          startedAt: Date.now(),
        }),
        toolName,
      ),

    setToolResult: (key, toolUseId, output, isError, policyChange, hostStop, turnId) =>
      mutateToolHolder(key, toolUseId, (last) => {
        const index = last.toolCalls.findLastIndex((t) => t.id === toolUseId);
        if (index >= 0 && !sameTurn(last.toolCalls[index]!, turnId)) return last;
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
      }),
  };
}
