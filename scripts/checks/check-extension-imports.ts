// Extension packages (`packages/module-*`, `packages/ui-backend-*`) use other
// packages through their public entries only (#1400). First-party extensions
// then prove the same entries a third party gets, instead of bypassing them.
//
// Any string literal in their source that names a private entry
// (`@schlessera/<package>/internal` or `/internal/*`) fails. Reading literals,
// not import statements, covers every way to load or name a module: static,
// type-only and dynamic imports, re-exports, import types and `require`.
//
// One exception: the `./internal/*` entries `@schlessera/brain-common` lists in
// its own `exports`. That package is shared infrastructure for all of brain-kit,
// and those entries carry no compatibility promise. See
// docs/decisions/extension-import-gate.md.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { parseShallow, treeFiles } from "../lib/source";

const COMMON = "@schlessera/brain-common";
const PRIVATE_ENTRY = /^@schlessera\/[^/]+\/internal(?:\/.*)?$/;
/** Both extension families; each must have files, or its glob checked nothing. */
const FAMILIES = ["packages/module-*", "packages/ui-backend-*"];
const EXTENSION = /^packages\/(?:module-[^/]+|ui-backend-[^/]+)\/src\//;

/** The private entries an extension may use: what brain-common's manifest exports under `./internal/`. */
export function sharedEntries(commonManifest: string): ReadonlySet<string> {
  const { exports = {} } = JSON.parse(commonManifest) as { exports?: Record<string, unknown> };
  return new Set(
    Object.keys(exports)
      .filter((key) => key.startsWith("./internal/"))
      .map((key) => COMMON + key.slice(1)),
  );
}

/** Findings for one file; `file` is repo-relative. */
export function checkExtensionImports(
  source: string,
  file: string,
  shared: ReadonlySet<string>,
): string[] {
  if (!EXTENSION.test(file)) return [];
  if (!source.includes("/internal") && !source.includes("\\")) return [];
  const tree = parseShallow(file, source, ts.ScriptKind.TSX);
  const findings: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) && PRIVATE_ENTRY.test(node.text) && !shared.has(node.text)) {
      const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
      findings.push(
        `${file}:${line + 1}: ${node.text} — an extension uses public entries only; export the helper from its owning package, or move it into the extension if nothing else uses it (docs/decisions/extension-import-gate.md)`,
      );
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return findings;
}

/** The gate as `bun run lint` runs it: prints its findings, returns its exit code. */
export function lintGate(root: string): number {
  const manifest = resolve(root, "packages/common/package.json");
  if (!existsSync(manifest)) {
    console.error(
      "extension-imports: packages/common/package.json is missing; the gate checked nothing",
    );
    return 1;
  }
  const shared = sharedEntries(readFileSync(manifest, "utf8"));
  const findings: string[] = [];
  let checked = 0;
  for (const family of FAMILIES) {
    const files = treeFiles(root, `${family}/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}`);
    if (files.length === 0) {
      console.error(`extension-imports: no files under ${family}/src; the gate checked nothing`);
      return 1;
    }
    checked += files.length;
    for (const file of files)
      findings.push(
        ...checkExtensionImports(readFileSync(resolve(root, file), "utf8"), file, shared),
      );
  }
  if (findings.length) {
    console.error(findings.join("\n"));
    return 1;
  }
  console.log(
    `extension-imports: ${checked} module and backend source files use public entries only`,
  );
  return 0;
}

if (import.meta.main) process.exit(lintGate(resolve(process.argv[2] ?? ".")));
