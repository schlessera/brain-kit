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
    const callers = [
      ...calls("launchAgentWorker"),
      ...calls("launchAgentWorkerAsync"),
      ...calls("launchAgentWorkerSteps"),
    ].filter((site) => !site.startsWith("packages/host-runtime/src/server/worker-launcher.ts:"));
    expect([...new Set(callers)].sort(), "AGENT_LAUNCH_CALLERS_CLASSIFIED").toEqual(
      [
        // Hold handles.
        "packages/ui-backend-claude/src/brain-tool-forwarder.ts:startBrainToolWorker",
        "packages/ui-backend-claude/src/worker-spawn.ts:createWorkerSpawn",
        "packages/ui-backend-pi/src/worker-launch.ts:launchPiWorker",
        // Hold none: each hands an unconfirmed launch's and exit's close on.
        "packages/host-runtime/src/server/maintenance-worker.ts:launchMaintenanceWorkerSteps",
        "packages/ui-server/src/brain/private-index.ts:runMaskedBrainCli",
        "packages/ui-server/src/brain/turn-data-tree.ts:runOnTree",
      ].sort(),
    );
    // Each names its site to the host's recorder (#5612 G1 review F4).
    const unheld = (site: string) => [
      `if (!retainUnheldWorkerCleanup(error, "${site}", options.label))`,
      `void worker.exited.catch((error: unknown) =>\n    retainUnheldWorkerCleanup(error, "${site}", options.label),`,
    ];
    for (const [path, hands] of [
      [
        "packages/host-runtime/src/server/maintenance-worker.ts",
        ["retainUnconfirmed(error, async () => {", "else retainUnconfirmed(error, complete);"],
      ],
      ["packages/ui-server/src/brain/private-index.ts", unheld("masked_brain_cli")],
      ["packages/ui-server/src/brain/turn-data-tree.ts", unheld("turn_data_tree")],
    ] as const)
      expect(
        hands.map((call) => read(path).includes(call)),
        `${path}_HANDS_ITS_LAUNCH_AND_EXIT_REFUSALS_ON`,
      ).toEqual([true, true]);
  });
});
