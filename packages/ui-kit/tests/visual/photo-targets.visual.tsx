/// <reference types="@vitest/browser-playwright" />
/**
 * Photo capture, the set viewer and the set in the message on a phone (#6583):
 * every state of the design (#6580 §6) at 320 × 568, 390 × 844 and 844 × 390,
 * with a real coarse pointer and the browser's own safe-area insets. Runs in
 * `rail-coarse`; the pointer premise is asserted, never mocked.
 */
import { clearAllMocks } from "storybook/test";
import { afterEach, beforeEach, describe, expect, inject, test } from "vitest";
import { commands, page } from "vitest/browser";

import * as captureStories from "../../stories/photos/PhotoCapture.stories.js";
import * as itemStories from "../../stories/photos/PhotoSetItem.stories.js";
import * as viewerStories from "../../stories/photos/PhotoSetViewer.stories.js";

interface Runnable {
  run: () => Promise<void>;
}
const storiesOf = (module: Record<string, unknown>) =>
  Object.entries(module).filter((entry): entry is [string, Runnable] => {
    const [name, story] = entry;
    return name !== "default" && typeof (story as Runnable | undefined)?.run === "function";
  });

const NONE = { top: 0, right: 0, bottom: 0, left: 0 };
/** A phone with a notch and a home bar, upright and on its side. */
const UPRIGHT = { ...NONE, top: 47, bottom: 34 };
const ON_ITS_SIDE = { ...NONE, right: 47, bottom: 21, left: 47 };
const SIZES = [
  { width: 320, height: 568, area: UPRIGHT },
  { width: 390, height: 844, area: UPRIGHT },
  { width: 844, height: 390, area: ON_ITS_SIDE },
] as const;
type Size = (typeof SIZES)[number];

let before: { width: number; height: number } | undefined;
let outer: { width: number; height: number } | undefined;
beforeEach(() => {
  clearAllMocks();
  before = { width: innerWidth, height: innerHeight };
});
afterEach(async () => {
  await commands.destinationSafeArea(NONE);
  await page.viewport(before!.width, before!.height);
  if (outer) await commands.formViewport(outer.width - 100, outer.height - 120);
  outer = undefined;
});

async function resize({ width, height, area }: Size) {
  const previous = await commands.formViewport(width, height);
  outer ??= previous;
  await page.viewport(width, height);
  await commands.destinationSafeArea(area);
  // The overlay follows the new size in its own frame.
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

const CONTROLS = "button, input, [role=button]";
const REACH = 22;

/**
 * Every control of `surface`, against the screen without its safe areas: all
 * of it inside, and a finger that lands 22 px beside its centre still on it.
 */
function measure(surface: Element, size: Size, area: typeof NONE) {
  const problems: string[] = [];
  const controls = [...surface.querySelectorAll<HTMLElement>(CONTROLS)].filter(
    (el) => !el.closest("[inert]") && el.getClientRects().length > 0,
  );
  for (const control of controls) {
    const name = control.getAttribute("aria-label") ?? control.textContent!;
    const box = control.getBoundingClientRect();
    const strip = control.closest(".bk-photo-strip");
    if (strip && control.getAttribute("aria-checked") !== "true") {
      // The strip scrolls, so it cuts the thumbnails at its two ends.
      const view = strip.getBoundingClientRect();
      if (
        box.left < view.left ||
        box.right > view.right ||
        box.top < view.top ||
        box.bottom > view.bottom
      )
        continue;
    }
    if (
      box.left < area.left ||
      box.top < area.top ||
      box.right > size.width - area.right ||
      box.bottom > size.height - area.bottom
    )
      problems.push(
        `${name}: ${box.left},${box.top} to ${box.right},${box.bottom} is cut off or under a safe area`,
      );
    const x = (box.left + box.right) / 2;
    const y = (box.top + box.bottom) / 2;
    const near = REACH - 0.5;
    for (const [dx, dy] of [
      [0, 0],
      [-near, 0],
      [near, 0],
      [0, -near],
      [0, near],
    ] as const) {
      const hit = document.elementFromPoint(x + dx, y + dy);
      if (hit?.closest(CONTROLS) !== control)
        problems.push(
          `${name}: a touch at ${dx},${dy} from its centre reaches ${hit?.closest(CONTROLS)?.getAttribute("aria-label") ?? hit?.className ?? "nothing"}`,
        );
    }
  }
  return { problems, count: controls.length };
}

test("the browser has a finger and safe areas", async () => {
  expect(inject("railPointer" as never)).toBe("coarse");
  expect(matchMedia("(pointer: coarse)").matches).toBe(true);
  await resize(SIZES[2]);
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
  document.body.append(probe);
  try {
    expect(getComputedStyle(probe).padding).toBe("0px 47px 21px");
  } finally {
    probe.remove();
  }
});

describe("full screen, inside every safe area", () => {
  for (const [group, module] of [
    ["capture", captureStories],
    ["viewer", viewerStories],
  ] as const)
    for (const [name, story] of storiesOf(module))
      test(`${group} ${name}`, async () => {
        await resize(SIZES[0]);
        await story.run();
        for (const size of SIZES) {
          await resize(size);
          const surface = document.querySelector(".bk-capture-frame")!;
          const { problems, count } = measure(surface, size, size.area);
          expect(problems, `${size.width} × ${size.height}`).toEqual([]);
          expect(count, "controls were measured").toBeGreaterThan(0);
        }
      });
});

describe("in the page", () => {
  for (const [name, story] of storiesOf(itemStories))
    test(`item ${name}`, async () => {
      for (const size of [SIZES[0], SIZES[1]]) {
        await resize(size);
        await story.run();
        const { problems } = measure(document.querySelector("main")!, size, NONE);
        expect(problems, `${size.width} px`).toEqual([]);
        expect(document.documentElement.scrollWidth, "nothing runs out sideways").toBe(size.width);
      }
    });
});
