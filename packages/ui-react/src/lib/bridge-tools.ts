/**
 * Keeps each tool call's `bridgeTool` true to the prefix its session's backend
 * declares. Frames carry only the visible name, and the roster that names the
 * prefix can arrive after them.
 */
import type { BrainStores } from "../stores/create-stores.js";
import { reconcileAsks } from "../stores/chat-slices/transcript.js";
import type { ChatKey, ChatMessage, SessionChat } from "../stores/chat-state.js";
import { reconstructAskUserExchanges } from "./ask-history.js";
import { declaredBridgeTool, isAskExchangeTool } from "./tool-names.js";

/** The prefix declared by the backend that owns a chat; undefined while either is unknown. */
export function bridgePrefixOf(
  stores: Pick<BrainStores, "chat" | "provider">,
  key: ChatKey,
): string | null | undefined {
  const backendId = key === null ? undefined : stores.chat.getState().backendIds[key];
  const prefix =
    backendId === undefined
      ? undefined
      : stores.provider.getState().backends[backendId]?.bridgeToolPrefix;
  return typeof prefix === "string" || prefix === null ? prefix : undefined;
}

function restampMessage(message: ChatMessage, prefix: string | null | undefined): ChatMessage {
  const changed = new Set<string>();
  const toolCalls = message.toolCalls.map((tool) => {
    const bridgeTool = declaredBridgeTool(tool.name, prefix);
    if (tool.bridgeTool === bridgeTool) return tool;
    changed.add(tool.id);
    const { bridgeTool: _old, ...rest } = tool;
    return bridgeTool === undefined ? rest : { ...rest, bridgeTool };
  });
  if (!changed.size) return message;
  if (!message.fromHistory) return { ...message, toolCalls };
  // A card replay built from its call follows the call that has just become, or
  // stopped being, a question. One the host raised does not come from the call:
  // it holds the turn its answer must carry, and what the reader gave.
  const { askUserExchanges, ...rest } = message;
  const replayed = new Set(
    message.toolCalls
      .filter((tool) => changed.has(tool.id) && isAskExchangeTool(tool))
      .map((tool) => tool.id),
  );
  const kept = (askUserExchanges ?? []).filter(
    (ask) => ask.turnId !== undefined || !replayed.has(ask.requestId),
  );
  const held = new Set(kept.map((ask) => ask.requestId));
  const exchanges = [
    ...kept,
    ...(reconstructAskUserExchanges(toolCalls) ?? []).filter(
      (ask) => changed.has(ask.requestId) && !held.has(ask.requestId),
    ),
  ];
  return { ...rest, toolCalls, ...(exchanges.length ? { askUserExchanges: exchanges } : {}) };
}

/**
 * The chat with every call's `bridgeTool` as `prefix` makes it, or the same
 * chat when nothing changes. Messages `stamped` already holds are skipped, so
 * a streamed update looks only at the message it grew.
 */
function restampChat(
  chat: SessionChat,
  prefix: string | null | undefined,
  stamped?: SessionChat,
): SessionChat {
  let changed = false;
  const messages = chat.messages.map((message, index) => {
    if (!message.toolCalls.length || stamped?.messages[index] === message) return message;
    const next = restampMessage(message, prefix);
    if (next !== message) changed = true;
    return next;
  });
  if (!changed) return chat;
  // A question raised before its call was known to be one is on another
  // message: it moves to its call, as it does when history brings the call.
  reconcileAsks(messages, chat.messages, { ...chat, askUser: null });
  return { ...chat, messages };
}

/** Restamps a root's chats as they, their owners or the backend roster change. Returns the stop. */
export function watchBridgeTools(stores: Pick<BrainStores, "chat" | "provider">): () => void {
  const { chat, provider } = stores;
  const restamp = (prior?: ReturnType<typeof chat.getState>) => {
    const state = chat.getState();
    const next: Record<string, SessionChat> = {};
    for (const [key, buffer] of Object.entries(state.buffers)) {
      // Under an unchanged owner, what was there before is already stamped.
      const stamped =
        prior && prior.backendIds[key] === state.backendIds[key] ? prior.buffers[key] : undefined;
      if (stamped === buffer) continue;
      const restamped = restampChat(buffer, bridgePrefixOf(stores, key), stamped);
      if (restamped !== buffer) next[key] = restamped;
    }
    const keys = Object.keys(next);
    if (!keys.length) return;
    chat.setState({ buffers: { ...state.buffers, ...next } });
    for (const key of keys) chat.getState().joinAskAnswers(key);
  };
  const stops = [
    chat.subscribe((next, prior) => {
      if (next.buffers !== prior.buffers || next.backendIds !== prior.backendIds) restamp(prior);
    }),
    provider.subscribe((next, prior) => {
      if (next.backends !== prior.backends) restamp();
    }),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
