/**
 * Where the Google note rule reaches on Claude's native writers (#6028,
 * ruling O1): only writes into the brain. A note is committed and pushed; a
 * scratch file outside the brain is not, so it may carry a Gmail id.
 *
 * A target counts as inside when it lands inside: its nearest existing
 * ancestor's real path with the rest of the path re-appended, a dangling link
 * followed to where a write through it would create the file, so `..` and a
 * link from outside into the brain both count as inside, and a link inside
 * the brain that leads out does not. A target whose landing place cannot be
 * told (a link loop, a component the host cannot read, a path that names no
 * file) counts as inside, so the rule checks it.
 *
 * The host resolves the path in its own filesystem. The brain is mounted at
 * the same path in the worker, but a worker's private directories are not:
 * a link a worker made in one of those is invisible here (a residual the
 * rule shares with every native-path check).
 */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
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
 * Whether a native writer's call lands outside the brain at `brainPath`, so
 * the note rule does not reach it. False for any other tool, a call that
 * names no file, and a target or brain whose landing place cannot be told.
 */
export function nativeWriteOutsideBrain(
  toolName: string,
  input: unknown,
  brainPath: string,
): boolean {
  const key = NATIVE_WRITERS[toolName];
  if (!key || !input || typeof input !== "object") return false;
  const named = (input as Record<string, unknown>)[key];
  if (typeof named !== "string" || !named || named.includes("\0") || named.startsWith("~"))
    return false;
  const brain = landingPath(brainPath);
  const target = landingPath(isAbsolute(named) ? named : join(brainPath, named));
  return brain !== null && target !== null && !isWithin(brain, target);
}
