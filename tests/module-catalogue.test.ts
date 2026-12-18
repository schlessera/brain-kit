import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FIRST_PARTY_MODULES } from "../packages/core/src/lib/module-catalogue.ts";

// #5705: core's static catalogue must match every first-party module package,
// so adding or renaming one without updating the table fails here.
const packagesDir = join(import.meta.dir, "../packages");

test("the core module catalogue matches every packages/module-* name and description", () => {
  const onDisk = readdirSync(packagesDir)
    .filter((dir) => dir.startsWith("module-"))
    .map((dir) => {
      const pkg = JSON.parse(readFileSync(join(packagesDir, dir, "package.json"), "utf8"));
      return { key: pkg.name as string, description: pkg.description as string };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
  expect(onDisk.length).toBeGreaterThan(0);
  const table = [...FIRST_PARTY_MODULES].sort((a, b) => a.key.localeCompare(b.key));
  expect(table, "CATALOGUE_MATCHES_MODULE_PACKAGES").toEqual(onDisk);
});
