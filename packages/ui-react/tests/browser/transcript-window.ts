import { flushSync } from "react-dom";

/**
 * A chat opens on its latest messages. Show the earlier ones the page already
 * holds, for a check that needs the whole transcript. Call it once the
 * transcript is on screen. It does not ask the host for saved pages.
 */
export async function showHeldMessages(root: ParentNode) {
  for (;;) {
    const earlier = [...root.querySelectorAll<HTMLElement>('button, [role="button"]')].find(
      (button) => /earlier messages? · \d+ hidden$/.test(button.textContent ?? ""),
    );
    if (!earlier) return;
    flushSync(() => earlier.click());
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
}
