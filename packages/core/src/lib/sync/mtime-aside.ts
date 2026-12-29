/**
 * An edit of the acknowledgement checkpoint that sync cannot commit is the
 * owner's, and Git would refuse to pull over it. So a pull sets it aside in
 * the git directory and puts it back afterwards, exactly: the file, whatever
 * it is, and its index entry apart. The same holds for a link or a file at
 * `.brain-cache` itself, which Git refuses to look behind or overwrites. The
 * record outlives a run that is stopped and a merge that waits for judgment.
 *
 * A hosted sync publishes such a merge, and its host refuses a link in the git
 * directory and a directory in place of anything else. So while a merge waits,
 * what is not a regular file at the checkpoint's own path stands at its place,
 * and each sync command moves it aside only while it runs. A link is also
 * recorded as text: `git merge --abort` can put a directory in its place, and
 * so can the owner. An older version that a newer edit replaces is kept under a
 * name of its own, as data only.
 *
 * Where a filter covers the checkpoint, Git can take even its own version for
 * an edit and refuse to pull over it. So for the pull that file is moved here
 * too, and the place left empty, which Git does write over.
 */

import { CACHE_DIR } from "@schlessera/brain-common/internal/cache-location";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { ensureCacheDir } from "../indexer/caches.js";
import { InvalidCheckpoint, MTIME_FILE } from "../mtime-checkpoint.js";
import { inCanonicalDir, writeFileSafely } from "../safe-path.js";
import { DERIVED_CACHES } from "./assess.js";
import { git, gitPath, isAncestor, ORIGIN_MAIN, refExists, unmergedPaths } from "./git.js";
import { pendingState } from "./merge-state.js";
import { blobId, cacheDirProblem, stagedParentUnion, writtenByGit } from "./mtime.js";

/** A directory: `state.json`, and the `working` file or the `cache` moved here. */
const RECORD = "BRAIN_SYNC_CHECKPOINT";

/** Null where the owner had left that side as HEAD had it. */
interface Aside {
  /** `<mode> <blob>`, or "" for a file taken out of the index. */
  index: string | null;
  working: "moved" | "absent" | "cache" | null;
  /** The entry of HEAD whose version was moved, which is no edit. */
  same?: string;
  /** Where the link that was moved points. */
  link?: string;
  /** The same for the links in a directory that is kept for good. */
  links?: Record<string, string>;
  /** Put at its own place while a merge waits. */
  placed?: true;
}

const placeOf = (root: string, state: Aside) =>
  join(root, state.working === "cache" ? CACHE_DIR : MTIME_FILE);
const keptAt = (dir: string, state: Aside) =>
  join(dir, state.working === "cache" ? "cache" : "working");
const entryOf = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const linkOf = (path: string) =>
  entryOf(path)?.isSymbolicLink() ? { link: readlinkSync(path) } : {};

function writeRecord(dir: string, state: Aside): void {
  writeFileSafely(inCanonicalDir(join(dir, "state.json")), JSON.stringify(state) + "\n");
}

function entry(root: string, args: string[], pattern: RegExp): string {
  const listed = git(root, [...args, "--", MTIME_FILE]);
  if (listed.code !== 0) throw new Error(`Cannot inspect ${MTIME_FILE}: ${listed.stderr}`);
  const found = pattern.exec(listed.stdout);
  return found ? `${found[1]} ${found[2]}` : "";
}

const treeEntry = (root: string, revision: string) =>
  refExists(root, revision) ? entry(root, ["ls-tree", revision], /^(\d+) \w+ ([0-9a-f]+)\t/) : "";
const indexEntry = (root: string) => entry(root, ["ls-files", "-s"], /^(\d+) ([0-9a-f]+) 0\t/);

/** The entry Git would record for the working file; "" when there is none,
 * and null for what Git cannot record at this path or cannot read. The bytes
 * of a version Git has are that one, whatever a filter would make of them, and
 * so are those Git writes for it. `expected` is the entry it most likely has. */
function workingEntry(root: string, expected?: string): string | null {
  const found = filteredEntry(root);
  if (found === "" || found === expected || !entryOf(join(root, MTIME_FILE))?.isFile())
    return found;
  const [mode] = (found ?? "").split(" ");
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(join(root, MTIME_FILE));
  } catch {
    return found;
  }
  const versions = [...knownEntries(root), indexEntry(root)].filter((version) => {
    const [asMode, like] = (version ?? "").split(" ");
    return like && (!mode || mode === asMode);
  }) as string[];
  if (found && versions.includes(found)) return found;
  const idOf = (version: string) => version.split(" ")[1]!;
  const written = () => writtenByGit(root, bytes, versions.map(idOf));
  const like =
    versions.map(idOf).find((version) => blobId(bytes, version) === version) ?? written();
  return versions.find((version) => idOf(version) === like) ?? found;
}

/** The same, where only what Git's filters make of the file counts. */
function filteredEntry(root: string): string | null {
  const path = join(root, MTIME_FILE);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return "";
  if (!info.isFile() && !info.isSymbolicLink()) return null;
  const hashed = info.isFile()
    ? git(root, ["hash-object", "--", MTIME_FILE])
    : git(root, ["hash-object", "--stdin"], { stdin: Buffer.from(readlinkSync(path)) });
  if (hashed.code !== 0) return null;
  const mode = info.isSymbolicLink() ? "120000" : info.mode & 0o100 ? "100755" : "100644";
  return `${mode} ${hashed.stdout}`;
}

/** Rename, or copy and then remove: the git directory can be elsewhere, and an
 * overlay renames no directory of its lower layer. */
function move(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    // Fail as a rename does, before there are two of it.
    accessSync(dirname(from), constants.W_OK);
    const partial = `${to}.${randomUUID()}`;
    cpSync(from, partial, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    renameSync(partial, to);
    // A record without its state is a leftover, also when this is stopped.
    if (entryOf(from)?.isDirectory()) rmSync(join(from, "state.json"), { force: true });
    rmSync(from, { recursive: true });
  }
}

function readRecord(dir: string): Aside | null {
  try {
    return JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as Aside;
  } catch {
    return null; // Stopped before anything was moved.
  }
}

/** Hooks off: a post-checkout reindex must not run on a half-prepared tree. */
const quietly = (root: string, args: string[]) => {
  const done = git(root, ["-c", "core.hooksPath=/dev/null", ...args]);
  if (done.code !== 0) throw new Error(`Cannot set ${MTIME_FILE} aside: ${done.stderr}`);
};

const editedAgain = (root: string, older: string) =>
  `${MTIME_FILE} was edited again while a sync was unfinished; the earlier edit is kept in ${relative(root, older)}`;

/** Give a record that a newer edit replaces a name of its own, for good, and
 * say so. */
function retire(root: string, dir: string, state: Aside): string {
  const kept = keptAt(dir, state);
  const links = entryOf(kept)?.isDirectory()
    ? (readdirSync(kept, { recursive: true }) as string[]).filter((path) =>
        entryOf(join(kept, path))!.isSymbolicLink(),
      )
    : [];
  writeRecord(dir, {
    ...state,
    ...linkOf(kept),
    ...(links.length
      ? { links: Object.fromEntries(links.map((path) => [path, readlinkSync(join(kept, path))])) }
      : {}),
  });
  if (entryOf(kept)?.isSymbolicLink()) rmSync(kept);
  for (const path of links) rmSync(join(kept, path));
  const older = `${dir}-${randomUUID()}`;
  move(dir, older);
  return editedAgain(root, older);
}

/** Leave the checkpoint as HEAD has it, and record what was there instead.
 * Call it with nothing pending: a merge's own index entries are not an edit.
 * Throws `InvalidCheckpoint` when everything is where it was, and otherwise
 * returns what `retire` said of an older record. */
export function setCheckpointAside(root: string): string | null {
  if (!refExists(root, "HEAD")) return null;
  const obstructed = cacheDirProblem(root) !== null;
  const head = treeEntry(root, "HEAD");
  const staged = indexEntry(root);
  let working: string | null;
  try {
    working = obstructed ? null : workingEntry(root, head);
  } catch (error) {
    throw new InvalidCheckpoint((error as Error).message);
  }
  // HEAD's own bytes, which Git takes for an edit where a filter covers them.
  const same = working === head && filteredEntry(root) !== head ? head : "";
  if (staged === head && working === head && !same) return null;
  const dir = gitPath(root, RECORD);
  // One that could not be put back is never given up for a newer edit.
  const older = readRecord(dir);
  const note = older ? retire(root, dir, older) : null;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  const state: Aside = {
    index: staged === head ? null : staged,
    working: obstructed ? "cache" : working === head ? null : working === "" ? "absent" : "moved",
    ...(same ? { same } : {}),
  };
  writeRecord(dir, state);
  try {
    if (obstructed) {
      move(join(root, CACHE_DIR), join(dir, "cache"));
      if (git(root, ["ls-files", "--", CACHE_DIR]).stdout)
        quietly(root, ["restore", "--worktree", "--", CACHE_DIR]);
    }
    if (state.working === "moved" || state.same) move(join(root, MTIME_FILE), join(dir, "working"));
    if (head)
      quietly(root, ["restore", "--source=HEAD", "--staged", "--worktree", "--", MTIME_FILE]);
    else quietly(root, ["rm", "--cached", "-q", "--ignore-unmatch", "--", MTIME_FILE]);
    if (head && filteredEntry(root) !== head) rmSync(join(root, MTIME_FILE), { force: true });
  } catch (error) {
    const kept = putCheckpointBack(root);
    if (kept === null) throw new InvalidCheckpoint((error as Error).message);
    throw new Error(`${(error as Error).message}; ${kept}`);
  }
  return note;
}

/** Whether `.brain-cache/`, made for a pull, holds what neither Git nor an
 * index run put there. While a merge waits, compare with the index, and a
 * conflicted file with what Git wrote. */
function ownerFiles(root: string, merging = false): boolean {
  const list = (args: string[]) =>
    git(root, [...args, "-z", "--", CACHE_DIR], true)
      .stdout.split("\0")
      .filter(Boolean);
  const tracked = new Set(list(["ls-files"]));
  const found = existsSync(join(root, CACHE_DIR))
    ? readdirSync(join(root, CACHE_DIR)).map((name) => `${CACHE_DIR}/${name}`)
    : [];
  const unmerged = new Set(merging ? unmergedPaths(root) : []);
  const resolving = unmerged.size
    ? list(["diff", "--name-only", ...(refExists(root, "AUTO_MERGE") ? ["AUTO_MERGE"] : [])])
    : [];
  return [
    ...list(["diff", "--name-only", ...(merging ? [] : ["HEAD"])]).filter(
      (path) => !unmerged.has(path),
    ),
    ...resolving.filter((path) => unmerged.has(path) && entryOf(join(root, path))),
    ...found.filter((path) => !tracked.has(path)),
  ].some((path) => !DERIVED_CACHES.has(path) && path !== MTIME_FILE);
}

/** Where an edit still waits for a merge to be finished, or null. */
export function checkpointAside(root: string): string | null {
  const dir = gitPath(root, RECORD);
  const state = readRecord(dir);
  if (!state || (state.same && state.index === null)) return null;
  return state.placed && !entryOf(keptAt(dir, state))
    ? `${relative(root, placeOf(root, state))} stays as you left it while the merge waits; after you finish or abort the merge, run \`brain sync conclude\``
    : `your edit of ${MTIME_FILE} is kept in ${relative(root, dir)} until the merge is finished`;
}

/** Write what the index has and the working tree lacks, over nothing. */
function fillFromIndex(root: string, path: string): void {
  const names = git(root, ["ls-files", "-z", "--", path], true).stdout;
  if (names)
    git(root, ["-c", "core.hooksPath=/dev/null", "checkout-index", "-q", "-u", "-z", "--stdin"], {
      stdin: Buffer.from(names),
    });
}

/** The checkpoint as Git or a sync can have left it; anything else is an edit. */
function knownEntries(root: string): Set<string | null> {
  return new Set(["", treeEntry(root, "HEAD"), treeEntry(root, ORIGIN_MAIN)]);
}

/** While a merge waits: put back what is not a regular checkpoint file. */
function place(root: string, dir: string, state: Aside): void {
  const kept = keptAt(dir, state);
  const info = entryOf(kept);
  const cache = state.working === "cache";
  if (!info || (!cache && info.isFile())) return;
  // What the owner put there meanwhile is never replaced. A link then waits as
  // text: a host takes none from the git directory.
  if (
    (cache && ownerFiles(root, true)) ||
    !knownEntries(root)
      .add(indexEntry(root))
      .has(cacheDirProblem(root) ? null : workingEntry(root))
  ) {
    if (!info.isSymbolicLink()) return;
    writeRecord(dir, { ...state, ...linkOf(kept), placed: true });
    rmSync(kept);
    return;
  }
  // Git aborts no merge while a file it would change is not as the index has
  // it. The union is computed again from both parents at the end.
  const incoming = refExists(root, "MERGE_HEAD") && isAncestor(root, "MERGE_HEAD", ORIGIN_MAIN);
  if (incoming && treeEntry(root, "HEAD") && indexEntry(root) && ours(root))
    quietly(root, ["restore", "--source=HEAD", "--staged", "--", MTIME_FILE]);
  writeRecord(dir, { ...state, ...linkOf(kept), placed: true });
  const target = placeOf(root, state);
  rmSync(target, { recursive: true, force: true });
  move(kept, target);
}

/** Whether the index has what the merge or a sync staged, not the owner. */
const ours = (root: string) =>
  indexEntry(root) === treeEntry(root, "MERGE_HEAD") || stagedParentUnion(root, ["MERGE_HEAD"]);

/** Do one step of finishing a merge with the checkpoint's place free, and say
 * what `putCheckpointBack` had to say. */
export async function withCheckpointAside<T>(
  root: string,
  step: () => T | Promise<T>,
): Promise<[T, string | null]> {
  let done: T;
  const notes: (string | null)[] = [];
  try {
    notes.push(takeCheckpointAside(root));
    done = await step();
  } finally {
    notes.push(putCheckpointBack(root));
  }
  return [done, notes.filter(Boolean).join("; ") || null];
}

/** Before a sync command works on a merge, or its end, that `place` prepared
 * for waiting: move the owner's object aside again. The owner may have changed
 * it at its place, which makes that the edit. A link it replaced is kept as
 * text, and the returned text names the record. */
export function takeCheckpointAside(root: string): string | null {
  const dir = gitPath(root, RECORD);
  const state = readRecord(dir);
  if (!state?.placed || pendingState(root).kind === "blocked") return null;
  if (entryOf(keptAt(dir, state))) return null;
  const { link, index } = state;
  const edited = () =>
    !unmergedPaths(root).includes(MTIME_FILE) &&
    !knownEntries(root).add(indexEntry(root)).has(workingEntry(root));
  const working = cacheDirProblem(root) ? "cache" : edited() ? "moved" : null;
  let note: string | null = null;
  if (working) {
    const next: Aside = { index, working, placed: true };
    const target = placeOf(root, next);
    const found = linkOf(target);
    if (link !== undefined && (working !== state.working || found.link !== link)) {
      // The new record replaces this one in place, so a stop loses neither.
      const older = `${dir}-${randomUUID()}`;
      mkdirSync(older);
      writeRecord(older, state);
      note = editedAgain(root, older);
    }
    writeRecord(dir, { ...next, ...found });
    move(target, keptAt(dir, next));
  } else if (link !== undefined) symlinkSync(link, keptAt(dir, state));
  fillFromIndex(root, (working ?? state.working) === "cache" ? CACHE_DIR : MTIME_FILE);
  return note;
}

/**
 * Put the recorded edit back once nothing is pending. An edit made since then
 * is never replaced: the older one stays in the git directory instead, and
 * the returned text names it.
 */
export function putCheckpointBack(root: string): string | null {
  const dir = gitPath(root, RECORD);
  if (!existsSync(dir)) return null;
  const state = readRecord(dir);
  if (!state) {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
  try {
    if (pendingState(root).kind !== "none") {
      place(root, dir, state);
      return null;
    }
    const note = takeCheckpointAside(root);
    return [note, restore(root, dir, readRecord(dir)!)].filter(Boolean).join("; ") || null;
  } catch (error) {
    return `your edit of ${MTIME_FILE} is still in ${relative(root, dir)}: ${(error as Error).message}`;
  }
}

function restore(root: string, dir: string, state: Aside): string | null {
  const cache = state.working === "cache";
  const kept = keptAt(dir, state);
  if (!cache) ensureCacheDir(root);
  if (state.same) {
    // Where HEAD still has them, over what a filter made of them meanwhile. Not
    // those a filter made that no longer applies, where Git wrote others.
    const id = state.same.split(" ")[1]!;
    const place = workingEntry(root);
    if (
      treeEntry(root, "HEAD") === state.same &&
      (place === "" || (place === state.same && blobId(readFileSync(kept), id) === id))
    )
      move(kept, join(root, MTIME_FILE));
    else rmSync(kept, { force: true });
  }
  // What Git itself can have left there, and what is about to be put back.
  const known = knownEntries(root);
  const moved = entryOf(kept) !== undefined;
  const working = workingEntry(root);
  const newer =
    !known.has(indexEntry(root)) && indexEntry(root) !== state.index
      ? true
      : cache
        ? moved && ownerFiles(root)
        : (moved || state.working === "absent") && (working === null || !known.has(working));
  if (newer) return retire(root, dir, state);
  if (state.index)
    quietly(root, [
      "update-index",
      "--add",
      "--cacheinfo",
      `${state.index.replace(" ", ",")},${MTIME_FILE}`,
    ]);
  else if (state.index === "")
    quietly(root, ["rm", "--cached", "-q", "--ignore-unmatch", "--", MTIME_FILE]);
  const target = join(root, cache ? CACHE_DIR : MTIME_FILE);
  if (moved || state.working === "absent") rmSync(target, { recursive: true, force: true });
  if (moved) move(kept, target);
  rmSync(dir, { recursive: true });
  return null;
}
