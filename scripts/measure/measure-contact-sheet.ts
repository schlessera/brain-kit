// Chooses the smallest tile of a photo set's contact sheets
// (`SHEET_MAX_COLUMNS`, packages/ui-react/src/lib/photo-sheets.ts) by
// measurement (#6584), and shows that a sheet drawn from the small copies a page
// keeps of its photos reads like one drawn from the stored photos (#6673).
//
// Four drawn 12-megapixel photos of headings go through the real `reducePhoto`
// and `drawSheet` in Chromium, on full sheets with 2 to 8 photos in a row. The
// drawing knows where each letter is, so "readable" is counted, not judged: see
// `measure-photo-preset.ts`, which reads letters the same way. Per kind of
// writing the report gives the smallest size of which at least 95 % of the
// letters are read, all larger sizes included. "Letters read" counts the letters
// of all sizes on up to 16 tiles: one size of one photo has about 130 letters, so
// a few letters decide about its 95 % where the sheets as a whole read alike.
//
// The rule: the most photos in a row at which writing of size 144 px in the
// 4032 px wide photo is still read, on every photo. That is a 30-point heading
// on an A4 page that fills the photo.
//
// This says what the picture still holds, for a letter matcher that knows where
// to look. It does not say what a model reads: no model was asked.
//
// One photo of every scene is not enough to compare two shares: other words in
// other places are read a little better or worse. So the last table takes every
// scene TAKES times. Its noise is the standard deviation of the share from one
// take to the next, drawn from the stored photos both times.
//
// Every scene is seeded, so the readings repeat exactly in the same Chromium.
// Keyless and offline:
//
//   bun scripts/measure/measure-contact-sheet.ts
//
// It uses Playwright's Chromium, or the one PUPPETEER_EXECUTABLE_PATH names.
import type { Page } from "playwright";
import type { Measure } from "./contact-sheet/page.ts";
import { asker, head, openMeasurement, row, smallestRead } from "./photo-preset/browser.ts";
import { SCENE_WIDTH } from "./photo-preset/scenes.ts";

const COLUMNS = [2, 3, 4, 5, 6, 7, 8];
const HEADING = 144;
/** Photos of every scene, for the noise of the share of letters read. */
const TAKES = 8;
/** The layouts a set's sheets use. */
const USED = [2, 3, 4, 5];

const percent = (share: number) => `${(100 * share).toFixed(1)} %`;
function statistics(values: readonly number[]) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const squares = values.reduce((sum, value) => sum + (value - mean) ** 2, 0);
  return { mean, deviation: Math.sqrt(squares / (values.length - 1)) };
}

const { newPage, close } = await openMeasurement("contact-sheet/page.ts");
const ask = asker<Measure>();
try {
  // One page for each kind of picture, so that both are read at the same time.
  const pages = { stored: await newPage(), copy: await newPage() };
  const [scenes] = await Promise.all([ask(pages.stored, "load", 0), ask(pages.copy, "load", 0)]);
  console.log("Smallest writing read (its font size), in the photo and in its tile.\n");
  const names = scenes.map(({ name }) => name);
  head(["Photos in a row", "Drawn from", "Photo in its tile", "Sheet", "Letters read", ...names]);
  const chosen = { stored: 0, copy: 0 };
  for (const columns of COLUMNS) {
    const sheets = await Promise.all(
      (["stored", "copy"] as const).map(async (from) => ({
        from,
        ...(await ask(pages[from], "sheet", columns, from)),
      })),
    );
    for (const { from, width, height, bytes, tile, share, readings } of sheets) {
      const smallest = readings.map(smallestRead);
      row([
        String(columns),
        from === "stored" ? "stored photos" : "copies",
        `${tile} px`,
        `${width}×${height}, ${Math.round(bytes / 1000)} kB`,
        percent(share),
        ...smallest.map((size) =>
          size === Infinity
            ? "none"
            : `${size} px, ${((size * tile) / SCENE_WIDTH).toFixed(1)} px in the tile`,
        ),
      ]);
      if (Math.max(...smallest) <= HEADING) chosen[from] = columns;
    }
  }
  console.log(`\nLetters per photo: ${scenes.map(({ details }) => details).join(", ")}.`);
  const kilobytes = scenes.map(({ copyBytes }) => Math.round(copyBytes / 1000));
  console.log(`Size of each copy: ${kilobytes.join(", ")} kB.`);
  console.log(`Chosen: ${chosen.stored} photos in a row, and ${chosen.copy} for the copies.`);

  const takes: { stored: number; copy: number }[][] = [];
  const measureTakes = async (page: Page, first: number) => {
    for (let take = first; take < TAKES; take += 2) {
      await ask(page, "load", take);
      takes[take] = [];
      for (const columns of USED)
        takes[take]!.push({
          stored: (await ask(page, "sheet", columns, "stored")).share,
          copy: (await ask(page, "sheet", columns, "copy")).share,
        });
    }
  };
  await Promise.all([measureTakes(pages.stored, 0), measureTakes(pages.copy, 1)]);
  console.log(`\nLetters read over ${TAKES} photos of every scene.\n`);
  head(["Photos in a row", "Stored photos", "Copies", "Difference", "Noise"]);
  for (const [index, columns] of USED.entries()) {
    const shares = takes.map((take) => take[index]!);
    const stored = statistics(shares.map((share) => share.stored));
    const copy = statistics(shares.map((share) => share.copy));
    const difference = statistics(shares.map((share) => share.copy - share.stored));
    const error = difference.deviation / Math.sqrt(TAKES);
    row([
      String(columns),
      percent(stored.mean),
      percent(copy.mean),
      `${percent(difference.mean)}, standard error ${percent(error)}`,
      percent(stored.deviation),
    ]);
  }
} finally {
  await close();
}
