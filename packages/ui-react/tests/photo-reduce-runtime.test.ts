/** `reducePhoto` in real Chromium: a worker's canvas, real JPEGs and a real video (#6582). */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { launchTestBrowser } from "../../../tests/helpers/browser-launch";
import type { Photos } from "./fixtures/photo-reduce-client.js";

const executablePath = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((path) => path && statSync(path, { throwIfNoEntry: false })?.isFile());
if (!executablePath && process.env.BRAIN_REQUIRE_CHROME === "1")
  throw new Error("The photo reducer's runtime proof requires real Chrome");

declare const photos: Photos;
/** What the deadline test leaves on its page between two steps. */
declare const seen: ReturnType<Photos["watch"]>;
declare const finished: ReturnType<Photos["reduce"]>;

const NOTHING_OPEN = { bitmaps: 0, urls: 0, workers: 0 };

describe.skipIf(!executablePath)("reducePhoto", () => {
  let browser: Browser;
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(async () => {
    // Minified, as an app ships it: the worker's script is this code's own source text.
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "fixtures/photo-reduce-client.ts")],
      target: "browser",
      minify: true,
    });
    const script = await built.outputs[0]!.text();
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === "/photos.js")
          return new Response(script, { headers: { "content-type": "text/javascript" } });
        const headers: Record<string, string> = { "content-type": "text/html" };
        if (pathname === "/no-workers") headers["content-security-policy"] = "worker-src 'none'";
        return new Response('<!doctype html><script src="/photos.js"></script>', { headers });
      },
    });
    browser = await launchTestBrowser(chromium, {
      executablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
  });
  afterAll(async () => {
    await browser?.close();
    await server?.stop(true);
  });

  async function withPage<T>(run: (page: Page) => Promise<T>, path = "/"): Promise<T> {
    // A context of its own: a test that stops the clock stops it for the whole context.
    const context = await browser.newContext({ timezoneId: "Europe/Athens" });
    try {
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${server.port}${path}`);
      return await run(page);
    } finally {
      await context.close();
    }
  }

  test("a 12-megapixel photo is decoded, scaled and encoded in a worker", async () => {
    const { reduced, seen } = await withPage((page) =>
      page.evaluate(async () => {
        const photo = await photos.photo(4032, 3024);
        const seen = photos.watch();
        return { reduced: await photos.reduce(photo), seen: seen() };
      }),
    );
    expect(reduced).toMatchObject({ width: 2576, height: 1932, type: "image/jpeg" });
    // The page itself decoded nothing and had no canvas. The next test shows both counts can move.
    expect(seen.total).toEqual({ bitmaps: 0, canvases: 0, urls: 1, workers: 1 });
    expect(seen.open).toEqual(NOTHING_OPEN);
  });

  test.each([
    ["the browser has no worker canvas", "/", "", 0],
    ["the page may not start workers", "/no-workers", "", 1],
    [
      "the worker's canvas has no 2D context",
      "/",
      "OffscreenCanvas.prototype.getContext = () => null;",
      1,
    ],
    ["the worker's script fails", "/", "throw new Error('no worker today');", 1],
  ])("when %s, the page makes the same picture", async (name, path, workerStart, workers) => {
    const { reduced, corners, seen } = await withPage(
      (page) =>
        page.evaluate(
          async ({ noCanvas, workerStart }) => {
            const photo = await photos.photo(4032, 3024, { exif: { orientation: 6 } });
            if (noCanvas) Reflect.deleteProperty(globalThis, "OffscreenCanvas");
            if (workerStart) photos.startWorkersWith(workerStart);
            let pageErrors = 0;
            addEventListener("error", () => pageErrors++);
            const counts = photos.watch();
            const { blob, width, height } = await photos.reducePhoto(photo);
            const seen = counts();
            const corners = await photos.cornersOf(blob);
            return { reduced: { width, height }, corners, seen: { ...seen, pageErrors } };
          },
          { noCanvas: name === "the browser has no worker canvas", workerStart },
        ),
      path,
    );
    expect(reduced).toEqual({ width: 1932, height: 2576 });
    expect(corners).toEqual(["blue", "red", "yellow", "green"]);
    expect(seen).toEqual({
      open: NOTHING_OPEN,
      total: { bitmaps: 1, canvases: 1, urls: workers, workers },
      mostWorkers: workers,
      pageErrors: 0,
    });
  });

  test("a worker that never answers is stopped after a minute, and the page takes over", async () => {
    await withPage(async (page) => {
      await page.clock.install({ time: "2026-07-12T12:00:00Z" });
      // An installed clock still runs. From here on only `runFor` moves it.
      await page.clock.pauseAt("2026-07-12T12:01:00Z");
      await page.evaluate(async () => {
        const photo = await photos.photo(640, 480);
        photos.startWorkersWith("globalThis.postMessage = () => {};");
        Object.assign(globalThis, { seen: photos.watch(), finished: photos.reduce(photo) });
      });
      await page.waitForFunction(() => seen().open.workers === 1);
      await page.clock.runFor(59_999);
      expect(await page.evaluate(() => seen().open.workers)).toBe(1);
      await page.clock.runFor(1);
      expect(await page.evaluate(() => finished)).toMatchObject({ width: 640, height: 480 });
      expect(await page.evaluate(() => seen().open)).toEqual(NOTHING_OPEN);
    });
  });

  test("the longest side is at most 2,576 px, and a smaller photo keeps its size", async () => {
    const sizes: Array<[width: number, height: number]> = [
      [640, 480],
      [2576, 1932],
      [2580, 1935],
      [3024, 4032],
      [8000, 1000],
      [8000, 1],
    ];
    const reduced = await withPage((page) =>
      page.evaluate(async (sizes) => {
        const results: unknown[] = [];
        for (const [width, height] of sizes) {
          const result = await photos.reducePhoto(await photos.photo(width, height));
          const picture = await createImageBitmap(result.blob);
          results.push([result.width, result.height, picture.width, picture.height]);
        }
        return results;
      }, sizes),
    );
    expect(reduced).toEqual([
      [640, 480, 640, 480],
      [2576, 1932, 2576, 1932],
      [2576, 1932, 2576, 1932],
      [1932, 2576, 1932, 2576],
      [2576, 322, 2576, 322],
      [2576, 1, 2576, 1],
    ]);
  });

  test.each([
    ["the worker", false],
    ["the page", true],
  ])(
    "a small copy comes from %s, upright: half the photo, but as large as asked for if the photo is",
    async (_name, onPage) => {
      const copies = await withPage((page) =>
        page.evaluate(async (onPage) => {
          const large = await photos.photo(4032, 3024, { exif: { orientation: 6 } });
          const middle = await photos.photo(1200, 900);
          const small = await photos.photo(640, 480);
          if (onPage) Reflect.deleteProperty(globalThis, "OffscreenCanvas");
          const copies: unknown[] = [];
          for (const photo of [large, middle, small]) {
            const { copy } = await photos.reducePhoto(photo, photos.PHOTO_PRESET, 778);
            const { width, height } = await createImageBitmap(copy!);
            copies.push([copy!.type, width, height, ...(await photos.cornersOf(copy!))]);
          }
          return [...copies, "copy" in (await photos.reducePhoto(small))];
        }, onPage),
      );
      expect(copies).toEqual([
        ["image/jpeg", 966, 1288, "blue", "red", "yellow", "green"],
        ["image/jpeg", 778, 584, "red", "green", "blue", "yellow"],
        ["image/jpeg", 640, 480, "red", "green", "blue", "yellow"],
        false,
      ]);
    },
  );

  test.each([
    ["is refused", "getContext = () => null"],
    [
      "stays empty",
      "getContext = (...how) => { const c = own(...how); c.drawImage = () => {}; return c; }",
    ],
  ])("when the canvas of the copy %s, the photo comes without one", async (_name, broken) => {
    const reduced = await withPage((page) =>
      page.evaluate(async (broken) => {
        photos.startWorkersWith(`OffscreenCanvas = class extends OffscreenCanvas {
          constructor(width, height) {
            super(width, height);
            const own = super.getContext.bind(this);
            if (width === 778) this.${broken};
          }
        };`);
        const seen = photos.watch();
        const { width, copy } = await photos.reducePhoto(
          await photos.photo(1200, 900),
          photos.PHOTO_PRESET,
          778,
        );
        return { width, copy: copy?.size, onPage: seen().total.canvases };
      }, broken),
    );
    // The canvas on the page is the test photo's own.
    expect(reduced).toEqual({ width: 1200, copy: undefined, onPage: 1 });
  });

  test.each([
    ["the worker", false],
    ["the page", true],
  ])("position, camera and time do not reach the file %s writes", async (_name, onPage) => {
    const { before, after, capturedAt } = await withPage((page) =>
      page.evaluate(async (onPage) => {
        const photo = await photos.photo(640, 480, {
          exif: {
            camera: "Argo",
            orientation: 1,
            position: [38.36, 20.72],
            taken: "2026:07:12 18:30:05",
            zone: "+02:00",
          },
        });
        if (onPage) Reflect.deleteProperty(globalThis, "OffscreenCanvas");
        const { blob, capturedAt } = await photos.reducePhoto(photo);
        const [before, after] = await Promise.all(
          [photo, blob].map(async (file) => ({
            segments: await photos.segmentsOf(file),
            camera: (await file.text()).includes("Argo"),
          })),
        );
        return { before: before!, after: after!, capturedAt };
      }, onPage),
    );
    expect(before.segments).toContain("APP1 Exif");
    expect(before.camera).toBe(true);
    // The colour profile is the browser's own sRGB one.
    expect(after).toEqual({ segments: ["APP0 JFIF", "APP2 ICC_PROFILE"], camera: false });
    expect(new Date(capturedAt!).toISOString()).toBe("2026-07-12T16:30:05.000Z");
  });

  test("a capture time without a zone is this device's local time, and none is none", async () => {
    const times = await withPage((page) =>
      page.evaluate(async () => {
        const local = await photos.photo(64, 48, { exif: { taken: "2026:07:12 18:30:05" } });
        const none = await photos.photo(64, 48);
        return [
          (await photos.reducePhoto(local)).capturedAt,
          (await photos.reducePhoto(none)).capturedAt,
        ];
      }),
    );
    expect(times).toEqual([Date.parse("2026-07-12T15:30:05Z"), null]);
  });

  test("every EXIF orientation comes out upright, for a landscape and a portrait photo", async () => {
    const seen = await withPage((page) =>
      page.evaluate(async () => {
        const seen: string[] = [];
        for (const [width, height] of [
          [600, 400],
          [400, 600],
        ] as const)
          for (let orientation = 1; orientation <= 8; orientation++) {
            const photo = await photos.photo(width, height, { exif: { orientation } });
            const { blob, ...size } = await photos.reducePhoto(photo);
            const corners = await photos.cornersOf(blob);
            seen.push(`${orientation}: ${size.width}×${size.height} ${corners.join(" ")}`);
          }
        return seen;
      }),
    );
    // The stored picture is red, green / blue, yellow; EXIF says where its first row and column belong.
    expect(seen).toEqual([
      "1: 600×400 red green blue yellow",
      "2: 600×400 green red yellow blue",
      "3: 600×400 yellow blue green red",
      "4: 600×400 blue yellow red green",
      "5: 400×600 red blue green yellow",
      "6: 400×600 blue red yellow green",
      "7: 400×600 yellow green blue red",
      "8: 400×600 green yellow red blue",
      "1: 400×600 red green blue yellow",
      "2: 400×600 green red yellow blue",
      "3: 400×600 yellow blue green red",
      "4: 400×600 blue yellow red green",
      "5: 600×400 red blue green yellow",
      "6: 600×400 blue red yellow green",
      "7: 600×400 yellow green blue red",
      "8: 600×400 green yellow red blue",
    ]);
  });

  test.each([
    ["files in workers", "worker", { bitmaps: 0, canvases: 0, urls: 50, workers: 50 }],
    ["files on the page", "page", { bitmaps: 50, canvases: 50, urls: 0, workers: 0 }],
    ["video frames", "video", { bitmaps: 50, canvases: 0, urls: 50, workers: 50 }],
  ])("50 %s leave no picture, URL or worker open after any of them", async (_name, kind, total) => {
    const { leftOpen, seen, made } = await withPage((page) =>
      page.evaluate(async (kind) => {
        const source =
          kind === "video" ? (await photos.video(320, 240)).element : await photos.photo(320, 240);
        if (kind === "page") Reflect.deleteProperty(globalThis, "OffscreenCanvas");
        const seen = photos.watch();
        const leftOpen: unknown[] = [];
        let made = 0;
        for (let i = 0; i < 50; i++) {
          made += (await photos.reducePhoto(source)).width === 320 ? 1 : 0;
          const { open } = seen();
          if (open.bitmaps || open.urls || open.workers) leftOpen.push({ photo: i + 1, ...open });
        }
        return { leftOpen, made, seen: seen() };
      }, kind),
    );
    expect(made).toBe(50);
    expect(seen.total).toEqual(total);
    expect(leftOpen).toEqual([]);
  });

  test("photos handed over together are processed one at a time, past ones that fail", async () => {
    const { reduced, seen } = await withPage((page) =>
      page.evaluate(async () => {
        const [first, second, third] = await Promise.all([
          photos.photo(640, 480),
          photos.photo(480, 640),
          photos.photo(320, 320),
        ]);
        const letter = new Blob(["a letter from Penelope"], { type: "image/jpeg" });
        // No canvas has this size, so this one fails while it is processed.
        const impossible = { ...photos.PHOTO_PRESET, maxEdge: Number.NaN };
        const seen = photos.watch();
        const reduced = await Promise.all([
          photos.reduce(first),
          photos.reduce(letter),
          photos.reduce(first, impossible),
          photos.reduce(second),
          photos.reduce(third),
        ]);
        return { reduced, seen: seen() };
      }),
    );
    expect(reduced.map((one) => ("reason" in one ? one.reason : one.height))).toEqual([
      480,
      "unreadable",
      "failed",
      640,
      320,
    ]);
    expect(seen.mostWorkers).toBe(1);
    expect(seen.total.workers).toBe(5);
    expect(seen.open).toEqual(NOTHING_OPEN);
  });

  test("an unreadable, incomplete or black picture is an error, never a photo", async () => {
    const { results, open } = await withPage((page) =>
      page.evaluate(async () => {
        const black = "#000";
        const whole = await photos.photo(1200, 900);
        const files = {
          empty: new Blob([], { type: "image/jpeg" }),
          text: new Blob(["a letter from Penelope"], { type: "image/jpeg" }),
          brokenOff: whole.slice(0, whole.size / 2),
          transparent: await photos.photo(64, 48, {
            corners: ["red", "green", "transparent", "yellow"],
            type: "image/png",
          }),
          black: await photos.photo(640, 480, { corners: [black, black, black, black] }),
          nearlyBlack: await photos.photo(640, 480, { corners: [black, black, black, "#0a0a0a"] }),
        };
        const seen = photos.watch();
        const results: Record<string, unknown> = {};
        for (const [name, file] of Object.entries(files)) {
          const result = await photos.reduce(file);
          results[name] = "reason" in result ? result : result.width;
        }
        return { results, open: seen().open };
      }),
    );
    const unreadable = { reason: "unreadable", message: "This photo could not be read." };
    expect(results).toEqual({
      empty: unreadable,
      text: unreadable,
      brokenOff: unreadable,
      transparent: unreadable,
      black: { reason: "blank", message: "This photo came out black." },
      nearlyBlack: 640,
    });
    expect(open).toEqual(NOTHING_OPEN);
  });

  test.each([
    ["draws nothing", "drawImage = () => {}", "unreadable", "This photo could not be read."],
    [
      "cannot be read back",
      "getImageData = () => { throw new RangeError('out of memory'); }",
      "failed",
      "This browser could not make a smaller copy of the photo.",
    ],
  ] as const)(
    "a canvas that %s gives an error and no black photo",
    async (_name, broken, reason, message) => {
      const { result, open } = await withPage(async (page) => {
        await page.evaluate(`CanvasRenderingContext2D.prototype.${broken}; 0`);
        return page.evaluate(async (broken) => {
          photos.startWorkersWith(`OffscreenCanvasRenderingContext2D.prototype.${broken};`);
          const photo = await photos.photo(640, 480);
          const seen = photos.watch();
          return { result: await photos.reduce(photo), open: seen().open };
        }, broken);
      });
      expect(result).toEqual({ reason, message });
      expect(open).toEqual(NOTHING_OPEN);
    },
  );

  test("a video gives the frame it shows at the call, dated now", async () => {
    const taken = await withPage(async (page) => {
      await page.clock.setFixedTime("2026-07-12T12:00:00Z");
      return page.evaluate(async () => {
        const camera = await photos.video(640, 480);
        await camera.show(["red", "green", "blue", "yellow"]);
        // A photo ahead of it keeps the worker busy, so the shot is processed after the video moved on.
        const large = await photos.photo(4032, 3024);
        const seen = photos.watch();
        const ahead = photos.reduce(large);
        while (!seen().open.workers) await new Promise((resolve) => setTimeout(resolve));
        const shot = photos.reducePhoto(camera.element);
        await camera.show(["yellow", "yellow", "red", "red"]);
        await ahead;
        const { blob, width, height, capturedAt } = await shot;
        return { width, height, capturedAt, corners: await photos.cornersOf(blob) };
      });
    });
    expect(taken).toEqual({
      width: 640,
      height: 480,
      capturedAt: Date.parse("2026-07-12T12:00:00Z"),
      corners: ["red", "green", "blue", "yellow"],
    });
  });

  test("a video without a picture yet is an error", async () => {
    const result = await withPage((page) =>
      page.evaluate(() => photos.reduce(document.createElement("video"))),
    );
    expect(result).toEqual({ reason: "unreadable", message: "This photo could not be read." });
  });

  test("sharpening raises the contrast of an edge alone, and a lower quality gives a smaller file", async () => {
    const { off, on, coarse } = await withPage((page) =>
      page.evaluate(async () => {
        const canvas = document.createElement("canvas");
        [canvas.width, canvas.height] = [400, 100];
        const context = canvas.getContext("2d")!;
        context.fillStyle = "rgb(80 80 80)";
        context.fillRect(0, 0, 200, 100);
        context.fillStyle = "rgb(160 160 160)";
        context.fillRect(200, 0, 200, 100);
        const photo = await new Promise<Blob>((resolve) =>
          canvas.toBlob((blob) => resolve(blob!), "image/png"),
        );
        const measure = async (quality: number, sharpen: number) => {
          const { blob } = await photos.reducePhoto(photo, { maxEdge: 400, quality, sharpen });
          context.drawImage(await createImageBitmap(blob), 0, 0);
          const row = context.getImageData(0, 50, 400, 1).data.filter((_, i) => i % 4 === 0);
          return {
            bytes: blob.size,
            darkest: Math.min(...row),
            lightest: Math.max(...row),
            far: row[20]!,
          };
        };
        return { off: await measure(1, 0), on: await measure(1, 1), coarse: await measure(0.5, 1) };
      }),
    );
    expect(off).toMatchObject({ darkest: 80, lightest: 160, far: 80 });
    // A quarter of a 3×3 blur lies across the edge: 80 / 4 = 20 either way, give or take the JPEG.
    expect(on.far).toBe(80);
    expect(on.darkest).toBeWithin(57, 64);
    expect(on.lightest).toBeWithin(177, 184);
    expect(coarse.bytes).toBeLessThan(on.bytes);
  });
});
