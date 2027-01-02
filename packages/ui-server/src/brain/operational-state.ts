/** Hosted operational state never belongs in the agent-writable brain (#1649). */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import {
  hasNativeBrainBoundary,
  liveDescendantMounts,
  mountPointsUnder,
  parseMountinfo,
  workerIdentityHelper,
  type MountRow,
  type WorkerPrivateStateReason,
} from "@schlessera/brain-host-runtime/internal";
import type { GovernedUnavailableReason } from "@schlessera/brain-ui-sdk/protocol";
import { journalDatabasePath } from "../db/journal-database.js";

/**
 * Follow filesystem components in order: link/.. must traverse the link
 * first. A missing tail stays as written, so a path not created yet resolves
 * too. Also the Google home's containment checks (#4206).
 */
export function canonical(path: string, links = 0): string {
  if (links > 40) throw new Error("Operational state path has too many symbolic links");
  const parts = (isAbsolute(path) ? path : `${process.cwd()}/${path}`).split("/");
  let current = "/";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (!part || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = current === "/" ? `/${part}` : `${current}/${part}`;
    let info;
    try {
      info = lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (info?.isSymbolicLink()) {
      const target = readlinkSync(next);
      // Keep both the target and remaining components unnormalized. This
      // also handles dangling links selecting a not-yet-created database.
      return canonical(
        `${isAbsolute(target) ? target : `${current}/${target}`}/${parts.slice(i + 1).join("/")}`,
        links + 1,
      );
    }
    current = next;
  }
  return current;
}
/**
 * A deny check, under the deny-direction rule (#3422): a brain at `/` holds
 * every absolute path, so all state counts as inside it.
 */
export const within = (root: string, path: string) =>
  isWithin(root, path, { trailingSeparator: "boundary" });

/**
 * A walk always finishes its first 200,000 entries, as it did when that was
 * its bound. Beyond them it goes on only while the whole check is within its
 * time budget, so a larger stable tree verifies and no tree holds the caller
 * without end. The walk is synchronous: the budget is what the check may
 * block. Boot serves nothing yet and gets the longer one.
 */
const UNTIMED_ENTRIES = 200_000;
export const ALIAS_CHECK_BUDGET_MS = 5_000;
export const BOOT_ALIAS_CHECK_BUDGET_MS = 60_000;
/** Complete attempts at one path; each starts from the filesystem as it then is. */
const ATTEMPTS = 3;
/** Rounds of re-reading changed directories before an attempt gives up on a settled view. */
const SETTLE_ROUNDS = 8;

/** Another attempt cannot fit where this one ran out. */
class AliasBudgetExceeded extends Error {}

type AliasScan = { scans: number; entries: number };
type Identity = { dev: number | bigint; ino: number | bigint };
const identity = (info: Identity) => `${info.dev}:${info.ino}`;
const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
/** What a rename or removal between a listing and its use looks like. */
const vanished = (error: unknown) =>
  ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");

/**
 * Entries of one directory tree, read so that finding nothing proves nothing
 * was there. An entry renamed during the walk can miss every listing, so each
 * directory keeps the identity and change stamps it had before it was listed.
 * `settle` compares them all again and re-reads the directories that changed,
 * until one round sees every directory unchanged: all listings then described
 * the tree at once. A change within the filesystem clock's own resolution of
 * that comparison is not seen.
 */
function stableTree(
  root: string,
  visit: (info: Identity & { nlink: number }, directory: boolean) => boolean,
  within: { counts?: AliasScan; deadline: number },
) {
  type Stamp = Identity & { path: Buffer; depth: number; mtimeNs: bigint; ctimeNs: bigint };
  const stamps = new Map<string, Stamp>();
  let entries = 0;
  const overBudget = () =>
    new AliasBudgetExceeded(
      `Operational state alias verification exceeds its time budget after ${entries} entries`,
    );
  const open = (path: Buffer, listed?: Identity): number | undefined => {
    let fd: number;
    try {
      fd = openSync(path, DIRECTORY);
    } catch (error) {
      // Its parent changed with it and is read again.
      if (listed && vanished(error)) return undefined;
      throw error;
    }
    return fd;
  };
  /** Lists an opened directory; true once `visit` found what it looks for. */
  function list(fd: number, path: Buffer, depth: number): boolean {
    if (depth > 256)
      throw new Error("Operational state alias verification exceeds the directory depth bound");
    const before = fstatSync(fd, { bigint: true });
    const key = path.toString("latin1");
    const { dev, ino, mtimeNs, ctimeNs } = before;
    stamps.set(key, { path, depth, dev, ino, mtimeNs, ctimeNs });
    for (const name of readdirSync(`/proc/self/fd/${fd}`, { encoding: "buffer" })) {
      if (within.counts) within.counts.entries++;
      if (
        ++entries > UNTIMED_ENTRIES &&
        entries % 1024 === 0 &&
        performance.now() > within.deadline
      )
        throw overBudget();
      const entry = Buffer.concat([Buffer.from(`/proc/self/fd/${fd}/`), name]);
      let info;
      try {
        info = lstatSync(entry);
      } catch (error) {
        if (!vanished(error)) throw error;
        // Gone since the listing. Whether it is gone or moved, this directory
        // changed, and the next round reads it and its new place again.
        stamps.get(key)!.ctimeNs = -1n;
        continue;
      }
      const directory = info.isDirectory();
      if (visit(info, directory)) return true;
      if (!directory) continue;
      const child = Buffer.concat([path, Buffer.from("/"), name]);
      const known = stamps.get(child.toString("latin1"));
      // Read already and compared by its own stamp; a different directory there is new.
      if (known && identity(known) === identity(info)) continue;
      const childFd = open(entry, info);
      if (childFd === undefined || identity(fstatSync(childFd)) !== identity(info)) {
        if (childFd !== undefined) closeSync(childFd);
        stamps.get(key)!.ctimeNs = -1n;
        continue;
      }
      try {
        if (list(childFd, child, depth + 1)) return true;
      } finally {
        closeSync(childFd);
      }
    }
    return false;
  }
  function read(path: Buffer, depth: number): boolean {
    const fd = open(path)!;
    try {
      return list(fd, path, depth);
    } finally {
      closeSync(fd);
    }
  }
  /** Directories that are no longer as they were listed. */
  function changed(): Stamp[] {
    const stale: Stamp[] = [];
    for (const [key, stamp] of stamps) {
      let now;
      try {
        now = lstatSync(stamp.path, { bigint: true });
      } catch (error) {
        if (!vanished(error) || stamp.depth === 0) throw error;
        stamps.delete(key);
        // Its parent is stale too, unless this whole subtree went.
        const parent = stamps.get(dirname(key));
        if (parent) parent.ctimeNs = -1n;
        stale.push(stamp);
        continue;
      }
      if (
        now.dev !== stamp.dev ||
        now.ino !== stamp.ino ||
        now.mtimeNs !== stamp.mtimeNs ||
        now.ctimeNs !== stamp.ctimeNs
      )
        stale.push(stamp);
    }
    return stale;
  }
  return {
    read: () => read(Buffer.from(root), 0),
    /** True once found; false once a whole round changed nothing. Throws while the tree keeps changing. */
    settle(): boolean {
      for (let round = 0; round < SETTLE_ROUNDS; round++) {
        const stale = changed();
        if (!stale.length) return false;
        if (entries > UNTIMED_ENTRIES && performance.now() > within.deadline) throw overBudget();
        for (const { path, depth } of stale) {
          try {
            if (read(path, depth)) return true;
          } catch (error) {
            if (!vanished(error) || depth === 0) throw error;
            stamps.delete(path.toString("latin1"));
          }
        }
      }
      throw new Error("Operational state alias directories kept changing while they were verified");
    },
    unchanged: () => changed().length === 0,
  };
}

/** An outside name does not move an inode out of the brain if another name or a bind mount remains there. */
function hasBrainAlias(
  brain: string,
  path: string,
  descendants: boolean,
  within: { counts?: AliasScan; deadline: number },
): boolean {
  if (within.counts) within.counts.scans++;
  let state = lstatSync(path, { throwIfNoEntry: false });
  const existing = Boolean(state);
  while (!state && path !== "/") {
    path = dirname(path);
    state = lstatSync(path, { throwIfNoEntry: false });
  }
  if (!state || (!state.isFile() && !state.isDirectory())) return false;
  const mounted = mountPointsUnder(brain).length > 0;
  const identities = new Set<string>();
  if (mounted || (state.isFile() && state.nlink > 1)) identities.add(identity(state));
  // Only the named private storage is recursive. Its configured parent is
  // checked by identity without traversing unrelated host siblings.
  const store =
    descendants && existing && state.isDirectory()
      ? stableTree(
          path,
          (info, directory) => {
            if (mounted || (!directory && info.nlink > 1)) identities.add(identity(info));
            return false;
          },
          within,
        )
      : undefined;
  store?.read();
  store?.settle();
  if (!identities.size) return false;
  let root;
  try {
    root = lstatSync(brain);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (identities.has(identity(root))) return true;
  const tree = stableTree(brain, (info) => identities.has(identity(info)), within);
  if (tree.read() || tree.settle()) return true;
  // Something moved into the private storage meanwhile was compared with nothing.
  if (store && !store.unchanged())
    throw new Error("Operational state changed while the brain was compared with it");
  return false;
}

export interface OperationalStateLayout {
  brainPath: string;
  dbPath?: string;
  privateStatePaths?: readonly { setting: string; path: string }[];
}
/** What the server and cron both derive the private-state layout from (#4498). */
export interface PrivateStateLayoutInput {
  /** `DB_PATH`; `""` and `:memory:` are ephemeral. */
  dbPath: string;
  /** `BRAIN_UI_NATIVE_BRAIN_LEASE_PATH`, when configured. */
  nativeLeasePath?: string;
  /** `BRAIN_UI_INBOX_POKE_TOKEN_FILE`, when configured. */
  pokeTokenFile?: string | null;
  /** Resolved compute settings (`resolveComputeConfig`). */
  compute: { keys: Readonly<Record<string, readonly string[]>>; stateDir: string | null };
  /**
   * The server's fresh temporary journal directory for an ephemeral
   * database. Cron cannot share it and does not check it.
   */
  ephemeralJournalRoot?: string;
}

export interface PrivateStateLayout {
  ephemeral: boolean;
  nativeLeasePath: string;
  /** Absent for an ephemeral database without a supplied journal root. */
  journalRoot?: string;
  /** The compute state directory, only when compute is configured. */
  computeStateDir?: string;
  privateStatePaths: { setting: string; path: string }[];
}

/**
 * The one derivation of `privateStatePaths` for the server, both cron entry
 * points and cron module discovery (#4498). Reads only whether an existing
 * compute state directory is present; creates nothing.
 */
export function privateStateLayout(input: PrivateStateLayoutInput): PrivateStateLayout {
  const ephemeral = input.dbPath === "" || input.dbPath === ":memory:";
  const nativeLeasePath = resolve(input.nativeLeasePath ?? `${input.dbPath}.native-leases.sqlite`);
  const journalRoot = ephemeral
    ? input.ephemeralJournalRoot
    : join(dirname(resolve(input.dbPath)), `${basename(input.dbPath)}.journal`);
  const privateStatePaths = input.pokeTokenFile
    ? [{ setting: "BRAIN_UI_INBOX_POKE_TOKEN_FILE", path: input.pokeTokenFile }]
    : [];
  if (journalRoot)
    privateStatePaths.push(
      { setting: "Storage transfer cache", path: `${journalRoot}.storage-cache` },
      { setting: "turn journal", path: journalRoot },
    );
  privateStatePaths.push({ setting: "BRAIN_UI_NATIVE_BRAIN_LEASE_PATH", path: nativeLeasePath });
  // The host web executor's per-session private directories (#3686): host
  // operational state beside the journal, refused inside the brain and masked
  // from workers like the rest.
  if (journalRoot)
    privateStatePaths.push({ setting: "web executor state", path: `${journalRoot}.web-executor` });
  // Hosted external compute state (#3108, ruling R5): host operational state
  // beside the database. An unconfigured host (no bound credential, no
  // earlier state) has none, so it boots exactly as before hosted compute.
  const { stateDir } = input.compute;
  const computeConfigured =
    Object.keys(input.compute.keys).length > 0 || (stateDir !== null && existsSync(stateDir));
  const computeStateDir = stateDir && computeConfigured ? stateDir : undefined;
  if (computeStateDir)
    privateStatePaths.push({ setting: "BRAIN_UI_COMPUTE_STATE_DIR", path: computeStateDir });
  return {
    ephemeral,
    nativeLeasePath,
    ...(journalRoot ? { journalRoot } : {}),
    ...(computeStateDir ? { computeStateDir } : {}),
    privateStatePaths,
  };
}

/** Include real SQLite sidecars and the separately derived quarantine location. */
type StatePath = { setting: string; path: string | (() => string) };
const statePath = (entry: StatePath): string =>
  typeof entry.path === "string" ? entry.path : entry.path();
function statePaths(input: OperationalStateLayout): StatePath[] {
  const database = input.dbPath && input.dbPath !== ":memory:" ? input.dbPath : undefined;
  return [
    ...(database
      ? [
          { setting: "DB_PATH", path: database },
          ...["-wal", "-shm"].map((suffix) => ({
            setting: "DB_PATH",
            path: () => `${canonical(database)}${suffix}`,
          })),
        ]
      : []),
    // The journal's own database file and its sidecars (#2789).
    ...(database
      ? ["", "-wal", "-shm"].map((suffix) => ({
          setting: "DB_PATH",
          path: () => canonical(`${journalDatabasePath(input.dbPath!)}${suffix}`),
        }))
      : []),
    ...(input.dbPath === ":memory:"
      ? [{ setting: "TMPDIR", path: `${tmpdir()}/brain-ui-quarantine` }]
      : []),
    ...(input.dbPath !== undefined && input.dbPath !== ":memory:"
      ? [
          {
            setting: "DB_PATH quarantine",
            path: join(dirname(resolve(input.dbPath)), "brain-ui-quarantine"),
          },
        ]
      : []),
    ...(input.privateStatePaths ?? []),
  ];
}

/** Every state path of a layout, resolved now: the roots launch qualification judges (#4301). */
export function operationalStatePaths(
  input: OperationalStateLayout,
): { setting: string; path: string }[] {
  return statePaths(input).map((entry) => ({ setting: entry.setting, path: statePath(entry) }));
}

/**
 * Keep the configured directory masks and also cover resolved targets and
 * private siblings. A path changing while it is resolved is tried again; a
 * mask that cannot be derived refuses by name, never drops out of the list.
 */
export function operationalStateMasks(input: OperationalStateLayout): string[] {
  const masks = new Set<string>();
  for (const entry of statePaths(input)) {
    let found: string[];
    try {
      found = attempted(() => {
        const path = statePath(entry),
          resolved = canonical(path);
        return [
          canonical(dirname(path)),
          dirname(resolved),
          ...(lstatSync(resolved, { throwIfNoEntry: false })?.isDirectory() ? [resolved] : []),
        ];
      });
    } catch (error) {
      throw refusalError(unverified(error));
    }
    for (const mask of found) masks.add(mask);
  }
  return [...masks];
}

/** The unavailable reasons that refuse `strict` as well as `governed`: no turn starts, so no status offers a fallback (#4502). */
const PRIVATE_STATE_REASONS: ReadonlySet<string> = new Set<WorkerPrivateStateReason>([
  "private_state_unverified",
  "private_state_exposed",
  "private_state_in_brain",
  "database_in_brain",
]);
export const isPrivateStateReason = (reason: unknown): reason is WorkerPrivateStateReason =>
  typeof reason === "string" && PRIVATE_STATE_REASONS.has(reason);

export interface OperationalStateRefusal {
  available: false;
  reason: GovernedUnavailableReason;
  detail: string;
  /** Internal cause; non-enumerable so availability/status retain their wire shape. */
  cause?: unknown;
}

/** Local POSIX filesystems whose superblock/subvolume boundary forbids cross-root hard links (`EXDEV`). */
export const SUPPORTED_BOUNDARY_FSTYPES: ReadonlySet<string> = new Set([
  "btrfs",
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "tmpfs",
  "zfs",
  "f2fs",
]);

/** Descriptor-anchored filesystem identity of an existing path or its nearest existing ancestor (#4301). */
export interface PathIdentity {
  /** Canonical path that was actually opened (equals requested path when `existed` is true). */
  readonly target: string;
  /** Whether the requested path itself existed when opened. */
  readonly existed: boolean;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly isDirectory: boolean;
  readonly mntId: number;
  readonly row: MountRow;
}

export type StateBoundaryWalkReason =
  | "unsupported_platform"
  | "brain_boundary"
  | "shared_volume"
  | "unsupported_filesystem"
  | "mount_alias"
  | "identity_read_failed";

export type StateBoundaryEvaluation =
  | { readonly kind: "refused"; readonly refusal: OperationalStateRefusal }
  | { readonly kind: "walk"; readonly reason: StateBoundaryWalkReason; readonly detail: string }
  | {
      readonly kind: "qualified";
      readonly fingerprint: string;
      readonly resolvedPaths: readonly { setting: string; path: string }[];
    };

export interface StateBoundaryOptions {
  platform?: NodeJS.Platform;
  hasBrainBoundary?: (brain: string) => boolean;
  readMountinfo?: () => readonly MountRow[] | undefined;
  observeIdentity?: (path: string, rows: readonly MountRow[]) => PathIdentity;
  /** Previously observed canonical state paths pinned across symlink retargeting (#4301). */
  pinnedPaths?: readonly { setting: string; path: string }[];
}

const O_PATH = 0o10000000;

/** Open a symlink-free path (or its nearest existing ancestor) once and read dev, ino and mount row from that fd. */
export function observePathIdentity(path: string, rows: readonly MountRow[]): PathIdentity {
  let target = path;
  let existed = true;
  let fd: number | undefined;
  for (;;) {
    try {
      fd = openSync(target, O_PATH | constants.O_NOFOLLOW);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && target !== "/") {
        existed = false;
        target = dirname(target);
        continue;
      }
      throw error;
    }
  }
  try {
    const opened = readlinkSync(`/proc/self/fd/${fd}`);
    if (opened !== target)
      throw new Error(`Operational state identity target ${target} resolved to ${opened}`);
    const info = fstatSync(fd, { bigint: true });
    if (info.isSymbolicLink())
      throw new Error(`Operational state identity target ${target} is a symbolic link`);
    const match = /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"));
    if (!match) throw new Error(`Mount id unavailable for ${target}`);
    const mntId = Number(match[1]);
    const row = rows.find((candidate) => candidate.id === mntId);
    if (!row) throw new Error(`Mount id ${mntId} for ${target} is absent from mountinfo`);
    if (!within(row.point, target))
      throw new Error(`Mount point ${row.point} for id ${mntId} does not contain ${target}`);
    return {
      target,
      existed,
      dev: info.dev,
      ino: info.ino,
      isDirectory: info.isDirectory(),
      mntId,
      row,
    };
  } finally {
    closeSync(fd);
  }
}

function stateInBrainRefusal(
  setting: string,
  location: "resolves inside" | "has an inode alias inside",
): OperationalStateRefusal {
  return {
    available: false,
    reason: setting === "DB_PATH" ? "database_in_brain" : "private_state_in_brain",
    detail: `OperationalStateInBrainError: ${setting} ${location} the brain; stop the server, move the state directory outside the brain (including database WAL/SHM and quarantine siblings), remove any state aliases from the brain, point ${setting === "DB_PATH quarantine" ? "DB_PATH" : setting} at the moved path, then restart. Do not remove the worker masks.`,
  };
}

/**
 * Record every currently resolved state path monotonically so symlink retargeting
 * cannot drop an already-open database or its SQLite sidecars from later checks (#4301).
 */
export function recordPinnedStatePaths(
  input: OperationalStateLayout,
  pinned: Map<string, string>,
): readonly { setting: string; path: string }[] {
  let brain: string | undefined;
  try {
    brain = canonical(input.brainPath);
  } catch {
    brain = undefined;
  }
  const current = new Set<string>();
  const add = (setting: string, resolved: string, isCurrent: boolean) => {
    if (isCurrent) current.add(resolved);
    if (!pinned.has(resolved)) pinned.set(resolved, setting);
    if (
      setting === "DB_PATH" &&
      !resolved.endsWith("-wal") &&
      !resolved.endsWith("-shm") &&
      !resolved.endsWith("-journal")
    ) {
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        const sibling = `${resolved}${suffix}`;
        if (isCurrent) current.add(sibling);
        if (!pinned.has(sibling)) pinned.set(sibling, setting);
      }
    }
  };
  for (const entry of statePaths(input)) {
    try {
      const raw = statePath(entry);
      const resolved = canonical(raw);
      const parentResolved = canonical(dirname(raw));
      // Never pin a refused in-brain target: fixing the symlink must recover
      // automatically on the next admission without a server restart.
      if (brain === undefined || within(brain, resolved) || within(brain, parentResolved)) continue;
      add(entry.setting, resolved, true);
    } catch {
      /* Refused by containment or unverified checks on evaluation. */
    }
  }
  const extra: { setting: string; path: string }[] = [];
  for (const [path, setting] of pinned) {
    if (!current.has(path)) extra.push({ setting, path });
  }
  return extra;
}

function mountSummary(row: MountRow) {
  return {
    id: row.id,
    parent: row.parent,
    sb: row.sb,
    root: row.root,
    point: row.point,
    fstype: row.fstype,
    options: [...row.options],
  };
}

function backingPath(path: string, row: MountRow): string {
  if (!within(row.point, path))
    throw new Error(`Mount point ${row.point} for id ${row.id} does not contain ${path}`);
  const rest = path === row.point ? "" : row.point === "/" ? path : path.slice(row.point.length);
  return row.root === "/" ? rest || "/" : `${row.root}${rest}`;
}

/**
 * Decide whether the host's filesystem/subvolume topology proves hard-link isolation
 * between the brain and every declared operational state root (#4301). Always checks
 * symlink and lexical containment first; any missing guarantee or unreadable identity
 * fails closed to `"walk"`.
 */
export function evaluateStateBoundary(
  input: OperationalStateLayout,
  options: StateBoundaryOptions = {},
): StateBoundaryEvaluation {
  let brain: string;
  try {
    brain = canonical(input.brainPath);
  } catch (error) {
    // Delegate canonical() errors to operationalStateRefusal so its retry and
    // per-entry refusal precedence remain intact.
    return {
      kind: "walk",
      reason: "identity_read_failed",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const entries: {
    setting: string;
    raw: string;
    resolved: string;
    parentResolved: string;
    resolvedParent: string;
  }[] = [];
  const seenResolved = new Set<string>();
  const resolvedPaths: { setting: string; path: string }[] = [];
  const allEntries: StatePath[] = [
    ...statePaths(input),
    ...(options.pinnedPaths ?? []).map((entry) => ({ setting: entry.setting, path: entry.path })),
  ];
  let canonicalError: string | undefined;
  for (const entry of allEntries) {
    let raw: string;
    let resolved: string;
    let parentResolved: string;
    try {
      raw = statePath(entry);
      resolved = canonical(raw);
      parentResolved = canonical(dirname(raw));
    } catch (error) {
      // Keep scanning remaining entries so an unreadable earlier path never hides
      // a confirmed containment refusal, then fall back to the walk's retry loop.
      canonicalError ??= error instanceof Error ? error.message : String(error);
      continue;
    }
    if (within(brain, resolved) || within(brain, parentResolved)) {
      return { kind: "refused", refusal: stateInBrainRefusal(entry.setting, "resolves inside") };
    }
    entries.push({
      setting: entry.setting,
      raw,
      resolved,
      parentResolved,
      resolvedParent: dirname(resolved),
    });
    if (!seenResolved.has(resolved)) {
      seenResolved.add(resolved);
      resolvedPaths.push({ setting: entry.setting, path: resolved });
    }
  }
  if (canonicalError !== undefined) {
    return { kind: "walk", reason: "identity_read_failed", detail: canonicalError };
  }
  if (!entries.length) {
    return {
      kind: "walk",
      reason: "brain_boundary",
      detail: "no operational state paths declared",
    };
  }
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return {
      kind: "walk",
      reason: "unsupported_platform",
      detail: `filesystem boundary proof requires Linux (found ${platform})`,
    };
  }
  const hasBoundary = options.hasBrainBoundary ?? hasNativeBrainBoundary;
  let brainBoundaryOk = false;
  try {
    brainBoundaryOk = hasBoundary(brain);
  } catch (error) {
    return {
      kind: "walk",
      reason: "identity_read_failed",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (!brainBoundaryOk) {
    return {
      kind: "walk",
      reason: "brain_boundary",
      detail: "brain does not carry a verified native subvolume boundary",
    };
  }
  let rows: readonly MountRow[] | undefined;
  try {
    rows = options.readMountinfo
      ? options.readMountinfo()
      : parseMountinfo(readFileSync("/proc/self/mountinfo", "utf8"));
  } catch (error) {
    return {
      kind: "walk",
      reason: "identity_read_failed",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (!rows?.length) {
    return { kind: "walk", reason: "identity_read_failed", detail: "host mount table is empty" };
  }
  const observe = options.observeIdentity ?? observePathIdentity;
  let brainId: PathIdentity;
  let brainDescendants: MountRow[];
  try {
    brainId = observe(brain, rows);
    if (!brainId.existed || !brainId.isDirectory || !within(brainId.row.point, brainId.target)) {
      return {
        kind: "walk",
        reason: "identity_read_failed",
        detail: "brain root identity or mount point is inconsistent",
      };
    }
    brainDescendants = liveDescendantMounts(rows, brain);
  } catch (error) {
    return {
      kind: "walk",
      reason: "identity_read_failed",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (!SUPPORTED_BOUNDARY_FSTYPES.has(brainId.row.fstype)) {
    return {
      kind: "walk",
      reason: "unsupported_filesystem",
      detail: `brain filesystem ${brainId.row.fstype} is not supported for boundary proof`,
    };
  }
  for (const desc of brainDescendants) {
    if (!SUPPORTED_BOUNDARY_FSTYPES.has(desc.fstype)) {
      return {
        kind: "walk",
        reason: "unsupported_filesystem",
        detail: `brain descendant mount ${desc.point} uses unsupported filesystem ${desc.fstype}`,
      };
    }
  }
  const brainDescSbs = new Set(brainDescendants.map((desc) => desc.sb));
  const observedTargets: {
    setting: string;
    raw: string;
    target: string;
    observed: string;
    existed: boolean;
    isDirectory: boolean;
    dev: string;
    ino: string | null;
    mntId: number;
    sb: string;
    root: string;
    point: string;
    fstype: string;
  }[] = [];
  const stateDescendantMap = new Map<string, ReturnType<typeof mountSummary>>();
  const checkedStateDirs = new Set<string>();
  for (const entry of entries) {
    const targets = [...new Set([entry.resolved, entry.parentResolved, entry.resolvedParent])];
    for (const target of targets) {
      let id: PathIdentity;
      try {
        id = observe(target, rows);
        if (!within(id.row.point, id.target))
          throw new Error(`Mount point ${id.row.point} does not contain ${id.target}`);
      } catch (error) {
        return {
          kind: "walk",
          reason: "identity_read_failed",
          detail: error instanceof Error ? error.message : String(error),
        };
      }
      if (!SUPPORTED_BOUNDARY_FSTYPES.has(id.row.fstype)) {
        return {
          kind: "walk",
          reason: "unsupported_filesystem",
          detail: `${entry.setting} filesystem ${id.row.fstype} is not supported for boundary proof`,
        };
      }
      if (id.dev === brainId.dev) {
        return {
          kind: "walk",
          reason: "shared_volume",
          detail: `${entry.setting} shares device ${id.dev} with the brain`,
        };
      }
      if (id.row.sb === brainId.row.sb) {
        if (brainId.row.fstype !== "btrfs" || id.row.fstype !== "btrfs") {
          return {
            kind: "walk",
            reason: "shared_volume",
            detail: `${entry.setting} shares superblock ${id.row.sb} with the brain`,
          };
        }
        const brainBacking = backingPath(brainId.target, brainId.row);
        const targetBacking = backingPath(id.target, id.row);
        if (within(brainBacking, targetBacking) || within(targetBacking, brainBacking)) {
          return {
            kind: "walk",
            reason: "mount_alias",
            detail: `${entry.setting} backing path ${targetBacking} overlaps brain backing path ${brainBacking} on superblock ${id.row.sb}`,
          };
        }
      }
      if (brainDescSbs.has(id.row.sb)) {
        return {
          kind: "walk",
          reason: "mount_alias",
          detail: `${entry.setting} shares superblock ${id.row.sb} with a mount under the brain`,
        };
      }
      observedTargets.push({
        setting: entry.setting,
        raw: entry.raw,
        target,
        observed: id.target,
        existed: id.existed,
        isDirectory: id.isDirectory,
        dev: String(id.dev),
        ino: id.isDirectory ? String(id.ino) : null,
        mntId: id.mntId,
        sb: id.row.sb,
        root: id.row.root,
        point: id.row.point,
        fstype: id.row.fstype,
      });
      if (
        target === entry.resolved &&
        id.existed &&
        id.isDirectory &&
        !checkedStateDirs.has(id.target)
      ) {
        checkedStateDirs.add(id.target);
        let descendants: MountRow[];
        try {
          descendants = liveDescendantMounts(rows, id.target);
        } catch (error) {
          return {
            kind: "walk",
            reason: "identity_read_failed",
            detail: error instanceof Error ? error.message : String(error),
          };
        }
        for (const desc of descendants) {
          if (!SUPPORTED_BOUNDARY_FSTYPES.has(desc.fstype)) {
            return {
              kind: "walk",
              reason: "unsupported_filesystem",
              detail: `${entry.setting} descendant mount ${desc.point} uses unsupported filesystem ${desc.fstype}`,
            };
          }
          if (desc.sb === brainId.row.sb || brainDescSbs.has(desc.sb)) {
            return {
              kind: "walk",
              reason: "mount_alias",
              detail: `${entry.setting} descendant mount ${desc.point} shares superblock ${desc.sb} with the brain`,
            };
          }
          stateDescendantMap.set(`${desc.id}:${desc.point}`, mountSummary(desc));
        }
      }
    }
  }
  const byMount = (a: ReturnType<typeof mountSummary>, b: ReturnType<typeof mountSummary>) =>
    a.point.localeCompare(b.point) || a.id - b.id;
  const payload = {
    brain: {
      path: brain,
      dev: String(brainId.dev),
      ino: String(brainId.ino),
      mntId: brainId.mntId,
      sb: brainId.row.sb,
      root: brainId.row.root,
      point: brainId.row.point,
      fstype: brainId.row.fstype,
    },
    brainDescendants: brainDescendants.map(mountSummary).sort(byMount),
    targets: observedTargets.sort(
      (a, b) =>
        a.setting.localeCompare(b.setting) ||
        a.raw.localeCompare(b.raw) ||
        a.target.localeCompare(b.target),
    ),
    stateDescendants: [...stateDescendantMap.values()].sort(byMount),
  };
  const fingerprint = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return { kind: "qualified", fingerprint, resolvedPaths };
}

/** Check one path; another path's incomplete scan cannot hide a confirmed exposure. */
function checkOperationalPath(
  brain: string,
  entry: StatePath,
  scan: { counts?: AliasScan; deadline: number },
): OperationalStateRefusal | undefined {
  const { setting } = entry,
    path = statePath(entry);
  // Both the state file and its directory matter: sibling WAL/quarantine data
  // share that directory, while a file itself can be a link into the brain.
  const resolved = canonical(path);
  const location =
    within(brain, resolved) || within(brain, canonical(dirname(path)))
      ? "resolves inside"
      : hasBrainAlias(brain, resolved, true, scan) ||
          hasBrainAlias(brain, canonical(dirname(path)), false, scan) ||
          hasBrainAlias(brain, dirname(resolved), false, scan)
        ? "has an inode alias inside"
        : undefined;
  if (location) {
    return stateInBrainRefusal(setting, location);
  }
}

function unverified(cause: unknown): OperationalStateRefusal {
  return Object.defineProperty(
    {
      available: false as const,
      reason: "private_state_unverified" as const,
      detail: `OperationalStateAliasVerificationUnavailable: ${cause instanceof Error ? cause.message : String(cause)}; boot or turn admission is refused until a later check can verify private state.`,
    },
    "cause",
    { value: cause },
  );
}

/** Runs `check` again after a failure, within the bound every private-state check shares. */
function attempted<T>(check: () => T): T {
  for (let attempt = 1; ; attempt++) {
    try {
      return check();
    } catch (error) {
      if (attempt === ATTEMPTS || error instanceof AliasBudgetExceeded) throw error;
    }
  }
}

/** Retry each complete identity comparison, including destinations already visited. */
export function operationalStateRefusal(
  input: OperationalStateLayout,
  counts?: AliasScan,
  budgetMs: number = ALIAS_CHECK_BUDGET_MS,
): OperationalStateRefusal | undefined {
  const scan = { counts, deadline: performance.now() + budgetMs };
  let brain: string;
  try {
    brain = attempted(() => canonical(input.brainPath));
  } catch (error) {
    return unverified(error);
  }
  let incomplete: OperationalStateRefusal | undefined;
  for (const entry of statePaths(input)) {
    try {
      const refusal = attempted(() => checkOperationalPath(brain, entry, scan));
      if (refusal) return refusal;
    } catch (error) {
      incomplete ??= unverified(error);
    }
  }
  return incomplete;
}

/** Refuse before opening state, reconciling manifests or evaluating any brain code. */
export function assertOperationalStateOutsideBrain(
  input: OperationalStateLayout,
  budgetMs?: number,
): void {
  const refusal = operationalStateRefusal(input, undefined, budgetMs);
  if (refusal) throw refusalError(refusal);
}

function refusalError(refusal: OperationalStateRefusal): Error {
  const error = new Error(
    refusal.detail,
    refusal.reason === "private_state_unverified" ? { cause: refusal.cause } : undefined,
  );
  error.name =
    refusal.reason === "private_state_unverified"
      ? "OperationalStateAliasVerificationUnavailable"
      : "OperationalStateInBrainError";
  // An embedder can show the same diagnostic even though a refused app has no HTTP listener.
  return Object.assign(error, { status: refusal });
}

/**
 * A running turn's host-side brain read follows the latest completed isolation
 * check (#4496). Reads that verdict only; no check runs here. The refusal
 * reaches the agent, so it names the reason and leaves the host's paths to status.
 */
export function assertIsolatedRead(
  isolationRefusal: (() => OperationalStateRefusal | undefined) | undefined,
): void {
  const refusal = isolationRefusal?.();
  if (!refusal) return;
  throw Object.assign(
    new Error(
      `${refusal.reason}: ${
        refusal.reason === "private_state_unverified"
          ? "the latest isolation check could not verify that the host's private state is outside the brain"
          : "the latest isolation check found the host's private state inside the brain"
      }. Reads of the live brain are refused until a later check verifies it.`,
    ),
    { reason: refusal.reason },
  );
}

/** Concrete host state used only by the server's existing worker identity probe. */
export interface WorkerProbeState extends Omit<OperationalStateLayout, "brainPath"> {
  /** @internal Already selected by createApp; revalidated before each probe. */
  identitySentinelDirectory?: string;
}

/** Never place a helper's private proof input in a checkpointable brain. */
export function workerIdentitySentinelDirectory(
  brainPath: string,
  state: WorkerProbeState = {},
): string | undefined {
  if (!workerIdentityHelper()) return undefined;
  const selected =
    state.identitySentinelDirectory ??
    (state.dbPath && state.dbPath !== ":memory:"
      ? dirname(canonical(state.dbPath))
      : (() => {
          const lease = state.privateStatePaths?.find(
            (entry) => entry.setting === "BRAIN_UI_NATIVE_BRAIN_LEASE_PATH",
          );
          return lease ? dirname(canonical(lease.path)) : undefined;
        })());
  if (!selected)
    throw new Error(
      "Worker identity qualification requires trusted server state outside the brain",
    );
  const directory = canonical(selected);
  if (!lstatSync(directory).isDirectory())
    throw new Error("Worker identity qualification requires an existing server state directory");
  assertOperationalStateOutsideBrain({
    brainPath,
    privateStatePaths: [
      { setting: "worker identity sentinel", path: join(directory, ".worker-identity-probe") },
    ],
  });
  return directory;
}
