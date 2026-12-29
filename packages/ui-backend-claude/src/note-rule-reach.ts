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
 * is decided from its name and the plan, as the worker reads it, without
 * looking at the worker's view (#6062, maintainer ruling O2): it is beyond the
 * rule when it names a place in the worker's own `/tmp` that is not the brain
 * root, not under it or above it, and not at, under or above any place the launcher mounts
 * something other than turn temp at there. Those are the fixed mounts
 * (`WORKER_TMP_MOUNT_ROOTS`, `packages/host-runtime/src/server/worker-sandbox.ts`:
 * the runtime's state directory, whose memory notes outlive the turn, a strict
 * worker's writable areas, its data tree, its managed worktrees and its
 * reference views), every runtime path the plan restores
 * (`readPaths`), at its own name and at its real path in the host's view,
 * where the launcher binds it read-only: a link of the host's inside one may
 * lead into the brain, and every place the live worker's launch mounts
 * something of the host's at there (`LaunchedWorker.tmpMounts`, #6064), which
 * holds the runtime paths the launcher derived from the worker's command. With
 * no live worker, or none the check can see, no name in `/tmp` is the
 * worker's own. Outside its `/tmp` a worker sees the host's root
 * read-only, so nothing there is its own and a name may still lead into the
 * brain through a link it did not make (`/proc/self/cwd` is its working
 * directory, the brain); such a write is checked. So is a name that is
 * relative (it resolves against the brain), holds `..`, starts `~`, holds NUL
 * or is empty.
 *
 * What the worker keeps in its `/tmp` does not reach the brain on its own: a
 * file its answer links is copied into `.brain/scratch/turns/<turnId>/` once
 * it exits (`createTurnTempPromoter`,
 * `packages/host-runtime/src/server/worker-turn-temp.ts`), and the host's rule
 * is asked about each such file first, as a `Write` of its bytes there
 * (`promotionNoteGate`), shown whole up to the gate's cap or not at all. A
 * file the rule refuses or cannot check stays in turn temp.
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
import { randomUUID } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { TURN_TEMP_ROOT, type TurnTempPromotionGate } from "@schlessera/brain-host-runtime";
import { WORKER_TMP_MOUNT_ROOTS } from "@schlessera/brain-host-runtime/internal";
import { NATIVE_WRITE_TOOLS } from "./tool-availability.js";

/** Claude's native writers and the input key naming the file each writes. */
const NATIVE_WRITERS: Readonly<Record<string, string>> = Object.fromEntries(
  NATIVE_WRITE_TOOLS.map((name) => [name, name === "NotebookEdit" ? "notebook_path" : "file_path"]),
);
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
 * Where the launcher binds a runtime path the plan restores, read-only: at its
 * own name and at its real path in the host's view (`bindBack` in
 * `maintenanceMounts` and `temporaryRuntimeMounts`,
 * `packages/host-runtime/src/server/worker-launcher.ts`). The real path is
 * resolved on the host as the launcher resolves it; nothing of the worker's
 * view is read. A name the launcher would refuse binds nothing.
 */
function runtimeMounts(requested: unknown): string[] {
  if (typeof requested !== "string" || !isAbsolute(requested) || requested.includes("\0"))
    return [];
  const names = [resolve(requested)];
  try {
    names.push(realpathSync(requested));
  } catch {
    /* Not there: the launcher binds nothing for it, and its name is kept anyway. */
  }
  return names;
}

/**
 * Resolves a turn's immutable `readPaths` into the host mount points the
 * launcher binds read-only (`runtimeMounts`), so callers can cache them once
 * per turn instead of running `realpathSync` on every native write.
 */
export function resolvePlanReadPaths(readPaths: readonly string[] | undefined): readonly string[] {
  return Array.isArray(readPaths) ? readPaths.flatMap(runtimeMounts) : [];
}

/**
 * Whether `named`, as a launched worker reads it, is a place in its own `/tmp`:
 * absolute, below `/tmp`, and neither at, under nor above a brain root, a fixed
 * mount (`WORKER_TMP_MOUNT_ROOTS`) or a runtime path the launcher binds there.
 */
function inWorkerOwnTmp(named: string, mounted: readonly string[]): boolean {
  if (!isAbsolute(named)) return false;
  const path = resolve(named);
  if (path === TURN_TEMP_ROOT || !under(TURN_TEMP_ROOT, path)) return false;
  return ![...mounted, ...WORKER_TMP_MOUNT_ROOTS].some(
    (root) => under(root, path) || under(path, root),
  );
}

/**
 * Whether a native writer's call is beyond the note rule. A target named under
 * one of `shared`, the directories the host names as shared with the worker,
 * is when it lands exactly where it is named and outside the brain at
 * `brainPath`. Any other target is only under the turn's sandbox `plan`, with
 * the live worker's `tmpMounts` known, when it names a place in the worker's
 * own `/tmp` outside the brain root (the host's `brainPath` and the plan's
 * `brain`), the fixed mounts there, every runtime path the plan restores
 * (`readPaths`) and every place the live worker mounts something of the
 * host's at (`tmpMounts`, `LaunchedWorker.tmpMounts`, #6064). False for any
 * other tool, a call that names no file, a name that is relative, holds `..`,
 * starts `~` or holds NUL, a target or brain whose landing place cannot be
 * told, and, with no live worker's mounts, any name in `/tmp`.
 */
export function nativeWriteOutsideBrain(
  toolName: string,
  input: unknown,
  brainPath: string,
  shared: readonly string[],
  plan?: {
    readonly brain?: string;
    readonly readPaths?: readonly string[];
    /** Lazy per-turn resolver for `readPaths` mounts (`resolvePlanReadPaths`). */
    readonly resolvedReadPaths?: () => readonly string[];
  },
  tmpMounts?: readonly string[],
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
  // Without the live worker's own mounts, a place in its `/tmp` cannot be told from one it holds of the host's.
  if (!plan || !Array.isArray(tmpMounts) || !isAbsolute(named)) return false;
  const resolvedNamed = resolve(named);
  if (resolvedNamed === TURN_TEMP_ROOT || !under(TURN_TEMP_ROOT, resolvedNamed)) return false;
  const brains = [brainPath, plan.brain]
    .filter((root): root is string => typeof root === "string" && isAbsolute(root))
    .map((root) => resolve(root));
  if (brains.length === 0) return false;
  const runtime = plan.resolvedReadPaths?.() ?? resolvePlanReadPaths(plan.readPaths);
  return inWorkerOwnTmp(named, [...brains, ...runtime, ...tmpMounts.flatMap(runtimeMounts)]);
}

/** The host's Google note rule, as the bridge offers it (`BackendBridge.googleNoteRule`). */
export type GoogleNoteRule = (write: {
  toolUseId: string;
  toolName: string;
  input: unknown;
}) => Promise<string | null>;

/**
 * The most of a linked file the promotion gate shows the note rule (#6064): far
 * more than a note a model writes in one call, far less than the 128 MiB a
 * promotion may copy. The rule reads the whole of what it is shown; a larger
 * file is shown nothing rather than a prefix it would misjudge.
 */
const PROMOTION_NOTE_GATE_MAX_BYTES = 1024 * 1024;

/**
 * What the gate asks the rule in place of a file too large to show it (#6064):
 * two raw header lines, which never enter a note, so the rule refuses this
 * wherever it judges a write at all. It lets it go only where it judges none,
 * a chat that holds no Gmail content, and there it would let any bytes go.
 */
const NOTE_SCOPE_PROBE = "MIME-Version: 1.0\nContent-Type: text/plain; charset=UTF-8\n";

/**
 * The note rule's gate on promotion (#6062 review F1). A file the answer links
 * in turn temp is copied into the brain once the worker exits
 * (`createTurnTempPromoter`, `packages/host-runtime/src/server/worker-turn-temp.ts`).
 * Before it is, the host's rule is asked about it as a native `Write` of its
 * bytes, decoded as UTF-8, to its destination below
 * `.brain/scratch/turns/<turnId>/`: the same check, card included, as a write
 * the model names there itself. It is shown at most
 * `PROMOTION_NOTE_GATE_MAX_BYTES` of a file, and a file it is not shown whole is
 * copied only where the rule refuses no write at all, which `NOTE_SCOPE_PROBE`
 * asks (#6064), and only as it was before the probe (`createTurnTempPromoter`
 * binds its bytes, #6077). A file the rule refuses, or one it fails on, stays
 * in turn temp, refused as `google_note_rule`; the others are copied. None
 * where no Google host runs: the rule is absent there and every write goes on
 * as before.
 */
export function promotionNoteGate(
  rule: GoogleNoteRule | undefined,
  log: (level: "warn", message: string) => void,
): TurnTempPromotionGate | undefined {
  if (!rule) return undefined;
  const clears = async (destination: string, content: string) => {
    try {
      return (
        (await rule({
          toolUseId: `promotion-${randomUUID()}`,
          // A native write's name: the rule reads its path and its content, and may ask the owner on a card.
          toolName: "Write",
          input: { file_path: destination, content },
        })) === null
      );
    } catch (error) {
      log(
        "warn",
        `The Gmail note rule could not check a file the answer links in turn temp (${error instanceof Error ? error.name : typeof error}); it was not copied into the brain.`,
      );
      return false;
    }
  };
  return {
    reason: "google_note_rule",
    maxBytes: PROMOTION_NOTE_GATE_MAX_BYTES,
    check: ({ destination, content }) => clears(destination, content.toString("utf8")),
    checkUnread: ({ destination }) => clears(destination, NOTE_SCOPE_PROBE),
  };
}
