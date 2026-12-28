/** The manifest part of CI selection is also available on no-install measurement checkouts. */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { TOOLING_ROOT } from "./test-shards";

export interface Workspace {
  dir: string;
  name: string;
  dependencies: string[];
  files: string[];
}

export function workspaces(root: string): Workspace[] {
  return readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && existsSync(join(root, "packages", entry.name, "package.json")),
    )
    .map((entry) => {
      const manifest = JSON.parse(
        readFileSync(join(root, "packages", entry.name, "package.json"), "utf8"),
      );
      return {
        dir: entry.name,
        name: manifest.name,
        dependencies: Object.keys({
          ...manifest.dependencies,
          ...manifest.devDependencies,
          ...manifest.peerDependencies,
          ...manifest.optionalDependencies,
        }),
        files: manifest.files ?? [],
      };
    });
}

/** Reverse dependency closure includes peers, optional deps and test/dev deps. */
export function affectedWorkspaces(
  changed: readonly string[],
  packages: readonly Workspace[],
): string[] {
  const selected = new Set(changed);
  let expanded = true;
  while (expanded) {
    expanded = false;
    const names = new Set(packages.filter((p) => selected.has(p.dir)).map((p) => p.name));
    for (const pkg of packages) {
      if (!selected.has(pkg.dir) && pkg.dependencies.some((name) => names.has(name))) {
        selected.add(pkg.dir);
        expanded = true;
      }
    }
  }
  return [...selected].sort();
}

export const packageProse = (path: string) =>
  /\.(md|mdx|txt)$/.test(path) ||
  path.startsWith(".changeset/") ||
  path.startsWith("docs/") ||
  path.startsWith(".github/ISSUE_TEMPLATE/") ||
  path === "LICENSE";

export function workspaceImpact(changed: readonly string[], packages: readonly Workspace[]) {
  const dirs = new Set(packages.map((p) => p.dir));
  const packagePaths = changed.filter((path) => path.startsWith("packages/"));
  const direct = packagePaths.map((path) => path.split("/")[1]!);
  // Unknown roots fail open to checking, not to skipping. Prose and changeset
  // entries retain their file-reading invariants without buying heavy proof.
  const rootChange = changed.some((path) => /^(?:scripts|tests|experiments|website)\//.test(path));
  const global =
    rootChange ||
    changed.some(
      (path) =>
        path.startsWith(".github/workflows/") ||
        path === "bun.lock" ||
        path === "package.json" ||
        path === ".changeset/config.json" ||
        (!path.startsWith("packages/") &&
          !path.startsWith("template/") &&
          !path.startsWith("api-report/") &&
          !packageProse(path)),
    ) ||
    direct.some((dir) => !dirs.has(dir));
  const affected = global ? [...dirs].sort() : affectedWorkspaces(direct, packages);
  return { packagePaths, rootChange, global, affected };
}

/** Inputs that still need compiler and reference checks for the independent-test shortcut. */
export function independentCandidates(changed: readonly string[]) {
  const prose = (path: string) => /\.(md|mdx|txt)$/.test(path) || path === "LICENSE";
  const candidates = changed.filter(
    (path) =>
      !prose(path) ||
      path.startsWith("tests/") ||
      path.startsWith(`${TOOLING_ROOT}/`) ||
      /^packages\/[^/]+\/(src|fixtures|tests|skills|migrations|assets)\//.test(path),
  );
  if (
    !candidates.length ||
    candidates.some(
      (path) =>
        !(/^(?:packages\/[^/]+\/|tests\/)/.test(path) || path.startsWith(`${TOOLING_ROOT}/`)) ||
        path
          .split("/")
          .slice(0, -1)
          .some((part) => part.startsWith(".") || part.toLowerCase() === "node_modules") ||
        !/(?:\.test|\.spec|_test|_spec)\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path),
    )
  )
    return undefined;
  return candidates;
}
