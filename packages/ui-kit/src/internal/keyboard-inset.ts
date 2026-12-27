import { useSyncExternalStore } from "react";

/** A visual viewport this much shorter than the layout one is a keyboard, not browser chrome. */
const KEYBOARD_MIN_PX = 120;

/**
 * How much of the layout viewport's bottom a soft keyboard covers. Zero with
 * none up: a page the reader pinched larger is not covered, only scrolled.
 */
function covered(): number {
  const viewport = window.visualViewport;
  if (!viewport) return 0;
  const keyboard = window.innerHeight - viewport.height * viewport.scale;
  if (keyboard < KEYBOARD_MIN_PX) return 0;
  // The browser may have scrolled the visual viewport down to the field.
  return Math.max(0, Math.round(window.innerHeight - viewport.offsetTop - viewport.height));
}

function subscribe(changed: () => void): () => void {
  const viewport = window.visualViewport;
  viewport?.addEventListener("resize", changed);
  viewport?.addEventListener("scroll", changed);
  return () => {
    viewport?.removeEventListener("resize", changed);
    viewport?.removeEventListener("scroll", changed);
  };
}

const idle = () => () => {};
const none = () => 0;

/**
 * The height a soft keyboard takes from a sheet at the bottom of the screen
 * whose field has focus. A browser that resizes the page for its keyboard
 * covers nothing, so it reads zero there.
 */
export function useKeyboardInset(active: boolean): number {
  return useSyncExternalStore(active ? subscribe : idle, active ? covered : none, none);
}
