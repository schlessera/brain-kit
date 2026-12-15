/// <reference types="@vitest/browser/matchers" />
import { expect, test } from "vitest";
import { commands, page } from "vitest/browser";
import "../../src/styles.css";
import * as agenda from "../../stories/google/CalendarAgenda.stories.js";
import * as event from "../../stories/google/CalendarEvent.stories.js";
import * as availability from "../../stories/google/FreeBusy.stories.js";

// Review every story at both widths. Pin the distinct layouts and the
// incomplete-coverage states where a lost warning would change the meaning.
const baselines = new Set([
  "agenda-DayStructured",
  "agenda-RangeContent",
  "agenda-RowOpen",
  "agenda-EventZoneDiffers",
  "agenda-MultiDay",
  "event-Full",
  "event-LongDescription",
  "event-TruncatedDescription",
  "availability-ProposedOverlaps",
  "availability-ProposedFits",
  "availability-TwoCalendarsLabelled",
  "availability-Partial",
  "availability-OmittedAttendees",
]);

interface Story {
  run(context: { globals: { theme: string } }): Promise<void>;
}
for (const [family, stories] of Object.entries({ agenda, event, availability })) {
  for (const [name, story] of Object.entries(stories)) {
    if (name === "default" || name.endsWith("Narrow")) continue;
    const key = `${family}-${name}`;
    for (const theme of ["dark", "light"]) {
      for (const width of [320, 680]) {
        const id = `${key}-${theme}-${width}`;
        test(id, async () => {
          const before = [window.innerWidth, window.innerHeight] as const;
          const frame = await commands.formViewport(width === 320 ? 320 : 760, 1400);
          try {
            await page.viewport(width === 320 ? 320 : 760, 1400);
            await (story as unknown as Story).run({ globals: { theme } });
            expect(document.documentElement.dataset.theme).toBe(theme);
            (document.activeElement as HTMLElement | null)?.blur();
            const card = document.querySelector<HTMLElement>("[data-calendar-card]")!;
            expect(card).toBeTruthy();
            expect(card.getBoundingClientRect().width).toBeGreaterThan(width === 320 ? 275 : 675);
            expect(card.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
            for (const el of card.querySelectorAll<HTMLElement>(
              ".bk-cal-row, .bk-cal-slot, .bk-cal-copy, .bk-cal-details, .bk-cal-time",
            )) {
              expect(el.scrollWidth, el.className).toBeLessThanOrEqual(el.clientWidth + 1);
            }
            for (const bar of card.querySelectorAll("[data-calendar-bar]")) {
              expect(bar.getAttribute("aria-hidden")).toBe("true");
              expect(bar.getBoundingClientRect().width > 0).toBe(width !== 320);
            }
            if (baselines.has(key))
              await expect(card).toMatchScreenshot(id, {
                comparatorOptions: { threshold: 0.01, allowedMismatchedPixelRatio: 0.001 },
              });
            else
              await page.screenshot({
                element: card,
                path: `../../.vitest-attachments/calendar/${id}.png`,
              });
          } finally {
            await page.viewport(...before);
            await commands.formViewport(frame.width - 100, frame.height - 120);
          }
        });
      }
    }
  }
}
