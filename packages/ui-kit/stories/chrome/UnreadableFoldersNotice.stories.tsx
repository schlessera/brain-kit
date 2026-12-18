import preview from "#.storybook/preview";
import { expect } from "storybook/test";

import { UnreadableFoldersNotice } from "../../src/chrome/UnreadableFoldersNotice.js";
import { stage } from "../_stage.js";

const meta = preview.meta({
  title: "Chrome/UnreadableFoldersNotice",
  component: UnreadableFoldersNotice,
  decorators: [stage],
  args: { paths: [{ path: "archive/sealed", code: "EACCES" }], more: 0 },
});

const named = (canvas: HTMLElement) =>
  [...canvas.querySelectorAll("[data-unreadable-path]")].map((el) => el.textContent);

/** One folder the server's user cannot read: named with its error, in the singular. */
export const OneFolder = meta.story({
  play: async ({ canvasElement }) => {
    const notice = canvasElement.querySelector<HTMLElement>("[data-unreadable-folders-notice]")!;
    await expect(notice.getAttribute("role")).toBe("status");
    await expect(notice.textContent).toContain("The server can't read a folder in the brain.");
    await expect(named(canvasElement)).toEqual(["archive/sealed"]);
    await expect(notice.textContent).toContain("(EACCES)");
  },
});

/** Several folders, each with its own error. */
export const SeveralFolders = meta.story({
  args: {
    paths: [
      { path: "archive/sealed", code: "EACCES" },
      { path: "voyage/cyclops-cave", code: "EPERM" },
      { path: "crew/ledgers/ithaca-harbour-dues-and-suitors-accounts", code: "EACCES" },
    ],
  },
  play: async ({ canvasElement }) => {
    await expect(canvasElement.textContent).toContain("The server can't read 3 folders");
    await expect(named(canvasElement)).toHaveLength(3);
    // A long path wraps inside the notice instead of widening it.
    const notice = canvasElement.querySelector<HTMLElement>("[data-unreadable-folders-notice]")!;
    await expect(notice.scrollWidth).toBeLessThanOrEqual(notice.clientWidth);
  },
});

/** The server names at most 20 and counts the rest; the total counts both. */
export const Truncated = meta.story({
  args: {
    paths: Array.from({ length: 20 }, (_, i) => ({
      path: `voyage/leg-${String(i + 1).padStart(2, "0")}`,
      code: "EACCES",
    })),
    more: 3,
  },
  play: async ({ canvasElement }) => {
    await expect(canvasElement.textContent).toContain("The server can't read 23 folders");
    await expect(named(canvasElement)).toHaveLength(20);
    await expect(canvasElement.querySelector("[data-unreadable-more]")?.textContent).toBe(
      ", and 3 more",
    );
  },
});

/** The same notice across a wide canvas. */
export const Wide = SeveralFolders.extend({ parameters: { stageWidth: "100%" } });
