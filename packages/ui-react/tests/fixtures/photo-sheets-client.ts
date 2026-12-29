/**
 * The page side of `../photo-sheets-runtime.test.ts`: draws contact sheets, and
 * takes, finishes and frames a photo set on the page's own host.
 */
import type {
  AttachmentFile,
  ChatImageAttachment,
  PhotoSetResponse,
} from "@schlessera/brain-ui-sdk/protocol";
import { ensureFrame, framesFor, subscribeFrames } from "../../src/lib/image-frames.js";
import { drawSheet, finishPhotoSet } from "../../src/lib/photo-sheets.js";
import type { BrainUiServices } from "../../src/root.js";
import { startWorkersWith, watch } from "./page-watch.js";
import { numberedPhoto, readTiles } from "./photo-tiles.js";

/** A photo that fills its tile with unrelated pixels of full colour: 25 of them are 2,088,637 bytes at the first quality. */
async function noise(number: number): Promise<Blob> {
  const context = new OffscreenCanvas(307, 307).getContext("2d")!;
  const image = context.createImageData(307, 307);
  let state = number;
  for (let i = 0; i < image.data.length; i++) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    image.data[i] = i % 4 === 3 || state >>> 31 ? 255 : 0;
  }
  context.putImageData(image, 0, 0);
  return context.canvas.convertToBlob({ type: "image/png" });
}

/**
 * Draws photos `numbers` five to a row, and says what is on the sheet and what
 * drawing it opened on this page. `noCanvas` takes the worker canvas away only
 * while it draws: the test photos and the reader need it.
 */
async function draw(numbers: number[], { noisy = false, noCanvas = false } = {}) {
  const tiles: { number: number; photo: Blob }[] = [];
  for (const number of numbers)
    tiles.push({ number, photo: await (noisy ? noise : numberedPhoto)(number) });
  const seen = watch();
  const canvas = Object.getOwnPropertyDescriptor(globalThis, "OffscreenCanvas")!;
  if (noCanvas) Reflect.deleteProperty(globalThis, "OffscreenCanvas");
  const { blob, width, height } = await drawSheet(tiles, 5);
  Object.defineProperty(globalThis, "OffscreenCanvas", canvas);
  const drawn = { width, height, type: blob.type, seen: seen() };
  const read = await readTiles(blob, { columns: 5, count: numbers.length, upTo: 205 });
  return { bytes: blob.size, ...drawn, tiles: read };
}

/** The parts of an app's root that a photo set uses. The app itself needs the whole kit built. */
const root = {
  apiBase: () => "/api",
  request: (url: string, init?: RequestInit) => fetch(url, init),
  stores: { drafts: { subscribe: () => () => {}, getState: () => ({ drafts: {}, sends: {} }) } },
} as unknown as BrainUiServices;

async function call(path: string, init: RequestInit = {}) {
  const response = await fetch(`/api${path}`, init);
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
  return response;
}

/** Stores photos 1 to `last` in the draft's set, deletes `deleted`, and leaves the set open. */
async function capture(draftId: string, last: number, deleted: number[]): Promise<string> {
  const created = await call(`/drafts/${draftId}/photo-set`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: null }),
  });
  const { file } = (await created.json()) as PhotoSetResponse;
  for (let number = 1; number <= last; number++)
    await call(`/attachments/${file.fileId}/photos/${number}`, {
      method: "PUT",
      headers: { "content-type": "image/jpeg", "idempotency-key": `${draftId}-${number}` },
      body: await numberedPhoto(number),
    });
  for (const number of deleted) await remove(file.fileId, number);
  return file.fileId;
}

const remove = (setId: string, number: number) =>
  call(`/attachments/${setId}/photos/${number}`, { method: "DELETE" });

/** Opens a finished set again, as adding or deleting a photo does. */
const reopen = (setId: string) => call(`/attachments/${setId}/reopen`, { method: "POST" });

/** Stores an ordinary image in the draft, and frames it from the picked bytes as the composer does. */
async function attachImage(draftId: string, name: string): Promise<AttachmentFile> {
  const picked = await numberedPhoto(7);
  const stored = await call(`/drafts/${draftId}/files`, {
    method: "POST",
    headers: {
      "content-type": "image/jpeg",
      "idempotency-key": `${draftId}-${name}`,
      "x-file-name": name,
    },
    body: picked,
  });
  const file = (await stored.json()) as AttachmentFile;
  ensureFrame(root, file, picked);
  return file;
}

/** Finishes the set, with copies of the photos `held` on this page. */
async function finish(setId: string, held: number[] = []) {
  const copies = new Map<number, Blob>();
  for (const number of held) copies.set(number, await numberedPhoto(number));
  return finishPhotoSet(root, setId, { copies });
}

/** The frames a message with these originals carries, once they are made. */
async function frames(files: AttachmentFile[]): Promise<{
  attachments: ChatImageAttachment[];
  previews: number;
}> {
  for (const file of files) ensureFrame(root, file);
  let made = framesFor(root, files);
  while (!made) {
    await new Promise<void>((resolve) => {
      const stop = subscribeFrames(root, () => (stop(), resolve()));
    });
    made = framesFor(root, files);
  }
  return { attachments: made.attachments, previews: made.previews.length };
}

/** Width, height and tiles of a sheet, from its base64 bytes. */
async function read(data: string, options: Parameters<typeof readTiles>[1]) {
  const blob = await (await fetch(`data:image/jpeg;base64,${data}`)).blob();
  const { width, height } = await createImageBitmap(blob);
  return { width, height, tiles: await readTiles(blob, options) };
}

const sheets = { attachImage, capture, draw, finish, frames, read, remove, reopen, startWorkersWith };
export type Sheets = typeof sheets;
Object.assign(globalThis, { sheets });
