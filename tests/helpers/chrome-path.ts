import { statSync } from "node:fs";

/** Where Chrome is looked for after the two variables production honours too (`CHROME_PATH_FALLBACKS`, ui-render-puppeteer). */
export const CHROME_PATHS = [
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
] as const;
export const CHROME_REQUIRED =
  "BRAIN_REQUIRE_CHROME=1 and no Chrome: set PUPPETEER_EXECUTABLE_PATH or BRAIN_UI_CHROME_PATH";

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const warned = new Set<string>();

/**
 * The Chrome a runtime test launches: `PUPPETEER_EXECUTABLE_PATH`, then
 * `BRAIN_UI_CHROME_PATH`, then the well-known paths. Without one the test
 * file skips with one warning naming it, unless `BRAIN_REQUIRE_CHROME=1`
 * (hosted proof, `check:pr --full`), where it throws (CONTRIBUTING.md).
 */
export function chromePath(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  exists: (path: string) => boolean = isFile,
): string | undefined {
  const found = [env.PUPPETEER_EXECUTABLE_PATH, env.BRAIN_UI_CHROME_PATH, ...CHROME_PATHS].find(
    (path) => path && exists(path),
  );
  if (found) return found;
  if (env.BRAIN_REQUIRE_CHROME === "1") throw new Error(CHROME_REQUIRED);
  if (!warned.has(name)) {
    warned.add(name);
    console.warn(
      `SKIPPING ${name}: no Chrome; its browser proof did not run here. Set PUPPETEER_EXECUTABLE_PATH or BRAIN_UI_CHROME_PATH.`,
    );
  }
  return undefined;
}
