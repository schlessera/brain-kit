import { memo } from "react";
import { matchAskExchanges } from "../../lib/ask-exchanges.js";
import { useChatSlots } from "./chat-slots.js";
import { SYNC_CHAT_SLOTS } from "./chat-slots-sync.js";
import { MessageBubbleView, type MessageBubbleProps } from "./message-bubble-view.js";

export { matchAskExchanges };

export const MessageBubble = memo(function MessageBubble(props: MessageBubbleProps) {
  const slots = useChatSlots() ?? SYNC_CHAT_SLOTS;
  return <MessageBubbleView {...props} slots={slots} />;
});
