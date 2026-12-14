/** Shared ledger and pre-exec attachment. Keep server admission dependencies out of the bootstrap. */
import type { Database } from "bun:sqlite";
import { createRequire } from "node:module";
import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { parseProcStat, type ProcStat } from "./proc-identity.js";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { MaintenanceTempDomain } from "@schlessera/brain-ui-sdk/internal";

interface Identity {
  pid: number;
  start: string;
  boot: string;
  namespace: string;
}
export interface Entry {
  id: string;
  bytes: number;
  owner: string;
  worker: string | null;
  released: number;
  kind?: string | null;
}
export interface MaintenanceTempReservation {
  readonly id: string;
  readonly directory: string;
  readonly statePath?: string;
  /** The bootstrap attaches its own PID before exec; no repository code has run. */
  release(): void;
}

export const directory = () => `/tmp/brain-maintenance-budget-${process.getuid?.() ?? 0}`;
export function identity(pid = process.pid): Identity {
  const line = readFileSync(`/proc/${pid}/stat`, "utf8");
  let start: string;
  try {
    start = parseProcStat(line).start;
  } catch {
    throw new Error("maintenance admission requires Linux process start identities");
  }
  return {
    pid,
    start,
    boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    namespace: readlinkSync(`/proc/${pid}/ns/pid`),
  };
}
export function alive(value: string): boolean {
  const saved = JSON.parse(value) as Identity;
  try {
    if (saved.boot !== readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()) return false;
    // A shared ledger must not reinterpret an unrelated PID in another PID
    // namespace as positively dead ownership. Unknown ownership stays held.
    if (saved.namespace !== readlinkSync("/proc/self/ns/pid")) return true;
    const line = readFileSync(`/proc/${saved.pid}/stat`, "utf8");
    let stat: ProcStat;
    try {
      stat = parseProcStat(line);
    } catch {
      throw new Error("maintenance process ownership cannot be verified");
    }
    return stat.state !== "Z" && stat.state !== "X" && stat.start === saved.start;
  } catch (error) {
    // Only positively dead ownership is recovered. Restricted procfs refuses
    // admission instead of forgetting a live command's reservation.
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" ||
      (error as NodeJS.ErrnoException).code === "ESRCH"
    ) {
      // hidepid can conceal a live process as ENOENT. Only the kernel's
      // ESRCH confirms death; a live or inaccessible identity stays held.
      try {
        process.kill(saved.pid, 0);
        return true;
      } catch (signalError) {
        if ((signalError as NodeJS.ErrnoException).code === "ESRCH") return false;
        if ((signalError as NodeJS.ErrnoException).code === "EPERM") return true;
        throw signalError;
      }
    }
    throw error;
  }
}
/** Canonical state identity also works before the UI database is provisioned. */
export function sharedState(domain: MaintenanceTempDomain) {
  if (!isAbsolute(domain.statePath) || domain.statePath === ":memory:")
    throw new Error("maintenance shared state must be an absolute host path");
  let statePath: string;
  try {
    statePath = realpathSync(domain.statePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    statePath = join(realpathSync(dirname(domain.statePath)), basename(domain.statePath));
  }
  const parent = dirname(statePath);
  const state = lstatSync(statePath, { throwIfNoEntry: false });
  if (state && !state.isFile())
    throw new Error("maintenance state identity must be a regular host file");
  // Preserve existing operational-state access. No chmod/chown of UI state,
  // no new authority for a caller that cannot already write that state.
  accessSync(
    state ? statePath : parent,
    constants.R_OK | constants.W_OK | (state ? 0 : constants.X_OK),
  );
  const authority = state ?? lstatSync(parent);
  const mode = state ? state.mode & 0o777 : 0o600;
  const id = createHash("sha256").update(statePath).digest("hex").slice(0, 24);
  return { statePath, parent, authority, mode, file: join(parent, `.brain-maintenance-${id}.db`) };
}
/** Validates (creating if needed) the ledger file; returns it with the inode it names now. */
export function ledgerFile(
  directoryPath: string,
  domain?: MaintenanceTempDomain,
): { file: string; node: { dev: number; ino: number } } {
  if (domain) {
    const shared = sharedState(domain);
    if (resolve(directoryPath) !== shared.parent)
      throw new Error("maintenance shared ledger directory does not match its state identity");
    const file = shared.file;
    let fd: number | undefined;
    try {
      fd = openSync(
        file,
        constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
        0o600,
      );
      // Root follows the existing state's owner; a group-authorized caller
      // keeps its own uid and the existing state's group. Kernel permissions
      // determine access, exactly as they do for the shared UI database.
      fchownSync(fd, process.getuid?.() === 0 ? shared.authority.uid : -1, shared.authority.gid);
      fchmodSync(fd, shared.mode);
    } catch (error) {
      if (fd !== undefined) {
        try {
          unlinkSync(file);
        } catch {
          /* best effort: the error that made the file half-made is the one thrown */
        }
      }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    const node = lstatSync(file);
    if (
      !node.isFile() ||
      node.nlink !== 1 ||
      (node.mode & 0o777 & ~shared.mode) !== 0 ||
      ((node.mode & 0o070) !== 0 && node.gid !== shared.authority.gid)
    ) {
      throw new Error(
        "maintenance shared ledger must preserve existing state access and be an unlinked regular file",
      );
    }
    return { file, node };
  } else {
    mkdirSync(directoryPath, { mode: 0o700, recursive: true });
    const info = lstatSync(directoryPath);
    if (
      !info.isDirectory() ||
      info.uid !== (process.getuid?.() ?? 0) ||
      (info.mode & 0o077) !== 0
    ) {
      throw new Error(
        "maintenance admission requires an owned private directory outside the brain",
      );
    }
    const file = join(directoryPath, "reservations.db");
    try {
      closeSync(
        openSync(
          file,
          constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
          0o600,
        ),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const node = lstatSync(file);
    if (!node.isFile() || node.nlink !== 1 || node.uid !== info.uid || (node.mode & 0o077) !== 0)
      throw new Error("maintenance admission database must be an owned private regular file");
    return { file, node };
  }
}
export function connect(file: string): Database {
  // Node consumers may import the SDK/Claude entry without running Bun-only
  // maintenance. Resolve its database only when that runtime actually runs.
  const { Database } = createRequire(import.meta.url)("bun:sqlite") as typeof import("bun:sqlite");
  const db = new Database(file, { strict: true });
  try {
    db.exec(
      "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, owner TEXT NOT NULL, worker TEXT, released INTEGER NOT NULL DEFAULT 0)",
    );
    // A ledger an earlier release created has no holder kind; its rows and
    // an earlier writer's inserts stay valid with the column absent (#3461).
    const columns = db.query("PRAGMA table_info(reservations)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "kind")) {
      try {
        db.exec("ALTER TABLE reservations ADD COLUMN kind TEXT");
      } catch (error) {
        if (!String(error).includes("duplicate column")) throw error;
      }
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
function open(directoryPath: string, domain?: MaintenanceTempDomain): Database {
  return connect(ledgerFile(directoryPath, domain).file);
}

/** Trusted bootstrap only: attach before exec, refusing an abandoned admission. */
export function attachMaintenanceTemp(
  reservation: Pick<MaintenanceTempReservation, "id" | "directory" | "statePath">,
): void {
  if (!reservation.statePath && reservation.directory !== directory())
    throw new Error("maintenance admission directory does not match the host identity");
  const db = open(
    reservation.directory,
    reservation.statePath ? { statePath: reservation.statePath } : undefined,
  );
  try {
    db.transaction(() => {
      const entry = db
        .query("SELECT * FROM reservations WHERE id = ?")
        .get(reservation.id) as Entry | null;
      if (!entry || entry.released || entry.worker || !alive(entry.owner))
        throw new Error("maintenance admission no longer belongs to a live launcher");
      db.query("UPDATE reservations SET worker = ? WHERE id = ?").run(
        JSON.stringify(identity()),
        entry.id,
      );
    }).immediate();
  } finally {
    db.close();
  }
}
