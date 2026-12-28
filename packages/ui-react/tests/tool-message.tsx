import { MessageBubble } from "../src/components/chat/message-bubble.js";
import type { ApprovalHandler } from "../src/components/chat/google-read-approval.js";
import type { ToolCall } from "../src/stores/chat-store.js";

/** A single assistant message. MessageBubble owns the run, its cells and expansion state. */
export function ToolMessage({
  toolCalls,
  onApproval,
  live = false,
  turnId,
}: {
  toolCalls: ToolCall[];
  onApproval: ApprovalHandler;
  live?: boolean;
  turnId?: string;
}) {
  return (
    <MessageBubble
      message={{
        id: "voyage",
        role: "assistant",
        timestamp: Date.UTC(2026, 6, 12, 12),
        content: "",
        toolCalls,
        parts: toolCalls.map((_, toolIndex) => ({ kind: "tool", toolIndex })),
        isStreaming: live,
        turnId,
      }}
      skipEntrance
      onToolApproval={onApproval}
      onAskUserSubmit={() => {}}
      onAskUserCancel={() => {}}
      onAskUserListSubmit={() => {}}
    />
  );
}
