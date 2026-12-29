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

/** Counts statement executions that search the pins, and the plan each object delete runs under. */
function observeCollection(db: ReturnType<typeof createTestUiDb>) {
  const query = db.query.bind(db),
    deletePlans = new Set<string>();
  let pinReads = 0,
    deletes = 0;
  const observed = spyOn(db, "query").mockImplementation(((sql: string, ...args: unknown[]) => {
    const statement = Reflect.apply(query, db, [sql, ...args]);
    const deletesObject = /^\s*DELETE FROM turn_journal_objects\b/i.test(sql),
      readsPins = /^\s*SELECT\b/i.test(sql) && /\bturn_journal_object_refs\b/i.test(sql);
    if (!deletesObject && !readsPins) return statement;
    return new Proxy(statement, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...parameters: unknown[]) => {
          if (readsPins) pinReads++;
          if (deletesObject) {
            deletes++;
            // The plan depends on the connection's foreign-key setting now.
            const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
            for (const row of plan.all("") as { detail: string }[]) deletePlans.add(row.detail);
            plan.finalize();
          }
          return Reflect.apply(value, target, parameters);
        };
      },
    });
  }) as typeof db.query);
  return {
    pinReads: () => pinReads,
    deletes: () => deletes,
    scans: () => [...deletePlans].filter((detail) => detail.startsWith("SCAN")).sort(),
    restore: () => observed.mockRestore(),
  };
}
const present = (db: ReturnType<typeof createTestUiDb>, name: string) =>
  Boolean(db.query("SELECT 1 FROM journal.sqlite_schema WHERE name=?").get(name));

test("a purge without the pin hash index still never searches the pins per object (#4463)", () => {
  const f = legacyJournal(48);
  try {
    // Room for ordinary writes, but for no index: a near-cap journal.
    const store = f.store({ capBytes: f.ledger().usage() + 8_192 });
    expect(present(f.db, "turn_journal_object_refs_hash"), "NEAR_CAP_DECLINES_PIN_INDEX").toBe(
      false,
    );
    expect(store.purgeIndexVersions(), "DECLINED_INDEX_VERSIONS_STEP").toMatchObject({
      step: "versions",
      pins: 48,
    });
    const observed = observeCollection(f.db);
    try {
      expect(store.purgeIndexVersions(), "DECLINED_INDEX_COLLECTS").toMatchObject({
        step: "objects",
        objects: 48,
      });
    } finally {
      observed.restore();
    }
    expect(observed.deletes(), "OBSERVED_EVERY_OBJECT_DELETE").toBe(48);
    expect(observed.scans(), "OBJECT_DELETE_SCANS_NO_PINS").toEqual([]);
    expect(observed.pinReads(), "PINS_READ_ONCE_WITHOUT_INDEX").toBe(1);
    expect(f.db.query("PRAGMA foreign_keys").get(), "ENFORCEMENT_RESTORED").toEqual({
      foreign_keys: 1,
    });
    expect(present(f.db, "turn_journal_object_refs_hash"), "PURGE_RAN_WITHOUT_INDEX").toBe(false);
    expect(f.rows(), "DECLINED_INDEX_KEEPS_PINNED_OBJECTS").toBe(48);
  } finally {
    f.close();
  }
});

const PACK_INDEX = "turn_journal_code_receipts_pack";

test("deleting an unused object searches checkout receipts through their pack index (#4445)", () => {
  const f = legacyJournal(4);
  try {
    const store = f.store();
    expect(present(f.db, PACK_INDEX), "NO_RECEIPT_TABLE_NO_INDEX").toBe(false);
    expect(store.ensureCodeReceiptTables(), "RECEIPT_TABLES_ADMITTED").toBe(true);
    expect(present(f.db, PACK_INDEX), "RECEIPT_TABLES_BRING_THEIR_PACK_INDEX").toBe(true);
    // Voyage 0 keeps a checkout pack; voyage 1 expires and leaves its note unused.
    const pack = sha(f.notes[0]!),
      unused = sha(f.notes[1]!);
    store.statements([
      {
        sql: "INSERT INTO turn_journal_code_receipts VALUES ('voyage-0','projects/raft','{}',?)",
        params: [pack],
      },
      {
        sql: "UPDATE turn_journal_changes SET after_json=NULL WHERE turn_id='voyage-1' AND sequence=1",
      },
      { sql: "DELETE FROM turn_journal_object_refs WHERE hash=?", params: [unused] },
    ]);
    const observed = observeCollection(f.db);
    try {
      store.collectObjects();
    } finally {
      observed.restore();
    }
    expect(observed.deletes(), "UNUSED_OBJECT_DELETED").toBe(1);
    expect(observed.scans(), "OBJECT_DELETE_SCANS_NO_RECEIPTS").toEqual([]);
    expect(f.files().has(unused), "UNUSED_BYTES_REMOVED").toBe(false);
    expect(f.files().has(pack), "RECEIPT_PACK_KEPT").toBe(true);
  } finally {
    f.close();
  }
});

test("a near-cap journal keeps recording without the pack index and admits it later (#4445)", () => {
  const f = legacyJournal(4);
  try {
    // An earlier release created the receipt tables without this index.
    const ledger = f.ledger();
    expect(ledger.ensureCodeReceiptTables(), "EARLIER_RECEIPT_TABLES").toBe(true);
    const bounded = f.store({ capBytes: ledger.usage() + 8_192 });
    expect(present(f.db, PACK_INDEX), "NEAR_CAP_DECLINES_PACK_INDEX").toBe(false);
    expect(
      bounded.statements([
        {
          sql: "INSERT INTO turn_journal_code_receipts VALUES ('voyage-0','projects/raft','{}',?)",
          params: [sha(f.notes[0]!)],
        },
      ]),
      "NEAR_CAP_STILL_RECORDS_RECEIPTS",
    ).toEqual([1]);
    bounded.statements([
      {
        sql: "DELETE FROM turn_journal_object_refs WHERE hash=?",
        params: [sha(f.index[1]!)],
      },
    ]);
    bounded.collectObjects();
    expect(f.files().has(sha(f.index[1]!)), "NEAR_CAP_STILL_COLLECTS").toBe(false);
    bounded.close?.();
    f.store();
    expect(present(f.db, PACK_INDEX), "LATER_OPEN_ADMITS_PACK_INDEX").toBe(true);
  } finally {
    f.close();
  }
});
