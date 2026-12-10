import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDirs } from "../../tests/helpers/temp";
import {
  assertInventory,
  browserDomain,
  bunInventoryRows,
  proofInventory,
  sourceAssertions,
} from "../proof-inventory";

const tempDir = tempDirs();

const specs = [
  { project: "ui-react-layout", file: "packages/ui-react/tests/browser/recordings.offline.tsx" },
  {
    project: "ui-react-endurance",
    file: "packages/ui-react/tests/browser/recordings.endurance.tsx",
  },
];
test("default ownership rejects omission, duplication and endurance in an ordinary project", () => {
  const leaves = specs.map((spec) => spec.file);
  expect(() => assertInventory(specs, leaves)).not.toThrow();
  expect(() => assertInventory(specs.slice(0, 1), leaves)).toThrow("Undiscovered browser scenario");
  expect(() => assertInventory([...specs, specs[0]!], leaves)).toThrow(
    "Duplicate proof scenario ownership",
  );
  expect(() =>
    assertInventory([{ ...specs[1]!, project: "ui-react-layout" }], [leaves[1]!]),
  ).toThrow("Wrong endurance ownership");
  expect(browserDomain(specs[1]!)).toBe("endurance");
  const newSpec = {
    project: "ui-react-endurance",
    file: "packages/ui-react/tests/browser/new.endurance.tsx",
  };
  expect(() => assertInventory([...specs, newSpec], [...leaves, newSpec.file])).not.toThrow();
});
test("assertion inventory reports actual source declarations and nested matcher locations", () => {
  const inventory = sourceAssertions(
    'test("saved audio", () => {\n expect(blob.size).toBeGreaterThan(0);\n expect(decoded.duration).toBe(600);\n});',
    "recording.endurance.tsx",
  );
  expect(inventory.scenarios).toEqual([{ line: 1, declaration: '\"saved audio\"' }]);
  expect(inventory.assertions).toEqual([2, 3]);
});

test("a declared entry's row carries its shared suite's declarations and assertion locations, in the suite's own file (#5808)", () => {
  const root = tempDir("odysseus-proof-inventory-");
  const files: Record<string, string> = {
    "tests/voyage-proof.ts":
      'import { expect, test } from "bun:test";\nexport function voyage(run: string) {\n  test(`${run}: rows home`, () => {\n    expect(run).toBeTruthy();\n  });\n}\n',
    "tests/voyage-dawn.test.ts": 'import { voyage } from "./voyage-proof";\nvoyage("dawn");\n',
    "tests/harbour.test.ts":
      'import { expect, test } from "bun:test";\ntest("moors", () => {\n  expect(1).toBe(1);\n});\n',
    "scripts/test-suites.json": JSON.stringify([
      { suite: "tests/voyage-proof.ts", entries: ["tests/voyage-dawn.test.ts"] },
    ]),
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(root, dirname(file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const rows = bunInventoryRows(
    root,
    (file) => sourceAssertions(readFileSync(join(root, file), "utf8"), file),
    {},
  );
  expect(
    rows.map((row) => row.file),
    "THE_SUITE_IS_NO_ROW_OF_ITS_OWN",
  ).toEqual(["tests/harbour.test.ts", "tests/voyage-dawn.test.ts"]);
  expect(
    rows.find((row) => row.file === "tests/voyage-dawn.test.ts"),
    "ENTRY_ROW",
  ).toMatchObject({
    scenarios: [],
    assertions: [],
    suite: {
      file: "tests/voyage-proof.ts",
      scenarios: [{ line: 3, declaration: "`${run}: rows home`" }],
      assertions: [4],
    },
  });
  expect(
    rows.find((row) => row.file === "tests/harbour.test.ts"),
    "OTHER_ROWS",
  ).toMatchObject({
    scenarios: [{ line: 2, declaration: '"moors"' }],
    assertions: [3],
    suite: null,
  });
});

test("installed Vitest and Bun discovery assign every actual product execution and retain recording assertions", async () => {
  const inventory = await proofInventory(new URL("../..", import.meta.url).pathname);
  const endurance = inventory.rows.filter((row) => row.domain === "endurance");
  const recording = endurance.find((row) => row.file.endsWith("recordings.endurance.tsx"));
  expect(recording).toBeDefined();
  expect(
    recording!.scenarios.some((scenario) =>
      scenario.declaration.includes("ten-minute native endurance"),
    ),
  ).toBe(true);
  expect(recording!.assertions.length).toBeGreaterThanOrEqual(7);
  expect(
    inventory.rows.some(
      (row) => row.domain === "layout" && row.file.endsWith("recording-limits.offline.tsx"),
    ),
  ).toBe(true);
  expect(
    inventory.rows.filter((row) => row.file.endsWith("recordings.endurance.tsx")),
  ).toHaveLength(1);
  // Bound native discovery at 30 s, then allow ownership/source scanning and cleanup.
}, 60000);
