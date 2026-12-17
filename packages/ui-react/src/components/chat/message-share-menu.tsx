import { useMemo } from "react";
import { useBrainUiRoot } from "../../root-context.js";
import type { ChatMessage } from "../../stores/chat-store.js";
import { buildMessageShareOptions } from "./message-share.js";
import { ShareMenu } from "../share/share-menu.js";

export function MessageShareMenu({
  message,
  defaultOpen = false,
  onOpenChange,
}: {
  message: ChatMessage;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const root = useBrainUiRoot();
  const options = useMemo(() => buildMessageShareOptions(root, { message }), [root, message]);
  if (options.length === 0) return null;
  return (
    <ShareMenu
      options={options}
      title="Share message"
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
    />
  );
}
