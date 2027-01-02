import { gitIgnoreEnvironment } from "../config/env.js";
/**
 * Which paths under a brain git ignores, asked in fixed-size batches.
 *
 * Assets that git ignores are left out of the index: they exist on one clone
 * only, and indexing them there means a paid vision call and embedding for
 * something the other clones never see. Markdown is deliberately not filtered
 * this way (gitignored local-only notes stay searchable), so this answers for
 * assets alone.
 *
 * The rules are git's, not a re-implementation of them. The asset walk asks
 * one tracked-name listing per work tree (the brain and each initialised
 * submodule) and one stdin ignore batch per work tree and level of the tree,
 * rather than a spawn per file, and opens no directory git ignores as a whole.
 */
import { existsSync, readFileSync } from "fs";
import { isAbsolute, join, posix } from "path";

import { readDiscoveryDirectory } from "./discovery-walk.js";
import { ASSET_EXTENSIONS } from "./types.js";

/** Answers whether a root-relative path is ignored. */
export type IgnoredMatcher = (path: string) => boolean;

const NOTHING_IGNORED: IgnoredMatcher = () => false;

/** Git prints paths as bytes; a leading U+FEFF is part of a file name, not a byte-order mark. */
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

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
  return decoder.decode(result.stdout).split("\u0000").filter(Boolean);
}

/**
 * Collect what git ignores in the work tree at `dir`, prefixed with `prefix`,
 * then descend into its initialised submodules. The parent's listing stops at
 * a submodule's boundary, while the walk it filters does not, so each nested
 * work tree gets the same fixed number of calls of its own.
 */
function collectIgnored(
  dir: string,
  prefix: string,
  files: Set<string>,
  dirs: Set<string>,
  depth: number,
): boolean {
  const entries = gitList(dir, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "-z",
  ]);
  if (entries === null) return false;
  for (const entry of entries) (entry.endsWith("/") ? dirs : files).add(prefix + entry);
  if (depth >= MAX_SUBMODULE_DEPTH) return true;
  // The submodules are the paths `.gitmodules` declares, read from disk rather
  // than asked of git, so each work tree still costs a fixed number of calls.
  for (const path of initialisedModules(dir))
    collectIgnored(join(dir, path), `${prefix}${path}/`, files, dirs, depth + 1);
  return true;
}

/** Declared submodules with their own `.git`; an uninitialised one is an empty directory. */
const initialisedModules = (dir: string): string[] =>
  submodulePaths(dir).filter((path) => existsSync(join(dir, path, ".git")));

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
export function gitIgnoredMatcher(root: string): IgnoredMatcher {
  const files = new Set<string>();
  const dirs = new Set<string>();
  if (!collectIgnored(root, "", files, dirs, 0)) return NOTHING_IGNORED;
  if (files.size === 0 && dirs.size === 0) return NOTHING_IGNORED;
  return (path) => {
    if (files.has(path)) return true;
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      if (dirs.has(path.slice(0, slash + 1))) return true;
    }
    return false;
  };
}

/** One work tree the asset walk is inside of. */
interface WorkTree {
  dir: string;
  prefix: string;
  depth: number;
  /** What its index names, and every directory above one of those names. */
  tracked: Set<string>;
  trackedAbove: Set<string>;
  modules: Set<string>;
  modulesAbove: Set<string>;
}

/** A directory the walk opens: its candidates and subdirectories in reading order. */
interface WalkedDirectory {
  path: string;
  tree: WorkTree | undefined;
  /** Inside a repository the work tree does not declare, git answers for that repository as one path. */
  nested?: { ignored: boolean };
  entries: (WalkedDirectory | string)[];
}

/** Every directory above each path. */
function directoriesAbove(paths: Iterable<string>): Set<string> {
  const above = new Set<string>();
  for (const path of paths)
    for (
      let slash = path.lastIndexOf("/");
      slash > 0 && !above.has(path.slice(0, slash));
      slash = path.lastIndexOf("/", slash - 1)
    )
      above.add(path.slice(0, slash));
  return above;
}

function openWorkTree(dir: string, prefix: string, depth: number): WorkTree | undefined {
  // Ignore checking's index lookup treats wildcard names as pathspecs. Read
  // tracked names separately, then query literal stdin paths with --no-index.
  // Both process argv lists stay constant-sized regardless of corpus size.
  const names = gitList(dir, ["ls-files", "--cached", "-z"]);
  if (names === null) return undefined;
  const modules = initialisedModules(dir).map((path) => posix.normalize(path));
  return {
    dir,
    prefix,
    depth,
    tracked: new Set(names),
    trackedAbove: directoriesAbove(names),
    modules: new Set(modules),
    modulesAbove: directoriesAbove(modules),
  };
}

/**
 * The files `candidate` accepts under `root` that git does not ignore, in the
 * order `discoveryFiles` yields them. A directory git ignores as a whole is
 * never opened, unless the index names something in it: a force-tracked asset
 * is not ignored. A directory only its own `.gitignore` empties is opened,
 * since nothing outside it says so.
 *
 * The walk goes level by level, so that one batch answers for a level's
 * directories and candidates before the next level is opened. A work tree git
 * cannot answer for has nothing ignored, as a brain outside git has.
 */
export function unignoredFiles(
  root: string,
  excludedDirectory: (path: string) => boolean,
  candidate: (path: string) => boolean,
): string[] {
  const failed = new Set<string>();
  for (;;) {
    const files = walkUnignored(root, excludedDirectory, candidate, failed);
    if (files) return files;
  }
}

/** One walk; undefined, with the work tree added to `failed`, when git stops answering for one midway. */
function walkUnignored(
  root: string,
  excludedDirectory: (path: string) => boolean,
  candidate: (path: string) => boolean,
  failed: Set<string>,
): string[] | undefined {
  const enter = (path: string, depth: number): WorkTree | undefined => {
    const prefix = path && `${path}/`;
    if (failed.has(prefix)) return undefined;
    const tree = openWorkTree(join(root, path), prefix, depth);
    if (!tree) failed.add(prefix);
    return tree;
  };
  const top: WalkedDirectory = { path: "", tree: enter("", 0), entries: [] };
  const hidden = new Set<WalkedDirectory | string>();

  for (let level = [top]; level.length;) {
    const next: WalkedDirectory[] = [];
    /** What git's answer about a queried path decides, per work tree. */
    const queries = new Map<WorkTree, Map<string, (ignored: boolean) => void>>();
    const ask = (tree: WorkTree, query: string, decide: (ignored: boolean) => void) => {
      const asked = queries.get(tree) ?? new Map<string, (ignored: boolean) => void>();
      queries.set(tree, asked.set(query, decide));
    };
    for (const directory of level) {
      const { tree, nested } = directory;
      const prefix = directory.path && `${directory.path}/`;
      for (const entry of readDiscoveryDirectory(join(root, prefix))) {
        if (entry.name.startsWith(".")) continue;
        const path = prefix + entry.name;
        const local = tree ? path.slice(tree.prefix.length) : path;
        if (entry.isFile()) {
          if (!candidate(path)) continue;
          directory.entries.push(path);
          if (!tree || tree.tracked.has(local)) continue;
          if (!nested) ask(tree, local, (ignored) => void (ignored && hidden.add(path)));
          else if (nested.ignored) hidden.add(path);
          continue;
        }
        if (!entry.isDirectory() || excludedDirectory(path)) continue;
        const child: WalkedDirectory = {
          path,
          tree,
          ...(nested ? { nested } : {}),
          entries: [],
        };
        directory.entries.push(child);
        next.push(child);
        if (!tree) continue;
        const named = tree.tracked.has(local) || tree.trackedAbove.has(local);
        if (tree.modules.has(local)) {
          // It has its own ignore context, unless the outer work tree ignores a
          // declared but untracked one. A tracked gitlink always keeps its own.
          delete child.nested;
          child.tree = undefined;
          const open = () => {
            if (tree.depth < MAX_SUBMODULE_DEPTH) child.tree = enter(path, tree.depth + 1);
          };
          if (tree.tracked.has(local)) open();
          else ask(tree, `${local}/`, (ignored) => (ignored ? void hidden.add(child) : open()));
        } else if (nested) {
          if (nested.ignored && !named && !tree.modulesAbove.has(local)) hidden.add(child);
        } else if (existsSync(join(root, path, ".git"))) {
          const repository: { ignored: boolean } = { ignored: false };
          child.nested = repository;
          ask(tree, `${local}/`, (ignored) => {
            repository.ignored = ignored;
            if (ignored && !named && !tree.modulesAbove.has(local)) hidden.add(child);
          });
        } else if (!named) {
          // Without a trailing slash: `build/*` must not read as ignoring `build` itself.
          ask(tree, local, (ignored) => void (ignored && hidden.add(child)));
        }
      }
    }
    for (const [tree, asked] of queries) {
      const ignored = gitList(
        tree.dir,
        ["check-ignore", "--no-index", "--stdin", "-z"],
        Buffer.from([...asked.keys()].map((path) => `./${path}\u0000`).join("")),
      );
      if (ignored === null) {
        failed.add(tree.prefix);
        return undefined;
      }
      const names = new Set(ignored.map((path) => path.replace(/^\.\//, "")));
      for (const [query, decide] of asked) decide(names.has(query));
    }
    level = next.filter((directory) => !hidden.has(directory));
  }

  const files: string[] = [];
  const emit = (directory: WalkedDirectory): void => {
    for (const entry of directory.entries) {
      if (hidden.has(entry)) continue;
      if (typeof entry === "string") files.push(entry);
      else emit(entry);
    }
  };
  emit(top);
  return files;
}

/** True for a path the indexer treats as an asset, by extension, any case. */
export function isAssetPath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot <= path.lastIndexOf("/")) return false;
  return (ASSET_EXTENSIONS as readonly string[]).includes(path.slice(dot).toLowerCase());
}
