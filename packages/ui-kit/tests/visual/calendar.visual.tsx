/// <reference types="@vitest/browser/matchers" />
import { expect, test } from "vitest";
import { commands, page } from "vitest/browser";
import "../../src/styles.css";
import * as agenda from "../../stories/google/CalendarAgenda.stories.js";
import * as event from "../../stories/google/CalendarEvent.stories.js";
import * as availability from "../../stories/google/FreeBusy.stories.js";

// Pin each approved state in paper and dark, once per width. The phone
// stories share the same state and plays, with a viewport override.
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
            if (name === "Loading") await commands.dictationMotion("reduce");
            await page.viewport(width === 320 ? 320 : 760, 1400);
            await (story as unknown as Story).run({ globals: { theme } });
            expect(document.documentElement.dataset.theme).toBe(theme);
            (document.activeElement as HTMLElement | null)?.blur();
            const card = document.querySelector<HTMLElement>("[data-calendar-card]")!;
            expect(card).toBeTruthy();
            if (
              family === "agenda" &&
              ["RangeStructured", "RangeContent", "MultiDay", "CancelledMultiDay"].includes(name)
            ) {
              expect(card.querySelector("h3")!.textContent).toContain("12–13 Jul");
              expect([...card.querySelectorAll("h4")].map((el) => el.textContent)).toEqual([
                "Sun 12 Jul",
                "Mon 13 Jul",
              ]);
            }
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
            await expect(card).toMatchScreenshot(id, {
              comparatorOptions: { threshold: 0.01, allowedMismatchedPixelRatio: 0.001 },
            });
          } finally {
            if (name === "Loading") await commands.dictationMotion("no-preference");
            await page.viewport(...before);
            await commands.formViewport(frame.width - 100, frame.height - 120);
          }
        });
      }
    }
  }
}
