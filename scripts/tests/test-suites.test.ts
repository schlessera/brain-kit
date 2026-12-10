import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDirs } from "../../tests/helpers/temp";
import { listTree } from "../lib/source";
import {
  declarationProblems,
  readTestSuites,
  registersTests,
  runtimeImports,
  TEST_SUITES_PATH,
  undeclaredSuites,
} from "../lib/test-suites";

// Shared test suites (#5808): what registers tests, what a test file loads,
// what the declaration must bear out, and what lint refuses undeclared.
const tempDir = tempDirs();

const VOYAGE = "tests/voyage-proof.ts";
const DAWN = "tests/voyage-dawn.test.ts";
const DUSK = "tests/voyage-dusk.test.ts";
const HARBOR = "tests/harbor/index.ts";
const HARBOR_TEST = "tests/harbor.test.ts";
const CHARTS = "tests/charts.ts";
const CHARTS_READER = "tests/charts-reader.test.ts";
const OARS = "tests/oars.ts";
const OARS_TEST = "tests/oars.test.ts";
const GENERATED = "tests/fixture-source.ts";
const GENERATED_READER = "tests/fixture-source.test.ts";

const FILES: Record<string, string> = {
  // A suite registers tests for whichever file calls it.
  [VOYAGE]:
    'import { describe, test } from "bun:test";\nexport function voyage(run: string) {\n  describe(run, () => test("rows home", () => {}));\n}\n',
  [DAWN]: 'import { voyage } from "./voyage-proof";\nvoyage("dawn");\n',
  [DUSK]: 'import { voyage } from "./voyage-proof.ts";\nvoyage("dusk");\n',
  // A directory's index, which its test file names by the directory.
  [HARBOR]: 'import { it } from "bun:test";\nexport const harbor = () => it("moors", () => {});\n',
  [HARBOR_TEST]: 'import { harbor } from "./harbor";\nharbor();\n',
  // A registrar a test file loads only for a type: it runs none of its tests.
  [CHARTS]:
    'import { test } from "bun:test";\nexport interface Chart { sea: string }\nexport const charts = () => test("charts", () => {});\n',
  [CHARTS_READER]:
    'import type { Chart } from "./charts";\nimport { expect, test } from "bun:test";\ntest("reads", () => {\n  const chart: Chart = { sea: "wine-dark" };\n  expect(chart.sea).toBe("wine-dark");\n});\n',
  // An assertion helper a test file calls, and generated test source a test file reads: neither registers a test.
  [OARS]: 'import { expect } from "bun:test";\nexport const row = () => expect(1).toBe(1);\n',
  [OARS_TEST]:
    'import { test } from "bun:test";\nimport { row } from "./oars";\ntest("rows", () => row());\n',
  [GENERATED]:
    'export const source = `import { test } from "bun:test";\\ntest("generated", () => {});\\n`;\n',
  [GENERATED_READER]:
    'import { expect, test } from "bun:test";\nimport { source } from "./fixture-source";\ntest("writes", () => expect(source).toContain("generated"));\n',
  // A registrar a test file spawns, never loads.
  "tests/child-script.ts": 'import { test } from "bun:test";\ntest("child", () => {});\n',
  "tests/spawner.test.ts":
    'import { test } from "bun:test";\ntest("spawns", () => {\n  Bun.spawnSync(["bun", "test", "./tests/child-script.ts"]);\n});\n',
};
const DECLARED = [
  { suite: VOYAGE, entries: [DAWN, DUSK] },
  { suite: HARBOR, entries: [HARBOR_TEST] },
];

/** The fixture tree, with `declared` as its declaration file, or none when it is null. */
function tree(declared: unknown = DECLARED) {
  const root = tempDir("odysseus-test-suites-");
  const write = (file: string, text: string) => {
    mkdirSync(join(root, dirname(file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  for (const [file, text] of Object.entries(FILES)) write(file, text);
  if (declared !== null) write(TEST_SUITES_PATH, JSON.stringify(declared));
  return { root, write };
}

describe("what registers tests and what a test file loads", () => {
  test("a module registers tests by binding test, it or describe from bun:test, read from its syntax tree", () => {
    expect(registersTests(VOYAGE, FILES[VOYAGE]!), "DESCRIBE_AND_TEST").toBe(true);
    expect(registersTests(HARBOR, FILES[HARBOR]!), "IT").toBe(true);
    expect(
      registersTests(
        "tests/alias.ts",
        'import { test as cell } from "bun:test";\nexport const c = cell;\n',
      ),
      "ALIASED",
    ).toBe(true);
    expect(registersTests(OARS, FILES[OARS]!), "ASSERTION_HELPER").toBe(false);
    expect(registersTests(GENERATED, FILES[GENERATED]!), "GENERATED_SOURCE").toBe(false);
    expect(
      registersTests(
        "tests/types.ts",
        'import type { test } from "bun:test";\nexport type T = typeof test;\n',
      ),
      "TYPE_ONLY_IMPORT",
    ).toBe(false);
    expect(
      registersTests(
        "tests/types.ts",
        'import { type describe, expect } from "bun:test";\nexport const e = expect;\n',
      ),
      "TYPE_ONLY_BINDING",
    ).toBe(false);
  });

  test("a test file loads what an import, a re-export or a literal import() names at run time, resolved as the bundler resolves it", () => {
    const { root, write } = tree();
    const loads = (text: string) => {
      write("tests/probe.test.ts", text);
      return runtimeImports(root, "tests/probe.test.ts", text);
    };
    expect(runtimeImports(root, DAWN, FILES[DAWN]!), "EXTENSIONLESS").toEqual([VOYAGE]);
    expect(runtimeImports(root, DUSK, FILES[DUSK]!), "TS_EXTENSION").toEqual([VOYAGE]);
    expect(runtimeImports(root, HARBOR_TEST, FILES[HARBOR_TEST]!), "DIRECTORY_INDEX").toEqual([
      HARBOR,
    ]);
    expect(loads('import "./voyage-proof";\n'), "SIDE_EFFECT").toEqual([VOYAGE]);
    expect(loads('export { voyage } from "./voyage-proof";\n'), "RE_EXPORT").toEqual([VOYAGE]);
    expect(loads('await import("./voyage-proof");\n'), "DYNAMIC_IMPORT").toEqual([VOYAGE]);
    expect(loads('import * as proof from "./voyage-proof.js";\nproof;\n'), "JS_EXTENSION").toEqual([
      VOYAGE,
    ]);
    expect(runtimeImports(root, CHARTS_READER, FILES[CHARTS_READER]!), "TYPE_ONLY_IMPORT").toEqual(
      [],
    );
    expect(
      loads('import { type Chart } from "./charts";\nexport type C = Chart;\n'),
      "TYPE_ONLY_BINDINGS",
    ).toEqual([]);
    expect(loads('export type { Chart } from "./charts";\n'), "TYPE_ONLY_RE_EXPORT").toEqual([]);
    expect(loads('import { missing } from "./nowhere";\nmissing;\n'), "UNRESOLVED").toEqual([]);
  });
});

describe("the declaration (scripts/test-suites.json)", () => {
  test("names each suite and its entries; a tree without one declares none", () => {
    expect(readTestSuites(tree().root)).toEqual(DECLARED);
    expect(readTestSuites(tree(null).root)).toEqual([]);
  });

  test("a declaration the tree does not bear out is refused, naming each problem", () => {
    const { root } = tree();
    const problems = (declared: unknown) => declarationProblems(root, declared);
    expect(problems(DECLARED), "HOLDS").toEqual([]);
    expect(problems({ suite: VOYAGE }), "NOT_AN_ARRAY").toEqual([
      "the declaration is not a JSON array",
    ]);
    expect(problems([{ suite: VOYAGE, entries: [DAWN], why: "the wax" }]), "UNKNOWN_FIELD").toEqual(
      ['item 1 must have exactly a "suite" and an "entries" field'],
    );
    expect(problems([{ suite: "../voyage-proof.ts", entries: [DAWN] }]), "OUTSIDE_PATH").toEqual([
      "item 1: the suite must be a repository-relative path",
    ]);
    expect(problems([{ suite: "tests/sirens.ts", entries: [DAWN] }]), "MISSING_SUITE").toContain(
      "tests/sirens.ts does not exist",
    );
    expect(problems([{ suite: DAWN, entries: [DUSK] }]), "SUITE_IS_A_TEST").toContain(
      `${DAWN} is a test file, not a shared suite`,
    );
    expect(
      problems([{ suite: OARS, entries: [OARS_TEST] }]),
      "ASSERTION_HELPER_IS_NO_SUITE",
    ).toEqual([`${OARS} registers no tests: it binds no test, it or describe from bun:test`]);
    expect(
      problems([{ suite: GENERATED, entries: [GENERATED_READER] }]),
      "GENERATED_SOURCE_IS_NO_SUITE",
    ).toEqual([`${GENERATED} registers no tests: it binds no test, it or describe from bun:test`]);
    expect(
      problems([{ suite: CHARTS, entries: [CHARTS_READER] }]),
      "A_TYPE_ONLY_ENTRY_RUNS_NOTHING",
    ).toEqual([
      `${CHARTS}: entry ${CHARTS_READER} does not load it at run time (a type-only import runs no test)`,
    ]);
    expect(problems([{ suite: VOYAGE, entries: [] }]), "NO_ENTRIES").toEqual([
      `${VOYAGE}: entries must be a non-empty list of test files`,
    ]);
    expect(
      problems([{ suite: VOYAGE, entries: [DAWN, "tests/voyage-noon.test.ts"] }]),
      "MISSING_ENTRY",
    ).toEqual([`${VOYAGE}: entry tests/voyage-noon.test.ts does not exist`]);
    expect(problems([{ suite: VOYAGE, entries: [DAWN, OARS] }]), "ENTRY_IS_NOT_A_TEST").toEqual([
      `${VOYAGE}: entry ${OARS} is not a discovered test file`,
    ]);
    expect(problems([...DECLARED, { suite: VOYAGE, entries: [DUSK] }]), "TWICE").toEqual([
      `${VOYAGE} is declared twice`,
      `${DUSK} is an entry of ${VOYAGE} and of ${VOYAGE}`,
    ]);
  });

  test("reading it fails closed, naming the file and every problem", () => {
    const invalid = tree([{ suite: CHARTS, entries: [CHARTS_READER] }]);
    expect(() => readTestSuites(invalid.root)).toThrow(
      `${TEST_SUITES_PATH} does not hold:\n- ${CHARTS}: entry ${CHARTS_READER} does not load it at run time`,
    );
    invalid.write(TEST_SUITES_PATH, "[{");
    expect(() => readTestSuites(invalid.root)).toThrow(`${TEST_SUITES_PATH} is not valid JSON`);
    const deleted = tree();
    rmSync(join(deleted.root, VOYAGE));
    expect(() => readTestSuites(deleted.root), "A_DECLARED_SUITE_THAT_IS_GONE").toThrow(
      `${VOYAGE} does not exist`,
    );
  });
});

describe("lint refuses a test-registering module a test file loads unless it is declared with that entry", () => {
  test("with every shared suite declared, only real registrars that a test loads at run time count", () => {
    const { root } = tree();
    // The child script, the type-only reader, the assertion helper and the generated source all stay unreported.
    expect(undeclaredSuites(root, listTree(root), readTestSuites(root))).toEqual([]);
  });

  test("an undeclared registrar, a directory index among them, and an undeclared extra entry are each named", () => {
    const { root, write } = tree([{ suite: VOYAGE, entries: [DAWN] }]);
    write(
      "tests/voyage-noon.test.ts",
      'import { voyage } from "./voyage-proof";\nvoyage("noon");\n',
    );
    expect(undeclaredSuites(root, listTree(root), readTestSuites(root))).toEqual([
      `${HARBOR_TEST} loads ${HARBOR}, which registers tests: declare ${HARBOR} with ${HARBOR_TEST} as an entry in ${TEST_SUITES_PATH}`,
      `tests/voyage-dusk.test.ts loads ${VOYAGE}, which registers tests: declare ${VOYAGE} with tests/voyage-dusk.test.ts as an entry in ${TEST_SUITES_PATH}`,
      `tests/voyage-noon.test.ts loads ${VOYAGE}, which registers tests: declare ${VOYAGE} with tests/voyage-noon.test.ts as an entry in ${TEST_SUITES_PATH}`,
    ]);
  });
});
