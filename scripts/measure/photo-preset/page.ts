/** The browser half of `../measure-photo-preset.ts`: reduces a scene and reads its details back. */
import { type PhotoPreset, reducePhoto } from "../../../packages/ui-react/src/lib/photo-reduce.ts";
import { type Mark, SCENE_WIDTH, type Scene, makeScene } from "./scenes.ts";

/** A detail counts as read when it matches the right candidate best, and at least this well. */
const LEAST_MATCH = 0.5;

interface Picture {
  width: number;
  height: number;
  light: Float32Array;
}

async function look(photo: Blob, longEdge?: number): Promise<Picture> {
  const bitmap = await createImageBitmap(photo);
  const scale = longEdge ? Math.min(1, longEdge / bitmap.width) : 1;
  const [width, height] = [Math.round(bitmap.width * scale), Math.round(bitmap.height * scale)];
  const context = new OffscreenCanvas(width, height).getContext("2d", {
    willReadFrequently: true,
  })!;
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const { data } = context.getImageData(0, 0, width, height);
  const light = new Float32Array(width * height);
  for (let i = 0; i < light.length; i++)
    light[i] = 0.299 * data[i * 4]! + 0.587 * data[i * 4 + 1]! + 0.114 * data[i * 4 + 2]!;
  return { width, height, light };
}

/** Compares the place where a detail should be with everything it could have been. */
function reads(picture: Picture, mark: Mark): boolean {
  const scale = picture.width / SCENE_WIDTH;
  const { width, height } = mark.candidates[0]!;
  const seen = new Float32Array(width * height);
  const inside = (value: number, size: number) => Math.min(size - 1.001, Math.max(0, value));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const px = inside((mark.x + x + 0.5) * scale - 0.5, picture.width);
      const py = inside((mark.y + y + 0.5) * scale - 0.5, picture.height);
      const [left, top] = [Math.floor(px), Math.floor(py)];
      const [right, down] = [px - left, py - top];
      const at = top * picture.width + left;
      const { light, width: row } = picture;
      seen[y * width + x] =
        (light[at]! * (1 - right) + light[at + 1]! * right) * (1 - down) +
        (light[at + row]! * (1 - right) + light[at + row + 1]! * right) * down;
    }
  }
  // Plain loops: this runs 50 million times per setting.
  let mean = 0;
  for (let i = 0; i < seen.length; i++) mean += seen[i]! / seen.length;
  let square = 0;
  for (let i = 0; i < seen.length; i++) square += (seen[i]! - mean) ** 2;
  const length = Math.sqrt(square) || 1;
  // The templates have mean 0, so the mean of `seen` drops out of the product.
  const match = (ink: Float32Array) => {
    let product = 0;
    for (let i = 0; i < ink.length; i++) product += ink[i]! * seen[i]!;
    return product / length;
  };
  const matches = mark.candidates.map(({ ink }, i) =>
    mark.quadrature ? Math.hypot(match(ink), match(mark.quadrature[i]!.ink)) : Math.abs(match(ink)),
  );
  return matches[mark.truth]! >= LEAST_MATCH && matches[mark.truth] === Math.max(...matches);
}

export interface Reading {
  size: number;
  read: number;
  of: number;
}

function read(picture: Picture, marks: readonly Mark[]): Reading[] {
  const sizes = new Map<number, Reading>();
  for (const mark of marks) {
    const entry = sizes.get(mark.size) ?? { size: mark.size, read: 0, of: 0 };
    sizes.set(mark.size, entry);
    entry.of++;
    if (reads(picture, mark)) entry.read++;
  }
  return [...sizes.values()].toSorted((a, b) => b.size - a.size);
}

/**
 * The longest side Claude 4.7 and later look at: at most 2,576 px, and at most
 * 4,784 patches of 28×28 px. Larger images are scaled down to fit
 * (platform.claude.com/docs/en/build-with-claude/vision, read 2026-12-28).
 */
function claudeEdge(width: number, height: number): number {
  let edge = Math.min(2576, width);
  while (Math.ceil(edge / 28) * Math.ceil((edge * height) / width / 28) > 4784) edge--;
  return edge;
}

let scene: Scene;
const measure = {
  async load(index: number) {
    scene = await makeScene(index);
    return {
      name: scene.name,
      bytes: scene.photo.size,
      details: scene.marks.length,
      readings: read(await look(scene.photo), scene.marks),
    };
  },
  async reduce(preset: PhotoPreset) {
    const { blob, bytes } = await reducePhoto(scene.photo, preset);
    return { bytes, readings: read(await look(blob), scene.marks) };
  },
  async asClaude(preset: PhotoPreset) {
    const { blob, width, height } = await reducePhoto(scene.photo, preset);
    const edge = claudeEdge(width, height);
    return { edge, readings: read(await look(blob, edge), scene.marks) };
  },
  async time(preset: PhotoPreset) {
    const start = performance.now();
    await reducePhoto(scene.photo, preset);
    return performance.now() - start;
  },
};
export type Measure = typeof measure;
Object.assign(globalThis, { measure });
