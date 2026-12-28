// Chooses the smallest tile of a photo set's contact sheets
// (`SHEET_MAX_COLUMNS`, packages/ui-react/src/lib/photo-sheets.ts) by
// measurement (#6584).
//
// Four drawn 12-megapixel photos of headings go through the real `reducePhoto`
// and `drawSheet` in Chromium, on full sheets with 2 to 8 photos in a row. The
// drawing knows where each letter is, so "readable" is counted, not judged: see
// `measure-photo-preset.ts`, which reads letters the same way. Per kind of
// writing the report gives the smallest size of which at least 95 % of the
// letters are read, all larger sizes included.
//
// The rule: the most photos in a row at which writing of size 144 px in the
// 4032 px wide photo is still read, on every photo. That is a 30-point heading
// on an A4 page that fills the photo.
//
// This says what the picture still holds, for a letter matcher that knows where
// to look. It does not say what a model reads: no model was asked.
//
// Every scene is seeded, so the readings repeat exactly in the same Chromium.
// Keyless and offline:
//
//   bun scripts/measure/measure-contact-sheet.ts
//
// It uses Playwright's Chromium, or the one PUPPETEER_EXECUTABLE_PATH names.
import type { Measure } from "./contact-sheet/page.ts";
import { asker, head, openMeasurement, row, smallestRead } from "./photo-preset/browser.ts";
import { SCENE_WIDTH } from "./photo-preset/scenes.ts";

const COLUMNS = [2, 3, 4, 5, 6, 7, 8];
const HEADING = 144;

const { newPage, close } = await openMeasurement("contact-sheet/page.ts");
const ask = asker<Measure>();
try {
  const page = await newPage();
  const scenes = await ask(page, "load");
  console.log("Smallest writing read (its font size), in the photo and in its tile.\n");
  head(["Photos in a row", "Photo in its tile", "Sheet", ...scenes.map(({ name }) => name)]);
  let chosen = 0;
  for (const columns of COLUMNS) {
    const { width, height, bytes, tile, readings } = await ask(page, "sheet", columns);
    const smallest = readings.map(smallestRead);
    row([
      String(columns),
      `${tile} px`,
      `${width}×${height}, ${Math.round(bytes / 1000)} kB`,
      ...smallest.map((size) =>
        size === Infinity
          ? "none"
          : `${size} px, ${((size * tile) / SCENE_WIDTH).toFixed(1)} px in the tile`,
      ),
    ]);
    if (Math.max(...smallest) <= HEADING) chosen = columns;
  }
  console.log(`\nLetters per photo: ${scenes.map(({ details }) => details).join(", ")}.`);
  console.log(`Chosen: ${chosen} photos in a row.`);
} finally {
  await close();
}
