import { useEffect, useState } from "react";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { ErrorBoundary } from "./error-boundary.js";

const LazyStorageIndicatorInner = eagerLazyChunk(() =>
  import("./storage-indicator-inner.js").then((m) => ({ default: m.StorageIndicatorInner })),
);

/**
 * A persistent status control opens the existing Settings pane; it adds no
 * destination. It names the worst volume as the pane's volume card does (#4547).
 * Deferred past the first two paint frames so initial boot avoids loading
 * storage guidance code and firing an eager background request.
 *
 * Contained inside its own `ErrorBoundary` because `AppShell` renders it
 * outside `PageBoundary`: a stale or offline chunk degrades to null rather
 * than crashing the shell and wiping the active transcript or unsent drafts.
 */
export function StorageIndicator() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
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
      timerId = setTimeout(() => {
        if (!cancelled) setReady(true);
      }, 0);
    }
    return () => {
      cancelled = true;
      if (raf1) cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
      if (timerId !== undefined) clearTimeout(timerId);
    };
  }, []);
  if (!ready) return null;
  return (
    <ErrorBoundary
      fallback={() => null}
      onError={(error) =>
        console.error("[storage-indicator] Failed to load storage indicator.", error)
      }
    >
      <LazyStorageIndicatorInner />
    </ErrorBoundary>
  );
}
