/**
 * Turns one camera photo into a small JPEG that keeps its fine detail (#6582).
 *
 * The work runs in a worker of its own, so the shutter stays responsive. Each
 * photo gets a fresh worker that is stopped once it has answered, which frees
 * the full-size picture whatever happened to it: a caller has nothing to
 * release. Photos are processed one at a time, because a decoded 12-megapixel
 * picture takes 48 MB. Where a worker or its canvas is missing or fails, the
 * same code runs on the page.
 *
 * Capture mode imports this module on demand. Nothing in the initial bundle may.
 */
import { askWorker } from "./canvas-worker.js";

export interface PhotoPreset {
  /** Longest side of the result in pixels. A smaller photo keeps its size. */
  maxEdge: number;
  /** JPEG quality, 0 to 1. */
  quality: number;
  /** How much of the difference to a 3×3 blur is added back after scaling. 0 is off. */
  sharpen: number;
}

/**
 * Chosen by measurement: the smallest file that loses no detail a larger one
 * keeps. `scripts/measure/measure-photo-preset.ts` prints the comparison.
 * 2,576 px is also the longest side any Claude model uses.
 */
export const PHOTO_PRESET: Readonly<PhotoPreset> = { maxEdge: 2576, quality: 0.75, sharpen: 1 };

export interface ReducedPhoto {
  /** The JPEG. It carries no EXIF data: no position, no camera, no time. */
  blob: Blob;
  width: number;
  height: number;
  bytes: number;
  /**
   * When the photo was taken, in milliseconds since the epoch: the EXIF time
   * of an image, or now for a video frame. `null` when the image does not say.
   */
  capturedAt: number | null;
  /** A small copy, where one was asked for and could be made. */
  copy?: Blob;
}

const PROBLEMS = {
  unreadable: "This photo could not be read.",
  blank: "This photo came out black.",
  failed: "This browser could not make a smaller copy of the photo.",
} as const;

/** Why there is no reduced photo. `message` is a sentence for the owner. */
export class PhotoReduceError extends Error {
  override name = "PhotoReduceError";
  constructor(
    readonly reason: keyof typeof PROBLEMS,
    options?: ErrorOptions,
  ) {
    super(PROBLEMS[reason], options);
  }
}

type Rendered = { blob: Blob; width: number; height: number; copy?: Blob } | "unreadable" | "blank";

/**
 * Scales, sharpens and encodes `image`, and closes it. With a `copyEdge` the
 * result has a small copy as well, see {@link reducePhoto}.
 *
 * The worker gets this function as source text, so it may use nothing from
 * this module: only its arguments and what every worker has.
 */
async function render(
  image: ImageBitmap,
  { maxEdge, quality, sharpen }: PhotoPreset,
  copyEdge: number,
  createCanvas: (width: number, height: number) => OffscreenCanvas | HTMLCanvasElement,
): Promise<Rendered> {
  const scale = Math.min(1, maxEdge / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d") as
    | OffscreenCanvasRenderingContext2D
    | CanvasRenderingContext2D
    | null;
  try {
    if (!context) throw new Error("no 2D canvas");
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, width, height);
  } finally {
    image.close();
  }

  const picture = context.getImageData(0, 0, width, height);
  const { data } = picture;
  const light = new Uint8ClampedArray(width * height);
  let unpainted = false;
  let brightest = 0;
  for (let i = 0, at = 0; i < light.length; i++, at += 4) {
    const [red, green, blue] = [data[at]!, data[at + 1]!, data[at + 2]!];
    light[i] = 0.299 * red + 0.587 * green + 0.114 * blue;
    brightest |= red | green | blue;
    // Not `!== 255`: WebKit rounds pixels of a scaled opaque photo to 254.
    unpainted ||= data[at + 3] === 0;
  }
  // WebKit decodes a file that breaks off and leaves the missing part
  // transparent, and a canvas that ran out of memory draws nothing at all.
  // JPEG would turn both into black.
  if (unpainted) return "unreadable";
  if (!brightest) return "blank";

  if (sharpen > 0) {
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const i = y * width + x;
        const above = i - width;
        const below = i + width;
        const blurred =
          (4 * light[i]! +
            2 * (light[i - 1]! + light[i + 1]! + light[above]! + light[below]!) +
            light[above - 1]! +
            light[above + 1]! +
            light[below - 1]! +
            light[below + 1]!) /
          16;
        const edge = sharpen * (light[i]! - blurred);
        data[i * 4] = data[i * 4]! + edge;
        data[i * 4 + 1] = data[i * 4 + 1]! + edge;
        data[i * 4 + 2] = data[i * 4 + 2]! + edge;
      }
    }
    context.putImageData(picture, 0, 0);
  }

  const encode = async (from: OffscreenCanvas | HTMLCanvasElement, quality: number) => {
    const type = "image/jpeg";
    const blob =
      "convertToBlob" in from
        ? await from.convertToBlob({ type, quality })
        : await new Promise<Blob | null>((resolve) => from.toBlob(resolve, type, quality));
    if (!blob?.size || blob.type !== type) throw new Error("no JPEG encoder");
    return blob;
  };
  const blob = await encode(canvas, quality);
  if (!copyEdge) return { blob, width, height };

  // Browsers halve a picture before they fit it to a smaller size. From an exact half they draw it as
  // from the photo itself; from another size up to 2 of 100 letters more or less can be read (#6673).
  const longest = Math.max(width, height);
  const smaller = longest / 2 >= copyEdge ? 0.5 : Math.min(1, copyEdge / longest);
  const small = createCanvas(
    Math.max(1, Math.round(width * smaller)),
    Math.max(1, Math.round(height * smaller)),
  );
  try {
    const pen = small.getContext("2d") as typeof context;
    pen.imageSmoothingQuality = "high";
    pen.drawImage(canvas, 0, 0, small.width, small.height);
    // As above: without memory for it, this canvas stays empty and would come out black.
    if (!pen.getImageData(0, 0, 1, 1).data[3]) throw new Error("nothing was drawn");
    return { blob, width, height, copy: await encode(small, 0.85) };
  } catch {
    // The photo is what counts. It can be read again for a copy.
    return { blob, width, height };
  }
}

const workerSource = () => `const render = ${render.toString()};
onmessage = async ({ data: { image, preset, copyEdge } }) => {
  try {
    const bitmap = image instanceof Blob ? await createImageBitmap(image) : image;
    const createCanvas = (width, height) => new OffscreenCanvas(width, height);
    postMessage(await render(bitmap, preset, copyEdge, createCanvas));
  } catch {
    postMessage(null);
  }
};`;

async function renderOnPage(
  image: Blob | ImageBitmap,
  preset: PhotoPreset,
  copyEdge: number,
): Promise<Rendered> {
  let bitmap: ImageBitmap;
  try {
    bitmap = image instanceof Blob ? await createImageBitmap(image) : image;
  } catch {
    return "unreadable";
  }
  return render(bitmap, preset, copyEdge, (width, height) =>
    Object.assign(document.createElement("canvas"), { width, height }),
  );
}

let lastPhoto: Promise<unknown> = Promise.resolve();

/**
 * Reduces a photo, or the frame a video shows at the moment of the call.
 *
 * With a `copyEdge`, the result has a small copy, from which the photo can be
 * drawn with a longest side of up to that: half the photo's width and height, or
 * `copyEdge` itself where half is less. It is made from the reduced picture
 * before that is encoded, so the photo is not decoded a second time.
 *
 * Rejects with a {@link PhotoReduceError}. A black or incomplete picture is
 * such an error, never a result. A missing copy is not one.
 */
export async function reducePhoto(
  source: Blob | HTMLVideoElement,
  preset: PhotoPreset = PHOTO_PRESET,
  copyEdge = 0,
): Promise<ReducedPhoto> {
  let image: Blob | ImageBitmap;
  let capturedAt: number | null;
  if (source instanceof Blob) {
    image = source;
    capturedAt = await readCaptureTime(source);
  } else {
    capturedAt = Date.now();
    try {
      image = await createImageBitmap(source);
    } catch (cause) {
      throw new PhotoReduceError("unreadable", { cause });
    }
  }

  const photo = lastPhoto.then(async () => {
    try {
      const inWorker = await askWorker<Rendered>(workerSource(), { image, preset, copyEdge });
      // The page also gets the last word on a photo the worker could not read.
      if (inWorker && typeof inWorker === "object") return inWorker;
      return await renderOnPage(image, preset, copyEdge);
    } catch (cause) {
      throw new PhotoReduceError("failed", { cause });
    } finally {
      if (!(image instanceof Blob)) image.close();
    }
  });
  // Only the turn is kept for the next photo. The result is the caller's alone to hold.
  lastPhoto = photo.then(
    () => {},
    () => {},
  );
  const result = await photo;
  if (typeof result === "string") throw new PhotoReduceError(result);
  return { ...result, bytes: result.blob.size, capturedAt };
}

/** EXIF sits in one of the first segments of a JPEG, and a segment holds at most 64 KiB. */
const EXIF_SEARCH_BYTES = 128 * 1024;

/** The EXIF capture time of a JPEG. Without a stated zone it is this device's local time. */
export async function readCaptureTime(photo: Blob): Promise<number | null> {
  try {
    const view = new DataView(await photo.slice(0, EXIF_SEARCH_BYTES).arrayBuffer());
    const text = (at: number, length: number) =>
      String.fromCharCode(...new Uint8Array(view.buffer, at, length));
    if (view.getUint16(0) !== 0xffd8) return null;
    let segment = 2;
    while (view.getUint16(segment) !== 0xffe1 || text(segment + 4, 6) !== "Exif\0\0") {
      if (view.getUint8(segment) !== 0xff) return null;
      segment += 2 + view.getUint16(segment + 2);
    }
    const tiff = segment + 10;
    const little = view.getUint16(tiff) === 0x4949;
    /** The position a tag points to. Every tag read here is a pointer or too long to sit in its entry. */
    const find = (directory: number, tag: number): number | null => {
      const entries = view.getUint16(directory, little);
      for (let i = 0; i < entries; i++) {
        const entry = directory + 2 + i * 12;
        if (view.getUint16(entry, little) === tag) return tiff + view.getUint32(entry + 8, little);
      }
      return null;
    };
    const exif = find(tiff + view.getUint32(tiff + 4, little), 0x8769);
    const taken = exif && find(exif, 0x9003);
    if (!exif || !taken) return null;
    const zone = find(exif, 0x9011);
    const [date, time] = text(taken, 19).split(" ");
    const at = Date.parse(`${date!.replaceAll(":", "-")}T${time}${zone ? text(zone, 6) : ""}`);
    return Number.isNaN(at) ? null : at;
  } catch {
    // Cut-off or malformed EXIF reads past the end. The photo itself may be fine.
    return null;
  }
}
