/**
 * Odysseus photographs the labels on the cargo in Ithaca harbour, one by one.
 * Drawn as SVG without text, so the stories need no network, no binary
 * fixture and no font: each photo has its own wall colour and tag marks.
 */
import type { ReviewPhoto, SentPhoto } from "../../src/photos/PhotoSetViewer.js";

const WALLS = ["#8a6a3f", "#6d7f5a", "#3f6d86", "#9b7448", "#7a5a6b", "#4f6b4a", "#8b5e3c"];

function draw(n: number, width: number, height: number, across: number): string {
  const cell = { w: width / across, h: height / (6 / across) };
  const tags = Array.from({ length: 6 }, (_, i) => {
    const x = (i % across) * cell.w + cell.w * 0.1;
    const y = Math.floor(i / across) * cell.h + cell.h * 0.14;
    const [w, h] = [cell.w * 0.8, cell.h * 0.7];
    const strokes = Array.from({ length: 3 }, (_, line) => {
      const long = 0.35 + (((n * 5 + i * 3 + line * 7) % 9) / 9) * 0.4;
      return `<rect x="${x + w * 0.12}" y="${y + h * (0.34 + line * 0.2)}" width="${w * long}" height="${h * 0.08}" fill="#4a3520"/>`;
    }).join("");
    return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="#efe3c6" stroke="#5b3f22" stroke-width="5"/><circle cx="${x + w / 2}" cy="${y + h * 0.14}" r="9" fill="#5b3f22"/>${strokes}`;
  }).join("");
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${WALLS[n % WALLS.length]}"/>${tags}</svg>`,
  )}`;
}

/** Photo `n` as a phone takes it upright, 3:4. */
export const upright = (n: number): string => draw(n, 900, 1200, 2);
/** The same with the phone on its side, 4:3. */
export const sideways = (n: number): string => draw(n, 1200, 900, 3);

/** Photos `from` to `to` without the deleted numbers. */
export const numbers = (from: number, to: number, ...deleted: number[]): number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i).filter((n) => !deleted.includes(n));

export const photosOf = (
  list: readonly number[],
  draw: (n: number) => string = upright,
): (ReviewPhoto & SentPhoto)[] =>
  list.map((number) => ({ number, src: draw(number), thumb: draw(number) }));
