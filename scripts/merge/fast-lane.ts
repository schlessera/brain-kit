/**
 * Lane admission and independent review share the four core packages (#5037).
 * review-receipt.ts calls touchesCorePackages for changed paths only.
 * land.ts calls mergeLane to follow affected package tests too.
 * See docs/decisions/fast-lane-unit-closure.md for the two rules.
 *
 *   gh pr diff <pr> --name-only | bun scripts/merge/fast-lane.ts
 *
 * corePaths lists direct touches and can be empty for a full-lane PR.
 */
import { planUnitChecks, TreeView, workspaces } from "../ci-plan";
import { discoverUnitImports, unitImportOwners } from "../unit-test-consumers";

export const CORE_PACKAGES = ["ui-react", "ui-kit", "ui-server", "core"] as const;

export function isCorePackagePath(path: string): boolean {
  return CORE_PACKAGES.some((name) => path.startsWith(`packages/${name}/`));
}

/** The independent-review boundary stays path-based. */
export function touchesCorePackages(paths: readonly string[]): boolean {
  return paths.some(isCorePackagePath);
}

export function mergeLane(paths: readonly string[], root: string): "fast" | "full" {
  if (touchesCorePackages(paths)) return "full";
  // A root change would make the whole plan global, even alongside an isolated package.
  const inputs = paths.filter((path) => path.startsWith("packages/"));
  if (!inputs.length) return "fast";
  const view = new TreeView(root);
  const graph = discoverUnitImports(root, undefined, view);
  const plan = planUnitChecks(inputs, workspaces(root), root, graph, view);
  if (plan.global || touchesCorePackages(plan.tests)) return "full";
  if (!plan.local.fullTests) return "fast";
  // Keep the affected workspace floor (including source-text readers). As in
  // collisions.ts, count runnable owners reached from these inputs, including
  // through shared helpers. Universal fallback tests run on every package
  // change and alone say nothing about which inputs a core test consumes.
  if (graph.declarationErrors.length || CORE_PACKAGES.some((dir) => plan.affected.includes(dir)))
    return "full";
  return touchesCorePackages(unitImportOwners(graph, inputs)) ? "full" : "fast";
}

if (import.meta.main) {
  const paths = (await Bun.stdin.text())
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!paths.length) {
    console.error(
      "usage: gh pr diff <pr> --name-only | bun scripts/merge/fast-lane.ts (no changed paths were read)",
    );
    process.exit(2);
  }
  const corePaths = paths.filter(isCorePackagePath);
  console.log(
    JSON.stringify({ lane: mergeLane(paths, process.cwd()), paths: paths.length, corePaths }),
  );
}
