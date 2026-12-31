import {
  createTestUiDb as createUiDb,
  openTestSqliteWriter as openSqliteWriter,
} from "./helpers/seed-ui-db.js";
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { expectRejection } from "./helpers/expect-rejection.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPrincipal } from "../src/db/principals.js";

import type { GoogleReadAnswered } from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  createGoogleStateWrites,
  isDraftSendLocked,
  type GoogleDecisionEvent,
  type GoogleInversePrepared,
} from "../src/google/state-writes.js";
import type { Every } from "../src/cron/scratch-prune.js";
import { createGoogleAllowances } from "../src/google/allowances.js";
import { createGoogleDisconnectStore } from "../src/google/disconnect-store.js";
import {
  GOOGLE_HOST_LEASE_RENEW_MS,
  GOOGLE_HOST_LEASE_TTL_MS,
  createGoogleHostLease,
} from "../src/google/host-lease.js";
import { createGoogleReadGrants } from "../src/google/read-grants.js";
import { initializeGoogleWrites } from "../src/google/startup.js";
import { until } from "../../../tests/helpers/until";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "google-state-"));
  const db = createUiDb(join(root, "ui.db")),
    writer = openSqliteWriter(db);
  for (const id of ["ithaca", "aeaea"])
    db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES (?,1,1)").run(id);
  const state = createGoogleStateWrites(db, writer);
  cleanups.push(async () => {
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const now = Date.now();
  const lock = {
    sessionId: "ithaca",
    cardId: "card",
    turnId: "turn",
    principalId: "odysseus",
    brainId: "brain",
    account: "mail",
    draftId: "r123",
    hostEpoch: "epoch",
    createdAt: now,
    expiresAt: now + 60_000,
  };
  const inverse: GoogleInversePrepared = {
    sessionId: "ithaca",
    inverseId: "inverse",
    callId: "call",
    turnId: "turn",
    principalId: "odysseus",
    brainId: "brain",
    accountIdentity: "resolved-ithaca",
    operation: "gmail.draft.save",
    inverse: { action: "delete_created" },
    precondition: { absent: true },
    snapshot: new Uint8Array([1, 2, 3]),
    createdAt: now,
    expiresAt: now + 60_000,
  };
  const event: GoogleDecisionEvent = {
    kind: "google_reversible_action",
    sessionId: "ithaca",
    turnId: "turn",
    actor: "interactive",
    model: null,
    profile: "governed",
    payload: {
      callId: "call",
      tool: "gmail_draft",
      operation: "gmail.draft.save",
      effect: "reversible",
      target: null,
      tainted: false,
      decision: "approved",
      admission: null,
      inverseId: "inverse",
    },
  };
  return { db, writer, state, lock, inverse, event, now };
}
test("google send locks are unique across sessions and release matches the owning card", async () => {
  const { db, state, lock } = fixture();
  expect(await state.acquireSendLock(lock)).toBe("acquired");
  expect(await state.acquireSendLock({ ...lock, sessionId: "aeaea", cardId: "other" })).toBe(
    "draft_locked",
  );
  await state.releaseSendLock("aeaea", "card");
  expect(db.query("SELECT COUNT(*) AS n FROM google_send_locks").get()).toEqual({ n: 1 });
  await state.releaseSendLock("ithaca", "card");
  expect(await state.acquireSendLock({ ...lock, cardId: "new" })).toBe("acquired");
  await state.releaseSendLock("ithaca", "card");
  expect(db.query("SELECT card_id FROM google_send_locks").get()).toEqual({ card_id: "new" });
});
test("google decision store: once the write receipts were emptied, a decision of an earlier generation keeps neither its receipt nor its inverse, in a kept chat too (#5974)", async () => {
  const { db, writer, state, inverse, event } = fixture();
  const store = createGoogleDisconnectStore(db, writer);
  const decision = (callId: string, epoch: number, host = "ithaca-host") =>
    state.commitGoogleDecision(
      { ...event, payload: { ...event.payload, callId, inverseId: callId } } as GoogleDecisionEvent,
      { ...inverse, callId, inverseId: callId },
      { writer: host, epoch },
    );
  const kept = () => [
    (
      db
        .query(
          "SELECT json_extract(payload,'$.callId') AS id FROM governance_events WHERE kind='google_reversible_action' ORDER BY id",
        )
        .all() as { id: string }[]
    ).map((row) => row.id),
    (
      db.query("SELECT inverse_id AS id FROM google_inverses ORDER BY inverse_id").all() as {
        id: string;
      }[]
    ).map((row) => row.id),
  ];
  await decision("bow", 0);
  expect(kept(), "DECISION_BEFORE_THE_PURGE_KEPT").toEqual([["bow"], ["bow"]]);
  // This step alone, as when the audit store's own could not run.
  expect(
    await store.purge("google_write_receipts", ["ithaca"], null, {
      writer: "ithaca-host",
      epoch: 1,
    }),
    "RECEIPTS_PURGED",
  ).toBe(0);
  await expectRejection(decision("loom", 0), "a disconnect purged after its call was admitted");
  expect(kept(), "LATE_DECISION_KEEPS_NOTHING").toEqual([["bow"], ["bow"]]);
  // A call admitted after the purge, and another host's, record as before.
  await decision("oar", 1);
  await decision("raft", 0, "aeaea-host");
  expect(kept(), "LATER_AND_OTHER_DECISIONS_KEPT").toEqual([
    ["bow", "oar", "raft"],
    ["bow", "oar", "raft"],
  ]);
});
test("google card cleanup still works after its chat is retired, and withdraws only prepared inverses", async () => {
  const { db, state, lock, event, inverse } = fixture();
  expect(await state.acquireSendLock(lock)).toBe("acquired");
  await state.commitGoogleDecision(event, inverse);
  await state.commitGoogleDecision(
    { ...event, payload: { ...event.payload, callId: "kept", inverseId: "kept" } },
    { ...inverse, callId: "kept", inverseId: "kept" },
  );
  await state.confirmInverse("ithaca", "kept", { id: "r123", fingerprint: "a".repeat(64) });
  db.query(
    "INSERT INTO chat_lifecycles(id,kind,principal_id,backend_id,generation,operation_id,retired_at) VALUES ('retired','session','odysseus',NULL,2,'op',1)",
  ).run();
  db.query(
    "INSERT INTO chat_retired_identities(kind,id,lifecycle_id) VALUES ('session','ithaca','retired')",
  ).run();
  await state.releaseSendLock("ithaca", "card");
  expect(
    db.query("SELECT COUNT(*) AS n FROM google_send_locks").get(),
    "GOOGLE_RETIRED_CARD_RELEASES",
  ).toEqual({ n: 0 });
  expect(await state.withdrawInverse("ithaca", "inverse"), "GOOGLE_PREPARED_WITHDRAWN").toBe(1);
  expect(await state.withdrawInverse("ithaca", "kept"), "GOOGLE_CONFIRMED_KEPT").toBe(0);
  expect(db.query("SELECT inverse_id,state FROM google_inverses").all()).toEqual([
    { inverse_id: "kept", state: "confirmed" },
  ]);
});
test("google send locks replace stale epochs and expired rows and clear at host start", async () => {
  const { db, state, lock } = fixture();
  await state.acquireSendLock(lock);
  expect(
    await state.acquireSendLock({
      ...lock,
      sessionId: "aeaea",
      cardId: "next",
      hostEpoch: "new-epoch",
    }),
  ).toBe("acquired");
  db.query("UPDATE google_send_locks SET created_at=1,expires_at=2").run();
  expect(await state.acquireSendLock({ ...lock, hostEpoch: "new-epoch" })).toBe("acquired");
  await state.clearSendLocksAtHostStart();
  expect(db.query("SELECT COUNT(*) AS n FROM google_send_locks").get()).toEqual({ n: 0 });
});
for (const failing of ["governance_events", "google_inverses"])
  test(`google decision atomically rolls back when ${failing} insert fails`, async () => {
    const { db, state, event, inverse } = fixture();
    db.exec(
      `CREATE TRIGGER fail_insert BEFORE INSERT ON ${failing} BEGIN SELECT RAISE(ABORT,'injected insert failure'); END`,
    );
    await expectRejection(state.commitGoogleDecision(event, inverse), "injected insert failure");
    expect(
      db.query("SELECT COUNT(*) AS n FROM google_inverses").get(),
      "NO_ORPHAN_INVERSE",
    ).toEqual({ n: 0 });
    expect(
      db.query("SELECT COUNT(*) AS n FROM governance_events").get(),
      "NO_ORPHAN_DECISION",
    ).toEqual({ n: 0 });
  });
test("google prepared inverse commits with its receipt then confirms and becomes unknown; at expiry the prune removes a settled one and keeps the unknown one (#5577)", async () => {
  const { db, state, event, inverse } = fixture();
  const receipt = await state.commitGoogleDecision(event, inverse);
  expect(receipt.inverseId).toBe("inverse");
  expect(db.query("SELECT decision_event_id,state FROM google_inverses").get()).toEqual({
    decision_event_id: receipt.eventId,
    state: "prepared",
  });
  await state.confirmInverse("ithaca", "inverse", { id: "r123", fingerprint: "a".repeat(64) });
  expect(
    db
      .query("SELECT state,json_extract(inverse_json,'$.result.id') AS id FROM google_inverses")
      .get(),
  ).toEqual({ state: "confirmed", id: "r123" });
  await state.markInverseUnknown("ithaca", "inverse");
  await expectRejection(
    state.confirmInverse("ithaca", "inverse", { id: "r123", fingerprint: "a".repeat(64) }),
    "Google inverse is not prepared and live",
  );
  // A confirmed one beside it, with the same expiry.
  await state.commitGoogleDecision(
    { ...event, payload: { ...event.payload, callId: "settled", inverseId: "settled" } },
    { ...inverse, callId: "settled", inverseId: "settled" },
  );
  await state.confirmInverse("ithaca", "settled", { id: "r456", fingerprint: "b".repeat(64) });
  expect(await state.pruneExpiredInverses(inverse.expiresAt - 1)).toBe(0);
  // Expiry ends an undo, never the record that a change may have happened: the unknown row stays until its chat or its account's Google data goes.
  const pruned = await state.pruneExpiredInverses(inverse.expiresAt);
  expect(
    db.query("SELECT inverse_id,state FROM google_inverses").all(),
    "HOST_PRUNE_KEEPS_UNKNOWN",
  ).toEqual([{ inverse_id: "inverse", state: "unknown" }]);
  expect(pruned, "HOST_PRUNE_REMOVES_EXPIRED_SETTLED").toBe(1);
  expect(
    await state.pruneExpiredInverses(inverse.expiresAt + 604_800_000),
    "HOST_PRUNE_KEEPS_UNKNOWN_LATER",
  ).toBe(0);
  expect(db.query("SELECT COUNT(*) AS n FROM governance_events").get()).toEqual({ n: 2 });
});
test("google decision rejects mismatched inverse attribution without any receipt", async () => {
  const { db, state, event, inverse } = fixture();
  await expectRejection(
    state.commitGoogleDecision(event, { ...inverse, sessionId: "aeaea" }),
    "attribution mismatch",
  );
  await expectRejection(state.commitGoogleDecision(event, null), "inverse mismatch");
  expect(db.query("SELECT COUNT(*) AS n FROM governance_events").get()).toEqual({ n: 0 });
});

test("google duplicate decision is refused without changing its committed inverse", async () => {
  const { db, state, event, inverse } = fixture();
  const once = { ...event, dedupeKey: "google-call" };
  const receipt = await state.commitGoogleDecision(once, inverse);
  await expectRejection(
    state.commitGoogleDecision(once, inverse),
    "Google decision already committed",
  );
  expect(db.query("SELECT id FROM governance_events").all()).toEqual([{ id: receipt.eventId }]);
  expect(db.query("SELECT inverse_id,state,decision_event_id FROM google_inverses").all()).toEqual([
    { inverse_id: "inverse", state: "prepared", decision_event_id: receipt.eventId },
  ]);
});
test("google state refuses missing sessions and expired incoming locks without claiming another draft", async () => {
  const { db, state, lock, now } = fixture();
  await expectRejection(
    state.acquireSendLock({ ...lock, sessionId: "missing" }),
    "Google state requires a persisted session",
  );
  await expectRejection(
    state.acquireSendLock({ ...lock, createdAt: now - 2000, expiresAt: now - 1000 }),
    "Google send lock already expired",
  );
  expect(db.query("SELECT COUNT(*) AS n FROM google_send_locks").get()).toEqual({ n: 0 });
  expect(await state.acquireSendLock(lock)).toBe("acquired");
});

for (const kind of ["other_operation", "declined", "refused"] as const)
  test(`google inverse gate refuses outward ${kind}`, async () => {
    const f = fixture();
    // A trash with an inverse is a reversible action (#6003): an approved outward event carries none.
    const operation =
      kind === "other_operation" ? ("gmail.trash" as const) : ("gmail.draft.save" as const);
    const event: GoogleDecisionEvent = {
      kind: "outward_action",
      sessionId: "ithaca",
      turnId: "turn",
      actor: "interactive",
      model: null,
      profile: null,
      payload: {
        tool: "gmail_draft",
        action: "google_write",
        input: "{}",
        inputTruncated: false,
        target: null,
        historyRewrite: false,
        tainted: false,
        decision: kind === "other_operation" ? "approved" : kind,
        rule: null,
        google: { callId: "call", operation, effect: "irreversible" },
      },
    };
    await expect(
      f.state.commitGoogleDecision(event, { ...f.inverse, operation }),
      `INVERSE_GATE_${kind.toUpperCase()}`,
    ).rejects.toThrow("inverse mismatch");
    expect(f.db.query("SELECT * FROM google_inverses").all()).toEqual([]);
    expect(f.db.query("SELECT * FROM governance_events").all()).toEqual([]);
  });

test("google modify inverse records each changed message in call order, settles every prepared one unknown to exactly those at host start, a draft save too, and confirms whole (#5520, #5577)", async () => {
  const { db, state, event, inverse } = fixture();
  const undo = (id: string) => ({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  const commit = (
    inverseId: string,
    operation: "gmail.modify" | "gmail.draft.save" = "gmail.modify",
  ) =>
    state.commitGoogleDecision(
      {
        ...event,
        payload: { ...event.payload, callId: inverseId, inverseId, operation },
      } as GoogleDecisionEvent,
      {
        ...inverse,
        callId: inverseId,
        inverseId,
        operation,
        snapshot: null,
        ...(operation === "gmail.modify"
          ? {
              inverse: { kind: "gmail.modify", changes: ["hall", "loom", "swine"].map(undo) },
              precondition: { before: [] },
            }
          : {}),
      },
    );
  const rows = () =>
    (
      db
        .query("SELECT inverse_id,state,inverse_json FROM google_inverses ORDER BY inverse_id")
        .all() as { inverse_id: string; state: string; inverse_json: string }[]
    ).map((row) => [row.inverse_id, row.state, JSON.parse(row.inverse_json)]);
  await commit("interrupted");
  await expectRejection(
    state.recordInverseChange("ithaca", "interrupted", "loom"),
    "A write records only its next planned message as changed",
    "MODIFY_RECORD_ONLY_NEXT",
  );
  await state.recordInverseChange("ithaca", "interrupted", "hall");
  await state.recordInverseChange("ithaca", "interrupted", "loom");
  await expectRejection(
    state.recordInverseChange("ithaca", "interrupted", "loom"),
    "A write records only its next planned message as changed",
    "MODIFY_RECORD_ONCE",
  );
  await commit("untouched");
  await commit("draft", "gmail.draft.save");
  await expectRejection(
    state.recordInverseChange("ithaca", "draft", "hall"),
    "Only a prepared, live modify or trash inverse records a change",
    "MODIFY_RECORD_MODIFY_ONLY",
  );
  // Every prepared write settles, one with no recorded call included: its first call may have run. A draft save keeps
  // what it recorded and gains no id Google never answered with (#5577).
  expect(await state.settleInterruptedInversesAtHostStart(), "MODIFY_SETTLED_COUNT").toEqual({
    settled: 3,
    settledUndos: 0,
    unreadable: [],
    unreadableUndos: [],
  });
  expect(rows(), "MODIFY_SETTLED_AT_HOST_START").toEqual([
    ["draft", "unknown", inverse.inverse],
    [
      "interrupted",
      "unknown",
      {
        kind: "gmail.modify",
        changes: [undo("hall"), undo("loom")],
        unknown_message_ids: ["swine"],
      },
    ],
    [
      "untouched",
      "unknown",
      { kind: "gmail.modify", changes: [], unknown_message_ids: ["hall", "loom", "swine"] },
    ],
  ]);
  // Settling again changes nothing, and a settled row records no further change.
  expect(await state.settleInterruptedInversesAtHostStart(), "MODIFY_SETTLE_IDEMPOTENT").toEqual({
    settled: 0,
    settledUndos: 0,
    unreadable: [],
    unreadableUndos: [],
  });
  await expectRejection(
    state.recordInverseChange("ithaca", "interrupted", "swine"),
    "Only a prepared, live modify or trash inverse records a change",
    "MODIFY_SETTLED_RECORDS_NOTHING",
  );
  // A confirmed modify keeps its whole inverse, without its record of the calls.
  await commit("whole");
  for (const id of ["hall", "loom", "swine"])
    await state.recordInverseChange("ithaca", "whole", id);
  await state.confirmInverse("ithaca", "whole");
  // One whose outcome turned unknown in the running process keeps only the calls it recorded.
  await commit("thrown");
  await state.recordInverseChange("ithaca", "thrown", "hall");
  await state.markInverseUnknown("ithaca", "thrown");
  expect(
    rows().filter(([id]) => id === "whole" || id === "thrown"),
    "MODIFY_CONFIRMED_WHOLE_UNKNOWN_RECORDED",
  ).toEqual([
    [
      "thrown",
      "unknown",
      { kind: "gmail.modify", changes: [undo("hall")], unknown_message_ids: ["loom", "swine"] },
    ],
    ["whole", "confirmed", { kind: "gmail.modify", changes: ["hall", "loom", "swine"].map(undo) }],
  ]);
});

// ------------------------------------------------------------------ #5604: the host instance lease

const DAY = 86_400_000;
/**
 * The rows host start settles or drops, by name: each inverse's state, and the send locks, allowances, grants and
 * pending read answers left.
 */
type HostRows = {
  inverses: Record<string, string>;
  locks: string[];
  allowances: string[];
  grants: string[];
  answers: string[];
};

/** A read answer the host recorded and the owner has not chosen yet (#5388): pending, never shown. */
const pendingAnswer = (id: string, at: number): GoogleReadAnswered => ({
  id,
  sessionId: "ithaca",
  turnId: "turn",
  at,
  operation: "gmail.search",
  tool: "search_threads",
  choice: "ALLOW_ONCE",
  answeredBy: { kind: "grant", id: "grant-loom" },
  approval: {
    request: "read",
    operation: "gmail.search",
    tool: "search_threads",
    arguments: { query: "from:penelope" },
    choices: ["ALLOW_ONCE"],
    message: "Penelope waits at the loom",
    sessionGrant: false,
  },
});

/**
 * One database that hosts share (#5604), on a clock the test sets. `work` leaves the live state one host's own work
 * holds, as that host writes it: a prepared write, an undo running, a send lock, a session allowance, a read grant
 * and a read answer waiting to be chosen (a null epoch: written before the lease). `start` is one host's start as the
 * app runs it, its renewals and prunes on a scheduler the test fires.
 */
function sharedDatabase() {
  const f = fixture();
  const host = { clock: f.now };
  const allowances = createGoogleAllowances(f.db, f.writer);
  const readGrants = createGoogleReadGrants(f.db, f.writer);
  const log: string[] = [];
  let drafts = 0;
  const work = async (epoch: string | null) => {
    const tag = epoch ?? "unleased";
    await createGoogleReadGrants(f.db, f.writer, undefined, {
      ...(epoch ? { hostEpoch: epoch } : {}),
    }).recordAnswer(pendingAnswer(`answer-${tag}`, f.now));
    const state = createGoogleStateWrites(f.db, f.writer, epoch ?? undefined);
    const commit = (inverseId: string) =>
      state.commitGoogleDecision(
        { ...f.event, payload: { ...f.event.payload, callId: inverseId, inverseId } },
        { ...f.inverse, callId: inverseId, inverseId, expiresAt: f.now + 6 * DAY },
      );
    await commit(`prepared-${tag}`);
    await commit(`undoing-${tag}`);
    await state.confirmInverse("ithaca", `undoing-${tag}`, {
      id: "r123",
      fingerprint: "a".repeat(64),
    });
    expect(await state.claimInverseUndo("ithaca", `undoing-${tag}`, `undo-${tag}`)).toBe(true);
    expect(
      await state.acquireSendLock({
        ...f.lock,
        cardId: `card-${tag}`,
        draftId: `r${++drafts}`,
        hostEpoch: epoch ?? "unleased",
        expiresAt: f.now + DAY,
      }),
    ).toBe("acquired");
    f.db
      .query(`INSERT INTO google_session_allowances (session_id,principal_id,brain_id,account_identity,operation,
        entity,host_epoch,policy_hash,granted_card_id,granted_at,expires_at,remaining_items)
        VALUES ('ithaca','odysseus','brain','resolved-ithaca','gmail.modify',?,?,'policy',?,?,?,100)`)
      .run(`allowance-${tag}`, epoch ?? "unleased", `card-${tag}`, f.now, f.now + DAY);
    f.db
      .query(`INSERT INTO google_read_grants (id,session_id,principal_id,brain_id,account_identity,operation,
        host_epoch,policy_hash,granted_at,expires_at,answered_count)
        VALUES (?,'ithaca',?,'brain','resolved-ithaca','gmail.search',?,'policy',?,?,0)`)
      .run(`grant-${tag}`, `principal-${tag}`, epoch ?? "unleased", f.now, f.now + DAY);
  };
  /** `leased: false` runs the start's steps without its own lease, so no lapsed lease row is removed first. */
  const start = async (epoch: string, { leased = true } = {}) => {
    const timers: { check: () => unknown; ms: number }[] = [];
    const every: Every = (check, ms) => {
      const timer = { check, ms };
      timers.push(timer);
      return () => {
        timers.splice(timers.indexOf(timer), 1);
      };
    };
    const startup = await initializeGoogleWrites(
      createGoogleStateWrites(f.db, f.writer, epoch),
      (message) => log.push(message),
      () => allowances.clearOldEpochs(epoch, host.clock),
      {
        ...(leased ? { lease: createGoogleHostLease(f.db, epoch, f.writer) } : {}),
        // As the app does: stopped hosts' read grants and pending answers go once the lease is held (#5604 item 29).
        clearOldReads: () => readGrants.clearOldEpochs(epoch, host.clock),
        now: () => host.clock,
        every,
      },
    );
    cleanups.unshift(() => startup.close());
    /** Fires this host's lease renewal now, and waits for it. */
    const renew = async () => {
      const renewals = timers.filter((timer) => timer.ms === GOOGLE_HOST_LEASE_RENEW_MS);
      expect(renewals, "LEASE_RENEWED_ON_ITS_TIMER").toHaveLength(1);
      await renewals[0]!.check();
    };
    return { startup, renew };
  };
  const rows = (): HostRows => ({
    inverses: Object.fromEntries(
      (
        f.db.query("SELECT inverse_id,state FROM google_inverses").all() as {
          inverse_id: string;
          state: string;
        }[]
      ).map((row) => [row.inverse_id, row.state]),
    ),
    locks: (
      f.db.query("SELECT card_id FROM google_send_locks ORDER BY card_id").all() as {
        card_id: string;
      }[]
    ).map((row) => row.card_id),
    allowances: (
      f.db.query("SELECT entity FROM google_session_allowances ORDER BY entity").all() as {
        entity: string;
      }[]
    ).map((row) => row.entity),
    grants: (
      f.db.query("SELECT id FROM google_read_grants ORDER BY id").all() as { id: string }[]
    ).map((row) => row.id),
    answers: (
      f.db.query("SELECT id FROM google_read_answers WHERE selected=0 ORDER BY id").all() as {
        id: string;
      }[]
    ).map((row) => row.id),
  });
  /** Whether each of a host's six rows is still as its work left it. */
  const held = (tag: string, now = rows()) => ({
    prepared: now.inverses[`prepared-${tag}`] === "prepared",
    undoing: now.inverses[`undoing-${tag}`] === "undoing",
    lock: now.locks.includes(`card-${tag}`),
    allowance: now.allowances.includes(`allowance-${tag}`),
    grant: now.grants.includes(`grant-${tag}`),
    answer: now.answers.includes(`answer-${tag}`),
  });
  return { f, host, log, work, start, rows, held, allowances, readGrants };
}

/** Nothing of a host's work is left as it was. */
const GONE = {
  prepared: false,
  undoing: false,
  lock: false,
  allowance: false,
  grant: false,
  answer: false,
};

test("two hosts on one database: the second host's start settles, deletes or drops none of the first host's live state, and settles the state of a host whose lease lapsed (#5604)", async () => {
  const { f, host, work, start, rows, held } = sharedDatabase();
  const first = await start("ithaca");
  expect(first.startup.ready(), "FIRST_HOST_READY").toBe(true);
  await work("ithaca");
  // A host that stopped without a clean shutdown: its lease ran out exactly now.
  await createGoogleHostLease(f.db, "troy", f.writer).acquire(
    host.clock - GOOGLE_HOST_LEASE_TTL_MS,
  );
  await work("troy");
  // Rows written before the lease name no host.
  await work(null);
  const second = await start("aeaea");
  expect(second.startup.ready(), "SECOND_HOST_READY").toBe(true);
  const after = rows();
  expect(held("ithaca", after).prepared, "SECOND_START_KEEPS_LIVE_PREPARED_INVERSE").toBe(true);
  expect(held("ithaca", after).undoing, "SECOND_START_KEEPS_LIVE_UNDOING_INVERSE").toBe(true);
  expect(held("ithaca", after).lock, "SECOND_START_KEEPS_LIVE_SEND_LOCK").toBe(true);
  expect(held("ithaca", after).allowance, "SECOND_START_KEEPS_LIVE_ALLOWANCE").toBe(true);
  expect(held("ithaca", after).grant, "SECOND_START_KEEPS_LIVE_READ_GRANT").toBe(true);
  // A read the first host asked about is still waiting for its answer (#5604 item 29).
  expect(held("ithaca", after).answer, "SECOND_START_KEEPS_LIVE_PENDING_ANSWER").toBe(true);
  expect(after.inverses["prepared-troy"], "SECOND_START_SETTLES_LAPSED_PREPARED_INVERSE").toBe(
    "unknown",
  );
  // An undo that never reached its first request is confirmed again, as before (#4217).
  expect(after.inverses["undoing-troy"], "SECOND_START_SETTLES_LAPSED_UNDOING_INVERSE").toBe(
    "confirmed",
  );
  expect(held("troy", after).lock, "SECOND_START_DELETES_LAPSED_SEND_LOCK").toBe(false);
  expect(held("troy", after).allowance, "SECOND_START_DROPS_LAPSED_ALLOWANCE").toBe(false);
  expect(held("troy", after).grant, "SECOND_START_DROPS_LAPSED_READ_GRANT").toBe(false);
  expect(held("troy", after).answer, "SECOND_START_DELETES_LAPSED_PENDING_ANSWER").toBe(false);
  // The upgrade's one-time residual: a row with no host is settled or dropped as before the lease.
  expect(
    [
      after.inverses["prepared-unleased"],
      after.inverses["undoing-unleased"],
      held("unleased", after),
    ],
    "SECOND_START_SETTLES_UNLEASED_ROWS",
  ).toEqual(["unknown", "confirmed", GONE]);
});

test("a host's lease lives until exactly its expiry, its renewal extends it, and a clean shutdown expires it at once (#5604)", async () => {
  const { host, work, start, held } = sharedDatabase();
  const T = host.clock;
  const live = {
    prepared: true,
    undoing: true,
    lock: true,
    allowance: true,
    grant: true,
    answer: true,
  };
  const ithaca = await start("ithaca");
  await work("ithaca");
  const quiet = await start("ogygia");
  await work("ogygia");
  // Never renewed: the scheduler stays still.
  host.clock = T + GOOGLE_HOST_LEASE_TTL_MS - 1;
  await start("probe-before-expiry");
  expect(held("ogygia"), "LEASE_LIVE_UNTIL_EXPIRY").toEqual(live);
  await ithaca.renew();
  // At its expiry exactly; a start's own lease would remove the lapsed row first, so this one runs without one.
  host.clock = T + GOOGLE_HOST_LEASE_TTL_MS;
  await start("probe-at-expiry", { leased: false });
  expect(held("ogygia"), "LEASE_LAPSES_AT_EXPIRY").toEqual(GONE);
  expect(held("ithaca"), "LEASE_RENEWAL_EXTENDS_IT").toEqual(live);
  expect(quiet.startup.ready(), "UNRENEWED_HOST_STILL_RUNS").toBe(true);
  // A clean shutdown: the next start, at the same moment, settles what the host left.
  await ithaca.startup.close();
  await start("probe-after-release");
  expect(held("ithaca"), "LEASE_RELEASED_AT_SHUTDOWN").toEqual(GONE);
});

test("a host says when its lease had lapsed before a renewal, or could not be renewed or released, and keeps running (#5604)", async () => {
  const { f, host, log, start } = sharedDatabase();
  const T = host.clock;
  const ithaca = await start("ithaca");
  host.clock = T + GOOGLE_HOST_LEASE_TTL_MS;
  await ithaca.renew();
  expect(
    log.filter((line) => line.includes("lease had lapsed")),
    "LEASE_LAPSE_LOGGED",
  ).toHaveLength(1);
  // Renewed, it is live again for its whole lifetime.
  expect(
    f.db.query("SELECT expires_at FROM google_host_leases WHERE host_epoch='ithaca'").get(),
    "LEASE_RENEWED_FROM_NOW",
  ).toEqual({ expires_at: T + 2 * GOOGLE_HOST_LEASE_TTL_MS });
  f.db.exec(
    "CREATE TRIGGER lease_down BEFORE UPDATE ON google_host_leases BEGIN SELECT RAISE(ABORT,'injected lease failure'); END",
  );
  await ithaca.renew();
  await ithaca.renew();
  expect(
    log.filter((line) => line.includes("lease could not be renewed")),
    "LEASE_RENEWAL_FAILURE_LOGGED_ONCE",
  ).toHaveLength(1);
  expect(ithaca.startup.ready(), "LEASE_RENEWAL_FAILURE_RESTRICTS_NOTHING").toBe(true);
  await ithaca.startup.close();
  expect(
    log.filter((line) => line.includes("lease could not be released")),
    "LEASE_RELEASE_FAILURE_LOGGED",
  ).toHaveLength(1);
});

test("host start removes stopped hosts' read grants and pending read answers only once it holds its lease, and a failure there restricts nothing (#5604 item 29)", async () => {
  const { f, host, log } = sharedDatabase();
  const steps: string[] = [];
  const lease = createGoogleHostLease(f.db, "ithaca", f.writer);
  let leaseDown = true;
  const startup = await initializeGoogleWrites(
    createGoogleStateWrites(f.db, f.writer, "ithaca"),
    (message) => log.push(message),
    async () => {},
    {
      lease: {
        ...lease,
        acquire: async (now: number) => {
          if (leaseDown) throw new Error("injected lease failure");
          await lease.acquire(now);
          steps.push("lease");
        },
      },
      clearOldReads: async () => {
        steps.push("reads");
      },
      now: () => host.clock,
      every: () => () => {},
    },
  );
  cleanups.unshift(() => startup.close());
  expect(steps, "READ_CLEANUP_WAITS_FOR_LEASE").toEqual([]);
  leaseDown = false;
  // Start-up's own retry, after its one-second backoff.
  await until(() => startup.ready(), "READ_CLEANUP_RETRY_READY: start-up never retried", 10_000);
  expect(steps, "READ_CLEANUP_ONCE_LEASED").toEqual(["lease", "reads"]);
  // What it removes is never used or shown, so a failure is logged and Google writes still start.
  const failing = await initializeGoogleWrites(
    createGoogleStateWrites(f.db, f.writer, "aeaea"),
    (message) => log.push(message),
    async () => {},
    {
      lease: createGoogleHostLease(f.db, "aeaea", f.writer),
      clearOldReads: async () => {
        throw new Error("injected read cleanup failure");
      },
      now: () => host.clock,
      every: () => () => {},
    },
  );
  cleanups.unshift(() => failing.close());
  expect(failing.ready(), "READ_CLEANUP_FAILURE_RESTRICTS_NOTHING").toBe(true);
  expect(
    log.filter((line) => line.includes("pending read answers")),
    "READ_CLEANUP_FAILURE_LOGGED",
  ).toHaveLength(1);
});

/**
 * The current owner, `odysseus`, whom every host's check below names (#5604 item 49): each check passes its
 * principal test, so what keeps or drops another host's row is its host epoch and that host's lease alone.
 */
function currentOwner(db: Database): void {
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  db.query("UPDATE principals SET id='odysseus' WHERE id=?").run(owner.id);
}
/** One host's check of its own read authority: the same chat, owner, brain, account and policy on every host. */
const readCheck = (hostEpoch: string, now: number, policyHash = "policy") => ({
  sessionId: "ithaca",
  principalId: "odysseus",
  brainId: "brain",
  accountIdentity: "resolved-ithaca",
  hostEpoch,
  policyHash,
  now,
  authorized: true,
});
/** The same check as a write's session allowance runs it, in a tainted chat. */
const allowanceCheck = (hostEpoch: string, now: number) => ({
  ...readCheck(hostEpoch, now),
  tainted: true,
});
const ENTRIES = ["reconcile", "grant", "reserve"] as const;
const LEASES = ["live", "lapsed"] as const;

test("every entry point of another host's check keeps a live host's session allowance and drops a lapsed host's, with only the host epoch varied (#5604 items 30 and 49)", async () => {
  for (const entry of ENTRIES)
    for (const lease of LEASES) {
      const { f, host, allowances } = sharedDatabase();
      currentOwner(f.db);
      const T = host.clock;
      const ithaca = createGoogleHostLease(f.db, "ithaca", f.writer);
      await ithaca.acquire(T);
      await createGoogleHostLease(f.db, "aeaea", f.writer).acquire(T);
      // Aeaea's own allowance: its reservation below passes every check but the one under test.
      await allowances.grant(
        allowanceCheck("aeaea", T),
        "gmail.modify",
        ["label:STARRED"],
        "card-aeaea",
      );
      await allowances.grant(
        allowanceCheck("ithaca", T),
        "gmail.modify",
        ["archive"],
        "card-ithaca",
      );
      // Ithaca stops: its lease ends now.
      if (lease === "lapsed") await ithaca.release(T);
      if (entry === "reconcile") await allowances.reconcile(allowanceCheck("aeaea", T));
      if (entry === "grant")
        await allowances.grant(
          allowanceCheck("aeaea", T),
          "gmail.modify",
          ["label:IMPORTANT"],
          "card-again",
        );
      if (entry === "reserve")
        expect(
          (
            await allowances.reserve(
              allowanceCheck("aeaea", T),
              "gmail.modify",
              ["label:STARRED"],
              1,
            )
          ).map((row) => row.entity),
          `ALLOWANCE_RESERVE_OWN_${lease.toUpperCase()}`,
        ).toEqual(["label:STARRED"]);
      const entities = (
        f.db
          .query("SELECT entity FROM google_session_allowances WHERE host_epoch='ithaca'")
          .all() as {
          entity: string;
        }[]
      ).map((row) => row.entity);
      expect(
        entities,
        `ALLOWANCE_${entry.toUpperCase()}_${lease.toUpperCase()}_FOREIGN_ROW`,
      ).toEqual(lease === "live" ? ["archive"] : []);
    }
});

test("another host's own check leaves a live host's session allowance alone, whatever it finds wrong with its own (#5604 item 30)", async () => {
  const { f, host, allowances } = sharedDatabase();
  currentOwner(f.db);
  const T = host.clock;
  for (const epoch of ["ithaca", "aeaea"])
    await createGoogleHostLease(f.db, epoch, f.writer).acquire(T);
  await allowances.grant(allowanceCheck("ithaca", T), "gmail.modify", ["archive"], "card-ithaca");
  // What aeaea's check finds wrong with its own authority is ithaca's to find for its own.
  await allowances.reconcile({
    ...allowanceCheck("aeaea", T),
    policyHash: "newer-policy",
    tainted: false,
    authorized: false,
  });
  expect(
    allowances.read(allowanceCheck("ithaca", T)).map((row) => row.entity),
    "OWN_CHECK_LEAVES_LIVE_HOSTS_ALLOWANCE",
  ).toEqual(["archive"]);
});

test("every entry point of another host's check keeps a live host's read grant and drops a lapsed host's, with only the host epoch varied (#5604 items 30 and 49)", async () => {
  for (const entry of ENTRIES)
    for (const lease of LEASES) {
      const { f, host, readGrants } = sharedDatabase();
      currentOwner(f.db);
      const T = host.clock;
      const ithaca = createGoogleHostLease(f.db, "ithaca", f.writer);
      await ithaca.acquire(T);
      await createGoogleHostLease(f.db, "aeaea", f.writer).acquire(T);
      // Aeaea's own grant, for another operation: its reservation below passes every check but the one under test.
      await readGrants.grant(readCheck("aeaea", T), "gmail.thread.get", "grant-aeaea");
      await readGrants.grant(readCheck("ithaca", T), "gmail.search", "grant-ithaca");
      if (lease === "lapsed") await ithaca.release(T);
      if (entry === "reconcile") await readGrants.reconcile(readCheck("aeaea", T));
      if (entry === "grant")
        await readGrants.grant(readCheck("aeaea", T), "gmail.thread.get", "grant-again");
      if (entry === "reserve")
        expect(
          (await readGrants.reserve(readCheck("aeaea", T), "gmail.thread.get"))?.id,
          `READ_GRANT_RESERVE_OWN_${lease.toUpperCase()}`,
        ).toBe("grant-aeaea");
      expect(
        f.db.query("SELECT id FROM google_read_grants WHERE host_epoch='ithaca'").all(),
        `READ_GRANT_${entry.toUpperCase()}_${lease.toUpperCase()}_FOREIGN_ROW`,
      ).toEqual(lease === "live" ? [{ id: "grant-ithaca" }] : []);
    }
});

test("another host's reservation never takes a live host's read grant, and its own failing check leaves that grant serving (#5604 items 30 and 49)", async () => {
  const { f, host, readGrants } = sharedDatabase();
  currentOwner(f.db);
  const T = host.clock;
  for (const epoch of ["ithaca", "aeaea"])
    await createGoogleHostLease(f.db, epoch, f.writer).acquire(T);
  await readGrants.grant(readCheck("ithaca", T), "gmail.search", "grant-ithaca");
  await readGrants.grant(readCheck("aeaea", T), "gmail.thread.get", "grant-aeaea");
  // Aeaea's principal and scope are current: it reserves its own grant.
  expect(
    (await readGrants.reserve(readCheck("aeaea", T), "gmail.thread.get"))?.id,
    "OTHER_HOST_RESERVES_ITS_OWN",
  ).toBe("grant-aeaea");
  // The same chat, owner, account, policy and operation as ithaca's grant: only the host epoch differs.
  expect(
    await readGrants.reserve(readCheck("aeaea", T), "gmail.search"),
    "OTHER_HOST_NEVER_RESERVES_LIVE_HOSTS_GRANT",
  ).toBeNull();
  expect(
    f.db.query("SELECT answered_count FROM google_read_grants WHERE id='grant-ithaca'").get(),
    "LIVE_HOSTS_GRANT_UNCHARGED",
  ).toEqual({ answered_count: 0 });
  // What aeaea's check finds wrong with its own authority is ithaca's to find for its own.
  await readGrants.reconcile({
    ...readCheck("aeaea", T),
    accountIdentity: "resolved-aeaea",
    authorized: false,
  });
  expect(
    (await readGrants.reserve(readCheck("ithaca", T), "gmail.search"))?.id,
    "OWN_CHECK_LEAVES_LIVE_HOSTS_READ_GRANT",
  ).toBe("grant-ithaca");
});

// Both under one policy hash (#5604 item 71): then only the host tells the two rows apart. A policy file hashes the
// same in every release, so two hosts on one policy share one hash (#5604 item 72).
test("the same read grant on two running hosts on one policy is two rows: neither host's grant replaces the other's, and a stopped host's goes (#5604 items 30, 62 and 71)", async () => {
  const { f, host, readGrants } = sharedDatabase();
  currentOwner(f.db);
  const T = host.clock;
  for (const epoch of ["ithaca", "aeaea"])
    await createGoogleHostLease(f.db, epoch, f.writer).acquire(T);
  // Troy stopped holding the same grant: its lease lapsed (item 30).
  await createGoogleHostLease(f.db, "troy", f.writer).acquire(T - GOOGLE_HOST_LEASE_TTL_MS);
  await readGrants.grant(readCheck("troy", T, "policy"), "gmail.search", "grant-troy");
  // The same chat, owner, brain, account and operation on each running host.
  await readGrants.grant(readCheck("ithaca", T, "policy"), "gmail.search", "grant-ithaca");
  await readGrants.grant(readCheck("aeaea", T + 1, "policy"), "gmail.search", "grant-aeaea");
  const rows = () =>
    f.db
      .query(
        "SELECT id, host_epoch, policy_hash, granted_at, answered_count FROM google_read_grants ORDER BY id",
      )
      .all();
  expect(rows(), "SAME_READ_GRANT_ONE_ROW_PER_RUNNING_HOST").toEqual([
    {
      id: "grant-aeaea",
      host_epoch: "aeaea",
      policy_hash: "policy",
      granted_at: T + 1,
      answered_count: 0,
    },
    {
      id: "grant-ithaca",
      host_epoch: "ithaca",
      policy_hash: "policy",
      granted_at: T,
      answered_count: 0,
    },
  ]);
  // Each host reserves and lists its own, and only its own is counted.
  expect(
    [
      (await readGrants.reserve(readCheck("ithaca", T, "policy"), "gmail.search"))?.id,
      (await readGrants.reserve(readCheck("aeaea", T, "policy"), "gmail.search"))?.id,
    ],
    "SAME_READ_GRANT_EACH_HOST_RESERVES_ITS_OWN",
  ).toEqual(["grant-ithaca", "grant-aeaea"]);
  expect(
    (rows() as { id: string; answered_count: number }[]).map((row) => [row.id, row.answered_count]),
    "SAME_READ_GRANT_EACH_RESERVATION_COUNTS_ITS_OWN",
  ).toEqual([
    ["grant-aeaea", 1],
    ["grant-ithaca", 1],
  ]);
  expect(
    readGrants
      .list(readCheck("aeaea", T, "policy"))
      .map((grant) => [grant.id, grant.answeredCount]),
    "SAME_READ_GRANT_EACH_HOST_LISTS_ITS_OWN",
  ).toEqual([["grant-aeaea", 1]]);
  // A host granting it again replaces only its own row.
  await readGrants.grant(
    readCheck("ithaca", T + 2, "policy"),
    "gmail.search",
    "grant-ithaca-again",
  );
  expect(
    (rows() as { id: string; answered_count: number }[]).map((row) => [row.id, row.answered_count]),
    "SAME_READ_GRANT_AGAIN_REPLACES_ONLY_ITS_OWN",
  ).toEqual([
    ["grant-aeaea", 1],
    ["grant-ithaca-again", 0],
  ]);
});

test("a policy change only another host saw voids a live host's read grant: P to Q and back to P (#5604 item 47)", async () => {
  const { f, host, readGrants } = sharedDatabase();
  currentOwner(f.db);
  const T = host.clock;
  for (const epoch of ["ithaca", "aeaea"])
    await createGoogleHostLease(f.db, epoch, f.writer).acquire(T);
  // Aeaea has seen policy P.
  await readGrants.reconcile(readCheck("aeaea", T, "P"));
  await readGrants.grant(readCheck("ithaca", T, "P"), "gmail.search", "grant-ithaca");
  // The policy becomes Q; only aeaea checks while it holds.
  await readGrants.reconcile(readCheck("aeaea", T, "Q"));
  // Item 30 stands: aeaea's own check deletes none of ithaca's rows.
  expect(
    f.db.query("SELECT id FROM google_read_grants WHERE host_epoch='ithaca'").all(),
    "POLICY_CHANGE_LEAVES_LIVE_HOSTS_ROW",
  ).toEqual([{ id: "grant-ithaca" }]);
  // Back to P: ithaca's grant was issued before the change aeaea saw, and never serves or lists again.
  expect(
    readGrants.list(readCheck("ithaca", T, "P")),
    "POLICY_CHANGE_ANOTHER_HOST_SAW_UNLISTS_GRANT",
  ).toEqual([]);
  expect(
    await readGrants.reserve(readCheck("ithaca", T, "P"), "gmail.search"),
    "POLICY_CHANGE_ANOTHER_HOST_SAW_VOIDS_GRANT",
  ).toBeNull();
  // A grant issued after the change serves.
  await readGrants.grant(readCheck("ithaca", T, "P"), "gmail.search", "grant-after");
  expect(
    (await readGrants.reserve(readCheck("ithaca", T, "P"), "gmail.search"))?.id,
    "GRANT_AFTER_POLICY_CHANGE_SERVES",
  ).toBe("grant-after");
  expect(
    f.db
      .query("SELECT generation, host_epoch FROM google_read_policy_changes WHERE brain_id='brain'")
      .get(),
    "POLICY_CHANGE_RECORDED_BRAIN_WIDE",
  ).toEqual({ generation: 1, host_epoch: "aeaea" });
});

/**
 * `db` as one host's connection sees it, with `before` run just before each statement that reads read grants: what
 * another connection commits then lands between whatever the host read earlier and that read.
 */
function beforeGrantsRead(db: Database, before: () => void): Database {
  const readsGrants = /^\s*SELECT\b[\s\S]*\bFROM\s+google_read_grants\b/;
  const bound = (target: object, key: PropertyKey) => {
    const value: unknown = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  };
  return new Proxy(db, {
    get(target, key) {
      if (key !== "query") return bound(target, key);
      return (sql: string) => {
        const statement = target.query(sql);
        if (!readsGrants.test(sql)) return statement;
        return new Proxy(statement, {
          get(inner, name) {
            const value = bound(inner, name);
            if ((name !== "all" && name !== "get") || typeof value !== "function") return value;
            return (...args: unknown[]) => {
              before();
              return (value as (...a: unknown[]) => unknown)(...args);
            };
          },
        });
      };
    },
  });
}

test("the grant list reads the brain's policy count with the grants: a change another host saw just before the grants are read unlists the grants issued before it (#5604 item 47)", async () => {
  const { f, host, readGrants } = sharedDatabase();
  currentOwner(f.db);
  const T = host.clock;
  for (const epoch of ["ithaca", "aeaea"])
    await createGoogleHostLease(f.db, epoch, f.writer).acquire(T);
  // Aeaea, another host on its own connection, has seen policy P.
  const other = createUiDb(f.db.filename);
  cleanups.unshift(async () => other.close());
  const aeaea = createGoogleReadGrants(other);
  await aeaea.reconcile(readCheck("aeaea", T, "P"));
  await readGrants.grant(readCheck("ithaca", T, "P"), "gmail.search", "grant-ithaca");
  let armed = false,
    landed = false;
  // The policy becomes Q and back to P just before ithaca's list reads its grants; only aeaea checks meanwhile. Its
  // procedures run on its connection with nothing awaited, so each commits before it returns.
  const listing = createGoogleReadGrants(
    beforeGrantsRead(f.db, () => {
      if (!armed) return;
      armed = false;
      void aeaea.reconcile(readCheck("aeaea", T, "Q"));
      void aeaea.reconcile(readCheck("aeaea", T, "P"));
      landed = true;
    }),
    f.writer,
  );
  expect(
    listing.list(readCheck("ithaca", T, "P")).map((grant) => grant.id),
    "LIST_ONE_SNAPSHOT_LISTS_CURRENT_GRANT",
  ).toEqual(["grant-ithaca"]);
  armed = true;
  expect(
    listing.list(readCheck("ithaca", T, "P")),
    "LIST_ONE_SNAPSHOT_UNLISTS_GRANT_BEFORE_CHANGE",
  ).toEqual([]);
  expect(landed, "the change landed during the listing").toBe(true);
  expect(
    f.db.query("SELECT generation FROM google_read_policy_changes WHERE brain_id='brain'").get(),
    "LIST_ONE_SNAPSHOT_CHANGE_RECORDED",
  ).toEqual({ generation: 2 });
});

test("two hosts on one policy void no read grant, and a host's first look compares with each other host's last: the same policy is no change, another voids every host's grant issued before (#5604 items 47 and 72)", async () => {
  const { f, host, readGrants } = sharedDatabase();
  currentOwner(f.db);
  const T = host.clock;
  for (const epoch of ["ithaca", "aeaea", "circe"])
    await createGoogleHostLease(f.db, epoch, f.writer).acquire(T);
  // Ithaca's first look, with no other host's to compare with, is no change.
  await readGrants.grant(readCheck("ithaca", T, "P"), "gmail.search", "grant-ithaca");
  // Aeaea's first look on the same policy is no change either, and the two hosts' turns alternate on it.
  for (let round = 0; round < 2; round++) {
    await readGrants.reconcile(readCheck("aeaea", T, "P"));
    await readGrants.reconcile(readCheck("ithaca", T, "P"));
  }
  expect(
    (await readGrants.reserve(readCheck("ithaca", T, "P"), "gmail.search"))?.id,
    "TWO_HOSTS_ONE_POLICY_VOID_NOTHING",
  ).toBe("grant-ithaca");
  expect(
    f.db.query("SELECT COUNT(*) AS n FROM google_read_policy_changes").get(),
    "TWO_HOSTS_ONE_POLICY_RECORD_NO_CHANGE",
  ).toEqual({ n: 0 });
  // Circe starts on Q: its first look differs from the others' last, so it is a change, and ithaca's grant issued
  // before it never serves again, though ithaca itself still sees P.
  await readGrants.reconcile(readCheck("circe", T, "Q"));
  expect(
    f.db
      .query("SELECT generation, host_epoch FROM google_read_policy_changes WHERE brain_id='brain'")
      .get(),
    "FIRST_LOOK_ON_ANOTHER_POLICY_IS_A_CHANGE",
  ).toEqual({ generation: 1, host_epoch: "circe" });
  expect(
    await readGrants.reserve(readCheck("ithaca", T, "P"), "gmail.search"),
    "FIRST_LOOK_ON_ANOTHER_POLICY_VOIDS_GRANT",
  ).toBeNull();
});

test("host start forgets the policy a stopped host last saw (#5604 item 47)", async () => {
  const { f, host, start, readGrants } = sharedDatabase();
  currentOwner(f.db);
  const T = host.clock;
  await createGoogleHostLease(f.db, "troy", f.writer).acquire(T - GOOGLE_HOST_LEASE_TTL_MS);
  await readGrants.reconcile(readCheck("troy", T));
  await start("ithaca");
  await readGrants.reconcile(readCheck("ithaca", T));
  expect(
    f.db.query("SELECT host_epoch FROM google_read_policy_views ORDER BY host_epoch").all(),
    "START_FORGETS_STOPPED_HOSTS_POLICY_VIEW",
  ).toEqual([{ host_epoch: "ithaca" }]);
});

test("a credential change voids every host's read grants, a live host's included (#5604 item 50)", async () => {
  const { f, host } = sharedDatabase();
  currentOwner(f.db);
  const T = host.clock;
  for (const epoch of ["ithaca", "aeaea"])
    await createGoogleHostLease(f.db, epoch, f.writer).acquire(T);
  // Two processes, each with its own store.
  const ithaca = createGoogleReadGrants(f.db, f.writer),
    aeaea = createGoogleReadGrants(f.db, f.writer);
  await ithaca.grant(readCheck("ithaca", T), "gmail.search", "grant-ithaca");
  // Aeaea finds the shared credential changed, as `context` (read-approvals.ts) does, and voids the brain's grants.
  await aeaea.invalidate("brain");
  expect(
    f.db.query("SELECT id FROM google_read_grants").all(),
    "CREDENTIAL_CHANGE_VOIDS_LIVE_HOSTS_GRANT",
  ).toEqual([]);
  expect(
    await ithaca.reserve(readCheck("ithaca", T), "gmail.search"),
    "CREDENTIAL_CHANGE_LIVE_HOST_RESERVES_NOTHING",
  ).toBeNull();
});

test("a send lock whose host holds a live lease holds its draft against another host's send card; a lapsed host's lock is replaced (#5604 item 31)", async () => {
  const { f } = sharedDatabase();
  const ithaca = createGoogleHostLease(f.db, "ithaca", f.writer);
  await ithaca.acquire(Date.now());
  const locks = () =>
    f.db.query("SELECT card_id, host_epoch FROM google_send_locks ORDER BY card_id").all();
  expect(
    await f.state.acquireSendLock({ ...f.lock, hostEpoch: "ithaca" }),
    "LIVE_HOST_TAKES_SEND_LOCK",
  ).toBe("acquired");
  const aeaea = { ...f.lock, sessionId: "aeaea", cardId: "card-aeaea", hostEpoch: "aeaea" };
  expect(
    await f.state.acquireSendLock(aeaea),
    "LIVE_HOSTS_SEND_LOCK_HOLDS_AGAINST_ANOTHER_HOST",
  ).toBe("draft_locked");
  expect(locks(), "LIVE_HOSTS_SEND_LOCK_KEPT").toEqual([{ card_id: "card", host_epoch: "ithaca" }]);
  // Ithaca shuts down cleanly: its lease ends at once, and its lock no longer holds the draft.
  await ithaca.release(Date.now());
  expect(await f.state.acquireSendLock(aeaea), "LAPSED_HOSTS_SEND_LOCK_REPLACED").toBe("acquired");
  expect(locks(), "LAPSED_HOSTS_SEND_LOCK_GONE").toEqual([
    { card_id: "card-aeaea", host_epoch: "aeaea" },
  ]);
});

test("hosts racing on their own connections for one draft's send lock: exactly one card takes it, every other is refused, none fails (#5604 items 31 and 49)", async () => {
  const { f } = sharedDatabase();
  const HOSTS = ["ithaca", "aeaea", "ogygia", "scheria"];
  // Each host commits through its own write connection, as separate processes do.
  const writers = HOSTS.map(() => openSqliteWriter(f.db));
  cleanups.unshift(async () => {
    for (const writer of writers) await writer.close();
  });
  const states = HOSTS.map((epoch, at) => createGoogleStateWrites(f.db, writers[at], epoch));
  const now = Date.now();
  for (const epoch of HOSTS) await createGoogleHostLease(f.db, epoch, f.writer).acquire(now);
  // A host that stopped without a clean shutdown: its lease ran out, so each racer may replace its lock.
  await createGoogleHostLease(f.db, "troy", f.writer).acquire(now - GOOGLE_HOST_LEASE_TTL_MS);
  // Every connection open before the race, so the race is between commits.
  await Promise.all(states.map((state) => state.releaseSendLock("ithaca", "warm-up")));
  for (let round = 0; round < 25; round++) {
    const draftId = `r${round}`;
    f.db
      .query(`INSERT INTO google_send_locks (session_id,card_id,turn_id,principal_id,brain_id,account,draft_id,host_epoch,
        created_at,expires_at) VALUES ('aeaea',?,'turn','odysseus','brain','mail',?,'troy',?,?)`)
      .run(`card-troy-${round}`, draftId, now, now + DAY);
    const outcomes = await Promise.allSettled(
      states.map((state, at) =>
        state.acquireSendLock({
          ...f.lock,
          sessionId: at % 2 ? "aeaea" : "ithaca",
          cardId: `card-${HOSTS[at]}-${round}`,
          draftId,
          hostEpoch: HOSTS[at]!,
          createdAt: now,
          expiresAt: now + DAY,
        }),
      ),
    );
    const answers = outcomes.map((outcome) =>
      outcome.status === "fulfilled" ? outcome.value : `failed: ${String(outcome.reason)}`,
    );
    expect([...answers].sort(), `SEND_LOCK_RACE_ONE_CARD_TAKES_IT round ${round}`).toEqual([
      "acquired",
      "draft_locked",
      "draft_locked",
      "draft_locked",
    ]);
    expect(
      f.db.query("SELECT card_id FROM google_send_locks WHERE draft_id=?").all(draftId),
      `SEND_LOCK_RACE_ONE_ROW round ${round}`,
    ).toEqual([{ card_id: `card-${HOSTS[answers.indexOf("acquired")]}-${round}` }]);
  }
});

test("a send lock acquisition that fails part way changes nothing: a lapsed host's lock it would replace stays (#5604 items 31 and 49)", async () => {
  const { f } = sharedDatabase();
  const now = Date.now();
  await createGoogleHostLease(f.db, "troy", f.writer).acquire(now - GOOGLE_HOST_LEASE_TTL_MS);
  f.db
    .query(`INSERT INTO google_send_locks (session_id,card_id,turn_id,principal_id,brain_id,account,draft_id,host_epoch,
      created_at,expires_at) VALUES ('aeaea','card-troy','turn','odysseus','brain','mail','r123','troy',?,?)`)
    .run(now, now + DAY);
  // The new lock cannot be written, after the lapsed one was removed in the same acquisition.
  f.db.exec(
    "CREATE TRIGGER lock_down BEFORE INSERT ON google_send_locks BEGIN SELECT RAISE(ABORT,'injected lock failure'); END",
  );
  await expectRejection(
    f.state.acquireSendLock({ ...f.lock, hostEpoch: "ithaca", expiresAt: now + DAY }),
    "injected lock failure",
    "SEND_LOCK_INJECTED_FAILURE_REJECTS",
  );
  expect(
    f.db.query("SELECT card_id FROM google_send_locks").all(),
    "SEND_LOCK_FAILED_ACQUISITION_ROLLS_BACK",
  ).toEqual([{ card_id: "card-troy" }]);
});

test("a draft write on one host respects another host's send lock while that host's lease is live (#5604 item 31)", async () => {
  const { f } = sharedDatabase();
  const ithaca = createGoogleHostLease(f.db, "ithaca", f.writer);
  await ithaca.acquire(Date.now());
  await f.state.acquireSendLock({ ...f.lock, hostEpoch: "ithaca" });
  const locked = (epoch: string) =>
    isDraftSendLocked(f.db, "brain", "mail", "r123", epoch, Date.now());
  expect(locked("aeaea"), "LIVE_HOSTS_SEND_LOCK_HOLDS_ANOTHER_HOSTS_DRAFT_WRITE").toBe(true);
  expect(locked("ithaca"), "OWN_SEND_LOCK_HOLDS_DRAFT_WRITE").toBe(true);
  await ithaca.release(Date.now());
  expect(locked("aeaea"), "LAPSED_HOSTS_SEND_LOCK_FREES_DRAFT_WRITE").toBe(false);
  // A host's own lock binds its own draft writes, whatever its lease.
  expect(locked("ithaca"), "OWN_SEND_LOCK_HOLDS_WITHOUT_LEASE").toBe(true);
});

test("a host's state reads send locks synchronously: its draft check holds what isDraftSendLocked holds, a state naming no host is held by every unexpired lock, and a card holds only its own row (#5604 item 63, I1 D10)", async () => {
  const f = fixture();
  // A send card on a host with no live lease: it holds its own host's draft writes, not another running host's.
  await f.state.acquireSendLock({ ...f.lock, hostEpoch: "ithaca" });
  const at = Date.now();
  const states = [
    createGoogleStateWrites(f.db, f.writer, "ithaca"),
    createGoogleStateWrites(f.db, f.writer, "aeaea"),
    createGoogleStateWrites(f.db, f.writer),
  ];
  expect(
    states.map((state) => state.draftSendLocked("brain", "mail", "r123", at)),
    "STATE_DRAFT_LOCK_AS_ITS_HOST_SEES_IT",
  ).toEqual([true, false, true]);
  expect(
    [
      f.state.holdsSendLock("ithaca", "card", "r123", at),
      f.state.holdsSendLock("ithaca", "card", "r123", f.lock.expiresAt),
      f.state.holdsSendLock("ithaca", "other-card", "r123", at),
    ],
    "SEND_CARD_HOLDS_ITS_OWN_UNEXPIRED_ROW",
  ).toEqual([true, false, false]);
  // The card's lock ended and another card took the draft: the draft is held, but not by this card.
  f.db.query("DELETE FROM google_send_locks").run();
  await f.state.acquireSendLock({
    ...f.lock,
    sessionId: "aeaea",
    cardId: "card-aeaea",
    hostEpoch: "ithaca",
  });
  expect(
    [
      states[0]!.draftSendLocked("brain", "mail", "r123", at),
      f.state.holdsSendLock("ithaca", "card", "r123", at),
    ],
    "SEND_LOCK_TAKEN_BY_ANOTHER_CARD_IS_NOT_THIS_CARDS",
  ).toEqual([true, false]);
  // A card of the same id in another chat is not this card either (#5604 item 73): its own row names its chat.
  f.db.query("DELETE FROM google_send_locks").run();
  await f.state.acquireSendLock({ ...f.lock, sessionId: "aeaea", hostEpoch: "ithaca" });
  expect(
    [
      f.state.holdsSendLock("ithaca", f.lock.cardId, "r123", at),
      f.state.holdsSendLock("aeaea", f.lock.cardId, "r123", at),
    ],
    "SEND_LOCK_SAME_CARD_ID_IN_ANOTHER_CHAT_IS_NOT_THIS_CARDS",
  ).toEqual([false, true]);
});

test("an inverse a departed host wrote, claimed for undo by a live host, is the live host's: a further start keeps the claim (#5604 item 32)", async () => {
  const { f, host, start } = sharedDatabase();
  // Troy wrote and confirmed it, then stopped without a clean shutdown: its lease ran out exactly now.
  await createGoogleHostLease(f.db, "troy", f.writer).acquire(
    host.clock - GOOGLE_HOST_LEASE_TTL_MS,
  );
  const troy = createGoogleStateWrites(f.db, f.writer, "troy");
  await troy.commitGoogleDecision(f.event, f.inverse);
  await troy.confirmInverse("ithaca", "inverse", { id: "r123", fingerprint: "a".repeat(64) });
  await start("ithaca");
  const ithaca = createGoogleStateWrites(f.db, f.writer, "ithaca");
  expect(
    await ithaca.claimInverseUndo("ithaca", "inverse", "undo-ithaca"),
    "LIVE_HOST_CLAIMS_DEPARTED_HOSTS_INVERSE",
  ).toBe(true);
  await ithaca.markUndoDispatching("ithaca", "inverse", "undo-ithaca");
  await start("aeaea");
  expect(
    f.db
      .query(
        "SELECT state, host_epoch, json_extract(inverse_json,'$.undo.call_id') AS claim FROM google_inverses WHERE inverse_id='inverse'",
      )
      .get(),
    "FURTHER_START_KEEPS_LIVE_CLAIM",
  ).toEqual({ state: "undoing", host_epoch: "ithaca", claim: "undo-ithaca" });
});

test("host start keeps why and when it set an unreadable row aside beside the row, and a later start keeps both (#5604)", async () => {
  const { db, state } = fixture();
  const T = 1_000_000;
  const orphan = (inverseId: string, rowState: string, json: string) =>
    db
      .query(`INSERT INTO google_inverses (session_id,inverse_id,call_id,turn_id,principal_id,brain_id,
      account_identity,operation,decision_event_id,state,inverse_json,precondition_json,snapshot,created_at,expires_at)
      VALUES ('ithaca',?,?,'turn','odysseus','brain','resolved-ithaca','gmail.modify',1,?,?,'{}',NULL,?,?)`)
      .run(inverseId, `call-${inverseId}`, rowState, json, Date.now(), Date.now() + DAY);
  // A write whose record is not JSON (only a bypassed check stores that), an undo whose claim is not one, and a
  // readable write a stopped host left.
  db.exec("PRAGMA ignore_check_constraints=ON");
  orphan("corrupt", "prepared", '{"kind":"gmail.modify","changes":[');
  db.exec("PRAGMA ignore_check_constraints=OFF");
  orphan("claimless", "undoing", JSON.stringify({ kind: "gmail.modify", changes: [], undo: 7 }));
  orphan("readable", "prepared", JSON.stringify({ kind: "gmail.modify", changes: [] }));
  const causes = () =>
    db
      .query(
        "SELECT inverse_id,state,set_aside_reason,set_aside_at FROM google_inverses ORDER BY inverse_id",
      )
      .all();
  const settled = await state.settleInterruptedInversesAtHostStart(T);
  expect([...settled.unreadable].sort(), "SET_ASIDE_ROWS_NAMED").toEqual(["claimless", "corrupt"]);
  // The host log names each as what it was: an interrupted undo, or a write (#5599 item 37).
  expect(
    settled.unreadableUndos.map((place) => settled.unreadable[place]),
    "SET_ASIDE_UNDOS_NAMED",
  ).toEqual(["claimless"]);
  const stored = [
    {
      inverse_id: "claimless",
      state: "unknown",
      set_aside_reason: "undo_record_unreadable",
      set_aside_at: T,
    },
    {
      inverse_id: "corrupt",
      state: "unknown",
      set_aside_reason: "write_record_unreadable",
      set_aside_at: T,
    },
    { inverse_id: "readable", state: "unknown", set_aside_reason: null, set_aside_at: null },
  ];
  expect(causes(), "SET_ASIDE_CAUSE_STORED").toEqual(stored);
  // A later start skips the rows it set aside, and their causes stay as they were.
  expect(
    await state.settleInterruptedInversesAtHostStart(T + DAY),
    "SET_ASIDE_LATER_START_SKIPS",
  ).toEqual({ settled: 0, settledUndos: 0, unreadable: [], unreadableUndos: [] });
  expect(causes(), "SET_ASIDE_CAUSE_KEPT").toEqual(stored);
});

test("google inverse read-back reads a confirmed record as confirmed only with this write's own result, otherwise unknown (#5604 B item 5)", async () => {
  const { state, event, inverse } = fixture();
  const own = { id: "r123", fingerprint: "a".repeat(64) };
  expect(await state.inverseState("ithaca", "inverse", own), "STATE_READ_BACK_MISSING").toBeNull();
  await state.commitGoogleDecision(event, inverse);
  expect(await state.inverseState("ithaca", "inverse", own), "STATE_READ_BACK_PREPARED").toBe(
    "prepared",
  );
  await state.confirmInverse("ithaca", "inverse", own);
  expect(await state.inverseState("ithaca", "inverse", own), "STATE_READ_BACK_OWN_RESULT").toBe(
    "confirmed",
  );
  // A fingerprint or an id that is not this write's is no match: never read as confirmed.
  for (const [name, other] of [
    ["fingerprint", { ...own, fingerprint: "b".repeat(64) }],
    ["id", { ...own, id: "r456" }],
    ["no result", undefined],
  ] as const)
    expect(
      await state.inverseState("ithaca", "inverse", other),
      `STATE_READ_BACK_MISMATCH_UNKNOWN ${name}`,
    ).toBe("unknown");
  await state.markInverseUnknown("ithaca", "inverse");
  expect(await state.inverseState("ithaca", "inverse", own), "STATE_READ_BACK_UNKNOWN").toBe(
    "unknown",
  );
});

test("google draft record confirmed with another result leaves confirmed when its write is marked unverified; only this write's own stays (#5604 item 35)", async () => {
  const { db, state, event, inverse } = fixture();
  const own = { id: "r123", fingerprint: "a".repeat(64) },
    other = { ...own, fingerprint: "b".repeat(64) };
  /** The record's state and the result it keeps. */
  const row = () => {
    const read = db
      .query(
        "SELECT state,json_extract(inverse_json,'$.result') AS result FROM google_inverses WHERE inverse_id='inverse'",
      )
      .get() as { state: string; result: string };
    return [read.state, JSON.parse(read.result)];
  };
  await state.commitGoogleDecision(event, inverse);
  // The confirmation committed this write's own result: the record is this write's, and stays confirmed.
  await state.confirmInverse("ithaca", "inverse", own);
  await state.markInverseUnverified("ithaca", "inverse", "r123", own);
  expect(row(), "UNVERIFIED_OWN_CONFIRMED_STAYS").toEqual(["confirmed", own]);
  // Marked for a write whose own result is another, or that has none: no longer confirmed, its undo never offered.
  for (const [name, result] of [
    ["another fingerprint", other],
    ["another id", { ...own, id: "r456" }],
    ["no result", undefined],
  ] as const) {
    db.query(
      "UPDATE google_inverses SET state='confirmed', inverse_json=json_set(inverse_json,'$.result',json(?)) WHERE inverse_id='inverse'",
    ).run(JSON.stringify(own));
    await state.markInverseUnverified("ithaca", "inverse", "r123", result);
    expect(row(), `UNVERIFIED_OTHER_CONFIRMED_LEAVES ${name}`).toEqual([
      "unknown",
      { id: "r123", verified: false },
    ]);
  }
});

test("google inverse read-back of a confirmed modify matches only a write that carries no draft result (#5604 B item 5)", async () => {
  const { state, event, inverse } = fixture();
  const modify = {
    ...inverse,
    operation: "gmail.modify" as const,
    inverse: { kind: "gmail.modify", changes: [] },
    snapshot: null,
  };
  await state.commitGoogleDecision(
    { ...event, payload: { ...event.payload, operation: "gmail.modify" } },
    modify,
  );
  await state.confirmInverse("ithaca", "inverse");
  expect(await state.inverseState("ithaca", "inverse"), "STATE_READ_BACK_MODIFY").toBe("confirmed");
  expect(
    await state.inverseState("ithaca", "inverse", { id: "r123", fingerprint: "a".repeat(64) }),
    "STATE_READ_BACK_MODIFY_WITH_RESULT_UNKNOWN",
  ).toBe("unknown");
});

/* ── Records that read two ways (#5599 item 47) ── */

/** Stores `json` as the inverse's record, as only a bypassed check stores some. */
function storeRecord(db: ReturnType<typeof fixture>["db"], inverseId: string, json: string) {
  db.exec("PRAGMA ignore_check_constraints=ON");
  try {
    db.query("UPDATE google_inverses SET inverse_json=? WHERE inverse_id=?").run(json, inverseId);
  } finally {
    db.exec("PRAGMA ignore_check_constraints=OFF");
  }
}

test("google modify inverse whose record names a key twice records no change and is marked unknown with its record as stored (#5599 item 47)", async () => {
  const { db, state, event, inverse } = fixture();
  const change = (id: string) =>
    JSON.stringify({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
  // JSON.parse keeps a key's last value and SQLite's JSON functions its first: each reading plans another message.
  const twice = `{"kind":"gmail.modify","changes":[${change("hall")}],"changes":[${change("loom")}]}`;
  for (const inverseId of ["recorded", "marked", "known"]) {
    await state.commitGoogleDecision(
      {
        ...event,
        payload: { ...event.payload, callId: inverseId, inverseId, operation: "gmail.modify" },
      } as GoogleDecisionEvent,
      {
        ...inverse,
        callId: inverseId,
        inverseId,
        operation: "gmail.modify",
        inverse: { kind: "gmail.modify", changes: [] },
        snapshot: null,
      },
    );
    storeRecord(db, inverseId, twice);
  }
  const rows = () =>
    db
      .query("SELECT inverse_id,state,inverse_json FROM google_inverses ORDER BY inverse_id")
      .all() as { inverse_id: string; state: string; inverse_json: string }[];
  // Recording JSON.parse's next planned message would rewrite the record and drop SQLite's reading.
  const recorded = await state.recordInverseChange("ithaca", "recorded", "loom").then(
    () => "recorded",
    () => "refused",
  );
  // Marking unknown keeps the record as stored, whatever Google confirmed: neither reading is narrowed to.
  await state.markInverseUnknown("ithaca", "marked");
  await state.markInverseUnknown("ithaca", "known", ["loom"]);
  expect([recorded, rows()], "INVERSE_TWICE_RECORDS_NOTHING_MARKED_AS_STORED").toEqual([
    "refused",
    [
      { inverse_id: "known", state: "unknown", inverse_json: twice },
      { inverse_id: "marked", state: "unknown", inverse_json: twice },
      { inverse_id: "recorded", state: "prepared", inverse_json: twice },
    ],
  ]);
});

test("google inverse read-back never reads a confirmed record that names a key twice as confirmed, whatever result it keeps (#5599 item 47)", async () => {
  const { db, state, event, inverse } = fixture();
  const own = { id: "r123", fingerprint: "a".repeat(64) };
  const other = { ...own, fingerprint: "b".repeat(64) };
  const probes: [string, "gmail.draft.save" | "gmail.modify", string, typeof own | undefined][] = [
    // SQLite reads the first result, this write's; JSON.parse the last, another.
    [
      "result-twice",
      "gmail.draft.save",
      `{"action":"delete_created","result":${JSON.stringify(own)},"result":${JSON.stringify(other)}}`,
      own,
    ],
    // This write's result, read one way, beside another key named twice.
    [
      "kind-twice",
      "gmail.draft.save",
      `{"action":"delete_created","action":"restore","result":${JSON.stringify(own)}}`,
      own,
    ],
    // A modify, which keeps no result.
    [
      "modify-twice",
      "gmail.modify",
      '{"kind":"gmail.modify","changes":[],"changes":[]}',
      undefined,
    ],
  ];
  for (const [inverseId, operation, json, result] of probes) {
    await state.commitGoogleDecision(
      {
        ...event,
        payload: { ...event.payload, callId: inverseId, inverseId, operation },
      } as GoogleDecisionEvent,
      {
        ...inverse,
        callId: inverseId,
        inverseId,
        operation,
        ...(operation === "gmail.modify"
          ? { inverse: { kind: "gmail.modify", changes: [] }, snapshot: null }
          : {}),
      },
    );
    await state.confirmInverse("ithaca", inverseId, result);
    storeRecord(db, inverseId, json);
  }
  expect(
    await Promise.all(
      probes.map(async ([inverseId, , , result]) => [
        inverseId,
        await state.inverseState("ithaca", inverseId, result),
      ]),
    ),
    "INVERSE_TWICE_READ_BACK_UNKNOWN",
  ).toEqual(probes.map(([inverseId]) => [inverseId, "unknown"]));
});

/* ── Rewriters of a stored record (#5599 items 50, 51 and 52) ── */

const OWN = { id: "r123", fingerprint: "a".repeat(64) };
const labelChange = (id: string) =>
  JSON.stringify({ message_id: id, add_label_ids: ["INBOX"], remove_label_ids: [] });
// JSON.parse keeps a key's last value and SQLite's JSON functions its first: each reading plans another message.
const MODIFY_TWICE = `{"kind":"gmail.modify","changes":[${labelChange("hall")}],"changes":[${labelChange("loom")}]}`;
// A draft record whose first result, SQLite's reading, is this write's own, and whose last, JSON.parse's, another's.
const DRAFT_TWICE = `{"action":"delete_created","result":${JSON.stringify(OWN)},"result":${JSON.stringify({ ...OWN, fingerprint: "b".repeat(64) })}}`;
/** An inverse `inverseId` of `operation`, prepared, then confirmed with `confirmed` when given, its record then stored as `json`. */
async function inverseWith(
  f: ReturnType<typeof fixture>,
  inverseId: string,
  operation: "gmail.modify" | "gmail.draft.save",
  json: string | null,
  confirmed?: typeof OWN,
) {
  await f.state.commitGoogleDecision(
    {
      ...f.event,
      payload: { ...f.event.payload, callId: inverseId, inverseId, operation },
    } as GoogleDecisionEvent,
    {
      ...f.inverse,
      callId: inverseId,
      inverseId,
      operation,
      ...(operation === "gmail.modify"
        ? { inverse: { kind: "gmail.modify", changes: [] }, snapshot: null }
        : {}),
    },
  );
  if (confirmed) await f.state.confirmInverse("ithaca", inverseId, confirmed);
  if (json !== null) storeRecord(f.db, inverseId, json);
}
const storedInverses = (db: ReturnType<typeof fixture>["db"]) =>
  db
    .query("SELECT inverse_id,state,inverse_json FROM google_inverses ORDER BY inverse_id")
    .all() as { inverse_id: string; state: string; inverse_json: string }[];
const settles = (work: Promise<unknown>) =>
  work.then(
    () => "done",
    () => "refused",
  );

test("google unknown markings keep a record that names a key twice as stored, a supplied replacement included: only its state changes (#5599 item 50)", async () => {
  const f = fixture();
  const partial = {
    kind: "gmail.modify",
    changes: [JSON.parse(labelChange("hall"))],
    unknown_message_ids: ["loom"],
  };
  await inverseWith(f, "partial", "gmail.modify", MODIFY_TWICE);
  await inverseWith(
    f,
    "unverified",
    "gmail.draft.save",
    '{"action":"delete_created","action":"restore"}',
  );
  await inverseWith(f, "unverified-own", "gmail.draft.save", DRAFT_TWICE, OWN);
  // A record read one way takes the supplied replacement.
  await inverseWith(f, "readable", "gmail.modify", null);
  const before = new Map(storedInverses(f.db).map((row) => [row.inverse_id, row.inverse_json]));
  // The write's own replacement would drop both readings; a draft's id written in would rewrite it; SQLite's reading
  // of the result as this write's own would keep a record that reads two ways confirmed.
  await f.state.markInverseUnknown("ithaca", "partial", [], partial);
  await f.state.markInverseUnverified("ithaca", "unverified", "r123");
  await f.state.markInverseUnverified("ithaca", "unverified-own", "r123", OWN);
  await f.state.markInverseUnknown("ithaca", "readable", [], partial);
  expect(storedInverses(f.db), "UNKNOWN_MARKING_TWICE_KEPT_AS_STORED").toEqual([
    { inverse_id: "partial", state: "unknown", inverse_json: before.get("partial")! },
    { inverse_id: "readable", state: "unknown", inverse_json: JSON.stringify(partial) },
    { inverse_id: "unverified", state: "unknown", inverse_json: before.get("unverified")! },
    { inverse_id: "unverified-own", state: "unknown", inverse_json: before.get("unverified-own")! },
  ]);
});

test("google settlements refuse a record that names a key twice, a narrowing's supplied replacement included: it stays prepared as stored, and host start sets it aside (#5599 item 50)", async () => {
  const f = fixture();
  const narrowed = { kind: "gmail.modify", changes: [JSON.parse(labelChange("hall"))] };
  await inverseWith(f, "narrowed", "gmail.modify", MODIFY_TWICE);
  await inverseWith(f, "confirmed-modify", "gmail.modify", MODIFY_TWICE);
  await inverseWith(
    f,
    "confirmed-draft",
    "gmail.draft.save",
    '{"action":"delete_created","action":"restore"}',
  );
  await inverseWith(f, "narrowed-readable", "gmail.modify", null);
  const before = storedInverses(f.db);
  // Narrowing would replace both readings with the write's own and confirm it; a confirmation would confirm a
  // record that reads two ways, or write a draft's result into it.
  expect(
    [
      await settles(f.state.narrowInverse("ithaca", "narrowed", narrowed)),
      await settles(f.state.confirmInverse("ithaca", "confirmed-modify")),
      await settles(f.state.confirmInverse("ithaca", "confirmed-draft", OWN)),
      await settles(f.state.narrowInverse("ithaca", "narrowed-readable", narrowed)),
    ],
    "SETTLEMENT_TWICE_REFUSED",
  ).toEqual(["refused", "refused", "refused", "done"]);
  const twice = ["confirmed-draft", "confirmed-modify", "narrowed"];
  expect(
    storedInverses(f.db).filter((row) => twice.includes(row.inverse_id)),
    "SETTLEMENT_TWICE_LEFT_AS_STORED",
  ).toEqual(before.filter((row) => twice.includes(row.inverse_id)));
  const settled = await f.state.settleInterruptedInversesAtHostStart();
  expect(
    [[...settled.unreadable].sort(), storedInverses(f.db)],
    "SETTLEMENT_TWICE_SET_ASIDE_AT_HOST_START",
  ).toEqual([
    twice,
    [
      ...before
        .filter((row) => twice.includes(row.inverse_id))
        .map((row) => ({ ...row, state: "unknown" })),
      {
        inverse_id: "narrowed-readable",
        state: "confirmed",
        inverse_json: JSON.stringify(narrowed),
      },
    ].sort((a, b) => (a.inverse_id < b.inverse_id ? -1 : 1)),
  ]);
});

test("google unknown markings of a record the table's checks refuse change only its state, with the checks on (#5599 item 51)", async () => {
  const f = fixture();
  const corrupt = '{"kind":"gmail.modify","changes":[',
    corruptDraft = '{"action":';
  await inverseWith(f, "modify", "gmail.modify", corrupt);
  await inverseWith(f, "modify-partial", "gmail.modify", corrupt);
  await inverseWith(f, "draft", "gmail.draft.save", corruptDraft);
  await inverseWith(f, "unverified", "gmail.draft.save", corruptDraft);
  await inverseWith(f, "unverified-confirmed", "gmail.draft.save", corruptDraft, OWN);
  // The checks are on: an edit that names the record is refused.
  expect(
    (() => {
      try {
        f.db
          .query("UPDATE google_inverses SET inverse_json=inverse_json WHERE inverse_id='modify'")
          .run();
        return "written";
      } catch (cause) {
        return String(cause);
      }
    })(),
    "CHECKS_ON_PROBE",
  ).toContain("CHECK constraint failed");
  const before = new Map(storedInverses(f.db).map((row) => [row.inverse_id, row.inverse_json]));
  const outcomes = [
    await settles(f.state.markInverseUnknown("ithaca", "modify", ["hall"])),
    await settles(
      f.state.markInverseUnknown("ithaca", "modify-partial", [], {
        kind: "gmail.modify",
        changes: [],
        unknown_message_ids: ["hall"],
      }),
    ),
    await settles(f.state.markInverseUnknown("ithaca", "draft")),
    await settles(f.state.markInverseUnverified("ithaca", "unverified", "r123")),
    await settles(f.state.markInverseUnverified("ithaca", "unverified-confirmed", "r123", OWN)),
  ];
  expect([outcomes, storedInverses(f.db)], "UNKNOWN_MARKING_MALFORMED_STATE_ONLY").toEqual([
    ["done", "done", "done", "done", "done"],
    [...before].map(([inverseId, json]) => ({
      inverse_id: inverseId,
      state: "unknown",
      inverse_json: json,
    })),
  ]);
});

test("an undo settlement whose record reads two ways or none fails as the record's own failure, across the write worker; another call's claim does not (#5599 item 52)", async () => {
  const f = fixture();
  for (const inverseId of ["twice", "corrupt", "claimed"]) {
    await inverseWith(f, inverseId, "gmail.modify", null);
    await f.state.confirmInverse("ithaca", inverseId);
    expect(await f.state.claimInverseUndo("ithaca", inverseId, `undo-${inverseId}`)).toBe(true);
  }
  const claim = (inverseId: string) =>
    JSON.parse(storedInverses(f.db).find((row) => row.inverse_id === inverseId)!.inverse_json)
      .undo as Record<string, unknown>;
  storeRecord(
    f.db,
    "twice",
    `{"kind":"gmail.modify","changes":[],"undo":${JSON.stringify(claim("twice"))},"undo":{}}`,
  );
  storeRecord(f.db, "corrupt", '{"kind":"gmail.modify","undo":');
  const failure = (inverseId: string, callId: string) =>
    f.state
      .settleInverseUndo("ithaca", inverseId, callId, {
        outcome: "unknown",
        restored: [],
        unchanged: [],
        unknown: [],
        partial: false,
      })
      .then(
        () => "settled",
        (cause: { code?: unknown }) => cause.code ?? "no code",
      );
  expect(
    [
      await failure("twice", "undo-twice"),
      await failure("corrupt", "undo-corrupt"),
      await failure("claimed", "another-undo"),
    ],
    "UNDO_SETTLEMENT_RECORD_FAILURE_CODED",
  ).toEqual(["record_unreadable", "record_unreadable", "no code"]);
});

test("host start's count line names interrupted writes and interrupted undos apart, each only when there is one (#5599 item 48)", async () => {
  for (const [settled, settledUndos, line] of [
    [3, 1, "settled 2 interrupted Gmail writes and 1 interrupted Gmail undo as unknown."],
    [1, 1, "settled 1 interrupted Gmail undo as unknown."],
    [2, 0, "settled 2 interrupted Gmail writes as unknown."],
    [0, 0, null],
  ] as const) {
    const log: string[] = [];
    const startup = await initializeGoogleWrites(
      {
        clearSendLocksAtHostStart: async () => {},
        settleInterruptedInversesAtHostStart: async () => ({
          settled,
          settledUndos,
          unreadable: [],
          unreadableUndos: [],
        }),
        pruneExpiredInverses: async () => 0,
      } as unknown as Parameters<typeof initializeGoogleWrites>[0],
      (message) => {
        log.push(message);
      },
    );
    cleanups.push(() => startup.close());
    expect(log, `HOST_START_COUNTS_APART ${settled}/${settledUndos}`).toEqual(
      line === null ? [] : [`Google writes: host start ${line}`],
    );
  }
});

test("google trash inverse records, narrows, settles and expires as a modify's does, and only to its own kind (#6003)", async () => {
  const { db, state, event, inverse } = fixture();
  const held = (id: string) => ({ message_id: id, label_ids: ["INBOX", "Label_12"] });
  const commit = (inverseId: string, over: Record<string, unknown> = {}) =>
    state.commitGoogleDecision(
      {
        ...event,
        payload: { ...event.payload, callId: inverseId, inverseId, operation: "gmail.trash" },
      } as GoogleDecisionEvent,
      {
        ...inverse,
        callId: inverseId,
        inverseId,
        operation: "gmail.trash",
        snapshot: null,
        inverse: { kind: "gmail.trash", changes: ["hall", "loom", "swine"].map(held) },
        precondition: { before: [], after: { label_ids: ["TRASH"] } },
        ...over,
      },
    );
  const row = (id: string) => {
    const found = db
      .query("SELECT state,inverse_json FROM google_inverses WHERE inverse_id=?")
      .get(id) as { state: string; inverse_json: string } | null;
    return found && [found.state, JSON.parse(found.inverse_json)];
  };
  // Seven days, as every other inverse: well inside the thirty Gmail keeps a trashed message.
  await expectRejection(
    commit("long", { expiresAt: inverse.createdAt + 604_800_001 }),
    "inverse lifetime exceeded",
    "TRASH_INVERSE_SEVEN_DAYS",
  );
  expect(row("long")).toBeNull();
  // The host stopped between two calls: exactly the recorded one is known, the rest may have moved.
  await commit("interrupted");
  await state.recordInverseChange("ithaca", "interrupted", "hall");
  await expectRejection(
    state.recordInverseChange("ithaca", "interrupted", "swine"),
    "A write records only its next planned message as changed",
    "TRASH_RECORD_ONLY_NEXT",
  );
  expect(await state.settleInterruptedInversesAtHostStart(), "TRASH_SETTLED_COUNT").toMatchObject({
    settled: 1,
    unreadable: [],
  });
  expect(row("interrupted"), "TRASH_SETTLED_AT_HOST_START").toEqual([
    "unknown",
    { kind: "gmail.trash", changes: [held("hall")], unknown_message_ids: ["loom", "swine"] },
  ]);
  // A trash that stopped at a refused call keeps what it moved, live; its record narrows to a trash's only.
  await commit("stopped");
  await expectRejection(
    state.narrowInverse("ithaca", "stopped", {
      kind: "gmail.modify",
      changes: [{ message_id: "hall", add_label_ids: ["INBOX"], remove_label_ids: [] }],
    }),
    "Only a prepared modify or trash inverse narrows, to its own kind",
    "TRASH_NARROWS_TO_ITS_OWN_KIND",
  );
  await state.narrowInverse("ithaca", "stopped", {
    kind: "gmail.trash",
    changes: [held("hall")],
    unknown_message_ids: [],
  });
  expect(row("stopped"), "TRASH_NARROWED_CONFIRMED").toEqual([
    "confirmed",
    expect.objectContaining({ kind: "gmail.trash", changes: [held("hall")] }),
  ]);
  // One whose outcome turned unknown in the running process keeps only the calls it recorded.
  await commit("lost");
  await state.recordInverseChange("ithaca", "lost", "hall");
  await state.markInverseUnknown("ithaca", "lost");
  expect(row("lost"), "TRASH_UNKNOWN_TO_RECORDED").toEqual([
    "unknown",
    { kind: "gmail.trash", changes: [held("hall")], unknown_message_ids: ["loom", "swine"] },
  ]);
  // A whole one confirms with its whole inverse and no record of the calls.
  await commit("whole");
  for (const id of ["hall", "loom", "swine"])
    await state.recordInverseChange("ithaca", "whole", id);
  await state.confirmInverse("ithaca", "whole");
  expect(row("whole"), "TRASH_CONFIRMED_WHOLE").toEqual([
    "confirmed",
    { kind: "gmail.trash", changes: ["hall", "loom", "swine"].map(held) },
  ]);
});

/* ── The last inline reader and narrowing's probes (#5599 items 54 and 56) ── */

test("host start sets aside a write whose record is JSON but not an object, a draft's included, with its cause and time (#5599 item 54)", async () => {
  const f = fixture();
  // Only a bypassed check stores such a record: the table's checks take an object only.
  const probes = { scalar: "5", array: "[]", text: '"penelope"', none: "null" };
  const ids = Object.keys(probes) as (keyof typeof probes)[];
  for (const id of ids) await inverseWith(f, id, "gmail.draft.save", probes[id]);
  await inverseWith(f, "modify-array", "gmail.modify", "[]");
  await inverseWith(f, "readable", "gmail.draft.save", null);
  const before = new Map(storedInverses(f.db).map((row) => [row.inverse_id, row.inverse_json]));
  const T = 5_000_000;
  const settled = await f.state.settleInterruptedInversesAtHostStart(T);
  const unreadable = [...ids, "modify-array"].sort();
  expect([...settled.unreadable].sort(), "HOST_START_NON_OBJECT_NAMED").toEqual(unreadable);
  expect(
    f.db
      .query(
        "SELECT inverse_id,state,inverse_json,set_aside_reason,set_aside_at FROM google_inverses ORDER BY inverse_id",
      )
      .all(),
    "HOST_START_NON_OBJECT_SET_ASIDE_AS_STORED",
  ).toEqual(
    [...before]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([inverseId, json]) => ({
        inverse_id: inverseId,
        state: "unknown",
        inverse_json: json,
        set_aside_reason: unreadable.includes(inverseId) ? "write_record_unreadable" : null,
        set_aside_at: unreadable.includes(inverseId) ? T : null,
      })),
  );
});

test("google narrowing refuses a modify record that does not parse or is not an object: it stays prepared as stored, and host start sets it aside (#5599 item 56)", async () => {
  const f = fixture();
  const narrowed = { kind: "gmail.modify", changes: [JSON.parse(labelChange("hall"))] };
  // Neither names a key twice: each fails only because it does not read as one object.
  const probes = { corrupt: '{"kind":"gmail.modify","changes":[', array: "[]", scalar: "5" };
  const ids = Object.keys(probes) as (keyof typeof probes)[];
  for (const id of ids) await inverseWith(f, id, "gmail.modify", probes[id]);
  await inverseWith(f, "readable", "gmail.modify", null);
  const before = storedInverses(f.db);
  expect(
    [
      ...(await Promise.all(
        ids.map((id) => settles(f.state.narrowInverse("ithaca", id, narrowed))),
      )),
      await settles(f.state.narrowInverse("ithaca", "readable", narrowed)),
    ],
    "NARROWING_UNREADABLE_REFUSED",
  ).toEqual(["refused", "refused", "refused", "done"]);
  expect(storedInverses(f.db), "NARROWING_UNREADABLE_LEFT_AS_STORED").toEqual(
    before.map((row) =>
      row.inverse_id === "readable"
        ? { ...row, state: "confirmed", inverse_json: JSON.stringify(narrowed) }
        : row,
    ),
  );
  const settled = await f.state.settleInterruptedInversesAtHostStart();
  expect([...settled.unreadable].sort(), "NARROWING_UNREADABLE_SET_ASIDE").toEqual([...ids].sort());
});

/* ── What part G's probes left alive (#5599 item 57) ── */

test("host start settles each row in a savepoint of its own: a row whose own write fails part way is set aside as stored, and the next row still settles (#5599 item 57)", async () => {
  const f = fixture();
  await inverseWith(f, "scylla", "gmail.modify", null);
  await inverseWith(f, "loom", "gmail.modify", null);
  const before = new Map(storedInverses(f.db).map((row) => [row.inverse_id, row.inverse_json]));
  // Only scylla's settlement fails, after its row changed: a FAIL keeps the statement's change and refuses it, so only
  // the row's own savepoint takes that change back.
  f.db.exec(`CREATE TRIGGER refuse_scylla AFTER UPDATE OF inverse_json ON google_inverses
    WHEN NEW.inverse_id='scylla' BEGIN SELECT RAISE(FAIL,'scylla refuses'); END`);
  const T = 6_000_000;
  const settled = await f.state.settleInterruptedInversesAtHostStart(T);
  expect([settled.settled, settled.unreadable], "HOST_START_ROW_WRITE_FAILURE_NAMED").toEqual([
    2,
    ["scylla"],
  ]);
  expect(
    f.db
      .query(
        "SELECT inverse_id,state,inverse_json,set_aside_reason,set_aside_at FROM google_inverses ORDER BY inverse_id",
      )
      .all(),
    "HOST_START_ROW_WRITE_FAILURE_ROLLED_BACK_ALONE",
  ).toEqual([
    {
      inverse_id: "loom",
      state: "unknown",
      inverse_json: JSON.stringify({ kind: "gmail.modify", changes: [], unknown_message_ids: [] }),
      set_aside_reason: null,
      set_aside_at: null,
    },
    {
      inverse_id: "scylla",
      state: "unknown",
      inverse_json: before.get("scylla"),
      set_aside_reason: "write_record_unreadable",
      set_aside_at: T,
    },
  ]);
});

test("google narrowing refuses a record that reads two ways or none as the record's own failure, across the write worker; a refusal for another reason carries no such code (#5599 item 57)", async () => {
  const f = fixture();
  const narrowed = { kind: "gmail.modify", changes: [JSON.parse(labelChange("hall"))] };
  await inverseWith(f, "twice", "gmail.modify", MODIFY_TWICE);
  await inverseWith(f, "corrupt", "gmail.modify", '{"kind":"gmail.modify","changes":[');
  await inverseWith(f, "array", "gmail.modify", "[]");
  // Not a modify: refused before its record is read.
  await inverseWith(f, "draft", "gmail.draft.save", null);
  const failure = (inverseId: string) =>
    f.state.narrowInverse("ithaca", inverseId, narrowed).then(
      () => "narrowed",
      (cause: { code?: unknown }) => cause.code ?? "no code",
    );
  expect(
    [
      await failure("twice"),
      await failure("corrupt"),
      await failure("array"),
      await failure("draft"),
    ],
    "NARROWING_UNREADABLE_CODED",
  ).toEqual(["record_unreadable", "record_unreadable", "record_unreadable", "no code"]);
});

test("calendar recovery names interrupted writes and compensating changes alongside Gmail", async () => {
  const f = fixture();
  for (const id of ["mail", "create", "restore"])
    await inverseWith(f, id, "gmail.draft.save", null);
  f.db
    .query("UPDATE google_inverses SET operation='calendar.event.create' WHERE inverse_id='create'")
    .run();
  f.db
    .query(
      "UPDATE google_inverses SET operation='calendar.event.update',state='undoing' WHERE inverse_id='restore'",
    )
    .run();
  storeRecord(f.db, "create", '{"id":1,"id":2}');
  const log: string[] = [];
  const startup = await initializeGoogleWrites(f.state, (message) => log.push(message));
  cleanups.push(() => startup.close());
  expect(log, "CALENDAR_RECOVERY_SERVICE").toEqual([
    "Google writes: host start settled 1 interrupted Gmail write and 1 interrupted Calendar write and 1 interrupted Calendar compensating change as unknown.",
    "Google writes: interrupted Calendar write create has an unreadable record; it was settled unknown with its record kept as stored.",
    "Google writes: interrupted Calendar compensating change restore has an unreadable record; it was settled unknown with its record kept as stored.",
  ]);
});

test("calendar recovery preserves conflicting operation evidence without reporting Gmail", async () => {
  const f = fixture();
  await inverseWith(f, "edit", "gmail.draft.save", null);
  const inverse = JSON.stringify({
    kind: "calendar.restore",
    calendar: "primary",
    eventId: "raft",
  });
  storeRecord(f.db, "edit", inverse);
  const log: string[] = [];
  const startup = await initializeGoogleWrites(f.state, (message) => log.push(message));
  cleanups.push(() => startup.close());
  expect(log.join(" "), "CALENDAR_RECOVERY_CONFLICT").toContain("interrupted Calendar write");
  expect(log.join(" ")).not.toContain("Gmail");
  expect(
    f.db
      .query("SELECT operation,state,inverse_json FROM google_inverses WHERE inverse_id='edit'")
      .get(),
  ).toEqual({
    operation: "gmail.draft.save",
    state: "unknown",
    inverse_json: inverse,
  });
});

test("calendar expiry removes the event text even when the operation is unreadable", async () => {
  const { db, state, event, inverse } = fixture();
  await state.commitGoogleDecision(event, inverse);
  db.query("UPDATE google_inverses SET operation=x'00ff',state='unknown',inverse_json=?").run(
    JSON.stringify({ kind: "calendar.restore", calendar: "primary", eventId: "raft" }),
  );
  await state.pruneExpiredInverses(inverse.expiresAt - 1);
  expect(db.query("SELECT snapshot FROM google_inverses").get()).toEqual({
    snapshot: inverse.snapshot,
  });
  await state.pruneExpiredInverses(inverse.expiresAt);
  expect(
    db.query("SELECT state,snapshot FROM google_inverses").get(),
    "CALENDAR_DAMAGED_EXPIRY",
  ).toEqual({ state: "unknown", snapshot: null });
});

for (const damaged of ["confirmed", "undone"])
  test(`calendar expiry preserves uncertain compensation evidence under conflicting ${damaged} state`, async () => {
    const { db, state, event, inverse } = fixture();
    await state.commitGoogleDecision(event, inverse);
    const record = JSON.stringify({
      kind: "calendar.restore",
      calendar: "primary",
      eventId: "raft",
      undo: { outcome: "unknown" },
    });
    db.query(
      "UPDATE google_inverses SET state=?,operation='calendar.event.update',inverse_json=?",
    ).run(damaged, record);
    expect(
      await state.claimInverseUndo("ithaca", inverse.inverseId, "retry"),
      "CALENDAR_CONFLICTING_CLAIM",
    ).toBe(false);
    expect(await state.inverseState("ithaca", inverse.inverseId)).toBe("unknown");
    await state.pruneExpiredInverses(inverse.expiresAt);
    expect(
      db.query("SELECT inverse_json,snapshot FROM google_inverses").get(),
      "CALENDAR_CONFLICTING_EXPIRY",
    ).toEqual({ inverse_json: record, snapshot: null });
  });

for (const damage of [
  "duplicate inverse",
  "malformed inverse",
  "duplicate precondition",
  "malformed precondition",
]) {
  test(`calendar unknown create keeps independent target evidence with a ${damage}`, async () => {
    const { db, state, event, inverse } = fixture();
    const { calendarTargetDigest } = await import("../src/google/calendar-evidence.js");
    const { createGoogleInverseReader } = await import("../src/google/undo.js");
    const digest = (eventId: string | null) =>
      calendarTargetDigest(inverse.accountIdentity, "primary", eventId);
    const original = JSON.stringify({
      kind: "calendar.remove",
      calendar: "primary",
      eventId: null,
    });
    const pre = JSON.stringify({ target: digest(null), binding: "b".repeat(64), snapshot: null });
    const bad = damage.startsWith("duplicate") ? '{"key":"first","key":"last"}' : '{"key":';
    const badInverse = damage.endsWith("inverse");
    await state.commitGoogleDecision(event, inverse);
    db.exec("PRAGMA ignore_check_constraints=ON");
    try {
      db.query(
        "UPDATE google_inverses SET operation='calendar.event.create',inverse_json=?,precondition_json=?",
      ).run(badInverse ? bad : original, badInverse ? pre : bad);
    } finally {
      db.exec("PRAGMA ignore_check_constraints=OFF");
    }
    await state.markInverseUnknown("ithaca", inverse.inverseId, {
      id: "raft",
      fingerprint: "a".repeat(64),
      returnedTarget: digest("raft"),
    });
    const row = db
      .query("SELECT state,inverse_json,precondition_json FROM google_inverses")
      .get() as { state: string; inverse_json: string; precondition_json: string };
    expect(row.state).toBe("unknown");
    expect(badInverse ? row.inverse_json : row.precondition_json, "CALENDAR_KEEP_DAMAGED").toBe(
      bad,
    );
    const reader = createGoogleInverseReader(db);
    const changed = (id: string) =>
      reader.calendarChanged(
        inverse.brainId,
        inverse.accountIdentity,
        "primary",
        id,
        "0".repeat(64),
      );
    expect(changed("raft"), "CALENDAR_INDEPENDENT_TARGET").toBe(true);
    expect(changed("other")).toBe(false);
  });
}
