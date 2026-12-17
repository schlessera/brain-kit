import { useEffect, useMemo, useState } from "react";
import { longChatNotice, stateRoomWarning } from "@schlessera/brain-ui-sdk/protocol";
import { useChatStore } from "../../stores/chat-store.js";
import { useProviderStore } from "../../stores/provider-store.js";
import { useConnectionStore } from "../../stores/connection-store.js";
import { useWorkerHostStatus } from "../../hooks/use-worker-host.js";
import { unavailableReasonCopy } from "../../lib/handoff.js";

/**
 * What the two notices beside the composer read: the saved-state warning
 * (#1679) and the long-chat notice (#5695). When both apply, one notice shows:
 * the long-chat one, which mentions saved state.
 */

export function observationAge(observedAt: number, now: number): string {
  if (observedAt > now) return `recorded ${new Date(observedAt).toLocaleString("en-US")}`;
  const seconds = Math.floor((now - observedAt) / 1000);
  if (seconds < 60) return "less than a minute ago";
  const unit = seconds < 3600 ? "minute" : seconds < 86400 ? "hour" : "day";
  const amount = Math.floor(seconds / (unit === "minute" ? 60 : unit === "hour" ? 3600 : 86400));
  return new Intl.RelativeTimeFormat("en-US", { numeric: "always" }).format(-amount, unit);
}

/** The clock both notices read, a minute apart: an expired cache shows within a minute. */
export function useMinuteClock(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** The saved-state warning for the active session; neither it nor dismissal changes admission. */
export function useStateRoomWarning() {
  const sessionId = useChatStore((s) => s.activeSessionId);
  const room = useChatStore((s) => (sessionId ? s.stateRooms[sessionId] : undefined));
  const preference = useChatStore((s) =>
    sessionId ? s.stateRoomPreferences[sessionId] : undefined,
  );
  const backendId = useChatStore((s) => (sessionId ? s.backendIds[sessionId] : undefined));
  const messages = useChatStore((s) => (sessionId ? s.buffers[sessionId]?.messages : undefined));
  const backends = useProviderStore((s) => s.backends);
  const observation = room?.observation;
  const reportedAllowance = backendId ? backends[backendId]?.stateRoomAllowance : undefined;
  // A newer host configuration invalidates an old ratio. An older roster
  // cannot invalidate a newer actual admission observation.
  const changedAllowance = Boolean(
    observation &&
    reportedAllowance &&
    reportedAllowance.observedAt >= observation.observedAt &&
    reportedAllowance.bytes !== observation.allowanceBytes,
  );
  const failure = messages?.findLast((message) => message.role === "assistant")?.failure
    ?.errorClass;
  const refused =
    failure === "session_too_large" ||
    failure === "worker_state_exceeded" ||
    failure === "worker_state_busy";
  const visible = Boolean(
    sessionId &&
    observation &&
    stateRoomWarning(observation) &&
    !changedAllowance &&
    !refused &&
    preference?.dismissedAllowance !== observation.allowanceBytes &&
    (preference?.invalidatedAt === undefined || observation.observedAt > preference.invalidatedAt),
  );
  return { sessionId, room, observation, changedAllowance, visible };
}

/** The long-chat notice for the active session, or null when it does not show. */
export function useLongChatState(now: number) {
  const sessionId = useChatStore((s) => s.activeSessionId);
  const entry = useChatStore((s) => (sessionId ? s.contextSizes[sessionId] : undefined));
  // On this device's clock, so a skewed clock cannot call a warm cache expired.
  const observation = useMemo(
    () => entry && { ...entry.observation, observedAt: entry.localObservedAt },
    [entry],
  );
  const dismissed = useChatStore((s) => (sessionId ? s.longChatDismissals[sessionId] : undefined));
  // A running turn's own requests keep the cache warm: it is never idle.
  const running = useChatStore((s) =>
    sessionId ? (s.runStates[sessionId] ?? "idle") !== "idle" : false,
  );
  const notice = longChatNotice(observation, dismissed, now, running);
  return sessionId && observation && notice ? { sessionId, observation, ...notice } : null;
}

/** Why `Continue in a new conversation` cannot start right now, or undefined when it can. */
export function useHandoffBlockedReason(sessionId: string | null): string | undefined {
  const backendId = useChatStore((s) => (sessionId ? s.backendIds[sessionId] : undefined));
  const providers = useProviderStore((s) => s.available);
  const unavailable = useProviderStore((s) => s.unavailable);
  const pinnedId = useProviderStore((s) => s.pinnedId);
  const connected = useConnectionStore((s) => s.wsStatus === "connected");
  const { status } = useWorkerHostStatus();
  const blockedProfile =
    unavailable.find((profile) => profile.id === pinnedId && profile.backendId === backendId) ??
    unavailable.find((profile) => profile.backendId === backendId);
  const sourceAvailable = providers.some((profile) => profile.backendId === backendId);
  return !connected || status?.ordinary?.available === false
    ? "needs the host"
    : !sourceAvailable
      ? blockedProfile
        ? `${blockedProfile.label} ${unavailableReasonCopy(blockedProfile.reason)}`
        : "choose an available profile"
      : undefined;
}
