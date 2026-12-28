import preview from "#.storybook/preview";
import { useState } from "react";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";

import {
  PhotoCapture,
  type PhotoCaptureCamera,
  type PhotoCaptureProps,
} from "../../src/photos/PhotoCapture.js";
import { viewportAt } from "../_viewports.js";
import { consumerViewport } from "../conversation/_consumer-parity.js";
import { upright } from "./_harbour.js";

type SceneProps = Omit<PhotoCaptureProps, "open" | "picture"> & { width: number };

/** The screen opens on load; taking a photo adds one, and closing gives focus back. */
function Scene({ width: _width, ...p }: SceneProps) {
  const [open, setOpen] = useState(true);
  const [taken, setTaken] = useState(0);
  const [torch, setTorch] = useState(p.torch);
  const number = (p.last?.number ?? 0) + taken;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Camera
      </button>
      <PhotoCapture
        {...p}
        open={open}
        picture={<img src={upright(p.count + 3)} alt="" />}
        count={p.count + taken}
        last={number ? { number, src: upright(number) } : undefined}
        torch={torch}
        onTorch={(on) => {
          p.onTorch?.(on);
          setTorch(on);
        }}
        onShutter={() => {
          const took = p.onShutter();
          if (took) setTaken((n) => n + 1);
          return took;
        }}
        onFinish={() => {
          p.onFinish();
          setOpen(false);
        }}
        onClose={(reason) => {
          p.onClose(reason);
          setOpen(false);
        }}
      />
    </>
  );
}

/**
 * The capture screen in every state of the approved table (#6580 §6). It is
 * dark in both themes. Announcements, focus on a change of state, and the
 * layouts at 320 × 568, 390 × 844 and 844 × 390 are proven in
 * `tests/visual/photo-capture.visual.tsx`.
 */
const meta = preview.meta({
  title: "Photos/Photo capture",
  component: Scene,
  parameters: { layout: "fullscreen" },
  beforeEach: consumerViewport,
  globals: viewportAt(390),
  args: {
    width: 390,
    camera: "ready" as PhotoCaptureCamera,
    count: 0,
    torch: false,
    onTorch: fn(),
    onShutter: fn(() => true),
    onFinish: fn(),
    onClose: fn(),
    onReview: fn(),
    onRetry: fn(),
    onStartCamera: fn(),
    onOpenCameraApp: fn(),
  },
  render: (args) => <Scene {...args} />,
});

/** The set most states are drawn with: photo `n` is the newest of `count`. */
const set = (count: number, n = count) => ({ count, last: { number: n } });

const screen = async () => {
  const dialog = await within(document.body).findByRole("dialog", { name: "Take photos" });
  const button = (name: string) => within(dialog).getByRole("button", { name });
  return {
    dialog,
    button,
    absent: (name: string) => expect(within(dialog).queryByRole("button", { name })).toBeNull(),
    says: (text: string) => expect(within(dialog).getByText(text)).toBeTruthy(),
    notice: () => dialog.querySelector("[data-photo-notice]")?.textContent ?? null,
  };
};
/** Leaves the story in the state it is named after. */
const reopen = async () =>
  userEvent.click(await within(document.body).findByRole("button", { name: "Camera" }));
const focused = (element: Element) => waitFor(() => expect(document.activeElement).toBe(element));

export const Ready = meta.story({
  name: "A1 Ready, no photos",
  play: async ({ args }) => {
    const { button, absent, says } = await screen();
    await says("No photos yet");
    await focused(button("Take photo"));
    await absent("Finish");
    await expect(button("Torch").getAttribute("aria-pressed")).toBe("false");
    await userEvent.click(button("Torch"));
    await expect(args.onTorch).toHaveBeenCalledWith(true);
    await expect(button("Torch").getAttribute("aria-pressed")).toBe("true");
    await userEvent.click(button("Torch"));
    await userEvent.click(button("Close"));
    await expect(args.onClose).toHaveBeenCalledTimes(1);
    await reopen();
  },
});

export const PhotoTaken = meta.story({
  args: { ...set(12), status: { state: "uploading", photos: 4 } },
  name: "A2 Photo taken",
  play: async ({ args }) => {
    const { dialog, button, says } = await screen();
    await focused(button("Take photo"));
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    await expect(args.onShutter, "one photo per press").toHaveBeenCalledTimes(2);
    await says("14 photos · 4 uploading");
    await expect(button("Review photos. Last: photo 14")).toBeTruthy();
    await waitFor(() => expect(within(dialog).getByText("Photo 14 taken")).toBeTruthy());
    await focused(button("Take photo"));
  },
});

export const Uploading = meta.story({
  args: { ...set(12), status: { state: "uploading", photos: 3 } },
  name: "A3 Uploading",
  play: async ({ args }) => {
    const { button, says } = await screen();
    await says("12 photos · 3 uploading");
    await userEvent.click(button("Review photos. Last: photo 12"));
    await expect(args.onReview).toHaveBeenCalledTimes(1);
    await userEvent.click(button("Finish"));
    await expect(args.onFinish).toHaveBeenCalledTimes(1);
    await reopen();
  },
});

export const AllStored = meta.story({
  args: { ...set(12), status: { state: "stored" }, torch: true },
  name: "A4 All stored, torch on",
  play: async () => (await screen()).says("12 photos · all stored"),
});

export const OnePhoto = meta.story({
  args: { ...set(1), status: { state: "stored" } },
  name: "A4 One photo",
  play: async () => (await screen()).says("1 photo · all stored"),
});

export const Offline = meta.story({
  args: { ...set(17), status: { state: "offline", photos: 5 } },
  name: "A5 Offline",
  play: async () => {
    const { says, notice } = await screen();
    await says("17 photos · 5 waiting for connection");
    await expect(notice(), "the status line says it, not a notice").toBeNull();
  },
});

export const OutcomeUnknown = meta.story({
  args: { ...set(17), status: { state: "checking", photos: 1 } },
  name: "A6 Upload outcome unknown",
  play: async () => (await screen()).says("17 photos · checking 1"),
});

export const UploadFailed = meta.story({
  args: {
    ...set(17),
    status: { state: "not-uploaded", photos: 1 },
    failures: [{ number: 9, reason: "not-uploaded" }],
  },
  name: "A7 Upload failed",
  play: async ({ args }) => {
    const { button, says } = await screen();
    await says("17 photos · 1 not uploaded");
    await says("Photo 9 didn't upload.");
    await userEvent.click(button("Retry"));
    await expect(args.onRetry).toHaveBeenCalledTimes(1);
  },
});

export const SeveralFailed = meta.story({
  args: {
    ...set(17),
    status: { state: "not-uploaded", photos: 3 },
    failures: [9, 11, 12].map((number) => ({ number, reason: "not-uploaded" as const })),
  },
  name: "A7 Several uploads failed",
  play: async () => {
    const { button, says } = await screen();
    await says("3 photos didn't upload.");
    await expect(button("Retry")).toBeTruthy();
  },
});

export const Refused = meta.story({
  args: {
    ...set(17),
    status: { state: "not-stored", photos: 1 },
    failures: [{ number: 9, reason: "not-stored" }],
  },
  name: "A7 Refused for another reason",
  play: async () => {
    const { absent, says } = await screen();
    await says("17 photos · 1 not stored");
    await says("Photo 9 wasn't stored.");
    await absent("Retry");
  },
});

export const ProcessingFailed = meta.story({
  args: {
    ...set(8),
    status: { state: "stored" },
    failures: [{ number: 9, reason: "not-processed" }],
  },
  name: "A8 Processing failed",
  play: async () => {
    const { absent, says } = await screen();
    await says("Photo 9 didn't work. Take it again.");
    await absent("Retry");
  },
});

export const CatchingUp = meta.story({
  args: { ...set(18), status: { state: "uploading", photos: 6 }, catchingUp: true },
  name: "A9 Catching up",
  play: async ({ args }) => {
    const { button, says } = await screen();
    await says("Your phone is catching up. One moment.");
    await focused(button("Take photo"));
    await userEvent.click(button("Take photo"));
    await expect(args.onShutter, "a press is handed on to be queued").toHaveBeenCalledTimes(1);
  },
});

export const SpaceLow = meta.story({
  args: { ...set(298, 301), status: { state: "stored" }, roomFor: 14 },
  name: "A10 Space low",
  play: async () => (await screen()).says("Room for about 14 more photos."),
});

export const SpaceForOne = meta.story({
  args: { ...set(311, 314), status: { state: "stored" }, roomFor: 1 },
  name: "A10 Space for one more",
  play: async () => (await screen()).says("Room for about 1 more photo."),
});

export const SetFull = meta.story({
  args: { ...set(312, 315), status: { state: "stored" }, full: true, roomFor: 0 },
  name: "A11 Set full",
  play: async ({ args }) => {
    const { button, says } = await screen();
    await says("These photos have reached 150 MB, the most one set can hold.");
    await expect(button("Take photo").getAttribute("aria-disabled")).toBe("true");
    await userEvent.click(button("Take photo"));
    await expect(args.onShutter).not.toHaveBeenCalled();
    await expect(button("Review photos. Last: photo 315")).toBeTruthy();
    await expect(button("Finish")).toBeTruthy();
  },
});

export const HostFull = meta.story({
  args: {
    ...set(31),
    status: { state: "not-stored", photos: 1 },
    failures: [{ number: 31, reason: "host-full" }],
  },
  name: "A12 Host full",
  play: async ({ args }) => {
    const { button, says } = await screen();
    await says("31 photos · 1 not stored");
    await says("Photo 31 wasn't stored. This host's attachment space is full.");
    await expect(button("Take photo").getAttribute("aria-disabled")).toBe("true");
    await userEvent.click(button("Retry"));
    await expect(args.onRetry).toHaveBeenCalledTimes(1);
  },
});

export const Starting = meta.story({
  args: { camera: "starting" },
  name: "A13 Starting the camera",
  play: async () => {
    const { button, absent, says } = await screen();
    await says("Starting the camera");
    await says("If your phone asks, allow the camera.");
    await absent("Take photo");
    await focused(button("Close"));
  },
});

export const Blocked = meta.story({
  args: { camera: "blocked" },
  name: "A14 Access blocked",
  play: async ({ args }) => {
    const { button, says } = await screen();
    await says("Camera access is blocked");
    await says(
      "Take a photo with your phone's camera app instead. To take many in a row, allow the camera for this app in your browser's settings.",
    );
    await focused(button("Open camera app"));
    await userEvent.keyboard("{Enter}");
    await expect(args.onOpenCameraApp).toHaveBeenCalledTimes(1);
    await userEvent.click(button("Try again"));
    await expect(args.onStartCamera).toHaveBeenCalledTimes(1);
  },
});

export const NoCamera = meta.story({
  args: { camera: "missing" },
  name: "A15 No camera",
  play: async () => {
    const { button, says } = await screen();
    await says("No camera found");
    await says("The browser found no camera on this device.");
    await focused(button("Open camera app"));
    await expect(button("Try again")).toBeTruthy();
  },
});

export const InUse = meta.story({
  args: { camera: "busy" },
  name: "A16 Camera in use",
  play: async () => {
    const { button, says } = await screen();
    await says("The camera is in use");
    await says("Another app is using it. Close that app, then try again.");
    await focused(button("Try again"));
    await expect(button("Open camera app")).toBeTruthy();
  },
});

export const Stopped = meta.story({
  args: { ...set(12), camera: "stopped", status: { state: "offline", photos: 2 } },
  name: "A17 Stopped by the phone",
  play: async ({ args }) => {
    const { button, says } = await screen();
    await says("The camera was paused");
    await says("Your phone stopped it. Your 12 photos are still here.");
    await says("12 photos · 2 waiting for connection");
    await focused(button("Continue"));
    await expect(button("Review photos. Last: photo 12")).toBeTruthy();
    await expect(button("Finish")).toBeTruthy();
    await userEvent.keyboard("{Enter}");
    await expect(args.onStartCamera).toHaveBeenCalledTimes(1);
  },
});

export const StoppedWithoutPhotos = meta.story({
  args: { camera: "stopped" },
  name: "A17 Stopped, no photos",
  play: async () => (await screen()).says("Your phone stopped it."),
});

export const SmallPhone = meta.story({
  globals: viewportAt(320),
  args: {
    width: 320,
    ...set(17),
    status: { state: "not-uploaded", photos: 1 },
    failures: [{ number: 9, reason: "not-uploaded" }],
  },
  name: "320 px with a notice",
});
