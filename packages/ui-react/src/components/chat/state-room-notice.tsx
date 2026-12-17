import { memo } from "react";
import { useChatStore } from "../../stores/chat-store.js";
import { StateRoomNoticeInner } from "./state-room-notice-inner.js";

/**
 * The notice slot beside the composer: the saved-state warning (#1679) and
 * the long-chat notice (#5695). Stays idle when the active session has
 * neither a state-room nor a context-size observation.
 */
export const StateRoomNotice = memo(function StateRoomNotice({
  onDismissFocus,
}: {
  onDismissFocus: () => void;
}) {
  const hasObservation = useChatStore((s) =>
    Boolean(
      s.activeSessionId &&
      (s.stateRooms[s.activeSessionId]?.observation || s.contextSizes[s.activeSessionId]),
    ),
  );
  if (!hasObservation) return null;
  return <StateRoomNoticeInner onDismissFocus={onDismissFocus} />;
});
