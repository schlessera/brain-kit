/** The page side of `../photo-reduce-runtime.test.ts`: test photos, and a count of what stays open. */
import { PHOTO_PRESET, type PhotoPreset, PhotoReduceError, reducePhoto } from "../../src/lib/photo-reduce.js";
import { type ExifFields, metadataSegments, withExif } from "./exif.js";

/** Top left, top right, bottom left, bottom right. */
type Corners = [string, string, string, string];
const COLOURS: Record<string, string> = {
  red: "#d22",
  green: "#2b3",
  blue: "#23d",
  yellow: "#ec2",
};

function canvasOf(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return { canvas, context: canvas.getContext("2d")! };
}

function paint(context: CanvasRenderingContext2D, corners: Corners) {
  const { width, height } = context.canvas;
  corners.forEach((name, i) => {
    context.fillStyle = COLOURS[name] ?? name;
    context.fillRect(i % 2 ? width / 2 : 0, i > 1 ? height / 2 : 0, width / 2, height / 2);
  });
}

async function photo(
  width: number,
  height: number,
  options: { corners?: Corners; exif?: ExifFields; type?: string } = {},
): Promise<Blob> {
  const { canvas, context } = canvasOf(width, height);
  paint(context, options.corners ?? ["red", "green", "blue", "yellow"]);
  const type = options.type ?? "image/jpeg";
  const blob = await new Promise<Blob>((resolve) => canvas.toBlob((b) => resolve(b!), type, 0.95));
  if (!options.exif) return blob;
  return new Blob([withExif(new Uint8Array(await blob.arrayBuffer()), options.exif)], { type });
}

/** What the picture shows in the middle of each quarter, as the nearest colour name. */
async function cornersOf(blob: Blob): Promise<string[]> {
  const bitmap = await createImageBitmap(blob);
  const { context } = canvasOf(bitmap.width, bitmap.height);
  context.drawImage(bitmap, 0, 0);
  const names = Object.entries(COLOURS).map(([name, hex]) => ({
    name,
    rgb: [...hex.slice(1)].map((digit) => Number.parseInt(digit, 16) * 17),
  }));
  return [0, 1, 2, 3].map((i) => {
    const x = Math.floor(bitmap.width * (i % 2 ? 0.75 : 0.25));
    const y = Math.floor(bitmap.height * (i > 1 ? 0.75 : 0.25));
    const seen = context.getImageData(x, y, 1, 1).data;
    const distance = ({ rgb }: { rgb: number[] }) =>
      Math.hypot(...rgb.map((value, channel) => value - seen[channel]!));
    return names.toSorted((a, b) => distance(a) - distance(b))[0]!.name;
  });
}

/**
 * A playing video of a canvas; `show` resolves once the video shows the new
 * picture. The canvas is repainted until then: it only sends a frame when painted.
 */
async function video(width: number, height: number) {
  const { canvas, context } = canvasOf(width, height);
  const element = document.createElement("video");
  element.muted = true;
  const show = async (corners: Corners) => {
    for (;;) {
      paint(context, corners);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const { context: probe } = canvasOf(width, height);
      probe.drawImage(element, 0, 0);
      const still = await new Promise<Blob>((resolve) =>
        probe.canvas.toBlob((blob) => resolve(blob!)),
      );
      if (String(await cornersOf(still)) === String(corners)) return;
    }
  };
  paint(context, ["red", "red", "red", "red"]);
  element.srcObject = canvas.captureStream(30);
  await element.play();
  return { element, show };
}

/** Runs `code` in every later worker before the worker's own script. */
function startWorkersWith(code: string) {
  const createUrl = URL.createObjectURL.bind(URL);
  URL.createObjectURL = (source) =>
    createUrl(new Blob([code, "\n", source as Blob], { type: "text/javascript" }));
}

/** Counts what `reducePhoto` opens on this page. Call it after the test photos exist. */
function watch() {
  const bitmaps = new Set<ImageBitmap>();
  const urls = new Set<string>();
  const workers = new Set<Worker>();
  const total = { bitmaps: 0, urls: 0, workers: 0, canvases: 0 };
  let mostWorkers = 0;

  const decode = globalThis.createImageBitmap.bind(globalThis) as (
    ...request: unknown[]
  ) => Promise<ImageBitmap>;
  globalThis.createImageBitmap = (async (...request: unknown[]) => {
    const bitmap = await decode(...request);
    total.bitmaps++;
    bitmaps.add(bitmap);
    const close = bitmap.close.bind(bitmap);
    bitmap.close = () => {
      bitmaps.delete(bitmap);
      close();
    };
    return bitmap;
  }) as typeof createImageBitmap;

  const createUrl = URL.createObjectURL.bind(URL);
  const revokeUrl = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (source) => {
    const url = createUrl(source);
    total.urls++;
    urls.add(url);
    return url;
  };
  URL.revokeObjectURL = (url) => {
    urls.delete(url);
    revokeUrl(url);
  };

  globalThis.Worker = class extends Worker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      total.workers++;
      workers.add(this);
      mostWorkers = Math.max(mostWorkers, workers.size);
    }
    override terminate() {
      workers.delete(this);
      super.terminate();
    }
  };

  const createElement = document.createElement.bind(document);
  document.createElement = ((name: string) => {
    if (name === "canvas") total.canvases++;
    return createElement(name);
  }) as typeof document.createElement;
  if (globalThis.OffscreenCanvas)
    globalThis.OffscreenCanvas = class extends OffscreenCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        total.canvases++;
      }
    };

  return () => ({
    open: { bitmaps: bitmaps.size, urls: urls.size, workers: workers.size },
    total: { ...total },
    mostWorkers,
  });
}

/** The result in a form a test can read back. */
async function reduce(source: Blob | HTMLVideoElement, preset?: PhotoPreset) {
  try {
    const { blob, ...rest } = await reducePhoto(source, preset);
    return { ...rest, type: blob.type, blobSize: blob.size };
  } catch (error) {
    if (!(error instanceof PhotoReduceError)) throw error;
    return { reason: error.reason, message: error.message };
  }
}

async function segmentsOf(blob: Blob): Promise<string[]> {
  return metadataSegments(new Uint8Array(await blob.arrayBuffer()));
}

const photos = {
  PHOTO_PRESET,
  cornersOf,
  photo,
  reduce,
  reducePhoto,
  segmentsOf,
  startWorkersWith,
  video,
  watch,
};
export type Photos = typeof photos;
Object.assign(globalThis, { photos });
