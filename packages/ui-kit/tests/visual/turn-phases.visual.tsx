/**
 * What the host is doing with a turn (#4311): one baseline per state of
 * `AllStates`, at 320px and 1280px, in dark and on paper, and the waiting row
 * under reduced motion. The words, roles and live region are asserted by the
 * stories' own plays.
 */
/// <reference types="@vitest/browser/matchers" />
import { afterEach, expect, test } from "vitest";
import { commands, page } from "vitest/browser";

import * as stories from "../../stories/conversation/TurnPhases.stories.js";
import { parkPointer } from "./park-pointer.js";

const TOLERANCE = {
  comparatorOptions: { threshold: 0.01, allowedMismatchedPixelRatio: 0.001 },
} as const;

const before = { width: window.innerWidth, height: window.innerHeight };
afterEach(async () => {
  await commands.dictationMotion("no-preference");
  await page.viewport(before.width, before.height);
});

async function draw(width: number, theme: "dark" | "light") {
  await page.viewport(width, 900);
  await (
    stories.AllStates as unknown as {
      run: (context: { globals: Record<string, unknown> }) => Promise<void>;
    }
  ).run({ globals: { theme } });
  await parkPointer();
  expect(document.documentElement.dataset.theme).toBe(theme);
  expect(document.documentElement.scrollWidth, "no horizontal overflow").toBeLessThanOrEqual(width);
  return [...document.querySelectorAll<HTMLElement>("[data-state]")];
}
/** The dot of a waiting row half way through its pulse, and the names of everything that runs. */
function motion(cell: HTMLElement) {
  const running = cell.getAnimations({ subtree: true }) as CSSAnimation[];
  const pulse = running.find((animation) => animation.animationName === "breathe")!;
  pulse.currentTime = 1000;
  const dot = (pulse.effect as KeyframeEffect).target!;
  return {
    names: new Set(running.map((animation) => animation.animationName)),
    dot: Number(getComputedStyle(dot).opacity),
  };
}

for (const theme of ["dark", "light"] as const)
  for (const width of [320, 1280])
    test(`turn phases, every state, ${width}, ${theme}`, async () => {
      const cells = await draw(width, theme);
      expect(cells).toHaveLength(9);
      for (const cell of cells)
        await expect(cell).toMatchScreenshot(
          `turn-phases-${cell.dataset.state}-${width}-${theme}`,
          TOLERANCE,
        );
    });

test("reduced motion: the same word and time, and nothing moves", async () => {
  const waiting = async () =>
    (await draw(320, "dark")).find((cell) => cell.dataset.state === "model")!;
  const moves = motion(await waiting());
  expect(moves.dot, "the dot fades otherwise").toBeLessThan(1);
  await commands.dictationMotion("reduce");
  const cell = await waiting();
  const still = motion(cell);
  // The kit keeps its one keyframe and gives it nowhere to go.
  expect([...still.names]).toEqual(["breathe"]);
  expect(still.dot).toBe(1);
  await expect(cell).toMatchScreenshot("turn-phases-model-reduced-motion-320-dark", TOLERANCE);
});
