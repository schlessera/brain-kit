import {
  migrateSafetyHistory,
  recoverSafetyCollections,
  recoverSafetyRecording,
} from "../governance/safety-store.js";
import { Database } from "bun:sqlite";
import {
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, resolve } from "path";

import type { Logger } from "@opentelemetry/api-logs";

import {
  attachJournalDatabase,
  journalDatabasePath,
  JOURNAL_MIGRATIONS_TABLE,
  JOURNAL_SPLIT_MIGRATION,
  journalMigrationReceipts,
  moveJournalTables,
} from "./journal-database.js";

/**
 * The UI's OWN SQLite database (sessions, passkeys, settings, cron runs) —
 * distinct from the brain database, which is opened read-only via
 * src/db/brain-db.ts.
 *
 * No module-level handle: `createApp()` opens one per app instance and threads
 * it to every consumer, so two apps with different configuration can coexist
 * in one process and a test gets an isolated database by construction.
 */
export interface CreateUiDbOptions {
  /**
   * Where migration progress is reported. Optional so a test can open a
   * database without wiring observability; absent means silence, never
   * console output.
   */
  log?: Logger;
}

export function createUiDb(dbPath: string, options: CreateUiDbOptions = {}): Database {
  return openUiDb(dbPath, options, true);
}

/** Cron and preflight share the live server's database. Opening their connection
 * does not establish that the server which owns a collection has stopped. */
export function openSharedUiDb(dbPath: string): Database {
  return openUiDb(dbPath, {}, false);
}

function openUiDb(dbPath: string, options: CreateUiDbOptions, serverBoot: boolean): Database {
  const migrationsDir = join(import.meta.dir, "../../migrations");
  const templated = tryInitFreshDbFromTemplate(dbPath, migrationsDir);
  const db = new Database(dbPath, { create: true });
  // Server and cron can race WAL recovery or startup. Install the existing
  // timeout before journal_mode so that initialization waits for its lock.
  // It does not rescue a deferred transaction that loses a snapshot-upgrade
  // race (SQLITE_BUSY); activity writes still use immediate transactions.
  // See src/activity/store.ts.
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  // The journal has its own file (#2789). Migrations still create its tables
  // unqualified here; each start then moves whatever they created into it.
  attachJournalDatabase(db, dbPath);
  if (templated) {
    stampTemplateTimestamps(db, templated, options.log);
  }
  runMigrations(db, options.log);
  if (serverBoot) recoverServerSafety(db, options);
  const moved = moveJournalTables(db);
  if (moved)
    options.log?.emit({
      severityText: "INFO",
      body: "moved journal tables into the journal database",
      attributes: { tables: moved },
    });
  return db;
}

function recoverServerSafety(db: Database, options: CreateUiDbOptions): void {
  const migrated = migrateSafetyHistory(db);
  recoverSafetyCollections(db);
  // Boot never starts into a state where every turn is refused for something
  // it can resolve itself (#3812): after restart classification no producer
  // is open, so a set latch or pending rows are resolved here, gaps first.
  // If this cannot commit, the server still boots restricted and the
  // governance writes keep retrying.
  if (migrated) {
    try {
      recoverSafetyRecording(db, { trigger: "boot", actor: "host" });
    } catch (error) {
      options.log?.emit({
        severityText: "WARN",
        body: "safety recording could not be recovered at boot; turns run restricted and recovery is retried",
        attributes: { "error.message": error instanceof Error ? error.message : String(error) },
      });
    }
  }
}

interface MigrationEntry {
  readonly file: string;
  readonly sql: string;
  readonly journal: boolean;
  readonly afterSplit: boolean;
}

interface MigrationBatch {
  readonly afterSplit: boolean;
  readonly journal: boolean;
  readonly entries: MigrationEntry[];
}

interface LoadedMigrations {
  readonly signature: string;
  readonly entries: readonly MigrationEntry[];
  readonly batches: readonly MigrationBatch[];
  readonly hasLegacySessionSetting: boolean;
}

interface FreshDbTemplate {
  readonly signature: string;
  readonly mainBytes: Uint8Array;
  readonly journalBytes: Uint8Array;
}

const cachedMigrations = new Map<string, LoadedMigrations>();
const freshBootCounts = new Map<string, number>();
const cachedTemplates = new Map<string, FreshDbTemplate>();
let tempFileCounter = 0;

function writeAllSync(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
    if (written <= 0) throw new Error("Short write while initializing SQLite database file.");
    offset += written;
  }
}

function writeTempDatabaseFile(path: string, bytes: Uint8Array, mode: number): number {
  const fd = openSync(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
    mode,
  );
  try {
    writeAllSync(fd, bytes);
    fsyncSync(fd);
    return statSync(path).mode & 0o666;
  } finally {
    closeSync(fd);
  }
}

function buildFreshDbTemplate(migrationsDir: string, signature: string): FreshDbTemplate | null {
  let templateDir: string | undefined;
  try {
    templateDir = mkdtempSync(join(tmpdir(), "brain-ui-db-template-"));
    const templatePath = join(templateDir, "ui.db");
    const db = new Database(templatePath, { create: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA foreign_keys = ON");
      attachJournalDatabase(db, templatePath);
      runMigrations(db, undefined);
      moveJournalTables(db);
      // Checkpoint and switch back to rollback-journal mode before reading the
      // image bytes so: (1) a fresh copy carries rollback header bytes (01/01)
      // and cannot replay an orphaned -wal file, and (2) BEGIN EXCLUSIVE on
      // tmpMain holds an inode lock without creating -wal/-shm sidecars.
      db.exec("PRAGMA journal.journal_mode = DELETE");
      db.exec("PRAGMA main.journal_mode = DELETE");
    } finally {
      db.close();
    }
    const mainBytes = readFileSync(templatePath);
    const journalBytes = readFileSync(journalDatabasePath(templatePath));
    if (mainBytes.byteLength === 0 || journalBytes.byteLength === 0) return null;
    return { signature, mainBytes, journalBytes };
  } catch {
    return null;
  } finally {
    if (templateDir) rmSync(templateDir, { recursive: true, force: true });
  }
}

/**
 * Reuse a pristine migrated database image when one process initializes many
 * brand-new databases from the same unchanged migrations directory (e.g. test
 * suites). The first fresh boot in any process still runs every migration
 * directly, and atomic `linkSync` + `O_EXCL` ensures an existing file or
 * concurrent first boot is never overwritten.
 */
function tryInitFreshDbFromTemplate(
  dbPath: string,
  migrationsDir: string,
): LoadedMigrations | null {
  if (dbPath === "" || dbPath === ":memory:") return null;
  const resolved = resolve(dbPath);
  if (lstatSync(resolved, { throwIfNoEntry: false })) return null;
  let realParent: string;
  try {
    realParent = realpathSync(dirname(resolved));
  } catch {
    return null;
  }
  const realDbPath = join(realParent, basename(resolved));
  const journalPath = `${realDbPath}.journal.db`;
  const sidecars = [
    realDbPath,
    `${realDbPath}-wal`,
    `${realDbPath}-shm`,
    journalPath,
    `${journalPath}-wal`,
    `${journalPath}-shm`,
  ];
  if (sidecars.some((path) => lstatSync(path, { throwIfNoEntry: false }))) {
    return null;
  }

  let loaded: LoadedMigrations;
  try {
    loaded = loadMigrations(migrationsDir);
  } catch {
    return null;
  }
  if (loaded.entries.length === 0) return null;

  const countKey = `${migrationsDir}\0${loaded.signature}`;
  const seen = freshBootCounts.get(countKey) ?? 0;
  if (seen === 0) {
    freshBootCounts.set(countKey, 1);
    return null;
  }

  let template = cachedTemplates.get(migrationsDir);
  if (!template || template.signature !== loaded.signature) {
    const built = buildFreshDbTemplate(migrationsDir, loaded.signature);
    if (!built) return null;
    cachedTemplates.set(migrationsDir, built);
    template = built;
  }

  const nonce = `${process.pid}-${++tempFileCounter}`;
  const tmpMain = join(realParent, `.${basename(realDbPath)}.init-${nonce}`);
  const tmpJournal = join(realParent, `.${basename(journalPath)}.init-${nonce}`);
  let mainWritten = false;
  let journalWritten = false;
  let lockDb: Database | undefined;
  let inTx = false;
  try {
    const mode = writeTempDatabaseFile(tmpMain, template.mainBytes, 0o644);
    mainWritten = true;
    writeTempDatabaseFile(tmpJournal, template.journalBytes, mode);
    journalWritten = true;
    // Hold an EXCLUSIVE lock on tmpMain's inode before linking it to
    // realDbPath. Because linkSync shares the inode, any concurrent openUiDb on
    // realDbPath blocks in PRAGMA journal_mode = WAL until journalPath is also
    // linked (or realDbPath is rolled back) and the lock is released.
    lockDb = new Database(tmpMain);
    lockDb.exec("BEGIN EXCLUSIVE");
    inTx = true;
    if (sidecars.some((path) => lstatSync(path, { throwIfNoEntry: false }))) {
      return null;
    }
    linkSync(tmpMain, realDbPath);
    try {
      linkSync(tmpJournal, journalPath);
    } catch (error) {
      // Never leave a migrated main DB paired with a missing or foreign journal
      // DB; unlink realDbPath while still holding the EXCLUSIVE lock.
      try {
        unlinkSync(realDbPath);
      } catch {
        // Best-effort rollback of partial initialization.
      }
      throw error;
    }
    return loaded;
  } catch {
    return null;
  } finally {
    if (lockDb) {
      if (inTx) {
        try {
          lockDb.exec("ROLLBACK");
        } catch {
          // Best-effort release of lock transaction.
        }
      }
      try {
        lockDb.close();
      } catch {
        // Best-effort close of temporary lock connection.
      }
    }
    if (mainWritten) {
      try {
        unlinkSync(tmpMain);
      } catch {
        // Best-effort cleanup of staging file.
      }
    }
    if (journalWritten) {
      try {
        unlinkSync(tmpJournal);
      } catch {
        // Best-effort cleanup of staging file.
      }
    }
  }
}

function stampTemplateTimestamps(database: Database, loaded: LoadedMigrations, log?: Logger): void {
  const now = Date.now();
  database.transaction(() => {
    database.query("UPDATE _migrations SET applied_at = ?").run(now);
    if (loaded.hasLegacySessionSetting) {
      database
        .query("UPDATE settings SET updated_at = ? WHERE key = 'auth.sessionsEpoch'")
        .run(now);
    }
  })();
  database.transaction(() => {
    database.query(`UPDATE ${JOURNAL_MIGRATIONS_TABLE} SET applied_at = ?`).run(now);
  })();
  if (log) {
    for (const entry of loaded.entries) {
      log.emit({
        severityText: "INFO",
        body: "applying migration",
        attributes: { file: entry.file },
      });
    }
  }
}

function loadMigrations(migrationsDir: string): LoadedMigrations {
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const signature = files
    .map((file) => {
      const stats = statSync(join(migrationsDir, file));
      return `${file}:${stats.size}:${stats.mtimeMs}`;
    })
    .join("\0");
  const existing = cachedMigrations.get(migrationsDir);
  if (existing && existing.signature === signature) return existing;
  const entries: MigrationEntry[] = files.map((file) => ({
    file,
    sql: readFileSync(join(migrationsDir, file), "utf-8"),
    journal: file.endsWith(".journal.sql"),
    afterSplit: file.slice(0, JOURNAL_SPLIT_MIGRATION.length) > JOURNAL_SPLIT_MIGRATION,
  }));
  // Batch contiguous runs of same-schema migrations in strict filename order so
  // a failing journal migration can never leave later main migrations committed
  // and migration logs stay in exact sorted order. If a pre-split journal
  // migration exists, disable batching so the sequential loop handles it.
  const batches: MigrationBatch[] = [];
  for (const entry of entries) {
    if (!entry.afterSplit && entry.journal) {
      batches.length = 0;
      break;
    }
    const last = batches.at(-1);
    if (last && last.afterSplit === entry.afterSplit && last.journal === entry.journal) {
      last.entries.push(entry);
    } else {
      batches.push({ afterSplit: entry.afterSplit, journal: entry.journal, entries: [entry] });
    }
  }
  const loaded: LoadedMigrations = {
    signature,
    entries,
    batches,
    hasLegacySessionSetting: files.includes("014_invalidate_legacy_sessions.sql"),
  };
  cachedMigrations.set(migrationsDir, loaded);
  return loaded;
}

function runMigrations(database: Database, log?: Logger) {
  // Ensure _migrations table exists
  database.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL UNIQUE,
      applied_at INTEGER NOT NULL
    )
  `);

  // The migrations ship inside the package (they are listed in `files`).
  // src/db/ and dist/db/ sit at the same depth, so the relative hop to the
  // package root resolves identically for the Bun (src) and Node (dist) paths.
  const migrationsDir = join(import.meta.dir, "../../migrations");
  let loaded: ReturnType<typeof loadMigrations>;
  try {
    loaded = loadMigrations(migrationsDir);
  } catch {
    log?.emit({ severityText: "WARN", body: "no migrations directory; skipping migrations" });
    return;
  }

  let applied = new Set(
    database
      .query("SELECT filename FROM _migrations")
      .all()
      .map((r: any) => r.filename),
  );
  let journalApplied = journalMigrationReceipts(database);

  let moved = false;
  // On a brand-new empty database, batch contiguous same-schema migrations into
  // one transaction per contiguous main/journal run (preserving migration order,
  // schema-isolation checks, and per-file commits while avoiding 100+ separate
  // WAL fsyncs). On any error (such as a concurrent first-boot race), roll back
  // the batch and fall through to per-migration recovery below.
  if (applied.size === 0 && journalApplied.size === 0 && loaded.batches.length > 0) {
    try {
      const schemaVersion = database.query("PRAGMA main.schema_version");
      const insertMain = database.query(
        "INSERT INTO _migrations (filename, applied_at) VALUES (?, ?)",
      );
      const insertJournal = database.query(
        `INSERT INTO ${JOURNAL_MIGRATIONS_TABLE} (filename, applied_at) VALUES (?, ?)`,
      );
      for (const batch of loaded.batches) {
        if (!moved && batch.afterSplit) {
          moveJournalTables(database);
          moved = true;
        }
        database.transaction(() => {
          const insert = batch.journal ? insertJournal : insertMain;
          for (const entry of batch.entries) {
            log?.emit({
              severityText: "INFO",
              body: "applying migration",
              attributes: { file: entry.file },
            });
            const uiSchema = batch.journal
              ? (schemaVersion.get() as { schema_version: number }).schema_version
              : 0;
            database.exec(entry.sql);
            if (
              batch.journal &&
              (schemaVersion.get() as { schema_version: number }).schema_version !== uiSchema
            )
              throw new Error(
                `Journal migration ${entry.file} changed the UI database; create journal objects as journal.<name>.`,
              );
            insert.run(entry.file, Date.now());
          }
        })();
      }
      return;
    } catch {
      applied = new Set(
        database
          .query("SELECT filename FROM _migrations")
          .all()
          .map((r: any) => r.filename),
      );
      journalApplied = journalMigrationReceipts(database);
    }
  }

  for (const { file, sql, journal, afterSplit } of loaded.entries) {
    if (applied.has(file) || journalApplied.has(file)) continue;
    // Later migrations find the journal tables in the journal file (#2789).
    if (!moved && afterSplit) {
      moveJournalTables(database);
      moved = true;
    }

    log?.emit({ severityText: "INFO", body: "applying migration", attributes: { file } });

    try {
      database.transaction(() => {
        const uiSchema = (
          database.query("PRAGMA main.schema_version").get() as { schema_version: number }
        ).schema_version;
        database.exec(sql);
        // A journal migration commits with its receipt only if it stays in the journal file.
        if (
          journal &&
          (database.query("PRAGMA main.schema_version").get() as { schema_version: number })
            .schema_version !== uiSchema
        )
          throw new Error(
            `Journal migration ${file} changed the UI database; create journal objects as journal.<name>.`,
          );
        // Each receipt commits in the file its migration changed.
        database
          .prepare(
            journal
              ? `INSERT INTO ${JOURNAL_MIGRATIONS_TABLE} (filename, applied_at) VALUES (?, ?)`
              : "INSERT INTO _migrations (filename, applied_at) VALUES (?, ?)",
          )
          .run(file, Date.now());
      })();
    } catch (err) {
      // Two processes racing a first boot: the loser's transaction fails on
      // the UNIQUE _migrations.filename insert (or on DDL the winner already
      // ran). If the file is now recorded as applied, treat it as such and
      // move on; anything else is a real migration failure.
      const nowApplied = database
        .query(
          journal
            ? `SELECT 1 FROM ${JOURNAL_MIGRATIONS_TABLE} WHERE filename = ?`
            : "SELECT 1 FROM _migrations WHERE filename = ?",
        )
        .get(file);
      const uniqueViolation =
        err instanceof Error &&
        err.message.includes(
          journal
            ? `UNIQUE constraint failed: ${JOURNAL_MIGRATIONS_TABLE}.filename`
            : "UNIQUE constraint failed: _migrations.filename",
        );
      if (!nowApplied && !uniqueViolation) throw err;
      log?.emit({
        severityText: "INFO",
        body: "migration applied concurrently by another process; skipping",
        attributes: { file },
      });
    }
  }
}
