/**
 * The worker toolkit an outside backend author can use (#2489). The fixture is
 * typechecked with these tests and, by `check-dist-types.ts`, against the
 * packed declarations; this file holds it to ordinary entries and holds the
 * package to naming every type its public signatures are made of.
 */
import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { inventory, keepCharge, migrated } from "./fixtures/outside-backend";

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
    ...signatures!.matchAll(
      /^  (\w+) \(packages\/.+\)\n    (?:export )?(?:abstract )?(?:type|interface|class|enum) /gm,
    ),
  ].map(([, name]) => name!);
  expect(reached.length, "SIGNATURES_READ").toBeGreaterThan(60);
  expect(
    reached.filter((name) => !named.has(name)),
    "REACHABLE_TYPES_NAMED",
  ).toEqual([]);
});

test("a charge no retry can free is logged under the outside backend's own id", () => {
  let released = 0;
  const written: string[] = [];
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  try {
    keepCharge(
      { bytes: 12, turnTempBytes: 34, release: () => void released++ },
      Object.assign(new Error("Scylla kept the oars."), { cleanupUnconfirmed: true }),
    );
  } finally {
    stderr.mockRestore();
  }
  expect(written.map((line) => JSON.parse(line))).toEqual([
    {
      kind: "worker_cleanup_stranded",
      backend: "odyssey",
      reason: "missing_retryable_close",
      bytes: 12,
      turnTempBytes: 34,
      errorClass: "Error",
      message: "Error: Scylla kept the oars.",
    },
  ]);
  expect(released, "CHARGE_STAYS_HELD").toBe(0);
});
