/// <reference types="@vitest/browser/matchers" />
/**
 * #5982: the chat policy panel's inner views, one baseline per numbered state
 * of the design file (3.1–3.9, 4.1–4.5, 5.6), and the drill-in into a turn's
 * inputs of one source (3.10, 3.11; #6025), as the desktop popover and as
 * the 320px bottom sheet, in dark and on paper. Each story's play opens the
 * panel straight into the state's view before the capture. The capture is the
 * panel itself: the popover, or the sheet's surface.
 */
import { clearAllMocks } from "storybook/test";
import { beforeEach, describe, expect, test } from "vitest";
import { commands, page } from "vitest/browser";

import * as stories from "../../stories/chrome/ChatPolicyDetail.stories.js";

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
  ["3-1", "CanBeAccepted"],
  ["3-2", "MixedBlocked"],
  ["3-3", "BlockedOnly"],
  ["3-4", "StillArriving"],
  ["3-5", "CantReviewHere"],
  ["3-6", "Accepting"],
  ["3-7", "ResultUnknown"],
  ["3-8", "FromStepMark"],
  ["3-9", "NotNetwork"],
  ["3-10", "InputGroup"],
  ["3-11", "InputGroupAcceptAll"],
  ["4-1", "RuleDefault"],
  ["4-2", "RuleFromBlocked"],
  ["4-3", "RuleBroadSending"],
  ["4-4", "RuleDomainNotYet"],
  ["4-5", "RuleSaving"],
  ["5-6", "PhoneDrillIn"],
] as const;

const all = stories as unknown as Record<string, Runnable>;

test("all 17 states, each at both widths", () => {
  expect(STATES).toHaveLength(17);
  for (const [, name] of STATES) {
    expect(typeof all[name]?.run, name).toBe("function");
    expect(typeof all[`${name}Narrow`]?.run, `${name}Narrow`).toBe("function");
  }
});

describe("baselines", () => {
  for (const theme of ["dark", "light"] as const) {
    for (const [code, name] of STATES) {
      for (const phone of [false, true]) {
        const base = `chat-policy-detail-${code}-${phone ? "phone" : "desktop"}`;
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
