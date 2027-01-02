/** Checkout receipts damaged outside the product, wherever the journal still reads them (#4430). */
import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { git } from "../../core/tests/git-fixture";
import { createCodeChangeHistory } from "../src/brain/code-change-history.js";
import { JournalStorageUnavailable } from "../src/brain/journal-accounting.js";
import { JournalCapacityError } from "../src/brain/journal-objects.js";
import type { createTurnJournal } from "../src/brain/turn-journal.js";
import { createWriterGate, SELF } from "../src/brain/writer-gate.js";
import { createRecordingObservability } from "../src/observability/index.js";
import {
  codeMetadata,
  inBrainCodeJournal,
  refusingWriter,
} from "./helpers/code-checkout-journal.js";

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
const refusing = (f: ReturnType<typeof fixture>, refuse: Parameters<typeof refusingWriter>[1]) => {
  const { writer, close } = refusingWriter(f, refuse);
  cleanups.unshift(close);
  return writer;
};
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

const treeOf = (checkout: string) => git(checkout, "rev-parse", "HEAD^{tree}").trim();
const receiptOf = (journal: Journal, turn: string, checkout = CHECKOUT) =>
  journal.details("ithaca", turn)!.codeChanges!.find((item) => item.checkout === checkout)!;

/** The owner's revert of one turn, run by the real capture program on the fixture's checkout. */
async function revert(f: ReturnType<typeof fixture>, turn: string) {
  const gate = createWriterGate(f.db, f.brain);
  const history = createCodeChangeHistory(f.db, {
    brainPath: f.brain,
    journal: f.journal,
    gate,
    lock: createKeyedLock(),
    nativeManager: f.native.client,
    maintenance: f.maintenance,
    boundary: {
      run: async ({ argv, env, stdin }: { argv: string[]; env: object; stdin: string }) => {
        const child = Bun.spawnSync(
          argv.map((arg) => (arg === `@output/${CHECKOUT}` ? f.checkout : arg)),
          { env: env as Record<string, string>, stdin: Buffer.from(stdin) },
        );
        return {
          exitCode: child.exitCode,
          stdout: child.stdout.toString(),
          stderr: child.stderr.toString(),
        };
      },
    } as unknown as Parameters<typeof createCodeChangeHistory>[1]["boundary"],
    isAuthorized: () => true,
  });
  try {
    return await history.revert(crypto.randomUUID(), "odysseus", "ithaca", turn, CHECKOUT);
  } finally {
    await gate.settled();
  }
}

test("a damaged endpoint set aside at restart still breaks the baseline: capture and revert stay with the new turn", async () => {
  const f = fixture(),
    raft = join(f.brain, "workspaces/raft");
  cpSync(f.checkout, raft, { recursive: true });
  await f.sail("troy");
  // The turn whose receipt is lost also commits its work.
  await f.journal.begin("ogygia", codeMetadata, () => {});
  writeFileSync(join(f.checkout, "chart.md"), "ogygia\n");
  writeFileSync(join(raft, "chart.md"), "raft at ogygia\n");
  git(f.checkout, "commit", "-qam", "Leave Ogygia");
  await f.journal.finish("ogygia");
  const peer = receiptOf(f.journal, "ogygia", "workspaces/raft").tree_after;
  await f.journal.writeOperation([
    {
      sql: "UPDATE turn_journal_code_receipts SET receipt='{' WHERE turn_id='ogygia' AND checkout=?",
      params: [CHECKOUT],
    },
  ]);
  await f.reopen();
  expect(f.turns("code_failures"), "THE_DAMAGED_ROW_IS_GONE").toEqual(["ogygia"]);

  await f.journal.begin("scheria", codeMetadata, () => {});
  writeFileSync(join(f.checkout, "oar.md"), "Scheria\n");
  await f.journal.finish("scheria");
  const receipt = receiptOf(f.journal, "scheria");
  expect(receipt.tree_before, "A_SET_ASIDE_RECEIPT_BREAKS_THE_BASELINE").toBe(treeOf(f.checkout));
  expect(receipt.paths, "ONLY_THE_NEW_TURN_IS_CHARGED").toEqual([
    { path: "oar.md", kind: "added", untracked: true },
  ]);
  expect(
    receiptOf(f.journal, "scheria", "workspaces/raft").tree_before,
    "ANOTHER_CHECKOUT_KEEPS_ITS_OWN_ENDPOINT",
  ).toBe(peer);

  // A complete receipt after the damage is an endpoint again, across restarts too.
  await f.reopen();
  await f.journal.begin("ithaca", codeMetadata, () => {});
  expect(receiptOf(f.journal, "ithaca").tree_before, "A_LATER_ENDPOINT_COUNTS_AGAIN").toBe(
    receipt.tree_after,
  );
  await f.journal.finish("ithaca");

  expect((await revert(f, "scheria")).status).toBe("restored");
  expect(existsSync(join(f.checkout, "oar.md")), "REVERT_REMOVES_THE_NEW_TURNS_FILE").toBe(false);
  expect(
    readFileSync(join(f.checkout, "chart.md"), "utf8"),
    "REVERT_LEAVES_THE_DAMAGED_TURNS_WORK",
  ).toBe("ogygia\n");
});

test("only a damaged receipt's cause breaks the baseline, and one that cannot be read counts as damage", async () => {
  const f = fixture();
  await f.sail("troy");
  const endpoint = receiptOf(f.journal, "troy").tree_after;
  await f.sail("ogygia");
  await f.damage("ogygia", "'{'");
  await f.reopen();
  const next = async (turn: string, cause: string) => {
    await f.journal.writeOperation([
      { sql: "UPDATE turn_journal_code_failures SET cause=?", params: [cause] },
    ]);
    await f.journal.begin(turn, codeMetadata, () => {});
    const before = receiptOf(f.journal, turn).tree_before;
    // Interrupted, so no later endpoint decides the next case.
    await f.journal.finish(turn);
    await f.damage(turn, "json_set(receipt,'$.state','partial')");
    return before;
  };
  expect(await next("scylla", '{"errorClass":"CheckoutCaptureRefused"}'), "OTHER_CAUSE").toBe(
    endpoint,
  );
  expect(await next("circe", "{"), "UNREADABLE_CAUSE").toBe(treeOf(f.checkout));
});

test("retention removes a damaged turn's marker only with the older endpoint it guards against", async () => {
  const f = fixture();
  await f.sail("troy");
  await f.sail("ogygia");
  await f.damage("ogygia", "'{'");
  let pressure = 0;
  const writer = refusing(f, (name) =>
    name === "reserveBatch" && pressure-- > 0 ? new JournalCapacityError() : undefined,
  );
  await f.reopen({ writer });
  // A full journal frees one turn: the oldest.
  await f.journal.begin("notes", NOTES, () => {});
  pressure = 2; // The batch, then the reservation alone.
  writeFileSync(join(f.brain, "note.md"), "Return to Ithaca\n");
  await f.journal.observe();
  await f.journal.finish("notes");
  expect([f.turns("code_receipts"), f.turns("code_failures")], "THE_OLDER_TURN_GOES_FIRST").toEqual(
    [[], ["ogygia"]],
  );
  await f.journal.writeOperation([
    { sql: "UPDATE turn_journal_turns SET ended_at=1 WHERE turn_id='ogygia'", params: [] },
  ]);
  await f.journal.maintain();
  expect(f.turns("code_failures")).toEqual([]);
  await f.journal.begin("scheria", codeMetadata, () => {});
  expect(receiptOf(f.journal, "scheria").tree_before, "NO_OLDER_ENDPOINT_COMES_BACK").toBe(
    treeOf(f.checkout),
  );
  await f.journal.finish("scheria");
});

test("a full journal keeps what it already set aside and leaves the rest for later", async () => {
  const f = fixture();
  const turns = ["aeaea", "ogygia", "scheria"];
  for (const turn of turns) await f.sail(turn);
  for (const turn of turns) await f.damage(turn, "'{'");
  let writes = 0;
  const writer = refusing(f, (_name, statements) =>
    quarantines(statements) && ++writes === 2 ? new JournalCapacityError() : undefined,
  );
  const { meter, metrics } = createRecordingObservability();
  const journal = await f.reopen({ writer, meter: meter("journal") });
  expect(writes, "A_FULL_JOURNAL_IS_NOT_ASKED_AGAIN").toBe(2);
  expect(f.turns("code_failures"), "THE_FIRST_COMMIT_STANDS").toEqual(["aeaea"]);
  expect(f.turns("code_receipts")).toEqual(["ogygia", "scheria"]);
  expect(journal.cleanupStatus().lastFailure).toMatchObject({
    kind: "journal_recovery_deferred",
    step: "receipt_quarantine",
    turnId: "ogygia",
  });
  expect(
    metrics.value("journal.recovery.deferred", { step: "receipt_quarantine" }),
    "EVERY_RECEIPT_LEFT_IS_COUNTED",
  ).toBe(2);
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
