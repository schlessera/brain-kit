/**
 * The record of what a local server made (#3138, #3140), and the clean-ups of
 * the inbox and of media effects that follow it. Two state directories on one
 * repository, Odysseus fixtures only. The uploads are in local-uploads.test.ts.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogRecord, Logger } from "@opentelemetry/api-logs";
import { ATTACHMENT_DIR, ATTACHMENT_UNBOUND_TTL_MS } from "@schlessera/brain-ui-sdk/protocol";

import { createApp } from "../src/app";
import { PlaceTaken } from "../src/attachments/http";
import { pruneSheets, publishInSet } from "../src/attachments/files";
import { reconcileAttachments, sweepAttachments } from "../src/attachments/sweep";
import { processStart } from "../src/brain/process-identity";
import { createUiDb } from "../src/db/client";
import { journalDatabasePath } from "../src/db/journal-database";
import { createPrincipal } from "../src/db/principals";
import { openSqliteWriter } from "../src/db/write-worker";
import { createDraftWrites } from "../src/drafts/writes";
import { createInboxAction } from "../src/inbox/actions";
import { createInboxCleanup } from "../src/inbox/cleanup";
import { createInboxIntake } from "../src/inbox/intake";
import { createInboxStore } from "../src/inbox/store";
import { createLocalOwnership } from "../src/local/ownership";
import { stageShareAt } from "../src/share/staging";
import { digestOf } from "./helpers/photo-set-fixture";
import { testServerConfig } from "./helpers/test-config";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

function directory() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-owned-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const brain = join(root, "ithaca");
  mkdirSync(join(brain, "projects"), { recursive: true });
  mkdirSync(join(root, "state"));
  Bun.spawnSync(["git", "init", "-q", brain]);
  return { root, brain, db: join(root, "state", "ui.db") };
}

/** A server's own records, opened as it opens them; `close` it before another process or copy. */
function open(path: string, options: Partial<Parameters<typeof createLocalOwnership>[2]> = {}) {
  const db = createUiDb(path),
    writer = openSqliteWriter(db);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await writer.close();
    db.close();
  };
  cleanups.push(close);
  return { db, writer, close, own: createLocalOwnership(db, writer, { dbPath: path, ...options }) };
}

/** Start a trusted local server on this state and let its boot pass end. */
async function boot(brain: string, db: string) {
  const app = await createApp({
    config: testServerConfig(
      { brain, db },
      { BRAIN_UI_MODE: "local", BRAIN_UI_LOCAL_TRUST: brain },
    ),
  });
  await app.close();
}

test("a record follows its file through a rename, and never a copy, a replacement or a copied state", async () => {
  const { root, brain, db } = directory(),
    first = open(db),
    path = join(brain, "sail.txt");
  writeFileSync(path, "white");
  expect(first.own.owns(path), "NOT_RECORDED").toBe(false);
  await first.own.claim(path);
  renameSync(path, join(brain, "mast.txt"));
  cpSync(join(brain, "mast.txt"), path);
  await first.close();

  const later = open(db).own;
  expect(later.owns(join(brain, "mast.txt")), "RENAMED_AFTER_RESTART").toBe(true);
  expect(later.owns(path), "COPIED_FILE").toBe(false);
  rmSync(join(brain, "mast.txt"));
  writeFileSync(join(brain, "mast.txt"), "black");
  expect(later.owns(join(brain, "mast.txt")), "REPLACED_FILE").toBe(false);

  // The same inode with another birth time is another file.
  const reused = open(db, { birthtime: (at) => (at === db ? 7n : 8n) }),
    again = open(db, { birthtime: (at) => (at === db ? 7n : 9n) });
  await reused.own.claim(path);
  expect(open(db, { birthtime: (at) => (at === db ? 7n : 8n) }).own.owns(path)).toBe(true);
  expect(again.own.owns(path), "REUSED_INODE").toBe(false);

  writeFileSync(join(brain, "oar.txt"), "ash");
  await later.claim(join(brain, "oar.txt"));
  cpSync(join(root, "state"), join(root, "copy"), { recursive: true });
  expect(open(join(root, "copy", "ui.db")).own.owns(join(brain, "oar.txt")), "COPIED_STATE").toBe(
    false,
  );
});

test("removing a directory leaves what isn't owned in it, and follows no link", async () => {
  const { root, brain, db } = directory(),
    { own } = open(db),
    hold = join(brain, "hold");
  mkdirSync(hold);
  await own.claim(hold);
  writeFileSync(join(hold, "ours.txt"), "ours");
  await own.claim(join(hold, "ours.txt"));
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside", "kept.txt"), "kept");
  symlinkSync(join(root, "outside"), join(hold, "link"));
  writeFileSync(join(hold, "theirs.txt"), "theirs");
  expect(await own.remove(hold)).toBe(false);
  expect(readdirSync(hold).sort()).toEqual(["link", "theirs.txt"]);
  expect(existsSync(join(root, "outside", "kept.txt"))).toBe(true);
  rmSync(join(hold, "link"));
  rmSync(join(hold, "theirs.txt"));
  expect(await own.remove(hold)).toBe(true);
  expect(existsSync(hold)).toBe(false);
  expect(await own.remove(hold), "ALREADY_GONE").toBe(true);
});

test("without birth times it clears up after itself, and owns nothing after a restart", async () => {
  const { brain, db } = directory(),
    none = { birthtime: () => 0n },
    first = open(db, none),
    path = join(brain, "sail.txt");
  writeFileSync(path, "white");
  await first.own.claim(path);
  expect(first.own.owns(path)).toBe(true);
  // A new file that got the same inode under another name isn't the one it made.
  renameSync(path, join(brain, "mast.txt"));
  expect(first.own.owns(join(brain, "mast.txt")), "INODE_ALONE").toBe(false);
  renameSync(join(brain, "mast.txt"), path);
  await first.close();
  const later = open(db, none).own;
  expect(later.owns(path), "AFTER_RESTART").toBe(false);
  expect(await later.remove(path)).toBe(false);
  expect(existsSync(path)).toBe(true);
});

test("a photo never replaces a file it can't show it made", async () => {
  const { brain, db } = directory(),
    { own } = open(db),
    set = crypto.randomUUID(),
    received = join(brain, "received"),
    target = join(brain, set, "photo-001.jpg");
  const receive = async (body: string) => {
    rmSync(received, { force: true });
    writeFileSync(received, body);
    await own.claim(received);
  };
  mkdirSync(join(brain, set));
  writeFileSync(target, "another server's");
  await receive("ours");
  const refused = await publishInSet(brain, set, "photo-001.jpg", received, own).then(
    () => null,
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(PlaceTaken);
  expect(readFileSync(target, "utf8"), "ANOTHERS_KEPT").toBe("another server's");
  rmSync(target);
  await publishInSet(brain, set, "photo-001.jpg", received, own);
  expect(existsSync(received)).toBe(false);
  await receive("ours again");
  await publishInSet(brain, set, "photo-001.jpg", received, own);
  expect(readFileSync(target, "utf8"), "OWN_REPLACED").toBe("ours again");
});

test("a contact sheet another running server just put in a set is left to it", async () => {
  const { brain, db } = directory(),
    { own, db: rows } = open(db),
    set = crypto.randomUUID(),
    sheet = join(brain, set, "sheet-001.jpg");
  mkdirSync(join(brain, set));
  await own.claim(join(brain, set));
  writeFileSync(sheet, "sheet");
  const other = Bun.spawn(["sleep", "600"]);
  cleanups.push(() => other.kill("SIGKILL"));
  const [, table] = own.instanceId.split(":") as [string, string],
    { ino, birthtimeNs } = lstatSync(sheet, { bigint: true });
  const writable = new Database(db);
  writable.run(
    "INSERT INTO local_owned_files (origin, identity, maker) SELECT origin, ?, ? FROM local_owned_files",
    [`${ino}:${birthtimeNs}`, `local:${table}:${other.pid}:${processStart(other.pid)}:x`],
  );
  writable.close();
  expect(rows.query("SELECT COUNT(*) AS n FROM local_owned_files").get()).toEqual({ n: 2 });
  await pruneSheets(brain, set, [], own);
  expect(existsSync(sheet), "RUNNING_SERVERS_SHEET").toBe(true);
  other.kill("SIGKILL");
  await other.exited;
  await pruneSheets(brain, set, [], own);
  expect(existsSync(sheet), "DEAD_SERVERS_SHEET").toBe(false);
});

test("the periodic sweep removes a deleted photo only when this state made it and no running server works on it (#6619)", async () => {
  const { brain, db } = directory(),
    { errors, log: records } = reports(),
    { own } = open(db, { log: records }),
    [set, bare] = [crypto.randomUUID(), crypto.randomUUID()],
    dir = (id: string) => join(brain, ATTACHMENT_DIR, id),
    photo = (number: number, id = set) => join(dir(id), `photo-00${number}.jpg`);
  for (const id of [set, bare]) mkdirSync(dir(id), { recursive: true });
  for (const path of [1, 2, 3, 4, 5].map((number) => photo(number)).concat(photo(1, bare)))
    writeFileSync(path, "photo");
  // This server made photos 1 and 5. Photo 2's record is damaged, another server made 3, and 4 has no record.
  for (const path of [dir(set), dir(bare), photo(1), photo(5), photo(1, bare)])
    await own.claim(path);
  const other = Bun.spawn(["sleep", "600"]);
  cleanups.push(() => other.kill("SIGKILL"));
  const [, table] = own.instanceId.split(":") as [string, string],
    writable = new Database(db);
  for (const [path, maker] of [
    [photo(2), Buffer.from(own.instanceId)],
    [photo(3), `local:${table}:${other.pid}:${processStart(other.pid)}:x`],
  ] as const) {
    const { ino, birthtimeNs } = lstatSync(path, { bigint: true });
    writable.run("INSERT INTO local_owned_files (origin, identity, maker) VALUES (?, ?, ?)", [
      own.origin,
      `${ino}:${birthtimeNs}`,
      maker,
    ]);
  }
  writable.close();
  const store = {
    sweepMark: () => [],
    attachmentInventory: () =>
      [set, bare].map((fileId) => ({ fileId, kind: "photo-set", state: "stored" })),
    photos: () => [1, 2, 3, 4, 5].map((number) => ({ number, deleted: number < 5 })),
  } as unknown as Parameters<typeof sweepAttachments>[1];
  const { errors: failures, log } = reports();
  const left = async () => {
    await sweepAttachments(brain, store, log, own);
    return readdirSync(dir(set)).sort();
  };
  const kept = ["photo-002.jpg", "photo-004.jpg", "photo-005.jpg"];
  expect(await left(), "RUNNING_SERVERS_PHOTO").toEqual([...kept, "photo-003.jpg"].sort());
  expect(readdirSync(dir(bare)), "SWEEP_KEEPS_THE_DIRECTORY").toEqual([]);
  other.kill("SIGKILL");
  await other.exited;
  expect(await left(), "DEAD_SERVERS_PHOTO").toEqual(kept);
  expect(failures).toEqual([]);
  expect(errors, "REPORTED_ONCE").toEqual([
    'The local owned file row\'s column "maker" must be text, but it is a blob.',
  ]);
});

test("space reserved by a process that is gone is given back, and one that can't be told waits an hour", async () => {
  const { db } = directory(),
    now = 10_000_000_000,
    { own, db: rows } = open(db, { now: () => now });
  const [, table] = own.instanceId.split(":") as [string, string],
    [bootId, namespace] = table.split("/") as [string, string];
  const gone = Bun.spawnSync(["true"]).pid;
  const held: Record<string, [instance: string, age: number]> = {
    "this process": [own.instanceId, ATTACHMENT_UNBOUND_TTL_MS * 9],
    "a dead process": [`local:${table}:${gone}:1:x`, 0],
    "an earlier boot": [`local:another-boot/${namespace}:1:1:x`, 0],
    "another namespace": [`local:${bootId}/1:1:1:x`, ATTACHMENT_UNBOUND_TTL_MS - 1],
    "another namespace, old": [`local:${bootId}/2:1:1:x`, ATTACHMENT_UNBOUND_TTL_MS],
    "a hosted server": ["0d1c4b6e-7f1a-4c0b-9c55-3f1f6a1f0001", 0],
  };
  const writable = new Database(db);
  for (const [name, [instance, age]] of Object.entries(held))
    writable.run(
      "INSERT INTO attachment_reservations (reservation_id, bytes, instance_id, draft_id, created_at) VALUES (?, 1, ?, 'draft-ithaca', ?)",
      [name, instance, now - age],
    );
  writable.close();
  await own.dropDeadReservations();
  expect(
    rows.query("SELECT reservation_id AS name FROM attachment_reservations ORDER BY rowid").all(),
  ).toEqual([{ name: "this process" }, { name: "another namespace" }, { name: "a hosted server" }]);
});

/** The errors a reader reported, and the log it reports them to. */
function reports() {
  const errors: string[] = [];
  const log = {
    emit: (record: LogRecord) => void errors.push(String(record.attributes?.error)),
  } as unknown as Logger;
  return { errors, log };
}

test("a file whose record is damaged stays; the others this state made still go (#1369)", async () => {
  const { brain, db } = directory(),
    hold = join(brain, "hold"),
    files = ["oar.txt", "rope.txt", "sail.txt"].map((name) => join(hold, name)),
    rope = files[1]!,
    first = open(db);
  mkdirSync(hold);
  for (const path of files) writeFileSync(path, "ours");
  for (const path of [hold, ...files]) await first.own.claim(path);
  await first.close();
  const { ino, birthtimeNs } = lstatSync(rope, { bigint: true }),
    writable = new Database(db);
  expect(
    writable.run("UPDATE local_owned_files SET maker = CAST(maker AS BLOB) WHERE identity = ?", [
      `${ino}:${birthtimeNs}`,
    ]).changes,
    "ONE_RECORD_DAMAGED",
  ).toBe(1);
  writable.close();

  // The next start, so that no record of this process stands in for the stored one.
  const { errors, log } = reports(),
    { own } = open(db, { log });
  expect(files.map(own.owns), "DAMAGED_IS_NOT_OWNED").toEqual([true, false, true]);
  expect(own.settled(rope), "DAMAGED_IS_NOT_SETTLED").toBe(false);
  expect(await own.remove(rope), "DAMAGED_IS_NOT_REMOVED").toBe(false);
  expect(await own.remove(hold), "DIRECTORY_KEPT_WITH_IT").toBe(false);
  expect(readdirSync(hold), "OTHERS_REMOVED").toEqual(["rope.txt"]);
  expect(readFileSync(rope, "utf8")).toBe("ours");
  expect(errors, "REPORTED_ONCE").toEqual([
    'The local owned file row\'s column "maker" must be text, but it is a blob.',
  ]);
});

test("a reservation whose holder is damaged keeps its space; a dead process's still goes (#1369)", async () => {
  const { db } = directory(),
    { errors, log } = reports(),
    { own, db: rows } = open(db, { log });
  const [, table] = own.instanceId.split(":") as [string, string],
    dead = `local:${table}:${Bun.spawnSync(["true"]).pid}:1:x`;
  const writable = new Database(db);
  // The damaged one is read first, so the pass has to go on after it.
  for (const [name, holder] of [
    ["damaged", Buffer.from(dead)],
    ["a dead process", dead],
    ["this process", own.instanceId],
  ] as const)
    writable.run(
      "INSERT INTO attachment_reservations (reservation_id, bytes, instance_id, draft_id, created_at) VALUES (?, 1, ?, 'draft-ithaca', 0)",
      [name, holder],
    );
  writable.close();
  await own.dropDeadReservations();
  expect(
    rows.query("SELECT reservation_id AS name FROM attachment_reservations ORDER BY rowid").all(),
    "DAMAGED_HOLDER_KEEPS_ITS_SPACE",
  ).toEqual([{ name: "damaged" }, { name: "this process" }]);
  expect(errors, "REPORTED").toEqual([
    'The attachment reservation holder row\'s column "id" must be text, but it is a blob.',
  ]);
});

test("a local boot corrects the pool's total and keeps the space another server reserved (#6886)", async () => {
  const { brain, db } = directory(),
    { own, db: rows, writer } = open(db),
    logged: LogRecord[] = [],
    log = { emit: (record: LogRecord) => void logged.push(record) } as unknown as Logger,
    store = createDraftWrites(rows, {}, writer, log);
  const writable = new Database(db);
  for (const [name, instance] of [
    ["a hosted server", "0d1c4b6e-7f1a-4c0b-9c55-3f1f6a1f0001"],
    ["an earlier boot", "local:another-boot/1:1:1:x"],
  ] as const)
    writable.run(
      "INSERT INTO attachment_reservations (reservation_id, bytes, instance_id, draft_id, created_at) VALUES (?, 1, ?, 'draft-ithaca', ?)",
      [name, instance, Date.now()],
    );
  writable.run("UPDATE attachment_pool SET bytes = 620");
  writable.close();

  // The second boot pass finds nothing left to correct.
  for (let pass = 0; pass < 2; pass++)
    await reconcileAttachments(brain, store, own.instanceId, log, own);
  expect(
    rows.query("SELECT reservation_id AS name FROM attachment_reservations").all(),
    "ANOTHER_SERVERS_SPACE_STAYS",
  ).toEqual([{ name: "a hosted server" }]);
  expect(rows.query("SELECT bytes FROM attachment_pool").all(), "TOTAL_IS_CORRECTED").toEqual([
    { bytes: 0 },
  ]);
  expect(
    logged.map(({ attributes }) => [
      attributes?.["attachment_pool.call_site"],
      attributes?.["attachment_pool.stored_bytes"],
      attributes?.["attachment_pool.actual_bytes"],
    ]),
    "REPORTED_ONCE_AS_STARTUP",
  ).toEqual([["startup", 620, 0]]);
});

test("an arrival is removed by the state that staged it, never by a copy", async () => {
  const { root, brain, db } = directory(),
    inbox = join(brain, ".brain-ui/inbox"),
    first = open(db);
  const principal = createPrincipal(first.db, {
    authMethod: "password",
    label: "Odysseus phone",
    ttlSeconds: 3600,
  });
  const intake = createInboxIntake(first.db, brain, undefined, first.own);
  const stage = async (text: string) =>
    intake.cli({ text, files: [new File([text], "list.txt")] }, `key-${text}`, principal);
  const finished = await stage("sails"),
    waiting = await stage("rope");
  await intake.close();
  // One arrival its intake gave up on, and one whose thread is over.
  const abandoned = crypto.randomUUID();
  await stageShareAt(
    brain,
    { text: "oars", files: [new File(["oars"], "list.txt")] },
    abandoned,
    undefined,
    "cli",
    undefined,
    undefined,
    undefined,
    first.own,
  );
  first.db.run(
    "INSERT INTO inbox_intake_receipts (staging_id, source, principal_id, dedup_key, content_hash, created_at, reconcile_after, state) VALUES (?, 'cli', ?, 'cli:oars', 'oars', 1, 1, 'preparing')",
    [abandoned, principal.id],
  );
  const at = Date.now(),
    id = "cleanup-sails";
  first.db.run(
    "UPDATE inbox_items SET status = 'done', data_json = json_set(data_json, '$.status', 'done') WHERE thread_id = ?",
    [finished.threadId],
  );
  createInboxStore(first.db).commit([
    {
      kind: "item",
      item: {
        id,
        dedupKey: id,
        threadId: finished.threadId,
        queue: "queue",
        type: "cleanup_pending",
        status: "ready",
        attempts: 0,
        maxAttempts: 3,
        version: 1,
        createdAt: at,
        updatedAt: at,
        expiresAt: Number.MAX_SAFE_INTEGER,
        payload: { stagingId: finished.result.id },
      },
    },
  ]);
  await first.close();
  cpSync(join(root, "state"), join(root, "copy"), { recursive: true });
  const all = [abandoned, finished.result.id, waiting.result.id].sort();
  expect(readdirSync(inbox).sort()).toEqual(all);

  await boot(brain, join(root, "copy", "ui.db"));
  expect(readdirSync(inbox).sort(), "COPY_KEEPS_ARRIVALS").toEqual(all);
  const copy = new Database(join(root, "copy", "ui.db"), { readonly: true });
  // The abandoned one is no longer owed; the other is not called cleaned.
  expect(
    copy.query("SELECT COUNT(*) AS n FROM inbox_intake_receipts WHERE state != 'committed'").get(),
  ).toEqual({ n: 0 });
  expect(
    copy.query("SELECT status, attempts FROM inbox_items WHERE id = ?").get(id),
    "COPY_CLAIMS_NO_CLEANUP",
  ).toEqual({ status: "ready", attempts: 1 });
  copy.close();

  writeFileSync(join(inbox, abandoned, "agent-note.md"), "An agent's own.\n");
  await boot(brain, db);
  expect(readdirSync(inbox).sort(), "OWN_ARRIVALS_REMOVED").toEqual(
    [abandoned, waiting.result.id].sort(),
  );
  expect(readdirSync(join(inbox, abandoned)), "NOTE_KEPT").toEqual(["agent-note.md"]);
}, 60_000);

test("a damaged record keeps its arrival; the others go if this state made them (#1369)", async () => {
  const { brain, db } = directory(),
    { db: records, own } = open(db);
  const logged: string[] = [];
  const log = {
    emit: (record: LogRecord) =>
      void logged.push(String(record.attributes?.error ?? record.attributes?.["staging.id"])),
  } as unknown as Logger;
  const principal = createPrincipal(records, {
    authMethod: "password",
    label: "Odysseus phone",
    ttlSeconds: 3600,
  });
  const stage = async (text: string, maker?: typeof own) => {
    const id = crypto.randomUUID();
    const files = [new File([text], "list.txt")];
    const none = undefined;
    await stageShareAt(brain, { text, files }, id, none, "cli", none, none, none, maker);
    return id;
  };
  const staged = () => readdirSync(join(brain, ".brain-ui/inbox")).sort();

  // Receipts: one whole, one for an arrival somebody else made, one unreadable.
  const oars = await stage("oars", own),
    strange = await stage("amphora"),
    rope = await stage("rope", own);
  records.exec("PRAGMA ignore_check_constraints = ON; PRAGMA foreign_keys = OFF");
  for (const id of [Buffer.from(rope), strange, oars])
    records.run(
      "INSERT INTO inbox_intake_receipts (staging_id, source, principal_id, dedup_key, content_hash, created_at, reconcile_after, state) VALUES (?, 'cli', ?, ?, 'hash', 1, 1, 'preparing')",
      [id, principal.id, String(id)],
    );
  const intake = createInboxIntake(records, brain, log, own);
  await intake.reconcile();
  await intake.close();
  expect(staged(), "RECEIPTS").toEqual([strange, rope].sort());
  expect(logged.splice(0).sort(), "BOTH_REASONS_LOGGED").toEqual(
    [
      strange,
      'The intake receipt row\'s column "staging_id" must be text, but it is a blob.',
    ].sort(),
  );

  // Cleanup items: the same three cases.
  const sails = await stage("sails", own);
  const store = createInboxStore(records);
  for (const id of [rope, strange, sails]) {
    store.ingest({
      threadId: id,
      itemId: `work-${id}`,
      dedupKey: `work-${id}`,
      stagingId: id,
      source: "share",
      stakes: 1,
      expiresAt: Number.MAX_SAFE_INTEGER,
    });
    // Its work is over, so only the clean-up is left.
    records.run(
      "UPDATE inbox_items SET status = 'done', data_json = json_set(data_json, '$.status', 'done') WHERE thread_id = ?",
      [id],
    );
    store.commit([
      {
        kind: "item",
        item: {
          id: `cleanup-${id}`,
          dedupKey: `cleanup-${id}`,
          threadId: id,
          queue: "queue",
          type: "cleanup_pending",
          status: "ready",
          attempts: 0,
          maxAttempts: 3,
          version: 1,
          createdAt: 1,
          updatedAt: 1,
          expiresAt: Number.MAX_SAFE_INTEGER,
          payload: { stagingId: id },
        },
      },
    ]);
  }
  records.run("UPDATE inbox_items SET dedup_key = ? WHERE id = ?", [
    Buffer.from("k"),
    `cleanup-${rope}`,
  ]);
  const cleanup = createInboxCleanup(records, brain, { log, own });
  expect(await cleanup.sweep(), "ONE_CLEANED").toBe(1);
  await cleanup.close();
  expect(staged(), "ITEMS").toEqual([strange, rope].sort());
  expect(logged, "DAMAGED_ITEM_LOGGED").toEqual([
    'The inbox item row\'s column "dedup_key" must be text, but it is a blob.',
  ]);
});

test("a local boot undoes no media effect that the records name", async () => {
  const { brain, db } = directory(),
    body = "the lyre of Demodocus",
    file = join(brain, "projects/lyre.txt");
  mkdirSync(join(brain, "node_modules/.bin"), { recursive: true });
  writeFileSync(join(brain, "node_modules/.bin/brain"), "#!/bin/sh\necho '{\"entries\":[]}'\n", {
    mode: 0o755,
  });
  await boot(brain, db);
  writeFileSync(file, body);
  const plan = {
    action: "move",
    premiseDigest: "a".repeat(64),
    destination: "projects/lyre.txt",
    files: [
      {
        path: "projects/lyre.txt",
        role: "destination",
        before: null,
        after: digestOf(body),
        bytes: body.length,
      },
    ],
    captureBytes: 0,
    links: { state: "unlinked", conversations: 0 },
    references: { complete: true, count: 0 },
    rewrites: [],
    blockers: [],
    configDiff: null,
    refusals: [],
    copy: null,
    resultClass: "TRACK",
  };
  const journal = new Database(journalDatabasePath(db));
  journal.run(
    "INSERT INTO turn_journal_media_operations (id,principal_id,finding_id,fingerprint,action,source_id,journal_turn_id,state,pid,pid_start,requested_at,plan,versions,receipt) VALUES ('operation-ithaca-1','p','f','f','move',NULL,'media_operation-ithaca-1','applying',?,'1',1,?,'{}','{}')",
    [Bun.spawnSync(["true"]).pid, JSON.stringify(plan)],
  );
  journal.close();
  // The review step the effect belongs to, started and never finished.
  const effect = {
      kind: "hygiene" as const,
      operation: "media-move" as const,
      findingId: "f",
      fingerprint: "0123456789ab",
    },
    at = Date.now(),
    ui = open(db);
  createInboxStore(ui.db).openReviewThread("hygiene-review");
  createInboxAction(
    ui.db,
    {
      id: "hygiene-lyre",
      dedupKey: "hygiene-lyre",
      threadId: "hygiene-review",
      queue: "actions",
      type: "choose",
      status: "pending",
      version: 1,
      createdAt: at,
      updatedAt: at,
      expiresAt: Number.MAX_SAFE_INTEGER,
      payload: { title: "Move the lyre", detail: "projects/lyre.txt" },
      hygiene: {
        findingId: "f",
        fingerprint: "0123456789ab",
        finding: { path: "projects/lyre.txt" },
      },
      options: [{ id: "move", label: "Move it", effect }],
    },
    [],
    { now: at, hygiene: true },
  );
  ui.db.run(
    "INSERT INTO hygiene_effect_attempts (id, item_id, principal_id, request_json, effect_json, status) VALUES ('attempt', 'hygiene-lyre', 'p', '{}', ?, 'started')",
    [JSON.stringify(effect)],
  );
  await ui.close();
  await boot(brain, db);
  expect(existsSync(file), "MEDIA_FILE_KEPT").toBe(true);
}, 60_000);
