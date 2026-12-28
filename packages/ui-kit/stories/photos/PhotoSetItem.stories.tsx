import preview from "#.storybook/preview";
import { useState } from "react";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";

import { AttachmentRow } from "../../src/conversation/AttachmentRow.js";
import { PhotoSetItem, type PhotoSetItemProps } from "../../src/photos/PhotoSetItem.js";
import { photoCount } from "../../src/photos/photo-set.js";
import { viewportAt } from "../_viewports.js";
import { consumerViewport } from "../conversation/_consumer-parity.js";
import { upright } from "./_harbour.js";

type SceneProps = PhotoSetItemProps & { width: number };

function Scene({ width: _width, ...p }: SceneProps) {
  const [removed, setRemoved] = useState(false);
  return (
    <main style={{ padding: 16 }}>
      {removed ? null : (
        <PhotoSetItem
          {...p}
          onRemove={() => {
            p.onRemove();
            setRemoved(true);
          }}
        />
      )}
    </main>
  );
}

/** The set in the message (#6580 §4), and the sent row that `AttachmentRow` draws (§5). */
const meta = preview.meta({
  title: "Photos/Photo set in the message",
  component: Scene,
  parameters: { layout: "fullscreen" },
  beforeEach: consumerViewport,
  globals: viewportAt(390),
  args: {
    width: 390,
    count: 12,
    size: "5.0 MB",
    preview: upright(1),
    onOpen: fn(),
    onRemove: fn(),
    onRetry: fn(),
    onTakeMore: fn(),
  },
  render: (args) => <Scene {...args} />,
});

const canvas = () => within(document.body);
const says = (text: string) => expect(canvas().getByText(text)).toBeTruthy();
const button = (name: string) => canvas().getByRole("button", { name });

export const Uploading = meta.story({
  args: { status: { state: "uploading", photos: 3 }, added: 12 },
  name: "C1 Uploading, after Finish",
  play: async ({ args }) => {
    await says("12 photos");
    await says("5.0 MB · 3 uploading…");
    await waitFor(() => says("12 photos added. 3 still uploading."));
    await userEvent.click(button("Open 12 photos"));
    await expect(args.onOpen).toHaveBeenCalledTimes(1);
  },
});

export const Offline = meta.story({
  args: { status: { state: "offline", photos: 5 } },
  name: "C1 Offline",
  play: async () => says("5.0 MB · 5 waiting for connection"),
});

export const Stored = meta.story({
  name: "C2 Stored",
  play: async () => says("5.0 MB"),
});

export const OnePhoto = meta.story({
  args: { count: 1, size: "412 KB" },
  name: "C2 One photo",
  play: async ({ args }) => {
    await says("1 photo");
    await expect(document.querySelector("[data-stack]"), "one photo has no edges").toBeNull();
    await userEvent.click(button("Remove 1 photo"));
    await expect(args.onRemove, "removed without a question").toHaveBeenCalledTimes(1);
  },
});

export const Failed = meta.story({
  args: { count: 200, size: "84 MB", failures: [{ number: 9, reason: "not-uploaded" }] },
  name: "C3 One failed",
  play: async ({ args }) => {
    await says("200 photos");
    await says("Photo 9 didn't upload");
    await userEvent.click(button("Retry"));
    await expect(args.onRetry).toHaveBeenCalledTimes(1);
  },
});

export const LostPhoto = meta.story({
  args: { lost: [13] },
  name: "C4 After a reload with a lost photo",
  play: async ({ args }) => {
    await says("The page closed before photo 13 was stored. Take it again if you need it.");
    await userEvent.click(button("Take more"));
    await expect(args.onTakeMore).toHaveBeenCalledTimes(1);
  },
});

export const LostPhotos = meta.story({
  args: { lost: [13, 14, 15] },
  name: "C4 Several lost photos",
  play: async () =>
    says("The page closed before photos 13 to 15 were stored. Take them again if you need them."),
});

export const Preparing = meta.story({
  args: { status: { state: "preparing" } },
  name: "C5 Preparing the overview",
  play: async () => says("5.0 MB · preparing overview…"),
});

export const RemoveAsked = meta.story({
  name: "C6 Remove asked",
  play: async ({ args }) => {
    await userEvent.click(button("Remove 12 photos"));
    const question = await canvas().findByRole("alertdialog", { name: "Remove 12 photos?" });
    await expect(within(question).getByText("This can't be undone.")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(button("Keep")));
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(document.activeElement).toBe(button("Remove 12 photos")));
    await expect(args.onRemove).not.toHaveBeenCalled();
    await userEvent.click(button("Remove 12 photos"));
    await userEvent.click(button("Remove"));
    await expect(args.onRemove).toHaveBeenCalledTimes(1);
  },
});

export const RemoveQuestion = meta.story({
  name: "C6 The question",
  play: async () => {
    await userEvent.click(button("Remove 12 photos"));
    await canvas().findByRole("alertdialog", { name: "Remove 12 photos?" });
  },
});

export const EverySize = meta.story({
  name: "One height for 5, 40 and 200 photos",
  render: (args) => (
    <main style={{ padding: 16, display: "grid", gap: 12 }}>
      {[5, 40, 200].map((count) => (
        <PhotoSetItem key={count} {...args} count={count} />
      ))}
    </main>
  ),
  play: async () => {
    const items = [...document.querySelectorAll("[data-photo-set-item]")];
    const heights = new Set(items.map((item) => item.getBoundingClientRect().height));
    await expect(items).toHaveLength(3);
    await expect([...heights], "one height").toHaveLength(1);
  },
});

const sent = (count: number, meta: string, onClick?: () => void) => (
  <main style={{ padding: 16 }}>
    <AttachmentRow
      kind="image"
      label={photoCount(count)}
      meta={meta}
      preview={{ src: onClick && upright(1), stack: count > 1 }}
      actionIcon={onClick ? undefined : ""}
      onClick={onClick}
    />
  </main>
);

export const SentSet = meta.story({
  args: { count: 29, size: "14.2 MB" },
  name: "D1 Sent set",
  render: (args) => sent(args.count, args.size, args.onOpen),
  play: async ({ args }) => {
    await userEvent.click(button("29 photos, 14.2 MB"));
    await expect(args.onOpen).toHaveBeenCalledTimes(1);
  },
});

export const SentOnePhoto = meta.story({
  args: { count: 1, size: "412 KB" },
  name: "D1 Sent set of one photo",
  render: (args) => sent(args.count, args.size, args.onOpen),
  play: async () => {
    await expect(button("1 photo, 412 KB")).toBeTruthy();
    await expect(document.querySelector("[data-stack]")).toBeNull();
  },
});

export const SentGone = meta.story({
  args: { count: 29 },
  name: "D5 Set gone from the host",
  render: (args) => sent(args.count, "No longer stored on this host"),
  play: async () => {
    await says("29 photos");
    await says("No longer stored on this host");
    await expect(canvas().queryByRole("button"), "nothing to open").toBeNull();
  },
});
