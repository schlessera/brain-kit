import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";

import { createUiDb } from "../src/db/client.js";
import { cronDefinition, scheduleFixture } from "./helpers/schedule-fixture.js";

// Migration 140 (#916) lets a schedule approval record the host card as its
// channel. It rebuilds schedule_approvals, which schedule_tasks references, so
// every approval, its links and its immutability must survive as they were.

const MIGRATION = "140_schedule_approval_card.sql";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const schema = (db: Database) =>
  db
    .query(
      "SELECT type, name, sql FROM sqlite_master WHERE tbl_name LIKE 'schedule_%' ORDER BY name",
    )
    .all() as { type: string; name: string; sql: string | null }[];
const rows = (db: Database, table: string) => db.query(`SELECT * FROM ${table} ORDER BY id`).all();
const LEDGER = ["schedule_proposals", "schedule_approvals", "schedule_tasks"];

/** The ledger as 030 left it: approvals that only HTTP could give, and no receipt for 140. */
function beforeMigration(db: Database) {
  const { sql } = db
    .query("SELECT sql FROM sqlite_master WHERE name = 'schedule_approvals'")
    .get() as { sql: string };
  const trigger = db
    .query("SELECT sql FROM sqlite_master WHERE name = 'schedule_approvals_immutable'")
    .get() as { sql: string };
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec(`CREATE TEMP TABLE kept AS SELECT * FROM schedule_approvals;
    DROP TABLE schedule_approvals;
    ${sql.replace(/channel IN \([^)]*\)/, "channel IN ('http')")};
    INSERT INTO schedule_approvals SELECT * FROM kept;
    DROP TABLE kept;
    ${trigger.sql}`);
  db.exec("PRAGMA foreign_keys = ON");
  db.query("DELETE FROM _migrations WHERE filename = ?").run(MIGRATION);
}

test("an existing ledger upgrades through 140 with its approvals, links and immutability kept", async () => {
  const f = scheduleFixture();
  cleanups.push(() => f.close());
  const service = f.service();
  const made: string[] = [];
  // Published, only approved, and only proposed.
  for (const key of ["ithaca-published", "ithaca-approved", "ithaca-proposed"]) {
    const { proposal } = await service.propose(f.owner, { key, definition: cronDefinition() });
    made.push(proposal.id);
    if (key === "ithaca-proposed") continue;
    const { fingerprint } = proposal;
    await service.approve(f.owner, proposal.id, { fingerprint, decision: "approve" });
    if (key === "ithaca-published") await service.publish(f.owner, { proposalId: proposal.id });
  }
  const current = schema(f.db);
  beforeMigration(f.db);
  const old = LEDGER.map((table) => rows(f.db, table));
  expect(old.map((kept) => kept.length)).toEqual([3, 2, 1]);
  const card = (id: string) =>
    `INSERT INTO schedule_approvals (id, proposal_id, approver_principal_id, approver_kind, channel, fingerprint, nonce, approved_at)
     VALUES ('approval_card', '${id}', '${f.owner.id}', 'owner', 'card', '${"0".repeat(64)}', 'n', 1)`;
  expect(() => f.db.exec(card(made[2]!)), "CARD_REFUSED_BEFORE_140").toThrow("CHECK");

  const after = createUiDb(f.dbPath);
  cleanups.push(() => after.close());
  expect(
    after.query("SELECT COUNT(*) AS n FROM _migrations WHERE filename = ?").get(MIGRATION),
    "MIGRATION_140_APPLIED",
  ).toEqual({ n: 1 });
  expect(
    LEDGER.map((table) => rows(after, table)),
    "MIGRATION_140_KEEPS_EVERY_ROW",
  ).toEqual(old);
  expect(schema(after), "UPGRADED_SCHEMA_IS_THE_NEW_ONE").toEqual(current);
  expect(after.query("PRAGMA foreign_key_check").all(), "MIGRATION_140_KEEPS_LINKS").toEqual([]);
  expect(after.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });

  expect(() => after.exec("DELETE FROM schedule_approvals WHERE consumed_at IS NOT NULL")).toThrow(
    "FOREIGN KEY",
  );
  expect(
    () => after.exec("UPDATE schedule_approvals SET channel = 'card'"),
    "CHANNEL_STAYS_IMMUTABLE",
  ).toThrow("immutable");
  expect(() => after.exec(card(made[2]!).replace("'card'", "'voice'"))).toThrow("CHECK");
  after.exec(card(made[2]!));
});
