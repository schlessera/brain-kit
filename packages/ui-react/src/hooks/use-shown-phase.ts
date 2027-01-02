import { useEffect, useState } from "react";
import type { HostPhase } from "../stores/chat-state.js";

/** A phase is painted only if it is still current this long after its frame (#4311). */
const PHASE_ENTRY_MS = 150;
/** Once painted, a phase keeps its word this long, however soon the next one starts. */
export const PHASE_DWELL_MS = 600;

interface Shown {
  /** The phase painted; null is the generic word. */
  name: string | null;
  /** When it was painted, or null while no frame has said anything yet. */
  since: number | null;
}

/**
 * The phase to show for the one the host reported last (#4311). It lags the
 * host by the entry delay, or by what is left of the painted phase's dwell;
 * phases that came and went in between are never painted. `undefined` means
 * nothing was reported, or content arrived: what is painted then stays, and
 * the caller takes the row away.
 */
export function useShownPhase(phase: HostPhase | undefined): string | null {
  const [shown, setShown] = useState<Shown>(() => {
    const now = Date.now();
    // A view opened onto a phase that is already old shows it at once.
    return phase && now - phase.at >= PHASE_ENTRY_MS
      ? { name: phase.name, since: now }
      : { name: null, since: null };
  });
  useEffect(() => {
    if (!phase || (shown.since !== null && phase.name === shown.name)) return;
    const now = Date.now();
    const entry = phase.at + PHASE_ENTRY_MS - now;
    const dwell = shown.since === null ? 0 : shown.since + PHASE_DWELL_MS - now;
    // The wall clock may step back; neither wait is ever longer than its own length.
    const wait = Math.max(0, Math.min(entry, PHASE_ENTRY_MS), Math.min(dwell, PHASE_DWELL_MS));
    const timer = setTimeout(() => setShown({ name: phase.name, since: Date.now() }), wait);
    return () => clearTimeout(timer);
  }, [phase, shown]);
  return shown.name;
}
