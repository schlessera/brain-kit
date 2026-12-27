import { useEffect, useRef, useState } from "react";
import { networkNews } from "../../lib/network-turns.js";
import { activeChat, useChatStore } from "../../stores/chat-store.js";
import type { NetworkTurns } from "../../stores/chat-state.js";

/** Connections are gathered this long from the first unannounced one, then said together. */
const GATHER_MS = 1_000;

/**
 * The one live region for a chat's network use (#6570). The line at the turn is
 * not one, or a burst would announce every connection. Only outcomes that arrive
 * while the chat is open are said: stored counts, a chat switch and opening a
 * line say nothing.
 */
export function NetworkTurnAnnouncer() {
  const sessionId = useChatStore((s) => s.activeSessionId);
  const live = useChatStore((s) => activeChat(s).networkTurns?.live);
  const [said, setSaid] = useState<{ text: string; n: number } | null>(null);
  const seen = useRef<{
    sessionId: string | null;
    live: NetworkTurns["live"] | undefined;
    told: NetworkTurns["live"] | undefined;
    timer: ReturnType<typeof setTimeout> | null;
  }>({ sessionId, live, told: live, timer: null });

  useEffect(() => {
    const state = seen.current;
    // A new chat keeps its counts when the host names its session: still the same chat.
    const bound = state.sessionId === null && state.live !== undefined && state.live === live;
    if (state.sessionId !== sessionId && !bound) {
      if (state.timer) clearTimeout(state.timer);
      seen.current = { sessionId, live, told: live, timer: null };
      setSaid(null);
      return;
    }
    state.sessionId = sessionId;
    state.live = live;
    if (state.live === state.told || state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      const text = networkNews(state.told, state.live);
      state.told = state.live;
      if (text) setSaid((last) => ({ text, n: (last?.n ?? 0) + 1 }));
    }, GATHER_MS);
  }, [sessionId, live]);
  useEffect(
    () => () => {
      if (seen.current.timer) clearTimeout(seen.current.timer);
      seen.current.timer = null;
    },
    [],
  );

  return (
    <div className="sr-only" aria-live="polite" data-network-announcement="">
      {/* Keyed, so the same words said twice are two announcements. */}
      {said ? <span key={said.n}>{said.text}</span> : null}
    </div>
  );
}
