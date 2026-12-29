/** Checkout receipts damaged outside the product, wherever the journal still reads them (#4430). */
import { afterEach, expect, spyOn, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../core/tests/git-fixture";
import { JournalStorageUnavailable } from "../src/brain/journal-accounting.js";
import { JournalCapacityError } from "../src/brain/journal-objects.js";
import type { createTurnJournal } from "../src/brain/turn-journal.js";
import { SELF } from "../src/brain/writer-gate.js";
import { journalDatabasePath } from "../src/db/journal-database.js";
import { codeMetadata, inBrainCodeJournal } from "./helpers/code-checkout-journal.js";
import { openTestSqliteWriter as openSqliteWriter } from "./helpers/seed-ui-db.js";

type Journal = ReturnType<typeof createTurnJournal>;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const CHECKOUT = "workspaces/argo";
const UNUSABLE = {
  path: CHECKOUT,
  reason: "code_capture_failed: Retained checkout receipt is unusable.",
};
/** A turn whose checkout stays read-only, so it captures nothing. */
const NOTES = { ...codeMetadata, workspaceReadOnly: true, workspacesWritable: false };

function fixture() {
  const f = inBrainCodeJournal();
  let current: Journal = f.journal;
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
    async reopen(options: Parameters<typeof f.open>[0] = {}) {
      await current.close();
      current = f.open(options);
      await current.ready;
      return current;
    },
    /** Runs one turn that writes `text` to the checkout's chart. */
    async sail(turn: string, text = turn) {
      await current.begin(turn, codeMetadata, () => {});
      writeFileSync(join(f.checkout, "chart.md"), `${text}\n`);
      await current.finish(turn);
    },
    /** Overwrites a stored receipt, or part of it. */
    damage: (turn: string, change: string) =>
      current.writeOperation([
        {
          sql: `UPDATE turn_journal_code_receipts SET receipt=${change} WHERE turn_id=?`,
          params: [turn],
        },
      ]),
    turns: (table: "code_receipts" | "code_failures") =>
      (
        f.db.query(`SELECT turn_id AS id FROM turn_journal_${table} ORDER BY turn_id`).all() as {
          id: string;
        }[]
      ).map((row) => row.id),
  };
}
/** A write worker whose calls `refuse` may turn away. */
function refusing(
  f: ReturnType<typeof fixture>,
  refuse: (name: string, statements: { sql: string }[]) => Error | undefined,
) {
  const writer = openSqliteWriter(f.db, {
    attach: [{ schema: "journal", path: journalDatabasePath(f.dbPath) }],
  });
  const channel = writer.channel.bind(writer);
  const spy = spyOn(writer, "channel").mockImplementation((module, options, revive) => {
    const real = channel(module, options, revive);
    return {
      ...real,
      call(name, ...args) {
        const refusal = refuse(
          String(name),
          name === "statements" ? (args[0] as { sql: string }[]) : [],
        );
        return refusal ? Promise.reject(refusal) : real.call(name, ...args);
      },
    };
  });
  cleanups.unshift(async () => {
    spy.mockRestore();
    await writer.close();
  });
  return writer;
}
const quarantines = (statements: { sql: string }[]) =>
  statements.some((entry) => entry.sql.includes("INTO turn_journal_code_failures"));

const DAMAGE = {
  "a path that is null": "json_set(receipt,'$.paths',json('[null]'))",
  "a path that is text": `json_set(receipt,'$.paths',json('["chart.md"]'))`,
  "a path without a name": `json_set(receipt,'$.paths',json('[{"kind":"added"}]'))`,
  "an unknown change kind": "json_set(receipt,'$.paths[0].kind','scuttled')",
  "a short tree id": "json_set(receipt,'$.tree_after','abc123')",
  "a tree id that is not hexadecimal": `json_set(receipt,'$.tree_before','${"z".repeat(40)}')`,
  "no commit": "json_remove(receipt,'$.head_after.commit')",
  "an unknown state": "json_set(receipt,'$.state','adrift')",
};

test("opening the journal sets aside every receipt a reader could not use, and keeps the usable ones", async () => {
  const f = fixture();
  const damaged = Object.keys(DAMAGE);
  for (const turn of [...damaged, "healthy"]) await f.sail(turn);
  for (const [turn, change] of Object.entries(DAMAGE)) await f.damage(turn, change);
  const journal = await f.reopen();
  expect(f.turns("code_receipts"), "ONLY_THE_USABLE_RECEIPT_REMAINS").toEqual(["healthy"]);
  expect(f.turns("code_failures"), "EACH_DAMAGED_RECEIPT_LEAVES_ITS_CAUSE").toEqual(damaged.sort());
  for (const turn of damaged)
    expect(journal.details("ithaca", turn)!.missing, turn).toContainEqual(UNUSABLE);
  expect(journal.summary("healthy").state).toBe("complete");
});

test("a running turn with a damaged receipt stays readable, and the damage is recorded when it ends", async () => {
  const f = fixture();
  await f.journal.begin("sail", codeMetadata, () => {});
  // A second checkout this turn captured and no longer holds: nothing rewrites it.
  await f.journal.writeOperation([
    {
      sql: "INSERT INTO turn_journal_code_receipts SELECT turn_id,'workspaces/raft','{',pack_hash FROM turn_journal_code_receipts WHERE turn_id='sail'",
      params: [],
    },
  ]);
  const raft = { ...UNUSABLE, path: "workspaces/raft" };
  expect(f.journal.summary("sail").state, "A_RUNNING_TURN_STAYS_RECORDING").toBe("recording");
  expect(f.journal.details("ithaca", "sail")!.missing).toContainEqual(raft);
  writeFileSync(join(f.checkout, "chart.md"), "Scheria\n");
  await f.journal.observe();
  await f.journal.finish("sail");
  expect(
    f.db.query("SELECT state,failure FROM turn_journal_turns WHERE turn_id='sail'").get(),
    "THE_ENDED_TURN_NAMES_THE_DAMAGE",
  ).toEqual({ state: "partial", failure: "code_receipt_malformed" });
  expect(
    f.db.query("SELECT checkout FROM turn_journal_code_failures WHERE turn_id='sail'").all(),
  ).toEqual([{ checkout: "workspaces/raft" }]);
  expect(
    f.journal.details("ithaca", "sail")!.codeChanges!.map((item) => item.checkout),
    "THE_USABLE_RECEIPT_IS_KEPT",
  ).toEqual([CHECKOUT]);
});

test("an interrupted turn's damaged receipt is set aside at the open that ends it", async () => {
  const f = fixture();
  await f.sail("sail");
  await f.damage("sail", DAMAGE["a path that is null"]);
  await f.journal.writeOperation([
    {
      sql: "UPDATE turn_journal_turns SET ended_at=NULL,state='recording',pid=?,pid_start='retired-owner' WHERE turn_id='sail'",
      params: [SELF.pid],
    },
  ]);
  await f.reopen();
  expect([f.turns("code_receipts"), f.turns("code_failures")]).toEqual([[], ["sail"]]);
});

test("after a damaged endpoint a checkout starts from its own commit, not from an older endpoint", async () => {
  const f = fixture();
  await f.sail("troy");
  await f.sail("ogygia");
  await f.damage("ogygia", "'{'");
  await f.journal.begin("scheria", codeMetadata, () => {});
  const [receipt] = f.journal.details("ithaca", "scheria")!.codeChanges!;
  expect(receipt!.tree_before, "THE_STARTING_COMMIT_IS_THE_BASELINE").toBe(
    git(f.checkout, "rev-parse", "HEAD^{tree}").trim(),
  );
  await f.journal.finish("scheria");
});

test("a full journal keeps what it already set aside and leaves the rest for the next open", async () => {
  const f = fixture();
  const turns = ["aeaea", "ogygia", "scheria"];
  for (const turn of turns) await f.sail(turn);
  for (const turn of turns) await f.damage(turn, "'{'");
  let writes = 0;
  const writer = refusing(f, (_name, statements) =>
    quarantines(statements) && ++writes === 2 ? new JournalCapacityError() : undefined,
  );
  const journal = await f.reopen({ writer });
  expect(writes, "A_FULL_JOURNAL_IS_NOT_ASKED_AGAIN").toBe(2);
  expect(f.turns("code_failures"), "THE_FIRST_COMMIT_STANDS").toEqual(["aeaea"]);
  expect(f.turns("code_receipts")).toEqual(["ogygia", "scheria"]);
  expect(journal.cleanupStatus().lastFailure).toMatchObject({
    kind: "journal_recovery_deferred",
    step: "receipt_quarantine",
    turnId: "ogygia",
  });
  await f.reopen();
  expect([f.turns("code_receipts"), f.turns("code_failures")]).toEqual([[], turns]);
});

test("a receipt storage refuses to set aside does not keep the others", async () => {
  const f = fixture();
  const turns = ["aeaea", "ogygia", "scheria"];
  for (const turn of turns) await f.sail(turn);
  for (const turn of turns) await f.damage(turn, "'{'");
  let writes = 0;
  const writer = refusing(f, (_name, statements) =>
    quarantines(statements) && ++writes === 1
      ? new JournalStorageUnavailable("Poseidon holds the harbour")
      : undefined,
  );
  await f.reopen({ writer });
  expect([f.turns("code_receipts"), f.turns("code_failures")]).toEqual([
    ["aeaea"],
    ["ogygia", "scheria"],
  ]);
});

test("while it cannot be set aside, a damaged receipt reads as incomplete evidence everywhere", async () => {
  const f = fixture();
  for (const turn of ["damaged", "healthy"]) await f.sail(turn);
  await f.damage("damaged", DAMAGE["an unknown change kind"]);
  const writer = refusing(f, (_name, statements) =>
    quarantines(statements) ? new JournalCapacityError() : undefined,
  );
  const journal = await f.reopen({ writer });
  expect(f.turns("code_receipts"), "THE_RECEIPT_IS_STILL_THERE").toEqual(["damaged", "healthy"]);
  const summary = journal.summary("damaged");
  expect(summary, "ONE_SUMMARY_IS_PARTIAL").toMatchObject({ state: "partial", changedFiles: null });
  const batch = journal.summaries(["damaged", "healthy"]);
  expect(batch.get("damaged"), "THE_BATCH_AGREES").toEqual(summary);
  expect(batch.get("healthy")!.state, "ITS_NEIGHBOUR_IS_COMPLETE").toBe("complete");
  const details = journal.details("ithaca", "damaged")!;
  expect(details.codeChanges, "NO_DAMAGED_RECEIPT_REACHES_HISTORY").toBeUndefined();
  expect(details.missing).toEqual([UNUSABLE]);
  expect(
    await journal.codePreview("ithaca", "damaged", CHECKOUT).then(
      () => "previewed",
      (error) => String(error),
    ),
  ).toContain("checkout receipt unavailable");
});

for (const keepSummary of [true, false])
  test(`a damaged receipt never stops its turn from being reclaimed, ${keepSummary ? "with" : "without"} a kept summary`, async () => {
    const f = fixture();
    await f.sail("damaged");
    await f.damage("damaged", "'{'");
    let pressure = 0,
      opening = true;
    const writer = refusing(f, (name, statements) =>
      (opening && quarantines(statements)) || (name === "reserveBatch" && pressure-- > 0)
        ? new JournalCapacityError()
        : undefined,
    );
    const journal = await f.reopen({ writer });
    opening = false;
    expect(f.turns("code_receipts"), "THE_RECEIPT_IS_STILL_THERE").toEqual(["damaged"]);
    if (keepSummary) {
      // A full journal frees the oldest ended turn, whose summary stays.
      await journal.begin("notes", NOTES, () => {});
      pressure = 2; // The batch, then the reservation alone.
      writeFileSync(join(f.brain, "note.md"), "Return to Ithaca\n");
      await journal.observe();
      expect(journal.summary("damaged").state, "CAPACITY_RECLAIMS_THE_TURN").toBe("expired");
      await journal.finish("notes");
    } else {
      await journal.writeOperation([
        { sql: "UPDATE turn_journal_turns SET ended_at=1 WHERE turn_id='damaged'", params: [] },
      ]);
      await journal.maintain();
      expect(journal.summary("damaged").state, "RETENTION_REMOVES_THE_TURN").toBe("unknown");
    }
    expect(f.turns("code_receipts")).toEqual([]);
  });
