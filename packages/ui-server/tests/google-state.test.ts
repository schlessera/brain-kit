import { afterEach, expect, test } from "bun:test";
import { expectRejection } from "./helpers/expect-rejection.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import {
  createGoogleStateWrites,
  type GoogleDecisionEvent,
  type GoogleInversePrepared,
} from "../src/google/state-writes.js";
import type { Every } from "../src/cron/scratch-prune.js";
import { createGoogleAllowances } from "../src/google/allowances.js";
import {
  GOOGLE_HOST_LEASE_RENEW_MS,
  GOOGLE_HOST_LEASE_TTL_MS,
  createGoogleHostLease,
} from "../src/google/host-lease.js";
import { createGoogleReadGrants } from "../src/google/read-grants.js";
import { initializeGoogleWrites } from "../src/google/startup.js";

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
    // A trash records no inverse (#4214): its approved outward event carries none.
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
    "A modify records only its next planned message as changed",
    "MODIFY_RECORD_ONLY_NEXT",
  );
  await state.recordInverseChange("ithaca", "interrupted", "hall");
  await state.recordInverseChange("ithaca", "interrupted", "loom");
  await expectRejection(
    state.recordInverseChange("ithaca", "interrupted", "loom"),
    "A modify records only its next planned message as changed",
    "MODIFY_RECORD_ONCE",
  );
  await commit("untouched");
  await commit("draft", "gmail.draft.save");
  await expectRejection(
    state.recordInverseChange("ithaca", "draft", "hall"),
    "Only a prepared, live modify inverse records a change",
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
    "Only a prepared, live modify inverse records a change",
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
/** The rows host start settles or drops, by name: each inverse's state, and the send locks, allowances and grants left. */
type HostRows = {
  inverses: Record<string, string>;
  locks: string[];
  allowances: string[];
  grants: string[];
};

/**
 * One database that hosts share (#5604), on a clock the test sets. `work` leaves the live state one host's own work
 * holds, as that host writes it: a prepared write, an undo running, a send lock, a session allowance and a read grant
 * (a null epoch: written before the lease). `start` is one host's start as the app runs it, its renewals and prunes
 * on a scheduler the test fires.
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
        now: () => host.clock,
        every,
      },
    );
    // The app clears old read grants once its Google writes have started.
    await readGrants.clearOldEpochs(epoch, host.clock);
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
  });
  /** Whether each of a host's five rows is still as its work left it. */
  const held = (tag: string, now = rows()) => ({
    prepared: now.inverses[`prepared-${tag}`] === "prepared",
    undoing: now.inverses[`undoing-${tag}`] === "undoing",
    lock: now.locks.includes(`card-${tag}`),
    allowance: now.allowances.includes(`allowance-${tag}`),
    grant: now.grants.includes(`grant-${tag}`),
  });
  return { f, host, log, work, start, rows, held };
}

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
  // The upgrade's one-time residual: a row with no host is settled or dropped as before the lease.
  expect(
    [
      after.inverses["prepared-unleased"],
      after.inverses["undoing-unleased"],
      held("unleased", after),
    ],
    "SECOND_START_SETTLES_UNLEASED_ROWS",
  ).toEqual([
    "unknown",
    "confirmed",
    { prepared: false, undoing: false, lock: false, allowance: false, grant: false },
  ]);
});

test("a host's lease lives until exactly its expiry, its renewal extends it, and a clean shutdown expires it at once (#5604)", async () => {
  const { host, work, start, held } = sharedDatabase();
  const T = host.clock;
  const live = { prepared: true, undoing: true, lock: true, allowance: true, grant: true };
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
  expect(held("ogygia"), "LEASE_LAPSES_AT_EXPIRY").toEqual({
    prepared: false,
    undoing: false,
    lock: false,
    allowance: false,
    grant: false,
  });
  expect(held("ithaca"), "LEASE_RENEWAL_EXTENDS_IT").toEqual(live);
  expect(quiet.startup.ready(), "UNRENEWED_HOST_STILL_RUNS").toBe(true);
  // A clean shutdown: the next start, at the same moment, settles what the host left.
  await ithaca.startup.close();
  await start("probe-after-release");
  expect(held("ithaca"), "LEASE_RELEASED_AT_SHUTDOWN").toEqual({
    prepared: false,
    undoing: false,
    lock: false,
    allowance: false,
    grant: false,
  });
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
