/**
 * Whether a chat may change repositories (#4296): the choice, the composer's
 * model chip and the notice under a read-only failure, one baseline per state
 * of `AllStates`, at 320px and 1280px, in dark and on paper. The words, roles
 * and geometry are asserted by the stories' own plays.
 */
/// <reference types="@vitest/browser/matchers" />
import { afterEach, expect, test } from "vitest";
import { page } from "vitest/browser";

import * as stories from "../../stories/chrome/RepositoryAccess.stories.js";
import { parkPointer } from "./park-pointer.js";

const TOLERANCE = {
  comparatorOptions: { threshold: 0.01, allowedMismatchedPixelRatio: 0.001 },
} as const;

const before = { width: window.innerWidth, height: window.innerHeight };
afterEach(() => page.viewport(before.width, before.height));

for (const theme of ["dark", "light"] as const)
  for (const width of [320, 1280])
    test(`repository access, every state, ${width}, ${theme}`, async () => {
      await page.viewport(width, 720);
      await (
        stories.AllStates as unknown as {
          run: (context: { globals: Record<string, unknown> }) => Promise<void>;
        }
      ).run({ globals: { theme } });
      await parkPointer();
      expect(document.documentElement.dataset.theme).toBe(theme);
      expect(document.documentElement.scrollWidth, "no horizontal overflow").toBeLessThanOrEqual(
        width,
      );
      const cells = [...document.querySelectorAll<HTMLElement>("[data-state]")];
      expect(cells).toHaveLength(15);
      for (const cell of cells) {
        expect(cell.getBoundingClientRect().height, cell.dataset.state).toBeLessThan(720);
        await expect(cell).toMatchScreenshot(
          `repository-access-${cell.dataset.state}-${width}-${theme}`,
          TOLERANCE,
        );
      }
    });
