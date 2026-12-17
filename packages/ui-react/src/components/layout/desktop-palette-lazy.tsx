import { Suspense, useEffect, useState } from "react";
import { useUIStore } from "../../stores/ui-store.js";
import { useBrainUiRoot } from "../../root-context.js";
import { openModal } from "../../lib/destination-start.js";
import { lazyChunk } from "../../lib/lazy-chunk.js";

const LazyDesktopPaletteBody = lazyChunk(() =>
  import("./desktop-palette-body.js").then((m) => ({ default: m.DesktopPaletteBody })),
);

/**
 * Shell-level ⌘K palette listener that defers `CommandPalette` and its route
 * assembly until the palette is opened for the first time.
 */
export function LazyDesktopPalette() {
  const open = useUIStore((s) => s.paletteOpen);
  const root = useBrainUiRoot();
  const [everOpened, setEverOpened] = useState(open);
  if (open && !everOpened) setEverOpened(true);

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
  return (
    <Suspense fallback={null}>
      <LazyDesktopPaletteBody open={open} />
    </Suspense>
  );
}
