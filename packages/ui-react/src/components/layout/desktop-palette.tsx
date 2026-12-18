import { useEffect, useState } from "react";
import { useUIStore } from "../../stores/ui-store.js";
import { useBrainUiRoot } from "../../root-context.js";
import { openModal } from "../../lib/destination-start.js";
import { DesktopPaletteBody } from "./desktop-palette-body.js";

/**
 * The ⌘K palette, on the kit's `CommandPalette` (D22: "SideRail + ⌘K
 * palette" is the desktop's navigation). Direct consumers get the synchronous
 * body; `AppShell` uses `LazyDesktopPalette` so `CommandPalette` stays out
 * of the initial bundle until first opened.
 */
export function DesktopPalette() {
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
  return <DesktopPaletteBody open={open} />;
}
