/**
 * Shared test suites (#5808): a non-test module under a test root that
 * registers Bun tests and runs only through the test files that call it.
 * `scripts/test-suites.json` names each one and its entry test files, and every
 * tool keyed on test files reads that declaration:
 * - a changed suite repeats its entries under load (`determinismTests`,
 *   scripts/ci-plan.ts);
 * - an entry's proof inventory row carries its suite's declarations
 *   (`bunInventoryRows`, scripts/proof-inventory.ts);
 * - an entry's test-health identity follows its suite (`identityOf`,
 *   scripts/test-health/inventory.ts).
 *
 * `readTestSuites` fails closed: it throws on any declaration it cannot
 * confirm against the tree. `bun run lint` refuses a test-registering module
 * that a test file loads and the declaration does not pair with it
 * (scripts/checks/check-test-suites.ts).
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import ts from "typescript";
import { discoverTests, TEST_ROOTS } from "../test-shards";
import { parseShallow } from "./source";

export const TEST_SUITES_PATH = "scripts/test-suites.json";

export interface TestSuite {
  /** The non-test module that registers the tests. */
  suite: string;
  /** The discovered test files that load it and run its tests. */
  entries: string[];
}

/** The `bun:test` bindings that register a test or a group of tests. */
const REGISTERS = new Set(["test", "it", "describe"]);
const SOURCE = /\.[cm]?[jt]sx?$/;
const RESOLUTION: ts.CompilerOptions = {
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  module: ts.ModuleKind.ESNext,
  allowImportingTsExtensions: true,
  allowJs: true,
  resolveJsonModule: true,
  customConditions: ["bun"],
  jsx: ts.JsxEmit.ReactJSX,
};

/**
 * Whether `source` binds `test`, `it` or `describe` from `bun:test` in an
 * import declaration that is not type-only, read from its syntax tree: an
 * assertion helper that imports only `expect`, or a string that spells such
 * an import, registers nothing.
 */
export function registersTests(file: string, source: string): boolean {
  if (!source.includes("bun:test")) return false;
  return parseShallow(file, source).statements.some((statement) => {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== "bun:test"
    )
      return false;
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    return (
      clause !== undefined &&
      !clause.isTypeOnly &&
      bindings !== undefined &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some(
        (element) =>
          !element.isTypeOnly && REGISTERS.has((element.propertyName ?? element.name).text),
      )
    );
  });
}

/** Whether an import declaration loads its module at run time: anything but a type-only import. */
function loadsModule(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return true;
  if (clause.isTypeOnly) return false;
  if (clause.name || !clause.namedBindings || ts.isNamespaceImport(clause.namedBindings))
    return true;
  const elements = clause.namedBindings.elements;
  return elements.length === 0 || elements.some((element) => !element.isTypeOnly);
}

/** Whether a re-export loads its module at run time: anything but a type-only re-export. */
function reexportsModule(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return false;
  const clause = node.exportClause;
  return !(
    clause &&
    ts.isNamedExports(clause) &&
    clause.elements.length > 0 &&
    clause.elements.every((element) => element.isTypeOnly)
  );
}

/**
 * The repository files `file` loads at run time through a relative
 * specifier: an import or re-export that is not type-only, or a literal
 * dynamic `import()`. Specifiers resolve as the bundler resolves them, so a
 * directory resolves to its index and `./suite.js` to `suite.ts`.
 */
export function runtimeImports(root: string, file: string, source: string): string[] {
  const specifiers: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (loadsModule(node)) specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      if (reexportsModule(node)) specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(parseShallow(file, source));
  const real = realpathSync(root);
  const loaded = new Set<string>();
  for (const specifier of specifiers) {
    if (!specifier.startsWith(".")) continue;
    const resolved = ts.resolveModuleName(specifier, join(real, file), RESOLUTION, ts.sys)
      .resolvedModule?.resolvedFileName;
    if (!resolved) continue;
    const path = relative(real, resolved).replaceAll("\\", "/");
    if (path && !path.startsWith("../") && !isAbsolute(path)) loaded.add(path);
  }
  return [...loaded].sort();
}

/** A normalized repository-relative path: no leading slash, backslash, empty, `.` or `..` segment. */
function repositoryPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.startsWith("/") &&
    !value.includes("\\") &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/** A regular file inside `root` (not a link), read as text; undefined when there is none. */
function readRegular(root: string, path: string): string | undefined {
  const stat = lstatSync(join(root, path), { throwIfNoEntry: false });
  return stat?.isFile() ? readFileSync(join(root, path), "utf8") : undefined;
}

/** Everything wrong with `declared` against the tree at `root`; empty when it holds. */
export function declarationProblems(root: string, declared: unknown): string[] {
  if (!Array.isArray(declared)) return ["the declaration is not a JSON array"];
  const problems: string[] = [];
  const tests = new Set(discoverTests(root, TEST_ROOTS));
  const suites = new Set<string>(),
    entries = new Map<string, string>();
  declared.forEach((item, index) => {
    const where = `item ${index + 1}`;
    const keys = item && typeof item === "object" ? Object.keys(item).sort() : [];
    if (JSON.stringify(keys) !== JSON.stringify(["entries", "suite"])) {
      problems.push(`${where} must have exactly a "suite" and an "entries" field`);
      return;
    }
    const { suite, entries: named } = item as { suite: unknown; entries: unknown };
    if (!repositoryPath(suite)) {
      problems.push(`${where}: the suite must be a repository-relative path`);
      return;
    }
    if (suites.has(suite)) problems.push(`${suite} is declared twice`);
    suites.add(suite);
    const source = readRegular(root, suite);
    if (source === undefined) problems.push(`${suite} does not exist`);
    else if (tests.has(suite)) problems.push(`${suite} is a test file, not a shared suite`);
    else if (!SOURCE.test(suite))
      problems.push(`${suite} is not a JavaScript or TypeScript module`);
    else if (!registersTests(suite, source))
      problems.push(`${suite} registers no tests: it binds no test, it or describe from bun:test`);
    if (!Array.isArray(named) || named.length === 0) {
      problems.push(`${suite}: entries must be a non-empty list of test files`);
      return;
    }
    for (const entry of named) {
      if (!repositoryPath(entry)) {
        problems.push(
          `${suite}: entry ${JSON.stringify(entry)} must be a repository-relative path`,
        );
        continue;
      }
      const owner = entries.get(entry);
      if (owner !== undefined) problems.push(`${entry} is an entry of ${owner} and of ${suite}`);
      entries.set(entry, suite);
      const text = readRegular(root, entry);
      if (text === undefined) problems.push(`${suite}: entry ${entry} does not exist`);
      else if (!tests.has(entry))
        problems.push(`${suite}: entry ${entry} is not a discovered test file`);
      else if (!runtimeImports(root, entry, text).includes(suite))
        problems.push(
          `${suite}: entry ${entry} does not load it at run time (a type-only import runs no test)`,
        );
    }
  });
  for (const suite of suites)
    if (entries.has(suite)) problems.push(`${suite} is declared as both a suite and an entry`);
  return problems;
}

/**
 * The declared shared suites, checked against the tree. A tree without the
 * declaration file declares none; anything else that does not hold throws,
 * naming every problem.
 */
export function readTestSuites(root: string): TestSuite[] {
  const path = join(root, TEST_SUITES_PATH);
  if (!existsSync(path)) return [];
  let declared: unknown;
  try {
    declared = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(
      `${TEST_SUITES_PATH} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const problems = declarationProblems(root, declared);
  if (problems.length)
    throw new Error(`${TEST_SUITES_PATH} does not hold:\n- ${problems.join("\n- ")}`);
  return declared as TestSuite[];
}

/** Each entry test file's declared suite. */
export function suiteOfEntries(suites: readonly TestSuite[]): Map<string, string> {
  return new Map(suites.flatMap(({ suite, entries }) => entries.map((entry) => [entry, suite])));
}

/**
 * Every test file that loads a test-registering module the declaration does
 * not pair it with, as one line each. `listed` is the lint gates' view of the
 * tree; a registering module under a test root that no test file loads (a
 * child script a test spawns) needs no declaration.
 */
export function undeclaredSuites(
  root: string,
  listed: readonly string[],
  suites: readonly TestSuite[],
  read: (file: string) => string = (file) => readFileSync(join(root, file), "utf8"),
): string[] {
  const discovered = new Set(discoverTests(root, TEST_ROOTS));
  const underRoot = (file: string) =>
    TEST_ROOTS.some((testRoot) => file.startsWith(`${testRoot}/`));
  const registrars = listed.filter((file) => {
    if (!underRoot(file) || !SOURCE.test(file) || discovered.has(file)) return false;
    return registersTests(file, read(file));
  });
  if (registrars.length === 0) return [];
  // A test file names a registrar by its stem, or by its directory when it is an index.
  const stems = new Set(
    registrars.map((file) => {
      const stem = basename(file).replace(SOURCE, "");
      return stem === "index" ? basename(dirname(file)) : stem;
    }),
  );
  const declared = suiteOfEntries(suites);
  const problems: string[] = [];
  for (const test of listed.filter((file) => discovered.has(file))) {
    const source = read(test);
    if (![...stems].some((stem) => source.includes(stem))) continue;
    for (const loaded of runtimeImports(root, test, source))
      if (registrars.includes(loaded) && declared.get(test) !== loaded)
        problems.push(
          `${test} loads ${loaded}, which registers tests: declare ${loaded} with ${test} as an entry in ${TEST_SUITES_PATH}`,
        );
  }
  return problems;
}
