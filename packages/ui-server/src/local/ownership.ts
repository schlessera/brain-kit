/**
 * What a local server made in the opened repository, and may therefore remove
 * by itself (#3138, #3140). The repository is the user's, and another server
 * with a state directory of its own may work in it at the same time, so a
 * name, a place or a database row that was found proves nothing. Only a
 * record made when this state directory's own server created the file does.
 *
 * A record names the inode and its birth time: a rename keeps both, and a
 * copy, a restored backup or a new file on a reused inode has neither. It
 * counts only in the database file that holds it, so a copied state directory
 * owns nothing. Everything without a record stays as it is.
 *
 * A filesystem that reports no birth time gives no durable proof. What was
 * made there is known by inode and path, to the process that made it: it can
 * clear up after its own requests, and after a restart the files stay.
 *
 * A damaged record proves nothing either (docs/decisions/sqlite-row-reads.md):
 * what it names stays, it is reported, and the other records still count.
 */
import { readFileSync, readdirSync, statSync, lstatSync } from "node:fs";
import { rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import type { Logger } from "@opentelemetry/api-logs";
import { rowShape, text } from "@schlessera/brain-common/internal/sqlite-rows";
import { ATTACHMENT_UNBOUND_TTL_MS } from "@schlessera/brain-ui-sdk/protocol";

import { processLiveness, SELF } from "../brain/process-identity.js";
import { leaveOut, skippedRows } from "../db/skipped-rows.js";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";

export interface LocalOwnership {
  /** This server process, for reservations. */
  readonly instanceId: string;
  /** This state directory: its database file, so never a copy of it. */
  readonly origin: string;
  /** Whether the server with this `instanceId` runs; null when that can't be told. */
  alive(instance: string): boolean | null;
  /**
   * Record what this server just created at `path`; again after a rename.
   * It counts for this process at once, and durably when the promise settles.
   */
  claim(path: string): Promise<void>;
  /** Whether this state directory made what is at `path`. */
  owns(path: string): boolean;
  /** `owns`, and no other process that made it can still be working on it. */
  settled(path: string): boolean;
  /**
   * Remove what is owned at `path` and below it. False when something stays
   * because it isn't owned. Links are never followed.
   */
  remove(path: string): Promise<boolean>;
  /** Drop the space reserved by processes that are gone. */
  dropDeadReservations(): Promise<void>;
}

export const url = import.meta.url;
export function setup(db: Database, { origin, maker }: { origin: string; maker: string }) {
  return {
    claim(identity: string) {
      db.query(
        "INSERT OR REPLACE INTO local_owned_files (origin, identity, maker) VALUES (?, ?, ?)",
      ).run(origin, identity, maker);
    },
    forget(identities: string[]) {
      const drop = db.query("DELETE FROM local_owned_files WHERE origin = ? AND identity = ?");
      db.transaction(() => {
        for (const identity of identities) drop.run(origin, identity);
      }).immediate();
    },
    dropReservations(instance: string, before: number) {
      db.query("DELETE FROM attachment_reservations WHERE instance_id = ? AND created_at <= ?").run(
        instance,
        before,
      );
    },
  };
}

const ownedFile = rowShape<{ maker: string }>("local owned file", { maker: text });
const reservationHolder = rowShape<{ id: string }>("attachment reservation holder", { id: text });

/** The process table a pid is read in: this boot, and this PID namespace. Empty where neither can be read. */
function processTable(): string {
  try {
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return `${boot}/${statSync("/proc/self/ns/pid", { bigint: true }).ino}`;
  } catch {
    return "";
  }
}

/**
 * Whether the server `instance` names is alive; null when that can't be told:
 * a hosted server's id, or a process of another PID namespace.
 */
function instanceAlive(instance: string, table: string): boolean | null {
  const [kind, made, pid, start] = instance.split(":");
  if (kind !== "local" || !made || !table || !pid) return null;
  if (made.split("/")[0] !== table.split("/")[0]) return false;
  return made === table ? processLiveness(Number(pid), start ?? "") : null;
}

export function createLocalOwnership(
  db: Database,
  writer: SqliteWriter,
  options: {
    dbPath: string;
    now?: () => number;
    /** A path's birth time in nanoseconds, 0 when the filesystem has none; for a test. */
    birthtime?: (path: string) => bigint;
    /** Where a damaged record is reported, once for each. */
    log?: Pick<Logger, "emit">;
  },
): LocalOwnership {
  const now = options.now ?? Date.now;
  const skipped = skippedRows(options.log);
  const table = processTable();
  const instanceId = `local:${table}:${SELF.pid}:${SELF.start}:${crypto.randomUUID()}`;
  const identityOf = (path: string) => {
    const info = lstatSync(path, { bigint: true });
    const birth = options.birthtime?.(path) ?? info.birthtimeNs;
    // Without a birth time the path stands in for it, and only in memory.
    return { info, durable: birth > 0n, id: `${info.ino}:${birth > 0n ? birth : path}` };
  };
  const self = identityOf(options.dbPath);
  // A database that can't be told from its own copy keeps no record past this process.
  const origin = self.durable ? self.id : instanceId;
  const call = procedureCaller(db, { url, setup }, { origin, maker: instanceId }, writer);
  const recorded = db.query(
    "SELECT maker FROM local_owned_files WHERE origin = ? AND identity = ?",
  );
  /** Made by this process, before and without a durable record. */
  const mine = new Set<string>();

  function makerOf(path: string): string | null {
    try {
      const { id, durable } = identityOf(path);
      if (mine.has(id)) return instanceId;
      if (!durable) return null;
      try {
        return ownedFile.maybe(recorded.get(origin, id))?.maker ?? null;
      } catch (error) {
        // Not shown to be this server's, so every clean-up leaves it where it is.
        leaveOut(error, skipped, { "file.identity": id });
        return null;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async function removeTree(path: string, removed: string[]): Promise<boolean> {
    let found;
    try {
      found = identityOf(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
    const { info, id } = found,
      directory = info.isDirectory();
    let whole = true;
    if (directory)
      for (const name of readdirSync(path))
        if (!(await removeTree(join(path, name), removed))) whole = false;
    if (!whole || makerOf(path) === null) return false;
    try {
      await (directory ? rmdir(path) : unlink(path));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Something was put in it meanwhile: that isn't this server's.
      if (code === "ENOTEMPTY" || code === "EEXIST") return false;
      if (code !== "ENOENT") throw error;
    }
    // Another name of the same file keeps its record.
    if (directory || info.nlink <= 1n) removed.push(id);
    return true;
  }

  return {
    instanceId,
    origin,
    alive: (instance) => instanceAlive(instance, table),
    async claim(path) {
      const { id, durable } = identityOf(path);
      if (mine.has(id)) return;
      mine.add(id);
      if (durable && self.durable) await call("claim", id);
    },
    owns: (path) => makerOf(path) !== null,
    settled(path) {
      const maker = makerOf(path);
      return maker !== null && (maker === instanceId || instanceAlive(maker, table) === false);
    },
    async remove(path) {
      const removed: string[] = [];
      try {
        return await removeTree(path, removed);
      } finally {
        for (const id of removed) mine.delete(id);
        // A record left behind names an inode and birth time nothing has again.
        if (removed.length) await call("forget", removed).catch(() => {});
      }
    },
    async dropDeadReservations() {
      // One whose holder can't be read keeps its space: nothing shows that the process is gone.
      const held = reservationHolder.readable(
        db.query("SELECT DISTINCT instance_id AS id FROM attachment_reservations").all(),
        skipped,
      );
      for (const { id } of held) {
        const alive = instanceAlive(id, table);
        // An upload whose process can't be told gets as long as an unused one is kept.
        if (alive !== true)
          await call(
            "dropReservations",
            id,
            alive === null ? now() - ATTACHMENT_UNBOUND_TTL_MS : Number.MAX_SAFE_INTEGER,
          );
      }
    },
  };
}
