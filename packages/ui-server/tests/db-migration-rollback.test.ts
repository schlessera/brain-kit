/**
 * A migration file whose statement fails must leave nothing behind: no later
 * statement of the file, no receipt, no lost row (#6916). `Database.exec` on a
 * whole file does not give that. Up to Bun 1.4.3 it drops the runtime error of
 * every statement except one that ends the text, so a failed table copy went on
 * to drop its source and was recorded as applied. Bun 1.4.4 reports the error,
 * so the rollback cases can fail for that reason only on an older Bun, such as
 * the one CI pins.
 *
 * Every case runs the real factory over the real migrations, with one trial
 * migration added last, and reads the files back through separate connections.
 * As in db-migration-runner.test.ts, the module is copied into a temporary
 * package layout because the runner reads the migrations beside itself.
 *
 * Keyless and offline.
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { journalDatabasePath } from "../src/db/journal-database.js";

const MIGRATIONS = join(import.meta.dir, "../migrations");
const shipped = readdirSync(MIGRATIONS)
  .filter((file) => file.endsWith(".sql"))
  .sort();

let root: string;
let seed: string;
let path: string;
let openSharedUiDb: typeof import("../src/db/client.js").openSharedUiDb;
let createUiDb: typeof import("../src/db/client.js").createUiDb;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "odysseus-migration-rollback-"));
  mkdirSync(join(root, "src/db"), { recursive: true });
  for (const file of ["client.ts", "journal-database.ts"])
    copyFileSync(join(import.meta.dir, "../src/db", file), join(root, "src/db", file));
  symlinkSync(join(import.meta.dir, "../src/governance"), join(root, "src/governance"));
  cpSync(MIGRATIONS, join(root, "migrations"), { recursive: true });
  ({ createUiDb, openSharedUiDb } = await import(join(root, "src/db/client.ts")));
  // An already migrated database, closed so that a copy needs no WAL.
  seed = join(root, "seed.db");
  openSharedUiDb(seed).close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeEach(() => {
  path = join(mkdtempSync(join(root, "case-")), "ui.db");
});
afterEach(() => {
  for (const file of readdirSync(join(root, "migrations")))
    if (!shipped.includes(file)) rmSync(join(root, "migrations", file));
});

type Schema = "main" | "journal";
const fileOf = (schema: Schema) => (schema === "main" ? path : journalDatabasePath(path));
const trialFile = (schema: Schema) =>
  schema === "main" ? "999_trial.sql" : "999_trial.journal.sql";
const provide = (file: string, sql: string) => writeFileSync(join(root, "migrations", file), sql);

/** Read or change one database file through a connection of its own. */
function using<T>(file: string, body: (db: Database) => T): T {
  const db = new Database(file);
  try {
    return body(db);
  } finally {
    db.close();
  }
}

/** Every receipt outside the shipped migrations, in either file. */
function trialReceipts(): { main: string[]; journal: string[] } {
  const read = (file: string, table: string) =>
    using(file, (db) =>
      (db.query(`SELECT filename FROM ${table} ORDER BY filename`).all() as { filename: string }[])
        .map((row) => row.filename)
        .filter((name) => !shipped.includes(name)),
    );
  return {
    main: read(path, "_migrations"),
    journal: read(journalDatabasePath(path), "turn_journal_migrations"),
  };
}

/** The trial objects of one file, and the rows of each trial table. */
function trialState(schema: Schema) {
  return using(fileOf(schema), (db) => {
    const objects = db
      .query("SELECT type, name, sql FROM sqlite_schema WHERE name GLOB 'trial_*' ORDER BY name")
      .all() as { type: string; name: string; sql: string }[];
    const rows = objects
      .filter((object) => object.type === "table")
      .map(({ name }) => [name, db.query(`SELECT * FROM "${name}" ORDER BY 1`).values()]);
    return { objects, rows: Object.fromEntries(rows) as Record<string, unknown[][]> };
  });
}

function openError(): unknown {
  try {
    openSharedUiDb(path).close();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** `$` stands for the schema prefix, so one case serves both files. */
const inSchema = (sql: string, schema: Schema) =>
  sql.replaceAll("$", schema === "journal" ? "journal." : "");

const SETUP = "CREATE TABLE $trial_source(a); INSERT INTO $trial_source VALUES (1), (2);";
const CORRECTED = "INSERT INTO $trial_dest SELECT a + 10 FROM $trial_source;";
const DROP = "DROP TABLE $trial_source;";

const failures = [
  {
    name: "a CHECK failure in the copy",
    dest: "CREATE TABLE $trial_dest(a CHECK (a <> 2));",
    copy: `INSERT INTO $trial_dest SELECT a FROM $trial_source; ${DROP}`,
    error: "CHECK constraint failed",
  },
  {
    name: "a trigger that aborts the copy",
    dest: `CREATE TABLE $trial_dest(a);
      CREATE TRIGGER $trial_refuse BEFORE INSERT ON trial_dest WHEN NEW.a = 2
      BEGIN SELECT RAISE(ABORT, 'the copy; refused'); END;`,
    copy: `INSERT INTO $trial_dest SELECT a FROM $trial_source; ${DROP}`,
    error: "the copy; refused",
  },
  {
    name: "a foreign key the copy breaks",
    dest: `CREATE TABLE $trial_parent(id INTEGER PRIMARY KEY); INSERT INTO $trial_parent VALUES (1), (11), (12);
      CREATE TABLE $trial_dest(a REFERENCES trial_parent(id));`,
    copy: `INSERT INTO $trial_dest SELECT a FROM $trial_source; ${DROP}`,
    error: "FOREIGN KEY constraint failed",
  },
  {
    // SQLite ends the transaction itself here, so statements after this one,
    // and the receipt, would commit on their own.
    name: "a conflict that rolls the transaction back",
    dest: "CREATE TABLE $trial_dest(a CHECK (a <> 2));",
    copy: `INSERT OR ROLLBACK INTO $trial_dest SELECT a FROM $trial_source; ${DROP}`,
    error: "CHECK constraint failed",
  },
  {
    name: "a failing last statement with a comment after it",
    dest: "CREATE TABLE $trial_dest(a CHECK (a <> 2));",
    copy: `CREATE TABLE $trial_other(a); INSERT INTO $trial_dest SELECT a FROM $trial_source;\n-- copied\n`,
    error: "CHECK constraint failed",
  },
];

describe.each(["main", "journal"] as const)("a failed migration of the %s file", (schema) => {
  const file = trialFile(schema);

  test.each(failures)("on upgrade keeps the rows: $name", ({ dest, copy, error }) => {
    copyFileSync(seed, path);
    copyFileSync(journalDatabasePath(seed), journalDatabasePath(path));
    using(fileOf(schema), (db) => {
      for (const sql of [SETUP, dest]) db.exec(sql.replaceAll("$", ""));
    });
    const before = trialState(schema);
    expect(before.rows.trial_source, "ROLLBACK_UPGRADE_HAS_ROWS").toEqual([[1], [2]]);
    provide(file, inSchema(copy, schema));
    provide("999_trial_later.sql", "CREATE TABLE trial_later(a);");

    expect(String(openError()), "ROLLBACK_UPGRADE_REPORTS_THE_FAILURE").toContain(error);
    expect(trialState(schema), "ROLLBACK_UPGRADE_KEEPS_ROWS_AND_SCHEMA").toEqual(before);
    expect(trialReceipts(), "ROLLBACK_UPGRADE_NO_RECEIPT").toEqual({ main: [], journal: [] });

    provide(file, inSchema(`${CORRECTED} ${DROP}`, schema));
    // The second open must find nothing to do: the source is gone, and a
    // repeated copy would fail or add rows.
    for (const open of ["first", "second"]) {
      expect(openError(), `ROLLBACK_UPGRADE_CORRECTED_OPENS ${open}`).toBeUndefined();
      const { trial_source, trial_dest }: { trial_source?: unknown; trial_dest?: unknown } =
        trialState(schema).rows;
      expect({ trial_source, trial_dest }, `ROLLBACK_UPGRADE_COPIED_ONCE ${open}`).toEqual({
        trial_source: undefined,
        trial_dest: [[11], [12]],
      });
      expect(trialReceipts(), `ROLLBACK_UPGRADE_ONE_RECEIPT ${open}`).toEqual(
        schema === "main"
          ? { main: [file, "999_trial_later.sql"], journal: [] }
          : { main: ["999_trial_later.sql"], journal: [file] },
      );
    }
  });

  test.each(failures)("on first boot leaves nothing: $name", ({ dest, copy, error }) => {
    const prepare = `${SETUP}\n${dest}\n`;
    provide(file, inSchema(prepare + copy, schema));

    expect(String(openError()), "ROLLBACK_FIRST_BOOT_REPORTS_THE_FAILURE").toContain(error);
    expect(trialState(schema), "ROLLBACK_FIRST_BOOT_LEAVES_NOTHING").toEqual({
      objects: [],
      rows: {},
    });
    expect(trialReceipts(), "ROLLBACK_FIRST_BOOT_NO_RECEIPT").toEqual({ main: [], journal: [] });

    provide(file, inSchema(`${prepare}${CORRECTED} ${DROP}`, schema));
    for (const open of ["first", "second"]) {
      expect(openError(), `ROLLBACK_FIRST_BOOT_CORRECTED_OPENS ${open}`).toBeUndefined();
      expect(trialState(schema).rows.trial_dest, `ROLLBACK_FIRST_BOOT_COPIED_ONCE ${open}`).toEqual(
        [[11], [12]],
      );
      expect(trialReceipts()[schema], `ROLLBACK_FIRST_BOOT_ONE_RECEIPT ${open}`).toEqual([file]);
    }
  });
});

// Every place a semicolon does not end a statement, and every kind of text
// between statements.
const VALID = `\uFEFF-- a comment; with a semicolon
;; /* another; one */
CREATE TABLE $trial_harbor(id INTEGER PRIMARY KEY, "odd;name" TEXT, [other;name] TEXT, \`third;name\` TEXT);
CREATE TABLE $trial_ship(id INTEGER PRIMARY KEY, harbor REFERENCES trial_harbor(id) ON DELETE CASCADE, note TEXT);
CREATE TABLE $trial_log(id INTEGER PRIMARY KEY, line TEXT);
CREATE TRIGGER $trial_arrive AFTER INSERT ON trial_ship
BEGIN
  INSERT INTO trial_log(line) VALUES (CASE WHEN NEW.note IS NULL THEN 'quiet;' ELSE 'arrived; ' || NEW.note END);
  INSERT INTO trial_log(line) SELECT 'end;' -- end; of trigger
  ;
END;
INSERT INTO $trial_harbor VALUES (1, 'it''s; Ithaca', 'Ἰθάκη; “home”', 'é;'), (2, 'Ogygia', NULL, NULL);
/* between; statements */ INSERT INTO $trial_ship VALUES (1, 1, 'Ἀργώ; ?1'), (2, 2, NULL);
DELETE FROM $trial_harbor WHERE id = 2;
DROP TRIGGER $trial_arrive;
UPDATE $trial_log SET line = upper(line) WHERE id = 1 /* no semicolon; at the end */`;

test.each([
  ["main", "first boot"],
  ["main", "upgrade"],
  ["journal", "first boot"],
  ["journal", "upgrade"],
] as const)("a valid %s migration runs every statement in order on %s", (schema, boot) => {
  if (boot === "upgrade") {
    copyFileSync(seed, path);
    copyFileSync(journalDatabasePath(seed), journalDatabasePath(path));
  }
  provide(trialFile(schema), inSchema(VALID, schema));

  expect(openError(), "ROLLBACK_VALID_OPENS").toBeUndefined();
  const { objects, rows } = trialState(schema);
  expect(
    objects.map((object) => object.name),
    "ROLLBACK_VALID_OBJECTS",
  ).toEqual(["trial_harbor", "trial_log", "trial_ship"]);
  expect(rows, "ROLLBACK_VALID_ROWS").toEqual({
    trial_harbor: [[1, "it's; Ithaca", "Ἰθάκη; “home”", "é;"]],
    trial_log: [
      [1, "ARRIVED; Ἀργώ; ?1"],
      [2, "end;"],
      [3, "quiet;"],
      [4, "end;"],
    ],
    trial_ship: [[1, 1, "Ἀργώ; ?1"]],
  });
  expect(trialReceipts()[schema], "ROLLBACK_VALID_RECEIPT").toEqual([trialFile(schema)]);
});

test.each([
  ["first boot", shipped[0]!],
  ["upgrade", "999_trial.sql"],
])("a process that loses a race on %s takes the winner's migrations", (boot, raced) => {
  if (boot === "upgrade") {
    copyFileSync(seed, path);
    copyFileSync(journalDatabasePath(seed), journalDatabasePath(path));
  }
  // Repeating any of these statements fails, so the loser meets the error and
  // must find that the file is already applied.
  provide(
    "999_trial.sql",
    `${SETUP} CREATE TABLE $trial_dest(a); ${CORRECTED} ${DROP}`.replaceAll("$", ""),
  );
  // The runner announces a file before its first write. The winner migrates
  // the whole database at that moment.
  const winners: unknown[] = [];
  const log = {
    emit(record: { attributes?: Record<string, unknown> }) {
      if (record.attributes?.file !== raced || winners.length) return;
      winners.push("started");
      winners.push(openError() ?? "migrated");
    },
  };
  createUiDb(path, { log: log as never }).close();

  expect(winners, "ROLLBACK_RACE_WON_BY_THE_OTHER").toEqual(["started", "migrated"]);
  expect(trialState("main").rows, "ROLLBACK_RACE_COPIED_ONCE").toEqual({
    trial_dest: [[11], [12]],
  });
  const applied = using(path, (db) =>
    db.query("SELECT filename FROM _migrations WHERE filename NOT GLOB '*.journal.sql'").values(),
  ).flat();
  expect(applied, "ROLLBACK_RACE_ONE_RECEIPT_EACH").toEqual([
    ...shipped.filter((file) => !file.endsWith(".journal.sql")),
    "999_trial.sql",
  ]);
});

test.each([
  // SQLite stops reading at a NUL, so the drop would be skipped in silence.
  ["a NUL character", "CREATE TABLE trial_a(a);\0DROP TABLE trial_a;"],
  ["a bind parameter", "CREATE TABLE trial_a(a); INSERT INTO trial_a VALUES (?1);"],
])("a migration holding %s is refused whole", (_, sql) => {
  copyFileSync(seed, path);
  copyFileSync(journalDatabasePath(seed), journalDatabasePath(path));
  provide("999_trial.sql", sql);
  expect(openError(), "ROLLBACK_UNREADABLE_REFUSED").toBeInstanceOf(Error);
  expect(trialState("main").objects, "ROLLBACK_UNREADABLE_LEAVES_NOTHING").toEqual([]);
  expect(trialReceipts().main, "ROLLBACK_UNREADABLE_NO_RECEIPT").toEqual([]);
});
