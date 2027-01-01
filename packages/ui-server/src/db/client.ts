import {
  migrateSafetyHistory,
  recoverSafetyCollections,
  recoverSafetyRecording,
} from "../governance/safety-store.js";
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";

import type { Logger } from "@opentelemetry/api-logs";

import {
  attachJournalDatabase,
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

interface MemoryTemplate {
  readonly signature: string;
  readonly mainBytes: Uint8Array;
  readonly journalDdl: readonly string[];
  readonly journalRows: readonly {
    readonly table: string;
    readonly columns: readonly string[];
    readonly rows: readonly unknown[][];
  }[];
}

const memoryTemplates = new Map<boolean, MemoryTemplate>();

function migrationsDirectorySignature(): string | undefined {
  const migrationsDir = join(import.meta.dir, "../../migrations");
  try {
    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    return files
      .map((file) => {
        const stats = statSync(join(migrationsDir, file));
        return `${file}:${stats.size}:${stats.mtimeMs}`;
      })
      .join("\0");
  } catch {
    return undefined;
  }
}

function captureMemoryTemplate(db: Database, signature: string): MemoryTemplate {
  const mainBytes = db.serialize("main");
  const journalDdl = (
    db
      .query(
        'SELECT sql FROM journal.sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE "sqlite_%" ORDER BY CASE type WHEN "table" THEN 1 WHEN "index" THEN 2 WHEN "trigger" THEN 3 WHEN "view" THEN 4 ELSE 5 END, rowid',
      )
      .all() as { sql: string }[]
  ).map((row) =>
    row.sql.replace(
      /^(CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?)(?!journal\.)(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/i,
      (_, prefix, quoted, plain) => `${prefix}journal.${quoted ? `"${quoted}"` : plain}`,
    ),
  );
  const journalTables = db
    .query(
      'SELECT name FROM journal.sqlite_master WHERE type = "table" AND name NOT LIKE "sqlite_%" ORDER BY name',
    )
    .all() as { name: string }[];
  const journalRows: { table: string; columns: string[]; rows: unknown[][] }[] = [];
  for (const { name } of journalTables) {
    const quoted = `"${name.replaceAll('"', '""')}"`;
    const columns = (
      db.query(`PRAGMA journal.table_info(${quoted})`).all() as { name: string }[]
    ).map((col) => col.name);
    const rows = db.query(`SELECT * FROM journal.${quoted}`).values();
    if (rows.length > 0 && columns.length > 0) {
      journalRows.push({ table: name, columns, rows });
    }
  }
  return { signature, mainBytes, journalDdl, journalRows };
}

function cloneMemoryTemplate(template: MemoryTemplate): Database {
  const db = Database.deserialize(template.mainBytes, { readonly: false, strict: false });
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  attachJournalDatabase(db, ":memory:");
  db.exec("PRAGMA journal.busy_timeout = 5000");
  db.exec("PRAGMA journal.foreign_keys = ON");
  db.transaction(() => {
    for (const sql of template.journalDdl) db.exec(sql);
    for (const entry of template.journalRows) {
      const table = `"${entry.table.replaceAll('"', '""')}"`;
      const cols = entry.columns.map((c) => `"${c.replaceAll('"', '""')}"`).join(", ");
      const placeholders = entry.columns.map(() => "?").join(", ");
      const insert = db.query(`INSERT INTO journal.${table} (${cols}) VALUES (${placeholders})`);
      for (const row of entry.rows) insert.run(...(row as any[]));
    }
  })();
  return db;
}

function openUiDb(dbPath: string, options: CreateUiDbOptions, serverBoot: boolean): Database {
  const memorySignature =
    dbPath === ":memory:" && !options.log ? migrationsDirectorySignature() : undefined;
  if (memorySignature !== undefined) {
    const cached = memoryTemplates.get(serverBoot);
    if (cached && cached.signature === memorySignature) {
      return cloneMemoryTemplate(cached);
    }
  }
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
  runMigrations(db, options.log);
  if (serverBoot) recoverServerSafety(db, options);
  const moved = moveJournalTables(db);
  if (moved)
    options.log?.emit({
      severityText: "INFO",
      body: "moved journal tables into the journal database",
      attributes: { tables: moved },
    });
  if (memorySignature !== undefined) {
    memoryTemplates.set(serverBoot, captureMemoryTemplate(db, memorySignature));
  }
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
  readonly entries: MigrationEntry[];
}

interface LoadedMigrations {
  readonly signature: string;
  readonly entries: readonly MigrationEntry[];
  readonly batches: readonly MigrationBatch[];
}

const cachedMigrations = new Map<string, LoadedMigrations>();

function loadMigrations(migrationsDir: string, files: readonly string[]): LoadedMigrations {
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
  // Batch contiguous pre-split and post-split migrations in strict filename
  // order so a failing journal migration rolls back the whole batch without
  // leaving later main migrations committed, and migration logs stay in exact
  // sorted order. Both `main` and `journal` share this connection, so one
  // atomic post-split transaction preserves schema-isolation checks while
  // avoiding 20+ alternating WAL fsyncs. If a pre-split journal migration
  // exists, disable batching so the sequential loop handles it.
  const batches: MigrationBatch[] = [];
  for (const entry of entries) {
    if (!entry.afterSplit && entry.journal) {
      batches.length = 0;
      break;
    }
    const last = batches.at(-1);
    if (last && last.afterSplit === entry.afterSplit) {
      last.entries.push(entry);
    } else {
      batches.push({ afterSplit: entry.afterSplit, entries: [entry] });
    }
  }
  const loaded: LoadedMigrations = {
    signature,
    entries,
    batches,
  };
  cachedMigrations.set(migrationsDir, loaded);
  return loaded;
}

/** What SQLite skips before a statement: whitespace, comments, empty statements. */
const BETWEEN_STATEMENTS = /^(?:[ \t\n\f\r\uFEFF;]|--[^\n]*(?:\n|$)|\/\*[\s\S]*?(?:\*\/|$))+/;

/**
 * Run every statement of a migration file, stopping at the first that fails.
 *
 * `database.exec(sql)` does not stop: before Bun 1.4.4 it drops the runtime
 * error of every statement except one that ends the text, so a failed copy
 * went on to drop its source table and was recorded as applied (#6916).
 *
 * SQLite decides where each statement ends. `prepare` compiles the first one
 * and `toString` returns exactly the text it compiled, so quotes, comments and
 * trigger bodies are never split here. Anything it does not return verbatim
 * (a bind parameter), or cannot compile, refuses the file. The caller's
 * transaction then rolls the whole file back.
 */
function runMigrationSql(database: Database, sql: string): void {
  let rest = sql.replace(BETWEEN_STATEMENTS, "");
  while (rest) {
    const statement = database.prepare(rest);
    try {
      const text = statement.toString();
      if (!text || !rest.startsWith(text))
        throw new Error("A migration statement could not be read back; use no bind parameters.");
      statement.run();
      rest = rest.slice(text.length).replace(BETWEEN_STATEMENTS, "");
    } finally {
      statement.finalize();
    }
  }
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
  let files: string[];
  try {
    files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
  } catch {
    log?.emit({ severityText: "WARN", body: "no migrations directory; skipping migrations" });
    return;
  }
  // Only a missing/unreadable migrations directory skips; unreadable .sql
  // files inside an existing directory must fail closed.
  const loaded = loadMigrations(migrationsDir, files);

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
          for (const entry of batch.entries) {
            log?.emit({
              severityText: "INFO",
              body: "applying migration",
              attributes: { file: entry.file },
            });
            const uiSchema = entry.journal
              ? (schemaVersion.get() as { schema_version: number }).schema_version
              : 0;
            runMigrationSql(database, entry.sql);
            if (
              entry.journal &&
              (schemaVersion.get() as { schema_version: number }).schema_version !== uiSchema
            )
              throw new Error(
                `Journal migration ${entry.file} changed the UI database; create journal objects as journal.<name>.`,
              );
            (entry.journal ? insertJournal : insertMain).run(entry.file, Date.now());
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
        runMigrationSql(database, sql);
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
