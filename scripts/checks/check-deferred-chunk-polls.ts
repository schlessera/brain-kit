// Default-timeout waits on a deferred chunk that a browser test or story keeps
// cold (#6552).
//
// Every browser test file preloads the ui-react surfaces that load through
// `eagerLazyChunk` before its first test, and every story loads them before it
// renders, so a wait in those files only waits on drawing. A file that proves
// the product's cold-load path keeps a chunk out of that preload with
// `keepChunkCold(module, { surface })` (packages/ui-react/tests/browser/
// deferred-chunks.ts). There, and only there, a wait can meet a cold chunk:
// Vitest's and Storybook's 1 s defaults are below what a cold chunk can take
// under shard load (#6522, #6534, #6544).
//
// How it decides. In a file that calls `keepChunkCold`, a wait (`expect.poll`,
// `expect.element`, `vi.waitFor`, `waitFor`, `find(All)By*`) with the default
// timeout is refused when:
//
//   1. what it waits on names one of that chunk's declared `surface` strings,
//      read through the file's own helpers: an identifier that names a
//      function, an object literal or an alias declared in the file adds that
//      declaration's text, transitively, by name rather than by scope; and
//   2. it does not come after a call, in the same test, that reaches that
//      chunk's `ready()` (directly or through the file's helpers). A wait
//      outside any test callback has no such call before it.
//
// A wait with an options argument that sets `timeout`, or that passes options
// the gate cannot read (an identifier or a spread), is not the default. A wait
// that names no declared surface is eager UI and is never refused, so files
// without `keepChunkCold` are not read past a text check.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { parse, treeFiles } from "../lib/source";

const SCANNED = [
  "packages/ui-react/tests/browser/**/*.{ts,tsx}",
  "packages/ui-kit/tests/visual/**/*.{ts,tsx}",
  "packages/ui-kit/stories/**/*.{ts,tsx}",
];
const HELPER = "packages/ui-react/tests/browser/deferred-chunks.ts";

interface ColdChunk {
  name: string;
  surfaces: string[];
}

/** The callee as `a.b.c` text, or `undefined` when it is not a plain name or member chain. */
function calleeName(node: ts.Expression): string | undefined {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) {
    const head = calleeName(node.expression);
    return head === undefined ? undefined : `${head}.${node.name.text}`;
  }
  return undefined;
}

/** The arguments of the matchers chained on `call` (`expect.poll(fn).not.toContain("x")` gives `"x"`). */
function matcherArguments(call: ts.CallExpression): ts.Node[] {
  const args: ts.Node[] = [];
  let node: ts.Node = call;
  while (ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node) {
    node = node.parent;
    if (ts.isCallExpression(node.parent) && node.parent.expression === node) {
      node = node.parent;
      args.push(...(node as ts.CallExpression).arguments);
    }
  }
  return args;
}

/** For a wait call: what it waits on (its subject and matcher arguments) and the index of its options argument. */
function waitShape(call: ts.CallExpression): { subject: ts.Node[]; options: number } | undefined {
  const name = calleeName(call.expression);
  if (!name) return undefined;
  const last = name.split(".").pop()!;
  if (name === "expect.poll" || name === "expect.element")
    return { subject: [...call.arguments.slice(0, 1), ...matcherArguments(call)], options: 1 };
  if (name === "vi.waitFor" || name === "waitFor")
    return { subject: call.arguments.slice(0, 1), options: 1 };
  if (/^find(All)?By[A-Z]/.test(last)) return { subject: call.arguments.slice(0, 2), options: 2 };
  return undefined;
}

/** True when the options argument leaves the timeout at its default. */
function defaultTimeout(options: ts.Expression | undefined): boolean {
  if (!options) return true;
  if (!ts.isObjectLiteralExpression(options)) return false;
  return options.properties.every(
    (property) =>
      !ts.isSpreadAssignment(property) &&
      !(property.name && ts.isIdentifier(property.name) && property.name.text === "timeout") &&
      !(property.name && ts.isStringLiteral(property.name) && property.name.text === "timeout"),
  );
}

const isTestCall = (node: ts.Node): node is ts.CallExpression => {
  if (!ts.isCallExpression(node)) return false;
  const name = calleeName(node.expression);
  return name !== undefined && /^(test|it)(\.\w+)*$/.test(name);
};

/** Findings for one file; `file` is repo-relative. */
export function checkDeferredChunkPolls(text: string, file: string): string[] {
  if (!text.includes("keepChunkCold(") || file === HELPER) return [];
  const source = parse(file, text, ts.ScriptKind.TSX);
  const findings: string[] = [];
  const at = (node: ts.Node) =>
    `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;

  const cold: ColdChunk[] = [];
  const declarations = new Map<string, ts.Node[]>();
  const waits: { call: ts.CallExpression; subject: ts.Node[] }[] = [];

  const declare = (name: string, node: ts.Node) =>
    declarations.set(name, [...(declarations.get(name) ?? []), node]);

  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name) declare(node.name.text, node);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      let init: ts.Expression = node.initializer;
      while (ts.isAsExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
      if (
        ts.isArrowFunction(init) ||
        ts.isFunctionExpression(init) ||
        ts.isObjectLiteralExpression(init) ||
        ts.isIdentifier(init) ||
        ts.isPropertyAccessExpression(init) ||
        ts.isElementAccessExpression(init)
      )
        declare(node.name.text, init);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === "keepChunkCold") {
        const holder = node.parent;
        const opts = node.arguments[1];
        const surface =
          opts && ts.isObjectLiteralExpression(opts)
            ? opts.properties.find(
                (p): p is ts.PropertyAssignment =>
                  ts.isPropertyAssignment(p) &&
                  ts.isIdentifier(p.name) &&
                  p.name.text === "surface",
              )?.initializer
            : undefined;
        const surfaces =
          surface && ts.isArrayLiteralExpression(surface)
            ? surface.elements.filter(ts.isStringLiteralLike).map((e) => e.text)
            : [];
        if (
          !ts.isVariableDeclaration(holder) ||
          !ts.isIdentifier(holder.name) ||
          !surface ||
          !ts.isArrayLiteralExpression(surface) ||
          surfaces.length === 0 ||
          surfaces.length !== surface.elements.length
        )
          findings.push(
            `${at(node)}: keepChunkCold must be assigned to a const and list its surface as string literals, so this gate can read which waits are on the held chunk`,
          );
        else cold.push({ name: holder.name.text, surfaces });
      }
    }
    if (ts.isCallExpression(node)) {
      const shape = waitShape(node);
      if (shape && defaultTimeout(node.arguments[shape.options]))
        waits.push({ call: node, subject: shape.subject });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (cold.length === 0) return findings;

  /** The node's text plus the text of every same-file declaration it names, transitively. */
  function expanded(nodes: readonly ts.Node[]): string {
    const seen = new Set<ts.Node>();
    const parts: string[] = [];
    const add = (node: ts.Node) => {
      if (seen.has(node)) return;
      seen.add(node);
      parts.push(node.getText(source));
      const walk = (child: ts.Node) => {
        if (ts.isIdentifier(child))
          for (const decl of declarations.get(child.text) ?? []) add(decl);
        ts.forEachChild(child, walk);
      };
      walk(node);
    };
    nodes.forEach(add);
    return parts.join("\n");
  }

  for (const { call, subject } of waits) {
    const waitedOn = expanded(subject);
    const held = cold.filter((chunk) => chunk.surfaces.some((s) => waitedOn.includes(s)));
    if (held.length === 0) continue;
    let owner: ts.Node | undefined = call.parent;
    while (owner && !isTestCall(owner)) owner = owner.parent;
    const body = owner && (owner as ts.CallExpression).arguments.find(ts.isFunctionLike);
    const before: ts.Node[] = [];
    if (body) {
      const collect = (node: ts.Node) => {
        if (node.getEnd() <= call.getStart(source) && ts.isCallExpression(node)) before.push(node);
        else if (node.getStart(source) < call.getStart(source)) ts.forEachChild(node, collect);
      };
      ts.forEachChild(body, collect);
    }
    const reached = expanded(before);
    for (const chunk of held) {
      if (new RegExp(`\\b${chunk.name}\\.ready\\(`).test(reached)) continue;
      findings.push(
        `${at(call)}: this wait uses the 1 s default on ${chunk.name}'s held chunk; await ${chunk.name}.ready() earlier in the test (the chunk's own promise), not a longer timer`,
      );
    }
  }
  return findings;
}

/** The gate as `bun run lint` runs it: prints its findings, returns its exit code. */
export function lintGate(root: string): number {
  const files = treeFiles(root, SCANNED);
  if (files.length === 0) {
    console.error("deferred-chunk-polls: no browser test or story files; the gate checked nothing");
    return 1;
  }
  const findings: string[] = [];
  let held = 0;
  for (const file of files) {
    const text = readFileSync(resolve(root, file), "utf8");
    if (text.includes("keepChunkCold(") && file !== HELPER) held++;
    findings.push(...checkDeferredChunkPolls(text, file));
  }
  if (findings.length) {
    console.error(findings.join("\n"));
    return 1;
  }
  console.log(
    `deferred-chunk-polls: ${files.length} browser test and story files, ${held} keeping a chunk cold`,
  );
  return 0;
}

if (import.meta.main) process.exit(lintGate(resolve(process.argv[2] ?? ".")));
