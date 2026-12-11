/**
 * The allowance policy trigger's per-host baseline (#5604 item 72): each host's latest policy observation is kept
 * apart from the chat-owned safety collections, so deleting the chat a host saw its policy in does not make its next
 * observation a first one. And the allowances a policy voids reach the brain logger, beside the read grants', from
 * a write's own check and from a turn's safety collection begun through the governance writer.
 *
 * Keyless and offline.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { principalAccount } from "../src/middleware/account-partition.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createGoogleAllowances, type GoogleAllowanceContext } from "../src/google/allowances.js";
import { createGovernanceWrites } from "../src/governance/event-writes.js";
import {
  beginSafetyCollection,
  bindSafetyCollection,
  safetyCatalogCreated,
} from "../src/governance/safety-store.js";
import { retireChat, resolveChat } from "../src/ws/chat-lifecycle.js";
import { cleanChatStore } from "../src/ws/chat-store-cleanup.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
function fixture() {
  mkdirSync(resolve("tmp"), { recursive: true });
  const root = mkdtempSync(resolve("tmp/google-allowance-baseline-")),
    db = createUiDb(resolve(root, "ui.db")),
    writer = openSqliteWriter(db);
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
    brainId: "odyssey",
    accountIdentity: "odysseus@example.com",
    hostEpoch: "aeaea-epoch",
    policyHash: P,
    now: Date.now(),
    tainted: true,
    authorized: true,
  };
  return { db, writer, c };
}
const P = "a".repeat(64),
  Q = "b".repeat(64);
/** A turn's safety collection on `host` under `policyHash`, in no chat yet. */
const collect = (
  db: Database,
  c: GoogleAllowanceContext,
  turn: string,
  policyHash: string | null,
  host: string,
  sessionId: string | null = null,
) =>
  beginSafetyCollection(db, {
    turnId: turn,
    bindingId: turn,
    sessionId,
    principalId: c.principalId,
    backendId: "claude",
    at: Date.now(),
    policyHash,
    hostEpoch: host,
  });
/** The owner deletes the chat `sessionId` they created: retired, and its projections scrubbed (`cleanChatStore`). */
function deleteChat(db: Database, sessionId: string, principalId: string) {
  db.query(
    "INSERT OR IGNORE INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,0)",
  ).run(sessionId, principalId, principalAccount(db, principalId));
  const chat = resolveChat(db, { sessionId });
  if ("refused" in chat) throw new Error(`The chat ${sessionId} cannot be resolved`);
  const retired = retireChat(db, {
    operationId: `delete-${sessionId}`,
    principalId,
    target: { sessionId },
    expected: { backendId: chat.backendId, generation: chat.generation },
    removableBackends: ["claude", "pi"],
    at: Date.now(),
  });
  if (retired.status !== "retired") throw new Error(`The chat ${sessionId} was not retired`);
  cleanChatStore(db, retired.lifecycleId, "projections", Date.now());
  return db
    .query(
      "SELECT outcome FROM chat_retirement_stores WHERE lifecycle_id=? AND store='projections'",
    )
    .get(retired.lifecycleId);
}

test("a host's policy baseline outlives the chats it was seen in: its next turn under another policy still voids every host's allowances granted under the old one (#5604 item 72)", async () => {
  const { db, writer, c } = fixture();
  const store = createGoogleAllowances(db, writer);
  // Aeaea's allowance, granted under P.
  await store.grant(c, "gmail.modify", ["archive"], "card-p");
  // Ithaca's only turn so far saw P too, in the chat about to be deleted.
  collect(db, c, "suitors", P, "ithaca-epoch");
  safetyCatalogCreated(db, "aeaea", c.principalId, "suitors");
  bindSafetyCollection(db, "suitors", "aeaea");
  expect(store.read(c), "BASELINE_ALLOWANCE_SERVES").toHaveLength(1);
  expect(deleteChat(db, "aeaea", c.principalId), "BASELINE_CHAT_DELETED").toEqual({
    outcome: "removed",
  });
  expect(
    db.query("SELECT COUNT(*) AS n FROM safety_collections WHERE host_epoch='ithaca-epoch'").get(),
    "CHAT_DELETION_TOOK_THE_HOSTS_COLLECTIONS",
  ).toEqual({ n: 0 });
  expect(store.read(c), "ALLOWANCE_SURVIVES_ANOTHER_CHATS_DELETION").toHaveLength(1);
  // Ithaca's next turn sees Q: a change from the P it saw, though the chat that recorded P is gone.
  collect(db, c, "bow", Q, "ithaca-epoch");
  expect(store.read(c), "HOST_CHANGE_AFTER_CHAT_DELETION_VOIDS").toEqual([]);
  expect(
    db
      .query("SELECT policy_hash FROM google_policy_observations WHERE host_epoch='ithaca-epoch'")
      .get(),
    "HOST_BASELINE_IS_ITS_LAST_OBSERVATION",
  ).toEqual({ policy_hash: Q });
  // Back to P: nothing revives.
  collect(db, c, "loom", P, "ithaca-epoch");
  expect(store.read(c), "HOST_BASELINE_RESTORE_NO_REVIVAL").toEqual([]);
});

test("Google allowance voids reach the brain logger beside the host log's structured line: a turn's collection begun through the governance writer, a write's own check, and a turn that records no policy (#5604 item 72)", async () => {
  const { db, writer, c } = fixture();
  const reports: string[] = [];
  const store = createGoogleAllowances(db, writer, (message) => reports.push(message));
  c.hostEpoch = "ithaca-epoch";
  await store.grant(c, "gmail.modify", ["archive", "label:STARRED"], "card");
  // The host's governance writer, across the write worker, as the host's turns begin.
  const writes = createGovernanceWrites(db, writer, "ithaca-epoch");
  const begin = (turn: string, policyHash: string) =>
    writes.safetyBegin({
      turnId: turn,
      bindingId: turn,
      sessionId: null,
      principalId: c.principalId,
      backendId: "claude",
      at: Date.now(),
      policyHash,
    });
  const lines: string[] = [];
  const stderr = spyOn(process.stderr, "write").mockImplementation(((
    chunk: string | Uint8Array,
  ) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  try {
    await begin("ithaca-p", P);
    await begin("ithaca-q", Q);
    expect(store.read(c), "WRITER_COLLECTION_VOIDS").toEqual([]);
    // The write's own check, under a policy the turns have not seen yet.
    await store.grant({ ...c, policyHash: Q }, "gmail.modify", ["archive"], "card-q");
    await store.reconcile({ ...c, policyHash: P });
    // A turn in the chat that records no policy voids that chat's allowances alone.
    await store.grant(c, "gmail.modify", ["archive"], "card-p");
    collect(db, c, "ithaca-unrecorded", null, "ithaca-epoch", "ithaca");
    expect(store.read(c), "UNRECORDED_POLICY_VOIDS_ITS_CHAT").toEqual([]);
  } finally {
    stderr.mockRestore();
  }
  expect(reports, "ALLOWANCE_VOIDS_REACH_THE_BRAIN_LOGGER").toEqual([
    "Google session allowances voided: a policy change was seen for brain odyssey; 2 allowances granted under another policy no longer serve.",
    "Google session allowances voided: a policy change was seen for brain odyssey; 1 allowance granted under another policy no longer serves.",
    "Google session allowances voided: a turn recorded no policy for its chat in brain odyssey; 1 allowance of that chat no longer serves.",
  ]);
  const structured = lines
    .flatMap((line) => line.split("\n"))
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as { body?: unknown; attributes?: Record<string, unknown> };
      } catch {
        return {};
      }
    })
    .filter((line) => line.body === "Google session allowances voided")
    .map((line) => line.attributes);
  expect(structured, "ALLOWANCE_VOID_STRUCTURED_LINE_KEPT").toEqual([
    { "google.cause": "policy_changed", "google.brain_id": "odyssey", "google.voided": 2 },
    { "google.cause": "policy_changed", "google.brain_id": "odyssey", "google.voided": 1 },
    { "google.cause": "policy_unrecorded", "google.brain_id": "odyssey", "google.voided": 1 },
  ]);
});
