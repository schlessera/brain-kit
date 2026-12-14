/**
 * #4301 A6: every way a sandbox is built, pinned. A new builder or a new
 * caller of the launch bootstrap fails here until it is classified in the
 * launch envelope table (docs/decisions/worker-writable-areas.md), and every
 * caller-command launch function reaches the namespace qualification before
 * it releases its start gate.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

const ROOT = resolve(import.meta.dir, "../../..");
const sources = [...new Bun.Glob("packages/*/src/**/*.ts").scanSync({ cwd: ROOT })].sort();
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
function body(path: string, name: string): string {
  const text = read(path),
    start = text.search(new RegExp(`^export function\\*? ${name}\\(`, "m"));
  expect(start, `${name} exists`).toBeGreaterThanOrEqual(0);
  return text.slice(start, text.indexOf("\n}\n", start));
}

const LAUNCHER = "packages/host-runtime/src/server/worker-launcher.ts";
const AGENT_LAUNCHES: ReadonlySet<string> = new Set([
  "launchAgentWorker",
  "launchAgentWorkerAsync",
  "launchAgentWorkerSteps",
]);
const parse = (path: string, text = read(path)) =>
  ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
/** The top-level declaration a node lies in, by name. */
function topLevel(node: ts.Node): string {
  let at = node;
  while (!ts.isSourceFile(at.parent)) at = at.parent;
  if ((ts.isFunctionDeclaration(at) || ts.isClassDeclaration(at)) && at.name) return at.name.text;
  const declared = ts.isVariableStatement(at) ? at.declarationList.declarations[0] : undefined;
  return declared && ts.isIdentifier(declared.name) ? declared.name.text : "<module>";
}
/** Only destructuring reads the named property. An object constructed
 * for a log message can use the same key without reading the launch. */
function destructures(pattern: ts.ObjectLiteralExpression | ts.ArrayLiteralExpression): boolean {
  const parent = pattern.parent;
  if (ts.isPropertyAssignment(parent) && parent.initializer === pattern)
    return destructures(parent.parent);
  if (ts.isArrayLiteralExpression(parent)) return destructures(parent);
  if (ts.isSpreadElement(parent) && ts.isArrayLiteralExpression(parent.parent))
    return destructures(parent.parent);
  if (ts.isForOfStatement(parent) || ts.isForInStatement(parent))
    return parent.initializer === pattern;
  return (
    ts.isBinaryExpression(parent) &&
    parent.left === pattern &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
  );
}
/** A string used as a property key, including destructuring and erased
 * TypeScript wrappers. A literal elsewhere is only data. */
function propertyKey(literal: ts.StringLiteralLike): boolean {
  let key: ts.Node = literal;
  while (
    ts.isParenthesizedExpression(key.parent) ||
    ts.isAssertionExpression(key.parent) ||
    ts.isNonNullExpression(key.parent) ||
    ts.isSatisfiesExpression(key.parent)
  )
    key = key.parent;
  if (ts.isComputedPropertyName(key.parent)) key = key.parent;
  const owner = key.parent;
  return (
    (ts.isElementAccessExpression(owner) && owner.argumentExpression === key) ||
    (ts.isBindingElement(owner) && owner.propertyName === key) ||
    (ts.isPropertyAssignment(owner) && owner.name === key && destructures(owner.parent))
  );
}
/** A declaration's name is not a read. Both kinds of shorthand read
 * the named value, as do member access and destructuring assignments. */
function identifierRead(node: ts.Identifier): boolean {
  const parent = node.parent;
  if ("label" in parent && parent.label === node) return false;
  if (!("name" in parent) || parent.name !== node) return true;
  return (
    ts.isPropertyAccessExpression(parent) ||
    ts.isShorthandPropertyAssignment(parent) ||
    (ts.isBindingElement(parent) &&
      !parent.propertyName &&
      ts.isObjectBindingPattern(parent.parent)) ||
    (ts.isPropertyAssignment(parent) && destructures(parent.parent))
  );
}
/**
 * Each place in `file`'s code that names one of `names`, by its top-level
 * declaration (#5612 item 82): a call, whatever its spacing or line breaks,
 * one through an import alias, a namespace or a computed member, and a
 * reference that hands the function on. An import or export clause only
 * names a binding, and a type only describes one; comments and strings are
 * not code. With `within`, only that part of the file's code is searched,
 * still by the names the whole file imports (#5612 item 90).
 */
function references(
  file: ts.SourceFile,
  names: ReadonlySet<string>,
  within: ts.Node = file,
): ts.Node[] {
  if (file.isDeclarationFile) return [];
  const watched = new Set(names);
  const imports = (node: ts.Node): void => {
    if (
      ts.isImportSpecifier(node) &&
      !ts.isTypeOnlyImportDeclaration(node) &&
      names.has((node.propertyName ?? node.name).text)
    )
      watched.add(node.name.text);
    ts.forEachChild(node, imports);
  };
  imports(file);
  const found: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    // A class's extends expression runs at definition time, even though
    // TypeScript also classifies its syntax as a TypeNode.
    if (
      ts.isImportDeclaration(node) ||
      ts.isExportDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isTypeParameterDeclaration(node) ||
      ts.isPartOfTypeNode(node) ||
      (ts.canHaveModifiers(node) &&
        ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword))
    )
      return;
    if (
      (ts.isIdentifier(node) && watched.has(node.text) && identifierRead(node)) ||
      (ts.isStringLiteralLike(node) && watched.has(node.text) && propertyKey(node))
    )
      found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(within);
  return found;
}
type SourceText = { path: string; text: string };
/** Keep escaped identifiers and computed member strings on the parser path. */
function namesAny(text: string, names: ReadonlySet<string>) {
  for (const name of names) if (text.includes(name)) return true;
  if (!text.includes("\\")) return false;
  // Normalize possible spellings for discovery only. TypeScript decides
  // whether the original text contains a reference. Leave braced escapes
  // (variable length and possibly outside the BMP) entirely to the parser.
  if (text.includes("\\u{")) return true;
  const joined = text.replace(
    /\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|\r\n|[\r\n\u2028\u2029])?/g,
    (_, unicode, hex) => (unicode || hex ? String.fromCharCode(parseInt(unicode ?? hex, 16)) : ""),
  );
  for (const name of names) if (joined.includes(name)) return true;
  return false;
}
/**
 * The names a launch function is exported under (#5612 item 85): its own, and
 * each alias a file re-exports one as, a barrel's (`export {
 * launchAgentWorkerAsync as sail } from …`) or an imported alias's (`import
 * { launchAgentWorkerAsync as sail } …; export { sail as voyage }`), followed
 * from file to file until none adds another. A file that imports a launch by
 * such a name reaches it as surely as by its own.
 */
function launchNames(files: readonly SourceText[], initial = AGENT_LAUNCHES): ReadonlySet<string> {
  const names = new Set(initial);
  for (let known = 0; known !== names.size;) {
    known = names.size;
    for (const { path, text } of files) {
      if (!namesAny(text, names)) continue;
      const file = parse(path, text),
        local = new Set(names);
      const named = (node: ts.ImportSpecifier | ts.ExportSpecifier) =>
        !ts.isTypeOnlyImportOrExportDeclaration(node) &&
        local.has((node.propertyName ?? node.name).text);
      const imports = (node: ts.Node): void => {
        if (ts.isImportSpecifier(node) && named(node)) local.add(node.name.text);
        ts.forEachChild(node, imports);
      };
      const exports = (node: ts.Node): void => {
        if (ts.isExportSpecifier(node) && named(node)) names.add(node.name.text);
        ts.forEachChild(node, exports);
      };
      imports(file);
      exports(file);
    }
  }
  return names;
}
/** Count each use, including a reference that passes a function on. A
 * declaration names its own function without using it. */
function callers(name: string, files: readonly SourceText[]) {
  const names = launchNames(files, new Set([name]));
  return files.flatMap(({ path, text }) =>
    namesAny(text, names)
      ? references(parse(path, text), names).map((node) => `${path}:${topLevel(node)}`)
      : [],
  );
}
/**
 * Every code reference to an agent launch outside the launcher, as
 * `path:top-level declaration`, by any name it is exported under
 * (`launchNames`). Only a file whose text names a launch can reference one,
 * an alias's import, a namespace's member and a computed member's string
 * included, so no other file is parsed.
 */
const agentLaunchCallers = (files: readonly SourceText[]) => {
  const names = launchNames(files);
  return [
    ...new Set(
      files
        .filter(({ path, text }) => path !== LAUNCHER && namesAny(text, names))
        .flatMap(({ path, text }) =>
          references(parse(path, text), names).map((node) => `${path}:${topLevel(node)}`),
        ),
    ),
  ].sort();
};
/** A call, as code, of `callee` whose arguments include the string `site`, where one is given. */
const isHandoff = (node: ts.Node, callee: string, site?: string): node is ts.CallExpression =>
  ts.isCallExpression(node) &&
  ts.isIdentifier(node.expression) &&
  node.expression.text === callee &&
  (site === undefined ||
    node.arguments.some((argument) => ts.isStringLiteralLike(argument) && argument.text === site));
/** An expression's truthiness where the code alone decides it, else `undefined`. */
function constantTruth(node: ts.Expression): boolean | undefined {
  if (ts.isParenthesizedExpression(node)) return constantTruth(node.expression);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (constantNullish(node) === true || node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isNumericLiteral(node)) return Number(node.text) !== 0;
  if (ts.isBigIntLiteral(node)) return node.text !== "0n";
  if (ts.isStringLiteralLike(node)) return node.text !== "";
  if (
    ts.isObjectLiteralExpression(node) ||
    ts.isArrayLiteralExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isClassExpression(node)
  )
    return true;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    const operand = constantTruth(node.operand);
    return operand === undefined ? undefined : !operand;
  }
  if (ts.isBinaryExpression(node)) {
    const left = constantTruth(node.left),
      right = constantTruth(node.right);
    switch (node.operatorToken.kind) {
      case ts.SyntaxKind.AmpersandAmpersandToken:
        return left === false || right === false ? false : left === true ? right : undefined;
      case ts.SyntaxKind.BarBarToken:
        return left === true || right === true ? true : left === false ? right : undefined;
      case ts.SyntaxKind.QuestionQuestionToken: {
        const nullish = constantNullish(node.left);
        return nullish === true ? right : nullish === false ? left : undefined;
      }
      case ts.SyntaxKind.CommaToken:
        return right;
    }
  }
  return undefined;
}
/** Whether an expression is `null` or `undefined` where the code alone decides it, else `undefined`. */
function constantNullish(node: ts.Expression): boolean | undefined {
  if (ts.isParenthesizedExpression(node)) return constantNullish(node.expression);
  if (
    node.kind === ts.SyntaxKind.NullKeyword ||
    ts.isVoidExpression(node) ||
    (ts.isIdentifier(node) && node.text === "undefined")
  )
    return true;
  if (
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    ts.isNumericLiteral(node) ||
    ts.isBigIntLiteral(node) ||
    ts.isStringLiteralLike(node) ||
    ts.isObjectLiteralExpression(node) ||
    ts.isArrayLiteralExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node)
  )
    return false;
  return undefined;
}
/**
 * Whether a statement always leaves its block (#5612 item 90): a jump, a
 * block holding one, or an `if` each of whose branches the code can take
 * does.
 */
function terminates(statement: ts.Statement): boolean {
  if (
    ts.isReturnStatement(statement) ||
    ts.isThrowStatement(statement) ||
    ts.isBreakStatement(statement) ||
    ts.isContinueStatement(statement)
  )
    return true;
  if (ts.isBlock(statement)) return statement.statements.some(terminates);
  if (ts.isIfStatement(statement)) {
    const truth = constantTruth(statement.expression),
      then = terminates(statement.thenStatement),
      otherwise = statement.elseStatement !== undefined && terminates(statement.elseStatement);
    return truth === true ? then : truth === false ? otherwise : then && otherwise;
  }
  return false;
}
/**
 * Whether the code never runs `at` where `parent` holds it (#5612 item 85):
 * the right of a `&&`, `||` or `??` whose left decides it alone, a branch of
 * `?:` or `if`, or the body of a `while` or `for`, that a constant condition
 * skips, or a statement after one that leaves its block, however deep in
 * that one the leaving statement is (#5612 item 90).
 */
function deadLink(at: ts.Node, parent: ts.Node): boolean {
  if (ts.isBinaryExpression(parent) && parent.right === at)
    switch (parent.operatorToken.kind) {
      case ts.SyntaxKind.AmpersandAmpersandToken:
        return constantTruth(parent.left) === false;
      case ts.SyntaxKind.BarBarToken:
        return constantTruth(parent.left) === true;
      case ts.SyntaxKind.QuestionQuestionToken:
        return constantNullish(parent.left) === false;
    }
  if (ts.isConditionalExpression(parent) || ts.isIfStatement(parent)) {
    const truth = constantTruth(ts.isIfStatement(parent) ? parent.expression : parent.condition);
    const [then, otherwise] = ts.isIfStatement(parent)
      ? [parent.thenStatement, parent.elseStatement]
      : [parent.whenTrue, parent.whenFalse];
    return (at === then && truth === false) || (at === otherwise && truth === true);
  }
  if (ts.isWhileStatement(parent) && parent.statement === at)
    return constantTruth(parent.expression) === false;
  if (ts.isForStatement(parent) && parent.statement === at)
    return parent.condition !== undefined && constantTruth(parent.condition) === false;
  if (
    ts.isBlock(parent) ||
    ts.isSourceFile(parent) ||
    ts.isCaseClause(parent) ||
    ts.isDefaultClause(parent)
  ) {
    const statements: readonly ts.Statement[] = parent.statements,
      index = statements.indexOf(at as ts.Statement);
    return statements.slice(0, Math.max(index, 0)).some(terminates);
  }
  return false;
}
/** Whether a function expression is called where it is written: `(() => …)()`, `(function () { … })()`. */
function invokedInPlace(node: ts.Node): boolean {
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return false;
  let callee: ts.Node = node;
  while (ts.isParenthesizedExpression(callee.parent)) callee = callee.parent;
  return ts.isCallExpression(callee.parent) && callee.parent.expression === callee;
}
/**
 * Where, in `owner`, the code hands an unconfirmed end's close on with a
 * call of `callee`: `launch`, inside the catch clause of a try that launches
 * an agent worker, by any of `names` the file imports it as; `exit`, inside
 * a rejection handler of its worker's `exited` (`.catch(handler)` or
 * `.then(_, handler)`). Only a call the code runs counts (#5612 items 85,
 * 90): none that a constant skips (`false && …`, `if (false)`, `0 ? … :
 * …`, `while (false)`), none after a statement that leaves its block, however
 * nested, and none inside a function that nothing shows is called, whether
 * between the call and its catch clause or handler or around that clause or
 * the handler's registration. A function called where it is written runs
 * there, as the owner's own body does.
 */
function handoffs(
  path: string,
  text: string,
  owner: string,
  callee: string,
  site?: string,
  names: ReadonlySet<string> = AGENT_LAUNCHES,
) {
  const file = parse(path, text),
    seen = new Set<"launch" | "exit">();
  const visit = (node: ts.Node): void => {
    if (isHandoff(node, callee, site) && topLevel(node) === owner) {
      const chain: ts.Node[] = [];
      for (let at: ts.Node = node; !ts.isSourceFile(at); at = at.parent) chain.push(at);
      const body = chain.findLast((at) => ts.isFunctionLike(at));
      // A function runs where it is written only when called there, or as the owner's own body.
      const runs = (at: ts.Node) => !ts.isFunctionLike(at) || at === body || invokedInPlace(at);
      if (!chain.some((at) => deadLink(at, at.parent)))
        chain.forEach((at, index) => {
          const parent = at.parent;
          const anchor =
            ts.isCatchClause(at) &&
            ts.isTryStatement(parent) &&
            references(file, names, parent.tryBlock).length
              ? "launch"
              : (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) &&
                  ts.isCallExpression(parent) &&
                  ts.isPropertyAccessExpression(parent.expression) &&
                  ts.isPropertyAccessExpression(parent.expression.expression) &&
                  parent.expression.expression.name.text === "exited" &&
                  ((parent.expression.name.text === "catch" && parent.arguments[0] === at) ||
                    (parent.expression.name.text === "then" && parent.arguments[1] === at))
                ? "exit"
                : undefined;
          // The exit's handler is the anchor itself, which the rejection runs.
          if (anchor && chain.every((on, position) => position === index || runs(on)))
            seen.add(anchor);
        });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...seen].sort();
}
/** #5612 item 90: a fixture owner's file, its launch imported as `imports` says. */
const VOYAGE = "packages/ui-server/src/brain/ithaca.ts";
const DIRECT_LAUNCH =
  'import { launchAgentWorkerAsync } from "@schlessera/brain-host-runtime/internal";';
/**
 * Where one fixture owner whose body is `lines` hands on, `HANDOFF` standing
 * for the call and `LAUNCH` for the launch's name, by the launch `names`.
 */
const voyage = (
  lines: readonly string[],
  imports = DIRECT_LAUNCH,
  launch = "launchAgentWorkerAsync",
  names?: ReadonlySet<string>,
) =>
  handoffs(
    VOYAGE,
    [
      imports,
      'import { retainUnheldWorkerCleanup } from "../worker-cleanup.js";',
      "export async function sailHome(input: never, aborted: boolean) {",
      "  let worker;",
      ...lines,
      "}",
    ]
      .join("\n")
      .replaceAll("HANDOFF", 'retainUnheldWorkerCleanup(error, "masked_brain_cli")')
      .replaceAll("LAUNCH", launch),
    "sailHome",
    "retainUnheldWorkerCleanup",
    "masked_brain_cli",
    names,
  );
/** A try that launches, whose catch clause holds `handoff`. */
const launchCatch = (handoff: string) => [
  "  try {",
  "    worker = await LAUNCH(input);",
  "  } catch (error) {",
  `    ${handoff}`,
  "    throw error;",
  "  }",
];
/** The worker's exit handler, holding `handoff`. */
const exitHandler = (handoff: string) => [
  "  void worker.exited.catch((error: unknown) => {",
  `    ${handoff}`,
  "  });",
];
const bothAnchors = (handoff: string) => [...launchCatch(handoff), ...exitHandler(handoff)];
const handingOn = (cases: Record<string, readonly string[]>) =>
  Object.fromEntries(Object.entries(cases).map(([name, lines]) => [name, voyage(lines)]));
const everyOne = (cases: Record<string, unknown>, anchors: ReturnType<typeof voyage>) =>
  Object.fromEntries(Object.keys(cases).map((name) => [name, anchors]));
/** The callers that hold no handle, and the call each hands an unconfirmed launch's and exit's close on with. */
const UNHELD_HANDOFFS = [
  [
    "packages/host-runtime/src/server/maintenance-worker.ts",
    "launchMaintenanceWorkerSteps",
    "retainUnconfirmed",
    undefined,
  ],
  [
    "packages/ui-server/src/brain/private-index.ts",
    "runMaskedBrainCli",
    "retainUnheldWorkerCleanup",
    "masked_brain_cli",
  ],
  [
    "packages/ui-server/src/brain/turn-data-tree.ts",
    "runOnTree",
    "retainUnheldWorkerCleanup",
    "turn_data_tree",
  ],
] as const;
const CLASSIFIED_AGENT_LAUNCH_CALLERS = [
  // Hold handles.
  "packages/ui-backend-claude/src/brain-tool-forwarder.ts:startBrainToolWorker",
  "packages/ui-backend-claude/src/worker-spawn.ts:createWorkerSpawn",
  "packages/ui-backend-pi/src/worker-launch.ts:launchPiWorker",
  // Hold none: each hands an unconfirmed launch's and exit's close on.
  ...UNHELD_HANDOFFS.map(([path, owner]) => `${path}:${owner}`),
].sort();

describe("launch sites (#4301 A6)", () => {
  test("bubblewrap argv is built in exactly two files: the worker launcher and the web executor (L7, not qualified)", () => {
    const builders = sources.filter((path) =>
      /["']--unshare-(user|pid|net|ipc)["']/.test(read(path)),
    );
    expect(builders, "SANDBOX_BUILDERS_CLASSIFIED").toEqual([
      "packages/host-runtime/src/server/worker-launcher.ts",
      "packages/ui-backend-pi/src/web-executor.ts",
    ]);
  });
  test("workerCommand feeds only the bootstrap; the bootstrap has exactly the classified callers", () => {
    const files = sources.map((path) => ({ path, text: read(path) }));
    const fixture = (text: string) => ({ path: "ithaca.ts", text });
    expect(
      callers("workerBootstrap", [
        fixture("function sail() { return workerBoot\\u0073trap(input); }"),
        fixture("function land() { return workerBootstrap /* route */ (input); }"),
        fixture("class Voyage extends baseFor(workerBootstrap(input)) {}"),
        fixture("interface Chart extends workerBootstrap {}"),
        fixture("interface Diagnostic { workerBootstrap: string }"),
        fixture("type workerBootstrap = string;"),
        fixture("declare class Chart { static [workerBootstrap]: string }"),
        fixture("class Log { workerBootstrap = false; }"),
        fixture("function chart<workerBootstrap>(input: workerBootstrap) { return input; }"),
        fixture("class Crew { captain = workerBootstrap(input); }"),
        fixture('export type { workerBootstrap as route } from "./chart";'),
        fixture('import { route } from "./map"; route(input);'),
        fixture('import type { workerBootstrap as draw } from "./chart"; log.draw(input);'),
        fixture("function unpack() { const { workerBootstrap } = runtime; }"),
        fixture(
          'function row() { const { "workerBootstrap": start } = runtime; return start(input); }',
        ),
        fixture('function dock() { return runtime[("workerBootstrap" as const)](input); }'),
        fixture(
          'import { workerBootstrap as start } from "./launcher"; function depart() { return start(input); }',
        ),
        fixture(
          'function wait() { /* workerBootstrap(input) */ return "workerBootstrap(input)"; }',
        ),
      ]),
      "BOOTSTRAP_CALLER_SYNTAX",
    ).toEqual([
      "ithaca.ts:sail",
      "ithaca.ts:land",
      "ithaca.ts:Voyage",
      "ithaca.ts:Crew",
      "ithaca.ts:unpack",
      "ithaca.ts:row",
      "ithaca.ts:dock",
      "ithaca.ts:depart",
    ]);
    expect(callers("workerCommand", files), "WORKER_COMMAND_CALLERS").toEqual([
      "packages/host-runtime/src/server/worker-launcher.ts:workerBootstrap",
    ]);
    expect(callers("workerBootstrap", files).sort(), "WORKER_BOOTSTRAP_CALLERS").toEqual([
      // L3: synchronous maintenance on spawnSync, not qualified; it walks (#4301 path O5, #5026).
      "packages/host-runtime/src/server/maintenance-worker.ts:runMaintenanceWorkerSteps",
      "packages/host-runtime/src/server/worker-launcher.ts:launchAgentWorkerSteps",
      "packages/host-runtime/src/server/worker-launcher.ts:probeWorkerHostSteps",
      "packages/host-runtime/src/server/worker-launcher.ts:spawnQualifiedSteps",
    ]);
    expect(
      callers("spawnQualifiedSteps", files)
        .map((site) => relative("packages", site))
        .sort(),
      "DIRECT_SPAWN_CALLERS",
    ).toEqual(["host-runtime/src/server/maintenance-worker.ts:launchMaintenanceWorkerSteps"]);
  });
  test("both caller-command launch functions qualify the namespace before they release the gate", () => {
    const launcher = "packages/host-runtime/src/server/worker-launcher.ts";
    for (const [name, release] of [
      ["spawnQualifiedSteps", "status.release()"],
      ["launchAgentWorkerSteps", "else status!.release()"],
    ] as const) {
      const text = body(launcher, name);
      const qualify = text.indexOf("yield* qualifyWorkerNamespaceSteps("),
        released = text.indexOf(release);
      expect(qualify, `${name}_QUALIFIES`).toBeGreaterThan(0);
      expect(qualify, `${name}_QUALIFIES_BEFORE_RELEASE`).toBeLessThan(released);
      // Unconditional: not inside the governed-only folder check.
      expect(
        text.slice(text.lastIndexOf("\n", qualify), qualify).trim(),
        `${name}_UNCONDITIONAL`,
      ).toBe("");
    }
  });
  /**
   * #5612 item 59: an agent launch, the one bootstrap caller whose worker
   * runs as the separate identity and as the caller's command, holds what its
   * view relies on to keep that identity from a home it lays no mask over,
   * from before the sandbox exists until its worker's end is confirmed. A
   * launched worker's hold is proven by behaviour, through the real launcher
   * at its identity seam (`live-view-barrier-hold.test.ts`), which observes it
   * only once the launch waits after its spawn. Pinned here: the hold is taken
   * before the spawn, and a failed launch's release, which no behavioural case
   * drives.
   */
  test("an agent launch holds its view's barriers from before its sandbox exists until its worker is gone", () => {
    const text = body(
      "packages/host-runtime/src/server/worker-launcher.ts",
      "launchAgentWorkerSteps",
    );
    const held = text.indexOf("releaseBarriers = holdLiveViewBarriers(boot.barriers);"),
      spawned = text.indexOf("child = Bun.spawn(boot.command");
    expect(held, "AGENT_LAUNCH_HOLDS_ITS_BARRIERS").toBeGreaterThan(0);
    expect(held, "AGENT_LAUNCH_HOLDS_BEFORE_ITS_SANDBOX_EXISTS").toBeLessThan(spawned);
    // A launch that fails releases them once its sandbox is gone, or once a retried cleanup confirms it.
    expect(
      text.includes("if (child) void child.exited.finally(() => released?.());"),
      "FAILED_AGENT_LAUNCH_RELEASES_ON_ITS_SANDBOX_EXIT",
    ).toBe(true);
    expect(
      text.includes("await child?.exited;\n          releaseBarriers?.();"),
      "UNCONFIRMED_FAILED_LAUNCH_RELEASES_ONLY_AFTER_ITS_CLEANUP",
    ).toBe(true);
  });
  /**
   * #5612 item 70: where an agent launch cannot confirm its worker's end, a
   * handle's close retries the broker's close; a launch no handle holds
   * brings that close in its refusal, at its launch or at its exit, and only
   * its owner can hand it to the process's cleanup reconciler. Every caller
   * is classified: the backends' launches hold runtime-state or turn-temp
   * handles, and each caller that holds none hands both refusals on
   * (`unheld-worker-cleanup.test.ts`, `maintenance-helper-admission.test.ts`
   * prove it by behaviour). A new caller fails here until it is classified.
   */
  test("every agent launch caller holds a handle or hands an unconfirmed end's close to the reconciler", () => {
    const files = sources.map((path) => ({ path, text: read(path) }));
    expect(agentLaunchCallers(files), "AGENT_LAUNCH_CALLERS_CLASSIFIED").toEqual(
      CLASSIFIED_AGENT_LAUNCH_CALLERS,
    );
    // Each hands both refusals on in code, and names its site to the host's recorder (#5612 G1 review F4).
    const names = launchNames(files);
    for (const [path, owner, callee, site] of UNHELD_HANDOFFS)
      expect(
        handoffs(path, read(path), owner, callee, site, names),
        `${path}_HANDS_ITS_LAUNCH_AND_EXIT_REFUSALS_ON`,
      ).toEqual(["exit", "launch"]);
  });
  /**
   * #5612 item 82 (part G1's review Q6, T12): the pin reads code, not text.
   * A caller it was not told of fails it however the call is written, and a
   * handoff that is only text does not count as one.
   */
  test("the agent launch pin finds a call however it is written, and no handoff that is only text", () => {
    // The full checkout is classified above. Each syntax control supplies
    // its own imports, so unrelated repository aliases cannot satisfy it.
    const ithaca = VOYAGE;
    const added = (body: string, imported = "launchAgentWorkerAsync") =>
      agentLaunchCallers([
        {
          path: ithaca,
          text: `import { ${imported} } from "@schlessera/brain-host-runtime/internal";\nimport * as runtime from "@schlessera/brain-host-runtime/internal";\nexport async function sailHome(input: never) {\n  ${body}\n}\n`,
        },
      ]);
    // No named import to give the scanner the unescaped spelling.
    for (const expression of [
      String.raw`runtime.launchAgentW\u006frkerAsync`,
      String.raw`runtime["launchAgentW\x6frkerAsync"]`,
      String.raw`runtime.launchAgentW\u{6f}rkerAsync`,
      String.raw`runtime["launchAgentW\orkerAsync"]`,
    ]) {
      expect(
        agentLaunchCallers([
          {
            path: ithaca,
            text: `import * as runtime from "@schlessera/brain-host-runtime/internal";\nexport function sailHome(input: never) { return ${expression}(input); }`,
          },
        ]),
        "ESCAPED_NAMESPACE_CALLER",
      ).toEqual([`${ithaca}:sailHome`]);
    }
    expect(
      {
        plain: added("return launchAgentWorkerAsync(input);"),
        heritage: added("class Voyage extends baseFor(launchAgentWorkerAsync(input)) {}"),
        spaced: added("return launchAgentWorkerAsync (input);"),
        broken: added("return launchAgentWorkerAsync\n    (input);"),
        aliased: added("return sail(input);", "launchAgentWorkerAsync as sail"),
        namespaced: added("return runtime.launchAgentWorkerAsync(input);"),
        computed: added('return runtime["launchAgentWorkerAsync"](input);'),
        wrapped: added('return runtime[("launchAgentWorkerAsync" as const)](input);'),
        binding: added('const { "launchAgentWorkerAsync": sail } = runtime; return sail(input);'),
        computedBinding: added(
          'const { ["launchAgentWorkerAsync" as const]: sail } = runtime; return sail(input);',
        ),
        assigned: added(
          'let sail; ({ "launchAgentWorkerAsync": sail } = runtime); return sail(input);',
        ),
        nested: added(
          'let sail; ([{ runtime: { ["launchAgentWorkerAsync"]: sail } }] = sources); return sail(input);',
        ),
        iterated: added(
          'let sail; for ({ "launchAgentWorkerAsync": sail } of sources) return sail(input);',
        ),
        rest: added(
          "let sail; ([...[{ launchAgentWorkerAsync: sail }]] = sources); return sail(input);",
        ),
        shorthand: added("return { launchAgentWorkerAsync };"),
        value: added("return { sail: launchAgentWorkerAsync };"),
        handedOn: added("const sail = launchAgentWorkerAsync;\n  return sail(input);"),
      },
      "UNCLASSIFIED_CALLERS_FOUND_HOWEVER_WRITTEN",
    ).toEqual({
      plain: [`${ithaca}:sailHome`],
      heritage: [`${ithaca}:sailHome`],
      spaced: [`${ithaca}:sailHome`],
      broken: [`${ithaca}:sailHome`],
      aliased: [`${ithaca}:sailHome`],
      namespaced: [`${ithaca}:sailHome`],
      computed: [`${ithaca}:sailHome`],
      wrapped: [`${ithaca}:sailHome`],
      binding: [`${ithaca}:sailHome`],
      computedBinding: [`${ithaca}:sailHome`],
      assigned: [`${ithaca}:sailHome`],
      nested: [`${ithaca}:sailHome`],
      iterated: [`${ithaca}:sailHome`],
      rest: [`${ithaca}:sailHome`],
      shorthand: [`${ithaca}:sailHome`],
      value: [`${ithaca}:sailHome`],
      handedOn: [`${ithaca}:sailHome`],
    });
    expect(
      {
        commented: added("// return launchAgentWorkerAsync(input);"),
        quoted: added('return "launchAgentWorkerAsync(input)";'),
        typed: added("let worker: Awaited<ReturnType<typeof launchAgentWorkerAsync>>;"),
      },
      "TEXT_AND_TYPES_ARE_NO_CALLERS_CONTROL",
    ).toEqual({ commented: [], quoted: [], typed: [] });
    expect(
      voyage([
        "worker = await LAUNCH(input);",
        "try { interface State { LAUNCH: string } } catch (error) { HANDOFF; }",
        ...exitHandler("HANDOFF;"),
      ]),
      "INTERFACE_DOES_NOT_ANCHOR_LAUNCH_CATCH",
    ).toEqual(["exit"]);
    for (const key of ['"LAUNCH"', '["LAUNCH" as const]', "LAUNCH"]) {
      expect(
        voyage([
          "worker = await LAUNCH(input);",
          `try { log({ ${key}: false }); } catch (error) { HANDOFF; }`,
          ...exitHandler("HANDOFF;"),
        ]),
        `DATA_KEY_DOES_NOT_ANCHOR_LAUNCH_CATCH ${key}`,
      ).toEqual(["exit"]);
      expect(
        added(`return { ${key.replace("LAUNCH", "launchAgentWorkerAsync")}: false };`),
        `DATA_KEY_IS_NOT_A_CALLER ${key}`,
      ).toEqual([]);
    }
    // A site whose handoffs are only a comment or a string hands nothing on.
    const [path, owner, callee, site] = UNHELD_HANDOFFS[1];
    const text = read(path);
    const call = `retainUnheldWorkerCleanup(error, "${site}", options.label)`;
    expect(text.split(call).length - 1, "PRIVATE_INDEX_HANDOFF_CALLS_CONTROL").toBe(2);
    expect(
      {
        commented: handoffs(
          path,
          text.replaceAll(call, `false /* ${call} */`),
          owner,
          callee,
          site,
        ),
        quoted: handoffs(
          path,
          text.replaceAll(call, `Boolean(${JSON.stringify(call)})`),
          owner,
          callee,
          site,
        ),
      },
      "HANDOFFS_KEPT_ONLY_AS_TEXT_HAND_NOTHING_ON",
    ).toEqual({ commented: [], quoted: [] });
  });
  /**
   * #5612 item 85 (part J1's review F3, Q4 T12 and T13): a caller that
   * imports a launch by an alias some file re-exports it as is found, and a
   * handoff the code never runs hands nothing on.
   */
  test("the agent launch pin finds a caller behind a re-export alias, and no handoff the code never runs", () => {
    const files = sources.map((path) => ({ path, text: read(path) }));
    const ithaca = "packages/ui-server/src/brain/ithaca.ts",
      harbour = "packages/ui-server/src/brain/ithaca-harbour.ts",
      quay = "packages/ui-server/src/brain/ithaca-quay.ts";
    const caller = (name: string, from: string) => ({
      path: ithaca,
      text: `import { ${name} } from "${from}";\nexport async function sailHome(input: never) {\n  return ${name}(input);\n}\n`,
    });
    const found = (...added: SourceText[]) => agentLaunchCallers(added);
    const barrel = {
      path: harbour,
      text: 'export { launchAgentWorkerAsync as sailAway } from "@schlessera/brain-host-runtime/internal";\n',
    };
    // Add a direct caller without changing which names the checkout
    // exports. Fixture aliases such as sailAway stay local to the controls.
    expect(
      agentLaunchCallers([
        ...files,
        caller("launchAgentWorkerAsync", "@schlessera/brain-host-runtime/internal"),
      ]),
      "NEW_CALLER_AMONG_REAL_LAUNCH_SITES",
    ).toEqual([...CLASSIFIED_AGENT_LAUNCH_CALLERS, `${ithaca}:sailHome`].sort());
    expect(
      {
        barrel: found(barrel, caller("sailAway", "./ithaca-harbour.js")),
        chained: found(
          caller("homeward", "./ithaca-quay.js"),
          { path: quay, text: 'export { sailAway as homeward } from "./ithaca-harbour.js";\n' },
          barrel,
        ),
        importedAlias: found(
          {
            path: harbour,
            text: 'import { launchAgentWorkerAsync as sail } from "@schlessera/brain-host-runtime/internal";\nexport { sail as sailAway };\n',
          },
          caller("sailAway", "./ithaca-harbour.js"),
        ),
      },
      "CALLER_BEHIND_A_REEXPORT_ALIAS_FOUND",
    ).toEqual({
      barrel: [`${ithaca}:sailHome`],
      chained: [`${ithaca}:sailHome`],
      importedAlias: [`${ithaca}:sailHome`],
    });
    expect(found(barrel), "REEXPORT_ALONE_IS_NO_CALLER_CONTROL").toEqual([]);

    // One owner whose launch and exit hand on as `handoff` says, `HANDOFF` standing for the call.
    const sailing = (handoff: string) => {
      const call = (handoff: string) =>
        handoff.replaceAll("HANDOFF", 'retainUnheldWorkerCleanup(error, "masked_brain_cli")');
      return handoffs(
        ithaca,
        [
          'import { launchAgentWorkerAsync } from "@schlessera/brain-host-runtime/internal";',
          'import { retainUnheldWorkerCleanup } from "../worker-cleanup.js";',
          "export async function sailHome(input: never, aborted: boolean) {",
          "  let worker;",
          "  try {",
          "    worker = await launchAgentWorkerAsync(input);",
          "  } catch (error) {",
          `    ${call(handoff)}`,
          "    throw error;",
          "  }",
          "  void worker.exited.catch((error: unknown) => {",
          `    ${call(handoff)}`,
          "  });",
          "}",
        ].join("\n"),
        "sailHome",
        "retainUnheldWorkerCleanup",
        "masked_brain_cli",
      );
    };
    const live = {
      plain: "HANDOFF;",
      condition: "if (!HANDOFF) aborted = true;",
      otherwise: "if (aborted) {} else HANDOFF;",
      afterTrue: "true && HANDOFF;",
      afterFalse: "false || HANDOFF;",
      afterNull: "null ?? HANDOFF;",
      unknown: "aborted && HANDOFF;",
    };
    expect(
      Object.fromEntries(Object.entries(live).map(([name, handoff]) => [name, sailing(handoff)])),
      "HANDOFFS_THE_CODE_RUNS_HAND_ON_CONTROL",
    ).toEqual(Object.fromEntries(Object.keys(live).map((name) => [name, ["exit", "launch"]])));
    const dead = {
      afterFalse: "false && HANDOFF;",
      afterParenthesisedFalse: "(aborted && false) && HANDOFF;",
      afterTrue: "true || HANDOFF;",
      afterString: '"Ithaca" ?? HANDOFF;',
      conditional: "0 ? HANDOFF : undefined;",
      ifFalse: "if (false) HANDOFF;",
      elseOfTrue: "if (!0) {} else { HANDOFF; }",
      whileFalse: "while (false) HANDOFF;",
      afterReturn: "return; HANDOFF;",
      afterThrow: "throw error; HANDOFF;",
      uncalledArrow: "const later = () => HANDOFF;",
      uncalledFunction: "function later() { HANDOFF; }",
    };
    expect(
      Object.fromEntries(Object.entries(dead).map(([name, handoff]) => [name, sailing(handoff)])),
      "HANDOFFS_THE_CODE_NEVER_RUNS_HAND_NOTHING_ON",
    ).toEqual(Object.fromEntries(Object.keys(dead).map((name) => [name, []])));
    // Part J1's review T12: the real site's handoffs behind a constant that skips them.
    const [path, owner, callee, site] = UNHELD_HANDOFFS[1];
    const text = read(path);
    const call = `retainUnheldWorkerCleanup(error, "${site}", options.label)`;
    expect(
      handoffs(path, text.replaceAll(call, `(false && ${call})`), owner, callee, site),
      "REAL_HANDOFFS_BEHIND_FALSE_HAND_NOTHING_ON",
    ).toEqual([]);
  });
  /**
   * #5612 item 90 (part L1's review F3): the pin reads which handoffs run.
   * One inside a function called where it is written runs, as one after an
   * `if` only one of whose branches leaves does; one after a statement that
   * leaves its block, however deep in it, does not; nor does one inside an
   * uncalled function around its catch clause or the exit handler's
   * registration. A launch imported under an alias anchors its catch clause.
   */
  test("the agent launch pin accepts a handoff inside a function called where it is written", () => {
    const cases = {
      oneBranchLeaves: bothAnchors("if (aborted) { return; } HANDOFF;"),
      labelledBlockLeft: bothAnchors("ithaca: { break ithaca; } HANDOFF;"),
      arrowCalledInPlace: bothAnchors("(() => HANDOFF)();"),
      functionCalledInPlace: bothAnchors("(function () { HANDOFF; })();"),
      asyncCalledInPlace: bothAnchors("void (async () => { HANDOFF; })();"),
      registeredInPlace: [
        ...launchCatch("HANDOFF;"),
        "  (() => worker.exited.catch((error: unknown) => {",
        "    HANDOFF;",
        "  }))();",
      ],
    };
    expect(handingOn(cases), "HANDOFFS_IN_A_FUNCTION_CALLED_IN_PLACE_HAND_ON").toEqual(
      everyOne(cases, ["exit", "launch"]),
    );
  });
  test("the agent launch pin rejects a handoff after a statement that leaves its block however nested", () => {
    const cases = {
      afterNestedThrow: bothAnchors("{ throw error; } HANDOFF;"),
      afterDeeperReturn: bothAnchors("{ { return; } } HANDOFF;"),
      afterBothBranchesLeave: bothAnchors(
        "if (aborted) { return; } else { throw error; } HANDOFF;",
      ),
      afterTakenBranchLeaves: bothAnchors("if (!0) { return; } HANDOFF;"),
    };
    expect(handingOn(cases), "HANDOFFS_AFTER_A_NESTED_EXIT_HAND_NOTHING_ON").toEqual(
      everyOne(cases, []),
    );
  });
  test("the agent launch pin rejects a handoff inside an uncalled function around its catch clause or exit registration", () => {
    expect(
      {
        exitRegisteredInUncalled: voyage([
          ...launchCatch("HANDOFF;"),
          "  const later = () => worker.exited.catch((error: unknown) => {",
          "    HANDOFF;",
          "  });",
        ]),
        launchCaughtInUncalled: voyage([
          "  const later = async () => {",
          ...launchCatch("HANDOFF;").map((line) => `  ${line}`),
          "  };",
          ...exitHandler("HANDOFF;"),
        ]),
        bothInUncalled: voyage(["  function later() {", ...bothAnchors("HANDOFF;"), "  }"]),
      },
      "HANDOFFS_INSIDE_AN_UNCALLED_FUNCTION_AROUND_THEIR_ANCHOR_HAND_NOTHING_ON",
    ).toEqual({
      exitRegisteredInUncalled: ["launch"],
      launchCaughtInUncalled: ["exit"],
      bothInUncalled: [],
    });
  });
  test("the agent launch pin anchors a handoff after a launch imported under an alias", () => {
    const barrel = {
      path: "packages/ui-server/src/brain/ithaca-harbour.ts",
      text: 'export { launchAgentWorkerAsync as sailAway } from "@schlessera/brain-host-runtime/internal";\n',
    };
    expect(
      {
        importAlias: voyage(
          bothAnchors("HANDOFF;"),
          'import { launchAgentWorkerAsync as sail } from "@schlessera/brain-host-runtime/internal";',
          "sail",
        ),
        barrelAlias: voyage(
          bothAnchors("HANDOFF;"),
          'import { sailAway } from "./ithaca-harbour.js";',
          "sailAway",
          launchNames([barrel]),
        ),
        namespaced: voyage(
          bothAnchors("HANDOFF;"),
          'import * as runtime from "@schlessera/brain-host-runtime/internal";',
          "runtime.launchAgentWorkerAsync",
        ),
      },
      "HANDOFFS_AFTER_AN_ALIASED_LAUNCH_HAND_ON",
    ).toEqual({
      importAlias: ["exit", "launch"],
      barrelAlias: ["exit", "launch"],
      namespaced: ["exit", "launch"],
    });
    expect(
      voyage(bothAnchors("HANDOFF;"), DIRECT_LAUNCH, "setSail"),
      "A_TRY_THAT_LAUNCHES_NOTHING_ANCHORS_NO_LAUNCH_CONTROL",
    ).toEqual(["exit"]);
  });
});
