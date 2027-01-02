import { useEffect, useState } from "react";
import { eagerLazyChunk } from "../../lib/lazy-chunk.js";
import { LazyChunkBoundary } from "./lazy-chunk-boundary.js";

// Match the single-line button's 44px minimum plus its bottom border.
// Only the empty slot has a fixed height. Real warnings can wrap.
const pending = <div aria-hidden="true" className="shrink-0" style={{ height: 45 }} />;
const LazyStorageIndicatorInner = eagerLazyChunk(
  () => import("./storage-indicator-inner.js").then((m) => ({ default: m.StorageIndicatorInner })),
  () => pending,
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
  if (!ready) return pending;
  return (
    <LazyChunkBoundary label="storage-indicator" silent>
      <LazyStorageIndicatorInner pending={pending} />
    </LazyChunkBoundary>
  );
}
