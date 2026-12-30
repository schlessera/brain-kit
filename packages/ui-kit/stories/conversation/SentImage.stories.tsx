import preview from "#.storybook/preview";
import { useState } from "react";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";

import { Overlay } from "../../src/chrome/Overlay.js";
import { AttachmentRow, type AttachmentRowProps } from "../../src/conversation/AttachmentRow.js";
import {
  OriginalFileActions,
  type OriginalFileActionsProps,
} from "../../src/conversation/OriginalFileActions.js";
import { viewportAt } from "../_viewports.js";
import { sideways, upright } from "../photos/_harbour.js";
import { consumerViewport } from "./_consumer-parity.js";

/** What the row's press leads to: the viewer over a picture, or the original itself. */
interface Item {
  row: Omit<AttachmentRowProps, "onClick" | "openLabel">;
  /** The picture the viewer shows. Without it the row opens the original, or nothing. */
  picture?: string;
  /** Whether the reader may have the original. */
  original?: boolean;
  viewer?: Pick<OriginalFileActionsProps, "name" | "meta" | "note">;
}

const RAFT = "raft-at-ithaca.jpg";
const FACTS = "Image \u00b7 2.4 MB \u00b7 3024 \u00d7 4032";
const large = (src?: string) => ({ src, large: true, state: "ready" }) as const;

const raft: Item = {
  row: { kind: "image", label: RAFT, meta: FACTS, preview: large(upright(1)) },
  picture: upright(1),
  original: true,
};

interface SceneProps {
  width: number;
  items: Item[];
  /** Text at twice its size, with everything else as it is. */
  largeText?: boolean;
  onOpenOriginal: () => void;
  onDownloadOriginal: () => void;
}

function Scene({ items, largeText, onOpenOriginal, onDownloadOriginal }: SceneProps) {
  const [shown, setShown] = useState<Item | null>(null);
  return (
    <main style={{ padding: 16 }}>
      {largeText ? (
        <style>{`
          [data-kit-attachment-row] b { font-size: 25px !important; }
          [data-kit-attachment-row] span { font-size: 20px !important; }
          .bk-original b { font-size: 26px !important; line-height: 1.4 !important; }
          .bk-original span { font-size: 24px !important; line-height: 1.4 !important; }
        `}</style>
      ) : null}
      <div style={{ display: "grid", gap: 8, maxWidth: 420 }}>
        {items.map((item, index) => {
          const press = item.picture
            ? () => setShown(item)
            : item.original
              ? onOpenOriginal
              : undefined;
          return (
            <AttachmentRow
              key={index}
              {...item.row}
              {...(press
                ? {
                    onClick: press,
                    openLabel: item.picture ? "Open preview" : "Open original",
                    actionIcon: item.picture ? ("enlarge" as const) : ("next" as const),
                  }
                : { actionIcon: "" as const })}
            />
          );
        })}
      </div>
      {shown ? (
        <Overlay
          open
          variant="fullscreen"
          label={`Image viewer: ${shown.row.label}`}
          closeLabel="Close"
          onClose={() => setShown(null)}
        >
          <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
            <div style={{ paddingRight: 52 }}>
              <OriginalFileActions
                name={shown.row.label}
                meta={typeof shown.row.meta === "string" ? shown.row.meta : shown.row.meta?.[0]}
                {...shown.viewer}
                {...(shown.original
                  ? { onOpen: onOpenOriginal, onDownload: onDownloadOriginal }
                  : {})}
              />
            </div>
            <img
              src={shown.picture}
              alt={shown.row.label}
              style={{ flex: 1, minHeight: 0, objectFit: "contain" }}
            />
          </div>
        </Overlay>
      ) : null}
    </main>
  );
}

/**
 * One image the user sent, as one row (#3988, #4015): its preview, the
 * original's facts and one action. The viewer behind it holds the ways to the
 * original. The viewer here is only the frame the app's own one gives.
 */
const meta = preview.meta({
  title: "Conversation/Sent image",
  component: Scene,
  parameters: { layout: "fullscreen" },
  beforeEach: consumerViewport,
  globals: viewportAt(320),
  args: { width: 320, items: [raft], onOpenOriginal: fn(), onDownloadOriginal: fn() },
  render: (args) => <Scene {...args} />,
});

const desktop = { args: { width: 1280 }, globals: viewportAt(1280) };
const page = () => within(document.body);
const rows = () => [...document.querySelectorAll<HTMLElement>("[data-kit-attachment-row]")];
const thumb = () => document.querySelector<HTMLElement>(".bk-preview-thumb")!;
const thumbs = () => document.querySelectorAll("[data-kit-attachment-row] img");
const dialog = () => page().queryByRole("dialog");
const button = (name: string) => page().getByRole("button", { name });
const originalActions = () =>
  page()
    .queryAllByRole("button")
    .map((b) => b.textContent)
    .filter((text) => text?.endsWith("original"));

/** The row is the only tab stop, opens the viewer, and has the focus again after it. */
export const Ready = meta.story({
  name: "1 Preview ready",
  play: async ({ args }) => {
    const row = button(`${RAFT}, Image, 2.4 MB, 3024 \u00d7 4032. Open preview.`);
    await expect(row.querySelectorAll("button, a, [role=button], [tabindex]")).toHaveLength(0);
    await expect(thumb().getBoundingClientRect().width).toBe(innerWidth < 768 ? 64 : 96);
    await expect(thumbs(), "PREVIEW_IS_THE_PICTURE").toHaveLength(1);
    await userEvent.tab();
    await expect(document.activeElement).toBe(row);
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(dialog()).toBeTruthy());
    // Opening shows; it asks for nothing.
    await expect(args.onOpenOriginal).not.toHaveBeenCalled();
    await expect(args.onDownloadOriginal).not.toHaveBeenCalled();
    await expect(originalActions(), "ORIGINAL_ACTIONS_IN_VIEWER").toEqual([
      "Open original",
      "Download original",
    ]);
    await userEvent.click(button("Open original"));
    await expect(args.onOpenOriginal).toHaveBeenCalledTimes(1);
    await userEvent.click(button("Download original"));
    await expect(args.onDownloadOriginal).toHaveBeenCalledTimes(1);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    await expect(document.activeElement).toBe(row);
  },
});

/** 96px from 768px. */
export const ReadyDesktop = Ready.extend({ name: "1 Preview ready, desktop", ...desktop });

/** The viewer as it opens, for review. */
export const Viewer = meta.story({
  name: "2 Viewer with the original",
  play: async () => {
    await userEvent.click(rows()[0]!);
    await waitFor(() => expect(dialog()).toBeTruthy());
    for (const name of ["Open original", "Download original"])
      await expect(button(name).getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  },
});
export const ViewerDesktop = Viewer.extend({ name: "2 Viewer, desktop", ...desktop });

export const Loading = meta.story({
  name: "3 Preview loading",
  args: { items: [{ ...raft, row: { ...raft.row, preview: { large: true, state: "loading" } } }] },
  play: async () => {
    await expect(thumbs()).toHaveLength(0);
    await expect(document.querySelectorAll(".bk-preview-thumb-ring")).toHaveLength(1);
    // The viewer loads the picture, so the row opens it already.
    await expect(button(`${RAFT}, Image, 2.4 MB, 3024 \u00d7 4032. Open preview.`)).toBeTruthy();
  },
});

/** Without a picture the row opens the original itself. */
export const Failed = meta.story({
  name: "4 No preview, original there",
  args: {
    items: [
      {
        row: {
          kind: "image",
          label: "sail-sketch.heic",
          meta: ["Image \u00b7 3.0 MB", "preview not available"],
          preview: { large: true, state: "failed" },
        },
        original: true,
      },
    ],
  },
  play: async ({ args }) => {
    await expect(thumbs()).toHaveLength(0);
    await expect(document.querySelectorAll(".bk-preview-thumb-ring")).toHaveLength(0);
    await userEvent.click(
      button("sail-sketch.heic, Image, 3.0 MB, preview not available. Open original."),
    );
    await expect(args.onOpenOriginal).toHaveBeenCalledTimes(1);
    await expect(dialog()).toBeNull();
  },
});

/** Neither: the row only states what was sent. */
export const FailedNoOriginal = meta.story({
  name: "4 No preview, no original",
  args: {
    items: [
      {
        row: {
          kind: "image",
          label: "sail-sketch.heic",
          meta: ["Image \u00b7 3.0 MB", "preview not available", "original no longer available"],
          preview: { large: true, state: "failed" },
        },
      },
    ],
  },
  play: async () => {
    await expect(page().queryAllByRole("button")).toHaveLength(0);
    await expect(document.querySelector("main [tabindex]")).toBeNull();
  },
});

const without = (note: string): Item => ({
  row: { ...raft.row, meta: [FACTS, note] },
  picture: upright(1),
  viewer: { name: RAFT, meta: FACTS, note },
});
const opensWithoutOriginal = (note: string) => async () => {
  await userEvent.click(rows()[0]!);
  await waitFor(() => expect(dialog()).toBeTruthy());
  await expect(within(dialog()!).getByText(note)).toBeTruthy();
  await expect(originalActions(), "NO_ORIGINAL_ACTIONS").toEqual([]);
};

export const Unavailable = meta.story({
  name: "5 Original no longer available",
  args: { items: [without("original no longer available")] },
  play: opensWithoutOriginal("original no longer available"),
});

export const Forbidden = meta.story({
  name: "6 Original not shared",
  args: { items: [without("original not shared with you")] },
  play: opensWithoutOriginal("original not shared with you"),
});

export const Limited = meta.story({
  name: "7 Known limitation",
  args: {
    items: [
      { ...raft, row: { ...raft.row, meta: [FACTS, "sent as a preview \u00b7 1568 px max"] } },
    ],
  },
});

/** An image from before originals were kept. */
export const FrameOnly = meta.story({
  name: "8 No original attached",
  args: {
    items: [
      {
        row: {
          kind: "image",
          label: "Image",
          meta: "no original attached",
          preview: large(sideways(2)),
        },
        picture: sideways(2),
        viewer: { name: "Image", meta: undefined, note: "no original attached" },
      },
    ],
  },
  play: opensWithoutOriginal("no original attached"),
});

/** After a reload only the original is known. That is no failure, so the row says nothing of one. */
export const OriginalOnly = meta.story({
  name: "9 Restored, original only",
  args: { items: [{ row: { kind: "image", label: RAFT, meta: FACTS }, original: true }] },
  play: async () => {
    await expect(document.body.textContent).not.toContain("not available");
    await expect(
      button(`${RAFT}, Image, 2.4 MB, 3024 \u00d7 4032. Open original.`),
    ).toBeTruthy();
  },
});

/** Two files of one name are two rows, told apart by their facts and their place. */
export const SameName = meta.story({
  name: "10 Two of one name",
  args: {
    items: [
      { ...raft, row: { ...raft.row, meta: `${FACTS} \u00b7 1 of 2` } },
      {
        ...raft,
        row: {
          ...raft.row,
          meta: "Image \u00b7 1.1 MB \u00b7 2048 \u00d7 1536 \u00b7 2 of 2",
          preview: large(sideways(3)),
        },
        picture: sideways(3),
      },
    ],
  },
  play: async () => {
    const names = rows().map((row) => row.getAttribute("aria-label"));
    await expect(new Set(names).size).toBe(2);
    await expect(names[1]).toContain("2 of 2");
  },
});

/** In the order they were sent. What is known of a reading stays as it was: a preview is no reading. */
export const Mixed = meta.story({
  name: "11 Mixed with files",
  args: {
    items: [
      raft,
      {
        row: {
          kind: "doc",
          label: "ithaca-harbour-notes.pdf",
          meta: "PDF \u00b7 380 KB \u00b7 partly read p. 1\u20133",
          tone: "amber",
        },
      },
      {
        row: {
          kind: "doc",
          label: "crew-list.txt",
          meta: "Text \u00b7 2 KB \u00b7 sent",
          tone: "neutral",
        },
      },
      {
        row: {
          kind: "image",
          label: "sail-sketch.heic",
          meta: ["Image \u00b7 3.0 MB", "preview not available"],
          preview: { large: true, state: "failed" },
        },
        original: true,
      },
    ],
  },
  play: async () => {
    await expect(rows().map((row) => row.querySelector("b")!.textContent)).toEqual([
      RAFT,
      "ithaca-harbour-notes.pdf",
      "crew-list.txt",
      "sail-sketch.heic",
    ]);
    await expect(rows()[0]!.textContent).not.toMatch(/\bread\b/);
    await expect(rows()[1]!.textContent).toContain("partly read p. 1\u20133");
  },
});
export const MixedDesktop = Mixed.extend({ name: "11 Mixed, desktop", ...desktop });

const LONG = "the-raft-odysseus-built-on-ogygia-before-the-storm-off-the-coast-of-the-phaeacians.jpg";
const long: Item = { ...raft, row: { ...raft.row, label: LONG } };

/** The whole name shows, in the row and in the viewer. */
export const LongName = meta.story({
  name: "12 Long name",
  args: { items: [long] },
  play: async () => {
    const name = rows()[0]!.querySelector("b")!;
    await expect(name.scrollWidth).toBeLessThanOrEqual(name.clientWidth + 1);
    await expect(document.documentElement.scrollWidth).toBe(innerWidth);
    await userEvent.click(rows()[0]!);
    await waitFor(() => expect(dialog()).toBeTruthy());
    await expect(within(dialog()!).getByText(LONG)).toBeTruthy();
    await expect(button("Download original").getBoundingClientRect().right).toBeLessThanOrEqual(
      innerWidth,
    );
  },
});

/** Text at 200%: the picture keeps its size and nothing is cut. */
export const LargeText = meta.story({
  name: "13 Text at 200%",
  args: { items: [long, ...[raft]], largeText: true },
  play: async () => {
    await expect(thumb().getBoundingClientRect().width).toBe(64);
    for (const line of document.querySelectorAll<HTMLElement>("[data-kit-attachment-row] b"))
      await expect(line.scrollWidth).toBeLessThanOrEqual(line.clientWidth + 1);
    await expect(document.documentElement.scrollWidth).toBe(innerWidth);
  },
});
export const LargeTextDesktop = meta.story({
  name: "13 Text at 200%, desktop",
  args: { items: [long, raft], largeText: true, width: 1280 },
  globals: viewportAt(1280),
});
