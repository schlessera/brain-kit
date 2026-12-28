/** The browser half of `../measure-contact-sheet.ts`: draws sheets of the heading scenes and reads them back. */
import { PHOTO_PRESET, reducePhoto } from "../../../packages/ui-react/src/lib/photo-reduce.ts";
import { drawSheet } from "../../../packages/ui-react/src/lib/photo-sheets.ts";
import { type Picture, look, read } from "../photo-preset/read.ts";
import { HEADING_SCENE_COUNT, type Scene, makeHeadingScene } from "../photo-preset/scenes.ts";

let scenes: { scene: Scene; stored: Blob }[];

/** The part of a sheet that shows one 4:3 photo: at the bottom of its tile. */
function crop(sheet: Picture, columns: number, index: number): Picture {
  const tile = Math.floor(1568 / columns);
  const width = tile - 6;
  const height = Math.round((width * 3) / 4);
  const left = tile * (index % columns) + 3;
  const top = tile * Math.floor(index / columns) + tile - 3 - height;
  const light = new Float32Array(width * height);
  for (let y = 0; y < height; y++)
    light.set(
      sheet.light.subarray((top + y) * sheet.width + left, (top + y) * sheet.width + left + width),
      y * width,
    );
  return { width, height, light };
}

const measure = {
  async load() {
    scenes = await Promise.all(
      Array.from({ length: HEADING_SCENE_COUNT }, async (_, index) => {
        const scene = await makeHeadingScene(index);
        return { scene, stored: (await reducePhoto(scene.photo, PHOTO_PRESET)).blob };
      }),
    );
    return scenes.map(({ scene }) => ({ name: scene.name, details: scene.marks.length }));
  },
  /** A full sheet of the scenes in turn. The last tile of each scene is read. */
  async sheet(columns: number) {
    const tiles = Array.from({ length: columns ** 2 }, (_, index) => ({
      number: index + 1,
      photo: scenes[index % scenes.length]!.stored,
    }));
    const { blob, width, height } = await drawSheet(tiles, columns);
    const picture = await look(blob);
    const first = tiles.length - scenes.length;
    return {
      width,
      height,
      bytes: blob.size,
      tile: Math.floor(1568 / columns) - 6,
      readings: scenes.map((_, i) => {
        const at = Array.from({ length: scenes.length }, (_, k) => first + k).find(
          (index) => index % scenes.length === i,
        )!;
        return read(crop(picture, columns, at), scenes[i]!.scene.marks);
      }),
    };
  },
};
export type Measure = typeof measure;
Object.assign(globalThis, { measure });
