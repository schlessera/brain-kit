/// <reference types="@vitest/browser/matchers" />
/**
 * The photo set viewer, its strip and the set in the message in a real browser
 * (#6583, design on #6580): how much of a set of 200 photos is mounted, where
 * focus goes, what is said, and swipe, double tap and pinch by touch. The
 * touch targets, the safe areas and the wording are proven in
 * `photo-targets.visual.tsx` and in the stories.
 */
import { useLayoutEffect, useState } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { commands, userEvent } from "vitest/browser";

import { AttachmentRow } from "../../src/conversation/AttachmentRow.js";
import { PhotoCapture } from "../../src/photos/PhotoCapture.js";
import { PhotoSetItem, type PhotoSetItemProps } from "../../src/photos/PhotoSetItem.js";
import {
  PhotoSetViewer,
  type PhotoSetReviewProps,
  type PhotoSetSentProps,
  type ReviewPhoto,
} from "../../src/photos/PhotoSetViewer.js";
import { numbers, photosOf, sideways, upright } from "../../stories/photos/_harbour.js";
import {
  atSize,
  baseline,
  draw,
  focusedName,
  frame,
  heard,
  inRegions,
  installPhotoScene,
  named,
} from "./photo-harness.js";

installPhotoScene();

const nothing = () => {};
const TWO_HUNDRED = photosOf(numbers(1, 200));

/** Follows the selection, as an app does. */
function Sent(p: Partial<PhotoSetSentProps> & { start?: number }) {
  const [selected, setSelected] = useState(p.start ?? 12);
  return (
    <PhotoSetViewer
      open
      mode="sent"
      photos={photosOf(numbers(1, 30, 7))}
      size="14.2 MB"
      onClose={nothing}
      onReload={nothing}
      {...p}
      selected={selected}
      onSelect={setSelected}
    />
  );
}
function Review(
  p: Partial<PhotoSetReviewProps> & { photos: readonly ReviewPhoto[]; start: number },
) {
  const [selected, setSelected] = useState(p.start);
  const [photos, setPhotos] = useState(p.photos);
  return (
    <PhotoSetViewer
      open
      mode="review"
      from="camera"
      onClose={nothing}
      onCamera={nothing}
      onRetry={nothing}
      {...p}
      photos={photos}
      onDelete={(number) => setPhotos((all) => all.filter((photo) => photo.number !== number))}
      selected={selected}
      onSelect={setSelected}
    />
  );
}

/** A sent set of 29 in which these photos did not load. */
const notLoaded = (...failed: number[]) =>
  photosOf(numbers(1, 30, 7)).map((p) => (failed.includes(p.number) ? { ...p, failed: true } : p));

const strip = () => document.querySelector<HTMLElement>(".bk-photo-strip")!;
const stage = () => document.querySelector<HTMLElement>(".bk-photo-stage")!;
const mounted = () => ({
  photos: [...stage().querySelectorAll("img")].map((img) => img.alt),
  thumbs: [...strip().querySelectorAll("button")].map((b) => Number(b.textContent)),
});
const title = () => document.querySelector(".bk-capture-title h2")!.textContent;
const inView = (el: Element) => {
  const box = el.getBoundingClientRect();
  const view = strip().getBoundingClientRect();
  return (
    box.left >= view.left &&
    box.right <= view.right &&
    box.top >= view.top &&
    box.bottom <= view.bottom
  );
};

describe("a set of 200 photos", () => {
  /** Every thumbnail that fits the widest strip here, and two lines on each side of it. */
  const MOST = { "320": 11, "390": 12, land: 36 } as const;
  for (const size of ["320", "390", "land"] as const)
    test(`mounts only the photos near the visible one, ${size}`, async () => {
      await atSize(size);
      draw(<Sent photos={TWO_HUNDRED} start={100} />);
      await expect.poll(() => inView(named("Photo 100"))).toBe(true);
      await expect.poll(() => mounted().thumbs.length).toBeGreaterThan(4);
      const middle = mounted();
      expect(middle.photos).toEqual(["Photo 99", "Photo 100", "Photo 101"]);
      expect(middle.thumbs).toContain(100);
      expect(middle.thumbs.length).toBeLessThanOrEqual(MOST[size]);

      // Scrolled away by hand, the strip mounts what is there and keeps its tab stop.
      strip().scrollTo({ left: 0, top: 0, behavior: "instant" });
      await expect.poll(() => mounted().thumbs[0]).toBe(1);
      const away = mounted();
      expect(away.thumbs.at(-1), "the selected photo stays").toBe(100);
      expect(away.thumbs.length).toBeLessThanOrEqual(MOST[size] + 1);
      expect(away.photos).toEqual(middle.photos);

      named("Photo 100").focus();
      await userEvent.keyboard("{End}");
      await expect.poll(title).toBe("Photo 200");
      await expect.poll(() => inView(named("Photo 200"))).toBe(true);
      expect(mounted().photos).toEqual(["Photo 199", "Photo 200"]);
      expect(mounted().thumbs.length).toBeLessThanOrEqual(MOST[size]);
      expect(strip().querySelectorAll("[tabindex='0']"), "one tab stop").toHaveLength(1);
    });

  test("is one item in the message, with as many elements as a set of 5", () => {
    const item = (count: number) => {
      draw(
        <PhotoSetItem
          count={count}
          size="84 MB"
          preview={upright(1)}
          onOpen={nothing}
          onRemove={nothing}
          onRetry={nothing}
          onTakeMore={nothing}
        />,
      );
      return {
        items: document.querySelectorAll("[data-photo-set-item]").length,
        elements: document.querySelectorAll("[data-photo-set-item] *").length,
        pictures: document.querySelectorAll("[data-photo-set-item] img").length,
      };
    };
    const small = item(5);
    expect(item(200)).toEqual(small);
    expect(small).toMatchObject({ items: 1, pictures: 1 });
  });
});

describe("viewer: focus and speech", () => {
  test("the strip is one tab stop between the picture and the actions", async () => {
    draw(<Review photos={photosOf(numbers(1, 12, 7))} start={12} />);
    const order = [focusedName()];
    for (let i = 0; i < 4; i += 1) {
      await userEvent.keyboard("{Tab}");
      order.push(focusedName());
    }
    expect(order).toEqual(["Photo 12", "Delete photo 12", "Back to camera", "Close", "Photo 12"]);
  });

  test("a changed photo is said once: by its thumbnail, or by the viewer", async () => {
    draw(<Sent />);
    await userEvent.keyboard("{ArrowRight}");
    await expect.poll(focusedName).toBe("Photo 13");
    expect(heard, "the focused thumbnail says its own name").toEqual([]);
    named("Next photo").focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => heard).toEqual(["status: Photo 14"]);
    expect(focusedName()).toBe("Next photo");
  });

  test("Next and Previous skip the gap and stop at the ends, where they keep focus", async () => {
    draw(<Sent start={6} />);
    named("Next photo").focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(title).toBe("Photo 8");
    named("Photo 8").focus();
    await userEvent.keyboard("{End}");
    await expect.poll(title).toBe("Photo 30");
    named("Next photo").focus();
    await userEvent.keyboard("{Enter}");
    expect(title()).toBe("Photo 30");
    expect(focusedName()).toBe("Next photo");
  });

  test("Delete by key says what is left, and the thumbnail that takes its place has focus", async () => {
    draw(<Review photos={photosOf(numbers(1, 12, 7))} start={6} />);
    named("Delete photo 6").focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(focusedName).toBe("Photo 8");
    await expect.poll(() => heard).toEqual(["status: Photo 6 deleted. 10 photos left."]);
  });

  test("a photo that fails during the review is said once", async () => {
    const photos: ReviewPhoto[] = photosOf([1, 2, 3]);
    const at = (list: ReviewPhoto[], open = true) => (
      <PhotoSetViewer
        open={open}
        mode="review"
        from="camera"
        photos={list}
        selected={3}
        onSelect={nothing}
        onClose={nothing}
        onCamera={nothing}
        onRetry={nothing}
        onDelete={nothing}
      />
    );
    draw(at(photos));
    const failed = photos.map((p) =>
      p.number === 2 ? { ...p, state: "not-uploaded" as const } : p,
    );
    draw(at(failed));
    draw(at([...failed]));
    await expect.poll(() => heard).toEqual(["alert: Photo 2 didn't upload."]);
    expect(document.querySelector("[data-photo-notice]"), "photo 3 has none").toBeNull();
    expect(named("Photo 2, not uploaded")).toBeTruthy();
    draw(at(failed, false));
    draw(at(failed));
    expect(inRegions(), "a new opening says nothing of the last one").toEqual([]);
  });

  test("a typed number and its notice belong to the photo they were typed on", async () => {
    const at = (selected: number) => (
      <PhotoSetViewer
        open
        mode="sent"
        photos={photosOf(numbers(1, 30, 7))}
        size="14.2 MB"
        selected={selected}
        onSelect={nothing}
        onClose={nothing}
        onReload={nothing}
      />
    );
    const field = () => document.querySelector<HTMLInputElement>(".bk-photo-goto input")!;
    const notice = () => document.querySelector("[data-photo-notice]")?.textContent ?? null;
    draw(at(6));
    field().focus();
    await userEvent.keyboard("7{Enter}");
    await expect.poll(notice).toBe("Photo 7 was deleted before sending.");
    // The caller shows another photo, without a press in the viewer.
    draw(at(8));
    expect([field().value, notice()]).toEqual(["8", null]);
    draw(at(6));
    expect([field().value, notice()], "back on photo 6").toEqual(["6", null]);
  });

  test("a missing photo is said once, and its thumbnail has focus when it is back", async () => {
    const onLoadError = vi.fn();
    const photos = photosOf(numbers(1, 30, 7));
    const at = (missing: boolean) => (
      <PhotoSetViewer
        open
        mode="sent"
        size="14.2 MB"
        photos={photos.map((p) => (p.number === 12 ? { ...p, missing } : p))}
        selected={12}
        onSelect={nothing}
        onClose={nothing}
        onReload={nothing}
        onLoadError={onLoadError}
      />
    );
    draw(at(false));
    expect(focusedName()).toBe("Photo 12");
    stage().querySelector<HTMLImageElement>("[alt='Photo 12']")!.src = "data:image/png,broken";
    await expect.poll(() => onLoadError.mock.calls).toEqual([[12]]);
    draw(at(true));
    expect(focusedName()).toBe("Try again");
    await expect
      .poll(() => heard)
      .toEqual([
        "alert: Photo 12 can't be shown. The host doesn't have this photo any more. The other photos are still here.",
      ]);
    draw(at(false));
    await expect.poll(focusedName).toBe("Photo 12");
  });

  test("a photo that did not load says so once, not that it is gone", async () => {
    const at = (failed: boolean) => (
      <PhotoSetViewer
        open
        mode="sent"
        size="14.2 MB"
        photos={photosOf([11, 12, 13]).map((p) => (p.number === 12 ? { ...p, failed } : p))}
        selected={12}
        onSelect={nothing}
        onClose={nothing}
        onReload={nothing}
      />
    );
    draw(at(false));
    draw(at(true));
    expect(focusedName()).toBe("Try again");
    await expect
      .poll(() => heard)
      .toEqual([
        "alert: Photo 12 couldn't be loaded. Check the connection, then try again. The other photos are still here.",
      ]);
    expect(named("Photo 12").getAttribute("aria-description")).toBe("Picture not loaded");
    draw(at(false));
    await expect.poll(focusedName).toBe("Photo 12");
    expect(named("Photo 12").querySelector("img"), "asked for again").not.toBeNull();
  });

  test("a thumbnail alone that did not load is marked, keeps its number and opens its photo", async () => {
    const photos = photosOf(numbers(11, 14)).map((p) =>
      p.number === 13 ? { ...p, thumb: "data:image/png,broken" } : p,
    );
    draw(<Sent photos={photos} />);
    await expect.poll(() => named("Photo 13").querySelector(".bk-photo-lost")).not.toBeNull();
    expect(named("Photo 13").textContent).toBe("13");
    expect(named("Photo 14").querySelector(".bk-photo-lost")).toBeNull();
    await userEvent.click(named("Photo 13"));
    await expect.poll(title).toBe("Photo 13");
    expect(stage().querySelector("[alt='Photo 13']")).not.toBeNull();
  });

  // While its page is in the browser's history, the photos have no address (#6834).
  const suspended = <P extends { src: string; thumb: string }>(photos: readonly P[]): P[] =>
    photos.map((p) => ({ ...p, src: "", thumb: "" }));
  const lostMarks = () =>
    [...strip().querySelectorAll(".bk-photo-lost")].map((el) => el.parentElement!.textContent);

  test("a suspended review keeps its place, numbers and zoom without a picture, and gets them back", async () => {
    const photos: ReviewPhoto[] = photosOf(numbers(1, 30, 7)).map((p) =>
      p.number === 13 ? { ...p, state: "not-uploaded" } : p,
    );
    const at = (shown: readonly ReviewPhoto[]) => (
      <PhotoSetViewer
        open
        mode="review"
        from="camera"
        photos={shown}
        selected={12}
        onSelect={nothing}
        onClose={nothing}
        onCamera={nothing}
        onDelete={nothing}
        onRetry={nothing}
      />
    );
    await atSize("390");
    draw(at(photos));
    const picture = () => stage().querySelector<HTMLImageElement>("[alt='Photo 12']");
    await expect.poll(() => picture()!.naturalWidth).toBe(900);
    await userEvent.dblClick(picture()!);
    await expect.poll(() => stage().hasAttribute("data-zoomed")).toBe(true);
    const thumbs = () =>
      [...strip().querySelectorAll("button")].map((b) => {
        const { left, width, height } = b.getBoundingClientRect();
        return [b.textContent, b.ariaLabel, b.ariaDescription, left, width, height];
      });
    const before = { thumbs: thumbs(), zoom: picture()!.style.transform, focus: focusedName() };

    draw(at(suspended(photos)));
    await frame();
    expect(document.querySelectorAll("[data-photo-set-viewer] img")).toHaveLength(0);
    expect(thumbs()).toEqual(before.thumbs);
    expect(title()).toBe("Photo 12");
    expect(focusedName()).toBe(before.focus);
    expect(lostMarks()).toEqual([]);

    draw(at(photos));
    await expect.poll(() => picture()!.naturalWidth).toBe(900);
    expect(picture()!.style.transform).toBe(before.zoom);
    expect(strip().querySelectorAll("img")).toHaveLength(before.thumbs.length);
    expect(lostMarks()).toEqual([]);
  });

  test("a thumbnail whose local address ended is drawn from its next one", async () => {
    const photos = photosOf([11, 12, 13]);
    const local = async () => {
      const blob = await (await fetch(photos[1]!.thumb)).blob();
      return URL.createObjectURL(blob);
    };
    const at = (thumb: string) => (
      <PhotoSetViewer
        open
        mode="review"
        from="message"
        photos={photos.map((p) => (p.number === 12 ? { ...p, thumb } : p))}
        selected={11}
        onSelect={nothing}
        onClose={nothing}
        onDelete={nothing}
        onRetry={nothing}
      />
    );
    const width = () => named("Photo 12").querySelector("img")?.naturalWidth;
    const ended = await local();
    URL.revokeObjectURL(ended);
    draw(at(ended));
    await expect.poll(lostMarks).toEqual(["12"]);
    const back = await local();
    draw(at(back));
    await expect.poll(width, { message: "a new local address" }).toBe(900);
    expect(lostMarks()).toEqual([]);
    URL.revokeObjectURL(back);

    draw(at(ended));
    await expect.poll(lostMarks).toEqual(["12"]);
    draw(at(photos[1]!.thumb));
    await expect.poll(width, { message: "the drawn thumbnail" }).toBe(900);

    // The same address is asked for again after a stay in the history.
    draw(at("data:image/png,broken"));
    await expect.poll(lostMarks).toEqual(["12"]);
    draw(at(""));
    expect(lostMarks()).toEqual([]);
    draw(at("data:image/png,broken"));
    expect(named("Photo 12").querySelector("img"), "asked for again").not.toBeNull();
    await expect.poll(lostMarks).toEqual(["12"]);
  });

  test.each(["missing", "failed"] as const)(
    "a %s photo keeps its mark and Try again while the set has no addresses",
    async (reason) => {
      const onReload = vi.fn();
      const photos = photosOf([11, 12, 13]).map((p) =>
        p.number === 13 ? p : { ...p, [reason]: true },
      );
      const at = (shown: typeof photos) => (
        <PhotoSetViewer
          open
          mode="sent"
          size="14.2 MB"
          photos={shown}
          selected={12}
          onSelect={nothing}
          onClose={nothing}
          onReload={onReload}
        />
      );
      draw(at(photos));
      const again = named("Try again");
      expect(focusedName()).toBe("Try again");
      for (const shown of [suspended(photos), photos]) {
        draw(at(shown));
        expect(named("Try again"), "the same button").toBe(again);
        expect(focusedName()).toBe("Try again");
        expect(lostMarks()).toEqual(["11", "12"]);
        expect(named("Photo 12").getAttribute("aria-description")).toBe("Picture not loaded");
        await userEvent.click(named("Try again"));
      }
      expect(onReload.mock.calls).toEqual([[12], [12]]);
    },
  );

  test("deleting the only photo returns to the camera, on its shutter", async () => {
    function App() {
      const [photos, setPhotos] = useState(photosOf([12]));
      const [review, setReview] = useState(false);
      return (
        <>
          <PhotoCapture
            open
            camera="ready"
            picture={<img src={upright(3)} alt="" />}
            count={photos.length}
            last={photos[0] && { number: photos[0].number, src: photos[0].thumb }}
            onShutter={() => true}
            onFinish={nothing}
            onClose={nothing}
            onReview={() => setReview(true)}
            onRetry={nothing}
            onStartCamera={nothing}
            onOpenCameraApp={nothing}
          />
          <PhotoSetViewer
            open={review}
            mode="review"
            from="camera"
            photos={photos}
            selected={12}
            onSelect={nothing}
            onClose={() => setReview(false)}
            onCamera={() => setReview(false)}
            onRetry={nothing}
            onDelete={() => {
              setPhotos([]);
              setReview(false);
            }}
          />
        </>
      );
    }
    draw(<App />);
    const last = named("Review photos. Last: photo 12");
    last.focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(focusedName).toBe("Photo 12");
    // X, back and Escape return to the camera's last photo.
    await userEvent.keyboard("{Escape}");
    await expect.poll(focusedName).toBe("Review photos. Last: photo 12");
    await userEvent.keyboard("{Enter}");
    await expect.poll(focusedName).toBe("Photo 12");
    named("Delete photo 12").focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(focusedName).toBe("Take photo");
    expect(document.querySelector("[data-photo-set-viewer]")).toBeNull();
    await expect.poll(() => heard).toEqual(["status: Photo 12 deleted. No photos left."]);
  });

  test("deleting the only photo of a set in the message opens the camera and says it there", async () => {
    function App() {
      const [photos, setPhotos] = useState(photosOf([12]));
      const [at, setAt] = useState<"review" | "camera" | "message">("review");
      return (
        <>
          <PhotoCapture
            open={at === "camera"}
            camera="ready"
            picture={<img src={upright(3)} alt="" />}
            count={photos.length}
            last={photos[0] && { number: photos[0].number }}
            onShutter={() => true}
            onFinish={nothing}
            onClose={() => setAt("message")}
            onReview={nothing}
            onRetry={nothing}
            onStartCamera={nothing}
            onOpenCameraApp={nothing}
          />
          <PhotoSetViewer
            open={at === "review"}
            mode="review"
            from="message"
            photos={photos}
            selected={12}
            onSelect={nothing}
            onClose={nothing}
            onCamera={nothing}
            onRetry={nothing}
            onDelete={() => {
              setPhotos([]);
              setAt("camera");
            }}
          />
          <button type="button" onClick={() => setAt("camera")}>
            Camera
          </button>
        </>
      );
    }
    draw(<App />);
    named("Delete photo 12").click();
    await expect.poll(focusedName).toBe("Take photo");
    await expect.poll(() => heard).toEqual(["status: Photo 12 deleted. No photos left."]);
    // It belongs to that deletion, not to the empty set of the next opening.
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector("[data-photo-capture]")).toBeNull();
    named("Camera").click();
    await expect.poll(focusedName).toBe("Take photo");
    expect(inRegions()).toEqual([]);
  });
});

describe("viewer: touch", () => {
  let held = false;
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", ...points: [number, number][]) => {
    held = type !== "touchEnd";
    return commands.rankTouch(
      type,
      points.map(([x, y], id) => ({ x, y, id })),
    );
  };
  // A case that fails halfway must not leave its finger down for the next one.
  afterEach(async () => {
    if (held) await touch("touchEnd");
  });
  const picture = () => stage().querySelector<HTMLElement>(`[alt="${title()}"]`)!;
  const scale = () => new DOMMatrix(getComputedStyle(picture()).transform).a;
  async function swipe(by: number, down = 0) {
    await touch("touchStart", [195, 300]);
    await touch("touchMove", [195 + by / 2, 300 + down / 2]);
    await touch("touchMove", [195 + by, 300 + down]);
    await touch("touchEnd");
  }

  test("a sideways swipe changes the photo; a short or a downward one does not", async () => {
    await atSize("390");
    draw(<Sent />);
    await swipe(-120);
    await expect.poll(title).toBe("Photo 13");
    await swipe(120);
    await expect.poll(title).toBe("Photo 12");
    await swipe(-40);
    await swipe(-60, 200);
    await swipe(-120);
    await expect.poll(title, { message: "only the last one counted" }).toBe("Photo 13");
    expect(heard.filter((line) => line !== "status: Photo 12")).toEqual([]);
  });

  test("a double tap and a pinch zoom, a drag moves the picture, and the next photo starts whole", async () => {
    await atSize("390");
    draw(<Sent />);
    await expect.poll(() => (picture() as HTMLImageElement).naturalWidth).toBe(900);
    expect(scale()).toBe(1);
    await userEvent.dblClick(picture());
    await expect.poll(scale).toBe(2);
    const left = picture().getBoundingClientRect().left;
    await swipe(-60);
    await expect.poll(() => picture().getBoundingClientRect().left).toBeCloseTo(left - 60, 0);
    expect(title(), "a drag of a zoomed picture is no swipe").toBe("Photo 12");
    await userEvent.dblClick(picture());
    await expect.poll(scale).toBe(1);

    await touch("touchStart", [145, 300], [245, 300]);
    await touch("touchMove", [95, 300], [295, 300]);
    await expect.poll(scale).toBeCloseTo(2, 1);
    await touch("touchMove", [45, 300], [345, 300]);
    await expect.poll(scale).toBeCloseTo(3, 1);
    await touch("touchEnd");
    named("Next photo").click();
    await expect.poll(title).toBe("Photo 13");
    expect(scale(), "the next photo starts whole").toBe(1);
  });

  test("a photo starts whole again when the viewer comes back to it", async () => {
    await atSize("390");
    draw(<Sent />);
    await expect.poll(() => (picture() as HTMLImageElement).naturalWidth).toBe(900);
    await userEvent.dblClick(picture());
    await expect.poll(scale).toBe(2);
    named("Next photo").click();
    await expect.poll(title).toBe("Photo 13");
    named("Previous photo").click();
    await expect.poll(title).toBe("Photo 12");
    expect(scale(), "photo 12 is whole again").toBe(1);
    const { left, top } = picture().getBoundingClientRect();
    await swipe(-40);
    expect(scale()).toBe(1);
    const after = picture().getBoundingClientRect();
    expect([after.left, after.top], "a short drag springs back").toEqual([left, top]);
    await swipe(-120);
    await expect.poll(title).toBe("Photo 13");
  });

  test("a finger that is down on a zoomed photo does not zoom the next one", async () => {
    await atSize("390");
    draw(<Sent />);
    await expect.poll(() => (picture() as HTMLImageElement).naturalWidth).toBe(900);
    await userEvent.dblClick(picture());
    await expect.poll(scale).toBe(2);
    await touch("touchStart", [195, 300]);
    named("Next photo").click();
    await expect.poll(title).toBe("Photo 13");
    await touch("touchMove", [150, 300]);
    await touch("touchMove", [75, 300]);
    expect(scale(), "the zoom of photo 12").toBe(1);
    await touch("touchEnd");
  });

  test("a finger that is down while the photo changes does not swipe the next one away", async () => {
    await atSize("390");
    draw(<Sent />);
    await touch("touchStart", [195, 300]);
    named("Next photo").click();
    await expect.poll(title).toBe("Photo 13");
    await touch("touchMove", [135, 300]);
    await touch("touchMove", [75, 300]);
    await touch("touchEnd");
    await swipe(120);
    await expect.poll(title, { message: "only the new swipe counted" }).toBe("Photo 12");
  });

  test("two fingers that are down while the photo changes do nothing until they come down again", async () => {
    await atSize("390");
    draw(<Sent />);
    await touch("touchStart", [195, 300], [295, 300]);
    named("Next photo").click();
    await expect.poll(title).toBe("Photo 13");
    // The second finger is lifted alone; the one that is left moves and is lifted.
    await commands.rankTouch("touchEnd", [{ x: 295, y: 300, id: 1 }]);
    await touch("touchMove", [135, 300]);
    await touch("touchMove", [75, 300]);
    await touch("touchEnd");
    await swipe(120);
    await expect.poll(title, { message: "only the new swipe counted" }).toBe("Photo 12");
  });

  test("a wheel that turns as the photo changes zooms the new photo", async () => {
    // The caller's own effect runs in the commit that shows the new photo.
    function Turn(p: { on: number }) {
      useLayoutEffect(() => {
        if (p.on === 13)
          stage().dispatchEvent(
            new WheelEvent("wheel", { deltaY: -500, clientX: 195, clientY: 300 }),
          );
      }, [p.on]);
      return null;
    }
    const at = (selected: number) => (
      <>
        <PhotoSetViewer
          open
          mode="sent"
          photos={photosOf(numbers(1, 30, 7))}
          size="14.2 MB"
          selected={selected}
          onSelect={nothing}
          onClose={nothing}
          onReload={nothing}
        />
        <Turn on={selected} />
      </>
    );
    await atSize("390");
    draw(at(12));
    // Photo 13 is beside it, so its picture is there when it is shown.
    await expect
      .poll(() => stage().querySelector<HTMLImageElement>("[alt='Photo 13']")!.naturalWidth)
      .toBe(900);
    draw(at(13));
    const drawn = scale();
    await touch("touchStart", [195, 300]);
    await touch("touchEnd");
    expect(scale(), "a press changes nothing").toBe(drawn);
    expect(drawn).toBeGreaterThan(1);
  });
});

describe("the set in the message", () => {
  const calls = { onOpen: vi.fn(), onRemove: vi.fn(), onRetry: vi.fn(), onTakeMore: vi.fn() };
  const item = (p: Partial<PhotoSetItemProps> = {}) => (
    <PhotoSetItem count={12} size="5.0 MB" preview={upright(1)} {...calls} {...p} />
  );

  test("says once what Finish added, and one failure once", async () => {
    draw(item({ status: { state: "uploading", photos: 3 } }));
    draw(item({ status: { state: "uploading", photos: 3 }, added: 12 }));
    draw(item({ status: { state: "uploading", photos: 2 }, added: 12 }));
    await expect.poll(() => heard).toEqual(["status: 12 photos added. 3 still uploading."]);
    const failures = [{ number: 9, reason: "not-uploaded" as const }];
    draw(item({ added: 12, failures }));
    draw(item({ added: 12, failures: [...failures] }));
    await expect.poll(() => heard.slice(1)).toEqual(["alert: Photo 9 didn't upload."]);
  });

  test("what Finish added names the state of the rest as the item does", async () => {
    const words = {
      uploading: "12 photos added. 3 still uploading.",
      offline: "12 photos added. 3 waiting for connection.",
      checking: "12 photos added. Checking 3.",
      preparing: "12 photos added.",
    };
    const states = [
      { state: "uploading", photos: 3 },
      { state: "offline", photos: 3 },
      { state: "checking", photos: 3 },
      { state: "preparing" },
    ] as const;
    for (const status of states) {
      draw(item({ status }));
      draw(item({ status, added: 12 }));
      await expect.poll(() => heard.at(-1)).toBe(`status: ${words[status.state]}`);
    }
    expect(heard).toHaveLength(states.length);
  });

  test("Escape keeps the set, and focus goes back to ✕", async () => {
    calls.onRemove.mockClear();
    draw(item());
    named("Remove 12 photos").focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(focusedName).toBe("Keep");
    await userEvent.keyboard("{Escape}");
    await expect.poll(focusedName).toBe("Remove 12 photos");
    expect(calls.onRemove).not.toHaveBeenCalled();
  });
});

describe("baselines", () => {
  const drawn = (size: string) => (size === "land" ? sideways : upright);
  for (const size of ["320", "390", "land"] as const) {
    test(`review ${size}`, async () => {
      await atSize(size);
      const photos: ReviewPhoto[] = photosOf(numbers(1, 12, 7), drawn(size)).map((photo) =>
        photo.number === 9 ? { ...photo, state: "not-uploaded" } : photo,
      );
      draw(<Review photos={photos} start={9} />);
      await baseline(`photo-review-${size}`);
    });
    test(`sent viewer ${size}`, async () => {
      await atSize(size);
      draw(<Sent photos={photosOf(numbers(1, 30, 7), drawn(size))} />);
      await baseline(`photo-sent-viewer-${size}`);
    });
  }
  test("sent viewer, a photo that did not load, 390", async () => {
    await atSize("390");
    draw(<Sent photos={notLoaded(12, 14)} />);
    await baseline("photo-not-loaded-390");
  });

  for (const size of ["320", "390"] as const)
    for (const theme of ["dark", "light"] as const)
      test(`set item ${size}, ${theme}`, async () => {
        await atSize(size, 700);
        document.documentElement.dataset.theme = theme;
        const item = (p: Partial<PhotoSetItemProps>) => (
          <PhotoSetItem
            count={12}
            size="5.0 MB"
            preview={upright(1)}
            onOpen={nothing}
            onRemove={nothing}
            onRetry={nothing}
            onTakeMore={nothing}
            {...p}
          />
        );
        draw(
          <main
            style={{
              display: "grid",
              gap: 12,
              padding: 12,
              background: "var(--bk-color-canvas)",
            }}
          >
            {item({ count: 1, size: "412 KB" })}
            {item({ status: { state: "uploading", photos: 3 } })}
            {item({ count: 200, failures: [{ number: 9, reason: "not-uploaded" }] })}
            {item({ lost: [13] })}
            {item({ count: 40 })}
            <AttachmentRow
              kind="image"
              label="29 photos"
              meta="14.2 MB"
              preview={{ src: upright(1), stack: true }}
              onClick={nothing}
            />
          </main>,
        );
        named("Remove 40 photos").click();
        await expect.poll(focusedName).toBe("Keep");
        (document.activeElement as HTMLElement).blur();
        await baseline(
          `photo-set-item-${size}${theme === "light" ? "-light" : ""}`,
          document.querySelector("main")!,
        );
      });
});
