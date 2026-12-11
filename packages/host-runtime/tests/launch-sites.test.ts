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
/** Calls, not declarations or comments. */
const calls = (name: string) =>
  sources.flatMap((path) =>
    read(path)
      .split("\n")
      .flatMap((line, index) =>
        new RegExp(`(?<![\\w.])${name}\\(`).test(line) &&
        !/^\s*(\/\/|\*)/.test(line) &&
        !new RegExp(`function\\*?\\s+${name}\\(`).test(line)
          ? [`${path}:${enclosing(path, index)}`]
          : [],
      ),
  );
/** The nearest enclosing named function of a line. */
function enclosing(path: string, line: number): string {
  const lines = read(path).split("\n");
  for (let at = line; at >= 0; at--) {
    const match = /^(?:export )?(?:async )?function\*? ?(\w+)\(/.exec(lines[at]!);
    if (match) return match[1]!;
  }
  return "<module>";
}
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
/** The top-level declaration a node lies in, by name, as `enclosing` names a line's. */
function topLevel(node: ts.Node): string {
  let at = node;
  while (!ts.isSourceFile(at.parent)) at = at.parent;
  if ((ts.isFunctionDeclaration(at) || ts.isClassDeclaration(at)) && at.name) return at.name.text;
  const declared = ts.isVariableStatement(at) ? at.declarationList.declarations[0] : undefined;
  return declared && ts.isIdentifier(declared.name) ? declared.name.text : "<module>";
}
/**
 * Each place in `file`'s code that names one of `names`, by its top-level
 * declaration (#5612 item 82): a call, whatever its spacing or line breaks,
 * one through an import alias, a namespace or a computed member, and a
 * reference that hands the function on. An import or export clause only
 * names a binding, and a type only describes one; comments and strings are
 * not code.
 */
function references(file: ts.SourceFile, names: ReadonlySet<string>): ts.Node[] {
  const watched = new Set(names);
  const imports = (node: ts.Node): void => {
    if (ts.isImportSpecifier(node) && names.has((node.propertyName ?? node.name).text))
      watched.add(node.name.text);
    ts.forEachChild(node, imports);
  };
  imports(file);
  const found: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isTypeNode(node)) return;
    if (
      (ts.isIdentifier(node) && watched.has(node.text)) ||
      (ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        watched.has(node.argumentExpression.text))
    )
      found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}
/**
 * Every code reference to an agent launch outside the launcher, as
 * `path:top-level declaration`. Only a file whose text names a launch can
 * reference one, an alias's import, a namespace's member and a computed
 * member's string included, so no other file is parsed.
 */
const agentLaunchCallers = (files: readonly { path: string; text: string }[]) =>
  [
    ...new Set(
      files
        .filter(({ path, text }) => path !== LAUNCHER && text.includes("launchAgentWorker"))
        .flatMap(({ path, text }) =>
          references(parse(path, text), AGENT_LAUNCHES).map((node) => `${path}:${topLevel(node)}`),
        ),
    ),
  ].sort();
/** A call, as code, of `callee` whose arguments include the string `site`, where one is given. */
const isHandoff = (node: ts.Node, callee: string, site?: string): node is ts.CallExpression =>
  ts.isCallExpression(node) &&
  ts.isIdentifier(node.expression) &&
  node.expression.text === callee &&
  (site === undefined ||
    node.arguments.some((argument) => ts.isStringLiteralLike(argument) && argument.text === site));
/**
 * Where, in `owner`, the code hands an unconfirmed end's close on with a
 * call of `callee`: `launch`, inside the catch clause of a try that launches
 * an agent worker; `exit`, inside a rejection handler of its worker's
 * `exited` (`.catch(handler)` or `.then(_, handler)`).
 */
function handoffs(path: string, text: string, owner: string, callee: string, site?: string) {
  const file = parse(path, text),
    seen = new Set<"launch" | "exit">();
  const visit = (node: ts.Node): void => {
    if (isHandoff(node, callee, site) && topLevel(node) === owner)
      for (let at: ts.Node = node; !ts.isSourceFile(at); at = at.parent) {
        const parent = at.parent;
        if (
          ts.isCatchClause(at) &&
          ts.isTryStatement(parent) &&
          references(parse(path, parent.tryBlock.getText(file)), AGENT_LAUNCHES).length
        )
          seen.add("launch");
        if (
          (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) &&
          ts.isCallExpression(parent) &&
          ts.isPropertyAccessExpression(parent.expression) &&
          ts.isPropertyAccessExpression(parent.expression.expression) &&
          parent.expression.expression.name.text === "exited" &&
          ((parent.expression.name.text === "catch" && parent.arguments[0] === at) ||
            (parent.expression.name.text === "then" && parent.arguments[1] === at))
        )
          seen.add("exit");
      }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...seen].sort();
}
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
    expect(calls("workerCommand"), "WORKER_COMMAND_CALLERS").toEqual([
      "packages/host-runtime/src/server/worker-launcher.ts:workerBootstrap",
    ]);
    expect(calls("workerBootstrap"), "WORKER_BOOTSTRAP_CALLERS").toEqual([
      // L3: synchronous maintenance on spawnSync, not qualified; it walks (#4301 path O5, #5026).
      "packages/host-runtime/src/server/maintenance-worker.ts:runMaintenanceWorkerSteps",
      "packages/host-runtime/src/server/worker-launcher.ts:spawnQualifiedSteps",
      "packages/host-runtime/src/server/worker-launcher.ts:launchAgentWorkerSteps",
      "packages/host-runtime/src/server/worker-launcher.ts:probeWorkerHostSteps",
    ]);
    expect(
      calls("spawnQualifiedSteps")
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
    for (const [path, owner, callee, site] of UNHELD_HANDOFFS)
      expect(
        handoffs(path, read(path), owner, callee, site),
        `${path}_HANDS_ITS_LAUNCH_AND_EXIT_REFUSALS_ON`,
      ).toEqual(["exit", "launch"]);
  });
  /**
   * #5612 item 82 (part G1's review Q6, T12): the pin reads code, not text.
   * A caller it was not told of fails it however the call is written, and a
   * handoff that is only text does not count as one.
   */
  test("the agent launch pin finds a call however it is written, and no handoff that is only text", () => {
    const files = sources.map((path) => ({ path, text: read(path) }));
    const ithaca = "packages/ui-server/src/brain/ithaca.ts";
    const added = (body: string, imported = "launchAgentWorkerAsync") =>
      agentLaunchCallers([
        ...files,
        {
          path: ithaca,
          text: `import { ${imported} } from "@schlessera/brain-host-runtime/internal";\nimport * as runtime from "@schlessera/brain-host-runtime/internal";\nexport async function sailHome(input: never) {\n  ${body}\n}\n`,
        },
      ]).filter((site) => site.startsWith(ithaca));
    expect(
      {
        plain: added("return launchAgentWorkerAsync(input);"),
        spaced: added("return launchAgentWorkerAsync (input);"),
        broken: added("return launchAgentWorkerAsync\n    (input);"),
        aliased: added("return sail(input);", "launchAgentWorkerAsync as sail"),
        namespaced: added("return runtime.launchAgentWorkerAsync(input);"),
        computed: added('return runtime["launchAgentWorkerAsync"](input);'),
        handedOn: added("const sail = launchAgentWorkerAsync;\n  return sail(input);"),
      },
      "UNCLASSIFIED_CALLERS_FOUND_HOWEVER_WRITTEN",
    ).toEqual({
      plain: [`${ithaca}:sailHome`],
      spaced: [`${ithaca}:sailHome`],
      broken: [`${ithaca}:sailHome`],
      aliased: [`${ithaca}:sailHome`],
      namespaced: [`${ithaca}:sailHome`],
      computed: [`${ithaca}:sailHome`],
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
});
