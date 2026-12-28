/** The browser half of `../measure-contact-sheet.ts`: draws sheets of the heading scenes and reads them back. */
import { PHOTO_PRESET, reducePhoto } from "../../../packages/ui-react/src/lib/photo-reduce.ts";
import {
  drawSheet,
  SHEET_PHOTO_MAX_EDGE,
} from "../../../packages/ui-react/src/lib/photo-sheets.ts";
import { type Picture, type Reading, look, read } from "../photo-preset/read.ts";
import { HEADING_SCENE_COUNT, type Scene, makeHeadingScene } from "../photo-preset/scenes.ts";

/** The most tiles read per sheet: each takes half a second. */
const MAX_READ = 16;

/** Each photo as the host stores it, and the small copy the page keeps to draw sheets from. */
let scenes: { scene: Scene; stored: Blob; copy: Blob }[];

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
  async load(take: number) {
    scenes = await Promise.all(
      Array.from({ length: HEADING_SCENE_COUNT }, async (_, index) => {
        const scene = await makeHeadingScene(index, take);
        const { blob, copy } = await reducePhoto(scene.photo, PHOTO_PRESET, SHEET_PHOTO_MAX_EDGE);
        return { scene, stored: blob, copy: copy! };
      }),
    );
    return scenes.map(({ scene, copy }) => ({
      name: scene.name,
      details: scene.marks.length,
      copyBytes: copy.size,
    }));
  },
  /**
   * A full sheet of the scenes in turn, of which the last tiles are read.
   * `share` is the part of all their letters that was read.
   */
  async sheet(columns: number, from: "stored" | "copy") {
    const tiles = Array.from({ length: columns ** 2 }, (_, index) => ({
      number: index + 1,
      photo: scenes[index % scenes.length]![from],
    }));
    const { blob, width, height } = await drawSheet(tiles, columns);
    const picture = await look(blob);
    const readings: Reading[][] = [];
    let known = 0;
    let letters = 0;
    for (let index = Math.max(0, tiles.length - MAX_READ); index < tiles.length; index++) {
      const scene = index % scenes.length;
      readings[scene] = read(crop(picture, columns, index), scenes[scene]!.scene.marks);
      for (const entry of readings[scene]) {
        known += entry.read;
        letters += entry.of;
      }
    }
    return {
      width,
      height,
      bytes: blob.size,
      tile: Math.floor(1568 / columns) - 6,
      share: known / letters,
      /** Of the last tile of each scene. */
      readings,
    };
  },
};
export type Measure = typeof measure;
Object.assign(globalThis, { measure });
