import { useEffect, useRef } from "react";

import { focusFirst } from "../lib/destination-start.js";
import { useBrainUiRoot } from "../root-context.js";
import { useUIStore } from "../stores/ui-store.js";
import type { SystemFocus } from "../stores/ui-state.js";

/** A return that nothing answered this soon is dropped, so it never takes focus later. */
const RETURN_MS = 3_000;

/** Marks the element a System link lives in, for Back to tell whether it is still there. */
export const SYSTEM_LINK = "data-system-link";

/**
 * A link into Settings › System (#3139). `key` names it across a remount, so
 * Back focuses the same link even when its drawer or section was drawn again.
 * Spread `holder` on an element around the control, and pass `control` when
 * that element holds others too.
 */
export function useSystemLink(key: string, focus: SystemFocus, control = "button, [role=button]") {
  const root = useBrainUiRoot();
  const ref = useRef<HTMLElement>(null);
  const returned = useUIStore((s) => (s.systemReturn?.key === key ? s.systemReturn : null));
  useEffect(() => {
    if (!returned || Date.now() - returned.at > RETURN_MS) return;
    // From the next frame on: a reopened drawer's own first focus runs in this
    // commit, and a section may still be reading what the link stands beside.
    let frame = requestAnimationFrame(function land() {
      if (Date.now() - returned.at > RETURN_MS) return;
      if (focusFirst([ref.current?.querySelector<HTMLElement>(control)]))
        root.stores.ui.setState({ systemReturn: null });
      else frame = requestAnimationFrame(land);
    });
    return () => cancelAnimationFrame(frame);
  }, [root, returned, control]);
  return {
    /** A callback ref, so the holder can be any element. */
    holder: { ref: (node: HTMLElement | null) => void (ref.current = node), [SYSTEM_LINK]: key },
    open: () => root.stores.ui.getState().openSystem(focus, key),
  };
}
