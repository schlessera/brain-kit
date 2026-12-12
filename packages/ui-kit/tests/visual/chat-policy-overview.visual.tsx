/// <reference types="@vitest/browser/matchers" />
/**
 * #5978: the chat policy panel's overview, one baseline per numbered state of
 * the design file (1.1–1.10, 2.1–2.7, 4.6, 5.1–5.5), as the desktop popover
 * and as the 320px bottom sheet, in dark and on paper. Each story's play opens
 * the panel (and, for 5.1 and 5.2, the tooltip) before the capture, so each
 * baseline is the state the play ends in. The capture is the panel itself:
 * the popover, or the sheet's surface.
 */
import { clearAllMocks } from "storybook/test";
import { beforeEach, describe, expect, test } from "vitest";
import { commands, page } from "vitest/browser";

import * as stories from "../../stories/chrome/ChatPolicyOverview.stories.js";

interface Runnable {
  run: (context?: { globals?: Record<string, unknown> }) => Promise<void>;
}
const TOLERANCE = {
  comparatorOptions: { threshold: 0.01, allowedMismatchedPixelRatio: 0.001 },
} as const;

beforeEach(() => {
  clearAllMocks();
});

async function runAt(
  story: Runnable,
  phone: boolean,
  theme: "dark" | "light",
  body: (surface: HTMLElement) => Promise<void>,
) {
  const width = phone ? 320 : 900;
  const before = { width: window.innerWidth, height: window.innerHeight };
  const outer = await commands.formViewport(width, 1000);
  try {
    await page.viewport(width, 1000);
    // The mouse belongs to the page and outlives each file, so an earlier
    // file can leave it over a row or a link this capture draws, which then
    // paints its hover state (#6000). A play that clicks moves it itself.
    await commands.parkPointer();
    await story.run({ globals: { theme } });
    expect(document.documentElement.dataset.theme).toBe(theme);
    expect(getComputedStyle(document.documentElement).colorScheme).toBe(theme);
    const panel = document.querySelector<HTMLElement>("[data-policy-panel]")!;
    expect(panel.dataset.policyPanel).toBe(phone ? "sheet" : "popover");
    const surface = phone ? panel.querySelector<HTMLElement>(".bk-overlay-surface")! : panel;
    await body(surface);
  } finally {
    await page.viewport(before.width, before.height);
    await commands.formViewport(outer.width - 100, outer.height - 120);
  }
}

/** Every state, by its design number, with its story. */
const STATES = [
  ["1-1", "ReviewAll"],
  ["1-2", "RestrictedSome"],
  ["1-3", "RecordingFailed"],
  ["1-4", "RecordingArriving"],
  ["1-5", "RecordingWaiting"],
  ["1-6", "UnknownReading"],
  ["1-7", "UnknownOffline"],
  ["1-8", "UnknownUnavailable"],
  ["1-9", "NormalHistory"],
  ["1-10", "NormalQuiet"],
  ["2-1", "FilterReview"],
  ["2-2", "FilterBlocked"],
  ["2-3", "FilterEmptied"],
  ["2-4", "MixedHost"],
  ["2-5", "NotOnlyNetwork"],
  ["2-6", "LongList"],
  ["2-7", "FromStepMark"],
  ["4-6", "Receipts"],
  ["5-1", "TooltipRestricted"],
  ["5-2", "TooltipExtras"],
  ["5-3", "SpendWarned"],
  ["5-4", "SpendStopped"],
  ["5-5", "PhoneSheet"],
] as const;

const all = stories as unknown as Record<string, Runnable>;

test("all 23 states, each at both widths", () => {
  expect(STATES).toHaveLength(23);
  for (const [, name] of STATES) {
    expect(typeof all[name]?.run, name).toBe("function");
    expect(typeof all[`${name}Narrow`]?.run, `${name}Narrow`).toBe("function");
  }
});

describe("baselines", () => {
  for (const theme of ["dark", "light"] as const) {
    for (const [code, name] of STATES) {
      for (const phone of [false, true]) {
        const base = `chat-policy-overview-${code}-${phone ? "phone" : "desktop"}`;
        test(`${base}${theme === "light" ? ", on paper" : ""}`, async () => {
          await runAt(all[phone ? `${name}Narrow` : name]!, phone, theme, async (surface) => {
            await expect(surface).toMatchScreenshot(
              `${base}${theme === "light" ? "-light" : ""}`,
              TOLERANCE,
            );
          });
        });
      }
    }
  }
});
