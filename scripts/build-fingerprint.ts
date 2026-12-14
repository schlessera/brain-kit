/**
 * Build fingerprints: when a repeat `bun run build` may skip a package
 * (maintainer ruling on #5257, docs/decisions/incremental-build.md).
 *
 * After a package builds, the builder records a fingerprint beside its build
 * info. A later build skips the package only while the recorded fingerprint
 * equals one computed afresh from:
 *
 * - inputs: every file under the package's `src/`, its `package.json`, its
 *   build config and every config that config extends (read through any
 *   alias), the `package.json` and emitted `.d.ts` files of every package it
 *   references, directly or not, `bun.lock`, the builder's own scripts, and
 *   the compiler actually run: the contents of `node_modules/.bin/tsrs` and of
 *   its loader, native package and mode (plus the Tailwind CLI for the
 *   packages that compile a stylesheet); other installed packages are
 *   identified by `bun.lock`;
 * - outputs: every file under `dist/` (path, executable bits and contents)
 *   and the `tsrs -b` build info (or its absence, for a plain config).
 *
 * Every file is read and hashed with xxHash3, a fast non-cryptographic hash:
 * the fingerprint detects change, not tampering. No timestamp is trusted.
 * Anything missing, unreadable, malformed, a symlink inside a hashed tree, or
 * recorded under another format version yields no fingerprint, and the
 * package rebuilds.
 */
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

/** The recorded fingerprint, beside `tsconfig.build.tsbuildinfo`, outside the published `dist/`. */
export const FINGERPRINT_FILE = "tsconfig.build.fingerprint.json";
const FORMAT = "brain-build-fingerprint/2";

/** The builder's own scripts (the closure of scripts/build.ts), as loaded: a change to how packages are built rebuilds them. */
export const PRODUCER_FILES = [
  "packages/ui-kit/tools/published-css.ts",
  "scripts/bin-modes.ts",
  "scripts/build-execution.ts",
  "scripts/build-fingerprint.ts",
  "scripts/build-receipt.ts",
  "scripts/build-repeat-observation.ts",
  "scripts/build.ts",
  "scripts/publishable-packages.ts",
  "scripts/workspace-lease.mjs",
] as const;

/** Packages whose build also runs the Tailwind CLI. */
const STYLESHEET_PACKAGES = new Set(["ui-kit", "ui-react"]);

class Unfingerprintable extends Error {}
const refuse = (why: string): never => {
  throw new Unfingerprintable(why);
};

const lstatExists = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};
const hex = (value: bigint | number) => BigInt(value).toString(16).padStart(16, "0");
const contentHash = (bytes: Uint8Array) => hex(Bun.hash.xxHash3(bytes));

/**
 * Per-run memoization scoped to one `executeBuild` invocation so shared files
 * (`bun.lock`, `PRODUCER_FILES`, compiler binaries) and unchanged reference
 * `.d.ts` trees are hashed once per build run instead of once per package.
 * Never persisted across runs; `invalidate(dir)` drops any cached entries for a
 * package before it rebuilds.
 */
export interface FingerprintMemo {
  sharedFileHashes: Map<string, string>;
  compilerLines: Map<string, string[]>;
  referenceLines: Map<string, string[]>;
  invalidate(dir: string): void;
}

export function createFingerprintMemo(): FingerprintMemo {
  const referenceLines = new Map<string, string[]>();
  return {
    sharedFileHashes: new Map(),
    compilerLines: new Map(),
    referenceLines,
    invalidate(dir: string) {
      referenceLines.delete(dir);
    },
  };
}

function regularFile(path: string, lookup: typeof statSync) {
  let stat;
  try {
    stat = lookup(path);
  } catch {
    return refuse(`missing ${path}`);
  }
  if (!stat.isFile()) refuse(`not a file: ${path}`);
  return stat;
}

/** A regular file's contents, read through aliases; anything else refuses. */
function fileHash(path: string, cache?: Map<string, string>): string {
  const hit = cache?.get(path);
  if (hit !== undefined) return hit;
  regularFile(path, statSync);
  const hashed = readHash(path);
  cache?.set(path, hashed);
  return hashed;
}

function readHash(path: string): string {
  try {
    return contentHash(readFileSync(path));
  } catch {
    return refuse(`unreadable ${path}`);
  }
}

/** Every file of a tree as `path mode hash` lines, sorted; a symlink or special file refuses. */
function treeLines(
  root: string,
  tree: string,
  { mode = false, filter }: { mode?: boolean; filter?: (name: string) => boolean } = {},
): string[] {
  const lines: string[] = [];
  const walk = (directory: string) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return refuse(`unreadable ${directory}`);
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile()) refuse(`not a regular file: ${path}`);
      if (filter && !filter(entry.name)) continue;
      // One lookup checks the file type and supplies the executable bits.
      const stat = regularFile(path, lstatSync);
      const bits = mode ? (stat.mode & 0o111).toString(8) : "";
      lines.push(`${relative(root, path)} ${bits} ${readHash(path)}`);
    }
  };
  if (!existsSync(tree) || !lstatSync(tree).isDirectory()) refuse(`missing directory ${tree}`);
  walk(tree);
  return lines.sort();
}

interface BuildConfig {
  extends?: string | string[];
  references?: { path: string }[];
}

function readConfig(path: string): BuildConfig {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as BuildConfig;
  } catch {
    return refuse(`unreadable config ${path}`);
  }
}

/** The build config and every config it extends, each read through any alias. */
function configChain(path: string, seen = new Set<string>()): string[] {
  if (seen.has(path) || seen.size > 16) refuse(`config cycle at ${path}`);
  seen.add(path);
  const lines = [`config ${basename(path)} ${fileHash(path)}`];
  const parents = readConfig(path).extends;
  for (const parent of parents === undefined ? [] : Array.isArray(parents) ? parents : [parents]) {
    let target: string;
    if (parent.startsWith(".") || parent.startsWith("/")) target = resolve(dirname(path), parent);
    else {
      try {
        target = Bun.resolveSync(parent, dirname(path));
      } catch {
        return refuse(`unresolvable extends ${parent}`);
      }
    }
    if (!existsSync(target) && existsSync(`${target}.json`)) target = `${target}.json`;
    lines.push(...configChain(target, seen));
  }
  return lines;
}

/** The package directories a package's build config references, directly or through other references. */
export function referenceClosure(root: string, dir: string): string[] {
  const found = new Set<string>();
  const visit = (current: string) => {
    for (const reference of readConfig(join(root, "packages", current, "tsconfig.build.json"))
      .references ?? []) {
      const target = basename(dirname(resolve(root, "packages", current, reference.path)));
      if (target === dir || found.has(target)) continue;
      found.add(target);
      visit(target);
    }
  };
  visit(dir);
  return [...found].sort();
}

/** The same arguments drive execution, freshness and repeat observations. */
export const TSRS_MODE = ["--fast", "false"] as const;

/** Resolve the pinned loader's inputs without running code from the observed workspace. */
export function tsrsInputs(root: string): {
  name: string;
  directory: string;
  files: string[];
  binary?: string;
}[] {
  const link = join(root, "node_modules/.bin/tsrs");
  const launcher = realpathSync(link);
  const directory = realpathSync(join(root, "node_modules/tsrs"));
  if (lstatSync(link).isSymbolicLink() && launcher !== join(directory, "bin/tsrs"))
    refuse("launcher resolves outside the workspace tsrs package");
  // Mirror tsrs/lib/platform.js. If ldd is absent, decline reuse on Linux
  // rather than guess which of the launcher's fallback probes will win.
  const suffix =
    process.platform !== "linux"
      ? ""
      : readFileSync("/usr/bin/ldd", "utf8").includes("musl")
        ? "-musl"
        : "-gnu";
  const name = `@tsrs/${process.platform}-${process.arch}${suffix}`;
  const native = dirname(Bun.resolveSync(`${name}/package.json`, join(directory, "lib")));
  const binary = process.platform === "win32" ? "tsrs.exe" : "tsrs";
  for (const executable of [launcher, join(native, binary)]) {
    accessSync(executable, constants.X_OK);
    if (!statSync(executable).isFile()) refuse("missing compiler executable");
  }
  return [
    { name: "launcher", directory: dirname(launcher), files: [basename(launcher)] },
    {
      name: "tsrs",
      directory,
      files: [
        "package.json",
        "bin/package.json",
        "bin/tsrs",
        "lib/tsrs.js",
        "lib/getExePath.js",
        "lib/platform.js",
      ],
    },
    {
      name,
      directory: native,
      binary,
      files: [
        "package.json",
        binary,
        ...readdirSync(native)
          .filter((file) => file.endsWith(".d.ts"))
          .sort(),
      ],
    },
  ];
}

function compilerLines(root: string, dir: string, memo?: FingerprintMemo): string[] {
  const key = `${root}\0${STYLESHEET_PACKAGES.has(dir) ? "css" : "tsrs"}`;
  const cached = memo?.compilerLines.get(key);
  if (cached) return cached;
  const bin = (name: string) => {
    const link = join(root, "node_modules/.bin", name);
    let real: string;
    try {
      real = realpathSync(link);
    } catch {
      return refuse(`missing launcher ${name}`);
    }
    return `launcher ${name} ${fileHash(real, memo?.sharedFileHashes)}`;
  };
  const lines = [`mode ${TSRS_MODE.join(" ")}`];
  try {
    const tools = tsrsInputs(root);
    if (STYLESHEET_PACKAGES.has(dir)) {
      lines.push(bin("tailwindcss"));
      tools.push({
        name: "@tailwindcss/cli",
        directory: dirname(Bun.resolveSync("@tailwindcss/cli/package.json", root)),
        files: ["package.json", "dist/index.mjs"],
      });
    }
    for (const { name, directory, files } of tools) {
      for (const file of files)
        lines.push(
          `compiler ${name}/${file} ${fileHash(join(directory, file), memo?.sharedFileHashes)}`,
        );
    }
  } catch {
    return refuse("unresolvable compiler");
  }
  memo?.compilerLines.set(key, lines);
  return lines;
}

function digest(lines: string[]): string {
  const text = lines.join("\n");
  return hex(Bun.hash.xxHash3(text)) + hex(Bun.hash.xxHash3(text, 0x9e3779b97f4a7c15n));
}

/** The checkout whose builder scripts are running. */
const PRODUCER_ROOT = resolve(import.meta.dir, "..");

/** What a package is built from, or null when any of it cannot be read. */
export function inputFingerprint(
  root: string,
  dir: string,
  producerRoot = PRODUCER_ROOT,
  memo?: FingerprintMemo,
): string | null {
  try {
    const packageDir = join(root, "packages", dir);
    const references = referenceClosure(root, dir);
    const referenceInputs = (reference: string): string[] => {
      const cached = memo?.referenceLines.get(reference);
      if (cached) return cached;
      const lines = [
        `reference ${reference} ${fileHash(join(root, "packages", reference, "package.json"))}`,
        ...treeLines(root, join(root, "packages", reference, "dist"), {
          filter: (name) => name.endsWith(".d.ts"),
        }),
      ];
      memo?.referenceLines.set(reference, lines);
      return lines;
    };
    return digest([
      FORMAT,
      ...treeLines(root, join(packageDir, "src")),
      `manifest ${fileHash(join(packageDir, "package.json"))}`,
      ...configChain(join(packageDir, "tsconfig.build.json")),
      ...references.flatMap(referenceInputs),
      `lock ${fileHash(join(root, "bun.lock"), memo?.sharedFileHashes)}`,
      ...PRODUCER_FILES.map(
        (file) => `producer ${file} ${fileHash(join(producerRoot, file), memo?.sharedFileHashes)}`,
      ),
      ...compilerLines(root, dir, memo),
    ]);
  } catch (error) {
    if (error instanceof Unfingerprintable) return null;
    throw error;
  }
}

/** What a package's build left behind: `dist/` with modes and contents, and the build info; null when unreadable. */
export function outputFingerprint(root: string, dir: string): string | null {
  try {
    const packageDir = join(root, "packages", dir);
    // A plain (non-composite) config writes no build info; its absence is recorded and compared like content.
    const buildInfo = join(packageDir, "tsconfig.build.tsbuildinfo");
    return digest([
      FORMAT,
      ...treeLines(root, join(packageDir, "dist"), { mode: true }),
      `buildinfo ${existsSync(buildInfo) || lstatExists(buildInfo) ? fileHash(buildInfo) : "absent"}`,
    ]);
  } catch (error) {
    if (error instanceof Unfingerprintable) return null;
    throw error;
  }
}

interface Recorded {
  format: string;
  inputs: string;
  outputs: string;
}

function recorded(root: string, dir: string): Recorded | null {
  try {
    const value = JSON.parse(
      readFileSync(join(root, "packages", dir, FINGERPRINT_FILE), "utf8"),
    ) as Partial<Recorded>;
    if (
      value.format !== FORMAT ||
      typeof value.inputs !== "string" ||
      typeof value.outputs !== "string"
    )
      return null;
    return value as Recorded;
  } catch {
    return null;
  }
}

/** True only when the package's recorded fingerprint matches its inputs and outputs as they are now. */
export function isFresh(root: string, dir: string, inputs = inputFingerprint(root, dir)): boolean {
  const record = recorded(root, dir);
  if (!record || inputs === null || record.inputs !== inputs) return false;
  return record.outputs === outputFingerprint(root, dir);
}

/** Records a fingerprint after a successful build; a package whose outputs cannot be read records none. */
export function recordFingerprint(root: string, dir: string, inputs: string | null): void {
  const path = join(root, "packages", dir, FINGERPRINT_FILE);
  const outputs = inputs === null ? null : outputFingerprint(root, dir);
  if (inputs === null || outputs === null) {
    forgetFingerprint(root, dir);
    return;
  }
  writeFileSync(
    `${path}.writing`,
    JSON.stringify({ format: FORMAT, inputs, outputs } satisfies Recorded) + "\n",
  );
  renameSync(`${path}.writing`, path);
}

export function forgetFingerprint(root: string, dir: string): void {
  rmSync(join(root, "packages", dir, FINGERPRINT_FILE), { force: true });
}
