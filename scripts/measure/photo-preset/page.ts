/** The browser half of `../measure-photo-preset.ts`: reduces a scene and reads its details back. */
import { type PhotoPreset, reducePhoto } from "../../../packages/ui-react/src/lib/photo-reduce.ts";
import { look, read } from "./read.ts";
import { type Scene, makeScene } from "./scenes.ts";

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
