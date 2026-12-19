import { expect, test } from "vitest";
import { registeredLazyChunks } from "../../src/lib/lazy-chunk.js";
// Every entry point the package publishes: what a consumer can draw, a
// browser test can import.
import "../../src/index.js";
import "../../src/content-figures.js";

// The source of every ui-react module, read as text: the call sites a new
// surface adds are counted here, not copied into a list that can drift.
const sources = import.meta.glob<string>("../../src/**/*.{ts,tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
});

const withoutComments = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

/** Each `eagerLazyChunk(...)` call in the package, as `file#n`. */
function callSites(): string[] {
  const sites: string[] = [];
  for (const [file, text] of Object.entries(sources)) {
    if (file.endsWith("/lib/lazy-chunk.ts")) continue; // the definition, not a surface
    const calls = withoutComments(text).match(/\beagerLazyChunk\s*\(/g) ?? [];
    calls.forEach((_, n) => sites.push(`${file.replace(/^.*\/src\//, "")}#${n + 1}`));
  }
  return sites.sort();
}

// The shared setup (`packages/ui-react/tests/browser/deferred-chunk-setup.ts`)
// has already preloaded this file. Every surface the package defines must be
// registered from the entry points, through the chunks that load others, and
// loaded by that preload: a surface reached only through some other dynamic
// import, or built only on demand, would meet a test cold (#6552).
test("the per-file preload reaches and loads every eagerLazyChunk surface in ui-react", () => {
  const sites = callSites();
  expect(sites.length, "the source scan finds the surfaces").toBeGreaterThan(40);
  const chunks = registeredLazyChunks();
  expect(
    chunks.length,
    `registered surfaces vs eagerLazyChunk call sites:\n${sites.join("\n")}`,
  ).toBe(sites.length);
  expect(
    chunks.filter((chunk) => !chunk.isLoaded()).map((chunk) => String(chunk.loader)),
    "surfaces the preload left cold",
  ).toEqual([]);
});
