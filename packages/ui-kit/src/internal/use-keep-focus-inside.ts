import { useEffect } from "react";

/**
 * Gives focus to `target` when the control that held it left an open modal
 * surface: a pressed Retry, a deleted photo's button. A click on empty ground
 * focuses the dialog itself, so focus on the body means a control went away.
 * Under a higher modal this surface is inert and the call does nothing.
 */
export function useKeepFocusInside(open: boolean, target: () => HTMLElement | null): void {
  useEffect(() => {
    if (!open) return;
    // After the microtask in which a closing modal returns focus itself.
    queueMicrotask(() => {
      if (document.activeElement === document.body) target()?.focus();
    });
  });
}
