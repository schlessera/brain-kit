/**
 * Contact sheets of a photo set (#6584): pictures that show many photos of the
 * set, each with its number, so an agent sees the whole set at once and can
 * open one photo by its number.
 *
 * {@link finishPhotoSet} is what capture mode calls when the camera closes. It
 * imports this module on demand. Nothing in the initial bundle may.
 */
import {
  MAX_IMAGES_PER_MESSAGE,
  PHOTO_SET_INLINE_PHOTOS,
  PHOTO_SHEET_MAX_BYTES,
  PHOTO_SHEET_MAX_EDGE,
  type PhotoSetResponse,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  photoSetPhotosResponseSchema,
  photoSetResponseSchema,
} from "@schlessera/brain-ui-sdk/schemas";
import type { BrainUiServices } from "../root.js";
import { askWorker } from "./canvas-worker.js";
import type { DraftCallResult } from "./draft-api.js";
import { ensureFrame } from "./image-frames.js";

/**
 * The most photos in one row of a sheet, and so the smallest tile: 313 px.
 * Measured (`scripts/measure/measure-contact-sheet.ts`): at that size a 30-point
 * heading on an A4 page that fills the photo can still be read, and with six in
 * a row it can't (docs/decisions/photo-contact-sheets.md).
 */
const SHEET_MAX_COLUMNS = 5;
/** The fewest, and so the largest tile. */
const SHEET_MIN_COLUMNS = 2;
/** Between two photos, in pixels. */
const GAP = 6;
/** The longest side a photo gets on any sheet. A copy has to be at least that large. */
export const SHEET_PHOTO_MAX_EDGE = Math.floor(PHOTO_SHEET_MAX_EDGE / SHEET_MIN_COLUMNS) - GAP;

interface SheetPlan {
  /** 1 for the first. */
  number: number;
  /** Tiles in a full row, and rows on a full sheet. */
  columns: number;
  /** The numbers of its photos, in order. */
  photos: number[];
}

/**
 * Which photos go on which sheet: in number order, with tiles as large as the
 * message's four images allow and never smaller than a photo stays readable. A
 * set too large for four such sheets gets more of them. A set of up to four
 * photos travels as its photos and has none.
 */
export function planSheets(photos: readonly number[]): SheetPlan[] {
  if (photos.length <= PHOTO_SET_INLINE_PHOTOS) return [];
  let columns = SHEET_MIN_COLUMNS;
  while (columns < SHEET_MAX_COLUMNS && photos.length > MAX_IMAGES_PER_MESSAGE * columns ** 2)
    columns++;
  const perSheet = columns ** 2;
  return Array.from({ length: Math.ceil(photos.length / perSheet) }, (_, index) => ({
    number: index + 1,
    columns,
    photos: photos.slice(index * perSheet, (index + 1) * perSheet),
  }));
}

interface SheetTile {
  number: number;
  photo: Blob;
}

interface Drawing {
  tiles: readonly SheetTile[];
  columns: number;
  gap: number;
  maxEdge: number;
  maxBytes: number;
}

interface DrawnSheet {
  blob: Blob;
  width: number;
  height: number;
}

/**
 * Draws one sheet. A photo keeps its shape and sits at the bottom right of its
 * square tile, so the number at the top left covers nothing of a 4:3 or a
 * longer photo.
 *
 * The worker gets this function as source text, so it may use nothing from
 * this module: only its arguments and what every worker has.
 */
async function draw(
  { tiles, columns, gap, maxEdge, maxBytes }: Drawing,
  createCanvas: (width: number, height: number) => OffscreenCanvas | HTMLCanvasElement,
): Promise<DrawnSheet> {
  const tile = Math.floor(maxEdge / columns);
  const width = tile * Math.min(columns, tiles.length);
  const height = tile * Math.ceil(tiles.length / columns);
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d") as
    | OffscreenCanvasRenderingContext2D
    | CanvasRenderingContext2D
    | null;
  if (!context) throw new Error("no 2D canvas");
  context.imageSmoothingQuality = "high";
  context.fillStyle = "#444";
  context.fillRect(0, 0, width, height);
  const size = Math.max(20, Math.round(tile * 0.07));
  context.font = `bold ${size}px sans-serif`;
  for (const [index, { number, photo }] of tiles.entries()) {
    const left = tile * (index % columns);
    const top = tile * Math.floor(index / columns);
    // One photo at a time: each takes some 20 MB once it is decoded.
    const image = await createImageBitmap(photo);
    try {
      const scale = Math.min(1, (tile - gap) / Math.max(image.width, image.height));
      const [wide, high] = [image.width * scale, image.height * scale].map((side) =>
        Math.max(1, Math.round(side)),
      ) as [number, number];
      const inset = tile - gap / 2;
      context.drawImage(image, left + inset - wide, top + inset - high, wide, high);
    } finally {
      image.close();
    }
    const text = String(number);
    const pad = Math.round(size * 0.3);
    context.fillStyle = "#000";
    context.fillRect(
      left + gap / 2,
      top + gap / 2,
      Math.ceil(context.measureText(text).width) + 2 * pad,
      size + pad,
    );
    context.fillStyle = "#fff";
    // Digits are some 0.72 of the font size tall. On a whole pixel they are not blurred.
    const baseline = Math.round((size + pad + 0.72 * size) / 2);
    context.fillText(text, left + gap / 2 + pad, top + gap / 2 + baseline);
  }
  const type = "image/jpeg";
  for (const quality of [0.85, 0.7, 0.5]) {
    const blob =
      "convertToBlob" in canvas
        ? await canvas.convertToBlob({ type, quality })
        : await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
    if (!blob?.size || blob.type !== type) throw new Error("no JPEG encoder");
    if (blob.size <= maxBytes) return { blob, width, height };
  }
  throw new Error("the sheet is too large");
}

const workerSource = () => `const draw = ${draw.toString()};
onmessage = async ({ data }) => {
  try {
    postMessage(await draw(data, (width, height) => new OffscreenCanvas(width, height)));
  } catch {
    postMessage(null);
  }
};`;

/** One contact sheet as a JPEG, drawn in a worker of its own, or on the page where that fails. */
export async function drawSheet(tiles: readonly SheetTile[], columns: number): Promise<DrawnSheet> {
  const drawing: Drawing = {
    tiles,
    columns,
    gap: GAP,
    maxEdge: PHOTO_SHEET_MAX_EDGE,
    maxBytes: PHOTO_SHEET_MAX_BYTES,
  };
  return (
    (await askWorker<DrawnSheet>(workerSource(), drawing)) ??
    draw(drawing, (width, height) =>
      Object.assign(document.createElement("canvas"), { width, height }),
    )
  );
}

/** How long the host may take to answer: a call, and one that moves a picture. */
const CALL_TIMEOUT_MS = 15_000;
const PICTURE_TIMEOUT_MS = 60_000;

const REFUSED_FOR_SPACE = 507;

/**
 * Finishes an open photo set, so that it can be sent. A set of more than four
 * photos first gets its contact sheets: each is drawn and stored with the set,
 * unless the host has it already, so calling again after a failure or a change
 * draws only what is missing.
 *
 * `copies` are small copies of photos of the set, by number, with a longest side
 * of at least {@link SHEET_PHOTO_MAX_EDGE} unless the photo is smaller. The sheets
 * are drawn from them, and the other photos are read from the host. A copy is never sent as one of up to four
 * photos: those go as the host stores them. A set whose sheets can't be drawn, or
 * for which the host has no room, is finished without them: the agent is then
 * told that there are none, and still opens photos by number.
 *
 * Any other failure leaves the set open and is returned: status 0 when the host
 * did not answer or `signal` aborted, else the host's refusal.
 */
export async function finishPhotoSet(
  root: BrainUiServices,
  setId: string,
  { copies, signal }: { copies?: ReadonlyMap<number, Blob>; signal?: AbortSignal } = {},
): Promise<DraftCallResult<PhotoSetResponse>> {
  const set = `/attachments/${encodeURIComponent(setId)}`;
  type Failure = Extract<DraftCallResult<never>, { ok: false }>;
  const NO_ANSWER: Failure = { ok: false, status: 0, body: {} };
  const call = async <T>(
    path: string,
    read: (response: Response) => Promise<T | null>,
    init: RequestInit = {},
    timeout = CALL_TIMEOUT_MS,
  ): Promise<{ ok: true; value: T } | Failure> => {
    const limit = AbortSignal.timeout(timeout);
    try {
      const response = await root.request(`${root.apiBase()}${set}${path}`, {
        cache: "no-store",
        ...init,
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        return { ok: false, status: response.status, body: body ?? {} };
      }
      const value = await read(response);
      return value === null ? NO_ANSWER : { ok: true, value };
    } catch {
      return NO_ANSWER;
    }
  };

  const listed = await call("/photos", async (response) => {
    const parsed = photoSetPhotosResponseSchema.safeParse(await response.json());
    return parsed.success ? parsed.data : null;
  });
  if (!listed.ok) return listed;
  const { file, photos, sheets } = listed.value;
  const drawn = new Map<number, Blob>();
  const plan = file.photoSet?.state === "open" ? planSheets(photos.map((p) => p.number)) : [];
  for (const sheet of plan) {
    const shown = String(sheet.photos);
    if (sheets.some((s) => s.number === sheet.number && String(s.photos) === shown)) continue;
    const tiles: SheetTile[] = [];
    for (const number of sheet.photos) {
      const copy = copies?.get(number);
      if (copy) {
        tiles.push({ number, photo: copy });
        continue;
      }
      const read = await call(`/photos/${number}`, (r) => r.blob(), {}, PICTURE_TIMEOUT_MS);
      if (!read.ok) return read;
      tiles.push({ number, photo: read.value });
    }
    const picture = await drawSheet(tiles, sheet.columns).catch(() => null);
    if (signal?.aborted) return NO_ANSWER;
    if (!picture) break;
    const stored = await call(
      `/sheets/${sheet.number}?photos=${shown}`,
      async () => true,
      { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: picture.blob },
      PICTURE_TIMEOUT_MS,
    );
    if (!stored.ok && stored.status !== REFUSED_FOR_SPACE) return stored;
    if (!stored.ok) break;
    drawn.set(sheet.number, picture.blob);
  }

  const finished = await call(
    "/finish",
    async (response) => {
      const parsed = photoSetResponseSchema.safeParse(await response.json());
      return parsed.success ? (parsed.data as PhotoSetResponse) : null;
    },
    { method: "POST" },
  );
  // What was just drawn goes with the message as it is, without reading it back.
  if (finished.ok)
    ensureFrame(
      root,
      finished.value.file,
      photos.length > PHOTO_SET_INLINE_PHOTOS
        ? drawn
        : new Map(photos.map(({ number }) => [number, undefined])),
    );
  return finished;
}
