import { memo } from "react";
import { useChatStore } from "../../stores/chat-store.js";
import { StateRoomNoticeInner } from "./state-room-notice-inner.js";

/** A measured warning beside the composer; stays idle when the active session has no state-room observation. */
export const StateRoomNotice = memo(function StateRoomNotice({
  onDismissFocus,
}: {
  onDismissFocus: () => void;
}) {
  const hasObservation = useChatStore((s) =>
    Boolean(s.activeSessionId && s.stateRooms[s.activeSessionId]?.observation),
  );
  if (!hasObservation) return null;
  return <StateRoomNoticeInner onDismissFocus={onDismissFocus} />;
});
