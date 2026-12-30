/// <reference types="@vitest/browser/matchers" />
/**
 * One sent image as one row, and its viewer's way to the original (#4015), in
 * a real browser: the approved states side by side at a phone's and a
 * desktop's width in both themes, what moves, and the size of each target.
 * The names, the focus and the actions are proven in the stories.
 */
import { describe, expect, test } from "vitest";
import { commands } from "vitest/browser";

import { AttachmentRow } from "../../src/conversation/AttachmentRow.js";
import { OriginalFileActions } from "../../src/conversation/OriginalFileActions.js";
import { sideways, upright } from "../../stories/photos/_harbour.js";
import { atWidth, baseline, draw, installPhotoScene } from "./photo-harness.js";

installPhotoScene();

const nothing = () => {};
const FACTS = "Image \u00b7 2.4 MB \u00b7 3024 \u00d7 4032";
const picture = (src: string) => ({ src, large: true, state: "ready" }) as const;
const opens = { openLabel: "Open preview", actionIcon: "enlarge", onClick: nothing } as const;

const states = (
  <main style={{ display: "grid", gap: 12, padding: 12, background: "var(--bk-color-canvas)" }}>
    <div style={{ display: "grid", gap: 8, maxWidth: 420 }}>
      <AttachmentRow
        kind="image"
        label="raft-at-ithaca.jpg"
        meta={`${FACTS} \u00b7 1 of 2`}
        preview={picture(upright(1))}
        {...opens}
      />
      <AttachmentRow
        kind="image"
        label="raft-at-ithaca.jpg"
        meta={["Image \u00b7 1.1 MB \u00b7 2 of 2", "original not shared with you"]}
        preview={picture(sideways(3))}
        {...opens}
      />
      <AttachmentRow
        kind="image"
        label="the-raft-odysseus-built-on-ogygia-before-the-storm-off-phaeacia.jpg"
        meta={FACTS}
        preview={{ large: true, state: "loading" }}
        {...opens}
      />
      <AttachmentRow
        kind="image"
        label="sail-sketch.heic"
        meta={["Image \u00b7 3.0 MB", "preview not available"]}
        preview={{ large: true, state: "failed" }}
        openLabel="Open original"
        actionIcon="next"
        onClick={nothing}
      />
      <AttachmentRow
        kind="doc"
        label="ithaca-harbour-notes.pdf"
        meta={"PDF \u00b7 380 KB \u00b7 not read yet"}
        actionIcon=""
      />
    </div>
    <OriginalFileActions
      name="raft-at-ithaca.jpg"
      meta={FACTS}
      onOpen={nothing}
      onDownload={nothing}
    />
    <OriginalFileActions
      name="raft-at-ithaca.jpg"
      meta={FACTS}
      note="original no longer available"
    />
  </main>
);

const at = async (width: number, theme: "dark" | "light" = "dark") => {
  document.documentElement.dataset.theme = theme;
  await atWidth(width, 900);
  draw(states);
};

for (const width of [320, 1280])
  for (const theme of ["dark", "light"] as const)
    test(`${width} ${theme}: the states, in full and big enough to press`, async () => {
      await at(width, theme);
      const main = document.querySelector("main")!;
      expect(document.documentElement.scrollWidth).toBe(width);
      const buttons = [...main.querySelectorAll<HTMLElement>("[role=button]")];
      expect(buttons).toHaveLength(6);
      for (const button of buttons) {
        const { width: w, height: h } = button.getBoundingClientRect();
        expect(Math.min(w, h), button.textContent!).toBeGreaterThanOrEqual(44);
      }
      for (const thumb of main.querySelectorAll(".bk-preview-thumb"))
        expect(thumb.getBoundingClientRect().height).toBe(width < 768 ? 64 : 96);
      await baseline(`sent-image-${width}${theme === "light" ? "-light" : ""}`, main);
    });

describe("only a preview that is loading moves", () => {
  const moving = () =>
    document
      .getAnimations()
      .map((a) => ((a.effect as KeyframeEffect).target as Element).className);

  test("and stands still with reduced motion", async () => {
    await at(320);
    expect(moving(), "REDUCED_MOTION_IS_STILL").toEqual([]);
    await commands.dictationMotion("no-preference");
    await expect.poll(moving).toEqual(["bk-preview-thumb-ring"]);
  });
});
