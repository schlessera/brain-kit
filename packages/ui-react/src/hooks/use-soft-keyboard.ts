import { useEffect, useState } from "react";

/**
 * Whether the composer is focused with a soft keyboard up, and how many lines
 * it is drawing: what the shared row above the composer reads (D52 §3).
 *
 * No platform API reports a soft keyboard everywhere, so "up" is the evidence
 * that is available: the composer holds focus, a coarse pointer exists, and
 * the visual viewport is at least {@link KEYBOARD_MIN_PX} shorter than the
 * layout viewport, which is what a keyboard does to it. A desktop with a
 * focused composer is never "up".
 *
 * The line count is the field's drawn height over its line height, so a
 * wrapped line counts as a line, as the R4 budget does.
 */
export interface SoftKeyboard {
  open: boolean;
  composerLines: number;
}

/** A visual viewport this much shorter than the layout one is a keyboard, not browser chrome. */
export const KEYBOARD_MIN_PX = 120;

const COMPOSER = "textarea[data-composer]";

/**
 * Content-box changes cover wrapping and silent value updates (a suggestion
 * or a send). The box already excludes padding, so neither typing nor viewport
 * changes need to read layout or poll the value.
 */
export function useSoftKeyboard(): SoftKeyboard {
  const [state, setState] = useState<SoftKeyboard>({ open: false, composerLines: 1 });
  useEffect(() => {
    const viewport = window.visualViewport;
    let field: HTMLTextAreaElement | null = null;
    let observer: ResizeObserver | undefined;
    let composerLines = 1;
    const publish = () => {
      const open =
        !!field &&
        !!viewport &&
        typeof matchMedia === "function" &&
        matchMedia("(any-pointer: coarse)").matches &&
        window.innerHeight - viewport.height >= KEYBOARD_MIN_PX;
      const next = { open, composerLines };
      setState((current) =>
        current.open === next.open && current.composerLines === next.composerLines ? current : next,
      );
    };
    const sync = () => {
      const active = document.activeElement;
      const next =
        active instanceof HTMLTextAreaElement && active.matches(COMPOSER) ? active : null;
      if (field !== next) {
        observer?.disconnect();
        field = next;
        composerLines = 1;
        if (field) {
          const line = parseFloat(getComputedStyle(field).lineHeight) || 20;
          observer = new ResizeObserver(([entry]) => {
            if (!entry || entry.target !== field) return;
            const height = entry.contentBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
            composerLines = Math.max(1, Math.round(height / line));
            publish();
          });
          observer.observe(field);
        }
      }
      publish();
    };
    // Read focus after the move. The viewport then settles as the keyboard opens.
    let pending: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      clearTimeout(pending);
      pending = setTimeout(sync, 0);
    };
    document.addEventListener("focusin", later);
    document.addEventListener("focusout", later);
    viewport?.addEventListener("resize", sync);
    sync();
    return () => {
      clearTimeout(pending);
      observer?.disconnect();
      field = null;
      document.removeEventListener("focusin", later);
      document.removeEventListener("focusout", later);
      viewport?.removeEventListener("resize", sync);
    };
  }, []);
  return state;
}
