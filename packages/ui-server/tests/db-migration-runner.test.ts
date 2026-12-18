import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import {
  existsSync,
  unlinkSync,
  mkdirSync,
  mkdtempSync,
  copyFileSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  rmSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "node:os";
import { createUiDb } from "../src/db/client";
import { journalDatabasePath } from "../src/db/journal-database";
import { beginSafetyCollection } from "../src/governance/safety-store";

let testDb: string;
let migrationsDir: string;

// The migration directory is deliberately relative to the production module.
// Copy that exact module into a temporary package layout so custom SQL fixtures
// reach the real factory without editing shipped migrations or cloning its logic.
let fixtureRoot: string;
let createDatabase: typeof import("../src/db/client").createUiDb;
function runMigrations() {
  const migrated = createDatabase(testDb);
  migrated.close();
}

describe("migration runner", () => {
  let db: Database;

  // Build the real schema once. Closing the only connection checkpoints
  // both files before any test copies them. Each case still runs the actual
  // factory against its own SQL, database, journal and migration receipts.
  let seedRoot: string;
  let seed: string;
  beforeAll(() => {
    seedRoot = mkdtempSync(join(tmpdir(), "brain-ui-migration-seed-"));
    seed = join(seedRoot, "seed.db");
    createUiDb(seed).close();
  });
  afterAll(() => rmSync(seedRoot, { recursive: true, force: true }));

  beforeEach(async () => {
    fixtureRoot = mkdtempSync(join(tmpdir(), "brain-ui-migration-source-"));
    testDb = join(fixtureRoot, "ui.db");
    migrationsDir = join(fixtureRoot, "migrations");
    copyFileSync(seed, testDb);
    copyFileSync(journalDatabasePath(seed), journalDatabasePath(testDb));
    const sourceDir = join(fixtureRoot, "src/db");
    mkdirSync(sourceDir, { recursive: true });
    copyFileSync(join(import.meta.dir, "../src/db/client.ts"), join(sourceDir, "client.ts"));
    copyFileSync(
      join(import.meta.dir, "../src/db/journal-database.ts"),
      join(sourceDir, "journal-database.ts"),
    );
    const { symlinkSync } = await import("fs");
    // Use the actual safety implementation and its package-local dependency
    // closure, while only the migration directory varies for these cases.
    symlinkSync(join(import.meta.dir, "../src/governance"), join(fixtureRoot, "src/governance"));
    ({ createUiDb: createDatabase } = await import(join(sourceDir, "client.ts")));
    mkdirSync(migrationsDir, { recursive: true });
    // The factory also migrates/recovers safety history after SQL. Start
    // from its real schema so custom SQL does not bypass that startup path.
    // Remove only the receipts and settings used as preconditions below.
    db = createUiDb(testDb);
    db.exec(
      "DROP TABLE _migrations; DELETE FROM journal.turn_journal_migrations; DROP TABLE settings;",
    );
  });

  afterEach(() => {
    db.close();
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  test("creates _migrations table if not exists", () => {
    runMigrations();
    const tables = db
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name='_migrations'")
      .all();
    expect(tables).toHaveLength(1);
  });

  test("applies a single migration", () => {
    writeFileSync(
      join(migrationsDir, "001_create_users.sql"),
      "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);",
    );

    runMigrations();

    const tables = db
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name='users'")
      .all();
    expect(tables).toHaveLength(1);

    const applied = db.query("SELECT filename FROM _migrations").all() as any[];
    expect(applied).toHaveLength(1);
    expect(applied[0].filename).toBe("001_create_users.sql");
  });

  test("applies migrations in order", () => {
    writeFileSync(
      join(migrationsDir, "001_create_users.sql"),
      "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);",
    );
    writeFileSync(
      join(migrationsDir, "002_add_email.sql"),
      "ALTER TABLE users ADD COLUMN email TEXT;",
    );

    runMigrations();

    // Both applied
    const applied = db.query("SELECT filename FROM _migrations ORDER BY id").all() as any[];
    expect(applied).toHaveLength(2);
    expect(applied[0].filename).toBe("001_create_users.sql");
    expect(applied[1].filename).toBe("002_add_email.sql");

    // Table has email column
    db.prepare("INSERT INTO users (name, email) VALUES (?, ?)").run(
      "Odysseus",
      "odysseus@example.com",
    );
    const user = db.query("SELECT * FROM users WHERE name = 'Odysseus'").get() as any;
    expect(user.email).toBe("odysseus@example.com");
  });

  test("skips already-applied migrations", () => {
    writeFileSync(
      join(migrationsDir, "001_create_users.sql"),
      "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);",
    );

    // Apply once
    runMigrations();

    // Add a second migration
    writeFileSync(
      join(migrationsDir, "002_add_email.sql"),
      "ALTER TABLE users ADD COLUMN email TEXT;",
    );

    // Apply again - should only apply 002
    runMigrations();

    const applied = db.query("SELECT filename FROM _migrations ORDER BY id").all() as any[];
    expect(applied).toHaveLength(2);
  });

  test("handles empty migrations directory", () => {
    runMigrations();
    const applied = db.query("SELECT COUNT(*) as n FROM _migrations").get() as any;
    expect(applied.n).toBe(0);
  });

  test("handles missing migrations directory gracefully", () => {
    rmSync(migrationsDir, { recursive: true });
    runMigrations();
    expect(existsSync(migrationsDir)).toBe(false);
    expect(db.query("SELECT filename FROM _migrations").all()).toEqual([]);
  });

  test("ignores non-.sql files", () => {
    writeFileSync(join(migrationsDir, "README.md"), "# Migrations");
    writeFileSync(
      join(migrationsDir, "001_test.sql"),
      "CREATE TABLE test (id INTEGER PRIMARY KEY);",
    );

    runMigrations();

    expect(db.query("SELECT filename FROM _migrations").all()).toEqual([
      { filename: "001_test.sql" },
    ]);
  });

  test("records applied_at timestamp", () => {
    const before = Date.now();
    writeFileSync(
      join(migrationsDir, "001_test.sql"),
      "CREATE TABLE test (id INTEGER PRIMARY KEY);",
    );

    runMigrations();

    const row = db.query("SELECT applied_at FROM _migrations LIMIT 1").get() as any;
    expect(row.applied_at).toBeGreaterThanOrEqual(before);
    expect(row.applied_at).toBeLessThanOrEqual(Date.now());
  });

  test("the legacy-session migration advances the epoch exactly once", () => {
    db.exec(`
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO settings (key, value, updated_at)
      VALUES ('auth.sessionsEpoch', '7', 1);
    `);
    writeFileSync(
      join(migrationsDir, "014_invalidate_legacy_sessions.sql"),
      readFileSync(
        join(import.meta.dir, "../migrations/014_invalidate_legacy_sessions.sql"),
        "utf8",
      ),
    );

    runMigrations();
    expect(db.query("SELECT value FROM settings WHERE key = 'auth.sessionsEpoch'").get()).toEqual({
      value: "8",
    });

    runMigrations();
    expect(db.query("SELECT value FROM settings WHERE key = 'auth.sessionsEpoch'").get()).toEqual({
      value: "8",
    });
  });

  test("the legacy-session migration creates the downgrade guard when absent", () => {
    db.exec(`
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    writeFileSync(
      join(migrationsDir, "014_invalidate_legacy_sessions.sql"),
      readFileSync(
        join(import.meta.dir, "../migrations/014_invalidate_legacy_sessions.sql"),
        "utf8",
      ),
    );

    runMigrations();

    expect(db.query("SELECT value FROM settings WHERE key = 'auth.sessionsEpoch'").get()).toEqual({
      value: "1",
    });
  });

  test("a migration after the journal split changes the journal file and records its receipt there (#2789)", () => {
    writeFileSync(
      join(migrationsDir, "001_journal.sql"),
      "CREATE TABLE turn_journal_fixture (id TEXT PRIMARY KEY); INSERT INTO turn_journal_fixture VALUES ('ithaca');",
    );
    writeFileSync(
      join(migrationsDir, "064_extend.journal.sql"),
      "ALTER TABLE journal.turn_journal_fixture ADD COLUMN port TEXT; UPDATE journal.turn_journal_fixture SET port = 'harbor';",
    );
    writeFileSync(
      join(migrationsDir, "065_harbor.sql"),
      "CREATE TABLE harbor (id INTEGER PRIMARY KEY);",
    );
    const migrated = createDatabase(testDb);
    try {
      expect(
        migrated
          .query("SELECT name FROM main.sqlite_master WHERE name GLOB 'turn_journal_*'")
          .all(),
        "JOURNAL_MOVED_BEFORE_LATER_MIGRATIONS",
      ).toEqual([]);
      expect(
        migrated.query("SELECT id, port FROM journal.turn_journal_fixture").all(),
        "JOURNAL_MIGRATION_CHANGES_JOURNAL_FILE",
      ).toEqual([{ id: "ithaca", port: "harbor" }]);
      expect(
        migrated.query("SELECT filename FROM journal.turn_journal_migrations").all(),
        "JOURNAL_MIGRATION_RECEIPT_IN_JOURNAL_FILE",
      ).toEqual([{ filename: "064_extend.journal.sql" }]);
      expect(
        migrated.query("SELECT filename FROM main._migrations ORDER BY filename").all(),
      ).toEqual([{ filename: "001_journal.sql" }, { filename: "065_harbor.sql" }]);
    } finally {
      migrated.close();
    }
    // A second start applies nothing again.
    createDatabase(testDb).close();
  });

  test("a journal migration that would change the UI database is refused (#2789)", () => {
    writeFileSync(
      join(migrationsDir, "001_journal.sql"),
      "CREATE TABLE turn_journal_fixture (id TEXT PRIMARY KEY);",
    );
    // Unqualified, this would create the table in the UI database and commit apart from its receipt.
    writeFileSync(
      join(migrationsDir, "064_future.journal.sql"),
      "CREATE TABLE turn_journal_future (id TEXT PRIMARY KEY);",
    );
    expect(() => createDatabase(testDb), "JOURNAL_MIGRATION_STAYS_IN_JOURNAL_FILE").toThrow(
      "changed the UI database",
    );
  });

  test("custom SQL still runs safety recovery before returning the database", () => {
    beginSafetyCollection(db, {
      turnId: "ithaca-turn",
      bindingId: "ithaca-epoch",
      principalId: null,
      sessionId: null,
      backendId: "pi",
      at: Date.parse("2026-07-12T00:00:00Z"),
    });
    runMigrations();
    expect(
      db.query("SELECT ended, gap FROM safety_collections WHERE turn_id='ithaca-turn'").get(),
      "MIGRATION_FACTORY_PRESERVES_SAFETY_STARTUP",
    ).toEqual({ ended: 1, gap: "host_restart_unknown" });
  });

  test("repeated fresh databases match migration output, timestamps, permissions, and filename-ordered logs", async () => {
    const root = mkdtempSync("/tmp/brain-ui-fresh-parity-");
    const firstPath = join(root, "first.db");
    const secondPath = join(root, "second.db");
    const firstLogs: string[] = [];
    const secondLogs: string[] = [];
    const collect = (bucket: string[]) => ({
      emit(record: { body?: unknown; attributes?: Record<string, unknown> }) {
        if (record.body === "applying migration" && typeof record.attributes?.file === "string") {
          bucket.push(record.attributes.file);
        }
      },
    });
    const schemaSnapshot = (conn: Database, schema: "main" | "journal") =>
      conn
        .query(
          `SELECT type, name, tbl_name, sql FROM ${schema}.sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
        )
        .all();
    const freshClient = (await import(
      `../src/db/client.js?fresh-parity=${Date.now()}`
    )) as typeof import("../src/db/client");
    const firstDb = freshClient.createUiDb(firstPath, { log: collect(firstLogs) as never });
    const beforeSecond = Date.now();
    const secondDb = freshClient.createUiDb(secondPath, { log: collect(secondLogs) as never });
    try {
      expect(schemaSnapshot(secondDb, "main"), "FRESH_BATCH_MATCHES_MAIN_SCHEMA").toEqual(
        schemaSnapshot(firstDb, "main"),
      );
      expect(schemaSnapshot(secondDb, "journal"), "FRESH_BATCH_MATCHES_JOURNAL_SCHEMA").toEqual(
        schemaSnapshot(firstDb, "journal"),
      );
      expect(
        secondDb.query("SELECT id, filename FROM _migrations ORDER BY id").all(),
        "FRESH_BATCH_MATCHES_MAIN_MIGRATIONS",
      ).toEqual(firstDb.query("SELECT id, filename FROM _migrations ORDER BY id").all());
      expect(
        secondDb
          .query("SELECT filename FROM journal.turn_journal_migrations ORDER BY filename")
          .all(),
        "FRESH_BATCH_MATCHES_JOURNAL_MIGRATIONS",
      ).toEqual(
        firstDb
          .query("SELECT filename FROM journal.turn_journal_migrations ORDER BY filename")
          .all(),
      );
      expect(secondDb.query("PRAGMA main.integrity_check").all()).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(secondDb.query("PRAGMA journal.integrity_check").all()).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(secondDb.query("PRAGMA main.journal_mode").get()).toEqual({ journal_mode: "wal" });
      expect(secondDb.query("PRAGMA journal.journal_mode").get()).toEqual({ journal_mode: "wal" });
      expect(secondDb.query("PRAGMA journal.auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
      expect(secondDb.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
      expect(statSync(journalDatabasePath(secondPath)).mode & 0o777).toBe(
        statSync(secondPath).mode & 0o777,
      );
      const stamped = secondDb
        .query("SELECT MIN(applied_at) AS minAt, MAX(applied_at) AS maxAt FROM _migrations")
        .get() as { minAt: number; maxAt: number };
      expect(stamped.minAt).toBeGreaterThanOrEqual(beforeSecond);
      expect(stamped.maxAt).toBeLessThanOrEqual(Date.now());
      const epoch = secondDb
        .query("SELECT value, updated_at FROM settings WHERE key = 'auth.sessionsEpoch'")
        .get() as { value: string; updated_at: number };
      expect(epoch.value).toBe("1");
      // 014_invalidate_legacy_sessions.sql writes strftime('%s','now') * 1000 (second granularity).
      expect(epoch.updated_at).toBeGreaterThanOrEqual(Math.floor(beforeSecond / 1000) * 1000);
      const expectedMigrationFiles = readdirSync(join(import.meta.dir, "../migrations"))
        .filter((file) => file.endsWith(".sql"))
        .sort();
      expect(firstLogs, "FIRST_BOOT_LOGS_IN_FILENAME_ORDER").toEqual(expectedMigrationFiles);
      expect(secondLogs, "SECOND_BOOT_LOGS_IN_FILENAME_ORDER").toEqual(expectedMigrationFiles);
    } finally {
      firstDb.close();
      secondDb.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("batched fresh migrations stop at a failing post-split journal migration without committing later main migrations", () => {
    const freshPath = join(fixtureRoot, "ordered-fresh.db");
    writeFileSync(
      join(migrationsDir, "001_pre.sql"),
      "CREATE TABLE pre_split_t (id INTEGER PRIMARY KEY);",
    );
    writeFileSync(join(migrationsDir, "064_bad.journal.sql"), "THIS IS INVALID JOURNAL SQL;");
    writeFileSync(
      join(migrationsDir, "065_later_main.sql"),
      "CREATE TABLE later_main_t (id INTEGER PRIMARY KEY);",
    );
    expect(() => createDatabase(freshPath)).toThrow();
    const inspect = new Database(freshPath);
    try {
      const applied = (
        inspect.query("SELECT filename FROM _migrations ORDER BY filename").all() as {
          filename: string;
        }[]
      ).map((r) => r.filename);
      expect(applied, "LATER_MAIN_MIGRATION_NOT_COMMITTED").not.toContain("065_later_main.sql");
      const laterTable = inspect
        .query("SELECT name FROM sqlite_master WHERE type='table' AND name='later_main_t'")
        .get();
      expect(laterTable, "LATER_MAIN_TABLE_NOT_CREATED").toBeNull();
    } finally {
      inspect.close();
    }
  });

  test("fails closed when a migration file inside an existing migrations directory cannot be read", async () => {
    const { symlinkSync } = await import("fs");
    const freshPath = join(fixtureRoot, "broken-migration-file.db");
    writeFileSync(
      join(migrationsDir, "001_ok.sql"),
      "CREATE TABLE ok_table (id INTEGER PRIMARY KEY);",
    );
    symlinkSync(join(fixtureRoot, "does-not-exist.sql"), join(migrationsDir, "002_broken.sql"));
    expect(() => createDatabase(freshPath), "UNREADABLE_MIGRATION_FILE_FAILS_CLOSED").toThrow();
  });

  test("fresh database startup handles orphaned -wal sidecars and pre-existing empty journal files cleanly", async () => {
    const root = mkdtempSync("/tmp/brain-ui-fresh-sidecar-");
    const freshClient = (await import(
      `../src/db/client.js?sidecar-guard=${Date.now()}`
    )) as typeof import("../src/db/client");

    // Orphaned -wal beside a deleted DB must not replay stale frames onto a fresh DB.
    const orphanPath = join(root, "orphan.db");
    const donor = freshClient.createUiDb(orphanPath);
    donor.exec("PRAGMA wal_autocheckpoint = 0");
    donor
      .query("INSERT INTO settings (key, value, updated_at) VALUES ('stale.sentinel', 'old', 1)")
      .run();
    const savedWal = readFileSync(`${orphanPath}-wal`);
    expect(savedWal.byteLength, "DONOR_WAL_HAS_UNCHECKPOINTED_FRAMES").toBeGreaterThan(0);
    donor.close();
    for (const suffix of [
      "",
      "-wal",
      "-shm",
      ".journal.db",
      ".journal.db-wal",
      ".journal.db-shm",
    ]) {
      if (existsSync(orphanPath + suffix)) unlinkSync(orphanPath + suffix);
    }
    writeFileSync(`${orphanPath}-wal`, savedWal);
    const reopened = freshClient.createUiDb(orphanPath);
    try {
      const leaked = reopened
        .query("SELECT value FROM settings WHERE key = 'stale.sentinel'")
        .get();
      expect(leaked, "ORPHAN_WAL_FRAMES_NOT_REPLAYED").toBeNull();
    } finally {
      reopened.close();
    }

    // Pre-existing empty journal file beside a nonexistent main DB must stay bootable.
    const preJournalPath = join(root, "pre-journal.db");
    writeFileSync(`${preJournalPath}.journal.db`, "");
    const firstOpen = freshClient.createUiDb(preJournalPath);
    firstOpen.close();
    const secondOpen = freshClient.createUiDb(preJournalPath);
    try {
      expect(secondOpen.query("PRAGMA main.integrity_check").all()).toEqual([
        { integrity_check: "ok" },
      ]);
      expect(secondOpen.query("PRAGMA journal.integrity_check").all()).toEqual([
        { integrity_check: "ok" },
      ]);
      const journalMigrations = secondOpen
        .query("SELECT COUNT(*) AS n FROM journal.turn_journal_migrations")
        .get() as { n: number };
      expect(journalMigrations.n).toBeGreaterThan(0);
    } finally {
      secondOpen.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("repeated :memory: databases reuse the migrated template with identical schema, seed rows, isolation, and log bypass", async () => {
    const freshClient = await import("../src/db/client.js");
    const first = freshClient.createUiDb(":memory:");
    const second = freshClient.createUiDb(":memory:");
    const loggedFiles: string[] = [];
    const logged = freshClient.createUiDb(":memory:", {
      log: {
        emit(record: { body?: unknown; attributes?: Record<string, unknown> }) {
          if (record.body === "applying migration" && typeof record.attributes?.file === "string") {
            loggedFiles.push(record.attributes.file);
          }
        },
      } as never,
    });
    try {
      const schemaOf = (database: Database, schema: "main" | "journal") =>
        database
          .query(
            `SELECT type, name, tbl_name, sql FROM ${schema}.sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
          )
          .all();
      expect(schemaOf(second, "main"), "MEMORY_TEMPLATE_MAIN_SCHEMA").toEqual(
        schemaOf(logged, "main"),
      );
      expect(schemaOf(second, "journal"), "MEMORY_TEMPLATE_JOURNAL_SCHEMA").toEqual(
        schemaOf(logged, "journal"),
      );
      expect(
        second.query("PRAGMA journal.auto_vacuum").all(),
        "MEMORY_TEMPLATE_JOURNAL_AUTO_VACUUM",
      ).toEqual(logged.query("PRAGMA journal.auto_vacuum").all());
      expect(
        second.query("PRAGMA journal.foreign_keys").all(),
        "MEMORY_TEMPLATE_JOURNAL_FOREIGN_KEYS",
      ).toEqual(logged.query("PRAGMA journal.foreign_keys").all());
      expect(
        second.query("PRAGMA main.foreign_keys").all(),
        "MEMORY_TEMPLATE_MAIN_FOREIGN_KEYS",
      ).toEqual(logged.query("PRAGMA main.foreign_keys").all());
      expect(
        second.query("SELECT * FROM journal.turn_journal_allocation").all(),
        "MEMORY_TEMPLATE_JOURNAL_SEED_ROWS",
      ).toEqual(logged.query("SELECT * FROM journal.turn_journal_allocation").all());
      expect(
        second
          .query("SELECT filename FROM journal.turn_journal_migrations ORDER BY filename")
          .all(),
        "MEMORY_TEMPLATE_JOURNAL_RECEIPTS",
      ).toEqual(
        logged
          .query("SELECT filename FROM journal.turn_journal_migrations ORDER BY filename")
          .all(),
      );
      expect(second.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
      expect(second.query("PRAGMA journal.foreign_keys").get()).toEqual({ foreign_keys: 1 });

      // Complete cross-handle isolation: writing to first never leaks into second.
      first
        .query("INSERT INTO settings (key, value, updated_at) VALUES ('odysseus.iso', 'ithaca', 1)")
        .run();
      expect(
        second.query("SELECT value FROM settings WHERE key = 'odysseus.iso'").get(),
        "MEMORY_TEMPLATE_ISOLATED",
      ).toBeNull();

      // Supplying options.log bypasses the cached template and emits every migration log.
      const expectedMigrationFiles = readdirSync(join(import.meta.dir, "../migrations"))
        .filter((file) => file.endsWith(".sql"))
        .sort();
      expect(loggedFiles, "MEMORY_LOG_OPTION_BYPASSES_CACHE").toEqual(expectedMigrationFiles);
    } finally {
      first.close();
      second.close();
      logged.close();
    }
  });
});
