import { createContext, useContext, type ComponentType } from "react";
import type { ToolRenderer, ToolRendererRegistry } from "@schlessera/brain-ui-sdk/client";
import type { ShowBlockPayload } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { ChatMessage, ToolCall } from "../../stores/chat-store.js";
import type { DeliveredExchangeProps } from "./delivered-exchange.js";
import type { ApprovalHandler } from "./google-read-approval.js";
import type { renderMarkdownFallback } from "./markdown-fallback.js";
import type { NetworkTurnScroll } from "./network-turns.js";
import type { ToolCallEntryProps } from "./tool-call-entry.js";

export type BlockCardSlot = ComponentType<ShowBlockPayload> & {
  readonly isLoaded?: () => boolean;
  readonly subscribe?: (listener: () => void) => () => void;
};

export interface ChatSlots {
  BlockCard: BlockCardSlot;
  DeliveredExchange: ComponentType<DeliveredExchangeProps>;
  StatsAnswer: ComponentType<{ sections: NonNullable<ChatMessage["statsAnswer"]> }>;
  GoogleReadAnsweredTurn: ComponentType<{ turnId: string | undefined }>;
  NetworkTurn: ComponentType<{ turnId: string; scroll?: NetworkTurnScroll }>;
  ToolPermissionCard: ComponentType<{
    toolCall: ToolCall;
    onApproval?: ApprovalHandler;
    backendId?: string;
    renderer?: ToolRenderer;
  }>;
  GoogleReadApproval: ComponentType<{
    toolCall: ToolCall;
    onApproval?: ApprovalHandler;
  }>;
  PolicyChangeCard: ComponentType<{
    toolCall: ToolCall;
    onApproval?: ApprovalHandler;
  }>;
  ToolCallEntry: ComponentType<ToolCallEntryProps>;
  TurnError: ComponentType<{ message: ChatMessage; latest: boolean }>;
  /**
   * Ensure renderers for `toolCalls` are registered in `registry`.
   * Returns a revision number that bumps when async packs finish loading.
   * Passing `active = false` skips loading renderer packs for collapsed timelines.
   */
  useEnsureRenderers: (
    registry: ToolRendererRegistry,
    toolCalls: readonly ToolCall[],
    active?: boolean,
  ) => number;
  /** Optional hover/focus preload for the lazy ToolCallEntry module. */
  preloadToolCallEntry?: () => void;
  /** Synchronous react-markdown fallback for direct/SSR rendering; omitted in lazy ChatPage slots. */
  syncMarkdownFallback?: typeof renderMarkdownFallback;
}

const ChatSlotsContext = createContext<ChatSlots | null>(null);
export const ChatSlotsProvider = ChatSlotsContext.Provider;

export function useChatSlots(): ChatSlots | null {
  return useContext(ChatSlotsContext);
}
