/// <reference types="@vitest/browser/matchers" />
/**
 * The photo capture screen in a real browser (#6583, design on #6580): the
 * keyboard, where focus goes, what is announced and how often, and how a press
 * and a new photo look with and without motion. The touch targets, the safe
 * areas and the wording are proven in `photo-targets.visual.tsx` and in the
 * stories.
 */
import { useState } from "react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { commands, userEvent } from "vitest/browser";

import { PhotoCapture, type PhotoCaptureProps } from "../../src/photos/PhotoCapture.js";
import { sideways, upright } from "../../stories/photos/_harbour.js";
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
  until,
} from "./photo-harness.js";

installPhotoScene();
afterEach(() => {
  vi.useRealTimers();
});

const calls = {
  onShutter: vi.fn(() => true),
  onFinish: vi.fn(),
  onClose: vi.fn(),
  onReview: vi.fn(),
  onRetry: vi.fn(),
  onStartCamera: vi.fn(),
  onOpenCameraApp: vi.fn(),
};
const screen = (p: Partial<PhotoCaptureProps> = {}) => (
  <PhotoCapture
    open
    camera="ready"
    picture={<img src={upright(3)} alt="" />}
    count={0}
    {...calls}
    {...p}
  />
);
/** The set with `n` photos, all taken and none deleted. */
const taken = (n: number): Partial<PhotoCaptureProps> => ({
  count: n,
  last: { number: n, src: upright(n) },
  status: { state: "uploading", photos: 1 },
});
const failed = (...numbers: number[]): Partial<PhotoCaptureProps> => ({
  failures: numbers.map((number) => ({ number, reason: "not-uploaded" })),
});

describe("keyboard and focus", () => {
  test("the tab order is shutter, Finish, last photo, notice action, torch, close", async () => {
    draw(screen({ ...taken(17), ...failed(9), torch: false, onTorch: () => {} }));
    const order = [focusedName()];
    for (let i = 0; i < 6; i += 1) {
      await userEvent.keyboard("{Tab}");
      order.push(focusedName());
    }
    expect(order).toEqual([
      "Take photo",
      "Finish",
      "Review photos. Last: photo 17",
      "Retry",
      "Torch",
      "Close",
      "Take photo",
    ]);
  });

  test("Space and Enter take one photo per press, however long the key is held", async () => {
    calls.onShutter.mockClear();
    draw(screen());
    await userEvent.keyboard("{Enter}");
    expect(calls.onShutter).toHaveBeenCalledTimes(1);
    await userEvent.keyboard(" ");
    expect(calls.onShutter).toHaveBeenCalledTimes(2);
    const repeats: boolean[] = [];
    const note = (event: KeyboardEvent) => repeats.push(event.repeat);
    document.addEventListener("keydown", note);
    try {
      await userEvent.keyboard("{Enter>4/}");
      await userEvent.keyboard("{ >4/}");
    } finally {
      document.removeEventListener("keydown", note);
    }
    expect(repeats.filter(Boolean).length, "the keys were held").toBeGreaterThan(2);
    expect(calls.onShutter, "one more for each held key").toHaveBeenCalledTimes(4);
    expect(focusedName()).toBe("Take photo");
  });

  test("a press flashes and vibrates only when it took a photo", async () => {
    const own = Object.getOwnPropertyDescriptor(navigator, "vibrate");
    const buzz = vi.fn(() => true);
    Object.defineProperty(navigator, "vibrate", { value: buzz, configurable: true });
    const flashing = () => document.querySelector("[data-flash]") !== null;
    try {
      draw(screen({ ...taken(17), onShutter: () => false }));
      named("Take photo").click();
      await frame();
      expect({ flashing: flashing(), buzzes: buzz.mock.calls.length }).toEqual({
        flashing: false,
        buzzes: 0,
      });
      draw(screen(taken(17)));
      named("Take photo").click();
      await until("the press flashes", flashing);
      expect(buzz).toHaveBeenCalledTimes(1);
    } finally {
      if (own) Object.defineProperty(navigator, "vibrate", own);
      else delete (navigator as { vibrate?: unknown }).vibrate;
    }
  });

  test("Finish, close and Escape work by key, and focus returns to the opener", async () => {
    function App() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Camera
          </button>
          {screen({
            open,
            ...taken(12),
            onFinish: () => setOpen(false),
            onClose: () => setOpen(false),
          })}
        </>
      );
    }
    draw(<App />);
    const opener = named("Camera");
    for (const leave of ["Finish", "Close", "Escape"]) {
      opener.focus();
      await userEvent.keyboard("{Enter}");
      await expect.poll(focusedName).toBe("Take photo");
      if (leave !== "Escape") named(leave).focus();
      await userEvent.keyboard(leave === "Escape" ? "{Escape}" : "{Enter}");
      await expect.poll(focusedName, { message: leave }).toBe("Camera");
      expect(document.querySelector("[data-photo-capture]"), leave).toBeNull();
    }
  });

  test("each camera state gives focus to its own first control", () => {
    draw(screen({ camera: "starting" }));
    expect(focusedName()).toBe("Close");
    draw(screen({ camera: "ready" }));
    expect(focusedName()).toBe("Take photo");
    draw(screen({ ...taken(12), camera: "stopped" }));
    expect(focusedName()).toBe("Continue");
    draw(screen({ camera: "busy" }));
    expect(focusedName()).toBe("Try again");
    draw(screen({ camera: "blocked" }));
    expect(focusedName()).toBe("Open camera app");
  });

  test("a shutter that goes off hands its focus to Finish, and only its own", async () => {
    calls.onShutter.mockClear();
    draw(screen(taken(12)));
    draw(screen({ ...taken(12), full: true }));
    expect(focusedName()).toBe("Finish");
    named("Take photo").click();
    expect(calls.onShutter, "off").not.toHaveBeenCalled();

    draw(screen(taken(12)));
    named("Review photos. Last: photo 12").focus();
    const refused = { failures: [{ number: 12, reason: "host-full" as const }] };
    draw(screen({ ...taken(12), ...refused }));
    expect(focusedName()).toBe("Review photos. Last: photo 12");
  });

  test("Retry keeps focus on the screen when its notice goes away", async () => {
    draw(screen({ ...taken(12), ...failed(9) }));
    named("Retry").focus();
    draw(screen(taken(12)));
    await expect.poll(focusedName).toBe("Take photo");
  });
});

describe("what is said", () => {
  test("a new photo once, not on opening and not when a delete brings an older one back", () => {
    draw(screen(taken(12)));
    draw(screen(taken(12)));
    expect(heard, "the photo that was there").toEqual([]);
    draw(screen(taken(13)));
    draw(screen({ ...taken(13), status: { state: "stored" } }));
    draw(screen({ ...taken(12), count: 12 }));
    draw(screen({ ...taken(14), count: 13 }));
    return expect.poll(() => heard).toEqual(["status: Photo 13 taken", "status: Photo 14 taken"]);
  });

  test("a failure once per photo, and again only after it was over", async () => {
    draw(screen(taken(17)));
    draw(screen({ ...taken(17), ...failed(9) }));
    draw(screen({ ...taken(18), ...failed(9) }));
    await expect
      .poll(() => heard)
      .toEqual(["alert: Photo 9 didn't upload.", "status: Photo 18 taken"]);
    draw(screen({ ...taken(18), ...failed(9, 11) }));
    draw(screen({ ...taken(18), ...failed(9, 11) }));
    await expect.poll(() => heard.slice(2)).toEqual(["alert: 2 photos didn't upload."]);
    draw(screen(taken(18)));
    draw(screen({ ...taken(18), ...failed(9) }));
    await expect.poll(() => heard.slice(3)).toEqual(["alert: Photo 9 didn't upload."]);
  });

  test("the more urgent notice shows, and the one behind it is said once", async () => {
    const notice = () => document.querySelector("[data-photo-notice]")?.textContent;
    draw(screen(taken(17)));
    draw(screen({ ...taken(17), roomFor: 14 }));
    expect(notice()).toBe("Room for about 14 more photos.");
    draw(screen({ ...taken(17), roomFor: 13, catchingUp: true }));
    expect(notice()).toBe("Your phone is catching up. One moment.");
    draw(screen({ ...taken(17), roomFor: 13, catchingUp: true, ...failed(9) }));
    expect(notice()).toBe("Photo 9 didn't upload.Retry");
    draw(screen({ ...taken(17), roomFor: 13, catchingUp: true, ...failed(9), full: true }));
    expect(notice()).toBe("These photos have reached 150 MB, the most one set can hold.");
    draw(screen({ ...taken(17), roomFor: 12, catchingUp: true }));
    draw(screen({ ...taken(17), roomFor: 12 }));
    expect(notice()).toBe("Room for about 12 more photos.");
    await expect
      .poll(() => heard)
      .toEqual([
        "status: Room for about 14 more photos.",
        "status: Your phone is catching up. One moment.",
        "alert: Photo 9 didn't upload.",
        "alert: These photos have reached 150 MB, the most one set can hold.",
      ]);
  });

  test("offline once, and a camera that stops", async () => {
    draw(screen(taken(17)));
    draw(screen({ ...taken(17), status: { state: "offline", photos: 5 } }));
    draw(screen({ ...taken(17), status: { state: "offline", photos: 6 } }));
    draw(screen({ ...taken(17), camera: "stopped", status: { state: "offline", photos: 6 } }));
    await expect
      .poll(() => heard)
      .toEqual([
        "status: Offline. Photos will upload when the connection is back.",
        "alert: The camera was paused. Your phone stopped it. Your 17 photos are still here.",
      ]);
  });

  test("a new opening says nothing of the last one", async () => {
    const offline = { status: { state: "offline", photos: 2 } } as const;
    draw(screen(taken(17)));
    draw(screen({ ...taken(18), ...offline, ...failed(9) }));
    await expect
      .poll(() => inRegions().sort())
      .toEqual([
        "Offline. Photos will upload when the connection is back.",
        "Photo 18 taken",
        "Photo 9 didn't upload.",
      ]);
    draw(screen({ ...taken(18), ...offline, ...failed(9), open: false }));
    draw(screen({ ...taken(18), ...offline, ...failed(9) }));
    expect(inRegions(), "the live regions of the new opening").toEqual([]);
    draw(screen({ ...taken(19), ...offline, ...failed(9) }));
    await expect.poll(inRegions).toEqual(["Photo 19 taken"]);
  });

  test("the text that is there on opening describes the dialog and is not announced", () => {
    draw(screen({ camera: "blocked" }));
    const dialog = document.querySelector("[data-photo-capture]")!;
    const described = dialog
      .getAttribute("aria-describedby")!
      .split(" ")
      .map((id) => document.getElementById(id)!.textContent);
    expect(described.join(" ")).toContain("Camera access is blocked");
    expect(heard).toEqual([]);
  });
});

describe("the answer to a press", () => {
  const picture = () => document.querySelector<HTMLElement>(".bk-capture-picture")!;
  const last = () => document.querySelector<HTMLElement>(".bk-capture-last")!;

  const flashes = () => getComputedStyle(picture()).filter !== "none";
  const ring = () => getComputedStyle(last()).boxShadow;

  test("with motion: the picture flashes for 120 ms", async () => {
    await commands.dictationMotion("no-preference");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    draw(screen(taken(12)));
    expect(flashes()).toBe(false);
    named("Take photo").click();
    draw(screen(taken(13)));
    await until("photo 13 is new", () => last().dataset.fresh === "");
    expect(getComputedStyle(picture()).filter).toBe("brightness(1.5) contrast(0.8)");
    expect(ring(), "no ring").toBe("none");
    vi.advanceTimersByTime(119);
    await frame();
    await frame();
    expect(flashes(), "still there at 119 ms").toBe(true);
    vi.advanceTimersByTime(1);
    await until("the flash is over at 120 ms", () => !flashes());
  });

  test("with reduced motion: no flash, and the new photo wears a ring for 600 ms", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    draw(screen(taken(12)));
    expect(ring()).toBe("none");
    named("Take photo").click();
    draw(screen(taken(13)));
    await until("photo 13 is new", () => last().dataset.fresh === "");
    // The flash's time and the ring's: both run now.
    await until("both timers run", () => vi.getTimerCount() === 2);
    expect(flashes(), "no flash").toBe(false);
    expect(ring(), "a 2 px ring").toMatch(/ 0px 0px 0px 2px$/);
    vi.advanceTimersByTime(599);
    await frame();
    await frame();
    expect(ring(), "still there at 599 ms").not.toBe("none");
    vi.advanceTimersByTime(1);
    await until("the ring is gone at 600 ms", () => ring() === "none");
  });

  test("the ring is the new photo's: an older one that comes back has none", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    draw(screen(taken(12)));
    draw(screen(taken(13)));
    await until("photo 13 is new", () => last().dataset.fresh === "");
    draw(screen(taken(12)));
    expect(last().dataset.fresh, "photo 12").toBeUndefined();
    draw(screen(taken(14)));
    await until("photo 14 is new", () => last().dataset.fresh === "");
  });
});

test("the picture does not move when a notice comes", async () => {
  await atSize("390");
  draw(screen(taken(17)));
  const image = () => {
    const el = document.querySelector<HTMLImageElement>(".bk-capture-picture > img")!;
    const box = el.getBoundingClientRect();
    // Where `object-fit: contain` draws a 900 × 1200 picture in its box.
    const scale = Math.min(box.width / 900, box.height / 1200);
    const [across, down] = getComputedStyle(el).objectPosition.split(" ").map(parseFloat);
    return {
      top: box.top + ((box.height - 1200 * scale) * down!) / 100,
      left: box.left + ((box.width - 900 * scale) * across!) / 100,
      width: 900 * scale,
    };
  };
  await document.querySelector<HTMLImageElement>(".bk-capture-picture > img")!.decode();
  const before = image();
  expect(before.width, "the whole width").toBe(390);
  draw(screen({ ...taken(17), ...failed(9) }));
  expect(image()).toEqual(before);
});

test("the screen is dark in both themes", () => {
  const colours = (["dark", "light"] as const).map((theme) => {
    document.documentElement.dataset.theme = theme;
    draw(screen({ ...taken(17), ...failed(9) }));
    return [".bk-capture-frame", ".bk-capture-title h2", ".bk-capture-notice"].map((part) => {
      const style = getComputedStyle(document.querySelector(part)!);
      return [style.colorScheme, style.color, style.backgroundColor];
    });
  });
  expect(colours[0]![0]![0]).toBe("dark");
  expect(colours[1]).toEqual(colours[0]);
});

describe("baselines", () => {
  for (const size of ["320", "390", "land"] as const)
    test(`capture ${size}`, async () => {
      await atSize(size);
      const photo = size === "land" ? sideways : upright;
      draw(
        screen({
          ...taken(17),
          ...failed(9),
          picture: <img src={photo(3)} alt="" />,
          last: { number: 17, src: photo(17) },
          status: { state: "not-uploaded", photos: 1 },
          torch: false,
        }),
      );
      await baseline(`photo-capture-${size}`);
    });
});
