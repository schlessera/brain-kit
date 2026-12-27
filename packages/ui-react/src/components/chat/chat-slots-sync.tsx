import type { ToolRendererRegistry } from "@schlessera/brain-ui-sdk/client";
import type { ToolCall } from "../../stores/chat-store.js";
import type { ChatSlots } from "./chat-slots.js";
import { BlockCard } from "./tool-cards/block-card.js";
import { DeliveredExchange } from "./delivered-exchange.js";
import { StatsAnswer } from "./stats/stats-answer.js";
import { GoogleReadAnsweredTurn } from "./google-read-answered.js";
import { NetworkTurn } from "./network-turns.js";
import { ToolPermissionCard } from "./tool-permission-card.js";
import { GoogleReadApproval } from "./google-read-approval.js";
import { PolicyChangeCard } from "./policy-change-card.js";
import { ToolCallEntry } from "./tool-call-entry.js";
import { TurnError } from "./turn-error.js";
import { registerBuiltinRenderers } from "./renderers/index.js";
import { renderMarkdownFallback } from "./markdown-fallback.js";

function useSyncRenderers(
  registry: ToolRendererRegistry,
  _toolCalls: readonly ToolCall[],
  _active?: boolean,
): number {
  registerBuiltinRenderers(registry);
  return 0;
}

/** Synchronous chat slots for direct component imports and tests. */
export const SYNC_CHAT_SLOTS: ChatSlots = {
  BlockCard,
  DeliveredExchange,
  StatsAnswer,
  GoogleReadAnsweredTurn,
  NetworkTurn,
  ToolPermissionCard,
  GoogleReadApproval,
  PolicyChangeCard,
  ToolCallEntry,
  TurnError,
  useEnsureRenderers: useSyncRenderers,
  syncMarkdownFallback: renderMarkdownFallback,
};
