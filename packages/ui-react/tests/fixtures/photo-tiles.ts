/**
 * Photos that carry their number as colours, and a reader for the tiles of a
 * contact sheet (#6584). What a tile shows and the number drawn on it are read
 * separately, from the pixels of the finished JPEG.
 */

/** Three bands of six colours tell 216 photos apart. */
const BANDS = 3;
const COLOURS = [
  [220, 40, 40],
  [40, 180, 60],
  [40, 60, 220],
  [235, 205, 40],
  [220, 60, 220],
  [60, 215, 225],
] as const;

const canvasOf = (width: number, height: number) =>
  new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true })!;

/** Larger than any tile, so it fills the one it is in. */
export async function numberedPhoto(number: number, width = 1000, height = 750): Promise<Blob> {
  const context = canvasOf(width, height);
  for (let band = 0; band < BANDS; band++) {
    context.fillStyle = `rgb(${COLOURS[Math.floor(number / 6 ** band) % 6]!})`;
    context.fillRect((band * width) / BANDS, 0, width / BANDS + 1, height);
  }
  return context.canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
}

/** A written number: white ink on black, cut to its edges. */
interface Ink {
  width: number;
  height: number;
  light(x: number, y: number): number;
}

function ink(context: OffscreenCanvasRenderingContext2D, area: [number, number, number, number]): Ink {
  const [left, top, width, height] = area;
  const { data } = context.getImageData(left, top, width, height);
  const at = (x: number, y: number) => data[(y * width + x) * 4 + 1]!;
  let [x0, y0, x1, y1] = [width, height, -1, -1];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      if (at(x, y) < 150) continue;
      [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
    }
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x <= x1 - x0 && y <= y1 - y0;
  return {
    width: Math.max(0, x1 - x0 + 1),
    height: Math.max(0, y1 - y0 + 1),
    light: (x, y) => (inside(x, y) ? at(x0 + x, y0 + y) : 0),
  };
}

/** How unlike two written numbers are, up to a pixel's doubt about where their edges are; `limit` or more is enough. */
function unlike(a: Ink, b: Ink, limit: number): number {
  let least = limit;
  for (const right of [-1, 0, 1])
    for (const down of [-1, 0, 1]) {
      let sum = 0;
      for (let y = -1; y <= Math.max(a.height, b.height) && sum < least; y++)
        for (let x = -1; x <= Math.max(a.width, b.width); x++)
          sum += Math.abs(a.light(x, y) - b.light(x + right, y + down));
      least = Math.min(least, sum);
    }
  return least;
}

/** Numbers 1 to `upTo` as a page writes them in bold at this font size. */
function writtenAt(size: number, upTo: number): Ink[] {
  return Array.from({ length: upTo }, (_, index) => {
    const context = canvasOf(size * 3, size * 2);
    context.fillRect(0, 0, size * 3, size * 2);
    context.fillStyle = "#fff";
    context.font = `bold ${size}px sans-serif`;
    context.fillText(String(index + 1), size / 2, Math.round(size * 1.5));
    return ink(context, [0, 0, size * 3, size * 2]);
  });
}

export interface ReadTile {
  /** The number drawn on the tile. */
  drawn: number;
  /** The number of the photo the tile shows. */
  shown: number;
}

/** What each tile of a sheet says and shows. `upTo` is the highest number it could be. */
export async function readTiles(
  sheet: Blob,
  { columns, count, upTo }: { columns: number; count: number; upTo: number },
): Promise<ReadTile[]> {
  const bitmap = await createImageBitmap(sheet);
  const picture = canvasOf(bitmap.width, bitmap.height);
  picture.drawImage(bitmap, 0, 0);
  bitmap.close();
  /** How tall an 8 comes out at each font size a sheet may use. */
  const heights = Array.from({ length: 80 }, (_, size) => size && writtenAt(size, 8)[7]!.height);
  const sizes = new Map<number, Ink[]>();
  const written = (size: number) => {
    if (!sizes.has(size)) sizes.set(size, writtenAt(size, upTo));
    return sizes.get(size)!;
  };
  const tile = picture.canvas.width / Math.min(columns, count);
  return Array.from({ length: count }, (_, index) => {
    const [left, top] = [(index % columns) * tile, Math.floor(index / columns) * tile];
    // Above a 4:3 photo is a quarter of the tile, where only the number is.
    const seen = ink(picture, [left, top, Math.floor(tile / 2), Math.floor(tile / 5)]);
    let [drawn, least] = [0, Infinity];
    for (const [size, height] of heights.entries()) {
      if (!height || Math.abs(height - seen.height) > 1) continue;
      for (const [at, candidate] of written(size).entries()) {
        const difference = unlike(candidate, seen, least);
        if (difference < least) [drawn, least] = [at + 1, difference];
      }
    }
    let shown = 0;
    for (let band = 0; band < BANDS; band++) {
      const x = Math.round(left + (tile * (band + 0.5)) / BANDS);
      const pixel = picture.getImageData(x, Math.round(top + tile * 0.62), 1, 1).data;
      const distances = COLOURS.map((colour) => Math.hypot(...colour.map((c, i) => c - pixel[i]!)));
      shown += distances.indexOf(Math.min(...distances)) * 6 ** band;
    }
    return { drawn, shown };
  });
}
