/**
 * Where the Google note rule reaches on Claude's native writers (#6028,
 * ruling O1): only writes into the brain. A note is committed and pushed; a
 * scratch file outside the brain is not, so it may carry a Gmail id.
 *
 * The host can tell where a write lands only in its own filesystem, and a
 * worker does not see that filesystem as the host does (review F2): its
 * `/tmp`, and everything under it (scratch, runtime state, a strict worker's
 * aliases of brain areas, its data tree and worktrees), its homes and its
 * masks are its own mounts, and a link it makes in one is invisible to the
 * host. So a write is beyond the rule only where the host's view provably
 * matches the worker's: named under a directory the host names as shared with
 * the worker (`sharedDirectories`, `PermissionWiringOptions`), outside the
 * brain, landing exactly where it is named, so no link below that directory
 * leads through a place the worker may see otherwise, and with no `..` in its
 * name, which the kernel resolves after a link where the host's resolution
 * would not. Everything else counts as inside and is checked, including a
 * link inside the brain that leads out (the brain may hold the worker's own
 * masks), and a target whose landing place cannot be told (a link loop, a
 * component the host cannot read, a path starting `~`).
 *
 * A launched Claude worker sees the host's root read-only, so every place it
 * can write outside the brain is its own: its host names no shared directory,
 * and every native write it makes is checked as before #6028.
 *
 * Residual: the check runs before the write and is not bound to the file the
 * write opens. A link made in a shared directory between the two (by the
 * worker's own shell, or anything else that writes there) can still lead a
 * checked-outside write into the brain.
 */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";

/** Claude's native writers and the input key naming the file each writes. */
const NATIVE_WRITERS: Readonly<Record<string, string>> = {
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};
/** The kernel's symlink budget for one lookup. */
const LINK_HOPS = 40;
/** Codes that mean the component is not there (yet): the walk goes up a level. Any other is a failure. */
const MISSING = new Set(["ENOENT", "ENOTDIR"]);

const code = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";

/**
 * Where a write to `path` lands: its nearest existing ancestor's real path,
 * the missing rest re-appended, a dangling link followed. Null when that
 * cannot be told.
 */
export function landingPath(path: string): string | null {
  let existing = resolve(path);
  let tail: string[] = [];
  for (let hops = 0; ;) {
    try {
      return join(realpathSync(existing), ...tail);
    } catch (error) {
      if (!MISSING.has(code(error))) return null;
    }
    let link: string | null = null;
    try {
      if (lstatSync(existing).isSymbolicLink()) link = readlinkSync(existing);
    } catch (error) {
      if (!MISSING.has(code(error))) return null;
    }
    if (link !== null) {
      // Dangling: a write through it creates the file where it points.
      if (++hops > LINK_HOPS) return null;
      existing = join(resolve(dirname(existing), link), ...tail);
      tail = [];
      continue;
    }
    const parent = dirname(existing);
    if (parent === existing) return null;
    tail.unshift(basename(existing));
    existing = parent;
  }
}

/**
 * Whether a native writer's call is beyond the note rule: its target is named
 * under one of `shared`, the directories the host names as shared with the
 * worker, lands exactly where it is named, and lands outside the brain at
 * `brainPath`. False for any other tool, a call that names no file, a name
 * holding `..`, and a target or brain whose landing place cannot be told.
 */
export function nativeWriteOutsideBrain(
  toolName: string,
  input: unknown,
  brainPath: string,
  shared: readonly string[],
): boolean {
  const key = NATIVE_WRITERS[toolName];
  if (!key || !input || typeof input !== "object") return false;
  const named = (input as Record<string, unknown>)[key];
  if (
    typeof named !== "string" ||
    !named ||
    named.includes("\0") ||
    named.startsWith("~") ||
    named.split("/").includes("..")
  )
    return false;
  const target = resolve(brainPath, named);
  const brain = landingPath(brainPath);
  const landing = landingPath(target);
  if (brain === null || landing === null || isWithin(brain, landing)) return false;
  return shared.some((directory) => {
    if (!isAbsolute(directory)) return false;
    const root = resolve(directory);
    if (!isWithin(root, target)) return false;
    let real: string;
    try {
      real = realpathSync(root);
    } catch {
      return false;
    }
    return landing === join(real, relative(root, target));
  });
}
