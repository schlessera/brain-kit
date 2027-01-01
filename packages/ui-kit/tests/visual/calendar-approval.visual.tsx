/// <reference types="@vitest/browser/matchers" />
import { expect, test } from "vitest";
import { commands, page } from "vitest/browser";
import "../../src/styles.css";
import * as stories from "../../stories/google/GoogleCalendarApprovalCard.stories.js";

interface Story {
  run(context: { globals: { theme: string } }): Promise<void>;
}
for (const [name, story] of Object.entries(stories)) {
  if (name === "default" || name.endsWith("Narrow")) continue;
  for (const theme of ["dark", "light"]) {
    for (const width of [320, 680]) {
      const id = `${name}-${theme}-${width}`;
      test(id, async () => {
        const before = [window.innerWidth, window.innerHeight] as const;
        const viewport = width === 320 ? 320 : 760;
        const frame = await commands.formViewport(viewport, 1400);
        try {
          await page.viewport(viewport, 1400);
          await (story as unknown as Story).run({ globals: { theme } });
          expect(document.documentElement.dataset.theme).toBe(theme);
          (document.activeElement as HTMLElement | null)?.blur();
          const card = document.querySelector<HTMLElement>("[data-google-calendar-approval]")!;
          expect(card.getBoundingClientRect().width).toBeGreaterThan(width === 320 ? 275 : 675);
          expect(card.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
          for (const el of card.querySelectorAll<HTMLElement>(
            "[data-kit-approval-card],.bk-gca-body,li,dd,[data-kit-approval-actions],[data-bk-button],button,summary",
          )) {
            if (!el.getClientRects().length) continue;
            expect(el.scrollWidth, el.outerHTML.slice(0, 100)).toBeLessThanOrEqual(
              el.clientWidth + 1,
            );
          }
          const buttons = card.querySelectorAll(
            "[data-kit-approval-actions] :is(button, [role='button'])",
          );
          expect(buttons.length).toBe(2);
          for (const button of buttons) {
            const size = button.getBoundingClientRect();
            expect(size.width).toBeGreaterThanOrEqual(44);
            expect(size.height).toBeGreaterThanOrEqual(44);
          }
          expect(card.querySelector("[data-kit-approval-always]")).toBeNull();
          expect(card.querySelector("[data-calendar-email]")).toBeTruthy();
          expect(card.querySelector("[data-calendar-audience]")?.textContent).toContain(
            "sharing can’t be verified",
          );
          const calendar = card.querySelector(
            "[data-kit-approval-card] > :first-child bdi[data-untrusted-field]",
          )!;
          expect(getComputedStyle(calendar).whiteSpace).toBe("pre-wrap");
          expect(getComputedStyle(calendar).unicodeBidi).toBe("isolate");
          if (name === "HiddenCharacters") {
            expect(card.querySelector('[data-hidden-char="‹U+000D›"]')).toBeTruthy();
          }
          if (name === "FirstGuest") {
            expect(buttons[0]?.textContent).toContain("Add to 1 calendar");
          }
          await expect(card).toMatchScreenshot(id, {
            comparatorOptions: { threshold: 0.01, allowedMismatchedPixelRatio: 0.001 },
          });
        } finally {
          await page.viewport(...before);
          await commands.formViewport(frame.width - 100, frame.height - 120);
        }
      });
    }
  }
}
