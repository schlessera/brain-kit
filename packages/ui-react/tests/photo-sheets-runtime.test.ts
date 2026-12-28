/**
 * Contact sheets of a photo set in real Chromium, from the drawing to what the
 * agent is given (#6584). Every photo carries its number as colours, so what a
 * tile shows and the number drawn on it are read apart from each other. The
 * host is the real one with a scripted agent. Odysseus fixtures, no network.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright";
import type {
  AttachmentFile,
  ChatImageAttachment,
  PhotoSetResponse,
  ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { until } from "../../../tests/helpers/until.js";
import { makeFakeBackend } from "../../ui-server/tests/helpers/fake-backend.js";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import type { Sheets } from "./fixtures/photo-sheets-client.js";
import { chromePath, startRuntimeHost, type RuntimeHost } from "./fixtures/runtime-host";

const FILE = "photo-sheets-runtime.test.ts";
const executablePath = chromePath(FILE);
const PAGE = '<!doctype html><script src="/client.js"></script>';
const SocketWithHeaders = WebSocket as unknown as {
  new (url: string, options: { headers: Record<string, string> }): WebSocket;
};

declare const sheets: Sheets;

let host: RuntimeHost;
/** Every request a page made to the host's API, as `METHOD path`. */
const requests: string[] = [];
/** What the agent was given, one per message. */
const turns: StartTurnRequest[] = [];

beforeAll(async () => {
  if (!executablePath) return;
  host = await startRuntimeHost({
    file: FILE,
    executablePath,
    packages: ["ui-sdk"],
    scratchPrefix: "odysseus-photo-sheets-",
    client: join(import.meta.dir, "fixtures/photo-sheets-client.ts"),
    // The worker's script is this code's own source text.
    minify: true,
    page: PAGE,
    app: {
      backend: makeFakeBackend({
        id: "photo-scripted",
        capabilities: { attachments: true },
        async startTurn(req) {
          turns.push(req);
          const sessionId = `voyage-${turns.length}`;
          req.bridge.emit({ type: "session_info", sessionId, isNew: true });
          req.bridge.emit({
            type: "result",
            sessionId,
            isError: false,
            durationMs: 1,
            numTurns: 1,
          });
        },
      }),
      config: ({ brain, db }) => testServerConfig({ brain, db }),
      fetch: (app) => (request: Request, server?: object) => {
        const { pathname } = new URL(request.url);
        if (pathname.startsWith("/api/attachments/"))
          requests.push(`${request.method} ${pathname}`);
        return app.fetch(request, server);
      },
    },
  });
}, 180_000);
afterAll(() => host?.close());

async function withPage<T>(run: (page: Page) => Promise<T>, csp = ""): Promise<T> {
  const context = await host.browser.newContext();
  try {
    const page = await context.newPage();
    if (csp)
      await page.route(`${host.origin}/`, (route) =>
        route.fulfill({
          headers: { "content-type": "text/html", "content-security-policy": csp },
          body: PAGE,
        }),
      );
    await page.goto(host.origin);
    return await run(page);
  } finally {
    await context.close();
  }
}

const upTo = (last: number) => Array.from({ length: last }, (_, i) => i + 1);
const without = (numbers: number[], gone: readonly number[]) =>
  numbers.filter((n) => !gone.includes(n));
const tilesOf = (numbers: number[]) => numbers.map((n) => ({ drawn: n, shown: n }));

/** What the attachment block says about a photo set. */
interface Entry {
  path: string;
  photos: number;
  missing: string;
  contact_sheets?: { files: string; photos_per_sheet: number };
  inline: string;
}
function entryOf(prompt: string): { block: string; entry: Entry; all: unknown[] } {
  const [, block] = prompt.split("<brain-attachments>\n");
  const json = block!.split("\n").find((line) => line.startsWith("["))!;
  const all = JSON.parse(json) as Entry[];
  return { block: block!, entry: all.find((entry) => "photos" in entry)!, all };
}
/** The numbers a list like `2-4, 9` names. */
const numbersIn = (runs: string) =>
  [...runs.matchAll(/(\d+)(?:-(\d+))?/g)].flatMap(([, from, to = from]) =>
    upTo(Number(to)).slice(Number(from) - 1),
  );

/** Sends the originals and their frames to a new chat, as the composer does; resolves with the agent's turn. */
async function send(draftId: string, files: AttachmentFile[], attachments: ChatImageAttachment[]) {
  const requestId = `${draftId}-send`;
  const text = "Which jars were broken on the way?";
  const headers = {
    "content-type": "application/json",
    origin: host.origin,
    "idempotency-key": requestId,
  };
  const draft = (await (await fetch(`${host.origin}/api/drafts/${draftId}`)).json()) as {
    revision: number;
  };
  const snapshot = {
    snapshotId: requestId,
    requestId,
    text,
    fileIds: files.map((file) => file.fileId),
  };
  const saved = await fetch(`${host.origin}/api/drafts/${draftId}`, {
    method: "PUT",
    headers: { ...headers, "if-match": String(draft.revision) },
    body: JSON.stringify({
      sessionId: null,
      text: "",
      attachmentIds: [],
      fileIds: [],
      snapshots: [{ ...snapshot, state: "dispatched" }],
    }),
  });
  expect(saved.status, await saved.clone().text()).toBe(200);
  const { revision } = (await saved.json()) as { revision: number };
  const socket = new SocketWithHeaders(`${host.origin.replace("http", "ws")}/ws`, {
    headers: { origin: host.origin },
  });
  try {
    const frames: ServerMessage[] = [];
    socket.addEventListener("message", ({ data }) => frames.push(JSON.parse(String(data))));
    await until(() => frames.some((frame) => frame.type === "server_hello"));
    const before = turns.length;
    socket.send(
      JSON.stringify({
        type: "chat_message",
        text,
        requestId,
        draftId,
        draftRef: { draftId, revision },
        attachmentRefs: files.map(({ fileId }) => ({ kind: "attachment", fileId })),
        attachments,
      }),
    );
    await until(() => turns.length > before || frames.some((frame) => frame.type === "error"));
    expect(frames.filter((frame) => frame.type === "error")).toEqual([]);
    return turns[before]!;
  } finally {
    socket.close();
  }
}

describe.skipIf(!executablePath)("contact sheets", () => {
  /** 25 of the first 27 photos: two were deleted. */
  const numbers = without(upTo(27), [4, 19]);
  const open = { bitmaps: 0, urls: 0, workers: 0 };

  test("each photo is under its own number, and a worker draws them", async () => {
    const { bytes, ...sheet } = await withPage((page) =>
      page.evaluate((numbers) => sheets.draw(numbers), numbers),
    );
    expect(sheet).toEqual({
      width: 1565,
      height: 1565,
      type: "image/jpeg",
      tiles: tilesOf(numbers),
      // This page decoded nothing and had no canvas. The next test shows both counts can move.
      seen: { open, total: { bitmaps: 0, canvases: 0, urls: 1, workers: 1 }, mostWorkers: 1 },
    });
    expect(bytes).toBeLessThan(2_000_000);
  });

  test.each([
    ["the browser has no worker canvas", { noCanvas: true, csp: "", workerStart: "" }, 0],
    [
      "the page may not start workers",
      { noCanvas: false, csp: "worker-src 'none'", workerStart: "" },
      1,
    ],
    [
      "the worker's script fails",
      { noCanvas: false, csp: "", workerStart: "throw new Error('no worker today');" },
      1,
    ],
  ])("when %s, the page draws the same sheet", async (_, { csp, ...options }, workers) => {
    const sheet = await withPage(
      (page) =>
        page.evaluate(
          ({ numbers, noCanvas, workerStart }) => {
            if (workerStart) sheets.startWorkersWith(workerStart);
            return sheets.draw(numbers, { noCanvas });
          },
          { numbers, ...options },
        ),
      csp,
    );
    expect(sheet).toMatchObject({ width: 1565, height: 1565, tiles: tilesOf(numbers) });
    expect(sheet.seen).toEqual({
      open,
      total: { bitmaps: 25, canvases: 1, urls: workers, workers },
      mostWorkers: workers,
    });
  });

  test("a sheet of photos no JPEG can make small still fits its limit", async () => {
    const { bytes } = await withPage((page) =>
      page.evaluate((numbers) => sheets.draw(numbers, { noisy: true }), numbers),
    );
    expect(bytes).toBeWithin(1_000_000, 2_000_001);
  });

  test.each([
    { photos: 1, last: 2, deleted: [1] },
    { photos: 4, last: 5, deleted: [3] },
    { photos: 5, last: 6, deleted: [2] },
    { photos: 37, last: 40, deleted: [7, 8, 30] },
    { photos: 200, last: 205, deleted: [1, 50, 51, 52, 199] },
  ])(
    "the agent can account for each of $photos photos, and a reload reads none of them back",
    async ({ photos, last, deleted }) => {
      const draftId = `draft-jars-${photos}`;
      const file = await withPage(async (page) => {
        const setId = await page.evaluate(
          ([draftId, last, deleted]) => sheets.capture(draftId, last, [...deleted]),
          [draftId, last, deleted] as const,
        );
        const finished = await page.evaluate((setId) => sheets.finish(setId), setId);
        expect(finished).toMatchObject({ ok: true });
        return (finished as { value: PhotoSetResponse }).value.file;
      });

      await withPage(async (reloaded) => {
        requests.length = 0;
        const { attachments, previews } = await reloaded.evaluate(
          (file) => sheets.frames([file]),
          file,
        );
        const set = `GET /api/attachments/${file.fileId}`;
        const read = (path: string, count: number) => upTo(count).map((n) => `${set}/${path}/${n}`);
        if (photos > 4)
          expect(requests).toEqual(read("sheets", Math.min(4, file.photoSet!.sheets!.count)));
        expect(previews, "none is a picture of the user's").toBe(0);

        const turn = await send(draftId, [file], attachments);
        const images = turn.attachments ?? [];
        const { block, entry } = entryOf(turn.prompt);
        expect(entry.photos).toBe(photos);

        // From here on only what the agent was given: its images, the entry and the files it names.
        const missing = numbersIn(entry.missing);
        const stored = without(upTo(photos + missing.length), missing).slice(0, photos);
        expect(stored).toEqual(without(upTo(last), deleted));
        const directory = join(host.brain, entry.path);
        for (const number of stored) {
          const name = `photo-${String(number).padStart(3, "0")}.jpg`;
          expect(readFileSync(join(directory, name)).byteLength, name).toBeGreaterThan(0);
        }
        expect(images.length).toBeLessThanOrEqual(4);
        const bytes = images.map(({ data }) => Buffer.from(data, "base64").byteLength);
        expect(bytes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(8_000_000);
        if (!entry.contact_sheets) {
          expect(photos).toBeLessThanOrEqual(4);
          expect(entry.inline).toMatch(/^photos /);
          expect(numbersIn(entry.inline)).toEqual(stored);
          expect(images).toHaveLength(photos);
          return;
        }

        expect(Buffer.byteLength(block)).toBeLessThan(2_048);
        const { files, photos_per_sheet: perSheet } = entry.contact_sheets;
        const names = files.match(/\d{3}/g)!.map(Number);
        const all = upTo(names.at(-1)!);
        expect(entry.inline).toMatch(/^contact sheets /);
        const inline = numbersIn(entry.inline);
        expect(inline).toEqual(all.slice(0, 4));
        const accounted: number[] = [];
        for (const sheet of all) {
          const name = `sheet-${String(sheet).padStart(3, "0")}.jpg`;
          const data = inline.includes(sheet)
            ? images[inline.indexOf(sheet)]!.data
            : readFileSync(join(directory, name)).toString("base64");
          const shows = stored.slice((sheet - 1) * perSheet, sheet * perSheet);
          const options = { columns: Math.sqrt(perSheet), count: shows.length, upTo: 205 };
          const { width, height, tiles } = await reloaded.evaluate(
            ([data, options]) => sheets.read(data, options),
            [data, options] as const,
          );
          expect(Math.max(width, height), name).toBeLessThanOrEqual(1_568);
          expect(tiles, name).toEqual(tilesOf(shows));
          accounted.push(...tiles.map((tile) => tile.shown));
        }
        expect(accounted).toEqual(stored);
      });
    },
    180_000,
  );

  test("after a photo is deleted and the set finished again, no sheet shows it", async () => {
    await withPage(async (page) => {
      const setId = await page.evaluate(() => sheets.capture("draft-oars", 40, []));
      const finish = async (held: number[] = []) => {
        const answer = await page.evaluate(([id, held]) => sheets.finish(id, held), [
          setId,
          held,
        ] as const);
        return (answer as { value: PhotoSetResponse }).value.file;
      };
      const before = await finish();
      expect(before.photoSet!.sheets).toEqual({ count: 3, photosPerSheet: 16 });

      await page.evaluate(async (id) => {
        await sheets.reopen(id);
        await sheets.remove(id, 20);
      }, setId);
      requests.length = 0;
      const after = await finish(without(upTo(40), [17, 20]));
      // The first sheet still shows what it did, so it stays. This page held all other photos but one.
      const set = `/api/attachments/${setId}`;
      const last = `POST ${set}/finish`;
      expect(requests.slice(0, requests.indexOf(last) + 1)).toEqual([
        `GET ${set}/photos`,
        `GET ${set}/photos/17`,
        `PUT ${set}/sheets/2`,
        `PUT ${set}/sheets/3`,
        last,
      ]);
      const { attachments } = await page.evaluate((file) => sheets.frames([file]), after);
      const stored = without(upTo(40), [20]);
      const seen: number[] = [];
      for (const [index, { data, sheet }] of attachments.entries()) {
        expect(sheet).toBe(index + 1);
        const count = Math.min(16, stored.length - index * 16);
        const { tiles } = await page.evaluate(
          ([data, count]) => sheets.read(data, { columns: 4, count, upTo: 205 }),
          [data, count] as const,
        );
        expect(tiles.map((tile) => tile.drawn)).toEqual(tiles.map((tile) => tile.shown));
        seen.push(...tiles.map((tile) => tile.shown));
      }
      expect(seen).toEqual(stored);
    });
  }, 60_000);

  test("an image attached before the set takes a place, and the agent is told which sheets are left", async () => {
    await withPage(async (page) => {
      const draftId = "draft-map";
      const image = await page.evaluate((id) => sheets.attachImage(id, "harbour.jpg"), draftId);
      const set = await page.evaluate(async (id) => {
        const finished = await sheets.finish(await sheets.capture(id, 16, []));
        return (finished as { value: PhotoSetResponse }).value.file;
      }, draftId);
      expect(set.photoSet!.sheets).toEqual({ count: 4, photosPerSheet: 4 });
      const files = [image, set];
      const { attachments, previews } = await page.evaluate((files) => sheets.frames(files), files);
      expect(attachments.map(({ fileId, sheet }) => [fileId, sheet])).toEqual([
        [image.fileId, undefined],
        [set.fileId, 1],
        [set.fileId, 2],
        [set.fileId, 3],
      ]);
      expect(previews, "the image is the user's picture, the sheets are not").toBe(1);
      const turn = await send(draftId, files, attachments);
      expect(turn.attachments).toHaveLength(4);
      expect(entryOf(turn.prompt).all).toMatchObject([
        { id: image.fileId, inline: true },
        {
          id: set.fileId,
          contact_sheets: { files: "sheet-001.jpg to sheet-004.jpg", photos_per_sheet: 4 },
          inline: "contact sheets 1-3",
        },
      ]);
    });
  }, 60_000);
});
