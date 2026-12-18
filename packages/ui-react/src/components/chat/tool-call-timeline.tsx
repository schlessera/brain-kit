import type { ToolCall } from "../../stores/chat-store.js";
import type { ApprovalHandler } from "./google-read-approval.js";
import { useChatSlots } from "./chat-slots.js";
import { SYNC_CHAT_SLOTS } from "./chat-slots-sync.js";
import { ToolCallTimelineCellView, ToolCallTimelineView } from "./tool-call-timeline-view.js";

export function ToolCallTimeline(props: {
  toolCalls: ToolCall[];
  onApproval: ApprovalHandler;
  /** Parent message still streaming — keep the timeline open while work runs. */
  live?: boolean;
  turnId?: string;
}) {
  const slots = useChatSlots() ?? SYNC_CHAT_SLOTS;
  return <ToolCallTimelineView {...props} slots={slots} />;
}

/** Flat message slots keep a card mounted when recovered text splits its run. */
export function ToolCallTimelineCell(props: {
  toolCalls: ToolCall[];
  toolIndex: number;
  onApproval: ApprovalHandler;
  live: boolean;
  collapsed: boolean;
  onExpand: () => void;
  onCollapse: () => void;
  turnId?: string;
}) {
  const slots = useChatSlots() ?? SYNC_CHAT_SLOTS;
  return <ToolCallTimelineCellView {...props} slots={slots} />;
}
