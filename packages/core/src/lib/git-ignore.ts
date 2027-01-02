import { gitIgnoreEnvironment } from "../config/env.js";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
/**
 * Which paths under a brain git ignores, asked in fixed-size batches.
 *
 * Assets that git ignores are left out of the index: they exist on one clone
 * only, and indexing them there means a paid vision call and embedding for
 * something the other clones never see. Markdown is deliberately not filtered
 * this way (gitignored local-only notes stay searchable), so this answers for
 * assets alone.
 *
 * The rules are git's, not a re-implementation of them, and the answer comes
 * from a cached tracked-name listing and one stdin ignore batch per work tree
 * (the brain and each initialised submodule), rather than a spawn per file.
 */
import { existsSync, readFileSync } from "fs";
import { isAbsolute, join } from "path";

import { ASSET_EXTENSIONS } from "./types.js";

/** Answers whether a root-relative path is ignored. */
export type IgnoredMatcher = (path: string) => boolean;

const NOTHING_IGNORED: IgnoredMatcher = () => false;

/** Git prints paths as bytes; a leading U+FEFF is part of a file name, not a byte-order mark. */
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });

/**
 * The NUL-separated names in Git's output. One that is not UTF-8 is left out:
 * decoded, it would carry U+FFFD and stand for another file really named so.
 */
function names(output: Uint8Array): string[] {
  try {
    return decoder.decode(output).split("\u0000").filter(Boolean);
  } catch {
    const found: string[] = [];
    for (let start = 0; start < output.length;) {
      const nul = output.indexOf(0, start),
        end = nul < 0 ? output.length : nul;
      try {
        if (end > start) found.push(decoder.decode(output.subarray(start, end)));
      } catch {
        /* Not UTF-8. */
      }
      start = end + 1;
    }
    return found;
  }
}

/** Run git in `dir` and split its NUL-separated output; null when git fails or is missing. */
function gitList(dir: string, args: string[], stdin?: Buffer): string[] | null {
  let result: ReturnType<typeof Bun.spawnSync>;
  try {
    result = Bun.spawnSync(["git", "-C", dir, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: gitIgnoreEnvironment(),
      ...(stdin ? { stdin } : {}),
    });
  } catch {
    return null; // git is not installed
  }
  if (stdin && result.exitCode === 1) return [];
  if (result.exitCode !== 0) return null; // not a work tree
  return names(result.stdout as Uint8Array);
}

/**
 * Whether `directory` is the root of a Git work tree, by Git's own rule: a
 * leftover `.git` file that leads nowhere does not make it one. Git is asked
 * only where a `.git` exists.
 */
const isWorkTree = (directory: string): boolean =>
  existsSync(join(directory, ".git")) &&
  gitList(directory, ["rev-parse", "--resolve-git-dir", ".git"]) !== null;

/** Git folds only ASCII letters under `core.ignorecase`. */
const folded = (path: string): string =>
  path.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/** What Git tracks below a work tree directory, submodules' own files apart. */
function trackedPaths(dir: string) {
  const entries = gitList(dir, ["ls-files", "--cached", "--stage", "-z"]);
  if (entries === null) return null;
  const paths = new Set<string>(),
    links: string[] = [];
  for (const entry of entries) {
    const path = entry.slice(entry.indexOf("\t") + 1);
    paths.add(path);
    if (entry.startsWith("160000 ")) links.push(path);
  }
  return { paths, links };
}

/**
 * The options that make Git take `dir` for a work tree of its own, when a
 * parent repository ignores `dir` itself. That rule says nothing about one file
 * in it more than another, so it excludes none (Git's own listing names only
 * `./` then), and rules inside `dir` still count. Empty in any other layout.
 */
function ownWorkTree(dir: string): string[] {
  if (existsSync(join(dir, ".git"))) return [];
  if (
    !gitList(dir, ["check-ignore", "--no-index", "--stdin", "-z"], Buffer.from("./\u0000"))?.length
  )
    return [];
  const parent = gitList(dir, ["rev-parse", "--absolute-git-dir"])?.[0]?.replace(/\n$/, "");
  return parent ? [`--git-dir=${parent}`, "--work-tree=."] : [];
}

/**
 * Collect what git ignores in the work tree at `dir`, prefixed with `prefix`,
 * then descend into its initialised submodules. The parent's listing stops at
 * a submodule's boundary, while the asset scan does not, so each nested work
 * tree gets the same fixed number of calls of its own.
 */
function collectIgnored(
  dir: string,
  prefix: string,
  files: Set<string>,
  dirs: Set<string>,
  kept: Set<string>,
  depth: number,
  candidates?: readonly string[],
): boolean {
  const local = candidates
    ?.filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length));
  if (local && !local.length) return true;
  const modules = submodulePaths(dir).filter(
    (path) =>
      (!local || local.some((file) => isWithin(path, file, { includeRoot: false }))) &&
      isWorkTree(join(dir, path)),
  );
  const own = ownWorkTree(dir);
  if (local) {
    // Ignore checking's index lookup treats wildcard names as pathspecs. Read
    // tracked names separately, then query literal stdin paths with --no-index.
    // Both process argv lists stay constant-sized regardless of corpus size.
    const tracked = trackedPaths(dir);
    if (tracked === null) return false;
    const trackedNames = tracked.paths,
      // The outer rules never reach into a submodule, checked out or not.
      closed = [...modules, ...tracked.links],
      boundaries = new Map<string, string | undefined>();
    const boundary = (directory: string): string | undefined => {
      if (!directory) return;
      if (boundaries.has(directory)) return boundaries.get(directory);
      const slash = directory.lastIndexOf("/"),
        parent = slash < 0 ? "" : directory.slice(0, slash);
      const found = boundary(parent) ?? (isWorkTree(join(dir, directory)) ? directory : undefined);
      boundaries.set(directory, found);
      return found;
    };
    const queries = new Map<string, string>();
    for (const path of local) {
      if (trackedNames.has(path) || closed.some((module) => isWithin(module, path))) continue;
      const slash = path.lastIndexOf("/"),
        nested = boundary(slash < 0 ? "" : path.slice(0, slash));
      queries.set(path, nested ? `${nested}/` : path);
    }
    // A declared but untracked nested repository can itself be ignored by
    // the outer worktree. Tracked gitlinks retain their own ignore context.
    for (const module of modules)
      if (!trackedNames.has(module)) queries.set(module + "/", module + "/");
    const input = [...new Set(queries.values())];
    const ignored = input.length
      ? gitList(
          dir,
          [...own, "check-ignore", "--no-index", "--stdin", "-z"],
          Buffer.from(input.map((path) => `./${path}\u0000`).join("")),
        )
      : [];
    if (ignored === null) return false;
    const excluded = new Set(ignored.map((path) => path.replace(/^\.\//, "")));
    let trackedAnyCase: Set<string> | undefined, foldsCase: boolean | undefined;
    // With `core.ignorecase` a tracked file renamed only by case is still tracked.
    // Asked only once an excluded path differs from a tracked one by nothing else.
    const caseOnlyRename = (path: string): boolean => {
      trackedAnyCase ??= new Set([...trackedNames].map(folded));
      if (!trackedAnyCase.has(folded(path))) return false;
      foldsCase ??=
        gitList(dir, ["config", "--type=bool", "--get", "core.ignorecase"])?.[0]?.trim() === "true";
      return foldsCase;
    };
    for (const [path, query] of queries)
      if (excluded.has(query) && !caseOnlyRename(path))
        (path.endsWith("/") ? dirs : files).add(prefix + path);
  } else {
    const entries = gitList(dir, [
      ...own,
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "-z",
    ]);
    if (entries === null) return false;
    // As a work tree of its own its tracked files look new to Git.
    if (own.length) for (const path of trackedPaths(dir)?.paths ?? []) kept.add(prefix + path);
    for (const entry of entries) (entry.endsWith("/") ? dirs : files).add(prefix + entry);
  }
  if (depth >= MAX_SUBMODULE_DEPTH) return true;
  // The submodules are the paths `.gitmodules` declares, read from disk rather
  // than asked of git, so each work tree still costs a fixed number of calls. One that is
  // initialised has its own `.git`; an uninitialised one is an empty directory.
  for (const path of modules) {
    const nested = join(dir, path);
    collectIgnored(nested, `${prefix}${path}/`, files, dirs, kept, depth + 1, candidates);
  }
  return true;
}

/** The `path = …` entries of a work tree's `.gitmodules`, if it has one. */
function submodulePaths(dir: string): string[] {
  let text: string;
  try {
    text = readFileSync(join(dir, ".gitmodules"), "utf8");
  } catch {
    return [];
  }
  return (
    [...text.matchAll(/^\s*path\s*=\s*(.+?)\s*$/gm)]
      .map((m) => m[1].replace(/\/+$/, ""))
      // Only paths inside this work tree: `.gitmodules` is a tracked file anyone can edit.
      .filter((path) => path && !isAbsolute(path) && !path.split("/").includes(".."))
  );
}

/** Submodules nest; a cycle through a symlinked checkout must still stop. */
const MAX_SUBMODULE_DEPTH = 8;

/**
 * Build a matcher for everything git ignores under `root`, submodules
 * included. Outside a git work tree, or when git is not installed, nothing
 * is ignored.
 *
 * `--directory` reports an ignored directory once, with a trailing slash,
 * instead of every file in it, so an ignored tree of media costs one line.
 */
export function gitIgnoredMatcher(root: string, candidates?: readonly string[]): IgnoredMatcher {
  const files = new Set<string>();
  const dirs = new Set<string>();
  /** Tracked paths that no ignored directory above them takes along. */
  const kept = new Set<string>();
  if (!collectIgnored(root, "", files, dirs, kept, 0, candidates)) return NOTHING_IGNORED;
  if (files.size === 0 && dirs.size === 0) return NOTHING_IGNORED;
  return (path) => {
    if (kept.has(path)) return false;
    if (files.has(path)) return true;
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      if (dirs.has(path.slice(0, slash + 1))) return true;
    }
    return false;
  };
}

/** True for a path the indexer treats as an asset, by extension, any case. */
export function isAssetPath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot <= path.lastIndexOf("/")) return false;
  return (ASSET_EXTENSIONS as readonly string[]).includes(path.slice(dot).toLowerCase());
}
