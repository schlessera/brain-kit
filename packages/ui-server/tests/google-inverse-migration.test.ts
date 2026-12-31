/**
 * Migration 114 (#4217): `google_inverses` gains the undo's two states
 * (`undoing`, `undone`) without changing 111, which an existing database has
 * already applied. A database as it stood before 114, with inverses in every
 * state 111 allowed, upgrades with every row, index, key and check kept.
 * Migrations 115 and 116 (#5604) follow on the same upgrade: the host lease,
 * and the host a read answer still waiting to be chosen names.
 *
 * Keyless and offline.
 */
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client.js";
import { createGoogleStateWrites } from "../src/google/state-writes.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

const MIGRATION = "114_google_inverse_undo_states.sql";
/** 115 (#5604) runs after 114 on the same upgrade and adds these columns to the table. */
const LEASE_MIGRATION = "115_google_host_leases.sql";
/** 147 (#6947) reads the table through a view and triggers of its own. */
const LOOKUP_MIGRATION = "147_google_inverse_keys.sql";
const LEASE_COLUMNS = ["host_epoch", "set_aside_reason", "set_aside_at"];
const DAY = 86_400_000;
const AT = Date.now();

/** `google_inverses` and its index exactly as 111 creates them: the table every existing database has. */
function tableOf111(): string {
  const sql = readFileSync(
    join(import.meta.dir, "../migrations/111_google_session_state.sql"),
    "utf8",
  );
  const table =
    /CREATE TABLE google_inverses \([\s\S]*?\n\);\nCREATE INDEX google_inverses_expiry ON google_inverses\(expires_at\);/.exec(
      sql,
    );
  if (!table) throw new Error("111 no longer creates google_inverses as this test expects");
  return table[0];
}

/** One inverse row in a state 111 allowed. */
const row = (
  session: string,
  id: string,
  state: "prepared" | "confirmed" | "unknown",
  operation: string,
  snapshot: Uint8Array | null,
  expires = AT + 6 * DAY,
) => ({
  session_id: session,
  inverse_id: id,
  call_id: `call-${id}`,
  turn_id: `turn-${id}`,
  principal_id: "odysseus",
  brain_id: "brain",
  account_identity: "odysseus@example.com",
  operation,
  decision_event_id: id.length * 7,
  state,
  inverse_json: JSON.stringify({
    kind: operation === "gmail.modify" ? "gmail.modify" : "gmail.draft.restore",
    note: `the loom ${id}`,
  }),
  precondition_json: JSON.stringify({ fingerprint: `${id}`.padEnd(8, "0") }),
  snapshot,
  created_at: AT - DAY,
  expires_at: expires,
});
const ROWS = [
  row("ithaca", "inv-prepared", "prepared", "gmail.modify", null),
  row(
    "ithaca",
    "inv-confirmed",
    "confirmed",
    "gmail.draft.save",
    new TextEncoder().encode(
      JSON.stringify({
        to: ["penelope@example.com"],
        cc: [],
        bcc: [],
        subject: "Ithaca",
        body: "The ship is ready.",
      }),
    ),
  ),
  row("ithaca", "inv-unknown", "unknown", "gmail.modify", null, AT - DAY + 1),
  row(
    "ogygia",
    "inv-trash",
    "confirmed",
    "gmail.trash",
    new Uint8Array([0, 1, 2, 255]),
    AT - DAY + 30 * DAY,
  ),
];
const COLUMNS = Object.keys(ROWS[0]!);

const rows = (db: Database) =>
  db
    .query(`SELECT ${COLUMNS.join(",")} FROM google_inverses ORDER BY session_id, inverse_id`)
    .all();
/** Every index of the table, the implicit ones of its keys included, with each one's columns. */
const indexes = (db: Database) =>
  (
    db
      .query(
        "SELECT name, \"unique\", origin, partial FROM pragma_index_list('google_inverses') ORDER BY origin, name",
      )
      .all() as { name: string; unique: number; origin: string; partial: number }[]
  ).map((index) => ({
    ...index,
    // SQLite names the implicit ones after the table it built them for: compared by what they are, not by that name.
    name: index.origin === "c" ? index.name : index.origin,
    columns: (
      db.query(`SELECT name FROM pragma_index_info('${index.name}') ORDER BY seqno`).all() as {
        name: string;
      }[]
    ).map((column) => column.name),
  }));
const declaredIndexes = (db: Database) =>
  db
    .query(
      "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='google_inverses' AND sql IS NOT NULL ORDER BY name",
    )
    .all();
/** All but the lookup 147 adds, which has its own test (google-calendar-evidence.test.ts). */
const triggers = (db: Database) =>
  db
    .query(
      "SELECT name, sql FROM sqlite_master WHERE type IN ('trigger','view') AND sql LIKE '%google_inverses%' AND name NOT GLOB 'google_inverse_key*' ORDER BY name",
    )
    .all();
const foreignKeys = (db: Database) =>
  db
    .query(
      'SELECT "table", "from", "to", on_delete FROM pragma_foreign_key_list(\'google_inverses\')',
    )
    .all();
const columns = (db: Database) =>
  db
    .query(
      "SELECT name, type, \"notnull\", pk FROM pragma_table_info('google_inverses') ORDER BY cid",
    )
    .all();
/** Whether the statement is refused, leaving nothing changed. */
function refused(db: Database, sql: string, ...args: (string | number | null)[]): boolean {
  db.exec("SAVEPOINT probe");
  try {
    db.query(sql).run(...args);
    return false;
  } catch {
    return true;
  } finally {
    db.exec("ROLLBACK TO probe; RELEASE probe");
  }
}

test("an existing database with inverses in every 111 state upgrades through 114 with nothing lost, and takes the undo's states", async () => {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-inverse-migration-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  // The database as it stood before 114: google_inverses exactly as 111 made it, and no receipt for 114 or 115.
  const before = createUiDb(path);
  // Closed on every path, an assertion that fails before its own close included; closing twice is a no-op.
  cleanup.push(() => before.close());
  // 147's lookup and the view it is derived by came later still.
  before.exec("DROP VIEW google_inverse_key_values; DROP TABLE google_inverse_keys");
  before.query("DELETE FROM _migrations WHERE filename = ?").run(LOOKUP_MIGRATION);
  before.exec(`DROP TABLE google_inverses; DROP TABLE google_host_leases; ${tableOf111()}`);
  before.query("DELETE FROM _migrations WHERE filename IN (?, ?)").run(MIGRATION, LEASE_MIGRATION);
  before.exec(
    "INSERT INTO sessions(id,created_at,last_active_at) VALUES ('ithaca',1,1),('ogygia',1,1)",
  );
  const insert = before.query(
    `INSERT INTO google_inverses (${COLUMNS.join(",")}) VALUES (${COLUMNS.map(() => "?").join(",")})`,
  );
  for (const item of ROWS)
    insert.run(...(Object.values(item) as (string | number | Uint8Array | null)[]));
  const old = {
    rows: rows(before),
    indexes: indexes(before),
    declared: declaredIndexes(before),
    triggers: triggers(before),
    keys: foreignKeys(before),
    columns: columns(before),
  };
  const oldRefusedUndoing = refused(
    before,
    "UPDATE google_inverses SET state='undoing' WHERE inverse_id='inv-confirmed'",
  );
  before.close();

  const after = createUiDb(path);
  cleanup.push(() => after.close());
  expect(
    after.query("SELECT COUNT(*) AS n FROM _migrations WHERE filename=?").get(MIGRATION),
    "MIGRATION_114_APPLIED",
  ).toEqual({ n: 1 });
  expect(rows(after), "MIGRATION_114_ROWS_KEPT").toEqual(old.rows);
  expect(old.rows, "every 111 state is in the upgraded database").toHaveLength(ROWS.length);
  expect(indexes(after), "MIGRATION_114_INDEXES_KEPT").toEqual(old.indexes);
  expect(declaredIndexes(after), "MIGRATION_114_EXPIRY_INDEX_KEPT").toEqual(old.declared);
  expect(old.declared, "the expiry index is the one 111 declares").toEqual([
    {
      name: "google_inverses_expiry",
      sql: "CREATE INDEX google_inverses_expiry ON google_inverses(expires_at)",
    },
  ]);
  expect(triggers(after), "MIGRATION_114_TRIGGERS_KEPT").toEqual(old.triggers);
  expect(foreignKeys(after), "MIGRATION_114_FOREIGN_KEY_KEPT").toEqual(old.keys);
  expect(
    columns(after).filter((column) => !LEASE_COLUMNS.includes((column as { name: string }).name)),
    "MIGRATION_114_COLUMNS_KEPT",
  ).toEqual(old.columns);
  expect(
    after.query("SELECT name FROM sqlite_master WHERE name LIKE 'google_inverses_next%'").all(),
    "MIGRATION_114_NOTHING_LEFT_OVER",
  ).toEqual([]);

  // The undo's states now hold, and nothing else does; 111's other checks still refuse what they refused.
  expect(oldRefusedUndoing, "MIGRATION_114_OLD_TABLE_WAS_NARROW").toBe(true);
  for (const state of ["undoing", "undone"])
    expect(
      refused(after, "UPDATE google_inverses SET state=? WHERE inverse_id='inv-confirmed'", state),
      `MIGRATION_114_STATE_ALLOWED ${state}`,
    ).toBe(false);
  expect(
    refused(
      after,
      "UPDATE google_inverses SET state='undoing_maybe' WHERE inverse_id='inv-confirmed'",
    ),
    "MIGRATION_114_OTHER_STATE_REFUSED",
  ).toBe(true);
  expect(
    refused(
      after,
      "UPDATE google_inverses SET expires_at=created_at+604800001 WHERE inverse_id='inv-confirmed'",
    ),
    "MIGRATION_114_EXPIRY_CHECK_KEPT",
  ).toBe(true);
  expect(
    refused(after, "UPDATE google_inverses SET inverse_json='[]' WHERE inverse_id='inv-confirmed'"),
    "MIGRATION_114_JSON_CHECK_KEPT",
  ).toBe(true);
  expect(
    refused(
      after,
      "UPDATE google_inverses SET call_id='call-inv-prepared' WHERE inverse_id='inv-confirmed'",
    ),
    "MIGRATION_114_UNIQUE_CALL_KEPT",
  ).toBe(true);

  // The undo claims an upgraded inverse, and a chat's deletion still takes its inverses with it.
  expect(
    await createGoogleStateWrites(after).claimInverseUndo(
      "ithaca",
      "inv-confirmed",
      "call-undo-loom",
    ),
    "MIGRATION_114_UNDO_CLAIMS",
  ).toBe(true);
  expect(
    after.query("SELECT state FROM google_inverses WHERE inverse_id='inv-confirmed'").get(),
    "MIGRATION_114_UNDOING_STORED",
  ).toEqual({ state: "undoing" });
  after.exec("DELETE FROM sessions WHERE id='ogygia'");
  expect(
    after.query("SELECT inverse_id FROM google_inverses WHERE session_id='ogygia'").all(),
    "MIGRATION_114_CASCADE_KEPT",
  ).toEqual([]);
});

test("a new database creates google_inverses through 111 and 114 alike", () => {
  const db = createUiDb(":memory:");
  cleanup.push(() => db.close());
  expect(
    db
      .query(
        "SELECT filename FROM _migrations WHERE filename IN ('111_google_session_state.sql', ?) ORDER BY filename",
      )
      .all(MIGRATION)
      .map((item) => (item as { filename: string }).filename),
    "MIGRATION_114_FRESH_APPLIED",
  ).toEqual(["111_google_session_state.sql", MIGRATION]);
  expect(declaredIndexes(db), "MIGRATION_114_FRESH_INDEX").toEqual([
    {
      name: "google_inverses_expiry",
      sql: "CREATE INDEX google_inverses_expiry ON google_inverses(expires_at)",
    },
  ]);
  expect(foreignKeys(db), "MIGRATION_114_FRESH_FOREIGN_KEY").toEqual([
    { table: "sessions", from: "session_id", to: "id", on_delete: "CASCADE" },
  ]);
});

/** `google_inverses` and its index exactly as 114 leaves them: the table a database that ran main's 114 has. */
function tableOf114(): string {
  const sql = readFileSync(
    join(import.meta.dir, "../migrations/114_google_inverse_undo_states.sql"),
    "utf8",
  );
  const table = /CREATE TABLE google_inverses_next \([\s\S]*?\n\);/.exec(sql);
  if (!table) throw new Error("114 no longer creates google_inverses_next as this test expects");
  return `${table[0].replace("google_inverses_next", "google_inverses")}
CREATE INDEX google_inverses_expiry ON google_inverses(expires_at);`;
}

test("a database that ran 114 upgrades through 115 with nothing lost, and takes the host lease and the set-aside cause (#5604)", () => {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-lease-migration-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  // The database as it stood after main's 114: no lease table, google_inverses as 114 left it, no receipt for 115.
  const before = createUiDb(path);
  // Closed on every path, an assertion that fails before its own close included; closing twice is a no-op.
  cleanup.push(() => before.close());
  before.exec(`DROP TABLE google_host_leases; DROP TABLE google_inverses; ${tableOf114()}`);
  before.query("DELETE FROM _migrations WHERE filename=?").run(LEASE_MIGRATION);
  before.exec(
    "INSERT INTO sessions(id,created_at,last_active_at) VALUES ('ithaca',1,1),('ogygia',1,1)",
  );
  const insert = before.query(
    `INSERT INTO google_inverses (${COLUMNS.join(",")}) VALUES (${COLUMNS.map(() => "?").join(",")})`,
  );
  for (const item of ROWS)
    insert.run(...(Object.values(item) as (string | number | Uint8Array | null)[]));
  const old = { rows: rows(before), indexes: indexes(before), keys: foreignKeys(before) };
  before.close();

  const after = createUiDb(path);
  cleanup.push(() => after.close());
  expect(
    after.query("SELECT COUNT(*) AS n FROM _migrations WHERE filename=?").get(LEASE_MIGRATION),
    "MIGRATION_115_APPLIED",
  ).toEqual({ n: 1 });
  expect(rows(after), "MIGRATION_115_ROWS_KEPT").toEqual(old.rows);
  expect(indexes(after), "MIGRATION_115_INDEXES_KEPT").toEqual(old.indexes);
  expect(foreignKeys(after), "MIGRATION_115_FOREIGN_KEY_KEPT").toEqual(old.keys);
  expect(
    after
      .query(
        "SELECT host_epoch, set_aside_reason, set_aside_at FROM google_inverses WHERE host_epoch IS NOT NULL OR set_aside_reason IS NOT NULL OR set_aside_at IS NOT NULL",
      )
      .all(),
    "MIGRATION_115_EXISTING_ROWS_HAVE_NO_HOST_OR_CAUSE",
  ).toEqual([]);
  expect(
    after
      .query("SELECT name FROM pragma_table_info('google_host_leases') ORDER BY cid")
      .all()
      .map((column) => (column as { name: string }).name),
    "MIGRATION_115_LEASE_TABLE",
  ).toEqual(["host_epoch", "started_at", "heartbeat_at", "expires_at"]);
  expect(
    refused(
      after,
      "UPDATE google_inverses SET set_aside_reason='write_record_unreadable' WHERE inverse_id='inv-confirmed'",
    ),
    "MIGRATION_115_SET_ASIDE_PAIRED",
  ).toBe(true);
  expect(
    refused(
      after,
      "UPDATE google_inverses SET set_aside_reason='write_record_unreadable', set_aside_at=? WHERE inverse_id='inv-confirmed'",
      AT,
    ),
    "MIGRATION_115_SET_ASIDE_STORED",
  ).toBe(false);
});

/** 116 (#5604 item 29): a read answer still waiting to be chosen names the host that asked for it. */
const ANSWER_HOST_MIGRATION = "116_google_read_answer_hosts.sql";

test("a database that ran 115 upgrades through 116 with every read answer kept, each naming no host, and the table takes one (#5604 item 29)", () => {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-answer-host-migration-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  // The database as it stood after main's 115: google_read_answers as 107 made it, its index included, no receipt for
  // 116. The index comes from 107's own text, never from the run above, which has already applied 116 (#5604 item 49).
  const before = createUiDb(path);
  // Closed on every path, an assertion that fails before its own close included; closing twice is a no-op.
  cleanup.push(() => before.close());
  before.exec("ALTER TABLE google_read_answers DROP COLUMN host_epoch");
  before.exec(`DROP INDEX IF EXISTS google_read_answers_session; ${answerIndexOf107()};`);
  before.query("DELETE FROM _migrations WHERE filename=?").run(ANSWER_HOST_MIGRATION);
  const insert = before.query(
    "INSERT INTO google_read_answers (id,session_id,turn_id,at,answer_json,selected) VALUES (?,?,?,?,?,?)",
  );
  insert.run("answer-pending", "ithaca", "turn-ithaca", AT, '{"loom":"pending"}', 0);
  insert.run("answer-chosen", "ogygia", "turn-ogygia", AT + 1, '{"loom":"chosen"}', 1);
  const answers = (db: Database) =>
    db
      .query(
        "SELECT id, session_id, turn_id, at, answer_json, selected FROM google_read_answers ORDER BY id",
      )
      .all();
  const answerIndexes = (db: Database) =>
    db
      .query(
        "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='google_read_answers' ORDER BY name",
      )
      .all();
  const old = { rows: answers(before), indexes: answerIndexes(before) };
  expect(old.indexes, "MIGRATION_116_BASELINE_HAS_ANSWER_INDEX").toEqual([
    { name: "google_read_answers_session", sql: answerIndexOf107() },
    { name: "sqlite_autoindex_google_read_answers_1", sql: null },
  ]);
  before.close();

  const after = createUiDb(path);
  cleanup.push(() => after.close());
  expect(
    after
      .query("SELECT COUNT(*) AS n FROM _migrations WHERE filename=?")
      .get(ANSWER_HOST_MIGRATION),
    "MIGRATION_116_APPLIED",
  ).toEqual({ n: 1 });
  expect(answers(after), "MIGRATION_116_ANSWERS_KEPT").toEqual(old.rows);
  expect(answerIndexes(after), "MIGRATION_116_INDEXES_KEPT").toEqual(old.indexes);
  expect(
    after.query("SELECT id, host_epoch FROM google_read_answers ORDER BY id").all(),
    "MIGRATION_116_EXISTING_ANSWERS_NAME_NO_HOST",
  ).toEqual([
    { id: "answer-chosen", host_epoch: null },
    { id: "answer-pending", host_epoch: null },
  ]);
  expect(
    after
      .query(
        "SELECT name, type, \"notnull\" FROM pragma_table_info('google_read_answers') WHERE name='host_epoch'",
      )
      .all(),
    "MIGRATION_116_HOST_COLUMN",
  ).toEqual([{ name: "host_epoch", type: "TEXT", notnull: 0 }]);
});

/** The read-answer index exactly as 107 creates it, without its semicolon, as `sqlite_master` keeps it. */
function answerIndexOf107(): string {
  const sql = readFileSync(
    join(import.meta.dir, "../migrations/107_google_read_grants.sql"),
    "utf8",
  );
  const index = /CREATE INDEX google_read_answers_session ON [^;]*/.exec(sql);
  if (!index)
    throw new Error("107 no longer creates google_read_answers_session as this test expects");
  return index[0];
}

/** 117 (#5604 item 47): a policy change any host saw voids the read grants issued before it. */
const POLICY_CHANGE_MIGRATION = "117_google_read_policy_changes.sql";

test("a database that ran 116 upgrades through 117 and 118 with every read grant kept, each issued before any policy change, and takes the policy record (#5604 items 47 and 62)", () => {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-policy-change-migration-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  // The database as it stood after main's 116: google_read_grants as 107 made it, no policy record, and no receipt for
  // 117 or 118, so the upgrade runs both, as a real one does (#5604 item 71). The table comes from 107's own text.
  const before = createUiDb(path);
  // Closed on every path, an assertion that fails before its own close included; closing twice is a no-op.
  cleanup.push(() => before.close());
  before.exec(`DROP TABLE google_read_policy_views; DROP TABLE google_read_policy_changes;
    DROP TABLE google_read_grants; ${grantsTableOf107()}`);
  before
    .query("DELETE FROM _migrations WHERE filename IN (?, ?)")
    .run(POLICY_CHANGE_MIGRATION, GRANT_HOST_MIGRATION);
  const insert =
    before.query(`INSERT INTO google_read_grants (id,session_id,principal_id,brain_id,account_identity,
    operation,host_epoch,policy_hash,granted_at,expires_at,answered_count) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  insert.run(
    "grant-loom",
    "ithaca",
    "odysseus",
    "brain",
    "resolved-ithaca",
    "gmail.search",
    "ithaca",
    "policy",
    AT,
    AT + DAY,
    3,
  );
  insert.run(
    "grant-bow",
    "ogygia",
    "odysseus",
    "brain",
    "resolved-ithaca",
    "gmail.thread.get",
    "aeaea",
    "policy",
    AT,
    AT + DAY,
    0,
  );
  const grants = (db: Database) =>
    db
      .query(
        "SELECT id, session_id, principal_id, brain_id, account_identity, operation, host_epoch, policy_hash, granted_at, expires_at, answered_count FROM google_read_grants ORDER BY id",
      )
      .all();
  const grantIndexes = (db: Database) =>
    db
      .query(
        "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='google_read_grants' AND sql IS NOT NULL ORDER BY name",
      )
      .all();
  const old = { rows: grants(before), indexes: grantIndexes(before) };
  expect(
    old.indexes.map((index) => (index as { name: string }).name),
    "MIGRATION_117_BASELINE_HAS_GRANT_INDEX",
  ).toEqual(["google_read_grants_brain"]);
  before.close();

  const after = createUiDb(path);
  cleanup.push(() => after.close());
  expect(
    after
      .query("SELECT COUNT(*) AS n FROM _migrations WHERE filename=?")
      .get(POLICY_CHANGE_MIGRATION),
    "MIGRATION_117_APPLIED",
  ).toEqual({ n: 1 });
  expect(
    after.query("SELECT COUNT(*) AS n FROM _migrations WHERE filename=?").get(GRANT_HOST_MIGRATION),
    "MIGRATION_117_THEN_118_APPLIED",
  ).toEqual({ n: 1 });
  expect(grants(after), "MIGRATION_117_GRANTS_KEPT").toEqual(old.rows);
  expect(grantIndexes(after), "MIGRATION_117_INDEXES_KEPT").toEqual(old.indexes);
  expect(
    after.query("SELECT id, policy_generation FROM google_read_grants ORDER BY id").all(),
    "MIGRATION_117_EXISTING_GRANTS_BEFORE_ANY_CHANGE",
  ).toEqual([
    { id: "grant-bow", policy_generation: 0 },
    { id: "grant-loom", policy_generation: 0 },
  ]);
  const columns = (table: string) =>
    after
      .query(`SELECT name, type, "notnull", pk FROM pragma_table_info('${table}') ORDER BY cid`)
      .all();
  expect(columns("google_read_policy_views"), "MIGRATION_117_VIEWS_TABLE").toEqual([
    { name: "host_epoch", type: "TEXT", notnull: 1, pk: 1 },
    { name: "brain_id", type: "TEXT", notnull: 1, pk: 2 },
    { name: "policy_hash", type: "TEXT", notnull: 1, pk: 0 },
    { name: "seen_at", type: "INTEGER", notnull: 1, pk: 0 },
  ]);
  expect(columns("google_read_policy_changes"), "MIGRATION_117_CHANGES_TABLE").toEqual([
    { name: "brain_id", type: "TEXT", notnull: 1, pk: 1 },
    { name: "generation", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "changed_at", type: "INTEGER", notnull: 1, pk: 0 },
    { name: "host_epoch", type: "TEXT", notnull: 1, pk: 0 },
  ]);
  expect(
    refused(
      after,
      "INSERT INTO google_read_policy_changes (brain_id,generation,changed_at,host_epoch) VALUES ('brain',0,1,'ithaca')",
    ),
    "MIGRATION_117_GENERATION_POSITIVE",
  ).toBe(true);
});

/** google_read_grants and its index exactly as 107 creates them, each statement ending in its semicolon. */
function grantsTableOf107(): string {
  const sql = readFileSync(
    join(import.meta.dir, "../migrations/107_google_read_grants.sql"),
    "utf8",
  );
  const table =
    /CREATE TABLE google_read_grants \([\s\S]*?\n\);\nCREATE INDEX google_read_grants_brain ON google_read_grants\(brain_id\);/.exec(
      sql,
    );
  if (!table) throw new Error("107 no longer creates google_read_grants as this test expects");
  return table[0];
}

/** The column 117 adds to google_read_grants, exactly as 117 adds it. */
function grantColumnOf117(): string {
  const sql = readFileSync(
    join(import.meta.dir, `../migrations/${POLICY_CHANGE_MIGRATION}`),
    "utf8",
  );
  const column = /ALTER TABLE google_read_grants ADD COLUMN policy_generation [^;]*;/.exec(sql);
  if (!column) throw new Error("117 no longer adds policy_generation as this test expects");
  return column[0];
}

/** 118 (#5604 item 62): a read grant is unique per host, so the same grant on another running host keeps its own row. */
const GRANT_HOST_MIGRATION = "118_google_read_grant_hosts.sql";

test("a database that ran 117 upgrades through 118 with every host's read grants kept, and a grant is unique per host (#5604 item 62)", () => {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-grant-host-migration-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  // The database as it stood after 117: google_read_grants as 107 made it with 117's column, no receipt for 118.
  const before = createUiDb(path);
  // Closed on every path, an assertion that fails before its own close included; closing twice is a no-op.
  cleanup.push(() => before.close());
  before.exec(`DROP TABLE google_read_grants; ${grantsTableOf107()} ${grantColumnOf117()}`);
  before.query("DELETE FROM _migrations WHERE filename=?").run(GRANT_HOST_MIGRATION);
  const insert =
    before.query(`INSERT INTO google_read_grants (id,session_id,principal_id,brain_id,account_identity,
    operation,host_epoch,policy_hash,granted_at,expires_at,answered_count,policy_generation) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  // Two running hosts' grants in one chat, and a third host's in another: 107's key allows one per operation.
  insert.run(
    "grant-loom",
    "ithaca",
    "odysseus",
    "brain",
    "resolved-ithaca",
    "gmail.search",
    "ithaca",
    "policy-ithaca",
    AT,
    AT + DAY,
    3,
    2,
  );
  insert.run(
    "grant-bow",
    "ithaca",
    "odysseus",
    "brain",
    "resolved-ithaca",
    "gmail.thread.get",
    "aeaea",
    "policy-aeaea",
    AT + 1,
    AT + DAY,
    0,
    2,
  );
  insert.run(
    "grant-raft",
    "ogygia",
    "odysseus",
    "brain",
    "resolved-ithaca",
    "gmail.search",
    "troy",
    "policy-troy",
    AT + 2,
    AT + DAY,
    99,
    0,
  );
  const grants = (db: Database) => db.query("SELECT * FROM google_read_grants ORDER BY id").all();
  const columns = (db: Database) =>
    db
      .query(
        "SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('google_read_grants') ORDER BY cid",
      )
      .all();
  const grantIndexes = (db: Database) =>
    db
      .query(
        "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='google_read_grants' AND sql IS NOT NULL ORDER BY name",
      )
      .all();
  const old = { rows: grants(before), columns: columns(before), indexes: grantIndexes(before) };
  expect(old.rows, "MIGRATION_118_BASELINE_ROWS").toHaveLength(3);
  // 117's key: the same grant on another host is refused before 118.
  expect(
    refused(
      before,
      `INSERT INTO google_read_grants (id,session_id,principal_id,brain_id,account_identity,operation,host_epoch,
        policy_hash,granted_at,expires_at) VALUES ('grant-sail','ithaca','odysseus','brain','resolved-ithaca','gmail.search','aeaea','policy-aeaea',1,2)`,
    ),
    "MIGRATION_118_BASELINE_ONE_ROW_PER_SCOPE",
  ).toBe(true);
  before.close();

  const after = createUiDb(path);
  cleanup.push(() => after.close());
  expect(
    after.query("SELECT COUNT(*) AS n FROM _migrations WHERE filename=?").get(GRANT_HOST_MIGRATION),
    "MIGRATION_118_APPLIED",
  ).toEqual({ n: 1 });
  expect(grants(after), "MIGRATION_118_GRANTS_KEPT").toEqual(old.rows);
  expect(columns(after), "MIGRATION_118_COLUMNS_KEPT").toEqual(old.columns);
  expect(grantIndexes(after), "MIGRATION_118_INDEXES_KEPT").toEqual(old.indexes);
  const grant = (id: string, host: string) =>
    `INSERT INTO google_read_grants (id,session_id,principal_id,brain_id,account_identity,operation,host_epoch,
      policy_hash,granted_at,expires_at) VALUES ('${id}','ithaca','odysseus','brain','resolved-ithaca','gmail.search','${host}','policy-${host}',1,2)`;
  expect(
    refused(after, grant("grant-sail", "aeaea")),
    "MIGRATION_118_SAME_GRANT_ON_ANOTHER_HOST",
  ).toBe(false);
  expect(refused(after, grant("grant-oar", "ithaca")), "MIGRATION_118_ONE_GRANT_PER_HOST").toBe(
    true,
  );
  expect(
    refused(
      after,
      `INSERT INTO google_read_grants (id,session_id,principal_id,brain_id,account_identity,operation,host_epoch,
        policy_hash,granted_at,expires_at,answered_count) VALUES ('grant-mast','ithaca','odysseus','brain','resolved-ithaca','gmail.message.get','aeaea','p',1,2,101)`,
    ),
    "MIGRATION_118_ANSWER_LIMIT_KEPT",
  ).toBe(true);
  // The check's floor too (#5604 item 71): an answered count below zero is refused, as 107's check refuses it.
  expect(
    refused(
      after,
      `INSERT INTO google_read_grants (id,session_id,principal_id,brain_id,account_identity,operation,host_epoch,
        policy_hash,granted_at,expires_at,answered_count) VALUES ('grant-keel','ithaca','odysseus','brain','resolved-ithaca','gmail.message.get','aeaea','p',1,2,-1)`,
    ),
    "MIGRATION_118_ANSWER_FLOOR_KEPT",
  ).toBe(true);
});

/** 119 (#5604 item 65): each safety collection names its host, and the allowance trigger compares a host's own hashes. */
const ALLOWANCE_HOST_MIGRATION = "119_google_allowance_policy_hosts.sql";

/** 112's allowance policy trigger exactly as 112 creates it, ending in its semicolon. */
function policyTriggerOf112(): string {
  const text = readFileSync(
    join(import.meta.dir, "../migrations/112_google_allowance_invalidation.sql"),
    "utf8",
  );
  return /CREATE TRIGGER google_allowances_policy_change[\s\S]*?END;/.exec(text)![0];
}

test("a database that ran 118 upgrades through 119 with every safety collection kept, each naming no host, and the allowance trigger compares a host's own hashes (#5604 item 65)", () => {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-allowance-host-migration-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  // The database as it stood after 118: safety_collections with no host, 112's trigger, no receipt for 119.
  const before = createUiDb(path);
  // Closed on every path, an assertion that fails before its own close included; closing twice is a no-op.
  cleanup.push(() => before.close());
  before.exec(`DROP TRIGGER google_allowances_policy_change; DROP INDEX IF EXISTS safety_collections_host;
    ${policyTriggerOf112()}`);
  if (
    before
      .query("SELECT 1 FROM pragma_table_info('safety_collections') WHERE name='host_epoch'")
      .get()
  )
    before.exec("ALTER TABLE safety_collections DROP COLUMN host_epoch");
  before.query("DELETE FROM _migrations WHERE filename=?").run(ALLOWANCE_HOST_MIGRATION);
  before.exec(`INSERT INTO sessions(id,created_at,last_active_at) VALUES ('ithaca',1,1);
    INSERT INTO safety_collections(id,turn_id,session_id,backend_id,started_at,start_revision,policy_hash)
      VALUES ('loom','turn-loom',NULL,'claude',1,'1','${"a".repeat(64)}'),('bow','turn-bow',NULL,'claude',2,'2',NULL);
    INSERT INTO google_session_allowances VALUES('ithaca','odysseus','brain','odysseus@example.com','gmail.modify',
      'archive','ithaca-epoch','${"a".repeat(64)}','card',1,86400001,100);`);
  const collections = (db: Database) =>
    db
      .query("SELECT id, turn_id, policy_hash, started_at FROM safety_collections ORDER BY id")
      .all();
  const columns = (db: Database) =>
    db
      .query(
        "SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('safety_collections') ORDER BY cid",
      )
      .all();
  const allowances = (db: Database) =>
    db.query("SELECT entity, host_epoch, policy_hash FROM google_session_allowances").all();
  const old = {
    rows: collections(before),
    columns: columns(before),
    allowances: allowances(before),
  };
  expect(old.rows, "MIGRATION_119_BASELINE_ROWS").toHaveLength(2);
  before.close();

  const after = createUiDb(path);
  cleanup.push(() => after.close());
  expect(
    after
      .query("SELECT COUNT(*) AS n FROM _migrations WHERE filename=?")
      .get(ALLOWANCE_HOST_MIGRATION),
    "MIGRATION_119_APPLIED",
  ).toEqual({ n: 1 });
  expect(collections(after), "MIGRATION_119_COLLECTIONS_KEPT").toEqual(old.rows);
  expect(columns(after), "MIGRATION_119_HOST_COLUMN_ADDED").toEqual([
    ...old.columns,
    { name: "host_epoch", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 },
  ]);
  expect(
    after.query("SELECT id, host_epoch FROM safety_collections ORDER BY id").all(),
    "MIGRATION_119_EXISTING_COLLECTIONS_NAME_NO_HOST",
  ).toEqual([
    { id: "bow", host_epoch: null },
    { id: "loom", host_epoch: null },
  ]);
  expect(allowances(after), "MIGRATION_119_ALLOWANCES_KEPT").toEqual(old.allowances);
  expect(
    after
      .query(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='safety_collections' AND name='safety_collections_host'",
      )
      .all(),
    "MIGRATION_119_HOST_INDEX",
  ).toEqual([{ name: "safety_collections_host" }]);
  // The recreated trigger: a host's first collection under another hash voids nothing; an older binary's still does.
  after
    .query(
      "INSERT INTO safety_collections(id,turn_id,session_id,backend_id,started_at,start_revision,host_epoch) VALUES ('raft','turn-raft',NULL,'claude',3,'3','aeaea-epoch')",
    )
    .run();
  after.query("UPDATE safety_collections SET policy_hash=? WHERE id='raft'").run("b".repeat(64));
  expect(allowances(after), "MIGRATION_119_HOST_FIRST_LOOK_VOIDS_NOTHING").toEqual(old.allowances);
  // The same host's next collection under another hash is a change after its first look (#5604 item 73): it voids.
  after
    .query(
      "INSERT INTO safety_collections(id,turn_id,session_id,backend_id,started_at,start_revision,host_epoch) VALUES ('mast','turn-mast',NULL,'claude',4,'4','aeaea-epoch')",
    )
    .run();
  after.query("UPDATE safety_collections SET policy_hash=? WHERE id='mast'").run("c".repeat(64));
  expect(allowances(after), "MIGRATION_119_HOST_CHANGE_AFTER_FIRST_LOOK_VOIDS").toEqual([]);
  after.exec(`INSERT INTO google_session_allowances VALUES('ithaca','odysseus','brain','odysseus@example.com',
    'gmail.modify','archive','ithaca-epoch','${"c".repeat(64)}','card',1,86400001,100)`);
  after.query("UPDATE safety_collections SET policy_hash=? WHERE id='bow'").run("b".repeat(64));
  expect(allowances(after), "MIGRATION_119_NO_HOST_KEEPS_112").toEqual([]);
});
