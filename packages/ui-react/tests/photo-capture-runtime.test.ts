/**
 * Capture mode in real Chromium with the browser's fake camera (#6585): the
 * public ChatPage, the real host with its photo-set routes, and a scripted
 * agent that keeps what it was given. Everything between the tap on Camera and
 * the agent's message is the product's. What the photos' own state machine
 * does with refusals and lost answers is `photo-capture.test.ts`. Odysseus
 * fixtures, no key, no network.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { BrowserContext, Page, Request as BrowserRequest } from "playwright";
import {
  DOWNSCALE_MAX_EDGE,
  type ChatSession,
  type PhotoSetPhotosResponse,
} from "@schlessera/brain-ui-sdk/protocol";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { launchTestBrowser } from "../../../tests/helpers/browser-launch.js";
import { until } from "../../../tests/helpers/until.js";
import { makeFakeBackend, resultFrame } from "../../ui-server/tests/helpers/fake-backend.js";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import type { PhotosPage } from "./fixtures/photo-capture-client.js";
import { chromePath, startRuntimeHost, type RuntimeHost } from "./fixtures/runtime-host";

const FILE = "photo-capture-runtime.test.ts";
const executablePath = chromePath(FILE);

declare const photosPage: PhotosPage;

const chromeArgs = [
  "--no-sandbox",
  "--disable-dev-shm-usage",
  "--use-fake-device-for-media-stream",
  "--use-fake-ui-for-media-stream",
  "--js-flags=--expose-gc",
];

let host: RuntimeHost;
/** What the agent was given, one per message. */
const turns: StartTurnRequest[] = [];
/** The agent's chats. A page asks for them before photos leave a message that another device sent. */
const chats: ChatSession[] = [];

/** One browser of one owner, and what it asked of the host. */
interface Scene {
  context: BrowserContext;
  page: Page;
  /** `METHOD path` of every call to the photo routes, in order. */
  calls: string[];
  /** Every full photo GET, including repeats and requests outside image elements. */
  downloads: { url: string; destination: string | null }[];
  /** Holds these calls before the host sees them, until `release`. Files of the app as well. */
  hold(call: RegExp): void;
  /** How many are held now. */
  waiting(): number;
  release(): void;
  /** Marks this scene signed out so later API requests receive 401. */
  signOut(): void;
}
/** Per-scene request state, bound to its browser context by a scene header so late requests cannot bleed across scenes. */
const SCENE_HEADER = "x-photo-scene";
let nextSceneId = 0;
interface SceneState extends Pick<Scene, "calls" | "downloads"> {
  held: RegExp | null;
  waiting: (() => void)[];
  signedOut: boolean;
  closed: boolean;
}
const scenes = new Map<string, SceneState>();

const isPhotoRead = (call: string) => /^GET .*\/photos\/\d+$/.test(call);

beforeAll(async () => {
  if (!executablePath) return;
  host = await startRuntimeHost({
    file: FILE,
    executablePath,
    packages: ["ui-react", "ui-server", "core"],
    scratchPrefix: "odysseus-photo-capture-",
    client: join(import.meta.dir, "fixtures/photo-capture-client.ts"),
    splitting: true,
    page: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
    chromeArgs,
    app: {
      backend: makeFakeBackend({
        id: "photo-scripted",
        capabilities: { attachments: true },
        sessions: chats,
        async startTurn(req) {
          turns.push(req);
          const sessionId = req.sessionId ?? `voyage-${turns.length}`;
          if (!req.sessionId)
            chats.push({
              id: sessionId,
              title: "Photos from Ithaca",
              createdAt: Date.now(),
              lastActiveAt: Date.now(),
              totalCostUsd: 0,
              numTurns: 1,
            });
          req.bridge.emit({ type: "session_info", sessionId, isNew: !req.sessionId });
          req.bridge.emit(resultFrame(sessionId));
        },
      }),
      config: ({ brain, db }) => testServerConfig({ brain, db }),
      fetch: (app) => async (request: Request, server?: object) => {
        const { pathname } = new URL(request.url);
        const sceneId = request.headers.get(SCENE_HEADER);
        const scene = sceneId ? scenes.get(sceneId) : undefined;
        if (!scene)
          return sceneId ? new Response(null, { status: 503 }) : app.fetch(request, server);
        if (scene.closed) return new Response(null, { status: 503 });
        const call = `${request.method} ${pathname}`;
        const photos = /\/photo-set$|^\/api\/attachments\/[^/]+\/(photos|finish|reopen)/.test(
          pathname,
        );
        if (photos) {
          scene.calls.push(call);
          if (isPhotoRead(call))
            scene.downloads.push({
              url: request.url,
              destination: request.headers.get("sec-fetch-dest"),
            });
        }
        if ((photos || pathname.endsWith(".js")) && scene.held?.test(call))
          await new Promise<void>((resolve) => scene.waiting.push(resolve));
        if (scene.closed) return new Response(null, { status: 503 });
        if (scene.signedOut && pathname.startsWith("/api/"))
          return Response.json({ error: "UNAUTHENTICATED" }, { status: 401 });
        return app.fetch(request, server);
      },
    },
  });
  // Chromium never asks again for a file it could not load (#6689), so this page fails in its place.
  const client = join(host.assets, "client.js");
  const code = await Bun.file(client).text();
  expect(code.split('import("./draft-photos-')).toHaveLength(2);
  await Bun.write(
    client,
    code.replace('import("./draft-photos-', 'photosPage.code("./draft-photos-'),
  );
}, 180_000);
afterAll(() => host?.close());

async function openPhone(browser = host.browser, sceneId?: string) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    ...(sceneId ? { extraHTTPHeaders: { [SCENE_HEADER]: sceneId } } : {}),
  });
  try {
    const page = await context.newPage();
    await page.goto(host.origin);
    await page.waitForFunction(() => photosPage.ready());
    return { context, page };
  } catch (error) {
    await context.close().catch(() => {});
    throw error;
  }
}

async function withPhone(
  run: (scene: Scene) => Promise<void>,
  browser = host.browser,
): Promise<void> {
  const sceneId = String(++nextSceneId);
  const own: SceneState = {
    calls: [],
    downloads: [],
    held: null,
    waiting: [],
    signedOut: false,
    closed: false,
  };
  scenes.set(sceneId, own);
  let context: BrowserContext | undefined;
  const releaseWaiting = () => {
    own.held = null;
    for (const go of own.waiting.splice(0)) go();
  };
  try {
    const opened = await openPhone(browser, sceneId);
    context = opened.context;
    await run({
      context,
      page: opened.page,
      calls: own.calls,
      downloads: own.downloads,
      hold: (call) => {
        own.held = call;
      },
      waiting: () => own.waiting.length,
      release: releaseWaiting,
      signOut: () => {
        own.signedOut = true;
      },
    });
  } finally {
    // Mark closed and release held requests with 503 before closing the context so
    // teardown cannot deadlock with a pending route/request or trigger finished-set reads.
    own.closed = true;
    releaseWaiting();
    try {
      await context?.close();
    } finally {
      releaseWaiting();
      scenes.delete(sceneId);
    }
  }
}

const screen = (page: Page) => page.locator("[data-photo-capture]");
const shutter = (page: Page) => screen(page).getByRole("button", { name: "Take photo" });
const finish = (page: Page) => screen(page).getByRole("button", { name: "Finish" });
const field = (page: Page) => page.locator("textarea");

/** Attach, then Camera. */
async function openCamera(page: Page) {
  await page.getByRole("button", { name: /^Attach/ }).click();
  await page.getByText("Camera", { exact: true }).click();
}
/** The path of the file with capture mode: only the uploads read this answer of the host. */
async function captureCode(): Promise<string> {
  const files = await Array.fromAsync(new Bun.Glob("*.js").scan(host.assets));
  const found: string[] = [];
  for (const file of files)
    if ((await Bun.file(join(host.assets, file)).text()).includes("PHOTO_NUMBER_TAKEN"))
      found.push(`/${file}`);
  expect(found).toHaveLength(1);
  return found[0]!;
}
/** Takes photos one after another; each is accepted before the next press. */
async function take(page: Page, from: number, to = from) {
  for (let n = from; n <= to; n++) {
    await shutter(page).click();
    await screen(page)
      .getByRole("button", { name: `Last: photo ${n}` })
      .waitFor();
  }
}
const stored = (scene: Scene) =>
  scene.calls
    .filter((call) => /^PUT .*\/photos\/\d+$/.test(call))
    .map((call) => Number(call.split("/").at(-1)));
/** Numbers of the photos the page read back from the host, from the call at `since` on. */
const readBack = (scene: Scene, since = 0) => [
  ...new Set(
    scene.calls
      .slice(since)
      .filter(isPhotoRead)
      .map((call) => Number(call.split("/").at(-1))),
  ),
];

/** Hold only the page's thumbnail decode. Reduction and uploads carry on (#6834). */
const holdThumbnail = (page: Page, onlyNext = false) =>
  page.evaluateHandle((once) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap")!;
    const decode = globalThis.createImageBitmap.bind(globalThis);
    const gate = Promise.withResolvers<void>();
    const restore = () => Object.defineProperty(globalThis, "createImageBitmap", descriptor);
    let held = 0;
    Object.defineProperty(globalThis, "createImageBitmap", {
      ...descriptor,
      value: (...args: Parameters<typeof decode>) => {
        if (!(args[0] instanceof Blob) || args.length > 1) return decode(...args);
        if (once) restore();
        held++;
        return gate.promise.then(() => decode(...args));
      },
    });
    return {
      held: () => held,
      draw() {
        if (!once) restore();
        gate.resolve();
      },
      fail() {
        if (!once) restore();
        gate.reject(new Error("Cannot draw the thumbnail"));
      },
    };
  }, onlyNext);
/** What the host has of a set, from the host itself. */
const onHost = async (page: Page, setId: string) =>
  (await (
    await page.request.get(`${host.origin}/api/attachments/${setId}/photos`)
  ).json()) as PhotoSetPhotosResponse;
const upTo = (last: number) => Array.from({ length: last }, (_, i) => i + 1);

/** The attachments the agent was told of. */
function given(turn: StartTurnRequest): { photos?: number; missing?: string }[] {
  const [, block] = turn.prompt.split("<brain-attachments>\n");
  return JSON.parse(block!.split("\n").find((line) => line.startsWith("["))!);
}
const decoded = async (img: HTMLImageElement) => {
  await img.decode();
  return img.currentSrc;
};
const line = (page: Page) => screen(page).locator(".bk-photo-status");
const item = (page: Page) => page.locator("[data-photo-set-item]");
const set = (page: Page) => page.evaluate(() => photosPage.set());
const cameras = (page: Page) => page.evaluate(() => photosPage.cameras());
const photosHeld = (page: Page) => page.evaluate(() => photosPage.photosHeld());
/** The notice that the camera's code could not be loaded. */
const noCode = (page: Page) => page.locator('[data-lazy-chunk-error="photo-capture"]');
/** Capture mode did not open, and asked for no camera, though its code has run. */
async function staysOff(page: Page, code: string) {
  // Asks for the same code, so it is answered once that has run.
  await page.evaluate((name) => import(name), code);
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
  );
  expect(await page.evaluate(() => photosPage.asked().length)).toBe(0);
  expect(await screen(page).count()).toBe(0);
}

/** Sends what is in the message field and waits for the agent's turn. */
async function send(page: Page, text: string) {
  const before = turns.length;
  await field(page).fill(text);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await until(() => turns.length > before, "the agent's turn", 20_000);
  return turns[before]!;
}

describe.skipIf(!executablePath)("a message with photos", () => {
  test("thirty photos, one of them deleted, reach the agent as one attachment of 29 in the order they were taken", async () => {
    await withPhone(async (scene) => {
      const { page } = scene;
      await openCamera(page);
      await take(page, 1, 30);
      await screen(page)
        .getByRole("button", { name: /Review photos/ })
        .click();
      const review = page.locator('[data-photo-set-viewer="review"]');
      await page.keyboard.press("Home");
      await review.getByRole("radio", { name: "Photo 7", exact: true }).click();
      await review.getByRole("button", { name: "Delete photo 7" }).click();
      await review.getByRole("button", { name: "Back to camera" }).click();
      await finish(page).click();
      await item(page).getByText("29 photos", { exact: true }).waitFor();
      const { fileId } = (await set(page))!;

      const turn = await send(page, "List every label with its pier.");
      expect(turn.prompt).toContain("List every label with its pier.");
      expect(given(turn)).toEqual([expect.objectContaining({ photos: 29, missing: "7" })]);
      const { photos, sheets, deleted } = await onHost(page, fileId);
      expect(photos.map((p) => p.number)).toEqual(upTo(30).filter((n) => n !== 7));
      expect(deleted).toEqual([7]);
      expect(sheets.length).toBeGreaterThan(0);
      const times = photos.map((p) => p.capturedAt!);
      expect(times, "in the order they were taken").toEqual([...times].sort((a, b) => a - b));
      expect(new Set(times).size).toBe(29);
      expect(await item(page).count(), "the composer is empty again").toBe(0);
    });
  }, 120_000);

  test("four photos reach the agent from what the host has, not from the page's small copies", async () => {
    await withPhone(async ({ page }) => {
      await openCamera(page);
      await take(page, 1, 4);
      await finish(page).click();
      await page.waitForFunction(() => photosPage.set()?.state === "finished");
      const { photos } = await onHost(page, (await set(page))!.fileId);
      const { attachments } = await send(page, "Which jars are cracked?");
      const sizes = await page.evaluate(
        (images) =>
          Promise.all(
            images.map(async (data) => {
              const blob = await (await fetch(`data:image/jpeg;base64,${data}`)).blob();
              const { width, height } = await createImageBitmap(blob);
              return { width, height };
            }),
          ),
        attachments!.map(({ data }) => data),
      );
      // As any picture is sent: scaled down from the stored photo, which is far larger than a copy.
      const scaled = photos.map(({ width, height }) => {
        const scale = Math.min(1, DOWNSCALE_MAX_EDGE / Math.max(width, height));
        return { width: Math.round(width * scale), height: Math.round(height * scale) };
      });
      expect(scaled[0]!.width).toBe(DOWNSCALE_MAX_EDGE);
      expect(sizes).toEqual(scaled);
    });
  }, 60_000);

  test("Send waits for a photo that is still uploading, then goes out by itself with the text of that moment", async () => {
    await withPhone(async ({ page, hold, release }) => {
      await openCamera(page);
      await take(page, 1);
      await line(page).getByText("1 photo · all stored").waitFor();
      hold(/PUT .*\/photos\/2$/);
      await take(page, 2);
      await finish(page).click();
      const before = turns.length;
      await field(page).fill("Which jars");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.getByText("sends when 1 photo is stored").waitFor();
      await field(page).fill("Which jars are cracked?");
      expect(turns.length).toBe(before);
      release();
      await until(() => turns.length > before, "the agent's turn", 20_000);
      expect(turns[before]!.prompt).toContain("Which jars are cracked?");
      expect(given(turns[before]!)).toEqual([expect.objectContaining({ photos: 2 })]);
    });
  }, 60_000);
});

describe.skipIf(!executablePath)("photos and the first frame of a connection (#6276)", () => {
  test("Send waits for both after a reconnect, and the message goes out once with every photo", async () => {
    await withPhone(async ({ page, calls, hold, waiting, release }) => {
      // A host that names no login with its probe: only its socket's first frame says whose page this is.
      await page.route("**/api/vpn-check", async (route) => {
        const response = await route.fetch();
        const headers = response.headers();
        delete headers["x-brain-principal"];
        await route.fulfill({ response, headers });
      });
      await page.addInitScript(() => {
        const pending: (() => void)[] = [];
        let held = false;
        const sockets = {
          drop: () => {},
          hold: () => {
            held = true;
          },
          release() {
            held = false;
            for (const deliver of pending.splice(0)) deliver();
          },
        };
        Object.assign(window, { sockets });
        window.WebSocket = class extends WebSocket {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            sockets.drop = () => this.close();
            this.addEventListener("message", (event) => {
              if (!event.isTrusted || !held) return;
              event.stopImmediatePropagation();
              pending.push(() =>
                this.dispatchEvent(new MessageEvent("message", { data: event.data })),
              );
            });
          }
        };
      });
      await page.reload();
      await page.waitForFunction(() => photosPage.ready());
      await openCamera(page);
      await take(page, 1);
      await line(page).getByText("1 photo · all stored").waitFor();
      hold(/PUT .*\/photos\/2$/);
      await take(page, 2);
      await finish(page).click();
      const before = turns.length;
      await field(page).fill("Which jars");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.getByText("sends when 1 photo is stored").waitFor();
      await until(() => waiting() === 1, "the second photo on its way");

      await page.evaluate("sockets.hold(); sockets.drop()");
      await page.waitForFunction(() => photosPage.unsettled());
      const answered = page.waitForResponse((r) => r.request().method() === "PUT");
      const asked = calls.length;
      release();
      await answered;
      expect(await field(page).inputValue(), "the message is still in the field").toBe(
        "Which jars",
      );
      expect(turns.length).toBe(before);
      await field(page).fill("Which jars are cracked?");
      // Pressing Enter does not get past the connection either.
      await field(page).press("Enter");
      expect(await photosHeld(page)).toBe(true);
      expect(turns.length).toBe(before);
      // The login may be another one now, so the photos' next call waits too.
      expect(calls.slice(asked), "no call for the photos before the first frame").toEqual([]);

      await page.evaluate("sockets.release()");
      await until(() => turns.length > before, "the agent's turn", 20_000);
      expect(turns[before]!.prompt).toContain("Which jars are cracked?");
      expect(given(turns[before]!)).toEqual([expect.objectContaining({ photos: 2 })]);
      await page.waitForFunction(() => !photosPage.hasDraft());
      expect(turns.length, "sent once").toBe(before + 1);
    });
  }, 60_000);
});

describe.skipIf(!executablePath)("a photo that can't be processed", () => {
  test("is named in the message when it was the only one and Finish came first", async () => {
    await withPhone(async (scene) => {
      const { page, calls } = scene;
      await openCamera(page);
      await page.evaluate(() => photosPage.spoil());
      await take(page, 1);
      await finish(page).click();
      await item(page).waitFor();
      await page.evaluate(() => photosPage.spoiledShow());
      const note = page
        .getByRole("alert")
        .filter({ hasText: "Photo 1 didn't work. Take it again." });
      await note.waitFor();
      expect(await item(page).count(), "no photo is left").toBe(0);
      expect(calls, "the host never heard of it").toEqual([]);
      await note.getByRole("button", { name: "Dismiss" }).click();
      await note.waitFor({ state: "detached" });

      await openCamera(page);
      await take(page, 1);
      await line(page).getByText("1 photo · all stored").waitFor();
    });
  }, 60_000);

  test("stops a Send that waits for it, and the message goes without it when Send is pressed again", async () => {
    await withPhone(async ({ page }) => {
      await openCamera(page);
      await take(page, 1);
      await line(page).getByText("1 photo · all stored").waitFor();
      await page.evaluate(() => photosPage.spoil());
      await take(page, 2);
      await finish(page).click();
      const before = turns.length;
      await field(page).fill("Which jars are cracked?");
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await page.getByText("sends when 1 photo is stored").waitFor();
      await page.evaluate(() => photosPage.spoiledShow());
      await page
        .getByText("Your draft is kept. A photo didn't work. Take it again, or send without it.")
        .waitFor();
      await item(page)
        .getByRole("button", { name: "Open 1 photo" })
        .getByText("Photo 2 didn't work")
        .waitFor();
      expect(await field(page).inputValue()).toBe("Which jars are cracked?");
      expect(turns.length, "nothing went out").toBe(before);

      const turn = await send(page, "Which jars are cracked?");
      expect(given(turn)).toEqual([expect.objectContaining({ photos: 1 })]);
    });
  }, 60_000);
});

describe.skipIf(!executablePath)("taking photos", () => {
  test("the shutter takes five more photos while the first one's upload has no answer", async () => {
    await withPhone(async (scene) => {
      const { page } = scene;
      scene.hold(/PUT .*\/photos\/1$/);
      await openCamera(page);
      await take(page, 1, 6);
      await line(page).getByText("6 photos · 6 uploading").waitFor();
      expect(stored(scene), "only the first is out").toEqual([1]);
      scene.release();
      await line(page).getByText("6 photos · all stored").waitFor();
      expect(stored(scene).sort()).toEqual(upTo(6));
    });
  }, 60_000);

  test("photos taken offline wait, are not called stored, and are uploaded once each when the connection is back", async () => {
    await withPhone(async (scene) => {
      const { page, context } = scene;
      await openCamera(page);
      await take(page, 1, 2);
      await line(page).getByText("2 photos · all stored").waitFor();
      await context.setOffline(true);
      await take(page, 3, 5);
      await line(page).getByText("5 photos · 3 waiting for connection").waitFor();
      expect((await set(page))!.count).toBe(2);
      expect(stored(scene).sort()).toEqual([1, 2]);
      await context.setOffline(false);
      await line(page).getByText("5 photos · all stored").waitFor();
      expect(stored(scene).sort()).toEqual(upTo(5));
      const { fileId } = (await set(page))!;
      expect((await onHost(page, fileId)).photos.map((p) => p.number)).toEqual(upTo(5));
    });
  }, 60_000);

  test("offline removal holds only the first photo whose upload answer was lost (#6834)", async () => {
    await withPhone(async (scene) => {
      const { page, context } = scene;
      const first = /\/photos\/1(?:\?|$)/;
      let accepted = false;
      await page.route(
        first,
        async (route) => {
          accepted = (await route.fetch()).ok();
          await context.setOffline(true);
          await route.abort("failed");
        },
        { times: 1 },
      );
      await openCamera(page);
      await take(page, 1);
      await line(page).getByText("1 photo · 1 waiting for connection").waitFor();
      expect(accepted).toBe(true);
      await take(page, 2, 10);
      await page.waitForFunction(() => photosPage.thumbnails() === 10);
      expect(await page.evaluate(() => photosPage.heldPictures())).toBe(10);
      await finish(page).click();
      const thumbnails = await page.evaluateHandle(() => photosPage.watchThumbnails());
      expect(await thumbnails.evaluate((count) => count())).toEqual({ strip: 10, last: true });
      await item(page).getByRole("button", { name: "Remove 10 photos" }).click();
      await item(page).getByRole("button", { name: "Remove", exact: true }).click();
      await item(page).waitFor({ state: "detached" });
      expect(stored(scene)).toEqual([1]);
      expect(await thumbnails.evaluate((count) => count()), "DISCARDED_THUMBNAILS").toEqual({
        strip: 0,
        last: false,
      });
      await thumbnails.dispose();
      expect(
        await page.evaluate(() => photosPage.heldPictures()),
        "ONLY_THE_UNCERTAIN_UPLOAD",
      ).toBe(1);
      expect((await page.evaluate(() => photosPage.urls())).now).toBe(0);
      expect(await page.evaluate(() => photosPage.heldCopies())).toEqual([]);
      await field(page).fill("List every label.");
      expect(await page.locator('[data-draft-save="saved"]').count()).toBe(0);
      const retry = page.waitForResponse(
        (response) => first.test(response.url()) && response.request().method() === "PUT",
      );
      await context.setOffline(false);
      const response = await retry;
      expect(response.ok()).toBe(true);
      await response.finished();
      await page.locator('[data-draft-save="saved"]').waitFor();
      expect(await field(page).inputValue()).toBe("List every label.");
      expect(stored(scene)).toEqual([1, 1]);
      expect(scene.calls.filter((call) => call.startsWith("DELETE"))).toEqual([]);
      expect(await page.evaluate(() => photosPage.heldPictures())).toBe(0);
      expect(await item(page).count()).toBe(0);
      expect(readBack(scene), "NO_PREVIEW_OF_A_REMOVED_SET").toEqual([]);
    });
  }, 60_000);

  test.each(["open", "finished"])(
    "after a discarded upload loses to another page's %s set, capture continues (#6846)",
    async (state) => {
      await withPhone(async (scene) => {
        const { page, calls } = scene;
        const before = turns.length;
        const original = "List every label.";
        const edit = "Which jar is cracked?";
        await field(page).fill(original);
        await page.locator('[data-draft-save="saved"]').waitFor();

        const offered = Promise.withResolvers<BrowserRequest>();
        const held = Promise.withResolvers<void>();
        const uploads: BrowserRequest[] = [];
        await page.route(/\/photos\/\d+(?:\?|$)/, async (route) => {
          const request = route.request();
          if (request.method() === "PUT") {
            uploads.push(request);
            if (uploads.length === 1) {
              offered.resolve(request);
              await held.promise;
            }
          }
          await route.continue();
        });
        await openCamera(page);
        await take(page, 1);
        const discarded = await offered.promise;
        const base = discarded.url().split("/photos/")[0]!;
        const remote = (await picture(page)).buffer;
        const key = crypto.randomUUID();
        try {
          await finish(page).click();
          await item(page).getByRole("button", { name: "Remove 1 photo" }).click();
          await item(page).waitFor({ state: "detached" });
          await field(page).fill(edit);
          expect(await set(page)).toBeNull();
          expect((await page.evaluate(() => photosPage.urls())).now).toBe(0);
          const won = await page.request.put(`${base}/photos/1`, {
            headers: { "Content-Type": "image/jpeg", "Idempotency-Key": key },
            data: remote,
          });
          expect(won.status()).toBe(201);
          if (state === "finished")
            expect((await page.request.post(`${base}/finish`)).status()).toBe(200);
        } finally {
          held.resolve();
        }
        const late = (await discarded.response())!;
        expect(late.status()).toBe(409);
        expect(await late.json()).toMatchObject(
          state === "finished"
            ? { error: "PHOTO_SET_CLOSED", reason: "finished" }
            : { error: "PHOTO_NUMBER_TAKEN", lastNumber: 1 },
        );
        await page.locator('[data-draft-save="conflict"]').waitFor();
        expect(await field(page).inputValue()).toBe(edit);
        expect(await item(page).count()).toBe(0);
        expect(readBack(scene)).toEqual([]);

        // Give the new camera shot different pixels from both earlier pictures.
        await page.evaluate(() => photosPage.fixedPhotos());
        await openCamera(page);
        const creates = () => calls.filter((call) => call.endsWith("/photo-set"));
        await shutter(page).click();
        await until(
          () => stored(scene).includes(2) || creates().length >= 4,
          () => calls,
          20_000,
        );
        expect(stored(scene), "NEW_CAPTURE_GOES_THROUGH").toContain(2);
        await line(page).getByText("2 photos · all stored").waitFor();
        await finish(page).click();
        await page.waitForFunction(() => photosPage.set()?.state === "finished");
        const setId = base.split("/").at(-1)!;
        expect(await set(page)).toMatchObject({ fileId: setId, count: 2, lastNumber: 2 });
        expect(creates()).toHaveLength(2);
        expect(creates()[1]).toBe(creates()[0]);
        expect(calls.filter((call) => call.endsWith("/reopen"))).toHaveLength(
          state === "finished" ? 1 : 0,
        );
        expect(calls.some((call) => call.startsWith("DELETE"))).toBe(false);
        expect(stored(scene), "ONE_NEW_UPLOAD").toEqual([1, 1, 2]);
        expect(uploads).toHaveLength(2);
        const fresh = uploads[1]!;
        expect((await fresh.response())!.status()).toBe(201);
        const keys = uploads.map((request) => request.headers()["idempotency-key"]);
        expect(keys.every(Boolean)).toBe(true);
        expect(new Set([key, ...keys]).size).toBe(3);
        const bytes = fresh.postDataBuffer()!;
        expect(discarded.postDataBuffer()!.equals(remote)).toBe(false);
        expect(bytes.equals(discarded.postDataBuffer()!)).toBe(false);
        expect(bytes.equals(remote)).toBe(false);
        const saved = await onHost(page, setId);
        expect(saved.photos.map((p) => p.number)).toEqual([1, 2]);
        expect(saved.deleted).toEqual([]);
        for (const [number, expected] of [
          [1, remote],
          [2, bytes],
        ] as const) {
          const response = await page.request.get(`${base}/photos/${number}`);
          expect(response.status()).toBe(200);
          expect((await response.body()).equals(expected)).toBe(true);
        }

        // A later edit meets the other page's revision. Only a choice can replace it.
        const url = `${host.origin}/api/drafts/${saved.draft!.draftId}`;
        const keepEdit = async () => {
          await page
            .getByRole("button", { name: /^Draft: Draft changed on another device/ })
            .click();
          await page.getByRole("button", { name: "Compare drafts" }).click();
          const sheet = page.locator("[data-compare-drafts]");
          expect(await sheet.locator('[data-compare-side="this"] p').textContent()).toBe(edit);
          expect(await sheet.locator('[data-compare-side="other"] p').textContent()).toBe(original);
          const save = page.waitForResponse(
            (r) => r.url() === url && r.request().method() === "PUT",
          );
          await sheet.getByRole("button", { name: "Keep this device's" }).click();
          return save;
        };
        let answer = await keepEdit();
        if (answer.status() === 409) {
          // Reopening moves the draft on again after the first comparison was offered.
          expect(state).toBe("finished");
          expect(await answer.json()).toMatchObject({
            error: "DRAFT_CONFLICT",
            current: { revision: saved.draft!.revision, text: original },
          });
          answer = await keepEdit();
        }
        expect(answer.status()).toBe(200);
        await page.locator('[data-draft-save="saved"]').waitFor();
        const draft = await page.request.get(url);
        expect(await draft.json()).toMatchObject({
          text: edit,
          revision: saved.draft!.revision + 1,
          files: [{ fileId: setId }],
        });
        expect(turns).toHaveLength(before);
      });
    },
    60_000,
  );

  test("the shutter stops at the set's size limit, and every photo it took is stored", async () => {
    // Two stored photos and two reservations of 1.25 need 4.5 photos'
    // worth of space. After measuring the third, one more needs only 4.25.
    for (const [capacity, taken] of [
      [4.375, 4],
      [4.125, 3],
    ] as const) {
      await withPhone(async (scene) => {
        const { page } = scene;
        const size = await page.evaluate(() => photosPage.fixedPhotos());
        const limit = Math.floor(size * capacity);
        expect(limit).toBeGreaterThanOrEqual(1_500_000);
        await page.evaluate((bytes) => photosPage.limit(bytes), limit);
        await openCamera(page);
        await take(page, 1);
        await line(page).getByText("1 photo · all stored").waitFor();
        await take(page, 2);
        await line(page).getByText("2 photos · all stored").waitFor();
        await take(page, 3);
        const full = screen(page)
          .getByText("These photos have reached 150 MB, the most one set can hold.")
          .first();
        await full.waitFor();
        expect(await shutter(page).isDisabled(), "third photo still processing").toBe(true);
        await page.evaluate(() => photosPage.releaseRead());
        await line(page).getByText("3 photos · all stored").waitFor();
        if (taken === 4) {
          expect(await shutter(page).isEnabled(), "measurement freed space").toBe(true);
          await take(page, 4);
          await line(page).getByText("4 photos · all stored").waitFor();
        }

        await full.waitFor();
        expect(await shutter(page).isDisabled(), "settled size limit").toBe(true);
        await shutter(page).evaluate((button) =>
          button.addEventListener("click", () => button.setAttribute("data-pressed", ""), {
            once: true,
          }),
        );
        await shutter(page).click({ force: true });
        expect(
          await shutter(page).getAttribute("data-pressed"),
          "forced press reached the shutter",
        ).toBe("");
        // A press starts the camera synchronously. A stale "all stored" label
        // or a host read could miss an extra photo still in the camera.
        expect(
          await page.evaluate(() => photosPage.exposures()),
          "no extra exposure at the settled limit",
        ).toBe(taken);
        expect(stored(scene), "one upload per press, in order").toEqual(upTo(taken));
        const { fileId, bytes } = (await set(page))!;
        const { photos } = await onHost(page, fileId);
        expect(photos.map((p) => p.number)).toEqual(upTo(taken));
        expect(photos.reduce((sum, p) => sum + p.bytes, 0)).toBe(bytes);
        expect(bytes).toBeLessThanOrEqual(limit);
      });
    }
  }, 120_000);

  test("across sixty photos full-size pictures last only until both storage and drawing finish", async () => {
    await withPhone(async (scene) => {
      const { page } = scene;
      const held = async () => ({
        urls: (await page.evaluate(() => photosPage.urls())).now,
        pictures: await page.evaluate(() => photosPage.heldPictures()),
      });
      const batch = async (from: number, last: number, holdUploads: boolean) => {
        if (holdUploads) scene.hold(/PUT/);
        await take(page, from, last - 1);
        await page.waitForFunction((n) => photosPage.thumbnails() === n, last - 1);
        const thumbnail = await holdThumbnail(page);
        try {
          await take(page, last);
          await page.waitForFunction((t) => t.held() === 1, thumbnail);
          if (holdUploads) {
            await line(page).getByText("5 uploading").waitFor();
            expect(await held(), "five are not stored").toEqual({ urls: 5, pictures: 5 });
            scene.release();
          }
          await line(page).getByText(`${last} photos · all stored`).waitFor();
          expect(await held(), `drawing photo ${last}`).toEqual({ urls: 1, pictures: 1 });
        } finally {
          scene.release();
          await thumbnail.evaluate((t) => t.draw());
          await thumbnail.dispose();
        }
        await page.waitForFunction((n) => photosPage.thumbnails() === n, last);
        expect(await held(), `${last} stored and drawn`).toEqual({ urls: 0, pictures: 0 });
      };
      await openCamera(page);
      for (let from = 1; from < 60; from += 20) {
        await batch(from, from + 14, false);
        await batch(from + 15, from + 19, true);
      }
      const copies = await page.evaluate(() => photosPage.heldCopies());
      expect(copies, "a small copy of each").toHaveLength(60);
      const { photos } = await onHost(page, (await set(page))!.fileId);
      const half = Math.max(photos[0]!.width, photos[0]!.height) / 2;
      expect([...new Set(copies)], "half as large as the stored photo").toEqual([half]);
    });
  }, 120_000);

  test("Finish draws the overview of thirty photos without a download, and again after one more", async () => {
    await withPhone(async (scene) => {
      const { page } = scene;
      await openCamera(page);
      await take(page, 1, 30);
      await line(page).getByText("30 photos · all stored").waitFor();
      const before = scene.calls.length;
      await finish(page).click();
      await page.waitForFunction(() => photosPage.set()?.state === "finished");
      const { fileId } = (await set(page))!;
      expect((await onHost(page, fileId)).sheets.flatMap((s) => s.photos)).toEqual(upTo(30));

      await page.getByRole("button", { name: /^Attach/ }).click();
      await page.getByText("Add to your 30 photos").click();
      await take(page, 31);
      await finish(page).click();
      // Until the new photo reopens the set on the host, it still reads as finished.
      await page.waitForFunction(() => {
        const set = photosPage.set();
        return set?.state === "finished" && set.count === 31;
      });
      expect((await onHost(page, fileId)).sheets.flatMap((s) => s.photos)).toEqual(upTo(31));
      expect(readBack(scene, before)).toEqual([]);
    });
  }, 120_000);

  test.each<[string, (scene: Scene) => Promise<unknown>]>([
    [
      "removes the set",
      async ({ page }) => {
        await item(page).getByRole("button", { name: "Remove 5 photos" }).click();
        await item(page).getByRole("button", { name: "Remove", exact: true }).click();
      },
    ],
    ["sends the message", ({ page }) => send(page, "Which jar is this?")],
    [
      "is signed out elsewhere",
      ({ page, signOut }) => {
        signOut();
        return page.evaluate(() => photosPage.call());
      },
    ],
    ["ends the app", ({ page }) => page.evaluate(() => photosPage.dispose())],
  ])(
    "no copy of a photo is held once the owner %s",
    async (_way, leave) => {
      await withPhone(async (scene) => {
        const { page } = scene;
        await openCamera(page);
        await take(page, 1, 5);
        await finish(page).click();
        await page.waitForFunction(() => photosPage.set()?.state === "finished");
        expect(await page.evaluate(() => photosPage.heldCopies())).toHaveLength(5);
        await leave(scene);
        let held = 5;
        for (const end = performance.now() + watchdogMs(5_000); held && performance.now() < end;)
          held = (await page.evaluate(() => photosPage.heldCopies())).length;
        expect(held).toBe(0);
      });
    },
    60_000,
  );

  test.each<[string, (scene: Scene) => Promise<unknown>]>([
    ["leaving the chat page", ({ page }) => page.evaluate(() => photosPage.leaveChat())],
    [
      "leaving the document",
      ({ page }) => page.evaluate(() => dispatchEvent(new PageTransitionEvent("pagehide"))),
    ],
    ["ending the app", ({ page }) => page.evaluate(() => photosPage.dispose())],
    [
      "signing out elsewhere",
      ({ page, signOut }) => {
        signOut();
        return page.evaluate(() => photosPage.call());
      },
    ],
    [
      "removing the set",
      async ({ page, hold }) => {
        // Remove it before the finished single photo gets a separate URL for the inline frame.
        hold(/POST .*\/finish$/);
        await finish(page).click();
        await item(page).getByRole("button", { name: "Remove 1 photo" }).click();
      },
    ],
  ])(
    "%s releases the photo even with its thumbnail held (#6834)",
    async (_way, leave) => {
      await withPhone(async (scene) => {
        const { page } = scene;
        await openCamera(page);
        const thumbnail = await holdThumbnail(page);
        try {
          await take(page, 1);
          await line(page).getByText("1 photo · all stored").waitFor();
          expect(await thumbnail.evaluate((t) => t.held())).toBe(1);
          expect((await page.evaluate(() => photosPage.urls())).now).toBe(1);
          await leave(scene);
          await page.waitForFunction(() => photosPage.urls().now === 0);
        } finally {
          await thumbnail.evaluate((t) => t.draw());
          await thumbnail.dispose();
        }
        expect(await page.evaluate(() => photosPage.urls())).toEqual({
          now: 0,
          most: 1,
          revocations: [1],
        });
      });
    },
    60_000,
  );

  test.each(["before", "after"])(
    "replacing the chat %s upload acknowledgement keeps both previews local (#6834)",
    async (when) => {
      await withPhone(async (scene) => {
        const { page } = scene;
        await openCamera(page);
        const thumbnail = await holdThumbnail(page);
        try {
          if (when === "before") scene.hold(/PUT .*\/photos\/1$/);
          await take(page, 1);
          if (when === "before") await until(() => scene.waiting() === 1, "the first upload");
          else await line(page).getByText("1 photo · all stored").waitFor();
          // Keep the finished set's separate inline image out of the preview counts.
          if (when === "after") scene.hold(/POST .*\/finish$/);
          await finish(page).click();
          const preview = item(page).locator("img");
          const original = await preview.elementHandle();
          await original.evaluate((img: HTMLImageElement) => img.decode());
          await page.evaluate(() => photosPage.remountChat());
          await original.waitForElementState("hidden");
          await original.dispose();
          await item(page).getByRole("button", { name: "Open 1 photo" }).click();
          const strip = page.getByRole("radio", { name: "Photo 1", exact: true }).locator("img");
          const sources = async () => [
            await preview.getAttribute("src"),
            await strip.getAttribute("src"),
          ];
          const local = [expect.stringMatching(/^blob:/), expect.stringMatching(/^blob:/)];
          expect(await sources(), "REMOUNTED_PREVIEWS_LOCAL").toEqual(local);
          if (when === "before") {
            scene.release();
            scene.hold(/POST .*\/finish$/);
          }
          await page.waitForFunction(() => photosPage.set()?.count === 1);
          expect(await thumbnail.evaluate((t) => t.held())).toBe(1);
          expect(await sources()).toEqual(local);
          for (const image of [preview, strip])
            await image.evaluate((img: HTMLImageElement) => img.decode());
          expect(readBack(scene)).toEqual([]);
          // The old view's open review must not keep the new view from finishing.
          if (when === "before") await page.evaluate(() => photosPage.remountChat());
          else await page.keyboard.press("Escape");
          await strip.waitFor({ state: "detached" });
          expect(await item(page).innerText(), "THE_REVIEW_ENDED").toContain("preparing overview");
        } finally {
          await thumbnail.evaluate((t) => t.draw());
          await thumbnail.dispose();
        }
        await page.waitForFunction(() => photosPage.thumbnails() === 1);
        expect(await page.evaluate(() => photosPage.urls())).toEqual({
          now: 0,
          most: 1,
          revocations: [1],
        });
        expect(readBack(scene)).toEqual([]);
      });
    },
    60_000,
  );

  test("returning before upload keeps Last and the strip local through acknowledgement (#6834)", async () => {
    await withPhone(async (scene) => {
      const { page } = scene;
      await send(page, "The ships are in.");
      await page.waitForFunction(() => photosPage.session() !== null);
      const ithaca = (await page.evaluate(() => photosPage.session()))!;
      await openCamera(page);
      await take(page, 1, 12);
      await line(page).getByText("12 photos · all stored").waitFor();
      await page.waitForFunction(() => photosPage.thumbnails() === 12);
      const thumbnail = await holdThumbnail(page);
      try {
        scene.hold(/PUT .*\/photos\/13$/);
        await take(page, 13);
        await until(() => scene.waiting() === 1, "the thirteenth upload");
        await page.evaluate(() => photosPage.show(null));
        await screen(page).waitFor({ state: "detached" });
        expect((await page.evaluate(() => photosPage.urls())).now).toBe(0);
        await page.evaluate((id) => photosPage.show(id), ithaca);
        await item(page).getByText("13 photos", { exact: true }).waitFor();
        await page.getByRole("button", { name: /^Attach/ }).click();
        await page.getByText("Add to your 13 photos").click();
        const last = screen(page).getByRole("button", { name: "Last: photo 13" });
        await last.waitFor();
        scene.release();
        await line(page).getByText("13 photos · all stored").waitFor();
        expect(await thumbnail.evaluate((t) => t.held())).toBe(1);
        const button = await last.locator("img").evaluate(decoded);
        await last.click();
        const strip = await page
          .getByRole("radio", { name: "Photo 13", exact: true })
          .locator("img")
          .evaluate(decoded);
        expect([button, strip], "BOTH_RETURNED_PREVIEWS_LOCAL").toEqual([
          expect.stringMatching(/^blob:/),
          expect.stringMatching(/^blob:/),
        ]);
        expect(readBack(scene)).not.toContain(13);
        await page.getByRole("button", { name: "Back to camera" }).click();
      } finally {
        scene.release();
        await thumbnail.evaluate((t) => t.draw());
        await thumbnail.dispose();
      }
      await page.waitForFunction(() => photosPage.thumbnails() === 13);
      const { now, revocations } = await page.evaluate(() => photosPage.urls());
      expect(now).toBe(0);
      expect(revocations, "one URL per photo and a fresh one on return").toEqual(Array(14).fill(1));
      expect(readBack(scene)).not.toContain(13);
    });
  }, 60_000);

  test("photos stay in the chat they were taken in when another one is opened", async () => {
    await withPhone(async ({ page, hold, release }) => {
      await send(page, "The ships are in.");
      await page.waitForFunction(() => photosPage.session() !== null);
      const ithaca = (await page.evaluate(() => photosPage.session()))!;
      await openCamera(page);
      await take(page, 1);
      await line(page).getByText("1 photo · all stored").waitFor();
      hold(/PUT .*\/photos\/2$/);
      await take(page, 2, 3);
      await page.evaluate(() => photosPage.show(null));
      await screen(page).waitFor({ state: "detached" });
      expect(await cameras(page)).toEqual(["ended"]);
      release();
      // Both uploads end while the new chat is on screen.
      await page.waitForFunction((id) => photosPage.set(id)?.count === 3, ithaca);
      expect(await set(page), "the new chat has no photos").toBeNull();
      expect(await item(page).count()).toBe(0);
      await page.evaluate((id) => photosPage.show(id), ithaca);
      await item(page).getByText("3 photos", { exact: true }).waitFor();
    });
  }, 60_000);

  test("a press the camera has not answered yet is still a photo when another chat is opened", async () => {
    await withPhone(async ({ page }) => {
      await send(page, "The ships are in.");
      await page.waitForFunction(() => photosPage.session() !== null);
      const ithaca = (await page.evaluate(() => photosPage.session()))!;
      await openCamera(page);
      await take(page, 1);
      await page.evaluate(() => photosPage.slowCamera());
      await shutter(page).click();
      await page.evaluate(() => photosPage.show(null));
      await page.waitForFunction((id) => photosPage.set(id)?.count === 2, ithaca);
      const { fileId } = (await page.evaluate((id) => photosPage.set(id), ithaca))!;
      const sizes = (await onHost(page, fileId)).photos.map((p) => p.bytes);
      expect(sizes[1], "the picture the camera showed last").toBeGreaterThan(sizes[0]! / 10);
    });
  }, 60_000);

  test("a photo the message went without, as another device sent it, is in the chat's next message", async () => {
    await withPhone(async ({ page, hold, release }) => {
      await send(page, "The ships are in.");
      await page.waitForFunction(() => photosPage.session() !== null);
      const ithaca = (await page.evaluate(() => photosPage.session()))!;
      await openCamera(page);
      await take(page, 1);
      await line(page).getByText("1 photo · all stored").waitFor();
      hold(/PUT .*\/photos\/2$/);
      await take(page, 2);
      await finish(page).click();
      const first = (await set(page))!.fileId;

      // The next set will have a different photo 1. Its view must start whole.
      await item(page).getByRole("button", { name: /^Open/ }).click();
      const stage = page.locator(".bk-photo-stage");
      const photo = stage.locator('img[alt="Photo 1"]');
      await photo.evaluate(decoded);
      const fit = await photo.evaluate((img) => img.style.transform);
      await stage.dblclick();
      await page.locator(".bk-photo-stage[data-zoomed]").waitFor();

      const { context: elsewhere, page: other } = await openPhone();
      try {
        await other.evaluate((id) => photosPage.show(id), ithaca);
        await item(other).getByText("1 photo", { exact: true }).waitFor();
        const sent = await send(other, "Which jar is this?");
        expect(given(sent)).toEqual([expect.objectContaining({ photos: 1 })]);
      } finally {
        await elsewhere.close();
      }

      await page.evaluate(() =>
        dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })),
      );
      release();
      await page.waitForFunction(
        (id) => ![undefined, id].includes(photosPage.set()?.fileId),
        first,
      );
      await page.evaluate(() =>
        dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
      );
      expect(await photo.evaluate(decoded)).not.toContain(first);
      expect(await photo.evaluate((img) => img.style.transform), "NEW_PHOTO_STARTS_FITTED").toBe(
        fit,
      );
      await page.keyboard.press("Escape");
      await item(page).getByText("1 photo", { exact: true }).waitFor();
      expect(given(await send(page, "And this one?"))).toEqual([
        expect.objectContaining({ photos: 1 }),
      ]);
    });
  }, 60_000);
});

describe.skipIf(!executablePath)("after a reload", () => {
  test("a late photo list cannot restore a removed set while reopening it (#6834)", async () => {
    await withPhone(async (scene) => {
      const { page } = scene;
      await openCamera(page);
      await take(page, 1, 5);
      await finish(page).click();
      await page.waitForFunction(() => photosPage.set()?.state === "finished");
      // Another page reopened the set. Hold the list this change asks for.
      const { fileId } = (await set(page))!;
      const remote = await page.request.post(`${host.origin}/api/attachments/${fileId}/reopen`);
      expect(remote.ok()).toBe(true);
      scene.hold(/GET .*\/photos$/);
      await page.evaluate((answer) => photosPage.seen(answer), await remote.json());
      await until(() => scene.waiting() === 1, "the list of five photos");
      const reopened = Promise.withResolvers<number>();
      const reply = Promise.withResolvers<void>();
      await page.route(/\/reopen$/, async (route) => {
        const response = await route.fetch();
        reopened.resolve(response.status());
        await reply.promise;
        await route.fulfill({ response });
      });
      try {
        await page.getByRole("button", { name: /^Attach/ }).click();
        await page.getByText("Add to your 5 photos").click();
        await take(page, 6);
        expect(await reopened.promise).toBe(200);
        await finish(page).click();
        await item(page).getByRole("button", { name: "Remove 6 photos" }).click();
        await item(page).getByRole("button", { name: "Remove", exact: true }).click();
        await item(page).waitFor({ state: "detached" });
        await field(page).fill("List every label.");
        expect(await set(page)).toBeNull();
        const listed = page.waitForResponse(/\/photos$/);
        scene.release();
        const list = (await (await listed).json()) as PhotoSetPhotosResponse;
        expect(list.file.photoSet).toMatchObject({ state: "open", count: 5 });
        await page.evaluate(
          () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
        );
        if (await item(page).count())
          await item(page)
            .locator("img")
            .evaluate((image: HTMLImageElement) => image.decode());
        expect(
          { draft: await set(page), cards: await item(page).count(), reads: readBack(scene) },
          "NO_RETURN_FROM_A_LATE_LIST",
        ).toEqual({ draft: null, cards: 0, reads: [] });
      } finally {
        reply.resolve();
      }
      await page.locator('[data-draft-save="saved"]').waitFor();
      expect(stored(scene)).toEqual(upTo(5));
      expect(readBack(scene)).toEqual([]);
      await page.waitForFunction(() => photosPage.saved());
      await page.reload();
      await page.waitForFunction(() => photosPage.ready());
      await page.locator('[data-draft-save="saved"]').waitFor();
      expect(await field(page).inputValue()).toBe("List every label.");
      expect(await set(page)).toBeNull();
      expect(await item(page).count()).toBe(0);
      expect(readBack(scene)).toEqual([]);
    });
  }, 60_000);

  test("twelve stored photos are an unfinished set that goes on at number 13 and can be finished", async () => {
    await withPhone(async (scene) => {
      const { page } = scene;
      await openCamera(page);
      await take(page, 1, 12);
      await line(page).getByText("12 photos · all stored").waitFor();
      await page.reload();
      await item(page).getByText("12 photos", { exact: true }).waitFor();
      expect(await set(page)).toMatchObject({ state: "open", count: 12 });
      expect(await item(page).innerText()).not.toContain("The page closed");

      await page.getByRole("button", { name: /^Attach/ }).click();
      await page.getByText("Add to your 12 photos").click();
      const thumbnail = await holdThumbnail(page);
      try {
        await take(page, 13);
        await line(page).getByText("13 photos · all stored").waitFor();
        expect(await thumbnail.evaluate((t) => t.held())).toBe(1);
        // Decode the picture actually showing on the button while the thumbnail is still held.
        await screen(page)
          .getByRole("button", { name: "Last: photo 13" })
          .locator("img")
          .evaluate((img: HTMLImageElement) => img.decode());
        expect(readBack(scene), "NO_DOWNLOAD_OF_A_PHOTO_THIS_PAGE_TOOK").not.toContain(13);
      } finally {
        await thumbnail.evaluate((t) => t.draw());
        await thumbnail.dispose();
      }
      await finish(page).click();
      await item(page).getByText("13 photos", { exact: true }).waitFor();
      await page.waitForFunction(() => photosPage.set()?.state === "finished");
      expect(await set(page)).toMatchObject({ count: 13, lastNumber: 13 });
      const { sheets } = await onHost(page, (await set(page))!.fileId);
      expect(sheets.flatMap((s) => s.photos)).toEqual(upTo(13));
      expect(
        readBack(scene).sort((a, b) => a - b),
        "only what this page did not take",
      ).toEqual(upTo(12));
    });
  }, 60_000);

  test("photos can be taken in a new chat whose text was saved and cleared again", async () => {
    await withPhone(async ({ page }) => {
      await field(page).fill("Which jars are cracked?");
      await page.locator('[data-draft-save="saved"]').waitFor();
      await field(page).fill("");
      // The host deletes the draft, and never takes anything for its id again.
      await page.waitForFunction(() => !photosPage.hasDraft());
      await openCamera(page);
      await take(page, 1, 2);
      await line(page).getByText("2 photos · all stored").waitFor();
      await finish(page).click();
      await page.waitForFunction(() => photosPage.set()?.state === "finished");
      expect(await set(page)).toMatchObject({ count: 2 });
    });
  }, 60_000);

  test("the draft does not count as saved while a photo of it is still uploading", async () => {
    await withPhone(async ({ page, hold, release }) => {
      const indicator = (saved: string) => page.locator(`[data-draft-save="${saved}"]`).waitFor();
      hold(/PUT .*\/photos\/1$/);
      await openCamera(page);
      await take(page, 1);
      await finish(page).click();
      await indicator("queued");
      release();
      await indicator("saved");
      hold(/PUT .*\/photos\/2$/);
      await page.getByRole("button", { name: /^Attach/ }).click();
      await page.getByText("Add to your 1 photo").click();
      await take(page, 2);
      await finish(page).click();
      await indicator("queued");
      release();
      await indicator("saved");
    });
  }, 60_000);

  test("the browser asks before it lets go of a photo that is still uploading, and the photo is named afterwards", async () => {
    await withPhone(async ({ page, hold }) => {
      await openCamera(page);
      await take(page, 1, 2);
      await line(page).getByText("2 photos · all stored").waitFor();
      hold(/PUT .*\/photos\/3$/);
      await take(page, 3);
      await line(page).getByText("3 photos · 1 uploading").waitFor();
      await page.waitForFunction(() => photosPage.saved());
      const asked: string[] = [];
      page.on("dialog", (dialog) => {
        asked.push(dialog.type());
        void dialog.accept();
      });
      await page.reload();
      expect(asked).toEqual(["beforeunload"]);
      await item(page)
        .getByText("The page closed before photo 3 was stored. Take it again if you need it.")
        .waitFor();
      expect(await set(page)).toMatchObject({ count: 2 });
      // Its number stays its own.
      await page.getByRole("button", { name: /^Attach/ }).click();
      await page.getByText("Add to your 2 photos").click();
      await take(page, 4);
      await line(page).getByText("3 photos · all stored").waitFor();
      expect(await set(page)).toMatchObject({ count: 3, lastNumber: 4 });
    });
  }, 60_000);

  test("on a wide screen the set can be looked through and deleted, and nothing opens the webcam", async () => {
    await withPhone(async ({ page, hold }) => {
      page.on("dialog", (dialog) => void dialog.accept());
      await openCamera(page);
      await take(page, 1, 2);
      await line(page).getByText("2 photos · all stored").waitFor();
      hold(/PUT .*\/photos\/3$/);
      await take(page, 3);
      await line(page).getByText("3 photos · 1 uploading").waitFor();
      await page.waitForFunction(() => photosPage.saved());
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.reload();
      await item(page).getByText("The page closed before photo 3 was stored.").waitFor();
      const more = page.getByRole("button", { name: "Take more" });
      expect(await more.count(), "beside the note").toBe(0);

      const open = item(page).getByRole("button", { name: /^Open/ });
      await open.click();
      const review = page.locator('[data-photo-set-viewer="review"]');
      await review.getByRole("button", { name: "Delete photo 1" }).click();
      await review.getByRole("button", { name: "Delete photo 2" }).waitFor();
      expect(await more.count(), "in the review").toBe(0);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() =>
        document.activeElement?.getAttribute("aria-label")?.startsWith("Open"),
      );
      await open.click();
      await review.getByRole("button", { name: "Delete photo 2" }).click();
      await item(page).waitFor({ state: "detached" });
      await page.waitForFunction(() =>
        document.activeElement?.getAttribute("aria-label")?.startsWith("Attach"),
      );
      expect(await screen(page).count()).toBe(0);
      expect(await cameras(page)).toEqual([]);
    });
  }, 60_000);

  test("the rest is finished when another device deletes a photo while this page reads the set back", async () => {
    await withPhone(async ({ page, hold, waiting, release }) => {
      await openCamera(page);
      await take(page, 1, 6);
      await line(page).getByText("6 photos · all stored").waitFor();
      const { fileId } = (await set(page))!;
      await page.waitForFunction(() => photosPage.saved());
      await page.reload();
      await item(page).getByText("6 photos", { exact: true }).waitFor();
      hold(/GET .*\/photos\/3$/);
      await field(page).fill("List every label.");
      const before = turns.length;
      await page.getByRole("button", { name: "Send", exact: true }).click();
      await until(() => waiting() === 1, "the third photo to be read back");
      const photo = `${host.origin}/api/attachments/${fileId}/photos/3`;
      expect((await page.request.delete(photo)).ok()).toBe(true);
      release();
      await until(() => turns.length > before, "the agent's turn", 20_000);
      expect(given(turns[before]!)).toEqual([expect.objectContaining({ photos: 5, missing: "3" })]);
    });
  }, 60_000);

  test("a new chat names its first photo when that was on its way, in every page until it is dismissed", async () => {
    await withPhone(async ({ page, hold }) => {
      page.on("dialog", (dialog) => void dialog.accept());
      const note = page.getByText("The page closed before photo 1 was stored.");
      hold(/PUT .*\/photos\/1$/);
      await openCamera(page);
      await take(page, 1);
      await line(page).getByText("1 photo · 1 uploading").waitFor();
      await page.waitForFunction(() => photosPage.saved());
      for (let reload = 0; reload < 2; reload++) {
        await page.reload();
        await note.waitFor();
        await page.waitForFunction(() => photosPage.saved());
      }
      // The view that names it is a new chat like any other: another one names it too.
      await page.evaluate(() => photosPage.show(null));
      await note.waitFor();
      await page.getByRole("button", { name: "Dismiss upload notice" }).click();
      await note.waitFor({ state: "detached" });
      await page.waitForFunction(() => photosPage.saved());
      await page.reload();
      await page.waitForFunction(() => photosPage.ready());
      await field(page).waitFor();
      expect(await note.count()).toBe(0);
    });
  }, 60_000);
});

/** A picture as the phone's camera app gives it. */
const picture = async (page: Page) => ({
  name: "crates.jpg",
  mimeType: "image/jpeg",
  buffer: Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 800;
      canvas.height = 600;
      const context = canvas.getContext("2d")!;
      context.fillStyle = "#884422";
      context.fillRect(100, 100, 400, 300);
      return canvas.toDataURL("image/jpeg").split(",")[1]!;
    }),
    "base64",
  ),
});

// Only these tests need real history restoration. Playwright disables it by default.
const historyBrowser = () =>
  launchTestBrowser(host.browser.browserType(), {
    executablePath: executablePath!,
    headless: true,
    args: chromeArgs,
    ignoreDefaultArgs: ["--disable-back-forward-cache"],
    timeout: watchdogMs(120_000),
  });

async function keepDrawingHeld(thumbnail: Awaited<ReturnType<typeof holdThumbnail>>) {
  expect(await thumbnail.evaluate((t) => t.held())).toBe(1);
  // The document can survive Back, but Playwright handles cannot cross the navigation.
  await thumbnail.evaluate((t) => {
    window.addEventListener("draw-thumbnail", () => t.draw(), { once: true });
  });
  await thumbnail.dispose();
}

const stagePhotos = (page: Page) =>
  page.locator(".bk-photo-stage").evaluate(async (el) => {
    const images = [...el.querySelectorAll("img")];
    await Promise.all(images.map((img) => img.decode()));
    return images.map((img) => ({
      photo: img.alt,
      selected: !img.parentElement!.inert,
      source: img.currentSrc.startsWith("blob:") ? "local" : img.currentSrc,
    }));
  });

/** Back may reuse each stored image or request it once when its slot mounts
 * again. The strip and locally held photos never need a download here. */
async function restoreReview(
  scene: Scene,
  selected: number,
  numbers: number[],
  local?: { number: number; url: string },
) {
  const { page } = scene;
  const { fileId } = (await set(page))!;
  const expected = numbers.map((number) => ({
    photo: `Photo ${number}`,
    selected: number === selected,
    source:
      number === local?.number
        ? "local"
        : `${host.origin}/api/attachments/${fileId}/photos/${number}`,
  }));
  expect(await stagePhotos(page), "STAGE_BEFORE_BACK").toEqual(expected);
  await page.evaluate(() => photosPage.watchReview());
  const start = scene.downloads.length;
  const departure = await leaveAndReturn(scene, local?.url);
  const restored = await stagePhotos(page);
  const history = await page.evaluate(() => photosPage.reviewHistory());
  // Match each host GET to a single decoded slot of this set. A duplicate,
  // another set's photo with the same number, or a local preview has no match.
  const available = new Set(expected.filter((p) => p.source !== "local").map((p) => p.source));
  const reads = scene.downloads.slice(start);
  const unexpected = reads.filter(
    ({ url, destination }) => destination !== "image" || !available.delete(url),
  );
  expect(unexpected, "NO_OFFSCREEN_DOWNLOAD_ON_BACK").toEqual([]);
  expect(restored, "STAGE_AFTER_BACK").toEqual(expected);
  const labels = expected.map((p) => p.photo);
  expect(history, "SAME_SELECTION_THROUGH_BACK").toEqual({
    removed: labels,
    mounted: labels,
    changes: [],
  });
  return departure;
}

async function uploadElsewhere(page: Page, number: number) {
  const { fileId } = (await set(page))!;
  const remote = await page.request.put(
    `${host.origin}/api/attachments/${fileId}/photos/${number}`,
    {
      headers: { "Content-Type": "image/jpeg", "Idempotency-Key": crypto.randomUUID() },
      data: (await picture(page)).buffer,
    },
  );
  expect(remote.status()).toBe(201);
}

async function leaveAndReturn(scene: Scene, original?: string) {
  const { page } = scene;
  const start = scene.downloads.length;
  await page.evaluate(() => {
    sessionStorage.removeItem("departure");
    sessionStorage.removeItem("returned");
    window.addEventListener(
      "pagehide",
      (e) => {
        sessionStorage.setItem(
          "departure",
          JSON.stringify({
            persisted: e.persisted,
            urls: photosPage.urls(),
            reviewImages: document.querySelectorAll(".bk-photo-stage img, .bk-photo-strip img")
              .length,
          }),
        );
      },
      { once: true },
    );
    window.addEventListener(
      "pageshow",
      (e) => sessionStorage.setItem("returned", String(e.persisted)),
      { once: true },
    );
  });
  await page.goto(host.origin + "/kit.css");
  const departure = await page.evaluate(
    async (url) => ({
      ...JSON.parse(sessionStorage.getItem("departure")!),
      readable:
        url &&
        (await fetch(url).then(
          (r) => r.ok,
          () => false,
        )),
    }),
    original,
  );
  expect(departure, "SUSPENDED_ON_DEPARTURE").toMatchObject({
    persisted: true,
    urls: { now: 0 },
    reviewImages: 0,
  });
  expect(scene.downloads.slice(start), "NO_DOWNLOAD_ON_DEPARTURE").toEqual([]);
  await page.goBack({ waitUntil: "commit" });
  await page.waitForFunction(() => sessionStorage.getItem("returned") !== null);
  expect(await page.evaluate(() => sessionStorage.getItem("returned"))).toBe("true");
  return departure;
}

describe.skipIf(!executablePath)("back-forward cache", () => {
  test.each(["video", "camera app"])(
    "the preview and camera on return from history after taking a photo with %s (#6834)",
    async (source) => {
      const browser = await historyBrowser();
      try {
        await withPhone(async (scene) => {
          const { page } = scene;
          if (source === "camera app")
            await page.evaluate(() => photosPage.refuse("NotAllowedError"));
          await openCamera(page);
          const thumbnail = await holdThumbnail(page);
          if (source === "camera app") {
            const chooser = page.waitForEvent("filechooser");
            await screen(page).getByRole("button", { name: "Open camera app" }).click();
            await (await chooser).setFiles(await picture(page));
          } else await take(page, 1);
          await line(page).getByText("1 photo · all stored").waitFor();
          const last = screen(page).getByRole("button", { name: "Last: photo 1" });
          const original = await last.locator("img").evaluate(decoded);
          expect(original).toStartWith("blob:");
          await keepDrawingHeld(thumbnail);
          const departure = await leaveAndReturn(scene, original);
          expect(departure, "REVOKE_ON_REAL_PAGEHIDE").toEqual({
            persisted: true,
            reviewImages: 0,
            urls: { now: 0, most: 1, revocations: [1] },
            readable: false,
          });
          expect(await page.evaluate(() => photosPage.urls()), "RESTORE_ON_PAGESHOW").toEqual({
            now: 1,
            most: 1,
            revocations: [1],
          });
          expect(await cameras(page)).toEqual(source === "video" ? ["ended"] : []);
          expect(await page.evaluate(() => photosPage.asked().length)).toBe(1);
          const restored = await last.locator("img").evaluate(decoded);
          expect(restored).toStartWith("blob:");
          expect(restored).not.toBe(original);
          expect(await item(page).locator("img").evaluate(decoded)).toBe(restored);
          await last.click();
          const strip = page.getByRole("radio", { name: "Photo 1", exact: true }).locator("img");
          expect(await strip.evaluate(decoded)).toBe(restored);
          await page.getByRole("button", { name: "Back to camera" }).click();
          await page.evaluate(() => dispatchEvent(new Event("draw-thumbnail")));
          await page.waitForFunction(() => photosPage.thumbnails() === 1);
          expect(await page.evaluate(() => photosPage.urls())).toEqual({
            now: 0,
            most: 1,
            revocations: [1, 1],
          });
          expect(stored(scene)).toEqual([1]);
          expect(readBack(scene)).toEqual([]);
        }, browser);
      } finally {
        await browser.close();
      }
    },
    120_000,
  );

  test.each(["a failed thumbnail", "a photo from another page"])(
    "leaving the composer does not switch its preview to %s (#6834)",
    async (second) => {
      const browser = await historyBrowser();
      try {
        await withPhone(async (scene) => {
          const { page } = scene;
          await openCamera(page);
          const first = await holdThumbnail(page, true);
          await take(page, 1);
          await line(page).getByText("1 photo · all stored").waitFor();
          await keepDrawingHeld(first);
          if (second === "a failed thumbnail") {
            const drawing = await holdThumbnail(page, true);
            await take(page, 2);
            await page.waitForFunction((t) => t.held() === 1, drawing);
            await take(page, 3);
            // Fail 2 only after it has left the Last button.
            await page.waitForFunction(() => photosPage.thumbnails() === 1);
            await drawing.evaluate((t) => t.fail());
            await drawing.dispose();
          } else {
            await uploadElsewhere(page, 2);
            // The next local photo moves to 3 when the host reports 2 taken.
            await shutter(page).click();
          }
          await line(page).getByText("3 photos · all stored").waitFor();
          await page.waitForFunction(
            () => photosPage.thumbnails() === 1 && photosPage.urls().now === 1,
          );
          const preview = item(page).locator("img");
          const last = screen(page).getByRole("button", { name: "Last: photo 3" }).locator("img");
          const original = await preview.evaluate(decoded);
          expect(original).toStartWith("blob:");
          const third = await last.evaluate(decoded);
          expect(third).toStartWith("data:");
          expect(readBack(scene)).toEqual([]);
          const departure = await leaveAndReturn(scene, original);
          expect(departure).toMatchObject({ persisted: true, urls: { now: 0 }, readable: false });
          const restored = await preview.evaluate(decoded);
          expect(restored).toStartWith("blob:");
          expect(restored).not.toBe(original);
          expect(await last.evaluate(decoded)).toBe(third);
          expect(readBack(scene), "NO_COMPOSER_DOWNLOAD_ON_DEPARTURE").toEqual([]);
          expect(await cameras(page)).toEqual(["ended"]);
          expect(await page.evaluate(() => photosPage.asked().length)).toBe(1);
          await page.evaluate(() => dispatchEvent(new Event("draw-thumbnail")));
          await page.waitForFunction(() => photosPage.thumbnails() === 2);
          expect(await preview.evaluate(decoded)).toStartWith("data:");
          expect(await page.evaluate(() => photosPage.urls())).toMatchObject({
            now: 0,
            revocations: second === "a failed thumbnail" ? [1, 1, 1, 1] : [1, 1, 1],
          });
          expect(readBack(scene)).toEqual([]);
        }, browser);
      } finally {
        await browser.close();
      }
    },
    120_000,
  );

  test.each(["failed", "remote"])(
    "Back keeps an off-screen %s thumbnail outside the strip (#6834)",
    async (third) => {
      const browser = await historyBrowser();
      try {
        await withPhone(async (scene) => {
          const { page } = scene;
          await openCamera(page);
          await take(page, 1, 2);
          await line(page).getByText("2 photos · all stored").waitFor();
          await page.waitForFunction(() => photosPage.thumbnails() === 2);
          if (third === "remote") {
            await uploadElsewhere(page, 3);
            await shutter(page).click();
            await line(page).getByText("4 photos · all stored").waitFor();
          } else {
            const drawing = await holdThumbnail(page, true);
            await take(page, 3);
            await page.waitForFunction((t) => t.held() === 1, drawing);
            await take(page, 4);
            await drawing.evaluate((t) => t.fail());
            await drawing.dispose();
          }
          await take(page, 5, 12);
          await line(page).getByText("12 photos · all stored").waitFor();
          await page.waitForFunction(() => photosPage.thumbnails() === 11);
          const held = await holdThumbnail(page);
          await take(page, 13);
          await line(page).getByText("13 photos · all stored").waitFor();
          await keepDrawingHeld(held);
          const last = screen(page).getByRole("button", { name: "Last: photo 13" });
          const original = await last.locator("img").evaluate(decoded);
          expect(original).toStartWith("blob:");
          await last.click();
          const stage = page.locator(".bk-photo-stage");
          const strip = page.locator(".bk-photo-strip");
          const shown = () =>
            strip.evaluate(async (el) => {
              await Promise.all([...el.querySelectorAll("img")].map((img) => img.decode()));
              return {
                left: el.scrollLeft,
                numbers: [...el.querySelectorAll("button")].map((b) => Number(b.textContent)),
                selected: el.querySelector("[aria-checked=true]")?.textContent,
              };
            });
          await stage.locator('img[alt="Photo 12"]').evaluate(decoded);
          await page.getByRole("radio", { name: "Photo 10", exact: true }).click();
          expect(readBack(scene)).not.toContain(3);
          // First leave while drawing 13, then with the finished strip scrolled by hand.
          for (const url of [original, undefined]) {
            if (!url) {
              await strip.evaluate((el) => {
                el.scrollLeft -= 58;
              });
              await page
                .getByRole("radio", { name: "Photo 4", exact: true })
                .waitFor({ state: "attached" });
            }
            const before = await shown();
            expect(before).toMatchObject({ numbers: upTo(13).slice(url ? 4 : 3), selected: "10" });
            const departure = await restoreReview(
              scene,
              10,
              [9, 10, 11],
              url ? { number: 13, url } : undefined,
            );
            const start = scene.downloads.length;
            const after = await shown();
            expect(after).toEqual(before);
            if (url) {
              expect(departure.readable).toBe(false);
              const restored = await last.locator("img").evaluate(decoded);
              expect(restored).toStartWith("blob:");
              expect(restored).not.toBe(url);
              await page.evaluate(() => dispatchEvent(new Event("draw-thumbnail")));
              await page.waitForFunction(() => photosPage.thumbnails() === 12);
            }
            expect(scene.downloads.slice(start), "NO_DOWNLOAD_AFTER_STAGE_DECODE").toEqual([]);
          }
          expect(readBack(scene)).not.toContain(3);
          expect(scene.calls.filter((call) => call.endsWith("/finish"))).toEqual([]);
          expect(await cameras(page)).toEqual(["ended"]);
          expect(await page.evaluate(() => photosPage.asked().length)).toBe(1);
          expect(await page.evaluate(() => photosPage.urls())).toMatchObject({
            now: 0,
            revocations: Array(third === "remote" ? 13 : 14).fill(1),
          });
        }, browser);
      } finally {
        await browser.close();
      }
    },
    120_000,
  );

  test("Back keeps the zoom and pan of the same photo only (#6834)", async () => {
    const browser = await historyBrowser();
    try {
      await withPhone(async (scene) => {
        const { page } = scene;
        await openCamera(page);
        await take(page, 1, 3);
        await line(page).getByText("3 photos · all stored").waitFor();
        await page.waitForFunction(() => photosPage.thumbnails() === 3);
        const last = screen(page).getByRole("button", { name: "Last: photo 3" });
        await last.click();
        const stage = page.locator(".bk-photo-stage");
        const selected = page.getByRole("radio", { checked: true });
        const photo = stage.locator('img[alt="Photo 3"]');
        const transform = () => photo.evaluate((img) => img.style.transform);
        await photo.evaluate(decoded);
        await stage.locator('img[alt="Photo 2"]').evaluate(decoded);
        const fit = await transform();
        await stage.dblclick();
        await page.locator(".bk-photo-stage[data-zoomed]").waitFor();
        const zoom = await transform();
        const box = (await stage.boundingBox())!;
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 50, y);
        await page.mouse.up();
        const panned = await transform();
        expect(panned).not.toBe(zoom);
        await restoreReview(scene, 3, [2, 3]);
        const start = scene.downloads.length;
        await photo.evaluate(decoded);
        expect(await selected.getAttribute("aria-label")).toBe("Photo 3");
        expect(await transform(), "SAME_VIEW_ON_BACK").toBe(panned);
        await stage.dblclick();
        expect(await transform()).toBe(fit);
        await stage.dblclick();
        await page.locator(".bk-photo-stage[data-zoomed]").waitFor();
        expect(scene.downloads.slice(start), "NO_READ_BEFORE_SELECTION").toEqual([]);
        expect(await cameras(page)).toEqual(["ended"]);
        await page.getByRole("radio", { name: "Photo 2", exact: true }).click();
        await page.getByRole("radio", { name: "Photo 3", exact: true }).click();
        expect(await transform()).toBe(fit);
        await stage.dblclick();
        await page.locator(".bk-photo-stage[data-zoomed]").waitFor();
        await page.getByRole("button", { name: "Back to camera" }).click();
        await last.click();
        expect(await transform()).toBe(fit);
      }, browser);
    } finally {
      await browser.close();
    }
  }, 120_000);

  test.each(["drawing", "upload"])(
    "leaving an open review with photo 3's %s held reads no other photo (#6834)",
    async (held) => {
      const browser = await historyBrowser();
      try {
        await withPhone(async (scene) => {
          const { page } = scene;
          page.on("dialog", (dialog) => void dialog.accept());
          await openCamera(page);
          await take(page, 1, 2);
          await line(page).getByText("2 photos · all stored").waitFor();
          await page.waitForFunction(() => photosPage.thumbnails() === 2);
          const drawing = held === "drawing" ? await holdThumbnail(page) : null;
          if (!drawing) scene.hold(/PUT .*\/photos\/3$/);
          await take(page, 3);
          if (drawing) {
            await line(page).getByText("3 photos · all stored").waitFor();
            await keepDrawingHeld(drawing);
          } else {
            await until(() => scene.waiting() === 1, "upload of photo 3");
            await page.waitForFunction(() => photosPage.thumbnails() === 3);
          }
          await screen(page).getByRole("button", { name: "Last: photo 3" }).click();
          const stage = page.locator(".bk-photo-stage");
          const pending = stage.locator('img[alt="Photo 3"]');
          const selected = page.getByRole("radio", { checked: true });
          // Opening 3 mounts 2 and 3. Treating 3's temporary absence as deletion
          // would select 2 and fetch 1. Also return to an earlier selection.
          let since = 0;
          for (const number of [3, 2]) {
            if (number === 2) {
              expect(scene.downloads.slice(since), "NO_READ_BEFORE_SELECTION").toEqual([]);
              await page.getByRole("radio", { name: "Photo 2", exact: true }).click();
            }
            const original = await pending.evaluate(decoded);
            expect(original).toStartWith("blob:");
            const next = number === 3 ? 2 : 1;
            await stage.locator(`img[alt="Photo ${next}"]`).evaluate(decoded);
            expect(scene.downloads.slice(since)).toEqual([
              {
                url: `${host.origin}/api/attachments/${(await set(page))!.fileId}/photos/${next}`,
                destination: "image",
              },
            ]);
            const departure = await restoreReview(
              scene,
              number,
              number === 3 ? [2, 3] : [1, 2, 3],
              { number: 3, url: original },
            );
            since = scene.downloads.length;
            expect(departure.readable).toBe(false);
            expect(await selected.getAttribute("aria-label")).toBe(`Photo ${number}`);
            const restored = await pending.evaluate(decoded);
            expect(restored).toStartWith("blob:");
            expect(restored).not.toBe(original);
            expect(scene.downloads.slice(since), "NO_DOWNLOAD_AFTER_STAGE_DECODE").toEqual([]);
          }
          expect(await cameras(page)).toEqual(["ended"]);
          expect(await page.evaluate(() => photosPage.asked().length)).toBe(1);
          await page.getByRole("button", { name: "Back to camera" }).click();
          if (drawing) await page.evaluate(() => dispatchEvent(new Event("draw-thumbnail")));
          else scene.release();
          await line(page).getByText("3 photos · all stored").waitFor();
          await page.waitForFunction(() => photosPage.thumbnails() === 3);
          expect(await page.evaluate(() => photosPage.urls())).toMatchObject({
            now: 0,
            revocations: [1, 1, 1, 1, 1],
          });
          expect(stored(scene)).toEqual([1, 2, 3]);
          expect(scene.downloads.slice(since)).toEqual([]);
          expect(readBack(scene)).toEqual([2, 1]);
        }, browser);
      } finally {
        await browser.close();
      }
    },
    120_000,
  );
});

describe.skipIf(!executablePath)("without a camera", () => {
  test.each([
    ["is blocked", "NotAllowedError", "Camera access is blocked"],
    ["is missing", "NotFoundError", "No camera found"],
    ["is used by another app", "NotReadableError", "The camera is in use"],
  ])(
    "a camera that %s says so and offers the phone's camera app",
    async (_state, error, title) => {
      await withPhone(async ({ page }) => {
        await page.evaluate((name) => photosPage.refuse(name), error);
        await openCamera(page);
        await screen(page).getByText(title, { exact: true }).waitFor();
        const chooser = page.waitForEvent("filechooser");
        await screen(page).getByRole("button", { name: "Open camera app" }).click();
        await (await chooser).setFiles(await picture(page));
        await page.waitForFunction(() => photosPage.set()?.count === 1);

        await page.evaluate(() => photosPage.refuse(""));
        await screen(page).getByRole("button", { name: "Try again" }).click();
        await take(page, 2);
      });
    },
    60_000,
  );

  test("a host that keeps no photo sets gets one picture from the phone's camera app", async () => {
    await withPhone(async ({ page, calls }) => {
      await page.evaluate(() => photosPage.limit(undefined));
      await page.getByRole("button", { name: /^Attach/ }).click();
      await page.getByText("Take a photo now").waitFor();
      const chooser = page.waitForEvent("filechooser");
      await page.getByText("Camera", { exact: true }).click();
      await (await chooser).setFiles(await picture(page));
      await page.locator("[data-file-chips]").getByText("crates.jpg").waitFor();
      expect(await page.evaluate(() => photosPage.asked())).toEqual([]);
      expect(calls).toEqual([]);
    });
  }, 60_000);

  test.each<[string, (page: Page) => Promise<unknown>]>([
    [
      "a browser that already says no",
      (page) =>
        page.evaluate(() => {
          const query = navigator.permissions.query.bind(navigator.permissions);
          navigator.permissions.query = async (what) =>
            (what.name as string) === "camera"
              ? ({ state: "denied" } as PermissionStatus)
              : query(what);
        }),
    ],
    [
      "a message with an older draft's inline image, which can't be sent with a photo set,",
      (page) => page.evaluate(() => photosPage.olderImage()),
    ],
  ])(
    "%s opens the phone's camera app at the tap",
    async (_what, prepare) => {
      await withPhone(async ({ page }) => {
        await prepare(page);
        await page.getByRole("button", { name: /^Attach/ }).click();
        await page.getByText("Take a photo now").waitFor();
        const chooser = page.waitForEvent("filechooser");
        await page.getByText("Camera", { exact: true }).click();
        await chooser;
        expect(await page.evaluate(() => photosPage.asked())).toEqual([]);
      });
    },
    60_000,
  );
});

describe.skipIf(!executablePath)("the camera", () => {
  test("is asked for only after the tap, as the rear camera and without the microphone", async () => {
    await withPhone(async ({ page }) => {
      await page.getByRole("button", { name: /^Attach/ }).click();
      expect(await page.evaluate(() => photosPage.asked())).toEqual([]);
      await page.getByText("Camera", { exact: true }).click();
      await shutter(page).waitFor();
      expect(await page.evaluate(() => photosPage.asked())).toEqual([
        {
          audio: false,
          video: {
            facingMode: { ideal: "environment" },
            width: expect.anything(),
            height: expect.anything(),
          },
        },
      ]);
    });
  }, 60_000);

  /** `atAsk`: not now, but right after the page asked for the camera. */
  const hide = (page: Page, how: "tab" | "page", atAsk = false) =>
    page.evaluate(
      ({ how, atAsk }) => {
        const go = () => {
          if (how === "page") return dispatchEvent(new PageTransitionEvent("pagehide"));
          Object.defineProperty(document, "visibilityState", {
            value: "hidden",
            configurable: true,
          });
          return document.dispatchEvent(new Event("visibilitychange"));
        };
        if (atAsk) photosPage.atAsk(() => queueMicrotask(go));
        else go();
      },
      { how, atAsk },
    );
  test.each<[string, (scene: Scene) => Promise<unknown>]>([
    ["Finish", ({ page }) => finish(page).click()],
    ["the X", ({ page }) => screen(page).getByRole("button", { name: "Close" }).click()],
    ["Escape", ({ page }) => page.keyboard.press("Escape")],
    ["another tab in front", ({ page }) => hide(page, "tab")],
    ["the page being put away", ({ page }) => hide(page, "page")],
    ["another page of the app", ({ page }) => page.evaluate(() => photosPage.leaveChat())],
    ["another chat", ({ page }) => page.evaluate(() => photosPage.show(null))],
    ["the end of the app", ({ page }) => page.evaluate(() => photosPage.dispose())],
    [
      "an ended sign-in",
      ({ page, signOut }) => {
        // The next call of the app finds out, whichever that is.
        signOut();
        return page.evaluate(() => photosPage.call());
      },
    ],
  ])(
    "is off after %s",
    async (_way, leave) => {
      await withPhone(async (scene) => {
        const { page } = scene;
        await openCamera(page);
        await take(page, 1);
        expect(await cameras(page)).toEqual(["live"]);
        await leave(scene);
        await page.waitForFunction(() => photosPage.cameras().every((state) => state === "ended"));
        expect(await cameras(page)).toEqual(["ended"]);
      });
    },
    60_000,
  );

  test.each<[string, (page: Page) => Promise<unknown>]>([
    [
      "another page of the app",
      (page) => page.evaluate(() => photosPage.atAsk(() => photosPage.leaveChat())),
    ],
    ["another tab in front", (page) => hide(page, "tab", true)],
    ["the page being put away", (page) => hide(page, "page", true)],
  ])(
    "is off after %s in the moment it is asked for, before its screen is there",
    async (_way, leaveAtAsk) => {
      await withPhone(async ({ page }) => {
        await leaveAtAsk(page);
        await openCamera(page);
        await page.waitForFunction(() => photosPage.cameras().length > 0);
        await page.waitForFunction(() => photosPage.cameras().every((state) => state === "ended"));
        expect(await cameras(page)).toEqual(["ended"]);
      });
    },
    60_000,
  );

  const show = (page: Page) =>
    page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
  test.each<[string, (page: Page) => Promise<unknown>, (page: Page, chat: string) => unknown]>([
    [
      "another chat",
      (page) => page.evaluate(() => photosPage.show(null)),
      (page, chat) => page.evaluate((id) => photosPage.show(id), chat),
    ],
    [
      "another page of the app",
      (page) => page.evaluate(() => photosPage.leaveChat()),
      (page) => page.evaluate(() => photosPage.openChat()),
    ],
    ["another tab in front", (page) => hide(page, "tab"), show],
    ["the page being put away", (page) => hide(page, "page"), () => {}],
  ])(
    "does not start on the way back from %s, when that came before its code",
    async (_way, leave, back) => {
      await withPhone(async ({ page, hold, waiting, release }) => {
        await send(page, "The ships are in.");
        await page.waitForFunction(() => photosPage.session() !== null);
        const ithaca = (await page.evaluate(() => photosPage.session()))!;
        const code = await captureCode();
        hold(new RegExp(`^GET ${code}$`));
        await openCamera(page);
        await until(() => waiting() === 1, "the request for the code");
        await leave(page);
        const loaded = page.waitForResponse((answer) => new URL(answer.url()).pathname === code);
        release();
        await (await loaded).finished();
        await back(page, ithaca);
        await staysOff(page, code);
        await openCamera(page);
        await shutter(page).waitFor();
        expect(await cameras(page)).toEqual(["live"]);
      });
    },
    60_000,
  );

  const loseCode = (page: Page, lost: boolean) =>
    page.evaluate((yes) => photosPage.loseCode(yes), lost);
  /** The camera's code is asked for again, and fails again. */
  async function failsAgain(page: Page, after: () => Promise<unknown>) {
    const failed = page.waitForEvent("console", (m) => m.text().startsWith("[photo-capture]"));
    await after();
    await failed;
    await noCode(page).waitFor();
  }
  const online = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("online")));

  test("does not start by itself when its code failed and the connection is back, only on the next tap", async () => {
    await withPhone(async ({ page }) => {
      await loseCode(page, true);
      await failsAgain(page, () => openCamera(page));
      await failsAgain(page, () => openCamera(page));
      await loseCode(page, false);
      await online(page);
      await noCode(page).waitFor({ state: "detached" });
      await staysOff(page, await captureCode());
      await openCamera(page);
      await shutter(page).waitFor();
      expect(await cameras(page)).toEqual(["live"]);
    });
  }, 60_000);

  test("starts on Camera or Retry once its code can be loaded, also when it failed again in between", async () => {
    for (const again of [
      (page: Page) => openCamera(page),
      (page: Page) => noCode(page).getByRole("button", { name: "Retry" }).click(),
    ])
      await withPhone(async ({ page }) => {
        await loseCode(page, true);
        await failsAgain(page, () => openCamera(page));
        await failsAgain(page, () => online(page));
        await loseCode(page, false);
        await again(page);
        await shutter(page).waitFor();
        expect(await cameras(page)).toEqual(["live"]);
      });
  }, 60_000);

  test("stays off on Retry in a chat that only shows its photos, after its code failed in another", async () => {
    await withPhone(async ({ page }) => {
      await send(page, "The ships are in.");
      await page.waitForFunction(() => photosPage.session() !== null);
      const ithaca = (await page.evaluate(() => photosPage.session()))!;
      await openCamera(page);
      await take(page, 1);
      await line(page).getByText("1 photo · all stored").waitFor();
      await loseCode(page, true);
      await page.reload();
      await page.waitForFunction(() => photosPage.ready());
      await page.evaluate(() => photosPage.show(null));
      await failsAgain(page, () => openCamera(page));
      await page.evaluate((id) => photosPage.show(id), ithaca);
      await page.waitForFunction(() => photosPage.set()?.count === 1);
      await loseCode(page, false);
      await noCode(page).getByRole("button", { name: "Retry" }).click();
      await noCode(page).waitFor({ state: "detached" });
      await staysOff(page, await captureCode());
    });
  }, 60_000);

  test("is off before a sign-out reloads the page, which asks nothing about a photo that is still uploading", async () => {
    await withPhone(async ({ page, hold }) => {
      await openCamera(page);
      hold(/PUT /);
      await take(page, 1);
      await line(page).getByText("1 photo · 1 uploading").waitFor();
      let questions = 0;
      page.on("dialog", (dialog) => {
        questions++;
        void dialog.accept();
      });
      const reloaded = page.waitForEvent("load");
      expect((await page.evaluate(() => photosPage.loss())).photos, "the warning names it").toBe(1);
      await page.evaluate(() => void photosPage.signOut());
      await reloaded;
      expect(await page.evaluate(() => photosPage.camerasAtExit())).toEqual(["ended"]);
      expect(questions).toBe(0);
    });
  }, 60_000);

  test("goes on after a pause only when the owner continues", async () => {
    await withPhone(async ({ page }) => {
      await openCamera(page);
      await take(page, 1, 2);
      await hide(page, "page");
      await screen(page)
        .getByText("Your phone stopped it. Your 2 photos are still here.", { exact: true })
        .waitFor();
      await screen(page).getByRole("button", { name: "Continue" }).click();
      await take(page, 3);
      expect(await cameras(page)).toEqual(["ended", "live"]);
    });
  }, 60_000);

  test("hands the keyboard to the message after Finish, and back to Attach after the X", async () => {
    await withPhone(async ({ page }) => {
      const focused = () =>
        page.evaluate(
          () =>
            document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName,
        );
      await openCamera(page);
      await take(page, 1);
      await screen(page).getByRole("button", { name: "Close" }).click();
      await screen(page).waitFor({ state: "detached" });
      expect(await focused()).toStartWith("Attach");
      await openCamera(page);
      await finish(page).click();
      await screen(page).waitFor({ state: "detached" });
      expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("TEXTAREA");
    });
  }, 60_000);
});

test.skipIf(!executablePath)(
  "the code of capture mode is fetched when Camera is tapped, and not before",
  async () => {
    const capture = await captureCode();
    await withPhone(async ({ page }) => {
      await field(page).fill("List every label.");
      await page.getByRole("button", { name: /^Attach/ }).click();
      await page.getByText("Take one or more photos").waitFor();
      const fetched = () =>
        page.evaluate(() =>
          performance.getEntriesByType("resource").map(({ name }) => new URL(name).pathname),
        );
      expect(await fetched()).toContain("/client.js");
      expect(await fetched()).not.toContain(capture);
      await page.getByText("Camera", { exact: true }).click();
      await shutter(page).waitFor();
      expect(await fetched()).toContain(capture);
    });
  },
  60_000,
);
