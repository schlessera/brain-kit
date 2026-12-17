import { useEffect, useRef } from "react";
import { Button, Callout, LongChatNotice } from "@schlessera/brain-ui-kit";
import { longChatCopy, stateRoomCopy } from "@schlessera/brain-ui-sdk/protocol";
import { useBrainUiRoot } from "../../root-context.js";
import { useVoiceStore } from "../../voice/voice-store.js";
import {
  observationAge,
  useHandoffBlockedReason,
  useLongChatState,
  useMinuteClock,
  useStateRoomWarning,
} from "./notice-state.js";

/**
 * The notice slot beside the composer: the saved-state warning (#1679) and
 * the long-chat notice (#5695). When both apply, one notice shows: the
 * long-chat one, which mentions saved state. Neither notice nor its dismissal
 * changes admission.
 */
export function StateRoomNoticeInner({ onDismissFocus }: { onDismissFocus: () => void }) {
  const root = useBrainUiRoot();
  const voiceMode = useVoiceStore((s) => s.mode);
  const localCapture = useVoiceStore((s) => s.local);
  const now = useMinuteClock();
  const live = useRef<HTMLDivElement>(null);
  const longLive = useRef<HTMLDivElement>(null);
  const announcedObservation = useRef<typeof observation>(undefined);
  const announcedLongChat = useRef<string | undefined>(undefined);
  const { sessionId, room, observation, changedAllowance, visible: warns } = useStateRoomWarning();
  const longChat = useLongChatState(now);
  const why = useHandoffBlockedReason(sessionId);
  // The merged notice carries the saved-state warning; it is not shown twice.
  const visible = warns && !longChat;
  const voiceActive = voiceMode !== "idle" || localCapture !== "idle";

  useEffect(() => {
    if (sessionId && observation && changedAllowance)
      root.stores.chat.getState().invalidateStateRoom(sessionId, observation.observedAt);
  }, [root, sessionId, observation, changedAllowance]);
  useEffect(() => {
    const node = live.current;
    if (!visible || !sessionId || !observation) {
      if (node) node.textContent = "";
      return;
    }
    const alreadyAnnounced =
      root.stores.chat.getState().stateRoomAnnouncements[sessionId] === observation.allowanceBytes;
    if (voiceActive || room?.historical) {
      if (!alreadyAnnounced)
        root.stores.chat.getState().markStateRoomAnnounced(sessionId, observation.allowanceBytes);
      announcedObservation.current = observation;
      if (node) node.textContent = "";
      return;
    }
    if (!alreadyAnnounced) {
      if (node) node.textContent = stateRoomCopy(observation);
      announcedObservation.current = observation;
      root.stores.chat.getState().markStateRoomAnnounced(sessionId, observation.allowanceBytes);
    } else if (announcedObservation.current !== observation) {
      if (node) node.textContent = "";
    }
  }, [visible, voiceActive, sessionId, observation, room?.historical, root]);

  const longChatMessage = longChat
    ? longChatCopy(longChat.observation, longChat.variant === "idle")
    : undefined;
  const savedState = longChat && warns && observation ? stateRoomCopy(observation) : undefined;
  // Announced once per session, step and variant (recorded in the store, so
  // switching sessions or replaying history does not repeat it), never while
  // voice is active. The idle notice on open is announced: it is new.
  const longChatSession = longChat?.sessionId;
  const longChatKey = longChat ? `${longChat.step}:${longChat.variant}` : undefined;
  useEffect(() => {
    const node = longLive.current;
    if (!longChatSession || !longChatKey || !longChatMessage) {
      if (node) node.textContent = "";
      return;
    }
    const chat = root.stores.chat.getState();
    if (chat.longChatAnnouncements[longChatSession] === longChatKey) {
      if (announcedLongChat.current !== `${longChatSession}:${longChatKey}` && node)
        node.textContent = "";
      return;
    }
    chat.markLongChatAnnounced(longChatSession, longChatKey);
    announcedLongChat.current = `${longChatSession}:${longChatKey}`;
    if (node)
      node.textContent = voiceActive ? "" : [longChatMessage, savedState].filter(Boolean).join(" ");
  }, [root, longChatSession, longChatKey, longChatMessage, savedState, voiceActive]);

  const openHandoff = (source: string) =>
    root.stores.handoff.getState().open(source, crypto.randomUUID(), { preferSourceProfile: true });

  if (longChat && longChatMessage) {
    return (
      <div data-state-room-notice="" className="mx-auto mb-3 w-full max-w-3xl">
        <div
          ref={longLive}
          className="sr-only"
          role="status"
          aria-live={voiceActive ? "off" : "polite"}
          data-long-chat-announcement=""
        />
        <LongChatNotice
          variant={longChat.variant}
          message={longChatMessage}
          savedState={savedState}
          // On this device's clock already: one later than the minute clock is
          // a result that arrived since its last tick, not a skewed host.
          age={`As of the last turn · ${observationAge(
            longChat.observation.observedAt,
            Math.max(now, longChat.observation.observedAt),
          )}`}
          blockedReason={why}
          onContinue={() => openHandoff(longChat.sessionId)}
          onDismiss={() => {
            const chat = root.stores.chat.getState();
            chat.dismissLongChat(longChat.sessionId, longChat.step);
            if (savedState && observation)
              chat.dismissStateRoom(longChat.sessionId, observation.allowanceBytes);
            onDismissFocus();
          }}
        />
      </div>
    );
  }
  if (!visible || !observation || !sessionId) return null;
  return (
    <div data-state-room-notice="" className="mx-auto mb-3 w-full max-w-3xl">
      <div
        ref={live}
        className="sr-only"
        role="status"
        aria-live={voiceActive ? "off" : "polite"}
        data-state-room-announcement=""
      />
      <Callout tone="amber" variant="boxed">
        <div className="text-base leading-relaxed text-foreground">
          <p>{stateRoomCopy(observation)}</p>
          <p className="mt-1">
            Continue in a new conversation before it is full. This one stays available.
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            As of the last turn · {observationAge(observation.observedAt, now)}
          </p>
          <div className="mt-2 flex flex-wrap gap-2 any-pointer-coarse:gap-y-4">
            <Button
              label="Continue in a new conversation"
              tone="suggest"
              block={false}
              disabled={Boolean(why)}
              reach
              style={{ maxWidth: "100%", fontSize: 14 }}
              onClick={() => openHandoff(sessionId)}
            />
            <Button
              label="Not now"
              tone="quiet"
              block={false}
              reach
              style={{ fontSize: 14 }}
              onClick={() => {
                root.stores.chat.getState().dismissStateRoom(sessionId, observation.allowanceBytes);
                onDismissFocus();
              }}
            />
          </div>
          {why && <p className="mt-1 text-sm text-muted-foreground">{why}</p>}
        </div>
      </Callout>
    </div>
  );
}
