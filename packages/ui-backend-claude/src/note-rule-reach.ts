/**
 * Where the Google note rule reaches on Claude's native writers (#6028,
 * ruling O1): only writes into the brain. A note is committed and pushed; a
 * file the worker keeps for itself is not, so it may carry a Gmail id.
 *
 * The host cannot see the worker's filesystem as the worker does (review F2
 * of #6028): a launched worker's `/tmp` (`TURN_TEMP_ROOT`) is a private tmpfs,
 * the host mounts the brain and aliases of its content into that view, and a
 * link the worker makes is invisible to the host. So a write under the turn's
 * sandbox plan (`WorkerSandbox`, `packages/ui-sdk/src/server/host-types.ts`)
 * is decided from its name alone, as the worker reads it, without the host's
 * filesystem (#6062, maintainer ruling O2): it is beyond the rule when it names
 * a place in the worker's own `/tmp` that is not the brain root, not under it
 * or above it, and not under or above any place the launcher mounts host
 * content at there: a strict worker's writable areas (`WORKER_AREA_ROOT`), its
 * data tree (`WORKER_DATA_ROOT`), its managed worktrees
 * (`WORKER_WORKTREE_ROOT`) and its shared reference views
 * (`WORKER_REFERENCE_ROOT`), and the runtime's state directory (`WORKER_STATE`),
 * whose memory notes outlive the turn. Outside its `/tmp` a worker sees the host's root
 * read-only, so nothing there is its own and a name may still lead into the
 * brain through a link it did not make (`/proc/self/cwd` is its working
 * directory, the brain); such a write is checked. So is a name that is
 * relative (it resolves against the brain), holds `..`, starts `~`, holds NUL
 * or is empty.
 *
 * Accepted risks (ruling O2, `docs/decisions/gmail-note-native-reach.md`): a
 * link the worker makes in its own `/tmp` that leads into the brain, so a
 * write through it lands there unchecked, and a later shell `cp` or `mv` of
 * such a file into the brain, which the shell check sees only as command text.
 *
 * A name under a directory the host names as shared with the worker
 * (`sharedDirectories`, `PermissionWiringOptions`) is decided by the host's own
 * view, with a plan or without: it is beyond the rule when it lands exactly
 * where it is named, so no link below that directory leads through a place the
 * worker may see otherwise, outside the brain, and with no `..` in its name,
 * which the kernel resolves after a link where the host's resolution would
 * not. A link inside the brain that leads out counts as inside (the brain may
 * hold the worker's own masks), as does a target whose landing place cannot be
 * told (a link loop, a component the host cannot read). A turn with no plan,
 * whose worker sees the host's view, has only this reach. That check runs
 * before the write and is not bound to the file the write opens: a link made
 * in a shared directory between the two can still lead a checked-outside write
 * into the brain.
 */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import {
  TURN_TEMP_ROOT,
  WORKER_AREA_ROOT,
  WORKER_DATA_ROOT,
  WORKER_REFERENCE_ROOT,
  WORKER_STATE,
  WORKER_WORKTREE_ROOT,
} from "@schlessera/brain-host-runtime/internal";

/** Claude's native writers and the input key naming the file each writes. */
const NATIVE_WRITERS: Readonly<Record<string, string>> = {
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};
/**
 * The places in a worker's `/tmp` that are not its scratch: where the launcher mounts host content, and the
 * runtime's state directory (`WORKER_STATE`, its `CLAUDE_CONFIG_DIR`), whose memory notes the host keeps past the
 * turn and loads into later chats (`persistClaudeMemory`, `packages/ui-server/src/brain/turn-journal.ts`), so a
 * Gmail id written there would outlive the turn (#6062, D46).
 */
const WORKER_HOST_MOUNTS: readonly string[] = [
  WORKER_AREA_ROOT,
  WORKER_DATA_ROOT,
  WORKER_WORKTREE_ROOT,
  WORKER_REFERENCE_ROOT,
  WORKER_STATE,
];
/** The kernel's symlink budget for one lookup. */
const LINK_HOPS = 40;
/** Codes that mean the component is not there (yet): the walk goes up a level. Any other is a failure. */
const MISSING = new Set(["ENOENT", "ENOTDIR"]);

const code = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";

/** `path` is `root` or below it, `/` included. */
const under = (root: string, path: string) =>
  isWithin(root, path, { trailingSeparator: "boundary" });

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

/** Whether `target`, under a shared directory, lands exactly there and outside the brain, in the host's view. */
function landsInShared(target: string, brainPath: string, shared: readonly string[]): boolean {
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

/**
 * Whether `named`, as a launched worker reads it, is a place in its own `/tmp`:
 * absolute, below `/tmp`, and neither at, under nor above a brain root or a
 * place the launcher mounts host content at.
 */
function inWorkerOwnTmp(named: string, brains: readonly string[]): boolean {
  if (!isAbsolute(named)) return false;
  const path = resolve(named);
  if (path === TURN_TEMP_ROOT || !under(TURN_TEMP_ROOT, path)) return false;
  return ![...brains, ...WORKER_HOST_MOUNTS].some((root) => under(root, path) || under(path, root));
}

/**
 * Whether a native writer's call is beyond the note rule. A target named under
 * one of `shared`, the directories the host names as shared with the worker,
 * is when it lands exactly where it is named and outside the brain at
 * `brainPath`. Any other target is only under the turn's sandbox `plan`, when
 * it names a place in the worker's own `/tmp` outside the brain root (the
 * host's `brainPath` and the plan's `brain`) and outside every place the
 * launcher mounts host content at there. False for any other tool, a call that
 * names no file, a name that is relative, holds `..`, starts `~` or holds NUL,
 * and a target or brain whose landing place cannot be told.
 */
export function nativeWriteOutsideBrain(
  toolName: string,
  input: unknown,
  brainPath: string,
  shared: readonly string[],
  plan?: { readonly brain?: string },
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
  if (shared.some((directory) => isAbsolute(directory) && isWithin(resolve(directory), target)))
    return landsInShared(target, brainPath, shared);
  if (!plan) return false;
  const brains = [brainPath, plan.brain]
    .filter((root): root is string => typeof root === "string" && isAbsolute(root))
    .map((root) => resolve(root));
  return brains.length > 0 && inWorkerOwnTmp(named, brains);
}
