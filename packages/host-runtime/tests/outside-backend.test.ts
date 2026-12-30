/**
 * The worker toolkit an outside backend author can use (#2489). The fixture is
 * typechecked with these tests and, by `check-dist-types.ts`, against the
 * packed declarations; this file holds it to ordinary entries and holds the
 * package to naming every type its public signatures are made of.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { inventory, migrated } from "./fixtures/outside-backend";

const ROOT = join(import.meta.dir, "../../..");
const FIXTURE = join(import.meta.dir, "fixtures/outside-backend.ts");

test("an outside author gets every shared worker helper from an ordinary entry", () => {
  const { importedFiles } = ts.preProcessFile(readFileSync(FIXTURE, "utf8"));
  expect(importedFiles.map((file) => file.fileName).sort(), "ORDINARY_ENTRIES_ONLY").toEqual([
    "@schlessera/brain-host-runtime",
    "@schlessera/brain-host-runtime",
    "@schlessera/brain-host-runtime/worker",
    "@schlessera/brain-ui-sdk/server",
  ]);
  const missing = Object.entries({ ...inventory, ...migrated }).filter(
    ([, value]) => value === undefined,
  );
  expect(missing, "INVENTORY_DEFINED").toEqual([]);
});

test("every type a public signature reaches can be imported by name", () => {
  const report = readFileSync(join(ROOT, "api-report/host-runtime.txt"), "utf8");
  const [exports, signatures] = report.split("\nsignatures (");
  const named = new Set<string>();
  for (const block of exports!.split("\nexport ").slice(1))
    if (!block.startsWith('"./internal'))
      for (const [, name] of block.matchAll(/^  (?:type )?(\w+)$/gm)) named.add(name!);
  const reached = [
    ...signatures!.matchAll(/^  (\w+) \(packages\/.+\)\n    (?:export )?(?:type|interface) /gm),
  ].map(([, name]) => name!);
  expect(reached.length, "SIGNATURES_READ").toBeGreaterThan(60);
  expect(
    reached.filter((name) => !named.has(name)),
    "REACHABLE_TYPES_NAMED",
  ).toEqual([]);
});
