/** Opens a measurement page in Chromium and prints its tables, for `../measure-photo-preset.ts` and `../measure-contact-sheet.ts`. */
import { resolve } from "node:path";
import { chromium, type Page } from "playwright";
import type { Reading } from "./read.ts";

const READABLE = 0.95;

/** The smallest size that is read, with every larger one. */
export function smallestRead(readings: readonly Reading[]): number {
  let smallest = Infinity;
  for (const { size, read, of } of readings) {
    if (read / of < READABLE) break;
    smallest = size;
  }
  return smallest;
}

export const row = (cells: readonly string[]) => console.log(`| ${cells.join(" | ")} |`);
export const head = (cells: readonly string[]) => {
  row(cells);
  row(cells.map(() => "---"));
};

/** `entry` is the page's module, below `scripts/measure/`. Each new page has it loaded, with the fonts. */
export async function openMeasurement(entry: string) {
  const root = resolve(import.meta.dir, "../../..");
  const built = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "..", entry)],
    target: "browser",
    conditions: ["bun"],
  });
  if (!built.success) throw new AggregateError(built.logs, "the measurement page did not build");
  const script = await built.outputs[0]!.text();
  const font = (name: string) => Bun.file(`${root}/packages/geo/assets/IBMPlexSans-${name}.ttf`);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    routes: {
      "/": new Response('<!doctype html><script type="module" src="/page.js"></script>', {
        headers: { "content-type": "text/html" },
      }),
      "/page.js": new Response(script, { headers: { "content-type": "text/javascript" } }),
      "/400.ttf": () => new Response(font("Regular")),
      "/500.ttf": () => new Response(font("Medium")),
    },
  });
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  return {
    async newPage(): Promise<Page> {
      const page = await browser.newPage();
      await page.goto(server.url.href);
      await page.evaluate(async () => {
        for (const weight of ["400", "500"])
          document.fonts.add(await new FontFace("Plex", `url(/${weight}.ttf)`, { weight }).load());
      });
      return page;
    },
    async close() {
      await browser.close();
      await server.stop(true);
    },
  };
}

/** Calls one method of the page's `measure` object. */
export const asker =
  <Measure>() =>
  <K extends keyof Measure & string>(
    page: Page,
    name: K,
    ...values: Measure[K] extends (...args: infer A) => unknown ? A : never
  ) =>
    page.evaluate(
      ([method, args]) =>
        (globalThis as unknown as { measure: Record<string, (...args: unknown[]) => unknown> })
          .measure[method]!(...args),
      [name, values as unknown[]] as const,
    ) as Measure[K] extends (...args: never[]) => infer R ? R : never;
