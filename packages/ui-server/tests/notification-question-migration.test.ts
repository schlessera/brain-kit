import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { createUiDb } from "../src/db/client";

// Migration 133 (#6495) adds the `question` intent kind and the chat it names.
// It rebuilds notification_intents, so every earlier row, its indexes and its
// id counter must survive as they were.

const MIGRATION = "133_notification_question_kind.sql";
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

/** notification_intents exactly as 007, 009 and 128 left it. */
const TABLE_BEFORE_133 = `
CREATE TABLE notification_intents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  span_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('failure', 'completion', 'stuck')),
  tag TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'send_failed', 'suppressed')),
  acknowledged INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
, send_attempts INTEGER NOT NULL DEFAULT 0, first_failed_at INTEGER, failures INTEGER, last_failed_at INTEGER, signature TEXT, last_error TEXT, last_pushed_at INTEGER, last_changed_at INTEGER, push_count INTEGER NOT NULL DEFAULT 0, resolved_at INTEGER, push_run_id TEXT, push_title TEXT, push_body TEXT, acknowledged_through INTEGER);
CREATE INDEX idx_notification_intents_status ON notification_intents(status, created_at);
CREATE INDEX idx_notification_intents_tag ON notification_intents(tag, created_at DESC);
CREATE INDEX idx_notification_intents_run ON notification_intents(run_id, kind);`;

const ROWS = [
  // A failing job's item, with every column 128 added.
  `INSERT INTO notification_intents (id, run_id, span_id, kind, tag, title, body, status, acknowledged,
     created_at, updated_at, send_attempts, first_failed_at, failures, last_failed_at, signature, last_error,
     last_pushed_at, last_changed_at, push_count, resolved_at, push_run_id, push_title, push_body,
     acknowledged_through)
   VALUES (3, 'cron-sync-3', 'cron-sync-3:root', 'failure', 'failure:sync', 'sync failed', 'Open to see the run.',
     'send_failed', 0, 10, 20, 2, 5, 3, 9, 'remote: denied', 'remote: denied for ithaca', 9, 7, 2, NULL,
     'cron-sync-3', 'sync failed', 'Failed 3 times in a row over 1 hour. Open to see the run.', 8)`,
  `INSERT INTO notification_intents (id, run_id, kind, tag, title, body, status, acknowledged, created_at, updated_at)
   VALUES (5, 'voyage', 'stuck', 'stuck:voyage', 'voyage is taking unusually long', 'Still running. Open to check on it.',
     'sent', 1, 30, 40)`,
  `INSERT INTO notification_intents (id, run_id, kind, tag, title, body, created_at, updated_at)
   VALUES (6, 'cron-digest-1', 'completion', 'completion:digest:cron-digest-1', 'digest completed',
     'Open to see the run.', 50, 50)`,
];

const shape = (db: Database) => ({
  rows: db
    .query(
      `SELECT id, run_id, span_id, kind, tag, title, body, status, acknowledged, created_at, updated_at,
         send_attempts, first_failed_at, failures, last_failed_at, signature, last_error, last_pushed_at,
         last_changed_at, push_count, resolved_at, push_run_id, push_title, push_body, acknowledged_through
       FROM notification_intents ORDER BY id`,
    )
    .all(),
  indexes: db
    .query(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'notification_intents' ORDER BY name",
    )
    .all(),
});

const question = (sessionId: string | null, kind = "question") =>
  `INSERT INTO notification_intents (run_id, kind, tag, title, body, created_at, updated_at, session_id)
   VALUES ('ithaca-1', '${kind}', 'question:ithaca', 'Question waiting', 'Open the chat to answer it.', 60, 60,
     ${sessionId === null ? "NULL" : `'${sessionId}'`})`;

test("an existing database upgrades through 133 with every intent kept and takes the question kind", () => {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-question-migration-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  // The database as it stood before 133: the old table, and no receipt for 133.
  const before = createUiDb(path);
  cleanups.push(() => before.close());
  before.exec(`DROP TABLE notification_intents; ${TABLE_BEFORE_133}`);
  before.query("DELETE FROM _migrations WHERE filename = ?").run(MIGRATION);
  for (const row of ROWS) before.exec(row);
  // A newer intent was pruned: the counter is past every kept row.
  before.exec(
    `INSERT INTO notification_intents (id, run_id, kind, tag, title, body, created_at, updated_at)
     VALUES (9, 'pruned', 'failure', 'failure:pruned', 'pruned failed', 'Open to see the run.', 1, 1);
     DELETE FROM notification_intents WHERE id = 9`,
  );
  const old = shape(before);
  expect(old.rows, "every kind is in the old database").toHaveLength(3);
  expect(() => before.exec(question("ithaca")), "QUESTION_REFUSED_BEFORE_133").toThrow();
  before.close();

  const after = createUiDb(path);
  cleanups.push(() => after.close());
  expect(
    after.query("SELECT COUNT(*) AS n FROM _migrations WHERE filename = ?").get(MIGRATION),
    "MIGRATION_133_APPLIED",
  ).toEqual({ n: 1 });
  expect(shape(after), "MIGRATION_133_ROWS_AND_INDEXES_KEPT").toEqual(old);
  expect(
    after
      .query("SELECT COUNT(*) AS n FROM notification_intents WHERE session_id IS NOT NULL")
      .get(),
  ).toEqual({ n: 0 });

  after.exec(question("ithaca"));
  expect(
    after
      .query("SELECT id, kind, session_id FROM notification_intents WHERE kind = 'question'")
      .get(),
    "MIGRATION_133_QUESTION_ADMITTED_AFTER_PRUNED_ID",
  ).toEqual({ id: 10, kind: "question", session_id: "ithaca" });
  // A question always names its chat, and only a question names one.
  expect(() => after.exec(question(null)), "QUESTION_NEEDS_CHAT").toThrow(/CHECK constraint/);
  expect(() => after.exec(question("ithaca", "failure")), "ONLY_QUESTION_NAMES_CHAT").toThrow(
    /CHECK constraint/,
  );
  expect(() => after.exec(question("ithaca", "reminder"))).toThrow(/CHECK constraint/);
});

test("a new database creates the table through 007 and 133 alike", () => {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  db.exec(question("ithaca"));
  expect(
    db.query("SELECT kind, session_id FROM notification_intents").all(),
    "MIGRATION_133_FRESH_DATABASE",
  ).toEqual([{ kind: "question", session_id: "ithaca" }]);
});
