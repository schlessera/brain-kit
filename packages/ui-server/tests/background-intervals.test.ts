/**
 * Every interval this package starts is unref'd (#5263).
 *
 * An interval is background work: a keepalive, a heartbeat, a revocation
 * poll. A referenced one keeps the process alive after everything else has
 * finished, so a closed test app, a cron runner or a server whose shutdown
 * misses one clear never exits. `.unref?.()` makes the handle stop counting
 * towards that without changing when it fires.
 *
 * AST-based: each `setInterval(...)` call, bare or through an object such as
 * an injected `timers.setInterval(...)`, must have its handle's `.unref` call
 * in the next statement of the same block, optionally guarded by a check
 * for timer support. A call whose handle has no name (a timer
 * factory that returns it) is exempt only with the reason its caller unrefs.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join, relative, resolve } from "path";
import ts from "typescript";

const SRC = resolve(import.meta.dir, "../src");
/** File → why its unnamed interval handle is unref'd elsewhere. */
const EXEMPT: Record<string, string> = {
  "inbox/runtime.ts": "the injected timer factory returns the handle; arm() unrefs it",
};

const isIntervalCall = (node: ts.CallExpression) =>
  ts.isIdentifier(node.expression)
    ? node.expression.text === "setInterval"
    : ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "setInterval";

/** Pair one creation with its own release. A later assignment or another
 * branch can reuse the same handle spelling, even for a property. */
function releasesNext(creation: ts.Node, handle: string, source: ts.SourceFile): boolean {
  const owner = creation.parent;
  const statement =
    ts.isVariableDeclarationList(owner) && owner.declarations.length === 1 ? owner.parent : owner;
  if (!ts.isVariableStatement(statement) && !ts.isExpressionStatement(statement)) return false;
  const block = statement.parent;
  if (!ts.isBlock(block) && !ts.isSourceFile(block)) return false;
  const next = block.statements[block.statements.indexOf(statement) + 1];
  if (!next) return false;
  let release: ts.Statement = next;
  if (ts.isIfStatement(next)) {
    // Numeric timer handles have no unref method.
    const guard = next.expression.getText(source);
    if (guard !== `typeof ${handle} === "object" && "unref" in ${handle}`) return false;
    release = next.thenStatement;
  }
  if (!ts.isExpressionStatement(release) || !ts.isCallExpression(release.expression)) return false;
  const method = release.expression.expression;
  return (
    ts.isPropertyAccessExpression(method) &&
    method.name.text === "unref" &&
    method.expression.getText(source) === handle
  );
}

function intervalHandles(file: string, text: string) {
  // Keep spaced, generic and escaped spellings on the AST path.
  if (!text.includes("setInterval") && !text.includes("\\u")) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
  const found: { line: number; handle: string | null; released: boolean; factory: boolean }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && isIntervalCall(node)) {
      let outer: ts.Node = node;
      while (ts.isAsExpression(outer.parent) || ts.isParenthesizedExpression(outer.parent))
        outer = outer.parent;
      const parent = outer.parent;
      const handle =
        ts.isVariableDeclaration(parent) && parent.initializer === outer
          ? parent.name.getText(source)
          : ts.isBinaryExpression(parent) &&
              parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              parent.right === outer
            ? parent.left.getText(source)
            : null;
      found.push({
        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        handle,
        released: handle !== null && releasesNext(parent, handle, source),
        factory:
          ts.isArrowFunction(parent) &&
          parent.body === outer &&
          ts.isPropertyAssignment(parent.parent) &&
          parent.parent.name.getText(source) === "setInterval",
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** `file:line` of each interval that is not unref'd. */
function referencedIntervals(
  file: string,
  handles: ReturnType<typeof intervalHandles>,
  exempt: boolean,
): string[] {
  return handles
    .filter(({ released, factory }) => !released && !(exempt && factory))
    .map(({ line, handle }) => `${file}:${line} (${handle ?? "unnamed handle"})`);
}

describe("background intervals", () => {
  test("the detector flags a referenced interval and accepts an unref'd one", () => {
    const fixture = `
      const kept = setInterval(() => {}, 100);
      let poll: ReturnType<typeof setInterval> | undefined;
      poll = setInterval(() => {}, 100) as ReturnType<typeof setInterval>;
      const released = setInterval(() => {}, 100);
      released.unref?.();
      const timers = { setInterval: () => setInterval(() => {}, 100) };
      function watch() { const timer = setInterval(() => {}, 100); timer.unref?.(); }
      function poll() { const timer = setInterval(() => {}, 100); }
      const injected = timers.setInterval(() => {}, 100);
      const owned = globalThis.setInterval(() => {}, 100);
      owned.unref();
      const spaced = setInterval /* comment */ (() => {}, 100);
      // spaced.unref();
      function other() { spaced.unref(); }
      if (ready) { const timer = setInterval(tick, 100); timer.unref(); }
      else { const timer = setInterval(tick, 100); /* timer.unref(); */ }
      poll = setInterval(tick, 100); poll.unref();
      poll = setInterval(tick, 100); // poll.unref();
      if (ready) { const state = {}; state.timer = setInterval(tick, 100); state.timer.unref(); }
      else { const state = {}; state.timer = setInterval(tick, 100); /* state.timer.unref(); */ }
      poll = setInterval(tick, 100), poll = setInterval(tick, 100); poll.unref();
      setInterval(tick, 100);
    `;
    const handles = intervalHandles("f.ts", fixture);
    expect(referencedIntervals("f.ts", handles, false)).toEqual([
      "f.ts:2 (kept)",
      "f.ts:4 (poll)",
      "f.ts:7 (unnamed handle)",
      "f.ts:9 (timer)",
      "f.ts:10 (injected)",
      "f.ts:13 (spaced)",
      "f.ts:17 (timer)",
      "f.ts:19 (poll)",
      "f.ts:21 (state.timer)",
      "f.ts:22 (poll)",
      "f.ts:22 (poll)",
      "f.ts:23 (unnamed handle)",
    ]);
    expect(referencedIntervals("f.ts", handles, true)).toEqual([
      "f.ts:2 (kept)",
      "f.ts:4 (poll)",
      "f.ts:9 (timer)",
      "f.ts:10 (injected)",
      "f.ts:13 (spaced)",
      "f.ts:17 (timer)",
      "f.ts:19 (poll)",
      "f.ts:21 (state.timer)",
      "f.ts:22 (poll)",
      "f.ts:22 (poll)",
      "f.ts:23 (unnamed handle)",
    ]);
  });

  test("no interval in src keeps the process alive", () => {
    const offenders: string[] = [];
    let intervals = 0;
    for (const path of new Bun.Glob("**/*.ts").scanSync(SRC)) {
      const file = join(SRC, path),
        text = readFileSync(file, "utf8");
      const name = relative(SRC, file);
      const handles = intervalHandles(name, text);
      intervals += handles.length;
      offenders.push(...referencedIntervals(name, handles, name in EXEMPT));
    }
    // A scan that finds nothing proves nothing.
    expect(intervals).toBeGreaterThan(10);
    expect(offenders, "EVERY_BACKGROUND_INTERVAL_IS_UNREFD").toEqual([]);
  });
});
