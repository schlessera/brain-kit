/**
 * What a package's tests, fixtures and stories import from outside it (#2532).
 *
 * `src/` answers to the manifests. Test-time code may also reach another
 * package's files by relative path, which bypasses that package's `exports`;
 * `tests/allowed-test-edges.ts` lists every such import that is accepted.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { moduleSpecifiers } from "./module-specifiers";

export const TEST_DIRECTORIES = ["tests", "fixtures", "stories"] as const;

/**
 * How a pair stands to the production graph (`dependencies`,
 * `optionalDependencies`, `peerDependencies`):
 * - `with`: the importing package reaches the target through it.
 * - `against`: only the target reaches the importing package. Burn these down.
 * - `unrelated`: neither reaches the other.
 * - `shared`: the target is a root directory, not a package.
 */
export type EdgeDirection = "with" | "against" | "unrelated" | "shared";
export interface TestEdgePair {
  direction: EdgeDirection;
  /** Importing file → the files it imports. All paths are repo-relative. */
  imports: Record<string, readonly string[]>;
}
/** Keyed `<importing package> -> <target package or root directory>`. */
export type TestEdgeTable = Record<string, TestEdgePair>;

/** Every script file git knows or would add under a package's test directories. */
export function testFiles(root: string, dir: string): string[] {
  const run = Bun.spawnSync(
    [
      "git",
      "ls-files",
      "-zco",
      "--exclude-standard",
      "--",
      ...TEST_DIRECTORIES.map((name) => `packages/${dir}/${name}`),
    ],
    { cwd: root },
  );
  if (run.exitCode !== 0) throw new Error(`git ls-files failed: ${run.stderr}`);
  return [...new Set(run.stdout.toString().split("\0"))]
    .filter(
      (file) =>
        /\.[cm]?[jt]sx?$/.test(file) && !/\.d\.[cm]?ts$/.test(file) && existsSync(join(root, file)),
    )
    .sort();
}

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

/**
 * The repo-relative file a relative specifier names. A build output keeps the
 * path as written, so the answer does not depend on whether `dist/` is built;
 * so does a specifier that resolves to nothing.
 */
export function resolveRelative(root: string, importer: string, specifier: string): string {
  const written = posix.join(dirname(importer), specifier.replace(/[?#].*$/, ""));
  if (written.includes("/dist/")) return written;
  const js = written.match(/^(.*)\.([cm]?)js(x?)$/);
  const candidates = [
    written,
    ...(js ? [`${js[1]}.${js[2]}ts`, `${js[1]}.tsx`, `${js[1]}.d.${js[2]}ts`] : []),
    ...[".ts", ".tsx", ".mts", ".js", ".mjs", ".jsx", ".d.ts"].map((end) => written + end),
    ...["/index.ts", "/index.tsx", "/index.js"].map((end) => written + end),
  ];
  return candidates.find((path) => isFile(join(root, path))) ?? written;
}

export interface TestImports {
  /** Bare specifiers with the file that uses each. */
  bare: { file: string; specifier: string }[];
  /** Relative imports that leave the package, one per importing and target file. */
  leaving: { file: string; target: string }[];
}

/** Reads what one file imports from outside `packages/<dir>/`. */
export function importsLeaving(
  root: string,
  dir: string,
  file: string,
  text = readFileSync(join(root, file), "utf8"),
): TestImports {
  const bare = new Set<string>();
  const leaving = new Set<string>();
  for (const specifier of moduleSpecifiers(file, text)) {
    if (specifier.startsWith(".")) {
      const target = resolveRelative(root, file, specifier);
      if (!target.startsWith(`packages/${dir}/`)) leaving.add(target);
    } else bare.add(specifier);
  }
  return {
    bare: [...bare].map((specifier) => ({ file, specifier })),
    leaving: [...leaving].map((target) => ({ file, target })),
  };
}

/** `packages/ui-kit/tests/a.ts`, `scripts/lib/b.ts` → `ui-kit -> scripts`. */
export function pairOf(file: string, target: string): string {
  const owner = (path: string) =>
    path.startsWith("packages/") ? path.split("/")[1] : path.split("/")[0];
  return `${owner(file)} -> ${owner(target)}`;
}

/** Imports missing from the table, and table entries no file imports any more. */
export function compareEdges(
  found: readonly { file: string; target: string }[],
  table: TestEdgeTable,
): { unlisted: string[]; stale: string[] } {
  const line = (pair: string, file: string, target: string) => `[${pair}] ${file} -> ${target}`;
  const actual = new Set(found.map(({ file, target }) => line(pairOf(file, target), file, target)));
  const listed = new Set(
    Object.entries(table).flatMap(([pair, { imports }]) =>
      Object.entries(imports).flatMap(([file, targets]) =>
        targets.map((target) => line(pair, file, target)),
      ),
    ),
  );
  return {
    unlisted: [...actual].filter((edge) => !listed.has(edge)).sort(),
    stale: [...listed].filter((edge) => !actual.has(edge)).sort(),
  };
}
