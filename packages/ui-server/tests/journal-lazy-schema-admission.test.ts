/** Tables a boot may not create, admitted at their first use within the journal's cap (#4449). */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createJournalAccounting,
  JournalStorageUnavailable,
} from "../src/brain/journal-accounting.js";
import { JournalCapacityError } from "../src/brain/journal-objects.js";
import {
  JOURNAL_CODE_GUARDS,
  JOURNAL_CODE_TABLES,
  JOURNAL_SCRUB_GUARDS,
  JOURNAL_SCRUB_QUARANTINE,
} from "../src/db/journal-database.js";
import { codeMetadata, inBrainCodeJournal, openUiDb } from "./helpers/code-checkout-journal.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const NOTES = { ...codeMetadata, workspaceReadOnly: true, workspacesWritable: false };
const KIB = 1024;

function fixture(pageSize?: number) {
  const f = inBrainCodeJournal(undefined, pageSize);
  mkdirSync(join(f.brain, "notes"));
  let current = f.journal;
  cleanups.push(async () => {
    await current.close();
    f.maintenance.cleanup();
    await f.native.close();
    f.db.close();
    rmSync(f.root, { recursive: true, force: true });
  });
  return {
    ...f,
    get journal() {
      return current;
    },
    /** An ended turn that retains one note of `bytes`. */
    async keep(turn: string, bytes: number) {
      await current.begin(turn, NOTES, () => {});
      writeFileSync(join(f.brain, "notes", `${turn}.md`), turn[0]!.repeat(bytes));
      await current.finish(turn);
    },
    /** Reopens the journal with `room` bytes above what it holds now. */
    async reopen(room: number) {
      await current.ready;
      await current.close();
      const used = createJournalAccounting(f.db, f.dbPath).usage();
      current = f.open({ capBytes: used + room });
      await current.ready;
    },
    schema: () =>
      (
        f.db
          .query("SELECT name FROM journal.sqlite_schema WHERE name GLOB 'turn_journal_code_*'")
          .all() as { name: string }[]
      ).map((row) => row.name),
    kept: () =>
      (
        f.db
          .query(
            "SELECT turn_id AS id FROM turn_journal_turns WHERE ended_at IS NOT NULL AND state!='expired' ORDER BY started_at,rowid",
          )
          .all() as { id: string }[]
      ).map((row) => row.id),
  };
}
const schemaNames = [...JOURNAL_CODE_TABLES, ...JOURNAL_CODE_GUARDS].map((entry) => entry.name);

test("a first capture without room for its tables reclaims ended turns, oldest first, and goes on", async () => {
  const f = fixture();
  await f.keep("ogygia", 40 * KIB);
  await f.keep("scheria", 200 * KIB);
  await f.keep("ithaca", 40 * KIB);
  expect(f.schema(), "NO_CHECKOUT_YET").toEqual([]);
  await f.reopen(48 * KIB);
  await f.journal.begin("sail", codeMetadata, () => {});
  expect(f.schema(), "THE_SAME_CAPTURE_ADMITS_ITS_TABLES").toEqual(
    expect.arrayContaining(schemaNames),
  );
  expect(f.kept(), "ONLY_THE_OLDEST_TURNS_WERE_RECLAIMED").toEqual(["ithaca"]);
  writeFileSync(join(f.checkout, "chart.md"), "Home\n");
  await f.journal.finish("sail");
  expect(f.journal.details("ithaca", "sail")).toMatchObject({
    missing: [],
    codeChanges: [{ checkout: "workspaces/argo", state: "complete" }],
  });
});

test("a full journal with nothing left to reclaim is named as full", async () => {
  const f = fixture();
  await f.reopen(48 * KIB);
  const refusal = await f.journal
    .begin("sail", codeMetadata, () => {})
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(String(refusal)).toContain("checkout_receipt_schema_not_admitted");
  expect(f.schema()).toEqual([]);
  expect(f.journal.details("ithaca", "sail")!.missing, "A_FULL_JOURNAL_SAYS_SO").toContainEqual({
    path: ".",
    reason: "journal_capacity",
  });
  await f.journal.begin("notes", NOTES, () => {});
  await f.journal.finish("notes");
  expect(f.journal.summary("notes").state, "NOTE_TURNS_STAY_USABLE").toBe("complete");
});

for (const pageSize of [512, 1024])
  test(`a journal file with ${pageSize}-byte pages admits the tables of its first checkout and its scrub`, async () => {
    const f = fixture(pageSize);
    expect(f.db.query("PRAGMA journal.page_size").get()).toEqual({ page_size: pageSize });
    await f.journal.begin("sail", codeMetadata, () => {});
    expect(f.schema(), "SMALL_PAGES_HOLD_THE_WHOLE_SCHEMA").toEqual(
      expect.arrayContaining(schemaNames),
    );
    await f.journal.finish("sail");
    expect(f.journal.summary("sail").state).toBe("complete");
    await f.journal.close();
    expect(
      createJournalAccounting(f.db, f.dbPath).ensureScrubQuarantine(),
      "SMALL_PAGES_HOLD_THE_SCRUB_SCHEMA",
    ).toBe(true);
    const guards = f.db
      .query("SELECT count(*) AS n FROM journal.sqlite_schema WHERE type='trigger' AND tbl_name=?")
      .get(JOURNAL_SCRUB_QUARANTINE.name);
    expect(guards).toEqual({ n: JOURNAL_SCRUB_GUARDS.length });
  });

test("a schema that grows past its admitted pages is rolled back and is no reason to reclaim", () => {
  const root = mkdtempSync("/var/tmp/odysseus-schema-extent-"),
    path = join(root, "ui.db"),
    db = openUiDb(path, 1024);
  cleanups.push(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  // Each table also takes 64 pages more than its DDL asks for.
  const growing = new Proxy(db, {
    get(target, property) {
      if (property === "exec")
        return (sql: string) => {
          target.exec(sql);
          if (/^CREATE TABLE journal\.turn_journal_(code|scrub)/.test(sql))
            target.exec(
              `CREATE TABLE IF NOT EXISTS journal.ballast(stone); INSERT INTO journal.ballast VALUES (zeroblob(${64 * KIB}))`,
            );
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const accounting = createJournalAccounting(growing, path);
  let refusal: unknown;
  try {
    accounting.ensureCodeReceiptTables();
  } catch (error) {
    refusal = error;
  }
  expect(refusal, "GROWTH_IS_REFUSED").toBeInstanceOf(JournalStorageUnavailable);
  expect(refusal, "RECLAIMING_CANNOT_HELP_GROWTH").not.toBeInstanceOf(JournalCapacityError);
  expect(String(refusal), "THE_PAGE_SIZE_IS_NAMED").toContain("of 1024 bytes");
  expect(accounting.ensureScrubQuarantine(), "SCRUB_GROWTH_IS_REFUSED").toBe(false);
  expect(
    db
      .query(
        "SELECT name FROM journal.sqlite_schema WHERE name GLOB 'turn_journal_code_*' OR name IN ('ballast',?)",
      )
      .all(JOURNAL_SCRUB_QUARANTINE.name),
    "NOTHING_OF_THE_GROWN_SCHEMA_REMAINS",
  ).toEqual([]);
  expect(() => accounting.write(() => {}), "LATER_WRITES_STAY_USABLE").not.toThrow();
});
