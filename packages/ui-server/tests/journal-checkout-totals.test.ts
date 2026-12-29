/** An active turn's checkout totals, kept instead of recomputed at each observation (#4446). */
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JournalCheckoutTotals } from "../src/brain/journal-checkout-totals.js";
import { codeMetadata, inBrainCodeJournal } from "./helpers/code-checkout-journal.js";

/** The computation the totals replaced, over everything the turn changed so far. */
function recompute(
  observed: readonly { path: string; bytes?: number }[],
  receipts: ReadonlyMap<string, readonly string[]>,
) {
  const sizes = new Map<string, number>();
  for (const { path, bytes } of observed)
    if (bytes !== undefined) sizes.set(path, Math.max(sizes.get(path) ?? 0, bytes));
  const paths = new Set(observed.map((change) => change.path));
  for (const [checkout, listed] of receipts)
    for (const path of listed) paths.add(`${checkout.replace(/\/$/, "")}/${path}`);
  return {
    observedBytes: [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0),
    changedPaths: paths.size,
    workspacePaths: [...paths].filter((path) => path.startsWith("workspaces/")).length,
    receiptPaths: [...receipts.values()].reduce((sum, listed) => sum + listed.length, 0),
  };
}
const totalled = (totals: JournalCheckoutTotals) => ({
  observedBytes: totals.observedBytes,
  changedPaths: totals.changedPaths,
  workspacePaths: totals.workspacePaths,
  receiptPaths: totals.receiptPaths,
});

test("running checkout totals equal a full recomputation after every change", () => {
  let seed = 4446;
  const random = (below: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * below);
  };
  const totals = new JournalCheckoutTotals();
  const checkouts = ["workspaces/argo", "workspaces/raft", "reference-worktree://loom/"];
  const files = ["chart.md", "log.md", "crew.md", "stores.md"];
  const observed: { path: string; bytes?: number }[] = [];
  const receipts = new Map<string, string[]>();
  const read = (checkout: string | null) =>
    [...receipts]
      .filter(([name]) => checkout === null || name === checkout)
      .map(([name, paths]) => ({ checkout: name, paths }));
  for (let step = 0; step < 600; step++) {
    const checkout = checkouts[random(3)]!;
    const act = random(8);
    if (act < 4) {
      // Growth, shrinkage and removal of a file, whose largest size stays charged.
      const change = {
        path: `workspaces/${["argo", "raft"][random(2)]}/${files[random(4)]}`,
        ...(random(4) ? { bytes: random(100) } : {}),
      };
      observed.push(change);
      totals.observe(change.path, change.bytes);
    } else if (act < 7) {
      // Damage makes a receipt unreadable, and it drops out of the totals.
      if (random(5)) receipts.set(checkout, files.slice(random(4)));
      else receipts.delete(checkout);
      totals.invalidate(checkout);
    } else {
      for (const name of checkouts) receipts.set(name, files.slice(random(4)));
      totals.invalidate();
    }
    totals.refresh(read);
    expect(totalled(totals), `STEP_${step}_EQUALS_THE_RECOMPUTATION`).toEqual(
      recompute(observed, receipts),
    );
  }
});

test("an observation of one note reads no checkout receipt and reports the same facts", async () => {
  const f = inBrainCodeJournal();
  const facts: { changedPaths: number; observedBytes: number; workspacePaths: number }[] = [];
  f.journal.onObservation((_id, value) => facts.push(value));
  const observe = async () => {
    await f.journal.observe();
    const { changedPaths, observedBytes, workspacePaths } = facts.at(-1)!;
    return { changedPaths, observedBytes, workspacePaths };
  };
  const writeCheckout = (name: string, text: string) => writeFileSync(join(f.checkout, name), text);
  try {
    mkdirSync(join(f.brain, "notes"));
    // Both are in the receipt taken at admission; only one is observed changing later.
    writeCheckout("chart.md", "Scheria\n");
    writeCheckout("lost.md", "Ogygia\n");
    await f.journal.begin("sail", codeMetadata, () => {});
    writeCheckout("chart.md", "Scheria and home\n");
    const checkoutOnly = await observe();
    expect(checkoutOnly, "A_PATH_IN_BOTH_SOURCES_COUNTS_ONCE").toEqual({
      changedPaths: 2,
      observedBytes: "Scheria and home\n".length,
      workspacePaths: 2,
    });

    const note = "Penelope waits\n";
    writeFileSync(join(f.brain, "notes", "ithaca.md"), note);
    const query = spyOn(f.db, "query");
    let read: string[];
    let withNote: Awaited<ReturnType<typeof observe>>;
    try {
      withNote = await observe();
      read = query.mock.calls
        .map(([sql]) => String(sql))
        .filter((sql) => /json\w*\(receipt/.test(sql));
    } finally {
      query.mockRestore();
    }
    expect(withNote, "ONLY_THE_NOTE_IS_ADDED").toEqual({
      changedPaths: 3,
      observedBytes: checkoutOnly.observedBytes + note.length,
      workspacePaths: 2,
    });
    expect(read, "AN_UNRELATED_NOTE_READS_NO_RECEIPT").toEqual([]);
    expect(f.journal.summary("sail").changedFiles, "THE_RECEIPT_AND_THE_NOTE").toBe(3);

    // A receipt replaced underneath the turn is read again, and only its own paths count.
    await f.journal.writeOperation([
      {
        sql: `UPDATE turn_journal_code_receipts SET receipt=json_set(receipt,'$.paths',json('[{"path":"crew.md","kind":"added"}]')) WHERE turn_id=?`,
        params: ["sail"],
      },
    ]);
    expect(await observe(), "A_CHANGED_RECEIPT_IS_READ_AGAIN").toMatchObject({
      changedPaths: 3,
      workspacePaths: 2,
    });
    expect(f.journal.summary("sail").changedFiles).toBe(2);
    await f.journal.finish("sail");
    expect(f.journal.summary("sail").changedFiles, "THE_FINAL_RECEIPT_IS_COUNTED").toBe(3);
  } finally {
    await f.close();
  }
});
