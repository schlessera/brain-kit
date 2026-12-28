// Chooses the preset of the photo reducer (`PHOTO_PRESET`,
// packages/ui-react/src/lib/photo-reduce.ts) by measurement (#6582).
//
// Five drawn 12-megapixel photos go through the real `reducePhoto` in Chromium
// with every combination of long edge, JPEG quality and sharpening. The drawing
// knows where each letter and thread pattern is, so "readable" is counted, not
// judged: a detail is read when the place where it should be matches the right
// letter (or thread direction) better than all others, with a correlation of at
// least 0.5. Per photo the report gives the smallest size of which at least
// 95 % are read, all larger sizes included.
//
// The rule: a setting is out when another one, with a larger file, reads a
// smaller size on any photo. The smallest file that is left wins.
//
// Every scene is seeded, so sizes and readings repeat exactly in the same
// Chromium. A time is the fastest of five runs on the machine at hand, worker
// start included. Keyless and offline:
//
//   bun scripts/measure/measure-photo-preset.ts
//
// It uses Playwright's Chromium, or the one PUPPETEER_EXECUTABLE_PATH names.
import type { PhotoPreset } from "../../packages/ui-react/src/lib/photo-reduce.ts";
import { asker, head, openMeasurement, row, smallestRead } from "./photo-preset/browser.ts";
import type { Measure } from "./photo-preset/page.ts";
import type { Reading } from "./photo-preset/read.ts";
import { SCENE_COUNT } from "./photo-preset/scenes.ts";

const EDGES = [1568, 2048, 2576];
const QUALITIES = [0.75, 0.85];
const SHARPENING = { off: 0, light: 0.5, medium: 1 };
const TIMED_RUNS = 5;

const presets = EDGES.flatMap((maxEdge) =>
  QUALITIES.flatMap((quality) =>
    Object.values(SHARPENING).map((sharpen): PhotoPreset => ({ maxEdge, quality, sharpen })),
  ),
);
const named = ({ maxEdge, quality, sharpen }: PhotoPreset) =>
  `${maxEdge} | ${quality} | ${Object.entries(SHARPENING).find(([, amount]) => amount === sharpen)![0]}`;

const share = (readings: readonly Reading[]) =>
  (100 * readings.reduce((sum, { read }) => sum + read, 0)) /
  readings.reduce((sum, { of }) => sum + of, 0);
const cell = (readings: readonly Reading[]) =>
  `${smallestRead(readings)} px (${share(readings).toFixed(1)} %)`;
const kilobytes = (bytes: number) => `${Math.round(bytes / 1000)} kB`;
const { newPage, close } = await openMeasurement("photo-preset/page.ts");
const ask = asker<Measure>();

try {
  const scenes = await Promise.all(
    Array.from({ length: SCENE_COUNT }, async (_, index) => {
      const page = await newPage();
      const original = await ask(page, "load", index);
      const results = [];
      for (const preset of presets) results.push(await ask(page, "reduce", preset));
      return { page, original, results };
    }),
  );

  // One at a time, now that nothing else runs. In rounds, so that a busy
  // moment of the machine does not hit all runs of one preset.
  const times = presets.map(() => Infinity);
  for (let round = 0; round < TIMED_RUNS; round++)
    for (const [i, preset] of presets.entries())
      times[i] = Math.min(times[i]!, await ask(scenes[0]!.page, "time", preset));

  const rows = presets.map((preset, i) => {
    const results = scenes.map((scene) => scene.results[i]!);
    return {
      preset,
      time: times[i]!,
      results,
      bytes: results.reduce((sum, { bytes }) => sum + bytes, 0) / results.length,
      smallest: results.map(({ readings }) => smallestRead(readings)),
    };
  });
  const losesDetail = (candidate: (typeof rows)[number]) =>
    rows.some(
      (other) =>
        other.bytes > candidate.bytes &&
        other.smallest.some((size, scene) => size < candidate.smallest[scene]!),
    );
  const chosen = rows
    .filter((candidate) => !losesDetail(candidate))
    .toSorted((a, b) => a.bytes - b.bytes)[0]!;

  const names = scenes.map(({ original }) => original.name);
  console.log("Smallest size read, and the share of all details read, per photo.\n");
  head(["Edge", "Quality", "Sharpening", "Mean size", "Time", ...names]);
  row([
    "12 MP original | 0.95 | –",
    kilobytes(scenes.reduce((sum, { original }) => sum + original.bytes, 0) / scenes.length),
    "–",
    ...scenes.map(({ original }) => cell(original.readings)),
  ]);
  for (const { preset, bytes, time, results } of rows)
    row([
      named(preset),
      kilobytes(bytes),
      `${Math.round(time)} ms`,
      ...results.map((result) => cell(result.readings)),
    ]);

  console.log("\nFile size per photo.\n");
  head(["Edge", "Quality", "Sharpening", ...names]);
  for (const { preset, results } of rows)
    row([named(preset), ...results.map(({ bytes }) => kilobytes(bytes))]);

  console.log("\nThe chosen quality and sharpening as a current Claude model sees them.\n");
  head(["Stored edge", "Edge the model sees", ...names]);
  for (const maxEdge of EDGES) {
    const views = await Promise.all(
      scenes.map(({ page }) => ask(page, "asClaude", { ...chosen.preset, maxEdge })),
    );
    row([String(maxEdge), String(views[0]!.edge), ...views.map(({ readings }) => cell(readings))]);
  }

  console.log(`\nDetails per photo: ${scenes.map((s) => s.original.details).join(", ")}.`);
  console.log(`Chosen: ${JSON.stringify(chosen.preset)}`);
} finally {
  await close();
}
