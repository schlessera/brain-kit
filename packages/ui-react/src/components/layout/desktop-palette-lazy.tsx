import { useEffect, useState, type ComponentType } from "react";
import { Button, Overlay } from "@schlessera/brain-ui-kit";
import { useUIStore } from "../../stores/ui-store.js";
import { useBrainUiRoot } from "../../root-context.js";
import { useMediaQuery } from "../../hooks/use-media-query.js";
import { openModal } from "../../lib/destination-start.js";
import { eagerLazyChunk, isStaleChunk, markReload } from "../../lib/lazy-chunk.js";
import { ErrorBoundary } from "./error-boundary.js";

/**
 * Build a shell-level ⌘K palette listener that defers `CommandPalette` and its
 * route assembly until first open.
 *
 * Uses `eagerLazyChunk` (rather than `React.lazy`) so transient offline import
 * failures are never permanently cached and reopening once back online retries
 * the chunk cleanly. Contained inside its own `ErrorBoundary` because
 * `AppShell` renders it outside `PageBoundary`: a stale or offline chunk
 * reports the failure in an overlay instead of crashing the shell and wiping
 * active transcripts or drafts.
 */
export function createLazyDesktopPalette(
  load: () => Promise<{ default: ComponentType<{ open: boolean }> }> = () =>
    import("./desktop-palette-body.js").then((m) => ({ default: m.DesktopPaletteBody })),
) {
  const LazyDesktopPaletteBody = eagerLazyChunk(load);

  return function LazyDesktopPalette() {
    const open = useUIStore((s) => s.paletteOpen);
    const root = useBrainUiRoot();
    const [everOpened, setEverOpened] = useState(open);
    const [loadFailed, setLoadFailed] = useState(false);
    // Below 480 there is no palette. The shell clears a programmatic open
    // itself instead of leaving it to the deferred body, whose chunk may not
    // have loaded yet (or cannot load offline): until then the store would
    // report an open palette on a phone, and a failed load would draw its
    // error dialog there.
    const eligible = useMediaQuery("(min-width: 480px)");
    useEffect(() => {
      if (open && !eligible) root.stores.ui.getState().setPaletteOpen(false);
    }, [open, eligible, root]);
    if (open && eligible && !everOpened) {
      setEverOpened(true);
      if (loadFailed) setLoadFailed(false);
    } else if (!open && loadFailed) {
      setLoadFailed(false);
      setEverOpened(false);
    }

    useEffect(() => {
      if (typeof window === "undefined") return;
      function onKey(e: KeyboardEvent) {
        if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
          e.preventDefault();
          if (root.stores.ui.getState().paletteOpen) {
            root.stores.ui.getState().setPaletteOpen(false);
          } else if (window.matchMedia("(min-width: 480px)").matches && !openModal()) {
            root.stores.ui.getState().setPaletteOpen(true);
          }
        }
      }
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    }, [root]);

    if (!everOpened) return null;
    const closePalette = () => root.stores.ui.getState().setPaletteOpen(false);
    return (
      <ErrorBoundary
        resetKeys={[open]}
        onError={(error) => {
          setLoadFailed(true);
          console.error("[palette] Failed to load command palette.", error);
        }}
        fallback={({ error, reset }) => {
          if (!open) return null;
          const stale = isStaleChunk(error);
          const offline = typeof navigator !== "undefined" && navigator.onLine === false;
          const dismissError = () => {
            setLoadFailed(false);
            setEverOpened(false);
            closePalette();
            reset();
          };
          return (
            <Overlay
              open
              variant="dialog"
              size="sm"
              title={
                stale
                  ? offline
                    ? "You're offline"
                    : "A new version is ready"
                  : "Command palette couldn't open"
              }
              onClose={dismissError}
            >
              <p className="text-sm text-muted-foreground">
                {stale
                  ? offline
                    ? "The command palette hasn't been downloaded to this device yet. It loads when you're back online."
                    : "Brain was updated since this page opened. Reload to load the command palette, or close this dialog to keep working."
                  : "An error stopped the command palette from opening. The rest of Brain still works."}
              </p>
              <div className="mt-4 flex flex-wrap justify-end gap-2">
                {stale && !offline ? (
                  <Button
                    tone="primary"
                    size="md"
                    icon="install"
                    block={false}
                    label="Reload now"
                    onClick={() => {
                      try {
                        markReload(typeof sessionStorage === "undefined" ? null : sessionStorage);
                      } catch {
                        /* best effort */
                      }
                      window.location.reload();
                    }}
                  />
                ) : null}
                <Button
                  tone={stale && !offline ? "ghost" : "primary"}
                  size="md"
                  block={false}
                  label="Close"
                  onClick={dismissError}
                />
              </div>
            </Overlay>
          );
        }}
      >
        <LazyDesktopPaletteBody open={open} />
      </ErrorBoundary>
    );
  };
}

export const LazyDesktopPalette = createLazyDesktopPalette();
