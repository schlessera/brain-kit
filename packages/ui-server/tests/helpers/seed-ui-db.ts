/**
 * Process-scoped pre-migrated SQLite seed for test apps.
 *
 * Builds one real migrated UI+journal database via `createUiDb` per process,
 * checkpoints it by closing the sole handle, and copies the two files into
 * fresh test DB paths (~0.4 ms vs ~100 ms of SQLite DDL per test). Production
 * `createUiDb` still opens the copied file, verifies migrations and runs boot
 * safety recovery unchanged.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb, type CreateUiDbOptions } from "../../src/db/client.js";
import { journalDatabasePath } from "../../src/db/journal-database.js";
import {
  openSqliteWriter,
  withSqliteWriterPoolForTest,
  type SqliteWriter,
} from "../../src/db/write-worker.js";
import type { Database } from "bun:sqlite";

let seedDir: string | undefined;
let seedMain: string | undefined;
let seedJournal: string | undefined;
let cleanupRegistered = false;

function ensureSeed(): { main: string; journal: string } {
  if (seedMain && seedJournal && existsSync(seedMain) && existsSync(seedJournal)) {
    return { main: seedMain, journal: seedJournal };
  }
  if (seedDir) rmSync(seedDir, { recursive: true, force: true });
  seedDir = mkdtempSync(join(tmpdir(), "brain-ui-db-seed-"));
  seedMain = join(seedDir, "seed.db");
  seedJournal = journalDatabasePath(seedMain);
  createUiDb(seedMain).close();
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.once("exit", () => {
      if (seedDir) rmSync(seedDir, { recursive: true, force: true });
    });
  }
  return { main: seedMain, journal: seedJournal };
}

/**
 * Seeds a nonexistent file-backed test database from the process's real
 * migrated template. No-op for existing files, sidecars or ephemeral DBs.
 */
export function seedTestUiDb(dbPath: string): void {
  if (!dbPath || dbPath === ":memory:") return;
  const journalPath = journalDatabasePath(dbPath);
  if (
    existsSync(dbPath) ||
    existsSync(`${dbPath}-wal`) ||
    existsSync(`${dbPath}-shm`) ||
    existsSync(journalPath)
  )
    return;
  const seed = ensureSeed();
  copyFileSync(seed.main, dbPath);
  copyFileSync(seed.journal, journalPath);
}

/** Seed a nonexistent file DB from the process's real migrated template, then open via `createUiDb`. */
export function createTestUiDb(dbPath: string, options?: CreateUiDbOptions): Database {
  seedTestUiDb(dbPath);
  return createUiDb(dbPath, options);
}

/** Open a test write worker inside `withSqliteWriterPoolForTest` so clean closes reuse idle threads. */
export function openTestSqliteWriter(...args: Parameters<typeof openSqliteWriter>): SqliteWriter {
  return withSqliteWriterPoolForTest(() => openSqliteWriter(...args));
}
