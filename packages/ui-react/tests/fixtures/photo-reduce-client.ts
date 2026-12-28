/** The page side of `../photo-reduce-runtime.test.ts`: test photos, and a count of what stays open. */
import { PHOTO_PRESET, type PhotoPreset, PhotoReduceError, reducePhoto } from "../../src/lib/photo-reduce.js";
import { type ExifFields, metadataSegments, withExif } from "./exif.js";
import { startWorkersWith, watch } from "./page-watch.js";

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
