import type {
  SessionExportCoverage,
  SessionExportRefusal,
} from "@schlessera/brain-ui-sdk/protocol";
import type { Database } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { openSqlite } from "./open.js";

const VERSION = 1;
const BUSY_MS = 1_000;
const BLOCK = 512;
const PAGE = 4096;
/** Finished rows kept so a client can still read what happened. */
const HISTORY_MS = 24 * 60 * 60 * 1_000;
const HISTORY_ROWS = 200;

type ExportRowState = "preparing" | "publishing" | "ready" | "refused" | "cancelled" | "expired";

export interface ExportRow {
  readonly id: string;
  readonly session_id: string;
  readonly surface: "api" | "bridge";
  readonly principal_id: string;
  readonly owner: string;
  readonly epoch: number;
  readonly state: ExportRowState;
  /**
   * 1 until the job that writes the files has let go of them. It is what holds
   * the preparation slot: a cancelled job's `state` is over before the job is.
   */
  readonly working: number;
  /** Disk this row holds in the pool: its reservation, then what its file really uses. */
  readonly charged: number;
  readonly ttl_ms: number;
  readonly source_limit: number;
  readonly created_at: number;
  readonly ended_at: number | null;
  readonly ready_at: number | null;
  readonly expires_at: number | null;
  readonly bytes: number | null;
  readonly sha256: string | null;
  readonly coverage: SessionExportCoverage | null;
  readonly outcome: SessionExportRefusal | null;
}

interface TransferRow {
  readonly id: string;
  readonly export_id: string;
  readonly surface: "api" | "bridge";
  readonly owner: string;
  readonly state: "active" | "sent" | "incomplete";
  readonly bytes_sent: number;
  readonly started_at: number;
  readonly ended_at: number | null;
}

/** The store cannot be used now. Nothing was admitted. */
export class ExportStoreUnavailable extends Error {
  constructor(
    readonly reason:
      | "no-database-file"
      | "unsafe-directory"
      | "busy"
      | "damaged"
      | "io"
      | "closing",
    options?: ErrorOptions,
  ) {
    super(`session export store unavailable: ${reason}`, options);
    this.name = "ExportStoreUnavailable";
  }
}

interface AdmitExport {
  readonly id: string;
  readonly sessionId: string;
  readonly surface: "api" | "bridge";
  readonly principalId: string;
  readonly reservation: number;
  readonly poolBytes: number;
  readonly ttlMs: number;
  readonly sourceLimit: number;
}

type Admission =
  | { readonly kind: "admitted"; readonly epoch: number }
  | { readonly kind: "busy" }
  | { readonly kind: "full"; readonly heldBytes: number; readonly freesAt: number | null };

const FILE = /^([0-9a-f]{32})\.(part|work|work-journal|jsonl|owner|owner-journal)$/;

/**
 * The export store beside the UI database: one directory with the export
 * files and the ledger that says what each of them is and how much disk it
 * holds (#2777). Every server process on this database shares it, so every
 * decision about the preparation slot, the pool or a download slot is made in
 * one write transaction of the ledger.
 *
 * The store is disposable. A process proves that it is alive by holding a
 * SQLite lock on its own `<instance>.owner` file, which the operating system
 * releases when the process ends and not when it is slow or stopped. Only a
 * free lock lets another process finish its work, and the row's epoch then
 * stops anything the old owner still tries to write.
 */
export class ExportLedger {
  private db: Database | undefined;
  private lock: Database | undefined;

  constructor(
    /** `<DB_PATH>.exports`, or null when the database is not a file. */
    readonly directory: string | null,
    private readonly instance: string,
    /** Whether this process still works on the row or transfer with this id. */
    private readonly active: (id: string) => boolean,
    private readonly now: () => number,
  ) {}

  get exists(): boolean {
    return this.db !== undefined || (this.directory !== null && existsSync(this.directory));
  }

  path(id: string, kind: "part" | "work" | "jsonl"): string {
    return join(this.directory!, `${id}.${kind}`);
  }

  admit(input: AdmitExport): Admission {
    return this.write((db) => {
      const stray = this.reconcile(db);
      if (db.query("SELECT 1 FROM exports WHERE working = 1").get()) return { kind: "busy" };
      const heldBytes = this.held(db) + stray;
      if (heldBytes + input.reservation > input.poolBytes)
        return {
          kind: "full",
          heldBytes,
          freesAt: (
            db.query("SELECT min(expires_at) AS at FROM exports WHERE state = 'ready'").get() as {
              at: number | null;
            }
          ).at,
        };
      this.own();
      db.query(
        `INSERT INTO exports(id, session_id, surface, principal_id, owner, epoch, state,
           working, charged, ttl_ms, source_limit, created_at)
           VALUES (?, ?, ?, ?, ?, 1, 'preparing', 1, ?, ?, ?, ?)`,
      ).run(
        input.id,
        input.sessionId,
        input.surface,
        input.principalId,
        this.instance,
        input.reservation,
        input.ttlMs,
        input.sourceLimit,
        this.now(),
      );
      return { kind: "admitted", epoch: 1 };
    });
  }

  /** Charges `bytes` more to a running job, if the pool has them. */
  grant(id: string, epoch: number, bytes: number, poolBytes: number): boolean {
    return this.write((db) => {
      let held = this.held(db) + this.strays(db);
      if (held + bytes > poolBytes) held = this.reconcile(db) + this.held(db);
      if (held + bytes > poolBytes) return false;
      return (
        db
          .query(
            `UPDATE exports SET charged = charged + ? WHERE id = ? AND epoch = ? AND owner = ?
               AND state = 'preparing' RETURNING id`,
          )
          .get(bytes, id, epoch, this.instance) !== null
      );
    });
  }

  /** Whether the row is still this process's running job. */
  owns(id: string, epoch: number): boolean {
    return (
      this.read()
        .query(
          `SELECT 1 FROM exports WHERE id = ? AND epoch = ? AND owner = ?
             AND state IN ('preparing', 'publishing')`,
        )
        .get(id, epoch, this.instance) !== null
    );
  }

  /** The file is written and validated; only its name and the final commit are missing. */
  publishing(id: string, epoch: number, file: { bytes: number; sha256: string }): boolean {
    return this.write(
      (db) =>
        db
          .query(
            `UPDATE exports SET state = 'publishing', bytes = ?, sha256 = ? WHERE id = ?
               AND epoch = ? AND owner = ? AND state = 'preparing' RETURNING id`,
          )
          .get(file.bytes, file.sha256, id, epoch, this.instance) !== null,
    );
  }

  /** Removes a finished job's lookup, whose disk `ready` stops counting. False: it is still there. */
  dropWorkspace(id: string): boolean {
    return this.removeFiles(id, ["work", "work-journal"]);
  }

  ready(
    id: string,
    epoch: number,
    result: { charged: number; validatedAt: number; coverage: SessionExportCoverage },
  ): boolean {
    return this.write(
      (db) =>
        db
          .query(
            `UPDATE exports SET state = 'ready', working = 0, charged = ?, ready_at = ?, expires_at = ? + ttl_ms,
               coverage = ? WHERE id = ? AND epoch = ? AND owner = ? AND state = 'publishing'
               RETURNING id`,
          )
          .get(
            result.charged,
            result.validatedAt,
            result.validatedAt,
            JSON.stringify(result.coverage),
            id,
            epoch,
            this.instance,
          ) !== null,
    );
  }

  /**
   * Ends an export that is not over yet. Its disk stays counted until `reclaim`
   * confirms it is free. Only the job itself gives its `epoch`, once it has
   * stopped, and so frees the slot.
   */
  end(
    id: string,
    state: "refused" | "cancelled",
    outcome: SessionExportRefusal,
    epoch?: number,
  ): boolean {
    return this.write((db) => {
      const ended = db
        .query(
          `UPDATE exports SET state = ?1, outcome = ?2, ended_at = ?3, epoch = epoch + 1,
             working = CASE WHEN ?5 IS NULL THEN working ELSE 0 END WHERE id = ?4
             AND epoch = coalesce(?5, epoch) AND state IN ('preparing', 'publishing', 'ready')
             RETURNING id`,
        )
        .get(state, JSON.stringify(outcome), this.now(), id, epoch ?? null);
      return ended !== null;
    });
  }

  get(id: string): ExportRow | null {
    if (!this.exists) return null;
    const row = this.read().query("SELECT * FROM exports WHERE id = ?").get(id) as
      | (Omit<ExportRow, "coverage" | "outcome"> & Record<"coverage" | "outcome", string | null>)
      | null;
    return (
      row && {
        ...row,
        coverage: row.coverage && JSON.parse(row.coverage),
        outcome: row.outcome && JSON.parse(row.outcome),
      }
    );
  }

  latestTransfer(id: string): TransferRow | null {
    return this.read()
      .query("SELECT * FROM transfers WHERE export_id = ? ORDER BY started_at DESC, rowid DESC")
      .get(id) as TransferRow | null;
  }

  /** Every process on this database counts together. A dead one's are cleared when the next one starts. */
  activeTransfers(): number {
    const { active } = this.read()
      .query("SELECT count(*) AS active FROM transfers WHERE state = 'active'")
      .get() as { active: number };
    return active;
  }

  ofSession(sessionId: string): { id: string }[] {
    if (!this.exists) return [];
    return this.read()
      .query("SELECT id FROM exports WHERE session_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(sessionId) as {
      id: string;
    }[];
  }

  /** Takes one of the download slots for a ready export. The caller checked everything else. */
  startTransfer(
    id: string,
    exportId: string,
    surface: "api" | "bridge",
    slots: number,
  ): "started" | "busy" | "gone" {
    return this.write((db) => {
      this.reconcile(db);
      const { active } = db
        .query("SELECT count(*) AS active FROM transfers WHERE state = 'active'")
        .get() as { active: number };
      const row = db.query("SELECT 1 FROM exports WHERE id = ? AND state = 'ready'").get(exportId);
      if (!row) return "gone";
      if (active >= slots) return "busy";
      this.own();
      db.query(
        `INSERT INTO transfers(id, export_id, surface, owner, state, bytes_sent, started_at)
           VALUES (?, ?, ?, ?, 'active', 0, ?)`,
      ).run(id, exportId, surface, this.instance, this.now());
      return "started";
    });
  }

  endTransfer(id: string, state: "sent" | "incomplete", bytesSent: number): void {
    this.write((db) => {
      db.query(
        `UPDATE transfers SET state = ?, bytes_sent = ?, ended_at = ?
           WHERE id = ? AND state = 'active'`,
      ).run(state, bytesSent, this.now(), id);
      // The file of an expired export was only waiting for its last reader.
      this.reconcile(db);
    });
  }

  /** Finishes what dead processes left, expires, and frees disk. */
  reclaim(): void {
    if (this.exists) this.write((db) => void this.reconcile(db));
  }

  /** The disk the pool counts as used. */
  usedBytes(): number {
    return this.exists ? this.write((db) => this.held(db) + this.strays(db)) : 0;
  }

  close(): void {
    try {
      if (this.db && this.lock)
        this.write(() => rmQuietly(join(this.directory!, `${this.instance}.owner`)));
    } catch {
      // The next process finds the lock free.
    }
    this.drop();
  }

  private drop(): void {
    this.lock?.close();
    this.db?.close();
    this.lock = this.db = undefined;
  }

  private held(db: Database): number {
    return (
      db.query("SELECT coalesce(sum(charged), 0) AS bytes FROM exports").get() as { bytes: number }
    ).bytes;
  }

  /** Returns the bytes of files no row accounts for and that could not be removed. */
  private reconcile(db: Database): number {
    const now = this.now();
    const alive = new Map<string, boolean>();
    const working = ({ id, owner }: { id: string; owner: string }) => {
      if (owner === this.instance) return this.active(id);
      if (!alive.has(owner)) alive.set(owner, this.ownerLives(owner));
      return alive.get(owner)!;
    };
    for (const row of db
      .query("SELECT id, owner FROM transfers WHERE state = 'active'")
      .all() as TransferRow[])
      if (!working(row))
        db.query("UPDATE transfers SET state = 'incomplete', ended_at = ? WHERE id = ?").run(
          now,
          row.id,
        );
    for (const row of db
      .query("SELECT id, owner FROM exports WHERE state IN ('preparing', 'publishing')")
      .all() as ExportRow[])
      if (!working(row))
        db.query(
          `UPDATE exports SET state = 'refused', epoch = epoch + 1, ended_at = ?,
             outcome = '{"code":"interrupted","retry":true}' WHERE id = ?`,
        ).run(now, row.id);
    db.query(
      "UPDATE exports SET state = 'expired', ended_at = expires_at WHERE state = 'ready' AND expires_at <= ?",
    ).run(now);
    // A job that was just cancelled may still write, and keeps the slot until it stops.
    for (const row of db
      .query("SELECT id, owner FROM exports WHERE working = 1")
      .all() as ExportRow[])
      if (!working(row)) db.query("UPDATE exports SET working = 0 WHERE id = ?").run(row.id);
    for (const row of db
      .query(
        `SELECT id FROM exports WHERE charged > 0 AND working = 0
           AND state IN ('refused', 'cancelled', 'expired') AND NOT EXISTS (SELECT 1 FROM transfers WHERE export_id = exports.id AND state = 'active')`,
      )
      .all() as ExportRow[])
      if (this.removeFiles(row.id, ["work", "work-journal", "part", "jsonl"]))
        db.query("UPDATE exports SET charged = 0 WHERE id = ?").run(row.id);
    db.query(
      `DELETE FROM exports WHERE charged = 0 AND (ended_at <= ? OR rowid IN (
         SELECT rowid FROM exports WHERE charged = 0 ORDER BY ended_at DESC LIMIT -1 OFFSET ?))`,
    ).run(now - HISTORY_MS, HISTORY_ROWS);
    db.query("DELETE FROM transfers WHERE export_id NOT IN (SELECT id FROM exports)").run();
    return this.strays(db, true);
  }

  private removeFiles(id: string, kinds: readonly string[]): boolean {
    return kinds.map((kind) => removed(join(this.directory!, `${id}.${kind}`))).every(Boolean);
  }

  /** Files whose export the ledger does not know, or already counts as freed. */
  private strays(db: Database, clean = false): number {
    let bytes = 0;
    for (const name of readdirSync(this.directory!)) {
      const [, id, kind] = FILE.exec(name) ?? [];
      if (!id || kind === "owner-journal") continue;
      if (kind === "owner") {
        if (clean && id !== this.instance && !this.ownerLives(id))
          rmQuietly(join(this.directory!, name));
        continue;
      }
      if (db.query("SELECT 1 FROM exports WHERE id = ? AND charged > 0").get(id)) continue;
      const path = join(this.directory!, name);
      if (!clean || !removed(path)) bytes += allocated(path);
    }
    return bytes;
  }

  private ownerLives(owner: string): boolean {
    return lockIsHeld(join(this.directory!, `${owner}.owner`));
  }

  /** Takes this process's liveness lock, inside the write transaction that needs it. */
  private own(): void {
    if (this.lock) return;
    const path = join(this.directory!, `${this.instance}.owner`);
    this.lock = takeLock(path);
  }

  private read(): Database {
    return (this.db ??= this.open());
  }

  private write<T>(work: (db: Database) => T): T {
    try {
      const db = this.read();
      return db.transaction(work).immediate(db);
    } catch (error) {
      // The next use opens it again, which replaces a ledger nobody else holds.
      if (isDamage(error)) this.drop();
      throw unavailable(error);
    }
  }

  private open(): Database {
    const { directory } = this;
    if (directory === null) throw new ExportStoreUnavailable("no-database-file");
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const stats = lstatSync(directory);
      if (!stats.isDirectory() || stats.uid !== process.getuid?.())
        throw new ExportStoreUnavailable("unsafe-directory");
      if ((stats.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
      // One process at a time decides whether the ledger is whole.
      const gate = takeLock(join(directory, "open.lock"), BUSY_MS);
      try {
        return this.openLedger(join(directory, "ledger.sqlite"));
      } finally {
        gate.close();
      }
    } catch (error) {
      throw unavailable(error);
    }
  }

  private openLedger(path: string): Database {
    try {
      return prepare(path);
    } catch (error) {
      if (!isDamage(error)) throw error;
    }
    // The exports it described are worth less than a server that needs a hand
    // to export again. A live owner still trusts this file, so it stays.
    for (const name of readdirSync(this.directory!))
      if (name.endsWith(".owner") && lockIsHeld(join(this.directory!, name)))
        throw new ExportStoreUnavailable("damaged");
    for (const suffix of ["-wal", "-shm", ""]) rmQuietly(`${path}${suffix}`);
    return prepare(path);
  }
}

class LedgerVersion extends Error {}

function prepare(path: string): Database {
  if (!existsSync(path)) createPrivate(path);
  const db = openSqlite(path, { readwrite: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    const { user_version: version } = db.query("PRAGMA user_version").get() as {
      user_version: number;
    };
    if (version !== 0 && version !== VERSION) throw new LedgerVersion();
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL");
    if (version === 0)
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS exports(
            id TEXT PRIMARY KEY, session_id TEXT NOT NULL, surface TEXT NOT NULL,
            principal_id TEXT NOT NULL, owner TEXT NOT NULL, epoch INTEGER NOT NULL,
            state TEXT NOT NULL, working INTEGER NOT NULL, charged INTEGER NOT NULL CHECK (charged >= 0),
            ttl_ms INTEGER NOT NULL, source_limit INTEGER NOT NULL, created_at INTEGER NOT NULL,
            ended_at INTEGER, ready_at INTEGER, expires_at INTEGER, bytes INTEGER, sha256 TEXT,
            coverage TEXT, outcome TEXT);
          CREATE TABLE IF NOT EXISTS transfers(
            id TEXT PRIMARY KEY, export_id TEXT NOT NULL, surface TEXT NOT NULL, owner TEXT NOT NULL,
            state TEXT NOT NULL, bytes_sent INTEGER NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER);
          PRAGMA user_version = ${VERSION};`);
      }).immediate();
    const check = db.query("PRAGMA quick_check(1)").get() as { quick_check: string };
    if (check.quick_check !== "ok") throw new LedgerVersion();
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const codeOf = (error: unknown): string => String((error as { code?: unknown } | null)?.code ?? "");

const isDamage = (error: unknown): boolean =>
  error instanceof LedgerVersion || /^SQLITE_(CORRUPT|NOTADB)/.test(codeOf(error));

function unavailable(error: unknown): Error {
  if (error instanceof ExportStoreUnavailable) return error;
  const code = codeOf(error);
  if (/^SQLITE_(BUSY|LOCKED)/.test(code))
    return new ExportStoreUnavailable("busy", { cause: error });
  return new ExportStoreUnavailable(isDamage(error) ? "damaged" : "io", { cause: error });
}

/**
 * Only for a name that does not exist yet: closing a plain handle on a file
 * would drop every SQLite lock this process holds on it.
 */
function createPrivate(path: string): void {
  closeSync(openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600));
}

/** Holds a SQLite write lock on an empty file until the connection closes. */
function takeLock(path: string, busyMs = 0): Database {
  if (!existsSync(path)) createPrivate(path);
  const db = openSqlite(path, { readwrite: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${busyMs}`);
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** A lock that cannot be read counts as held: its owner may be alive. */
function lockIsHeld(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    takeLock(path).close();
    return false;
  } catch {
    return true;
  }
}

/** What a file takes from the disk: its blocks, and never less than its size in whole pages. */
export function diskBytes(stats: { readonly size: number; readonly blocks: number }): number {
  return Math.max(stats.blocks * BLOCK, Math.max(1, Math.ceil(stats.size / PAGE)) * PAGE);
}

function allocated(path: string): number {
  try {
    return diskBytes(lstatSync(path));
  } catch {
    return 0;
  }
}

/** True only when the name is confirmed gone; anything else still holds its disk. */
function removed(path: string): boolean {
  try {
    unlinkSync(path);
  } catch {
    // The check below decides.
  }
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return codeOf(error) === "ENOENT";
  }
}

function rmQuietly(path: string): void {
  removed(path);
}
