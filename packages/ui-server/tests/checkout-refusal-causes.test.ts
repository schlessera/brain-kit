/** Checkout failures the journal cannot store, and what the owner can still read (#4450). */
import { afterEach, expect, test } from "bun:test";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { JournalStorageUnavailable } from "../src/brain/journal-accounting.js";
import { JOURNAL_CODE_GUARDS } from "../src/db/journal-database.js";
import {
  codeMetadata,
  inBrainCodeJournal,
  refusingWriter,
} from "./helpers/code-checkout-journal.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const PINNED = "a database reader still holds journal write-ahead data";

/** A journal whose storage refuses the receipt tables and every checkout failure row. */
async function fixture() {
  const f = inBrainCodeJournal();
  let current = f.journal,
    writers: ReturnType<typeof refusingWriter> | undefined;
  await current.ready;
  cleanups.push(async () => {
    await current.close();
    await writers?.close();
    f.maintenance.cleanup();
    await f.native.close();
    f.db.close();
    rmSync(f.root, { recursive: true, force: true });
  });
  let checkout = f.checkout;
  return {
    ...f,
    get journal() {
      return current;
    },
    /** Every write-worker channel the journal opened so far. */
    channels: () => writers!.opened.length,
    async refuse() {
      await current.close();
      writers = refusingWriter(f, (name, statements) =>
        name === "ensureCodeReceiptTables" ||
        statements.some((entry) => entry.sql.includes("INTO turn_journal_code_failures"))
          ? new JournalStorageUnavailable(PINNED)
          : undefined,
      );
      current = f.open({ writer: writers.writer });
      await current.ready;
    },
    async reopen() {
      await current.close();
      current = f.open();
      await current.ready;
    },
    /** One turn whose only checkout is `workspaces/<name>`; the error its admission ends with. */
    async sail(turn: string, name: string): Promise<unknown> {
      const next = join(f.brain, "workspaces", name);
      renameSync(checkout, next);
      checkout = next;
      return current
        .begin(turn, codeMetadata, () => {})
        .then(
          () => undefined,
          (error: unknown) => error,
        );
    },
    missing: (turn: string) => current.details("ithaca", turn)!.missing,
  };
}
const cause = (name: string) => ({
  path: `workspaces/${name}`,
  reason: expect.stringMatching(new RegExp(`^code_capture_failed: .*${PINNED}`)),
});

for (const tables of ["absent", "without their guards"] as const)
  test(`each refused checkout keeps its cause across a restart, with the receipt tables ${tables}`, async () => {
    const f = await fixture();
    if (tables !== "absent") {
      expect(await f.sail("first", "argo")).toBeUndefined();
      await f.journal.finish("first");
      for (const guard of JOURNAL_CODE_GUARDS) f.db.exec(`DROP TRIGGER journal.${guard.name}`);
    }
    await f.refuse();
    const channels = f.channels();
    const names = ["argo", "raft", "skiff"];
    for (const name of names) {
      const refusal = await f.sail(`sail-${name}`, name);
      expect(refusal, "THE_CAPTURE_ERROR_IS_KEPT").toBeInstanceOf(JournalStorageUnavailable);
      expect(String(refusal)).toContain(PINNED);
      expect(f.journal.cleanupStatus().lastFailure, "THE_NOTICE_NAMES_THE_LATEST").toMatchObject({
        kind: "code_capture_failed",
        scope: "checkout",
        turnId: `sail-${name}`,
        checkout: `workspaces/${name}`,
        callSite: "captureCheckout",
        cause: expect.stringContaining(PINNED),
        retrying: true,
      });
    }
    expect(f.channels(), "A_REFUSAL_OPENS_NO_CHANNEL").toBe(channels);
    await f.reopen();
    for (const name of names)
      expect(f.missing(`sail-${name}`), `${name}_IS_NAMED_AFTER_THE_RESTART`).toContainEqual(
        cause(name),
      );
    // The next turn captures the same checkout, and an earlier cause stays its own turn's.
    expect(await f.sail("home", "skiff"), "A_LATER_TURN_CAPTURES").toBeUndefined();
    await f.journal.finish("home");
    expect(f.missing("home")).toEqual([]);
    expect(f.missing("sail-skiff")).toContainEqual(cause("skiff"));
  });

test("a failure notice that cannot be stored leaves the capture's own error and the next turn", async () => {
  const f = await fixture();
  await f.refuse();
  f.db.exec(
    "CREATE TRIGGER no_settings BEFORE INSERT ON settings WHEN new.key GLOB 'journal.*' BEGIN SELECT RAISE(ABORT,'settings are read-only'); END",
  );
  const refusal = await f.sail("sail", "argo");
  expect(refusal, "THE_CAPTURE_ERROR_IS_KEPT").toBeInstanceOf(JournalStorageUnavailable);
  expect(String(refusal), "THE_NOTICE_FAILURE_IS_NOT_THE_CAUSE").toContain(PINNED);
  expect(f.missing("sail"), "THIS_PROCESS_STILL_NAMES_IT").toContainEqual(cause("argo"));
  await f.journal.begin(
    "notes",
    { ...codeMetadata, workspaceReadOnly: true, workspacesWritable: false },
    () => {},
  );
  await f.journal.finish("notes");
  expect(f.journal.summary("notes").state, "NOTE_TURNS_STAY_USABLE").toBe("complete");
});
