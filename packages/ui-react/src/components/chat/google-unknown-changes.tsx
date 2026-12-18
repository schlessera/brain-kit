import { useEffect, useState, type ComponentType } from "react";
import { googleJournalTrigger } from "../../lib/google-journal-trigger.js";
import { useGoogleOwner } from "../../lib/google-owner.js";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { LazyChunkBoundary } from "../layout/lazy-chunk-boundary.js";
import { useChatStore } from "../../stores/chat-store.js";
import { useConnectionStore } from "../../stores/connection-store.js";

/**
 * Build the Google unknown-changes panel gate.
 *
 * Uses `eagerLazyChunk` + a fail-closed `LazyChunkBoundary` so a failed chunk
 * load never hides unknown Google mutation state or makes it look clean, and
 * recovers automatically when back online or on Retry.
 */
export function createGoogleUnknownChangesPanel(
  load: () => Promise<{
    default: ComponentType<{ sessionId: string; writes: number }>;
  }> = () =>
    import("./google-unknown-changes-inner.js").then((m) => ({
      default: m.GoogleUnknownChangesInner,
    })),
) {
  const LazyGoogleUnknownChangesInner = eagerLazyChunk(load);

  return function GoogleUnknownChangesPanel() {
    const sessionId = useChatStore((s) => s.activeSessionId);
    const wsOnline = useConnectionStore((s) => s.wsStatus === "connected");
    const writes = useChatStore((s) =>
      s.activeSessionId ? googleJournalTrigger(s.buffers[s.activeSessionId]?.messages) : 0,
    );
    // Asked again at once on a new chat while it is not known; the hook reads it again on a new socket itself.
    const owner = useGoogleOwner(sessionId !== null, sessionId);
    const active = Boolean(sessionId && owner === true);
    const immediate = active && writes > 0;
    const [ready, setReady] = useState(immediate);
    useEffect(() => {
      if (!active || ready || immediate) return;
      let cancelled = false;
      let raf1 = 0;
      let raf2 = 0;
      let timerId: ReturnType<typeof setTimeout> | undefined;
      if (typeof requestAnimationFrame === "function") {
        raf1 = requestAnimationFrame(() => {
          if (cancelled) return;
          raf2 = requestAnimationFrame(() => {
            if (!cancelled) setReady(true);
          });
        });
      } else {
        timerId = setTimeout(() => setReady(true), 0);
      }
      return () => {
        cancelled = true;
        if (raf1) cancelAnimationFrame(raf1);
        if (raf2) cancelAnimationFrame(raf2);
        if (timerId !== undefined) clearTimeout(timerId);
      };
    }, [active, ready, immediate]);
    if (!active || (!ready && !immediate)) return null;
    return (
      <LazyChunkBoundary
        label="google-unknown-changes"
        message="Couldn’t check for unconfirmed Google changes. Check Gmail and Calendar before requesting another change."
        resetKeys={[sessionId, writes, wsOnline]}
      >
        <LazyGoogleUnknownChangesInner sessionId={sessionId!} writes={writes} />
      </LazyChunkBoundary>
    );
  };
}

/**
 * The open chat's Google changes that may have happened (#4217, #5599).
 * Only mounts the undo reader when the viewer is known to be the Google owner,
 * keeping `google-undo.ts` out of the initial chat bundle.
 */
export const GoogleUnknownChangesPanel = createGoogleUnknownChangesPanel();
