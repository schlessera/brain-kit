/**
 * A draft save's or draft undo's reservation of its draft (#5604 item 72), between two running hosts over one UI
 * database, each on its own connection: the reservation is taken in one transaction with the last send-lock check,
 * and a send card on either host does not take the draft while it is live. Migration 120 also keeps each host's
 * latest policy observation apart from the chats it was seen in.
 *
 * Keyless and offline.
 */
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client.js";
import { createGoogleHostLease } from "../src/google/host-lease.js";
import {
  GOOGLE_DRAFT_MUTATION_TTL_MS,
  createGoogleStateWrites,
  type GoogleSendLock,
} from "../src/google/state-writes.js";
import { expectRejection } from "./helpers/expect-rejection.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

const ACCOUNT = "odysseus@example.com";
const DRAFT = "r100",
  OTHER_DRAFT = "r200";

/** One UI database file, and a connection to it for each running host: Ithaca's and Aeaea's, each with its lease. */
async function twoHosts() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-draft-reservations-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "ui.db");
  const ithacaDb = createUiDb(path);
  cleanup.push(() => ithacaDb.close());
  for (const id of ["ithaca", "aeaea"])
    ithacaDb.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES (?,1,1)").run(id);
  const aeaeaDb = createUiDb(path);
  cleanup.push(() => aeaeaDb.close());
  aeaeaDb.exec("PRAGMA busy_timeout=5000");
  ithacaDb.exec("PRAGMA busy_timeout=5000");
  await createGoogleHostLease(ithacaDb, "ithaca-epoch").acquire(Date.now());
  await createGoogleHostLease(aeaeaDb, "aeaea-epoch").acquire(Date.now());
  return {
    ithacaDb,
    aeaeaDb,
    ithaca: createGoogleStateWrites(ithacaDb, undefined, "ithaca-epoch"),
    aeaea: createGoogleStateWrites(aeaeaDb, undefined, "aeaea-epoch"),
  };
}
/** A send card's lock on `draftId` in Aeaea's chat, as its write path takes it. */
const aeaeaCard = (draftId: string, cardId = "card-aeaea"): GoogleSendLock => {
  const now = Date.now();
  return {
    sessionId: "aeaea",
    cardId,
    turnId: "turn-aeaea",
    principalId: "odysseus",
    brainId: "brain",
    account: ACCOUNT,
    draftId,
    hostEpoch: "aeaea-epoch",
    createdAt: now,
    expiresAt: now + 60 * 60_000,
  };
};
const reservations = (db: Database) =>
  db
    .query(
      "SELECT reservation_id, draft_id, host_epoch FROM google_draft_mutations ORDER BY reservation_id",
    )
    .all();

test("a draft save's reservation on one host holds its draft against another running host's send card until the save ends it, and a card's lock refuses the reservation (#5604 item 72)", async () => {
  const { ithaca, aeaea, ithacaDb } = await twoHosts();
  expect(
    await ithaca.reserveDraftMutation("call-ithaca", "brain", ACCOUNT, DRAFT),
    "DRAFT_RESERVED",
  ).toBe("reserved");
  expect(reservations(ithacaDb), "DRAFT_RESERVATION_NAMES_ITS_HOST").toEqual([
    { reservation_id: "call-ithaca", draft_id: DRAFT, host_epoch: "ithaca-epoch" },
  ]);
  // Another running host's send card, while the save's request may be on its way: refused, and no lock is kept.
  expect(await aeaea.acquireSendLock(aeaeaCard(DRAFT)), "SEND_CARD_HELD_OFF_BY_RESERVATION").toBe(
    "draft_locked",
  );
  expect(
    ithacaDb.query("SELECT COUNT(*) AS n FROM google_send_locks").get(),
    "HELD_OFF_CARD_KEEPS_NO_LOCK",
  ).toEqual({ n: 0 });
  // Another draft is not held.
  expect(
    await aeaea.acquireSendLock(aeaeaCard(OTHER_DRAFT, "card-other")),
    "OTHER_DRAFT_FREE",
  ).toBe("acquired");
  await ithaca.releaseDraftMutation("call-ithaca");
  await ithaca.releaseDraftMutation("call-ithaca");
  expect(reservations(ithacaDb), "RESERVATION_ENDED").toEqual([]);
  expect(await aeaea.acquireSendLock(aeaeaCard(DRAFT)), "SEND_CARD_AFTER_RESERVATION_ENDS").toBe(
    "acquired",
  );
  // The card holds the draft now: the next save's or undo's reservation is its last lock check, and refuses.
  expect(
    await ithaca.reserveDraftMutation("call-ithaca-2", "brain", ACCOUNT, DRAFT),
    "RESERVATION_REFUSED_UNDER_CARD_LOCK",
  ).toBe("draft_locked");
  expect(reservations(ithacaDb), "REFUSED_RESERVATION_NOT_KEPT").toEqual([]);
});

test("a draft reservation holds nothing once it expires or its host's lease lapsed, one naming no host holds until it expires, and host start clears the lapsed ones (#5604 item 72)", async () => {
  const { ithaca, aeaea, ithacaDb, aeaeaDb } = await twoHosts();
  const past = Date.now() - 1_000;
  // Expired: its call never ended it.
  await ithaca.reserveDraftMutation("call-expired", "brain", ACCOUNT, DRAFT);
  ithacaDb
    .query(
      "UPDATE google_draft_mutations SET created_at=?, expires_at=? WHERE reservation_id='call-expired'",
    )
    .run(past - GOOGLE_DRAFT_MUTATION_TTL_MS, past);
  expect(
    await aeaea.acquireSendLock(aeaeaCard(DRAFT, "card-1")),
    "EXPIRED_RESERVATION_HOLDS_NOTHING",
  ).toBe("acquired");
  // A stopped host's: its lease lapsed.
  await ithaca.reserveDraftMutation("call-stopped", "brain", ACCOUNT, OTHER_DRAFT);
  ithacaDb
    .query("UPDATE google_host_leases SET expires_at=? WHERE host_epoch='ithaca-epoch'")
    .run(past);
  expect(
    await aeaea.acquireSendLock(aeaeaCard(OTHER_DRAFT, "card-2")),
    "LAPSED_HOST_RESERVATION_HOLDS_NOTHING",
  ).toBe("acquired");
  // A host that names none cannot be told from a stopped one: its reservation holds until it expires.
  const unnamed = createGoogleStateWrites(ithacaDb);
  expect(
    await unnamed.reserveDraftMutation("call-unnamed", "brain", ACCOUNT, "r300"),
    "UNNAMED_HOST_RESERVED",
  ).toBe("reserved");
  expect(
    await aeaea.acquireSendLock(aeaeaCard("r300", "card-3")),
    "NO_HOST_RESERVATION_HOLDS_UNTIL_EXPIRY",
  ).toBe("draft_locked");
  // Aeaea's own live reservation stays through a host start; the expired and the stopped host's go.
  await aeaea.reserveDraftMutation("call-aeaea", "brain", ACCOUNT, "r400");
  await aeaea.clearSendLocksAtHostStart(Date.now());
  expect(reservations(aeaeaDb), "HOST_START_CLEARS_LAPSED_RESERVATIONS").toEqual([
    { reservation_id: "call-aeaea", draft_id: "r400", host_epoch: "aeaea-epoch" },
    { reservation_id: "call-unnamed", draft_id: "r300", host_epoch: null },
  ]);
});

test("a draft reservation store that cannot be written refuses the reservation, and one that cannot be read refuses a send card's lock (#5604 item 72)", async () => {
  const { ithaca, aeaea, ithacaDb } = await twoHosts();
  ithacaDb.exec("ALTER TABLE google_draft_mutations RENAME TO google_draft_mutations_away");
  await expectRejection(
    ithaca.reserveDraftMutation("call-ithaca", "brain", ACCOUNT, DRAFT),
    "google_draft_mutations",
    "RESERVATION_UNWRITABLE_REJECTS",
  );
  await expectRejection(
    aeaea.acquireSendLock(aeaeaCard(DRAFT)),
    "google_draft_mutations",
    "SEND_LOCK_UNREADABLE_RESERVATIONS_REJECTS",
  );
  ithacaDb.exec("ALTER TABLE google_draft_mutations_away RENAME TO google_draft_mutations");
  expect(
    ithacaDb.query("SELECT COUNT(*) AS n FROM google_send_locks").get(),
    "UNREADABLE_RESERVATIONS_KEEP_NO_LOCK",
  ).toEqual({ n: 0 });
  // The store back, a reservation and a card go through again.
  expect(await ithaca.reserveDraftMutation("call-ithaca", "brain", ACCOUNT, DRAFT)).toBe(
    "reserved",
  );
});

/** 119's allowance policy trigger exactly as 119 creates it, ending in its semicolon. */
function policyTriggerOf119(): string {
  const text = readFileSync(
    join(import.meta.dir, "../migrations/119_google_allowance_policy_hosts.sql"),
    "utf8",
  );
  return /CREATE TRIGGER google_allowances_policy_change[\s\S]*?END;/.exec(text)![0];
}
const MIGRATION = "120_google_draft_reservations_policy_observations.sql";
const P = "a".repeat(64),
  Q = "b".repeat(64),
  R = "c".repeat(64),
  S = "d".repeat(64);

test("a database that ran 119 upgrades through 120 with each host's last policy hash as its observation, which outlives the chats it was seen in (#5604 item 72)", () => {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-policy-observations-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  // The database as it stood after 119: no reservations, no observations, 119's trigger, no receipt for 120.
  const before = createUiDb(path);
  before.exec(`DROP TRIGGER google_allowances_policy_change;
    DROP TABLE google_policy_observations; DROP TABLE google_draft_mutations;
    ${policyTriggerOf119()}`);
  before.query("DELETE FROM _migrations WHERE filename=?").run(MIGRATION);
  // Ithaca saw P then Q, and then a turn that recorded no policy; Aeaea saw P; an older binary's turn names no host.
  before.exec(`INSERT INTO sessions(id,created_at,last_active_at) VALUES ('ithaca',1,1);
    INSERT INTO safety_collections(id,turn_id,session_id,backend_id,started_at,start_revision,policy_hash,host_epoch)
      VALUES ('loom','turn-loom',NULL,'claude',1,'1','${P}','ithaca-epoch'),
        ('bow','turn-bow',NULL,'claude',2,'2','${Q}','ithaca-epoch'),
        ('raft','turn-raft',NULL,'claude',3,'3','${P}','aeaea-epoch'),
        ('oar','turn-oar',NULL,'claude',4,'4',NULL,'ithaca-epoch'),
        ('sail','turn-sail',NULL,'claude',5,'5','${R}',NULL);
    INSERT INTO google_session_allowances VALUES
      ('ithaca','odysseus','brain','${ACCOUNT}','gmail.modify','archive','aeaea-epoch','${P}','card-p',1,86400001,100),
      ('ithaca','odysseus','brain','${ACCOUNT}','gmail.modify','label:STARRED','ithaca-epoch','${Q}','card-q',1,86400001,100);`);
  const collections = (db: Database) =>
    db.query("SELECT id, policy_hash, host_epoch FROM safety_collections ORDER BY rowid").all();
  const allowances = (db: Database) =>
    db
      .query(
        "SELECT entity, host_epoch, policy_hash FROM google_session_allowances ORDER BY entity",
      )
      .all();
  const old = { collections: collections(before), allowances: allowances(before) };
  before.close();

  const after = createUiDb(path);
  cleanup.push(() => after.close());
  expect(
    after.query("SELECT COUNT(*) AS n FROM _migrations WHERE filename=?").get(MIGRATION),
    "MIGRATION_120_APPLIED",
  ).toEqual({ n: 1 });
  expect(collections(after), "MIGRATION_120_COLLECTIONS_KEPT").toEqual(old.collections);
  expect(allowances(after), "MIGRATION_120_ALLOWANCES_KEPT").toEqual(old.allowances);
  const observations = () =>
    after
      .query("SELECT host_epoch, policy_hash FROM google_policy_observations ORDER BY host_epoch")
      .all();
  expect(observations(), "MIGRATION_120_SEEDS_EACH_HOSTS_LAST").toEqual([
    { host_epoch: "aeaea-epoch", policy_hash: P },
    { host_epoch: "ithaca-epoch", policy_hash: Q },
  ]);
  expect(
    [
      reservations(after),
      after
        .query(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='google_draft_mutations' AND sql IS NOT NULL",
        )
        .all(),
    ],
    "MIGRATION_120_RESERVATIONS_TABLE",
  ).toEqual([[], [{ name: "google_draft_mutations_draft" }]]);
  // A chat's deletion takes Ithaca's collections; its next turn under P is still a change from the Q it saw last.
  after.exec("DELETE FROM safety_collections WHERE host_epoch='ithaca-epoch'");
  const turn = (id: string, hash: string, host: string | null) => {
    after
      .query(
        "INSERT INTO safety_collections(id,turn_id,session_id,backend_id,started_at,start_revision,host_epoch) VALUES (?,?,NULL,'claude',9,'9',?)",
      )
      .run(id, `turn-${id}`, host);
    after.query("UPDATE safety_collections SET policy_hash=? WHERE id=?").run(hash, id);
  };
  turn("mast", P, "ithaca-epoch");
  expect(allowances(after), "MIGRATION_120_BASELINE_OUTLIVES_COLLECTIONS").toEqual([
    { entity: "archive", host_epoch: "aeaea-epoch", policy_hash: P },
  ]);
  // A host's first observation compares with every other host's last, a seeded one included: on the policy they all
  // saw last it is no change, and it becomes its row.
  turn("keel", P, "circe-epoch");
  expect(allowances(after), "MIGRATION_120_FIRST_LOOK_SAME_POLICY_VOIDS_NOTHING").toHaveLength(1);
  expect(observations(), "MIGRATION_120_ROW_FOLLOWS_EACH_HOST").toEqual([
    { host_epoch: "aeaea-epoch", policy_hash: P },
    { host_epoch: "circe-epoch", policy_hash: P },
    { host_epoch: "ithaca-epoch", policy_hash: P },
  ]);
  // A collection that names no host compares with every allowance, as 112 did, and is no host's observation.
  turn("tiller", S, null);
  expect(allowances(after), "MIGRATION_120_NO_HOST_KEEPS_112").toEqual([]);
  expect(observations(), "MIGRATION_120_NO_HOST_NO_ROW").toHaveLength(3);
  // A new host's first observation under another policy than the others saw last is a change: it voids.
  after.exec(`INSERT INTO google_session_allowances VALUES
    ('ithaca','odysseus','brain','${ACCOUNT}','gmail.modify','archive','aeaea-epoch','${P}','card-p-again',1,86400001,100)`);
  turn("rudder", R, "calypso-epoch");
  expect(allowances(after), "MIGRATION_120_FIRST_LOOK_OTHER_POLICY_VOIDS").toEqual([]);
});
