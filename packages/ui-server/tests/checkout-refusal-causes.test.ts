/** Checkout failures the journal cannot store, and what the owner can still read (#4450). */
import { afterEach, expect, test } from "bun:test";
import { linkSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../core/tests/git-fixture";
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
    /** Refuses from the start, or once `stored` checkout failure rows were kept. */
    async refuse(stored = 0) {
      await current.close();
      writers = refusingWriter(f, (name, statements) => {
        const row = statements.some((entry) =>
          entry.sql.includes("INTO turn_journal_code_failures"),
        );
        if (stored > 0) {
          if (row) stored--;
          return undefined;
        }
        return name === "ensureCodeReceiptTables" || row
          ? new JournalStorageUnavailable(PINNED)
          : undefined;
      });
      current = f.open({ writer: writers.writer });
      await current.ready;
    },
    async reopen() {
      await current.close();
      current = f.open();
      await current.ready;
    },
    /** Drops the guards a journal with receipt tables may lack. */
    async tablesWithoutGuards() {
      await current.begin("first", codeMetadata, () => {});
      await current.finish("first");
      for (const guard of JOURNAL_CODE_GUARDS) f.db.exec(`DROP TRIGGER journal.${guard.name}`);
    },
    /** A second checkout, `workspaces/raft`. */
    raft() {
      const raft = join(f.brain, "workspaces", "raft");
      mkdirSync(raft);
      git(raft, "init", "-q", "-b", "main");
      writeFileSync(join(raft, "mast.md"), "Pine\n");
      git(raft, "add", ".");
      git(raft, "commit", "-qm", "Fell the pines");
      return raft;
    },
    begin: (turn: string): Promise<unknown> =>
      current
        .begin(turn, codeMetadata, () => {})
        .then(
          () => undefined,
          (error: unknown) => error,
        ),
    /** One turn whose only checkout is `workspaces/<name>`; the error its admission ends with. */
    sail(turn: string, name: string): Promise<unknown> {
      const next = join(f.brain, "workspaces", name);
      renameSync(checkout, next);
      checkout = next;
      return this.begin(turn);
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
    if (tables !== "absent") await f.tablesWithoutGuards();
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

/** Checkouts restricted before any capture of them, each with the check that found the cause. */
const known = {
  "bad ignore rules": {
    callSite: "freezeNativeJournalPolicy",
    reason: "ignore rules require a bounded regular file. (workspaces/raft/.gitignore)",
    damage: (raft: string) => writeFileSync(join(raft, ".gitignore"), "build/\n".repeat(200_000)),
    repair: (raft: string) => rmSync(join(raft, ".gitignore")),
  },
  "uncertain discovery": {
    callSite: "listCodeCheckouts",
    reason: "Checkout discovery is uncertain: Git metadata outside workspaces/ is unsupported",
    damage(raft: string) {
      const modules = join(raft, "../../.git/modules");
      mkdirSync(modules, { recursive: true });
      renameSync(join(raft, ".git"), join(modules, "raft"));
      writeFileSync(join(raft, ".git"), "gitdir: ../../.git/modules/raft\n");
    },
    repair(raft: string) {
      rmSync(join(raft, ".git"));
      renameSync(join(raft, "../../.git/modules/raft"), join(raft, ".git"));
    },
  },
};
for (const [name, { callSite, reason, damage, repair }] of Object.entries(known))
  for (const tables of ["absent", "without their guards"] as const)
    test(`a checkout with ${name} keeps its own cause when storage refuses the turn, with the receipt tables ${tables}`, async () => {
      const f = await fixture();
      // Only the damaged checkout is there, so no capture meets the refusal first.
      if (tables !== "absent") await f.tablesWithoutGuards();
      rmSync(f.checkout, { recursive: true });
      const raft = f.raft();
      damage(raft);
      await f.refuse();
      const refusal = await f.begin("sail");
      expect(refusal, "STORAGE_STILL_REFUSES_THE_TURN").toBeInstanceOf(JournalStorageUnavailable);
      expect((refusal as Error).message, "THE_STORAGE_REFUSAL_IS_KEPT").toBe(
        new JournalStorageUnavailable(PINNED).message,
      );
      const named = { path: "workspaces/raft", reason: expect.stringContaining(reason) };
      expect(f.missing("sail"), "THE_CHECKOUT_IS_NAMED").toContainEqual(named);
      const notice = {
        kind: "code_capture_failed",
        turnId: "sail",
        checkout: "workspaces/raft",
        callSite,
        cause: expect.stringContaining(reason),
      };
      expect(f.journal.cleanupStatus().lastFailure, "THE_NOTICE_NAMES_IT").toMatchObject(notice);
      await f.reopen();
      expect(f.missing("sail"), "IT_IS_NAMED_AFTER_THE_RESTART").toContainEqual(named);
      expect(f.journal.summary("sail").state, "THE_REFUSED_TURN_IS_NOT_COMPLETE").not.toBe(
        "complete",
      );
      repair(raft);
      expect(await f.begin("home"), "A_LATER_TURN_CAPTURES").toBeUndefined();
      await f.journal.finish("home");
      expect(f.missing("home")).toEqual([]);
      expect(f.missing("sail"), "AN_EARLIER_CAUSE_STAYS").toContainEqual(named);
    });

test("a checkout linked to a failed one keeps its own cause when storage refuses the turn", async () => {
  const f = await fixture(),
    raft = f.raft();
  // The capture of `raft` fails and its row is stored. Storage refuses from then on.
  writeFileSync(join(raft, ".gitattributes"), "*.md filter=lfs\n");
  linkSync(join(raft, "mast.md"), join(f.checkout, "mast.md"));
  await f.refuse(1);
  const refusal = await f.begin("sail");
  expect(refusal, "STORAGE_STILL_REFUSES_THE_TURN").toBeInstanceOf(JournalStorageUnavailable);
  expect((refusal as Error).message, "THE_STORAGE_REFUSAL_IS_KEPT").toBe(
    new JournalStorageUnavailable(PINNED).message,
  );
  await f.reopen();
  expect(f.missing("sail"), "THE_LINKED_CHECKOUT_IS_NAMED_AFTER_THE_RESTART").toContainEqual({
    path: "workspaces/argo",
    reason: expect.stringContaining("hard-linked files with workspaces/raft"),
  });
  expect(f.missing("sail"), "THE_FAILED_CHECKOUT_KEEPS_ITS_OWN").toContainEqual({
    path: "workspaces/raft",
    reason: expect.stringContaining("Filter and encoding receipts are unsupported"),
  });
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
