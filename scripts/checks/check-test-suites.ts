// Refuses a shared test suite that scripts/test-suites.json does not declare (#5808).
//
// Why: a non-test module that registers Bun tests runs only through the test
// files that load it. Every tool keyed on test files (repetition under load,
// the proof inventory, test-health) reaches its tests through the declaration
// alone, so an undeclared suite silently loses that coverage, and a
// declaration the tree does not bear out points them at the wrong files.
//
// It checks the declaration against the tree (`readTestSuites`), then every
// discovered test file that loads a test-registering module under a test root:
// that module must be declared, with the test file among its entries
// (`undeclaredSuites`, scripts/lib/test-suites.ts).

import { resolve } from "path";
import { listTree } from "../lib/source";
import { readTestSuites, TEST_SUITES_PATH, undeclaredSuites } from "../lib/test-suites";

/** The gate as `bun run lint` runs it in process: prints what the standalone run prints and returns its exit code. */
export function lintGate(root: string): number {
  let problems: string[], suites: number;
  try {
    const declared = readTestSuites(root);
    suites = declared.length;
    problems = undeclaredSuites(root, listTree(root), declared);
  } catch (error) {
    suites = 0;
    problems = [error instanceof Error ? error.message : String(error)];
  }
  if (problems.length === 0) {
    console.log(`${suites} shared test suite(s) declared; no test file loads an undeclared one.`);
    return 0;
  }
  for (const problem of problems) console.error(`  ${problem}`);
  console.error(
    `\n${problems.length} finding(s). A module that registers tests for the test files that load it is declared in ${TEST_SUITES_PATH} with those files as its entries.`,
  );
  return 1;
}

if (import.meta.main) process.exit(lintGate(resolve(process.argv[2] ?? process.cwd())));
