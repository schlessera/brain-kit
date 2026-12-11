import {
  beginSafetyCollection,
  safetyCatalogCreated,
  bindSafetyCollection,
  acknowledgeSafety,
  endSafetyCollection,
  latchSafety,
  recoverSafetyRecording,
  reserveSafetyWrite,
  releaseSafetyWrite,
  safetyProjection,
} from "../src/governance/safety-store.js";
import { createGovernanceWrites } from "../src/governance/event-writes.js";
import { expectRejection } from "./helpers/expect-rejection.js";
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { createUiDb } from "../src/db/client.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createPrincipal, revokePrincipal } from "../src/db/principals.js";
import { createGoogleAllowances, type GoogleAllowanceContext } from "../src/google/allowances.js";
import type { Logger } from "@opentelemetry/api-logs";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
function fixture() {
  mkdirSync(resolve("tmp"), { recursive: true });
  const root = mkdtempSync(resolve("tmp/google-allowance-")),
    db = createUiDb(resolve(root, "ui.db"));
  let writer: ReturnType<typeof openSqliteWriter>;
  cleanups.push(async () => {
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  db.query(
    "INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca',1,1),('aeaea',1,1)",
  ).run();
  const c: GoogleAllowanceContext = {
    sessionId: "ithaca",
    principalId: principal.id,
    brainId: "brain",
    accountIdentity: "odysseus@example.com",
    hostEpoch: "epoch",
    policyHash: "policy",
    now: Date.now(),
    tainted: true,
    authorized: true,
  };
  writer = openSqliteWriter(db);
  return { db, writer, principal, c, store: createGoogleAllowances(db, writer) };
}
test("Google writer reserves one shared 100-item budget for a multi-entity card", async () => {
  const { store, c } = fixture();
  await store.grant(c, "gmail.modify", ["archive", "label:STARRED"], "card");
  await store.reserve(c, "gmail.modify", ["archive"], 60);
  expect(
    store.read(c).map((row) => row.remaining_items),
    "GOOGLE_SHARED_CARD_CEILING",
  ).toEqual([40, 40]);
  await expectRejection(store.reserve(c, "gmail.modify", ["label:STARRED"], 41), "exhausted");
  await store.reserve(c, "gmail.modify", ["label:STARRED"], 40);
  expect(store.read(c).map((row) => row.remaining_items)).toEqual([0, 0]);
});
test("Google writer rejects a partial reservation atomically and never crosses scope", async () => {
  const { store, c } = fixture();
  await store.grant(c, "gmail.modify", ["archive"], "card");
  await expectRejection(store.reserve(c, "gmail.modify", ["archive", "label:STARRED"], 10));
  expect(store.read(c)[0]!.remaining_items).toBe(100);
  for (const field of [
    "sessionId",
    "principalId",
    "brainId",
    "accountIdentity",
    "hostEpoch",
    "policyHash",
  ] as const)
    expect(store.read({ ...c, [field]: "aeaea" }), "GOOGLE_ALLOWANCE_SCOPE").toHaveLength(0);
  await store.reconcile({ ...c, policyHash: "new-policy" });
  expect(store.read(c), "GOOGLE_OLD_POLICY_NEVER_REVIVES").toEqual([]);
});
test("Google principal revocation deletes allowances while another principal remains usable", async () => {
  const { store, c, db, principal } = fixture();
  const other = createPrincipal(db, {
    authMethod: "password",
    label: "Penelope",
    ttlSeconds: 3600,
  });
  await store.grant(c, "gmail.modify", ["archive"], "card");
  await store.grant({ ...c, principalId: other.id }, "gmail.modify", ["archive"], "other-card");
  revokePrincipal(db, principal.id, Date.now());
  expect(store.read(c), "GOOGLE_PRINCIPAL_REVOKE_VOID").toEqual([]);
  expect(store.read({ ...c, principalId: other.id })).toHaveLength(1);
});

test("Google allowance writer rechecks principal after a queued grant's authority was lost", async () => {
  const { store, c, db, principal } = fixture();
  revokePrincipal(db, principal.id, Date.now());
  await expectRejection(
    store.grant(c, "gmail.modify", ["archive"], "stale-card"),
    "current tainted owner authority",
    "GOOGLE_GRANT_COMMIT_AUTHORITY",
  );
  expect(store.read(c)).toEqual([]);
});

test("Google policy hash invalidation happens on an unrelated turn and cannot revive", async () => {
  const { store, c, db, writer } = fixture();
  c.policyHash = "a".repeat(64);
  await store.grant(c, "gmail.modify", ["archive"], "card");
  const writes = createGovernanceWrites(db, writer);
  await writes.safetyBegin({
    turnId: "aeaea-new-policy",
    bindingId: "aeaea-new-policy",
    sessionId: null,
    principalId: c.principalId,
    backendId: "claude",
    at: Date.now(),
    policyHash: "b".repeat(64),
  });
  expect(store.read(c), "GOOGLE_OTHER_TURN_POLICY_VOIDS").toEqual([]);
  await writes.safetyBegin({
    turnId: "aeaea-old-policy",
    bindingId: "aeaea-old-policy",
    sessionId: null,
    principalId: c.principalId,
    backendId: "claude",
    at: Date.now(),
    policyHash: "a".repeat(64),
  });
  expect(store.read(c), "GOOGLE_POLICY_RESTORE_NO_REVIVAL").toEqual([]);
});

test("Google allowance reservation never borrows another operation's grant", async () => {
  const { store, c } = fixture();
  await store.grant(c, "gmail.modify", ["archive"], "card");
  await expectRejection(
    store.reserve(c, "gmail.draft.save", ["archive"], 1),
    "expired, revoked or exhausted",
    "GOOGLE_ALLOWANCE_OPERATION_BOUND",
  );
  expect(store.read(c)[0]!.remaining_items).toBe(100);
});

test("Google null policy collection invalidates only its own session", async () => {
  const { store, c, db, writer } = fixture();
  await store.grant(c, "gmail.modify", ["archive"], "card");
  await store.grant({ ...c, sessionId: "aeaea" }, "gmail.modify", ["archive"], "other-card");
  await createGovernanceWrites(db, writer).safetyBegin({
    turnId: "aeaea-unknown",
    bindingId: "aeaea-unknown",
    sessionId: "aeaea",
    principalId: c.principalId,
    backendId: "claude",
    at: Date.now(),
    policyHash: null,
  });
  expect(store.read(c), "GOOGLE_NULL_POLICY_OTHER_SESSION").toHaveLength(1);
  expect(store.read({ ...c, sessionId: "aeaea" }), "GOOGLE_NULL_POLICY_OWN_SESSION").toEqual([]);
});
test("Google allowance store does not expose rows outside restricted authority", async () => {
  const { store, c } = fixture();
  await store.grant(c, "gmail.modify", ["archive"], "card");
  expect(store.read({ ...c, tainted: false }), "GOOGLE_ALLOWANCE_READ_TAINT_GUARD").toEqual([]);
  expect(store.read({ ...c, authorized: false })).toEqual([]);
});
// Boot recovers the latch before the app purges the previous epoch's
// allowances, so those take part in the continuity check (#4631).
for (const corrupt of ["payload", "acknowledged"] as const)
  test(`Google continuity lets boot recover the latch past an invalid ${corrupt} in a previous epoch's granted chat`, () => {
    mkdirSync(resolve("tmp"), { recursive: true });
    const root = mkdtempSync(resolve("tmp/google-continuity-boot-")),
      path = resolve(root, "ui.db");
    cleanups.push(async () => {
      rmSync(root, { recursive: true, force: true });
    });
    const db = createUiDb(path);
    db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES('ithaca',1,1)").run();
    db.query(
      "UPDATE safety_sessions SET classification='new',history_owner_id='owner-ithaca',generation='1' WHERE session_id='ithaca'",
    ).run();
    // Complete coverage, so continuity reads every value it would for a normal chat.
    db.query(
      "INSERT INTO safety_collections(id,turn_id,session_id,backend_id,started_at,start_revision) VALUES('ogygia','ogygia','ithaca','claude',1,'1')",
    ).run();
    acknowledgeSafety(db, "ogygia", "claude", 1);
    endSafetyCollection(db, "ogygia");
    if (corrupt === "acknowledged")
      db.query("UPDATE safety_collections SET acknowledged='not-json' WHERE id='ogygia'").run();
    if (corrupt === "payload")
      db.query(`INSERT INTO safety_records(id,collection_id,sequence,observed_at,kind,occurrence_id,state,payload,bytes,reserved_rows,reserved_bytes)
    VALUES('calypso','ogygia','calypso',1,'occurrence','calypso','finalized','not-json',1,1,1)`).run();
    db.query(
      "INSERT INTO google_session_allowances VALUES('ithaca','odysseus','brain','odysseus@example.com','gmail.modify','archive','previous-epoch','policy','card',1,86400001,100)",
    ).run();
    latchSafety(db, null, "recording_failed");
    db.close();
    const warnings: string[] = [];
    const log = {
      emit: (record: {
        severityText?: string;
        body?: unknown;
        attributes?: Record<string, unknown>;
      }) => {
        if (record.severityText === "WARN")
          warnings.push(`${String(record.body)}: ${String(record.attributes?.["error.message"])}`);
      },
    } as unknown as Logger;
    const booted = createUiDb(path, { log });
    cleanups.push(async () => {
      booted.close();
    });
    expect(
      warnings.filter((body) => body.includes("could not be recovered at boot")),
      "GOOGLE_CONTINUITY_BOOT_RECOVERY_" + corrupt,
    ).toEqual([]);
    expect(
      booted.query("SELECT failed,reason FROM safety_meta").get(),
      "GOOGLE_CONTINUITY_BOOT_CLEARED_" + corrupt,
    ).toEqual({ failed: 0, reason: null });
  });

for (const transition of ["latch recovery", "reservation release"])
  test(`Google restriction continuity survives ${transition} without a Google observer`, async () => {
    const { store, c, db } = fixture();
    beginSafetyCollection(db, {
      turnId: "normal-ithaca",
      bindingId: "normal-ithaca",
      sessionId: null,
      principalId: c.principalId,
      backendId: "claude",
      at: Date.now(),
      policyHash: "a".repeat(64),
    });
    safetyCatalogCreated(db, "ithaca", c.principalId, "normal-ithaca");
    bindSafetyCollection(db, "normal-ithaca", "ithaca");
    acknowledgeSafety(db, "normal-ithaca", "claude", 1);
    expect(safetyProjection(db, null, "ithaca").restriction).toBe("normal");
    if (transition === "latch recovery") {
      endSafetyCollection(db, "normal-ithaca");
      latchSafety(db, null, "recording_failed");
    } else reserveSafetyWrite(db, "normal-ithaca", "pending-ithaca", 100);
    expect(safetyProjection(db, null, "ithaca").restriction).toBe("restricted");
    await store.grant(c, "gmail.modify", ["archive"], "card");
    if (transition === "latch recovery") recoverSafetyRecording(db);
    else releaseSafetyWrite(db, "pending-ithaca");
    expect(safetyProjection(db, null, "ithaca").restriction, "GOOGLE_NORMAL_INTERVAL").toBe(
      "normal",
    );
    // Re-restrict before any allowance read/reconcile.
    if (transition === "latch recovery") latchSafety(db, null, "recording_failed");
    else reserveSafetyWrite(db, "normal-ithaca", "new-pending-ithaca", 100);
    expect(store.read(c), "GOOGLE_RESTRICTION_NO_REVIVAL").toEqual([]);
  });

// ------------------------------------------------------------------ the policy trigger compares a host's hash with its own last, and a host's first with every other host's last (#5604 items 65, 66 and 72)

/** Two policies. A hash is the policy file's bytes', so every version hashes one policy the same. */
const P = "a".repeat(64),
  Q = "c".repeat(64);
/** A turn's safety collection on host `host` under `policyHash`; an older binary's names no host (`null`). */
const collect = (
  db: Database,
  c: GoogleAllowanceContext,
  turn: string,
  policyHash: string | null,
  host: string | null,
) =>
  beginSafetyCollection(db, {
    turnId: turn,
    bindingId: turn,
    sessionId: null,
    principalId: c.principalId,
    backendId: "claude",
    at: Date.now(),
    policyHash,
    ...(host ? { hostEpoch: host } : {}),
  });
/**
 * Every structured line written to `stream` (stderr by default) until `restore`, as the host log receives them. A
 * stream's own `write` is restored by its descriptor; one it inherits by removing the override (#5604 item 73).
 */
function captureStderr(stream: { write: unknown } = process.stderr) {
  const lines: string[] = [],
    own = Object.getOwnPropertyDescriptor(stream, "write");
  Object.defineProperty(stream, "write", {
    configurable: true,
    enumerable: own?.enumerable ?? false,
    writable: true,
    value: (chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    },
  });
  return {
    lines: () =>
      lines
        .flatMap((line) => line.split("\n"))
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line) as unknown;
          } catch {
            return { raw: line };
          }
        }),
    restore: () => {
      if (own) Object.defineProperty(stream, "write", own);
      else delete (stream as { write?: unknown }).write;
    },
  };
}
const voidLines = (lines: unknown[]) =>
  lines.filter((line) => (line as { body?: unknown }).body === "Google session allowances voided");

test("Google allowances survive two running hosts on one policy whose turns alternate, and each collection names its host (#5604 items 65 and 72)", async () => {
  const { store, c, db, writer } = fixture();
  c.hostEpoch = "ithaca-epoch";
  c.policyHash = P;
  await store.grant(c, "gmail.modify", ["archive"], "card");
  // The two hosts' turns alternate during a deploy, both on the one policy: Aeaea's first look sees Ithaca's last, P.
  collect(db, c, "ithaca-1", P, "ithaca-epoch");
  collect(db, c, "aeaea-1", P, "aeaea-epoch");
  collect(db, c, "ithaca-2", P, "ithaca-epoch");
  collect(db, c, "aeaea-2", P, "aeaea-epoch");
  expect(
    store.read(c).map((row) => row.entity),
    "GOOGLE_TWO_HOSTS_ONE_POLICY_VOID_NOTHING",
  ).toEqual(["archive"]);
  // The governance writer carries the host across its boundary as the host's turns begin.
  await createGovernanceWrites(db, writer).safetyBegin({
    turnId: "aeaea-3",
    bindingId: "aeaea-3",
    sessionId: null,
    principalId: c.principalId,
    backendId: "claude",
    at: Date.now(),
    policyHash: P,
    hostEpoch: "aeaea-epoch",
  });
  expect(store.read(c), "GOOGLE_WRITER_COLLECTION_VOIDS_NOTHING").toHaveLength(1);
  expect(
    db
      .query(
        "SELECT turn_id, host_epoch FROM safety_collections WHERE turn_id IN ('ithaca-1','aeaea-1','aeaea-3') ORDER BY turn_id",
      )
      .all(),
    "SAFETY_COLLECTION_NAMES_ITS_HOST",
  ).toEqual([
    { turn_id: "aeaea-1", host_epoch: "aeaea-epoch" },
    { turn_id: "aeaea-3", host_epoch: "aeaea-epoch" },
    { turn_id: "ithaca-1", host_epoch: "ithaca-epoch" },
  ]);
  // The alternation still voids on a real change either host then sees (#5604 item 73).
  collect(db, c, "aeaea-q", Q, "aeaea-epoch");
  expect(store.read(c), "GOOGLE_TWO_HOSTS_STILL_VOID_ON_A_CHANGE").toEqual([]);
});

test("Google allowances on two running hosts on one policy: a change P to Q and back to P each host sees voids them, and a host whose view is unchanged voids nothing (#5604 item 73)", async () => {
  const { store, c, db } = fixture();
  c.hostEpoch = "ithaca-epoch";
  c.policyHash = P;
  await store.grant(c, "gmail.modify", ["archive"], "card-p");
  collect(db, c, "ithaca-p", P, "ithaca-epoch");
  collect(db, c, "aeaea-p", P, "aeaea-epoch");
  expect(store.read(c), "GOOGLE_TWO_HOSTS_P_KEEPS").toHaveLength(1);
  collect(db, c, "aeaea-q", Q, "aeaea-epoch");
  expect(store.read(c), "GOOGLE_TWO_HOSTS_OTHER_HOSTS_CHANGE_VOIDS").toEqual([]);
  collect(db, c, "ithaca-q", Q, "ithaca-epoch");
  await store.grant({ ...c, policyHash: Q }, "gmail.modify", ["archive"], "card-q");
  // Aeaea's view is still Q: no change, whichever host began the turn before.
  collect(db, c, "aeaea-q-again", Q, "aeaea-epoch");
  expect(store.read({ ...c, policyHash: Q }), "GOOGLE_TWO_HOSTS_UNCHANGED_VIEW_KEEPS").toHaveLength(
    1,
  );
  collect(db, c, "aeaea-p-again", P, "aeaea-epoch");
  expect(store.read({ ...c, policyHash: Q }), "GOOGLE_TWO_HOSTS_BACK_TO_P_VOIDS").toEqual([]);
  collect(db, c, "ithaca-p-again", P, "ithaca-epoch");
  expect(store.read(c), "GOOGLE_TWO_HOSTS_P_NEVER_REVIVES").toEqual([]);
});

test("Google allowances: a policy change one host sees, P to Q and back to P, voids them and none returns (#5604 item 65)", async () => {
  const { store, c, db } = fixture();
  c.hostEpoch = "ithaca-epoch";
  c.policyHash = P;
  await store.grant(c, "gmail.modify", ["archive"], "card");
  collect(db, c, "ithaca-p", P, "ithaca-epoch");
  expect(store.read(c), "GOOGLE_HOST_SAME_POLICY_KEEPS").toHaveLength(1);
  collect(db, c, "ithaca-q", Q, "ithaca-epoch");
  expect(store.read(c), "GOOGLE_HOST_POLICY_CHANGE_VOIDS").toEqual([]);
  collect(db, c, "ithaca-p-again", P, "ithaca-epoch");
  expect(store.read(c), "GOOGLE_HOST_POLICY_RESTORE_NO_REVIVAL").toEqual([]);
});

test("Google allowances: a policy change only another running host sees voids this host's, and an older binary's collection keeps 112's comparison (#5604 item 65)", async () => {
  const { store, c, db } = fixture();
  c.hostEpoch = "ithaca-epoch";
  c.policyHash = P;
  await store.grant(c, "gmail.modify", ["archive"], "card");
  collect(db, c, "ithaca-p", P, "ithaca-epoch");
  // The other host's first look sees the policy Ithaca saw last: no change. Its next sees the policy change.
  collect(db, c, "aeaea-p", P, "aeaea-epoch");
  expect(store.read(c), "GOOGLE_OTHER_HOST_FIRST_LOOK_SAME_POLICY_KEEPS").toHaveLength(1);
  collect(db, c, "aeaea-q", Q, "aeaea-epoch");
  expect(store.read(c), "GOOGLE_OTHER_HOST_POLICY_CHANGE_VOIDS").toEqual([]);
  // A collection that names no host compares across hosts, as 112 did: fail closed.
  await store.grant(c, "gmail.modify", ["archive"], "card-again");
  collect(db, c, "ithaca-p-again", P, "ithaca-epoch");
  expect(store.read(c), "GOOGLE_REGRANT_SERVES").toHaveLength(1);
  // A host's last hash is the one it recorded last, not the one its clock dates latest (#5604 item 73): Aeaea's first
  // turn began on a clock an hour ahead of its later ones, so the next turn, which sees Q again, voids nothing.
  db.query(
    "UPDATE safety_collections SET started_at=started_at+3600000 WHERE turn_id='aeaea-p'",
  ).run();
  collect(db, c, "aeaea-q-again", Q, "aeaea-epoch");
  expect(store.read(c), "GOOGLE_HOST_LAST_HASH_BY_RECORD_NOT_CLOCK").toHaveLength(1);
  collect(db, c, "old-binary", Q, null);
  expect(store.read(c), "GOOGLE_NO_HOST_COLLECTION_KEEPS_112").toEqual([]);
});

/** Each host's latest policy observation (migration 120). */
const observations = (db: Database) =>
  db
    .query("SELECT host_epoch, policy_hash FROM google_policy_observations ORDER BY host_epoch")
    .all();

test("Google allowances: a host's first look compares with every other host's last, so a new host on another policy voids the allowances granted under the old one, and none returns (#5604 item 72)", async () => {
  const { store, c, db } = fixture();
  c.hostEpoch = "ithaca-epoch";
  c.policyHash = P;
  await store.grant(c, "gmail.modify", ["archive"], "card-p");
  collect(db, c, "ithaca-p", P, "ithaca-epoch");
  expect(store.read(c), "GOOGLE_EXCURSION_ITHACA_ON_P_KEEPS").toHaveLength(1);
  // Aeaea starts on Q. Its first look sees Ithaca's last, P: a change, though Aeaea never saw P itself.
  collect(db, c, "aeaea-q", Q, "aeaea-epoch");
  expect(store.read(c), "GOOGLE_NEW_HOST_FIRST_LOOK_OTHER_POLICY_VOIDS").toEqual([]);
  expect(observations(db), "GOOGLE_EACH_HOST_KEEPS_ITS_LAST").toEqual([
    { host_epoch: "aeaea-epoch", policy_hash: Q },
    { host_epoch: "ithaca-epoch", policy_hash: P },
  ]);
  // Ithaca's next turn is on P again, its own last: no change, and nothing revives.
  collect(db, c, "ithaca-p-again", P, "ithaca-epoch");
  expect(store.read(c), "GOOGLE_EXCURSION_NO_REVIVAL").toEqual([]);
});

test("Google allowances: a host's first look voids nothing with no other host's last to compare with, and is a change when any other host's last differs (#5604 item 72)", async () => {
  const { store, c, db } = fixture();
  c.hostEpoch = "ithaca-epoch";
  c.policyHash = Q;
  await store.grant(c, "gmail.modify", ["archive"], "card-q");
  // Aeaea's first look, under P, has no other host's last to compare with.
  collect(db, c, "aeaea-p", P, "aeaea-epoch");
  expect(store.read(c), "GOOGLE_FIRST_LOOK_ALONE_VOIDS_NOTHING").toHaveLength(1);
  // Ithaca's first look, under Q, sees Aeaea's P: a change, which voids only what was granted under another policy.
  collect(db, c, "ithaca-q", Q, "ithaca-epoch");
  expect(store.read(c), "GOOGLE_FIRST_LOOK_CHANGE_KEEPS_ITS_OWN_POLICYS").toHaveLength(1);
  // Circe's first look, under P, sees Aeaea's P and Ithaca's Q: one differs, so it is a change.
  collect(db, c, "circe-p", P, "circe-epoch");
  expect(store.read(c), "GOOGLE_FIRST_LOOK_ANY_OTHER_DIFFERS_VOIDS").toEqual([]);
  expect(observations(db), "GOOGLE_FIRST_LOOKS_BECOME_ROWS").toEqual([
    { host_epoch: "aeaea-epoch", policy_hash: P },
    { host_epoch: "circe-epoch", policy_hash: P },
    { host_epoch: "ithaca-epoch", policy_hash: Q },
  ]);
});

test("Google allowances a policy change voids are logged on the host with the cause, the brain and how many, at a turn's collection and at a write's own check (#5604 item 66)", async () => {
  const { c, db } = fixture();
  // In process, so the line the store writes reaches this test's stderr.
  const store = createGoogleAllowances(db);
  c.hostEpoch = "ithaca-epoch";
  c.policyHash = P;
  await store.grant(c, "gmail.modify", ["archive", "label:STARRED"], "card");
  const stderr = captureStderr();
  try {
    collect(db, c, "ithaca-p", P, "ithaca-epoch");
    collect(db, c, "ithaca-q", Q, "ithaca-epoch");
    expect(store.read(c), "GOOGLE_LOGGED_VOID_VOIDS").toEqual([]);
    // The write's own check under a policy the turns have not seen yet.
    await store.grant({ ...c, policyHash: Q }, "gmail.modify", ["archive"], "card-q");
    await store.reconcile({ ...c, policyHash: P });
    // A collection that voids nothing logs nothing.
    collect(db, c, "ithaca-p-again", P, "ithaca-epoch");
    // A turn in the chat that records no policy voids that chat's allowances alone, and says so.
    await store.grant(c, "gmail.modify", ["archive"], "card-p");
    beginSafetyCollection(db, {
      turnId: "ithaca-unrecorded",
      bindingId: "ithaca-unrecorded",
      sessionId: "ithaca",
      principalId: c.principalId,
      backendId: "claude",
      at: Date.now(),
      policyHash: null,
      hostEpoch: "ithaca-epoch",
    });
    expect(store.read(c), "GOOGLE_UNRECORDED_POLICY_VOIDS_ITS_CHAT").toEqual([]);
  } finally {
    stderr.restore();
  }
  expect(voidLines(stderr.lines()), "GOOGLE_ALLOWANCE_VOID_LOGGED").toEqual([
    {
      severityText: "WARN",
      body: "Google session allowances voided",
      attributes: {
        "google.cause": "policy_changed",
        "google.brain_id": "brain",
        "google.voided": 2,
      },
    },
    {
      severityText: "WARN",
      body: "Google session allowances voided",
      attributes: {
        "google.cause": "policy_changed",
        "google.brain_id": "brain",
        "google.voided": 1,
      },
    },
    {
      severityText: "WARN",
      body: "Google session allowances voided",
      attributes: {
        "google.cause": "policy_unrecorded",
        "google.brain_id": "brain",
        "google.voided": 1,
      },
    },
  ]);
});

test("Google allowance voids whose commit fails are never logged, and the commit that voids them logs them once (#5604 item 73)", async () => {
  const { c, db } = fixture();
  // In process, so the line the store writes reaches this test's stderr.
  const store = createGoogleAllowances(db);
  c.hostEpoch = "ithaca-epoch";
  c.policyHash = P;
  await store.grant(c, "gmail.modify", ["archive"], "card");
  collect(db, c, "ithaca-p", P, "ithaca-epoch");
  const stderr = captureStderr();
  let collected: unknown, reserved: unknown;
  try {
    // A turn's collection under Q whose commit fails after its policy is set: the trigger's void rolls back with it.
    db.exec(`CREATE TRIGGER ithaca_collection_fails BEFORE UPDATE OF scope_rows ON safety_meta
      BEGIN SELECT RAISE(ABORT, 'The collection could not commit'); END`);
    try {
      collect(db, c, "ithaca-q", Q, "ithaca-epoch");
    } catch (error) {
      collected = error;
    }
    db.exec("DROP TRIGGER ithaca_collection_fails");
    expect(
      [store.read(c).length, voidLines(stderr.lines())],
      "GOOGLE_FAILED_COLLECTION_VOID_NOT_LOGGED",
    ).toEqual([1, []]);
    // A write's own check under Q whose reservation fails after its reconcile: that void rolls back with it too.
    reserved = await store.reserve({ ...c, policyHash: Q }, "gmail.modify", ["archive"], 1).then(
      () => null,
      (error: unknown) => error,
    );
    expect(
      [store.read(c).length, voidLines(stderr.lines())],
      "GOOGLE_FAILED_RESERVATION_VOID_NOT_LOGGED",
    ).toEqual([1, []]);
    // The check whose commit voids it logs it, once.
    await store.reconcile({ ...c, policyHash: Q });
  } finally {
    stderr.restore();
  }
  expect([collected, reserved], "GOOGLE_VOIDING_COMMITS_FAILED").toEqual([
    expect.any(Error),
    expect.any(Error),
  ]);
  expect([store.read(c), voidLines(stderr.lines())], "GOOGLE_COMMITTED_VOID_LOGGED_ONCE").toEqual([
    [],
    [
      {
        severityText: "WARN",
        body: "Google session allowances voided",
        attributes: {
          "google.cause": "policy_changed",
          "google.brain_id": "brain",
          "google.voided": 1,
        },
      },
    ],
  ]);
});

test("the stderr capture restores a stream's own write by its descriptor, and an inherited one by removing its override (#5604 item 73)", () => {
  const inherited = () => true;
  const stream = Object.create({ write: inherited }) as { write: unknown };
  const capture = captureStderr(stream);
  (stream.write as (chunk: string) => boolean)('{"loom":"woven"}\n');
  capture.restore();
  expect(
    [Object.hasOwn(stream, "write"), stream.write, capture.lines()],
    "STDERR_CAPTURE_RESTORES_AN_INHERITED_WRITE",
  ).toEqual([false, inherited, [{ loom: "woven" }]]);
  const own = { write: inherited },
    descriptor = Object.getOwnPropertyDescriptor(own, "write");
  captureStderr(own).restore();
  expect(
    Object.getOwnPropertyDescriptor(own, "write"),
    "STDERR_CAPTURE_RESTORES_AN_OWN_WRITE",
  ).toEqual(descriptor);
});
