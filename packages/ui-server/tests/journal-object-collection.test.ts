/** What removing unused journal objects costs, and what it leaves accounted. */
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createJournalAccounting } from "../src/brain/journal-accounting.js";
import * as journalStore from "../src/brain/journal-store.js";
import { createTestUiDb } from "./helpers/seed-ui-db.js";

const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const INDEX_PATH = ".brain-index/brain.db";

/**
 * A file-backed journal an earlier release left: every turn recorded one
 * index version with retained bytes and one note, each pinned by that turn.
 */
function legacyJournal(turns: number) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-object-collection-")),
    path = join(root, "ui.db"),
    objects = join(root, "objects");
  mkdirSync(objects, { mode: 0o700 });
  const db = createTestUiDb(path);
  const version = (bytes: string) =>
    JSON.stringify({
      kind: "file",
      mode: 0o644,
      bytes: bytes.length,
      hash: sha(bytes),
      ignored: false,
    });
  const index = Array.from({ length: turns }, (_, n) => `index refresh ${n} of Ithaca`),
    notes = Array.from({ length: turns }, (_, n) => `note ${n} of the Odyssey`);
  db.transaction(() => {
    for (let n = 0; n < turns; n++) {
      db.query(
        "INSERT INTO turn_journal_turns (turn_id,session_id,actor,profile,started_at,ended_at,state) VALUES (?,'ithaca','interactive','governed',?,?,'complete')",
      ).run(`voyage-${n}`, n, n + 1);
      for (const [sequence, file, bytes] of [
        [0, INDEX_PATH, index[n]!],
        [1, "notes/voyage.md", notes[n]!],
      ] as const) {
        writeFileSync(join(objects, sha(bytes)), bytes, { mode: 0o600 });
        db.query("INSERT INTO turn_journal_objects VALUES (?,?,'present')").run(
          sha(bytes),
          bytes.length,
        );
        db.query(
          "INSERT INTO turn_journal_changes (turn_id,sequence,path,scope,before_json,after_json) VALUES (?,?,?,'',NULL,?)",
        ).run(`voyage-${n}`, sequence, file, version(bytes));
        db.query("INSERT INTO turn_journal_object_refs VALUES (?,?)").run(
          `voyage-${n}`,
          sha(bytes),
        );
      }
    }
    db.query("UPDATE turn_journal_allocation SET index_purge=0 WHERE id=1").run();
  })();
  let store: ReturnType<typeof journalStore.setup> | undefined;
  return {
    db,
    objects,
    index,
    notes,
    files: () => new Set(readdirSync(objects)),
    rows: () =>
      (db.query("SELECT count(*) AS n FROM turn_journal_objects").get() as { n: number }).n,
    store: (options: { capBytes?: number } = {}) =>
      (store = journalStore.setup(db, { dbPath: path, objectsRoot: objects, ...options })),
    ledger: () => createJournalAccounting(db, path),
    close() {
      store?.close?.();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("collecting many objects syncs their directory once, before any charge is dropped (#4464)", () => {
  const f = legacyJournal(48);
  try {
    const store = f.store();
    expect(store.purgeIndexVersions(), "VERSIONS_STEP_RAN").toMatchObject({ step: "versions" });
    const before = f.rows(),
      sync = fs.fsyncSync,
      barriers: { files: number; rows: number }[] = [];
    let refuse = true;
    const observed = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      barriers.push({ files: f.index.filter((b) => f.files().has(sha(b))).length, rows: f.rows() });
      if (refuse) throw Object.assign(new Error("injected sync refusal"), { code: "EIO" });
      sync(fd);
    });
    try {
      expect(() => store.purgeIndexVersions(), "REFUSED_BARRIER_REPORTED").toThrow(
        "injected sync refusal",
      );
      expect(f.rows(), "REFUSED_BARRIER_KEEPS_EVERY_CHARGE").toBe(before);
      refuse = false;
      expect(store.purgeIndexVersions(), "RETRY_COLLECTS_EVERY_OBJECT").toMatchObject({
        step: "objects",
        objects: 48,
      });
    } finally {
      observed.mockRestore();
    }
    // Once per attempt, after the last unlink and while every row still stands.
    expect(barriers, "ONE_BARRIER_PER_COLLECTION").toEqual([
      { files: 0, rows: before },
      { files: 0, rows: before },
    ]);
    expect(f.rows(), "COLLECTION_DROPS_ONLY_UNUSED_CHARGES").toBe(48);
  } finally {
    f.close();
  }
});

test("the purge leaves the accounting that one write per row leaves (#4464)", () => {
  const purged = legacyJournal(24),
    stepped = legacyJournal(24);
  try {
    const store = purged.store();
    while (store.purgeIndexVersions());
    const rewritten = purged.db
      .query("SELECT turn_id,sequence,after_json FROM turn_journal_changes WHERE path=?")
      .all(INDEX_PATH) as { turn_id: string; sequence: number; after_json: string }[];
    expect(rewritten.length, "EVERY_INDEX_VERSION_REWRITTEN").toBe(24);
    const ledger = stepped.ledger();
    // The same upgrades the store admits, then each row and object alone.
    stepped.store();
    for (const row of rewritten)
      ledger.write(() =>
        stepped.db
          .query("UPDATE turn_journal_changes SET after_json=? WHERE turn_id=? AND sequence=?")
          .run(row.after_json, row.turn_id, row.sequence),
      );
    for (const bytes of stepped.index) {
      ledger.write(() =>
        stepped.db.query("DELETE FROM turn_journal_object_refs WHERE hash=?").run(sha(bytes)),
      );
      rmSync(join(stepped.objects, sha(bytes)));
      ledger.write(() =>
        stepped.db.query("DELETE FROM turn_journal_objects WHERE hash=?").run(sha(bytes)),
      );
    }
    ledger.write(() =>
      stepped.db.query("UPDATE turn_journal_allocation SET index_purge=2 WHERE id=1").run(),
    );
    expect(ledger.usage(), "STEPPED_JOURNAL_IS_ACCOUNTED").toBeGreaterThan(0);
    const accounted = (f: typeof purged) => {
      // A ledger's first write returns freed pages and starts from an empty WAL.
      const usage = f.ledger().usage();
      return {
        usage,
        allocation: f.db.query("SELECT * FROM turn_journal_allocation").all(),
        objects: f.db.query("SELECT * FROM turn_journal_objects ORDER BY hash").all(),
        pins: f.db.query("SELECT * FROM turn_journal_object_refs ORDER BY turn_id,hash").all(),
        changes: f.db.query("SELECT * FROM turn_journal_changes ORDER BY turn_id,sequence").all(),
        files: [...f.files()].sort(),
      };
    };
    expect(accounted(purged), "PURGE_ACCOUNTING_EQUALS_ROW_BY_ROW").toEqual(accounted(stepped));
    expect(
      purged.notes.every((bytes) => existsSync(join(purged.objects, sha(bytes)))),
      "PURGE_KEEPS_NOTE_BYTES",
    ).toBe(true);
  } finally {
    purged.close();
    stepped.close();
  }
});
