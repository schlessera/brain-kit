/** Positive evidence for a no-install timing checkout. Bun parses the trusted
 * default branch without executing it. Relative imports and workspace
 * manifests can prove an overlap, never that two closures are disjoint. */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { discoverTests, TEST_ROOTS } from "../test-shards";
import { independentCandidates, workspaceImpact, workspaces } from "../ci-workspaces";
import { unitImportOwners } from "../lib/unit-import-owners";

export function collisionInputs(root: string) {
  root = realpathSync(root);
  const packages = workspaces(root);
  const tests = discoverTests(root, TEST_ROOTS);
  const reverse = new Map<string, Set<string>>();
  const files = new Set(tests);
  const ts = new Bun.Transpiler({ loader: "ts" }),
    tsx = new Bun.Transpiler({ loader: "tsx" });
  for (const path of files) {
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const source = join(root, path);
    try {
      const imports = (path.endsWith("x") ? tsx : ts).scan(readFileSync(source)).imports;
      for (const entry of imports) {
        if (!entry.path.startsWith(".")) continue;
        try {
          const target = relative(root, realpathSync(Bun.resolveSync(entry.path, dirname(source))));
          if (target.startsWith("..") || target.includes("node_modules/")) continue;
          files.add(target);
          if (!reverse.has(target)) reverse.set(target, new Set());
          reverse.get(target)!.add(path);
        } catch {
          /* No evidence from an unresolved import. */
        }
      }
    } catch {
      /* Other files can still prove an overlap. */
    }
  }
  return (changed: string[]) => {
    // A standalone test may take the planner's independent-test shortcut,
    // so only its own workspace is certain without the full compiler.
    const impact = workspaceImpact(changed, packages);
    const candidates = independentCandidates(changed);
    const affected = candidates
      ? candidates.filter((p) => p.startsWith("packages/")).map((p) => p.split("/")[1]!)
      : impact.affected;
    return {
      changed,
      owners: new Set(unitImportOwners({ tests, reverse, directoryReverse: new Map() }, changed)),
      affected: new Set(affected),
      global: !candidates && impact.global,
      categories: new Set<string>(),
      limited: true,
    };
  };
}
