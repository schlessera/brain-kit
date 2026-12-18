import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DESKTOP,
  DESKTOP_REACH_FILES,
  PALETTE_ROWS,
  TARGET_NAMES,
  allowed,
  startsAt,
} from "./browser/navigation-reach-matrix.js";

test("the matrix: every target has a count for every start at every width (#5186)", () => {
  for (const width of DESKTOP) {
    for (const start of startsAt(width)) {
      for (const name of TARGET_NAMES) {
        expect(
          Number.isInteger(allowed(name, start, width)),
          `${name} from ${start} at ${width}`,
        ).toBe(true);
      }
    }
  }
  expect(new Set(PALETTE_ROWS).size, "one target per palette row").toBe(PALETTE_ROWS.length);
  expect(() => allowed("Unknown target", "empty", 900)).toThrow("no count for Unknown target");
});

test("the desktop reach matrix's spec files cover every DESKTOP width exactly once", () => {
  const widths = Object.values(DESKTOP_REACH_FILES).flat();
  expect(
    [...widths].sort((a, b) => a - b),
    "each DESKTOP width in one file",
  ).toEqual([...DESKTOP]);
  const dir = join(import.meta.dir, "browser");
  const files = readdirSync(dir).filter((file) =>
    /^navigation-reach\.desktop(-[a-z]+)?\.pointer\.tsx$/.test(file),
  );
  expect(files.sort(), "every desktop spec file has an entry").toEqual(
    Object.keys(DESKTOP_REACH_FILES).sort(),
  );
  for (const file of files)
    expect(readFileSync(join(dir, file), "utf8"), `${file} registers its own widths`).toContain(
      `registerDesktopReachMatrix(DESKTOP_REACH_FILES[${JSON.stringify(file)}]);`,
    );
});
