import preview from "#.storybook/preview";
import { useState } from "react";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";

import { PhotoCapture } from "../../src/photos/PhotoCapture.js";
import {
  PhotoSetViewer,
  type ReviewPhoto,
  type SentPhoto,
} from "../../src/photos/PhotoSetViewer.js";
import { viewportAt } from "../_viewports.js";
import { consumerViewport } from "../conversation/_consumer-parity.js";
import { numbers, photosOf, upright } from "./_harbour.js";

interface SceneProps {
  width: number;
  mode: "review" | "sent";
  photos: (ReviewPhoto & SentPhoto)[];
  selected: number;
  from: "camera" | "message";
  /** Draws the capture screen behind the review. */
  camera?: boolean;
  onClose: (reason: string) => void;
  onCamera: () => void;
  onDelete: (number: number) => void;
  onRetry: (number: number) => void;
  onReload: (number: number) => void;
}

/** A small owner of the set: it shows and deletes what the viewer asks for. */
function Scene(p: SceneProps) {
  const [open, setOpen] = useState(true);
  const [photos, setPhotos] = useState(p.photos);
  const [selected, setSelected] = useState(p.selected);
  const newest = photos.at(-1);
  const shared = {
    open,
    selected,
    onSelect: setSelected,
    onClose: (reason: string) => {
      p.onClose(reason);
      setOpen(false);
    },
  };
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open {photos.length} photos
      </button>
      {p.camera ? (
        <PhotoCapture
          open
          camera="ready"
          picture={<img src={upright(3)} alt="" />}
          count={photos.length}
          last={newest && { number: newest.number, src: newest.thumb }}
          onShutter={() => true}
          onFinish={() => {}}
          onClose={() => {}}
          onReview={() => setOpen(true)}
          onRetry={() => {}}
          onStartCamera={() => {}}
          onOpenCameraApp={() => {}}
        />
      ) : null}
      {p.mode === "review" ? (
        <PhotoSetViewer
          {...shared}
          mode="review"
          photos={photos}
          from={p.from}
          onCamera={() => {
            p.onCamera();
            setOpen(false);
          }}
          onDelete={(number) => {
            p.onDelete(number);
            setPhotos((all) => all.filter((photo) => photo.number !== number));
          }}
          onRetry={p.onRetry}
        />
      ) : (
        <PhotoSetViewer
          {...shared}
          mode="sent"
          photos={photos}
          size="14.2 MB"
          onReload={p.onReload}
        />
      )}
    </>
  );
}

/**
 * One viewer for the review of an unsent set and for a sent set (#6580 §2 and
 * §5). It is dark in both themes. Gestures, the number of mounted photos and
 * the three design sizes are proven in `tests/visual/photo-set.visual.tsx`.
 */
const meta = preview.meta({
  title: "Photos/Photo set viewer",
  component: Scene,
  parameters: { layout: "fullscreen" },
  beforeEach: consumerViewport,
  globals: viewportAt(390),
  args: {
    width: 390,
    mode: "review" as SceneProps["mode"],
    photos: photosOf(numbers(1, 12, 7)),
    selected: 12,
    from: "camera" as SceneProps["from"],
    onClose: fn(),
    onCamera: fn(),
    onDelete: fn(),
    onRetry: fn(),
    onReload: fn(),
  },
  render: (args) => <Scene {...args} />,
});

const viewer = async (name: string) => {
  const dialog = await within(document.body).findByRole("dialog", { name });
  return {
    dialog,
    button: (label: string) => within(dialog).getByRole("button", { name: label }),
    /** The strip mounts a thumbnail only once it has its size and has centred the selected one. */
    thumb: (label: string) => within(dialog).findByRole("radio", { name: label }),
    says: (text: string) => expect(within(dialog).getByText(text)).toBeTruthy(),
  };
};
const focused = (label: string) =>
  waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe(label));

/** Leaves the story in the state it is named after. */
const reopen = async (count: number) =>
  userEvent.click(
    await within(document.body).findByRole("button", { name: `Open ${count} photos` }),
  );

export const Review = meta.story({
  name: "B1 Review",
  play: async ({ args }) => {
    const { dialog, button, says } = await viewer("Photo 12");
    await says("11 photos · stored");
    await expect(within(dialog).getByRole("radiogroup", { name: "Photos" })).toBeTruthy();
    await focused("Photo 12");
    // The gap stays: the photo before 8 is 6.
    await userEvent.keyboard("{Home}{End}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
    await focused("Photo 6");
    await viewer("Photo 6");
    await userEvent.keyboard("{Delete}{Backspace}");
    await expect(args.onDelete, "a key alone deletes nothing").not.toHaveBeenCalled();
    await userEvent.click(button("Back to camera"));
    await expect(args.onCamera).toHaveBeenCalledTimes(1);
    await reopen(11);
  },
});

export const ReviewFromMessage = meta.story({
  args: { from: "message" },
  name: "B1 Review from the message",
  play: async ({ args }) => {
    const { button } = await viewer("Photo 12");
    await expect(button("Take more")).toBeTruthy();
    await focused("Photo 12");
    await userEvent.keyboard("{Escape}");
    await expect(args.onClose).toHaveBeenCalledTimes(1);
    await reopen(11);
  },
});

export const ReviewFailed = meta.story({
  args: {
    selected: 9,
    photos: photosOf(numbers(1, 12, 7)).map((photo) =>
      photo.number === 9 ? { ...photo, state: "not-uploaded" as const } : photo,
    ),
  },
  name: "B2 Review of a failed photo",
  play: async ({ args }) => {
    const { dialog, button, says } = await viewer("Photo 9");
    await says("11 photos · not uploaded");
    await says("Photo 9 didn't upload.");
    await expect(
      dialog
        .getAttribute("aria-describedby")!
        .split(" ")
        .map((id) => document.getElementById(id)?.textContent),
      "the notice is part of the dialog text",
    ).toEqual(["11 photos · not uploaded", "Photo 9 didn't upload."]);
    await focused("Photo 9, not uploaded");
    await userEvent.click(button("Retry"));
    await expect(args.onRetry).toHaveBeenCalledWith(9);
  },
});

export const Deleted = meta.story({
  args: { selected: 11 },
  name: "B3 Photo deleted",
  play: async ({ args }) => {
    const { button } = await viewer("Photo 11");
    await userEvent.click(button("Delete photo 11"));
    await expect(args.onDelete).toHaveBeenCalledWith(11);
    // The next photo takes its place, and the one before it at the end.
    await (await viewer("Photo 12")).says("Photo 11 deleted. 10 photos left.");
    await focused("Photo 12");
    await userEvent.click(button("Delete photo 12"));
    await (await viewer("Photo 10")).says("Photo 12 deleted. 9 photos left.");
    await focused("Photo 10");
  },
});

export const OnlyPhotoDeleted = meta.story({
  args: { photos: photosOf([12]), camera: true },
  name: "B3 The only photo deleted",
  play: async ({ args }) => {
    const { button } = await viewer("Photo 12");
    await userEvent.click(button("Delete photo 12"));
    await expect(args.onDelete).toHaveBeenCalledWith(12);
    // The review closes with its last photo, so the camera says it.
    const { says } = await viewer("Take photos");
    await waitFor(() => says("Photo 12 deleted. No photos left."));
    await focused("Take photo");
    await says("No photos yet");
  },
});

export const Sent = meta.story({
  args: { mode: "sent", photos: photosOf(numbers(1, 30, 7)) },
  name: "D2 Sent viewer",
  play: async () => {
    const { dialog, button, says } = await viewer("Photo 12");
    await says("29 photos · 14.2 MB");
    // The number field is not focused, so no phone keyboard opens.
    await focused("Photo 12");
    await userEvent.click(button("Next photo"));
    await viewer("Photo 13");
    await userEvent.click(button("Previous photo"));
    const field = within(dialog).getByRole("textbox", { name: "Go to photo number" });
    await userEvent.clear(field);
    await userEvent.type(field, "28{Enter}");
    await viewer("Photo 28");
    await focused("Photo 28");
  },
});

export const DeletedNumber = meta.story({
  args: { mode: "sent", photos: photosOf(numbers(1, 30, 7)), selected: 6 },
  name: "D3 Deleted number asked for",
  play: async () => {
    const { dialog, button } = await viewer("Photo 6");
    const field = within(dialog).getByRole("textbox", { name: "Go to photo number" });
    const notice = () => dialog.querySelector("[data-photo-notice]")?.textContent ?? null;
    await userEvent.clear(field);
    await userEvent.type(field, "7{Enter}");
    await waitFor(() => expect(notice()).toBe("Photo 7 was deleted before sending."));
    await expect(
      within(dialog)
        .getAllByRole("alert")
        .map((region) => region.textContent)
        .filter(Boolean),
      "announced once",
    ).toEqual(["Photo 7 was deleted before sending."]);
    await expect(document.activeElement).toBe(field);
    await userEvent.clear(field);
    await userEvent.type(field, "40{Enter}");
    await waitFor(() => expect(notice()).toBe("There is no photo 40."));
    await userEvent.click(button("Next photo"));
    await viewer("Photo 8");
    await expect(notice(), "the next photo takes the notice along").toBeNull();
    await userEvent.clear(field);
    await userEvent.type(field, "7{Enter}");
    await waitFor(() => expect(notice()).toBe("Photo 7 was deleted before sending."));
  },
});

export const Missing = meta.story({
  args: {
    mode: "sent",
    photos: photosOf(numbers(1, 30, 7)).map((photo) =>
      photo.number === 12 ? { ...photo, missing: true } : photo,
    ),
  },
  name: "D4 Photo missing on the host",
  play: async ({ args }) => {
    const { button, says } = await viewer("Photo 12");
    await says("Photo 12 can't be shown");
    await says("The host doesn't have this photo any more. The other photos are still here.");
    await waitFor(() => expect(document.activeElement).toBe(button("Try again")));
    await userEvent.click(button("Try again"));
    await expect(args.onReload).toHaveBeenCalledWith(12);
  },
});

export const NotLoaded = meta.story({
  args: {
    mode: "sent",
    photos: photosOf(numbers(1, 30, 7)).map((photo) =>
      photo.number === 12 || photo.number === 14 ? { ...photo, failed: true } : photo,
    ),
  },
  name: "D4 Photo not loaded",
  play: async ({ args }) => {
    const { button, thumb, says } = await viewer("Photo 12");
    await says("Photo 12 couldn't be loaded");
    await says("Check the connection, then try again. The other photos are still here.");
    for (const [label, lost] of [
      ["Photo 12", true],
      ["Photo 13", false],
      ["Photo 14", true],
    ] as const) {
      const photo = await thumb(label);
      await expect(Boolean(photo.querySelector(".bk-photo-lost")), `${label}: the mark`).toBe(lost);
      await expect(Boolean(photo.querySelector("img")), `${label}: a picture`).toBe(!lost);
      await expect(photo.getAttribute("aria-description"), `${label}: what is read out`).toBe(
        lost ? "Picture not loaded" : null,
      );
      await expect(photo.textContent, `${label}: its number`).toBe(label.slice("Photo ".length));
    }
    await waitFor(() => expect(document.activeElement).toBe(button("Try again")));
    await userEvent.click(button("Try again"));
    await expect(args.onReload).toHaveBeenCalledWith(12);
  },
});

export const SmallPhone = meta.story({
  globals: viewportAt(320),
  args: { width: 320, mode: "sent", photos: photosOf(numbers(1, 30, 7)) },
  name: "320 px sent viewer",
});
