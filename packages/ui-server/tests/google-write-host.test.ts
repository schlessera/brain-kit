import { Hono } from "hono";
import { createGoogleApprovalRoutes } from "../src/routes/google-approvals.js";
import type { AppEnv } from "../src/app-env.js";
import { createPrincipal, type Principal } from "../src/db/principals.js";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import { createGoogleDisconnectStore } from "../src/google/disconnect-store.js";
import { createGoogleAllowances } from "../src/google/allowances.js";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { afterEach, expect, mock, setSystemTime, test, vi } from "bun:test";
import { createUiDb } from "../src/db/client.js";
import { createGoogleStateWrites, isDraftSendLocked } from "../src/google/state-writes.js";
import { createGoogleToolsHost, type GoogleToolsTurn } from "../src/google/host.js";
import {
  GOOGLE_HELD_UNDER_LOCK_MS,
  GOOGLE_UNDO_LOCK_WAIT_MS,
  type GoogleWriteStanding,
  type PreparedGoogleWrite,
} from "../src/google/write-engine.js";
import type { GoogleToolCall } from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  STALE_SAFETY_ADMISSION,
  type PermissionDecision,
  type PermissionRequest,
} from "@schlessera/brain-ui-sdk/server";
import { AUTHORITY_HOLD_WAIT_MS, AUTHORITY_RECHECK_MS } from "../src/brain/authority-hold.js";
import {
  GOOGLE_CARD,
  GOOGLE_MODIFY,
  GOOGLE_SEND,
  GOOGLE_SAFETY,
  engineRetries,
  googleModifyPrepared,
  googleSendPrepared,
  googlePolicy,
} from "./helpers/google-write-fixture.js";
import {
  GMAIL_LIMITS,
  GOOGLE_APPROVAL_CARD_BYTES,
  type GoogleMailApproval,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { MAX_WS_MESSAGE_BYTES, jsonBytes, shrinkForReplication } from "../src/ws/shrink.js";
import { initializeGoogleWrites } from "../src/google/startup.js";
import { expectRejection } from "./helpers/expect-rejection.js";
import { createEffectiveSafety } from "../src/governance/effective-safety.js";
import {
  acknowledgeSafety,
  beginSafetyCollection,
  bindSafetyCollection,
  endSafetyCollection,
  latchSafety,
  recoverSafetyRecording,
  releaseSafetyWrite,
  reserveSafetyWrite,
  safetyCatalogCreated,
  safetyProjection,
} from "../src/governance/safety-store.js";
import { TRAINING_CONFIRMED } from "./fixtures/google-host-fixture.js";
import { GOOGLE_TRAINING_HELD } from "../src/google/training.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function fixture(mode: "ask" | "allow" = "ask", limit?: number, training = TRAINING_CONFIRMED) {
  const db = createUiDb(":memory:");
  cleanup.push(() => db.close());
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  db.query("UPDATE principals SET id='odysseus' WHERE id=?").run(principal.id);
  for (const id of ["ithaca", "aeaea"])
    db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES (?,1,1)").run(id);
  mkdirSync(resolve("tmp"), { recursive: true });
  const root = mkdtempSync(resolve("tmp/google-approvals-")),
    ledger = openGoogleLedger(resolve(root, "approvals.db"));
  cleanup.push(() => {
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  });
  const allowances = createGoogleAllowances(db);
  let identity = "odysseus@example.com",
    clock = Date.now(),
    epoch = "ithaca-epoch";
  const state = createGoogleStateWrites(db),
    controller = new AbortController();
  let policy = googlePolicy(mode),
    safety = { ...GOOGLE_SAFETY },
    current = true,
    owner = true,
    tainted = false;
  let dispatched = 0,
    prepares = 0,
    routing: "recipient_restricted" | null = null;
  let prepare: (call: GoogleToolCall) => Promise<PreparedGoogleWrite> = async (call) => {
    prepares++;
    return call.tool === "brain_google_gmail_send"
      ? googleSendPrepared(call, () => dispatched++)
      : googleModifyPrepared(call, () => dispatched++);
  };
  const cards: PermissionRequest[] = [],
    provenance: string[] = [],
    // What the host logs, in order.
    reports: string[] = [];
  let markFails = false;
  let answer: (card: PermissionRequest) => Promise<PermissionDecision> = async () => ({
    behavior: "allow",
  });
  const turn: GoogleToolsTurn = {
    turnId: "turn-ithaca",
    principalId: "odysseus",
    sessionId: () => "ithaca",
    posture: "interactive",
    policy: () => frozen,
    routing: async () => routing,
    tainted: () => tainted,
    write: {
      signal: controller.signal,
      toolName: (name) => name,
      isCurrent: () => current,
      safety: () => safety,
      routingNow: () => routing ?? "allowed",
      record: (...args) => state.commitGoogleDecision(...args),
      requestPermission: async (card) => {
        cards.push(card);
        return answer(card);
      },
    },
  };
  if (limit !== undefined)
    policy = { ...policy, limits: { ...policy.limits, reversible_per_turn: limit } };
  const frozen = structuredClone(policy);
  safety = { ...safety, policyHash: JSON.stringify(policy) };
  const audit = mock<NonNullable<Parameters<typeof createGoogleToolsHost>[0]["audit"]>>(
    async (scope, event) => {
      if (!event.standingFailures?.length) return;
      const { insertGovernanceEvent, governanceEventRow } =
        await import("../src/governance/events.js");
      insertGovernanceEvent(
        db,
        governanceEventRow({
          kind: "google_call",
          payload: event,
          ...scope,
          model: null,
          profile: null,
        }),
      );
    },
  );
  const host = createGoogleToolsHost({
    training,
    report: (message) => {
      reports.push(message);
    },
    credential: {
      status: async () => {
        throw new Error("No credential reads in write-engine tests");
      },
      accessToken: async () => {
        throw new Error("No token reads in write-engine tests");
      },
      onInvalidToken: async () => false,
    },
    principal: () => (owner ? "owner" : "not_owner"),
    untrusted: async () => {},
    audit,
    // The chat's provenance as a write leaves it (#5756): its note rule record covered, its mark, and what was noted.
    covered: async () => {
      provenance.push("covered");
    },
    marked: async (_turn, account) => {
      if (markFails) throw new Error("The chat's marker is unwritable.");
      provenance.push(`marked ${account}`);
    },
    noted: async (_turn, prints) => {
      provenance.push(`noted ${prints.ids.length}`);
    },
    now: () => clock,
    writes: {
      brainId: "brain",
      hostEpoch: epoch,
      ledger: () => ledger,
      allowances,
      resolveAccount: async () => ({ ok: true, value: identity }),
      currentPolicyHash: () => JSON.stringify(policy),
      state,
      ready: () => true,
      currentPolicy: () => policy,
      isDraftLocked: (account, draft, epoch, at) =>
        isDraftSendLocked(db, "brain", account, draft, epoch, at),
      preparedWrites: {
        "gmail.modify": (_, call) => prepare(call),
        "gmail.draft.send": (_, call) => prepare(call),
        "gmail.draft.save": (_, call) => prepare(call),
      },
    },
  });
  cleanup.unshift(() => host.close?.());
  return {
    db,
    state,
    ledger,
    allowances,
    turn,
    host,
    controller,
    cards,
    provenance,
    reports,
    markFails: (next: boolean) => {
      markFails = next;
    },
    audit,
    setPolicy: (next: typeof policy) => {
      policy = next;
      safety = { ...safety, policyHash: JSON.stringify(next) };
    },
    identity: (next: string) => {
      identity = next;
    },
    clock: (next: number) => {
      clock = next;
    },
    now: () => clock,
    tainted: (next: boolean) => {
      tainted = next;
    },
    owner: (next: boolean) => {
      owner = next;
    },
    dispatched: () => dispatched,
    prepares: () => prepares,
    answer: (fn: typeof answer) => {
      answer = fn;
    },
    prepare: (fn: typeof prepare) => {
      prepare = fn;
    },
    change: (kind: string) => {
      if (kind === "authority") current = false;
      if (kind === "policy") policy = googlePolicy(mode === "ask" ? "allow" : "ask");
      if (kind === "safety") safety = { ...safety, recordingAvailable: false };
      if (kind === "taint") tainted = true;
      if (kind === "routing") routing = "recipient_restricted";
      if (kind === "owner") owner = false;
      if (kind === "evidenceRevision" || kind === "trustRevision")
        safety = { ...safety, [kind]: "1" };
      if (kind === "restricted") safety = { ...safety, restricted: true };
    },
    call: (call = GOOGLE_MODIFY, context = turn) => host.call(context, call),
  };
}

test("google engine admits no more calls than the items it decided, and the no-call check only for a write prepared with none", async () => {
  const f = fixture("allow");
  // Each call acts on one item: a write claiming more calls than its items refuses before any.
  f.prepare(async (call) => ({ ...googleModifyPrepared(call, () => {}), dispatches: 2 }));
  expect(await f.call(), "GOOGLE_DISPATCHES_BOUNDED_BY_ITEMS").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "state_unavailable" },
  });
  // A write prepared with a call cannot answer by the no-call check instead.
  let checked: unknown;
  f.prepare(async (call) => ({
    ...googleModifyPrepared(call),
    execute: async (_final, hooks) => {
      checked = hooks!.check();
      return { ok: true, result: structuredClone(GOOGLE_CARD.payload) };
    },
  }));
  expect(await f.call(), "GOOGLE_CHECK_IS_NO_DISPATCH").toMatchObject({
    ok: false,
    error: { reason: "missing_admission" },
  });
  expect(checked, "GOOGLE_CHECK_NOT_ADMITTED").toMatchObject({ reason: "check_not_admitted" });
  // A write prepared with none passes it once, and only once.
  const answers: unknown[] = [];
  f.prepare(async (call) => ({
    ...googleModifyPrepared(call),
    dispatches: 0,
    execute: async (final, hooks) => {
      answers.push(hooks!.check(), hooks!.check(), final());
      return { ok: true, result: structuredClone(GOOGLE_CARD.payload) };
    },
  }));
  expect(await f.call(), "GOOGLE_CHECK_NO_DISPATCH_OK").toMatchObject({
    ok: true,
    admission: "policy",
  });
  expect(answers, "GOOGLE_CHECK_ONCE").toMatchObject([
    null,
    { reason: "check_not_admitted" },
    { reason: "already_dispatched" },
  ]);
  expect(f.dispatched()).toBe(0);
});

test("google missing write factory uses the transport availability refusal", async () => {
  const f = fixture();
  const result = await f.host.call(f.turn, {
    tool: "brain_google_gmail_trash",
    input: { message_ids: ["19a0c3d2e4f50601"] },
  });
  expect(result, "GOOGLE_MISSING_FACTORY_REFUSAL").toMatchObject({
    ok: false,
    error: { code: "transport_incompatible", reason: "writes_unavailable" },
  });
  expect([f.prepares(), f.dispatched(), f.cards.length]).toEqual([0, 0, 0]);
  expect(f.audit, "GOOGLE_MISSING_FACTORY_NO_AUDIT").not.toHaveBeenCalled();
  // Control: this spy observes an ordinary engine call's audit callback.
  expect(await f.call()).toMatchObject({ ok: true });
  expect(f.audit, "GOOGLE_AVAILABLE_FACTORY_AUDITED").toHaveBeenCalledTimes(1);
});

test("google remembers an unedited always answer for the next reversible call", async () => {
  const f = fixture();
  f.answer(async () => ({ behavior: "allow", always: true }));
  expect(await f.call(), "GOOGLE_ALWAYS_GRANTS").toMatchObject({ ok: true, admission: "card" });
  expect(await f.call(), "GOOGLE_REMEMBERED_NEXT_CALL").toMatchObject({
    ok: true,
    admission: "remembered_approval",
  });
  expect(f.cards).toHaveLength(1);
});

test("google exact card commits decision and inverse before one dispatch and confirms inverse", async () => {
  const f = fixture();
  f.prepare(async (call) =>
    googleModifyPrepared(call, () => {
      expect(
        f.db.query("SELECT state FROM google_inverses").get(),
        "GOOGLE_INVERSE_COMMITTED_BEFORE_DISPATCH",
      ).toEqual({ state: "prepared" });
      expect(
        f.db.query("SELECT kind FROM governance_events").get(),
        "GOOGLE_DECISION_COMMITTED_BEFORE_DISPATCH",
      ).toEqual({ kind: "google_reversible_action" });
    }),
  );
  const result = await f.call();
  expect(result).toMatchObject({
    ok: true,
    admission: "card",
    operation: "gmail.modify",
    result: GOOGLE_CARD.payload,
  });
  expect(f.cards.map((card) => card.input)).toEqual([
    { ...GOOGLE_CARD, offers: { allow_always: true, allow_for_session: false } },
  ]);
  expect(f.db.query("SELECT state FROM google_inverses").get()).toEqual({ state: "confirmed" });
});

test("google awaits the decision transaction and invokes exactly once", async () => {
  const f = fixture(),
    started = deferred<void>(),
    release = deferred<void>();
  const original = f.state.commitGoogleDecision;
  f.state.commitGoogleDecision = async (...args) => {
    started.resolve();
    await release.promise;
    return original(...args);
  };
  const result = f.call();
  await started.promise;
  const whilePending = f.dispatched();
  release.resolve();
  expect(whilePending, "GOOGLE_NO_DISPATCH_WHILE_RECORD_PENDING").toBe(0);
  expect(await result).toMatchObject({ ok: true });
  expect(f.dispatched(), "GOOGLE_SINGLE_DISPATCH").toBe(1);
});
for (const table of ["governance_events", "google_inverses"])
  test(`google ${table} failure refuses with no dispatch`, async () => {
    const f = fixture();
    f.db.exec(
      `CREATE TRIGGER fail_google BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'injected failure'); END`,
    );
    const answer = await f.call();
    expect(f.dispatched(), "GOOGLE_RECORD_FAILURE_ZERO_DISPATCH").toBe(0);
    expect(answer, "GOOGLE_RECORD_FAILURE_REFUSES").toMatchObject({
      ok: false,
      error: { reason: "recording_unavailable" },
    });
    expect(f.db.query("SELECT COUNT(*) n FROM google_inverses").get()).toEqual({ n: 0 });
  });
for (const choice of [{ forSession: true }, { always: true, forSession: true }])
  test(`google unavailable standing answer ${JSON.stringify(choice)} is declined`, async () => {
    const f = fixture();
    f.answer(async () => ({ behavior: "allow", ...choice }));
    expect(await f.call()).toMatchObject({
      ok: false,
      error: { reason: "standing_choice_unavailable" },
    });
    expect(f.dispatched()).toBe(0);
    expect(
      f.db.query("SELECT json_extract(payload,'$.decision') decision FROM governance_events").get(),
    ).toEqual({ decision: "declined" });
  });
test("google canonical echo allows but edited input refuses", async () => {
  const f = fixture();
  f.answer(async (card) => ({ behavior: "allow", updatedInput: { ...card.input, tainted: true } }));
  expect(await f.call(), "GOOGLE_EDITED_APPROVAL_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "edited" },
  });
  expect(f.dispatched()).toBe(0);
  f.answer(async (card) => ({
    behavior: "allow",
    updatedInput: Object.fromEntries(Object.entries(card.input).reverse()),
  }));
  expect(await f.call()).toMatchObject({ ok: true });
  expect(f.dispatched()).toBe(1);
});
test("google voice refuses before showing a needed card and policy admission runs in voice", async () => {
  const f = fixture();
  expect(await f.call(GOOGLE_MODIFY, { ...f.turn, posture: "voice" })).toMatchObject({
    ok: false,
    error: { reason: "voice_posture" },
  });
  expect(f.cards, "GOOGLE_VOICE_NO_CARD").toHaveLength(0);
  expect(f.dispatched()).toBe(0);
  const allowed = fixture("allow");
  expect(await allowed.call(GOOGLE_MODIFY, { ...allowed.turn, posture: "voice" })).toMatchObject({
    ok: true,
    admission: "policy",
  });
  expect(allowed.cards).toHaveLength(0);
  expect(allowed.dispatched()).toBe(1);
});
test("google non-owner refuses before any preparation", async () => {
  const f = fixture();
  f.change("owner");
  expect(await f.call()).toMatchObject({ ok: false, error: { reason: "not_owner" } });
  expect(f.prepares()).toBe(0);
  expect(f.cards).toHaveLength(0);
  expect(f.dispatched()).toBe(0);
});
for (const kind of ["authority", "policy", "safety"])
  test(`google ${kind} change during card refuses post-card dispatch`, async () => {
    const f = fixture();
    f.answer(async () => {
      f.change(kind);
      return { behavior: "allow" };
    });
    expect(await f.call(), "GOOGLE_POST_CARD_LIVE_REFUSAL").toMatchObject({
      ok: false,
      error: {
        reason:
          kind === "authority"
            ? "cancelled"
            : kind === "policy"
              ? "policy_changed"
              : "safety_changed",
      },
    });
    expect(f.dispatched(), "GOOGLE_POST_CARD_ZERO_DISPATCH").toBe(0);
    expect(f.prepares(), "GOOGLE_POST_CARD_NO_STALE_PREREAD").toBe(1);
  });
for (const kind of ["authority", "policy", "safety", "taint", "routing"])
  test(`google ${kind} change at final admission refuses card-less dispatch`, async () => {
    const f = fixture("allow");
    f.prepare(async (call) => {
      const p = googleModifyPrepared(call, () => {
        throw new Error("must not dispatch");
      });
      const execute = p.execute;
      p.execute = async (check, hooks) => {
        f.change(kind);
        return execute(check, hooks);
      };
      return p;
    });
    expect(await f.call(), "GOOGLE_FINAL_ADMISSION_REFUSAL").toMatchObject({ ok: false });
    // The admission was recorded before execute; the refusal follows it, and the never-dispatched inverse is withdrawn.
    expect(
      (
        f.db
          .query(
            "SELECT json_extract(payload,'$.decision') AS decision FROM governance_events ORDER BY id",
          )
          .all() as { decision: string }[]
      ).map((row) => row.decision),
      "GOOGLE_REFUSAL_FOLLOWS_ADMISSION",
    ).toEqual(["allowed", "refused"]);
    expect(
      f.db.query("SELECT COUNT(*) AS n FROM google_inverses").get(),
      "GOOGLE_UNDISPATCHED_INVERSE_WITHDRAWN",
    ).toEqual({ n: 0 });
  });
for (const kind of ["authority", "policy", "safety"])
  test(`google ${kind} change while waiting for account lock refuses`, async () => {
    const f = fixture("allow"),
      entered = deferred<void>(),
      release = deferred<void>();
    let executions = 0,
      prepares = 0;
    f.prepare(async (call) => {
      prepares++;
      const p = googleModifyPrepared(call);
      p.execute = async (final) => {
        const error = final();
        if (error) return { ok: false, error };
        executions++;
        entered.resolve();
        await release.promise;
        return { ok: true, result: GOOGLE_CARD.payload };
      };
      return p;
    });
    const first = f.call();
    await entered.promise;
    const second = f.call();
    f.change(kind);
    release.resolve();
    await first;
    expect(await second).toMatchObject({ ok: false });
    expect(executions).toBe(1);
    expect(prepares, "GOOGLE_LOCK_WAIT_NO_STALE_PREREAD").toBe(1);
  });
test("google card-less unknown outcome dispatches once, marks its inverse unknown, and a later routing change refuses", async () => {
  const f = fixture("allow");
  let invocations = 0;
  f.prepare(async (call) => {
    const p = googleModifyPrepared(call);
    p.execute = async (check) => {
      const error = check();
      if (error) return { ok: false, error };
      invocations++;
      throw new Error("timeout");
    };
    return p;
  });
  expect(await f.call()).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
  expect(invocations, "GOOGLE_UNKNOWN_ONE_DISPATCH").toBe(1);
  expect(f.db.query("SELECT state FROM google_inverses").get()).toEqual({ state: "unknown" });
  f.change("routing");
  expect(await f.call()).toMatchObject({ ok: false, error: { reason: "recipient_restricted" } });
  expect(invocations).toBe(1);
});
test("google send lock survives card wait, blocks send and save, and decline releases only its owner", async () => {
  const f = fixture(),
    shown = deferred<void>(),
    answer = deferred<PermissionDecision>();
  f.answer(async () => {
    shown.resolve();
    return answer.promise;
  });
  const first = f.call(GOOGLE_SEND);
  await shown.promise;
  expect(f.db.query("SELECT COUNT(*) n FROM google_send_locks").get()).toEqual({ n: 1 });
  for (const call of [
    GOOGLE_SEND,
    {
      tool: "brain_google_gmail_draft",
      input: { action: "update", draft_id: "r123", body: "The loom is ready." },
    },
  ] as GoogleToolCall[]) {
    expect(await f.call(call), "GOOGLE_LOCK_BLOCKS_COMPETITORS").toMatchObject({
      ok: false,
      error: { reason: "draft_locked" },
    });
  }
  await f.state.releaseSendLock("aeaea", f.cards[0]!.toolUseId);
  expect(f.db.query("SELECT COUNT(*) n FROM google_send_locks").get()).toEqual({ n: 1 });
  f.answer(async () => ({ behavior: "allow" }));
  expect(
    await f.call({ tool: "brain_google_gmail_send", input: { draft_id: "r124" } }),
    "GOOGLE_OTHER_DRAFT_REMAINS_USABLE",
  ).toMatchObject({ ok: true });
  answer.resolve({ behavior: "deny", message: "Declined" });
  await first;
  expect(
    f.db.query("SELECT COUNT(*) n FROM google_send_locks").get(),
    "GOOGLE_DECLINE_RELEASES_LOCK",
  ).toEqual({ n: 0 });
  f.answer(async () => ({ behavior: "allow" }));
  expect(await f.call(GOOGLE_SEND)).toMatchObject({ ok: true });
  expect(f.db.query("SELECT COUNT(*) n FROM google_send_locks").get()).toEqual({ n: 0 });
});
for (const ending of ["allow", "edited", "stop", "withdrawn"])
  test(`google send card ${ending} releases lock and another session remains usable`, async () => {
    const f = fixture();
    f.answer(async (card) => {
      if (ending === "stop") {
        f.controller.abort();
        return { behavior: "deny", message: "Stopped" };
      }
      if (ending === "withdrawn") throw new Error("withdrawn");
      return {
        behavior: "allow",
        ...(ending === "edited" ? { updatedInput: { ...card.input, tainted: true } } : {}),
      };
    });
    await f.call(GOOGLE_SEND);
    expect(f.db.query("SELECT COUNT(*) n FROM google_send_locks").get()).toEqual({ n: 0 });
    f.answer(async () => ({ behavior: "allow" }));
    const other: GoogleToolsTurn = {
      ...f.turn,
      turnId: "turn-aeaea",
      sessionId: () => "aeaea",
      write: { ...f.turn.write!, signal: new AbortController().signal },
    };
    expect(await f.call(GOOGLE_MODIFY, other)).toMatchObject({ ok: true });
  });

test("google unknown card-less outcome consumes the turn item limit before the next call", async () => {
  const f = fixture("allow", 1);
  let dispatches = 0;
  f.prepare(async (call) => {
    const p = googleModifyPrepared(call);
    p.execute = async (final) => {
      const error = final();
      if (error) return { ok: false, error };
      dispatches++;
      throw new Error("timeout");
    };
    return p;
  });
  expect(await f.call()).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
  expect(f.cards).toHaveLength(0);
  f.answer(async () => ({ behavior: "deny", message: "No second change" }));
  expect(await f.call()).toMatchObject({ ok: false, error: { reason: "declined" } });
  expect(f.cards, "GOOGLE_UNKNOWN_DOES_NOT_REFUND_ITEMS").toHaveLength(1);
  expect(dispatches).toBe(1);
});
test("google changed prepared payload is refused after the exact card", async () => {
  const f = fixture();
  let prepared = 0;
  f.prepare(async (call) => {
    const p = googleModifyPrepared(call);
    if (prepared++)
      p.card = {
        ...GOOGLE_CARD,
        payload: { ...GOOGLE_CARD.payload, message_ids: ["19a0c3d2e4f50602"] },
      };
    return p;
  });
  expect(await f.call()).toMatchObject({ ok: false, error: { reason: "prepared_changed" } });
});
test("google irreversible receipt contains metadata only and no full message", async () => {
  const f = fixture();
  expect(await f.call(GOOGLE_SEND)).toMatchObject({
    ok: true,
    effect: "irreversible",
    admission: "card",
  });
  const stored = f.db
    .query("SELECT payload FROM governance_events WHERE kind='outward_action'")
    .get() as { payload: string };
  expect(stored.payload).not.toContain("The voyage is over.");
  expect(stored.payload).not.toContain("odysseus@example.com");
  expect(JSON.parse(stored.payload)).toMatchObject({
    action: "google_write",
    inputTruncated: false,
    decision: "approved",
  });
});

for (const failure of ["timeout", "abort", "ambiguous"] as const)
  test(`google returned ${failure} after dispatch is unknown and never retried`, async () => {
    const f = fixture();
    let dispatches = 0;
    f.prepare(async (call) => {
      const p = googleModifyPrepared(call);
      p.execute = async (final) => {
        const refused = final();
        if (refused) return { ok: false, error: refused };
        dispatches++;
        if (failure === "abort") f.controller.abort();
        return {
          ok: false,
          error: { code: "upstream_error", reason: failure, message: "No read answer" },
        };
      };
      return p;
    });
    expect(await f.call()).toMatchObject({
      ok: false,
      error: {
        code: "outcome_unknown",
        message: "The write may or may not have happened at Google; check before trying again.",
      },
    });
    expect(dispatches).toBe(1);
    expect(f.db.query("SELECT state FROM google_inverses").get()).toEqual({ state: "unknown" });
  });

test("google failed card lock release retries automatically and leaves unrelated writes usable", async () => {
  const f = fixture();
  const release = f.state.releaseSendLock;
  let attempts = 0;
  f.state.releaseSendLock = async (...args) => {
    if (++attempts === 1) throw new Error("injected release failure");
    return release(...args);
  };
  f.answer(async () => ({ behavior: "deny", message: "Declined" }));
  // The card's lock goes as the call ends (#5604 item 64): the decline stands, and its release is retried.
  expect(await f.call(GOOGLE_SEND), "GOOGLE_UNRELEASED_DECLINE_STANDS").toMatchObject({
    ok: false,
    error: { reason: "declined" },
  });
  expect(f.db.query("SELECT COUNT(*) n FROM google_send_locks").get()).toEqual({ n: 1 });
  // The failed release is told to the host log (#5604 item 71), by the error's class only (#6112).
  expect(
    f.reports.filter((message) => message.startsWith("Google card lock release")),
    "GOOGLE_UNRELEASED_DECLINE_REPORTED",
  ).toEqual(["Google card lock release failed: Error"]);
  f.answer(async () => ({ behavior: "allow" }));
  expect(await f.call()).toMatchObject({ ok: true });
  const until = Date.now() + watchdogMs(5_000);
  while (attempts < 2) {
    if (Date.now() > until) throw new Error("Google lock cleanup did not retry");
    await Bun.sleep(20);
  }
  expect(f.db.query("SELECT COUNT(*) n FROM google_send_locks").get()).toEqual({ n: 0 });
});

for (const kind of ["authority", "policy", "safety"])
  test(`google ${kind} change during decision commit refuses dispatch`, async () => {
    const f = fixture("allow"),
      entered = deferred<void>(),
      release = deferred<void>();
    const original = f.state.commitGoogleDecision;
    let first = true;
    f.state.commitGoogleDecision = async (...args) => {
      if (first) {
        first = false;
        entered.resolve();
        await release.promise;
      }
      return original(...args);
    };
    const pending = f.call();
    await entered.promise;
    f.change(kind);
    release.resolve();
    expect(await pending).toMatchObject({ ok: false });
    expect(f.dispatched(), "GOOGLE_RECORD_WAIT_CHANGE_ZERO_DISPATCH").toBe(0);
  });

for (const kind of ["evidenceRevision", "trustRevision", "restricted"])
  test(`google ${kind} change after the card settles refuses before dispatch`, async () => {
    const f = fixture();
    let prepared = 0;
    f.prepare(async (call) => {
      if (++prepared === 2) f.change(kind);
      return googleModifyPrepared(call, () => {
        throw new Error("must not dispatch");
      });
    });
    expect(await f.call(), "GOOGLE_APPROVED_SAFETY_PINNED").toMatchObject({
      ok: false,
      error: { reason: "safety_changed" },
    });
    expect(f.cards).toHaveLength(1);
    expect(f.db.query("SELECT COUNT(*) AS n FROM google_inverses").get()).toEqual({ n: 0 });
  });

/**
 * A schema-valid send card whose escaped text reaches `bytes` of JSON: a body
 * of quotes at its bound, then display-only send-list matches of quotes (a
 * send carries no threading header to pad, #4214).
 */
function sendCardReaching(bytes: number): (call: GoogleToolCall) => Promise<PreparedGoogleWrite> {
  return async (call) => {
    const p = googleSendPrepared(call);
    const payload = p.card.payload as Extract<
      GoogleMailApproval,
      { operation: "gmail.draft.send" }
    >["payload"];
    const message = { ...payload.message, body_text: '"'.repeat(GMAIL_LIMITS.draftBodyChars) };
    const matches: { field: "to"; address: string; entry: string }[] = [];
    const sized = () =>
      jsonBytes({ ...p.card, payload: { ...payload, message, recipient_matches: matches } });
    while (matches.length < 3 * GMAIL_LIMITS.recipientsPerField && sized() < bytes)
      matches.push({
        field: "to",
        address: `${'"'.repeat(300)}${matches.length}`,
        entry: '"'.repeat(318),
      });
    while (matches.length && sized() > bytes) matches.pop();
    p.card = {
      ...p.card,
      payload: { ...payload, message, recipient_matches: matches },
    } as GoogleMailApproval;
    return p;
  };
}
test("google refuses an approval card too large to show exactly, before any lock or card", async () => {
  const f = fixture();
  f.prepare(async (call) => {
    const p = await sendCardReaching(Infinity)(call);
    expect(jsonBytes(p.card), "GOOGLE_FIXTURE_OVER_BUDGET").toBeGreaterThan(
      GOOGLE_APPROVAL_CARD_BYTES,
    );
    return p;
  });
  expect(await f.call(GOOGLE_SEND), "GOOGLE_CARD_TOO_LARGE_REFUSED").toMatchObject({
    ok: false,
    error: { code: "draft_not_displayable", reason: "card_too_large" },
  });
  expect(f.cards).toHaveLength(0);
  expect(f.dispatched()).toBe(0);
  expect(f.db.query("SELECT COUNT(*) AS n FROM google_send_locks").get()).toEqual({ n: 0 });
});
test("google approval frame at the card budget replicates byte for byte", async () => {
  const f = fixture();
  f.prepare(sendCardReaching(GOOGLE_APPROVAL_CARD_BYTES));
  f.answer(async () => ({ behavior: "deny", message: "Not now." }));
  await f.call(GOOGLE_SEND);
  expect(f.cards).toHaveLength(1);
  const frame = { type: "tool_approval_request", ...f.cards[0]! };
  expect(jsonBytes(f.cards[0]!.input), "GOOGLE_FIXTURE_NEAR_BUDGET").toBeGreaterThan(
    GOOGLE_APPROVAL_CARD_BYTES - 5_000,
  );
  expect(jsonBytes(frame)).toBeLessThan(MAX_WS_MESSAGE_BYTES);
  expect(shrinkForReplication(frame), "GOOGLE_CARD_NEVER_SHRUNK").toEqual(frame);
});

test("google withdrawal and unknown marking that fail are retried until they land", async () => {
  const f = fixture("allow");
  f.db.exec(
    "CREATE TRIGGER google_withdraw_failure BEFORE DELETE ON google_inverses BEGIN SELECT RAISE(ABORT, 'withdraw failed'); END",
  );
  f.prepare(async (call) => {
    const p = googleModifyPrepared(call);
    const execute = p.execute;
    p.execute = async (check, hooks) => {
      f.change("authority");
      return execute(check, hooks);
    };
    return p;
  });
  expect(await f.call(), "GOOGLE_FINAL_ADMISSION_REFUSAL").toMatchObject({ ok: false });
  expect(
    f.db.query("SELECT state FROM google_inverses").all(),
    "GOOGLE_WITHDRAWAL_FAILED_ONCE",
  ).toEqual([{ state: "prepared" }]);
  f.db.exec("DROP TRIGGER google_withdraw_failure");
  const until = Date.now() + watchdogMs(10_000);
  while ((f.db.query("SELECT COUNT(*) AS n FROM google_inverses").get() as { n: number }).n > 0) {
    if (Date.now() > until)
      throw new Error("GOOGLE_WITHDRAWAL_RETRIED: the undispatched inverse was never withdrawn");
    await Bun.sleep(20);
  }
  const g = fixture("allow");
  g.db.exec(
    "CREATE TRIGGER google_unknown_failure BEFORE UPDATE ON google_inverses WHEN NEW.state='unknown' BEGIN SELECT RAISE(ABORT, 'unknown failed'); END",
  );
  g.prepare(async (call) => {
    const p = googleModifyPrepared(call);
    p.execute = async (check) => {
      const error = check();
      if (error) return { ok: false, error };
      return {
        ok: false,
        error: { code: "outcome_unknown", reason: "timeout", message: "timed out" },
      };
    };
    return p;
  });
  expect(await g.call()).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
  expect(g.db.query("SELECT state FROM google_inverses").all()).toEqual([{ state: "prepared" }]);
  g.db.exec("DROP TRIGGER google_unknown_failure");
  while (
    (g.db.query("SELECT state FROM google_inverses").get() as { state: string }).state !== "unknown"
  ) {
    if (Date.now() > until)
      throw new Error("GOOGLE_UNKNOWN_MARKING_RETRIED: the dispatched inverse stayed prepared");
    await Bun.sleep(20);
  }
}, 30_000);

test("google startup cleanup failure restricts writes until a retry restores readiness", async () => {
  let failing = true;
  const startup = await initializeGoogleWrites(
    {
      clearSendLocksAtHostStart: async () => {
        if (failing) throw new Error("locked");
      },
      pruneExpiredInverses: async () => 0,
      settleInterruptedInversesAtHostStart: async () => ({ settled: 0, unreadable: [] }),
    } as unknown as Parameters<typeof initializeGoogleWrites>[0],
    () => {},
  );
  try {
    expect(startup.ready(), "GOOGLE_STARTUP_FAILURE_RESTRICTS").toBe(false);
    failing = false;
    const until = Date.now() + watchdogMs(10_000);
    while (!startup.ready()) {
      if (Date.now() > until)
        throw new Error("GOOGLE_STARTUP_RECOVERS_READY: writes never became ready again");
      await Bun.sleep(20);
    }
  } finally {
    startup.close();
  }
}, 30_000);

test("google startup whose lease cannot be written keeps writes unready and settles nothing until a retry writes it (#5604)", async () => {
  let failing = true;
  const steps: string[] = [];
  const startup = await initializeGoogleWrites(
    {
      clearSendLocksAtHostStart: async () => {
        steps.push("locks");
      },
      pruneExpiredInverses: async () => 0,
      settleInterruptedInversesAtHostStart: async () => {
        steps.push("settle");
        return { settled: 0, unreadable: [] };
      },
    } as unknown as Parameters<typeof initializeGoogleWrites>[0],
    () => {},
    async () => {
      steps.push("allowances");
    },
    {
      lease: {
        hostEpoch: "ithaca-epoch",
        acquire: async () => {
          if (failing) throw new Error("lease table locked");
        },
        renew: async () => null,
        release: async () => {},
      },
    },
  );
  try {
    expect(startup.ready(), "GOOGLE_STARTUP_UNLEASED_RESTRICTS").toBe(false);
    expect(steps, "GOOGLE_STARTUP_UNLEASED_SETTLES_NOTHING").toEqual([]);
    failing = false;
    const until = Date.now() + watchdogMs(10_000);
    while (!startup.ready()) {
      if (Date.now() > until)
        throw new Error("GOOGLE_STARTUP_LEASED_READY: writes never became ready again");
      await Bun.sleep(20);
    }
    expect(steps, "GOOGLE_STARTUP_LEASED_SETTLES").toEqual(["allowances", "locks", "settle"]);
  } finally {
    await startup.close();
  }
}, 30_000);

test("google write records a changed message only into its own prepared modify inverse, after a dispatch and while the call runs (#5520)", async () => {
  const f = fixture("allow");
  const message = GOOGLE_CARD.payload.message_ids[0]!;
  /** Each row's account and state, and the messages it recorded as changed. */
  const rows = () =>
    (
      f.db
        .query(
          "SELECT account_identity,state,inverse_json FROM google_inverses ORDER BY decision_event_id",
        )
        .all() as { account_identity: string; state: string; inverse_json: string }[]
    ).map((row) => [
      row.account_identity,
      row.state,
      JSON.parse(row.inverse_json).changed_message_ids ?? null,
    ]);
  let retained: ((id: string) => Promise<void>) | undefined,
    calls = 0,
    other: unknown,
    own: unknown;
  const early: unknown[] = [],
    paused = deferred<void>(),
    resume = deferred<void>();
  f.prepare(async (call) => ({
    ...googleModifyPrepared(call),
    execute: async (final, hooks) => {
      const first = calls++ === 0;
      // Before any dispatch nothing changed, so nothing records.
      if (first)
        early.push(
          await hooks!.changed(message).then(
            () => null,
            (error: Error) => error.message,
          ),
        );
      const refusal = final();
      if (refusal) return { ok: false, error: refusal };
      // The first call holds between its dispatch and its record while a second call runs.
      if (first) {
        paused.resolve();
        await resume.promise;
      }
      await hooks!.changed(message);
      if (first) {
        own = rows();
        retained = (id) => hooks!.changed(id);
      } else other = rows();
      return { ok: true, result: structuredClone(GOOGLE_CARD.payload) };
    },
  }));
  const held = f.call();
  await paused.promise;
  expect(early, "GOOGLE_CHANGE_BEFORE_DISPATCH_REFUSED").toEqual([
    "No prepared modify inverse records this change",
  ]);
  // The second call runs as another account, so the account lock does not wait for the first; both plan the same next message.
  f.identity("penelope@example.com");
  expect(await f.call()).toMatchObject({ ok: true });
  expect(other, "GOOGLE_CHANGE_OTHER_CALL_UNTOUCHED").toEqual([
    ["odysseus@example.com", "prepared", null],
    ["penelope@example.com", "prepared", [message]],
  ]);
  resume.resolve();
  expect(await held).toMatchObject({ ok: true });
  expect(own, "GOOGLE_CHANGE_RECORDED_OWN_ROW").toEqual([
    ["odysseus@example.com", "prepared", [message]],
    ["penelope@example.com", "confirmed", null],
  ]);
  expect(rows(), "GOOGLE_CHANGE_BOTH_CONFIRMED").toEqual([
    ["odysseus@example.com", "confirmed", null],
    ["penelope@example.com", "confirmed", null],
  ]);
  await expectRejection(
    retained!(message),
    "No prepared modify inverse records this change",
    "GOOGLE_CHANGE_AFTER_SETTLE_REFUSED",
  );
});

test("google final admission closes when execute settles, so a retained callback never dispatches late", async () => {
  const f = fixture("allow");
  let retained: (() => unknown) | undefined, late: unknown;
  f.prepare(async (call) => {
    const p = googleModifyPrepared(call, () => {
      throw new Error("must not dispatch");
    });
    const execute = p.execute;
    p.execute = async (check) => {
      retained = () => check();
      void execute;
      return {
        ok: false,
        error: { code: "upstream_error", reason: "gave_up", message: "gave up" },
      };
    };
    return p;
  });
  expect(await f.call()).toMatchObject({ ok: false, error: { reason: "missing_admission" } });
  late = retained!();
  expect(late, "GOOGLE_ADMISSION_CLOSED_AFTER_SETTLE").toMatchObject({
    reason: "admission_closed",
  });
  expect(f.db.query("SELECT COUNT(*) AS n FROM google_inverses").get()).toEqual({ n: 0 });
});

test("google lost commit replies leave no inverse and no send lock behind", async () => {
  const f = fixture("allow");
  const turn: GoogleToolsTurn = {
    ...f.turn,
    write: {
      ...f.turn.write!,
      record: async (...args) => {
        await f.state.commitGoogleDecision(...args);
        throw new Error("reply lost");
      },
    },
  };
  expect(await f.call(GOOGLE_MODIFY, turn), "GOOGLE_LOST_RECORD_REPLY_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "recording_unavailable" },
  });
  expect(f.dispatched()).toBe(0);
  expect(
    f.db.query("SELECT COUNT(*) AS n FROM google_inverses").get(),
    "GOOGLE_LOST_RECORD_REPLY_WITHDRAWS",
  ).toEqual({ n: 0 });
  expect(
    (
      f.db
        .query(
          "SELECT json_extract(payload,'$.callId') AS call, json_extract(payload,'$.decision') AS decision FROM governance_events ORDER BY id",
        )
        .all() as { call: string; decision: string }[]
    ).map((row) => row.decision),
    "GOOGLE_LOST_RECORD_REPLY_REFUSAL_FOLLOWS",
  ).toEqual(["allowed", "refused"]);
  expect(
    new Set(
      (
        f.db
          .query("SELECT json_extract(payload,'$.callId') AS call FROM governance_events")
          .all() as { call: string }[]
      ).map((row) => row.call),
    ).size,
  ).toBe(1);
  const g = fixture();
  const acquire = g.state.acquireSendLock;
  g.state.acquireSendLock = async (input) => {
    await acquire(input);
    throw new Error("reply lost");
  };
  expect(await g.call(GOOGLE_SEND)).toMatchObject({ ok: false });
  expect(g.cards).toHaveLength(0);
  expect(g.dispatched()).toBe(0);
  expect(
    g.db.query("SELECT COUNT(*) AS n FROM google_send_locks").get(),
    "GOOGLE_LOST_LOCK_REPLY_RELEASES",
  ).toEqual({ n: 0 });
});

test("google remembered approvals are inert when tainted and deny wins", async () => {
  const f = fixture();
  f.answer(async () => ({ behavior: "allow", always: true }));
  await f.call();
  f.tainted(true);
  f.answer(async () => ({ behavior: "allow" }));
  expect(await f.call(), "GOOGLE_TAINT_IGNORES_MEMORY").toMatchObject({
    ok: true,
    admission: "card",
  });
  expect(f.cards.at(-1)!.input).toMatchObject({
    offers: { allow_always: false, allow_for_session: true },
  });
  f.tainted(false);
  const deniedPolicy = { ...googlePolicy(), operations: { "gmail.modify": "deny" as const } };
  f.setPolicy(deniedPolicy);
  const denied = { ...f.turn, policy: () => deniedPolicy };
  expect(await f.call(GOOGLE_MODIFY, denied), "GOOGLE_DENY_ABOVE_MEMORY").toMatchObject({
    ok: false,
    error: { reason: "operation_denied" },
  });
});

test("google session allowance admits voice only for its operation and entity", async () => {
  const f = fixture();
  f.tainted(true);
  f.answer(async () => ({ behavior: "allow", forSession: true }));
  expect(await f.call()).toMatchObject({ ok: true, admission: "card" });
  expect(
    await f.call(GOOGLE_MODIFY, { ...f.turn, posture: "voice" }),
    "GOOGLE_SESSION_VOICE",
  ).toMatchObject({ ok: true, admission: "session_allowance" });
  const other: GoogleToolCall = {
    tool: "brain_google_gmail_modify",
    input: { message_ids: ["19a0c3d2e4f50601"], add_label_ids: ["STARRED"] },
  };
  expect(await f.call(other, { ...f.turn, posture: "voice" }), "GOOGLE_ENTITY_BOUND").toMatchObject(
    { ok: false, error: { reason: "voice_posture" } },
  );
  f.db.query("UPDATE google_session_allowances SET operation='gmail.draft.save'").run();
  expect(
    await f.call(GOOGLE_MODIFY, { ...f.turn, posture: "voice" }),
    "GOOGLE_OPERATION_BOUND",
  ).toMatchObject({ ok: false, error: { reason: "voice_posture" } });
  expect(f.cards).toHaveLength(1);
});

for (const boundary of ["24 hours", "host restart"])
  test(`google session allowance expires at ${boundary}`, async () => {
    const f = fixture();
    f.tainted(true);
    f.answer(async () => ({ behavior: "allow", forSession: true }));
    await f.call();
    if (boundary === "24 hours") f.clock(f.now() + 86_400_000);
    else f.db.query("UPDATE google_session_allowances SET host_epoch='previous-process'").run();
    expect(
      await f.call(GOOGLE_MODIFY, { ...f.turn, posture: "voice" }),
      "GOOGLE_ALLOWANCE_EXPIRED",
    ).toMatchObject({ ok: false, error: { reason: "voice_posture" } });
  });

test("google session allowance ceiling is 100 across turns", async () => {
  const f = fixture();
  f.tainted(true);
  f.answer(async () => ({ behavior: "allow", forSession: true }));
  await f.call();
  for (let i = 0; i < 100; i++)
    expect(
      await f.call(GOOGLE_MODIFY, {
        ...f.turn,
        turnId: `voyage-${i}`,
        posture: "voice",
        write: { ...f.turn.write! },
      }),
    ).toMatchObject({ ok: true, admission: "session_allowance" });
  expect(
    await f.call(GOOGLE_MODIFY, { ...f.turn, posture: "voice", write: { ...f.turn.write! } }),
    "GOOGLE_ALLOWANCE_100_CEILING",
  ).toMatchObject({ ok: false, error: { reason: "voice_posture" } });
});

for (const kind of ["policy", "principal", "normal"])
  test(`google session allowance permanently voids on ${kind}`, async () => {
    const f = fixture();
    f.tainted(true);
    f.answer(async () => ({ behavior: "allow", forSession: true }));
    await f.call();
    if (kind === "policy") f.change("policy");
    if (kind === "principal") f.owner(false);
    if (kind === "normal") f.tainted(false);
    await f.call(GOOGLE_MODIFY, { ...f.turn, posture: "voice" });
    expect(
      f.db.query("SELECT COUNT(*) n FROM google_session_allowances").get(),
      "GOOGLE_ALLOWANCE_VOID",
    ).toEqual({ n: 0 });
    f.owner(true);
    f.tainted(true);
    expect(await f.call(GOOGLE_MODIFY, { ...f.turn, posture: "voice" })).toMatchObject({
      ok: false,
    });
  });

test("google session allowance admits nothing after latch recovery while its chat's safety evidence is unreadable", async () => {
  const f = fixture();
  f.tainted(true);
  f.answer(async () => ({ behavior: "allow", forSession: true }));
  // The production admission read: the chat's own safety projection, not a stub.
  const live = createEffectiveSafety(f.db, {
    turnId: "turn-ithaca",
    sessionId: () => "ithaca",
    policyHash: JSON.stringify(googlePolicy()),
    authority: () => ({ current: true, epoch: "0" }),
  });
  const turn = (posture: GoogleToolsTurn["posture"]): GoogleToolsTurn => ({
    ...f.turn,
    posture,
    write: { ...f.turn.write!, safety: () => live.read() },
  });
  // A classified chat with complete coverage, restricted only by one unresolved occurrence.
  beginSafetyCollection(f.db, {
    turnId: "ogygia",
    bindingId: "ogygia",
    sessionId: null,
    principalId: "odysseus",
    backendId: "claude",
    at: f.now(),
    policyHash: null,
  });
  safetyCatalogCreated(f.db, "ithaca", "odysseus", "ogygia");
  bindSafetyCollection(f.db, "ogygia", "ithaca");
  acknowledgeSafety(f.db, "ogygia", "claude", 1);
  endSafetyCollection(f.db, "ogygia");
  const occurrence = (id: string, sequence: string, payload: string) =>
    f.db.run(
      `INSERT INTO safety_records(id,collection_id,sequence,observed_at,kind,occurrence_id,state,payload,bytes,reserved_rows,reserved_bytes)
    SELECT ?,id,?,1,'occurrence',?,'finalized',?,1,1,1 FROM safety_collections WHERE turn_id='ogygia'`,
      [id, sequence, id, payload],
    );
  occurrence("circe", "900000000002", '{"admission":{"trusted":false}}');
  expect(live.read().restricted).toBe(true);
  expect(await f.call(GOOGLE_MODIFY, turn("interactive"))).toMatchObject({
    ok: true,
    admission: "card",
  });
  expect(await f.call(GOOGLE_MODIFY, turn("voice")), "GOOGLE_LIVE_SAFETY_ALLOWANCE").toMatchObject({
    ok: true,
    admission: "session_allowance",
  });
  // Its sequence sorts first, so continuity reads it before the readable one.
  occurrence("calypso", "900000000001", "not-json");
  latchSafety(f.db, null, "recording_failed");
  recoverSafetyRecording(f.db);
  expect(
    f.db.query("SELECT failed FROM safety_meta").get(),
    "GOOGLE_UNREADABLE_LATCH_CLEARED",
  ).toEqual({ failed: 0 });
  const remaining = f.db.query("SELECT remaining_items FROM google_session_allowances").get(),
    dispatched = f.dispatched();
  expect(remaining, "GOOGLE_UNREADABLE_ALLOWANCE_KEPT").toEqual({ remaining_items: 99 });
  expect(() => live.read(), "GOOGLE_UNREADABLE_PROJECTION_THROWS").toThrow(
    "Safety evidence is unreadable",
  );
  expect(
    await f.call(GOOGLE_MODIFY, turn("voice")),
    "GOOGLE_UNREADABLE_SAFETY_REFUSES",
  ).toMatchObject({ ok: false, error: { reason: "safety_changed" } });
  expect(f.dispatched(), "GOOGLE_UNREADABLE_NO_DISPATCH").toBe(dispatched);
  expect(
    f.db.query("SELECT remaining_items FROM google_session_allowances").get(),
    "GOOGLE_UNREADABLE_NOT_CHARGED",
  ).toEqual(remaining);
  // Control: the unreadable record alone refused it. The chat stayed restricted, so the allowance still holds.
  f.db.run("DELETE FROM safety_records WHERE id='calypso'");
  expect(await f.call(GOOGLE_MODIFY, turn("voice")), "GOOGLE_READABLE_AGAIN_ADMITS").toMatchObject({
    ok: true,
    admission: "session_allowance",
  });
});

// SQLite's extractors read JSON5 and JSONB payloads that json_valid rejects.
// Continuity keeps the allowance on such a payload, so the projection must not
// read trust from it either: otherwise a normal interval nobody observes is
// missed, and the kept allowance is usable again once the chat re-restricts (#4631).
for (const encoding of ["json5", "jsonb"] as const)
  test(`google session allowance does not survive an unobserved normal interval behind a ${encoding} occurrence`, async () => {
    const f = fixture();
    f.tainted(true);
    const version = (f.db.query("SELECT sqlite_version() v").get() as { v: string }).v;
    if (encoding === "jsonb") {
      let supported = true;
      try {
        f.db.query("SELECT jsonb('{}')").get();
      } catch {
        supported = false;
      }
      const [major = 0, minor = 0] = version.split(".").map(Number);
      expect(supported, "GOOGLE_JSONB_COVERAGE " + version).toBe(
        major > 3 || (major === 3 && minor >= 45),
      );
      // Below 3.45 SQLite cannot construct JSONB, so this fixture cannot be built here.
      if (!supported) return;
    }
    const live = createEffectiveSafety(f.db, {
      turnId: "turn-ithaca",
      sessionId: () => "ithaca",
      policyHash: JSON.stringify(googlePolicy()),
      authority: () => ({ current: true, epoch: "0" }),
    });
    const voice: GoogleToolsTurn = {
      ...f.turn,
      posture: "voice",
      write: { ...f.turn.write!, safety: () => live.read() },
    };
    beginSafetyCollection(f.db, {
      turnId: "scheria",
      bindingId: "scheria",
      sessionId: null,
      principalId: "odysseus",
      backendId: "claude",
      at: f.now(),
      policyHash: null,
    });
    safetyCatalogCreated(f.db, "ithaca", "odysseus", "scheria");
    bindSafetyCollection(f.db, "scheria", "ithaca");
    acknowledgeSafety(f.db, "scheria", "claude", 1);
    expect(live.read().restricted).toBe(false);
    // Restricted only by a pending reservation when the allowance is granted.
    reserveSafetyWrite(f.db, "scheria", "pending-scheria", 100);
    await f.allowances.grant(
      {
        sessionId: "ithaca",
        principalId: "odysseus",
        brainId: "brain",
        accountIdentity: "odysseus@example.com",
        hostEpoch: "ithaca-epoch",
        policyHash: JSON.stringify(googlePolicy()),
        now: f.now(),
        tainted: true,
        authorized: true,
      },
      "gmail.modify",
      ["archive"],
      "card-scheria",
    );
    const occurrence = (id: string, sequence: string, payload: string) =>
      f.db.run(
        `INSERT INTO safety_records(id,collection_id,sequence,observed_at,kind,occurrence_id,state,payload,bytes,reserved_rows,reserved_bytes)
    SELECT ?,id,?,1,'occurrence',?,'finalized',?,1,1,1 FROM safety_collections WHERE turn_id='scheria'`,
        [id, sequence, id, payload],
      );
    // A trusted occurrence that only SQLite's extractors can read, by manual edit.
    occurrence(
      "nausicaa",
      "900000000001",
      encoding === "json5" ? "{admission:{trusted:true}}" : '{"admission":{"trusted":true}}',
    );
    if (encoding === "jsonb")
      f.db.run("UPDATE safety_records SET payload=jsonb(payload) WHERE id='nausicaa'");
    // The normal transition, with no Google call to observe it.
    releaseSafetyWrite(f.db, "pending-scheria");
    expect(
      f.db.query("SELECT COUNT(*) n FROM google_session_allowances").get(),
      "GOOGLE_NONCANONICAL_ALLOWANCE_KEPT",
    ).toEqual({ n: 1 });
    let afterRelease: string;
    try {
      afterRelease = safetyProjection(f.db, null, "ithaca").restriction;
    } catch (error) {
      afterRelease = (error as Error).message;
    }
    // An ordinary untrusted occurrence restricts the chat again.
    occurrence("arete", "900000000002", '{"admission":{"trusted":false}}');
    const dispatched = f.dispatched();
    expect(
      await f.call(GOOGLE_MODIFY, voice),
      "GOOGLE_NONCANONICAL_ALLOWANCE_REFUSED",
    ).toMatchObject({ ok: false, error: { reason: "safety_changed" } });
    expect(f.dispatched(), "GOOGLE_NONCANONICAL_NO_DISPATCH").toBe(dispatched);
    expect(
      f.db.query("SELECT remaining_items FROM google_session_allowances").get(),
      "GOOGLE_NONCANONICAL_NOT_CHARGED",
    ).toEqual({ remaining_items: 100 });
    expect(afterRelease, "GOOGLE_NONCANONICAL_NO_NORMAL_INTERVAL").toBe(
      "Safety evidence is unreadable",
    );
    // Control: once that occurrence is gone the chat reads as restricted, and the allowance admits.
    f.db.run("DELETE FROM safety_records WHERE id='nausicaa'");
    expect(await f.call(GOOGLE_MODIFY, voice), "GOOGLE_READABLE_RESTRICTED_ADMITS").toMatchObject({
      ok: true,
      admission: "session_allowance",
    });
  });

test("google alias repoint inherits no approval and a change after the card refuses", async () => {
  const f = fixture();
  f.answer(async () => ({ behavior: "allow", always: true }));
  await f.call();
  f.identity("penelope@example.com");
  expect(
    await f.call(GOOGLE_MODIFY, { ...f.turn, posture: "voice" }),
    "GOOGLE_ALIAS_NO_INHERIT",
  ).toMatchObject({ ok: false, error: { reason: "voice_posture" } });
  f.answer(async () => {
    f.identity("telemachus@example.com");
    return { behavior: "allow" };
  });
  expect(await f.call(), "GOOGLE_IDENTITY_RECHECK").toMatchObject({
    ok: false,
    error: { reason: "account_changed" },
  });
  expect(f.dispatched()).toBe(1);
});

for (const kind of ["remembered", "session"])
  test(`google ${kind} revocation is checked at final admission`, async () => {
    const f = fixture();
    f.tainted(kind === "session");
    f.answer(async () => ({
      behavior: "allow",
      ...(kind === "session" ? { forSession: true } : { always: true }),
    }));
    await f.call();
    f.prepare(async (call) => {
      const p = googleModifyPrepared(call),
        execute = p.execute;
      p.execute = async (final, hooks) => {
        if (kind === "session")
          await f.allowances.revoke("ithaca", "odysseus", "brain", f.cards[0]!.toolUseId);
        else for (const row of f.ledger.list("brain")) f.ledger.revoke("brain", row.id);
        return execute(final, hooks);
      };
      return p;
    });
    expect(await f.call(), "GOOGLE_FINAL_GRANT_REVOKED").toMatchObject({ ok: false });
    expect(f.dispatched()).toBe(1);
  });

test("google irreversible and tainted always answers never grant", async () => {
  for (const call of [GOOGLE_MODIFY, GOOGLE_SEND]) {
    const f = fixture();
    f.tainted(true);
    f.answer(async () => ({ behavior: "allow", always: true }));
    expect(await f.call(call), "GOOGLE_WRONG_GRANT_KIND").toMatchObject({
      ok: false,
      error: { reason: "standing_choice_unavailable" },
    });
    expect(f.ledger.list("brain")).toHaveLength(0);
  }
});

test("google handoff fork and import destinations never consume source session authority", async () => {
  const f = fixture();
  f.tainted(true);
  f.answer(async () => ({ behavior: "allow", forSession: true }));
  await f.call();
  for (const kind of ["handoff", "fork", "import"]) {
    const sessionId = `aeaea-${kind}`;
    f.db
      .query("INSERT INTO sessions(id,created_at,last_active_at,handoff_from) VALUES(?,1,1,?)")
      .run(sessionId, kind === "handoff" ? "ithaca" : null);
    expect(
      await f.call(GOOGLE_MODIFY, {
        ...f.turn,
        sessionId: () => sessionId,
        turnId: `turn-${sessionId}`,
        posture: "voice",
        write: { ...f.turn.write! },
      }),
      "GOOGLE_SESSION_AUTHORITY_NEVER_TRANSFERS",
    ).toMatchObject({ ok: false, error: { reason: "voice_posture" } });
  }
  expect(await f.call(GOOGLE_MODIFY, { ...f.turn, posture: "voice" })).toMatchObject({
    ok: true,
    admission: "session_allowance",
  });
});

test("google unavailable standing stores fall back to an exact card and recover", async () => {
  const f = fixture();
  f.answer(async () => ({ behavior: "allow", forSession: true }));
  f.tainted(true);
  await f.call();
  f.db.exec("ALTER TABLE google_session_allowances RENAME TO held_allowances");
  f.answer(async () => ({ behavior: "allow" }));
  expect(await f.call(), "GOOGLE_ALLOWANCE_FAILURE_CARD_FALLBACK").toMatchObject({
    ok: true,
    admission: "card",
  });
  expect(
    f.db
      .query(
        "SELECT json_extract(payload,'$.standingFailures[0].store') AS store FROM governance_events WHERE kind='google_call'",
      )
      .get(),
    "GOOGLE_STORAGE_FAILURE_DURABLE",
  ).toEqual({ store: "session_allowances" });
  f.db.exec("ALTER TABLE held_allowances RENAME TO google_session_allowances");
  expect(await f.call(), "GOOGLE_ALLOWANCE_AUTOMATIC_RECOVERY").toMatchObject({
    ok: true,
    admission: "session_allowance",
  });
});

test("google allowance honors the per-turn ceiling in addition to its total", async () => {
  const f = fixture("ask", 1);
  f.tainted(true);
  f.answer(async () => ({ behavior: "allow", forSession: true }));
  await f.call();
  expect(await f.call(GOOGLE_MODIFY, { ...f.turn, posture: "voice" })).toMatchObject({
    ok: true,
    admission: "session_allowance",
  });
  expect(
    await f.call(GOOGLE_MODIFY, { ...f.turn, posture: "voice" }),
    "GOOGLE_ALLOWANCE_TURN_LIMIT",
  ).toMatchObject({ ok: false, error: { reason: "voice_posture" } });
});

test("google remembered approval cannot override a later operation deny", async () => {
  const f = fixture();
  f.answer(async () => ({ behavior: "allow", always: true }));
  await f.call();
  const policy = { ...googlePolicy(), operations: { "gmail.modify": "deny" as const } };
  f.setPolicy(policy);
  expect(
    await f.call(GOOGLE_MODIFY, { ...f.turn, policy: () => policy, write: { ...f.turn.write! } }),
    "GOOGLE_LATER_DENY_WINS",
  ).toMatchObject({ ok: false, error: { reason: "operation_denied" } });
});

test("google ledger failure asks once, records its cause, and recovers on the next call", async () => {
  const f = fixture();
  f.answer(async () => ({ behavior: "allow", always: true }));
  await f.call();
  const read = f.ledger.approvals;
  f.ledger.approvals = () => {
    throw new Error("injected ledger read failure");
  };
  f.answer(async () => ({ behavior: "allow" }));
  expect(await f.call(), "GOOGLE_LEDGER_CARD_FALLBACK").toMatchObject({
    ok: true,
    admission: "card",
  });
  expect(
    f.db
      .query(
        "SELECT json_extract(payload,'$.standingFailures[0].message') AS message FROM governance_events WHERE kind='google_call'",
      )
      .get(),
    "GOOGLE_LEDGER_FAILURE_DURABLE",
  ).toEqual({ message: "Google standing approval storage is unavailable." });
  f.ledger.approvals = read;
  expect(await f.call()).toMatchObject({ ok: true, admission: "remembered_approval" });
});

for (const kind of ["always", "session"])
  test(`google changed identity leaves no ${kind} grant`, async () => {
    const f = fixture();
    f.tainted(kind === "session");
    f.answer(async () => {
      f.identity("penelope@example.com");
      return {
        behavior: "allow",
        ...(kind === "always" ? { always: true } : { forSession: true }),
      };
    });
    expect(await f.call()).toMatchObject({ ok: false, error: { reason: "account_changed" } });
    expect(f.ledger.list("brain"), "GOOGLE_CHANGED_IDENTITY_NO_GRANT").toEqual([]);
    expect(
      f.db.query("SELECT COUNT(*) n FROM google_session_allowances").get(),
      "GOOGLE_CHANGED_IDENTITY_NO_GRANT",
    ).toEqual({ n: 0 });
    expect(f.dispatched()).toBe(0);
  });
for (const kind of ["always", "session"])
  test(`google failed ${kind} grant keeps the once-only card`, async () => {
    const f = fixture();
    f.tainted(kind === "session");
    if (kind === "always")
      f.ledger.remember = () => {
        throw new Error("EACCES opening /srv/private-google/ledger.sqlite token=secret");
      };
    else
      f.allowances.grant = async () => {
        throw new Error("EACCES opening /srv/private-google/ui.db");
      };
    f.answer(async () => ({
      behavior: "allow",
      ...(kind === "always" ? { always: true } : { forSession: true }),
    }));
    expect(await f.call(), "GOOGLE_GRANT_FAILURE_ONCE_ONLY").toMatchObject({
      ok: true,
      admission: "card",
      standingChoice: "not_kept",
    });
    expect(f.dispatched()).toBe(1);
    const events = f.db
      .query("SELECT payload FROM governance_events WHERE kind='google_call'")
      .all();
    expect(events, "GOOGLE_GRANT_FAILURE_AUDITED").toHaveLength(1);
    expect(JSON.stringify(events), "GOOGLE_AUDIT_NO_HOST_PATH").not.toContain("/srv/");
    expect(JSON.stringify(events)).toContain(
      "The standing choice was not kept; this call uses its exact approval.",
    );
    expect(f.ledger.list("brain")).toEqual([]);
    expect(f.db.query("SELECT COUNT(*) n FROM google_session_allowances").get()).toEqual({ n: 0 });
  });
test("google engine never reads remembered authority for a tainted decision", async () => {
  const f = fixture();
  f.tainted(true);
  let reads = 0;
  const read = f.ledger.approvals;
  f.ledger.approvals = (scope) => {
    reads++;
    return read(scope);
  };
  await f.call();
  expect(reads, "GOOGLE_ENGINE_TAINT_GUARD").toBe(0);
});
test("google final admission cannot switch to an unreserved allowance", async () => {
  const f = fixture();
  f.answer(async () => ({ behavior: "allow", always: true }));
  await f.call();
  f.prepare(async (call) => {
    const prepared = googleModifyPrepared(call, () => {
        throw new Error("GOOGLE_UNRESERVED_DISPATCH");
      }),
      execute = prepared.execute;
    prepared.execute = async (final, hooks) => {
      await f.allowances.grant(
        {
          sessionId: "ithaca",
          principalId: "odysseus",
          brainId: "brain",
          accountIdentity: "odysseus@example.com",
          hostEpoch: "ithaca-epoch",
          policyHash: JSON.stringify(googlePolicy()),
          now: f.now(),
          tainted: true,
          authorized: true,
        },
        "gmail.modify",
        ["archive"],
        "other-card",
      );
      f.tainted(true);
      return execute(final, hooks);
    };
    return prepared;
  });
  expect(await f.call(), "GOOGLE_FINAL_ADMISSION_KIND").toMatchObject({
    ok: false,
    error: { reason: "safety_changed" },
  });
  expect(f.db.query("SELECT remaining_items FROM google_session_allowances").get()).toEqual({
    remaining_items: 100,
  });
});

test("google identity changed during session grant withdraws that new authority", async () => {
  const f = fixture();
  f.tainted(true);
  const grant = f.allowances.grant;
  f.allowances.grant = async (...args) => {
    await grant(...args);
    f.identity("penelope@example.com");
  };
  f.answer(async () => ({ behavior: "allow", forSession: true }));
  expect(await f.call()).toMatchObject({ ok: false, error: { reason: "account_changed" } });
  expect(
    f.db.query("SELECT COUNT(*) n FROM google_session_allowances").get(),
    "GOOGLE_POST_WRITER_IDENTITY_NO_GRANT",
  ).toEqual({ n: 0 });
  expect(f.dispatched()).toBe(0);
});

for (const fault of ["changed identity", "lost reply"] as const)
  test(`google session grant cleanup retries after ${fault}`, async () => {
    const f = fixture();
    f.tainted(true);
    const grant = f.allowances.grant,
      revoke = f.allowances.revoke;
    let unavailable = true,
      attempts = 0;
    f.allowances.grant = async (...args) => {
      await grant(...args);
      if (fault === "changed identity") f.identity("penelope@example.com");
      else throw new Error("writer reply lost");
    };
    f.allowances.revoke = async (...args) => {
      attempts++;
      if (unavailable) throw new Error("writer unavailable");
      return revoke(...args);
    };
    f.answer(async () => ({ behavior: "allow", forSession: true }));
    const result = await f.call();
    expect(result, "GOOGLE_GRANT_CLEANUP_RESULT").toMatchObject(
      fault === "changed identity"
        ? { ok: false, error: { reason: "account_changed" } }
        : { ok: true, admission: "card", standingChoice: "not_kept" },
    );
    expect(f.db.query("SELECT COUNT(*) n FROM google_session_allowances").get()).toEqual({ n: 1 });
    const app = new Hono<AppEnv>();
    const owner = f.db.query<Principal, []>("SELECT * FROM principals WHERE id='odysseus'").get()!;
    app.use("*", async (c, next) => {
      c.set("principal", owner);
      await next();
    });
    app.route(
      "/api",
      createGoogleApprovalRoutes({
        brainId: "brain",
        hostEpoch: "ithaca-epoch",
        ledger: () => f.ledger,
        allowances: f.allowances,
        authorized: (id) => id === owner.id,
        owns: (id, session) => id === owner.id && session === "ithaca",
        tainted: () => true,
        policyHash: () => JSON.stringify(googlePolicy()),
      }),
    );
    const response = await app.request("/api/sessions/ithaca/google/allowances");
    expect(response.status).toBe(200);
    expect(await response.json(), "GOOGLE_HTTP_WITHDRAWN_GRANT_HIDDEN").toEqual({ allowances: [] });
    f.identity("odysseus@example.com");
    expect(
      await f.call(GOOGLE_MODIFY, { ...f.turn, posture: "voice" }),
      "GOOGLE_WITHDRAWN_GRANT_UNUSABLE",
    ).toMatchObject({ ok: false });
    unavailable = false;
    const until = Date.now() + watchdogMs(10_000);
    while (
      (f.db.query("SELECT COUNT(*) n FROM google_session_allowances").get() as { n: number }).n
    ) {
      if (Date.now() > until) throw new Error("GOOGLE_GRANT_WITHDRAWAL_RETRY");
      await Bun.sleep(20);
    }
    expect(attempts, "GOOGLE_GRANT_WITHDRAWAL_RETRY").toBeGreaterThan(1);
  });

test("google startup purges prior epochs before becoming ready", async () => {
  const f = fixture();
  f.tainted(true);
  f.answer(async () => ({ behavior: "allow", forSession: true }));
  await f.call();
  expect(f.db.query("SELECT COUNT(*) n FROM google_session_allowances").get()).toEqual({ n: 1 });
  const startup = await initializeGoogleWrites(
    f.state,
    () => {},
    () => f.allowances.clearOldEpochs("new-epoch"),
  );
  cleanup.unshift(() => startup.close());
  expect(startup.ready()).toBe(true);
  expect(
    f.db.query("SELECT COUNT(*) n FROM google_session_allowances").get(),
    "GOOGLE_STARTUP_OLD_ALLOWANCES",
  ).toEqual({ n: 0 });
});

// ------------------------------------------------------------------ #5756: provenance and the fence inside the engine

test("google write that reached Google marks its chat with the policy's account, its record covered first and its ids noted; a refused one keeps nothing (#5756)", async () => {
  const f = fixture("allow");
  f.owner(false);
  expect(await f.call(), "WRITE_REFUSED_FIRST").toMatchObject({ ok: false });
  expect(f.provenance, "WRITE_REFUSED_MARKS_NOTHING").toEqual([]);
  f.owner(true);
  expect(await f.call(), "WRITE_REACHED").toMatchObject({ ok: true, admission: "policy" });
  expect(f.dispatched()).toBe(1);
  expect(f.provenance, "WRITE_REACHED_MARKS_CHAT").toEqual([
    "covered",
    "marked odysseus@example.com",
    "noted 1",
  ]);
});

test("google write whose chat cannot be marked withholds what it returned and says it may have been made (#5756)", async () => {
  const f = fixture("allow");
  f.markFails(true);
  const result = await f.call();
  expect(f.dispatched(), "UNMARKED_WRITE_REACHED").toBe(1);
  expect(result, "UNMARKED_WRITE_WITHHELD").toEqual({
    ok: false,
    tool: "brain_google_gmail_modify",
    error: {
      code: "recording_unavailable",
      reason: "chat_not_marked",
      message: expect.stringContaining("It may have been made"),
    },
  });
  expect(f.provenance, "UNMARKED_WRITE_NOTHING_NOTED").toEqual(["covered"]);
});

test("google engine: a write whose preparation outlives a disconnect is never dispatched, whatever its factory does with the signal (#5756)", async () => {
  const f = fixture("allow");
  const entered = deferred<void>(),
    resume = deferred<void>();
  let sent = 0;
  // A factory that ignores the turn's signal: only the engine's own liveness check stands between the fence and Google.
  f.prepare(async (call) => {
    entered.resolve();
    await resume.promise;
    return googleModifyPrepared(call, () => sent++);
  });
  const answer = f.call();
  await entered.promise;
  const fenced = f.host.fence();
  resume.resolve();
  await fenced;
  const result = await answer;
  expect(sent, "ENGINE_LIVE_REFUSES_FENCED_DISPATCH").toBe(0);
  expect(result, "ENGINE_FENCED_ANSWER").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "disconnected" },
  });
});

/** The decision receipts the engine recorded in `ui.db`, in order: each one's kind and decision. */
const decisions = (f: ReturnType<typeof fixture>) =>
  (
    f.db
      .query(
        "SELECT kind,payload FROM governance_events WHERE kind IN ('google_reversible_action','outward_action') ORDER BY id",
      )
      .all() as { kind: string; payload: string }[]
  ).map((row) => `${row.kind} ${(JSON.parse(row.payload) as { decision: string }).decision}`);
const inverseStates = (f: ReturnType<typeof fixture>) =>
  (f.db.query("SELECT state FROM google_inverses").all() as { state: string }[]).map(
    (row) => row.state,
  );

test("google engine: a write the fence took during its preparation records no refusal and keeps no inverse (#5604 B item 19)", async () => {
  const f = fixture("allow");
  const entered = deferred<void>(),
    resume = deferred<void>();
  f.prepare(async (call) => {
    entered.resolve();
    await resume.promise;
    return googleModifyPrepared(call);
  });
  const answer = f.call();
  await entered.promise;
  const fenced = f.host.fence();
  resume.resolve();
  await fenced;
  expect(await answer, "FENCED_PREPARATION_ANSWER").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "disconnected" },
  });
  expect([decisions(f), inverseStates(f)], "FENCED_PREPARATION_RECORDS_NOTHING").toEqual([[], []]);
});

test("google engine: a decision still committing when the purge ran is refused by the store, so no receipt or inverse lands behind it and its write never leaves (#5974)", async () => {
  const f = fixture("allow");
  const committing = deferred<void>(),
    resume = deferred<void>();
  const commit = f.turn.write!.record;
  f.turn.write!.record = async (...args) => {
    committing.resolve();
    await resume.promise;
    return commit(...args);
  };
  const answer = f.call();
  await committing.promise;
  // The drain bound passed with the commit still on its way: the purge goes on.
  const fenced = f.host.fence();
  const { fence } = f.host.purge();
  const store = createGoogleDisconnectStore(f.db);
  expect(
    await store.purge("google_write_receipts", ["ithaca"], null, fence),
    "LATE_RECEIPT_STORE_EMPTIED",
  ).toBe(0);
  resume.resolve();
  expect(await answer, "LATE_RECEIPT_CALL_DISCONNECTED").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "disconnected" },
  });
  await fenced;
  expect([decisions(f), inverseStates(f)], "LATE_RECEIPT_NOT_KEPT").toEqual([[], []]);
  expect(f.dispatched(), "LATE_RECEIPT_WRITE_NEVER_LEFT").toBe(0);
});

test("google engine: a card the fence withdrew records no declined decision (#5604 B item 19)", async () => {
  const f = fixture("ask");
  const shown = deferred<void>();
  // The owner never answers: only the fence settles the card.
  f.answer(() => {
    shown.resolve();
    return new Promise<PermissionDecision>(() => {});
  });
  const answer = f.call();
  await shown.promise;
  await f.host.fence();
  expect(await answer, "FENCED_CARD_ANSWER").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "disconnected" },
  });
  expect(f.cards, "FENCED_CARD_SHOWN").toHaveLength(1);
  expect(decisions(f), "FENCED_CARD_RECORDS_NO_DECLINE").toEqual([]);
});

/** A modify whose one request goes out, then waits for `answered` before Google's answer: confirmed, ambiguous, or proven unsent. */
const heldModify =
  (outcome: "confirmed" | "ambiguous" | "unsent", sent: () => void, answered: Promise<void>) =>
  async (call: GoogleToolCall): Promise<PreparedGoogleWrite> => ({
    ...googleModifyPrepared(call),
    execute: async (finalAdmission) => {
      const refusal = finalAdmission();
      if (refusal) return { ok: false, error: refusal };
      sent();
      await answered;
      if (outcome === "confirmed")
        return { ok: true, result: structuredClone(GOOGLE_CARD.payload) };
      const error = { code: "outcome_unknown", reason: "timeout", message: "timed out" } as const;
      return outcome === "ambiguous"
        ? { ok: false, error }
        : { ok: false, error, notDispatched: true };
    },
  });

test("google engine: a write the fence took while its request was out neither confirms nor marks its inverse, and withdraws one no request left for (#5604 B item 19)", async () => {
  for (const outcome of ["confirmed", "ambiguous", "unsent"] as const) {
    const f = fixture("allow");
    const sent = deferred<void>(),
      answered = deferred<void>();
    f.prepare(heldModify(outcome, () => sent.resolve(), answered.promise));
    const answer = f.call();
    await sent.promise;
    const fenced = f.host.fence();
    answered.resolve();
    await fenced;
    expect(await answer, `FENCED_DISPATCH_ANSWER ${outcome}`).toMatchObject({
      ok: false,
      error:
        outcome === "unsent"
          ? { code: "unavailable", reason: "disconnected" }
          : { code: "outcome_unknown", reason: "cancelled" },
    });
    // The admission and its inverse committed before the fence; nothing after it is written. A withdrawal only
    // deletes, so it still removes the inverse of a write no request left for, and records no refusal (#5604 B Q2).
    expect([decisions(f), inverseStates(f)], `FENCED_DISPATCH_WRITES_NOTHING ${outcome}`).toEqual([
      ["google_reversible_action allowed"],
      outcome === "unsent" ? [] : ["prepared"],
    ]);
  }
});

test("google engine: an admission that commits while the fence rises, its reply lost, still withdraws its own inverse and records nothing more (#5604 B Q2)", async () => {
  const f = fixture("allow");
  let fenced: Promise<void> | undefined;
  const turn: GoogleToolsTurn = {
    ...f.turn,
    write: {
      ...f.turn.write!,
      // The admission commits; the fence rises before its reply is read, and the reply is lost.
      record: async (...args) => {
        await f.state.commitGoogleDecision(...args);
        fenced ??= f.host.fence();
        throw new Error("The decision's reply was lost.");
      },
    },
  };
  const answer = await f.call(GOOGLE_MODIFY, turn);
  await fenced;
  expect(answer, "FENCED_LOST_ADMISSION_ANSWER").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "disconnected" },
  });
  // Nothing dispatched and no refusal recorded; the withdrawal, a deletion only, removed the committed inverse.
  expect(
    [decisions(f), inverseStates(f), f.dispatched()],
    "FENCED_LOST_ADMISSION_WITHDRAWN",
  ).toEqual([["google_reversible_action allowed"], [], 0]);
});

test("google engine: a preparation that completes after the turn ended and then the fence took the call records nothing (#5604 B review F1)", async () => {
  const f = fixture("allow");
  const entered = deferred<void>(),
    resume = deferred<void>();
  f.prepare(async (call) => {
    entered.resolve();
    await resume.promise;
    return googleModifyPrepared(call);
  });
  const prepared = f.call();
  await entered.promise;
  f.controller.abort();
  const fenced = f.host.fence();
  resume.resolve();
  await fenced;
  expect(await prepared, "TURN_FIRST_PREPARATION_ANSWER").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "disconnected" },
  });
  expect([decisions(f), inverseStates(f)], "TURN_FIRST_PREPARATION_RECORDS_NOTHING").toEqual([
    [],
    [],
  ]);
});

test("google engine: a settlement that completes after the turn ended and then the fence took the call records nothing (#5604 B review F1)", async () => {
  // The turn ends while the request is out, the fence takes the call, then Google answers.
  for (const outcome of ["confirmed", "ambiguous"] as const) {
    const g = fixture("allow");
    const sent = deferred<void>(),
      answered = deferred<void>();
    g.prepare(heldModify(outcome, () => sent.resolve(), answered.promise));
    const answer = g.call();
    await sent.promise;
    g.controller.abort();
    const fenced = g.host.fence();
    answered.resolve();
    await fenced;
    expect(await answer, `TURN_FIRST_SETTLEMENT_ANSWER ${outcome}`).toMatchObject({
      ok: false,
      error: { code: "outcome_unknown", reason: "cancelled" },
    });
    expect(
      [decisions(g), inverseStates(g)],
      `TURN_FIRST_SETTLEMENT_RECORDS_NOTHING ${outcome}`,
    ).toEqual([["google_reversible_action allowed"], ["prepared"]]);
  }
});

test("google engine: a cleanup retry that runs after the turn ended and then the fence took the call records nothing (#5604 B review F1)", async () => {
  // The unknown marking fails once and is retried; the turn ends and the fence rises before the retry runs.
  const h = fixture("allow");
  h.db.exec(
    "CREATE TRIGGER google_unknown_failure BEFORE UPDATE ON google_inverses WHEN NEW.state='unknown' BEGIN SELECT RAISE(ABORT, 'unknown failed'); END",
  );
  const retries = engineRetries((restore) => cleanup.push(restore));
  h.prepare(heldModify("ambiguous", () => {}, Promise.resolve()));
  expect(await h.call(), "TURN_FIRST_CLEANUP_ANSWER").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown", reason: "timeout" },
  });
  expect([inverseStates(h), retries.pending()], "TURN_FIRST_CLEANUP_RETRY_REGISTERED").toEqual([
    ["prepared"],
    1,
  ]);
  h.db.exec("DROP TRIGGER google_unknown_failure");
  h.controller.abort();
  await h.host.fence();
  await retries.run();
  expect([decisions(h), inverseStates(h)], "TURN_FIRST_CLEANUP_RETRY_RECORDS_NOTHING").toEqual([
    ["google_reversible_action allowed"],
    ["prepared"],
  ]);
});

// #6027: the engine's wait for a transient hold after the card, as the bridge's Google write surface names it
// (`standing`, `hold`, `packages/ui-server/src/ws/bridge.ts`). The hold here is the test's: `held` stops the turn while
// its authority stands; `release` clears it and settles the hold, as the journal's `idle()` does.
function holdable(f: ReturnType<typeof fixture>, waitMs = watchdogMs(10_000)) {
  const state = { held: false, authorized: true, waits: 0 };
  let wake: (() => void) | undefined;
  // Resolved as the call first waits on the hold: the barrier a test on fake timers awaits, which no polling needs.
  const first = deferred<void>();
  const write = f.turn.write!;
  const current = write.isCurrent;
  write.isCurrent = () => state.authorized && !state.held && current();
  write.standing = (): GoogleWriteStanding =>
    write.signal.aborted
      ? "ended"
      : !state.authorized
        ? "revoked"
        : state.held
          ? "held"
          : current()
            ? "current"
            : "unrecorded";
  write.hold = {
    waitMs,
    active: () => !write.signal.aborted && state.authorized && state.held,
    settled: () => {
      state.waits++;
      first.resolve();
      return new Promise<void>((resolve) => {
        wake = resolve;
      });
    },
  };
  return {
    state,
    /** Resolves once the call waits on the hold. */
    waited: first.promise,
    release() {
      state.held = false;
      wake?.();
    },
    /** Resolves once the call waits on the hold. */
    async waiting() {
      const until = Date.now() + watchdogMs(5_000);
      while (state.waits === 0) {
        if (Date.now() > until) throw new Error("The call never waited on its hold");
        await Bun.sleep(5);
      }
    },
  };
}
const heldDecisions = (f: ReturnType<typeof fixture>) =>
  (
    f.db
      .query(
        "SELECT json_extract(payload,'$.decision') AS decision FROM governance_events WHERE kind='google_reversible_action' ORDER BY id",
      )
      .all() as { decision: string }[]
  ).map((row) => row.decision);

test("google a hold met as the card's answer arrives is waited out with the account lock released, then everything after the card runs again and the write goes once (#6027)", async () => {
  const f = fixture();
  const h = holdable(f);
  let answers = 0;
  f.answer(async () => {
    if (answers++ === 0) h.state.held = true;
    return { behavior: "allow" };
  });
  const first = f.call();
  await h.waiting();
  // While it waits, another chat's write on the same account takes the account lock and goes.
  const other = {
    ...f.turn,
    turnId: "turn-aeaea",
    sessionId: () => "aeaea",
    write: { ...f.turn.write!, isCurrent: () => true, standing: undefined, hold: undefined },
  };
  const second = await Promise.race([
    f.call(GOOGLE_MODIFY, other),
    Bun.sleep(watchdogMs(3_000)).then(() => "blocked" as const),
  ]);
  expect(second, "GOOGLE_HOLD_WAIT_RELEASES_THE_ACCOUNT_LOCK").toMatchObject({ ok: true });
  expect(f.dispatched(), "GOOGLE_HOLD_NOTHING_SENT_WHILE_HELD").toBe(1);
  h.release();
  expect(await first, "GOOGLE_HOLD_ANSWER_DISPATCHES").toMatchObject({
    ok: true,
    admission: "card",
  });
  expect(f.dispatched(), "GOOGLE_HOLD_WRITE_ONCE").toBe(2);
  // Each call's first preparation and its re-preparation; the held call re-prepares after its wait.
  expect(f.prepares(), "GOOGLE_HOLD_REPREPARES_AFTER_THE_WAIT").toBe(4);
});

test("google authority lost while a hold is waited out, just before the decision would commit, refuses authority_lost and commits nothing (#6027)", async () => {
  const f = fixture();
  const h = holdable(f);
  // The fourth routing read is the last before the decision commits (early, decided, re-preparation, fresh).
  let reads = 0;
  const routing = f.turn.routing;
  (f.turn as { routing: typeof routing }).routing = async (recipient) => {
    if (++reads === 4) h.state.held = true;
    return routing(recipient);
  };
  const call = f.call();
  await h.waiting();
  h.state.authorized = false;
  h.release();
  expect(await call, "GOOGLE_HOLD_AUTHORITY_LOST").toMatchObject({
    ok: false,
    error: {
      code: "policy_denied",
      reason: "authority_lost",
      message:
        "Your sign-in or authority changed before this change ran; nothing was changed. Do not call again until the owner signs in again.",
    },
  });
  expect(heldDecisions(f), "GOOGLE_HOLD_RECHECKED_BEFORE_COMMIT").toEqual(["refused"]);
  expect(f.dispatched()).toBe(0);
});

test("google a safety change while a hold is waited out needs a fresh card (#6027)", async () => {
  const f = fixture();
  const h = holdable(f);
  f.answer(async () => {
    h.state.held = true;
    return { behavior: "allow" };
  });
  const call = f.call();
  await h.waiting();
  f.change("evidenceRevision");
  h.release();
  expect(await call, "GOOGLE_HOLD_PINNED_SAFETY_STILL_DECIDES").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "safety_changed" },
  });
  expect(f.dispatched()).toBe(0);
});

/**
 * The test's clock for a product timing (#6043 review F4): `Date.now` and every timer the engine and the account lock
 * arm are fake until the test ends. `advance` moves them at most one recheck at a time and lets the work each step
 * wakes run before the next. `setSystemTime` moves `Date.now` alone, as a stalled event loop leaves a due timer unfired.
 */
function controlledClock() {
  const start = Date.now();
  vi.useFakeTimers({ now: start });
  cleanup.push(() => {
    vi.useRealTimers();
    setSystemTime();
  });
  return {
    start,
    async advance(ms: number) {
      for (let left = ms; left > 0; left -= AUTHORITY_RECHECK_MS) {
        vi.advanceTimersByTime(Math.min(left, AUTHORITY_RECHECK_MS));
        await drain();
      }
    },
  };
}
/** A fixed number of event-loop turns, which fake timers leave real: the work already woken runs to its next wait. */
async function drain() {
  for (let turn = 0; turn < 10; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
}
/** The call's answer if it has settled once the work already woken ran, and otherwise `pending`. */
async function settledYet<T>(call: Promise<T>): Promise<T | "pending"> {
  let answer: T | "pending" = "pending";
  void call.then((result) => {
    answer = result;
  });
  await drain();
  return answer;
}

test("google a hold that outlasts its bound keeps the call waiting until the bound passes, then refuses brain_busy, says the call may be made again once, and never that the turn ended (#6027, #6043)", async () => {
  // The bound is a product timing, so it runs on the test's clock (#6043 item 3, review F4): held from `start`
  // throughout, the wait ends at `start + BOUND` and at no other time.
  const BOUND = 60_000;
  const clock = controlledClock();
  const f = fixture();
  const h = holdable(f, BOUND);
  f.answer(async () => {
    h.state.held = true;
    return { behavior: "allow" };
  });
  const call = f.call();
  await Promise.race([h.waited, call]);
  // A moment before the bound passes, through every recheck of the wait: still waiting, nothing recorded or sent.
  await clock.advance(BOUND - 1);
  expect(
    [await settledYet(call), heldDecisions(f), f.dispatched()],
    "GOOGLE_HOLD_TIMEOUT_STILL_WAITING_BEFORE_THE_BOUND",
  ).toEqual(["pending", [], 0]);
  await clock.advance(1);
  const result = await settledYet(call);
  expect({ result }, "GOOGLE_HOLD_TIMEOUT_BRAIN_BUSY").toMatchObject({
    result: {
      ok: false,
      error: {
        code: "unavailable",
        reason: "brain_busy",
        message:
          "The brain was busy recording changes, so this change did not run; nothing was changed. You may call again once.",
      },
    },
  });
  expect(JSON.stringify(result), "GOOGLE_HOLD_TIMEOUT_NOT_TURN_ENDED").not.toContain("turn ended");
  expect(heldDecisions(f), "GOOGLE_HOLD_TIMEOUT_RECORDED_REFUSED").toEqual(["refused"]);
  expect(f.dispatched()).toBe(0);
});

test("google a turn that ends while a hold is waited out refuses cancelled at once (#6027)", async () => {
  const f = fixture();
  const h = holdable(f);
  f.answer(async () => {
    h.state.held = true;
    return { behavior: "allow" };
  });
  const call = f.call();
  await h.waiting();
  const ended = Date.now();
  f.controller.abort();
  expect(await call, "GOOGLE_HOLD_TURN_END_CANCELLED").toMatchObject({
    ok: false,
    error: {
      code: "policy_denied",
      reason: "cancelled",
      message: "The turn ended before dispatch; nothing was changed. Call again in a current turn.",
    },
  });
  // The wait ends with the turn, not with its bound.
  expect(Date.now() - ended, "GOOGLE_HOLD_TURN_END_ENDS_THE_WAIT").toBeLessThan(watchdogMs(5_000));
  expect(f.dispatched()).toBe(0);
});

test("google a hold met where the call cannot wait, at a request's last check, refuses brain_busy (#6027)", async () => {
  const f = fixture("allow");
  const h = holdable(f);
  f.prepare(async (call) => {
    const p = googleModifyPrepared(call, () => {
      throw new Error("must not dispatch");
    });
    const execute = p.execute;
    p.execute = async (check, hooks) => {
      h.state.held = true;
      return execute(check, hooks);
    };
    return p;
  });
  expect(await f.call(), "GOOGLE_HOLD_AT_DISPATCH_BRAIN_BUSY").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "brain_busy" },
  });
  expect(heldDecisions(f), "GOOGLE_HOLD_AT_DISPATCH_WITHDRAWN").toEqual(["allowed", "refused"]);
});

test("google a hold met between a modify's calls stops it there, lists what changed and says no further changes were made (#6027)", async () => {
  const f = fixture("allow");
  const h = holdable(f);
  const ids = ["19a0c3d2e4f50601", "19a0c3d2e4f50602"];
  const pair: GoogleToolCall = {
    tool: "brain_google_gmail_modify",
    input: { message_ids: ids, remove_label_ids: ["INBOX"] },
  };
  let sent = 0;
  f.prepare(async (call) => {
    const p = googleModifyPrepared(call);
    p.facts = { items: 2, target_label_ids: ["INBOX"] };
    p.dispatches = 2;
    // The first message's call goes; a journal observation begins before the second's last check.
    p.execute = async (final) => {
      const first = final();
      if (first) return { ok: false, error: first, notDispatched: true };
      sent++;
      h.state.held = true;
      const second = final();
      if (!second) throw new Error("The second call must not pass its check while held");
      return {
        ok: false,
        error: second,
        partial: {
          result: {
            changed_message_ids: [ids[0]!],
            unchanged_message_ids: [ids[1]!],
            unknown_message_ids: [],
          },
        },
      };
    };
    return p;
  });
  expect(await f.call(pair), "GOOGLE_HOLD_BETWEEN_CALLS_BRAIN_BUSY_AFTER_CHANGES").toMatchObject({
    ok: false,
    error: {
      code: "unavailable",
      reason: "brain_busy",
      message:
        "The brain was busy recording changes, so this change stopped; no further changes were made. You may call again once for the rest.",
    },
    partial: { changed_message_ids: [ids[0]], unchanged_message_ids: [ids[1]] },
  });
  expect(sent).toBe(1);
});

test("google a hold met before any card, as a sibling's end starts one, is waited out too, and a card-less write then goes once (#6027)", async () => {
  const f = fixture("allow");
  const h = holdable(f);
  // Held from the call's first check, before the account and its first preparation.
  h.state.held = true;
  const call = f.call();
  await Promise.race([h.waiting(), call]);
  expect(h.state.waits, "GOOGLE_HOLD_BEFORE_CARD_WAITS").toBeGreaterThan(0);
  expect([f.prepares(), f.dispatched()], "GOOGLE_HOLD_BEFORE_CARD_NOTHING_WHILE_HELD").toEqual([
    0, 0,
  ]);
  h.release();
  expect(await call, "GOOGLE_HOLD_BEFORE_CARD_DISPATCHES").toMatchObject({
    ok: true,
    admission: "policy",
  });
  expect([f.prepares(), f.dispatched()], "GOOGLE_HOLD_BEFORE_CARD_ONCE").toEqual([1, 1]);
});

test("google the owner's time on the card is never a hold's: a hold after a slow answer gets its own bound (#6027)", async () => {
  const f = fixture();
  // A short bound, used up while the owner reads the card: a hold before the card, after the training gate, as its
  // first preparation ends, then one after the card.
  const h = holdable(f, 400);
  let prepared = 0;
  f.prepare(async (call) => {
    if (prepared++ === 0) {
      h.state.held = true;
      setTimeout(() => h.release(), 50);
    }
    return googleModifyPrepared(call, () => {});
  });
  f.answer(async () => {
    await Bun.sleep(600);
    h.state.held = true;
    setTimeout(() => h.release(), 100);
    return { behavior: "allow" };
  });
  expect(await f.call(), "GOOGLE_HOLD_BOUND_STARTS_AGAIN_AFTER_THE_CARD").toMatchObject({
    ok: true,
    admission: "card",
  });
  // The held first preparation, the one after its wait, and the re-preparation after the card's.
  expect([prepared, h.state.waits > 1], "GOOGLE_HOLD_BOTH_WAITED").toEqual([3, true]);
});

// #6043 item 1: after a wait, the account lock is taken again only within what remains of the bound. Another chat's
// write on the same account takes the lock while the held call waits and keeps it, in its own first preparation, until
// the test lets it go: the held call must settle without it. `sent` counts every dispatch from then on, either call's.
function lockedByAnotherCall(f: ReturnType<typeof fixture>, sent: () => void = () => {}) {
  const entered = deferred<void>(),
    holding = deferred<void>();
  let blocked = false;
  f.prepare(async (call) => {
    if (!blocked) {
      blocked = true;
      entered.resolve();
      await holding.promise;
    }
    return googleModifyPrepared(call, sent);
  });
  const other = {
    ...f.turn,
    turnId: "turn-aeaea",
    sessionId: () => "aeaea",
    write: { ...f.turn.write!, isCurrent: () => true, standing: undefined, hold: undefined },
  };
  const call = f.call(GOOGLE_MODIFY, other);
  return {
    /** Resolves once the other call holds the account lock. */
    entered: entered.promise,
    release: () => holding.resolve(),
    call,
  };
}

/** A card-held call that waits out a hold after its card's answer, on the test's clock with a `BOUND` hold bound. */
function heldAfterTheCard(bound: number) {
  const clock = controlledClock();
  const f = fixture();
  const h = holdable(f, bound);
  let answers = 0;
  f.answer(async () => {
    if (answers++ === 0) h.state.held = true;
    return { behavior: "allow" };
  });
  return { clock, f, h, first: f.call() };
}
const BRAIN_BUSY = { ok: false, error: { code: "unavailable", reason: "brain_busy" } };

test("google a hold that outlasts its bound while another call holds the account lock refuses brain_busy at the bound, without waiting for that lock (#6043)", async () => {
  const BOUND = 1_000;
  const { clock, f, h, first } = heldAfterTheCard(BOUND);
  await h.waited;
  const other = lockedByAnotherCall(f);
  await other.entered;
  // The hold never clears; the other call keeps the lock until the held call has answered.
  await clock.advance(BOUND - 1);
  expect(await settledYet(first), "GOOGLE_HOLD_EXPIRED_LOCK_STILL_WAITING_BEFORE_THE_BOUND").toBe(
    "pending",
  );
  await clock.advance(1);
  expect({ settled: await settledYet(first) }, "GOOGLE_HOLD_EXPIRED_LOCK_BRAIN_BUSY").toMatchObject(
    { settled: BRAIN_BUSY },
  );
  other.release();
  expect(await other.call, "GOOGLE_HOLD_EXPIRED_LOCK_OTHER_CALL_GOES").toMatchObject({ ok: true });
});

test("google a hold that clears while another call holds the account lock waits for that lock only until the bound, then refuses brain_busy (#6043)", async () => {
  const BOUND = 1_000;
  const { clock, f, h, first } = heldAfterTheCard(BOUND);
  await h.waited;
  const other = lockedByAnotherCall(f);
  await other.entered;
  // Halfway through the bound the hold clears, with the lock still taken: what remains of the bound is the lock's.
  await clock.advance(BOUND / 2);
  h.release();
  await clock.advance(BOUND / 2 - 1);
  expect(await settledYet(first), "GOOGLE_HOLD_RELOCK_STILL_WAITING_BEFORE_THE_BOUND").toBe(
    "pending",
  );
  await clock.advance(1);
  expect(
    { settled: await settledYet(first) },
    "GOOGLE_HOLD_RELOCK_BRAIN_BUSY_AT_THE_BOUND",
  ).toMatchObject({ settled: BRAIN_BUSY });
  other.release();
  expect(await other.call, "GOOGLE_HOLD_RELOCK_BUSY_OTHER_CALL_GOES").toMatchObject({ ok: true });
});

test("google a lock granted to a held call only after its bound passed refuses brain_busy and never dispatches (#6043 review F1)", async () => {
  const BOUND = 1_000;
  const { clock, f, h, first } = heldAfterTheCard(BOUND);
  await h.waited;
  let sent = 0;
  const other = lockedByAnotherCall(f, () => sent++);
  await other.entered;
  // The hold clears with the lock still taken, so the call waits for the lock, its timer set for the bound.
  h.release();
  await drain();
  // The other call lets the lock go a moment after the bound passed, before the lock's own timer ran, as a stalled
  // event loop leaves it: the lock is granted late.
  setSystemTime(clock.start + BOUND + 1);
  other.release();
  expect(await first, "GOOGLE_HOLD_LATE_GRANT_BRAIN_BUSY").toMatchObject(BRAIN_BUSY);
  expect(await other.call, "GOOGLE_HOLD_LATE_GRANT_OTHER_CALL_GOES").toMatchObject({ ok: true });
  expect(sent, "GOOGLE_HOLD_LATE_GRANT_NO_DISPATCH").toBe(1);
  expect(heldDecisions(f)[0], "GOOGLE_HOLD_LATE_GRANT_RECORDED_REFUSED").toBe("refused");
});

test("google a hold met as the training gate admits, with the account lock taken meanwhile, refuses brain_busy at the bound, never later (#6043 review F2)", async () => {
  const BOUND = 1_000;
  const clock = controlledClock();
  const admitted = deferred<void>();
  let other: ReturnType<typeof lockedByAnotherCall> | undefined,
    sent = 0;
  const f = fixture("ask", undefined, {
    ...TRAINING_CONFIRMED,
    // While this call's warning is open, another chat's write on the account takes the lock; a hold begins as the
    // owner's consent is recorded.
    admit: async (turn) => {
      if (turn.turnId === "turn-ithaca" && !other) {
        other = lockedByAnotherCall(f, () => sent++);
        await other.entered;
        h.state.held = true;
        admitted.resolve();
      }
      return { ok: true, recheck: () => null };
    },
  });
  const h = holdable(f, BOUND);
  const first = f.call();
  // The gate admitted: the call goes on from there before the clock moves, so its bound starts at `start`.
  await admitted.promise;
  await drain();
  // Halfway through the bound the hold clears, with the lock still taken: what remains of the bound is the lock's.
  await clock.advance(BOUND / 2);
  h.release();
  await clock.advance(BOUND / 2 - 1);
  expect(await settledYet(first), "GOOGLE_TRAINING_HOLD_STILL_WAITING_BEFORE_THE_BOUND").toBe(
    "pending",
  );
  await clock.advance(1);
  expect(
    { settled: await settledYet(first) },
    "GOOGLE_TRAINING_HOLD_LOCK_BRAIN_BUSY_AT_THE_BOUND",
  ).toMatchObject({ settled: BRAIN_BUSY });
  other!.release();
  expect(await other!.call, "GOOGLE_TRAINING_HOLD_OTHER_CALL_GOES").toMatchObject({ ok: true });
  expect(sent, "GOOGLE_TRAINING_HOLD_ONLY_THE_OTHER_CALL_SENT").toBe(1);
});

test("google a training gate that meets a hold before the owner answers, again each time it is asked, is waited out within one bound and refuses brain_busy at it (#6043 review F3)", async () => {
  const BOUND = 1_000;
  const clock = controlledClock();
  let asked = 0;
  const f = fixture("ask", undefined, {
    ...TRAINING_CONFIRMED,
    // Each time the gate is asked, a hold begins before the owner can answer its warning.
    admit: async () => {
      asked++;
      h.state.held = true;
      return { ok: false, error: GOOGLE_TRAINING_HELD };
    },
  });
  const h = holdable(f, BOUND);
  const first = f.call();
  await h.waited;
  // The hold clears twice within the bound, and each time the gate, asked again, meets a new one.
  for (const after of [400, 400]) {
    await clock.advance(after);
    h.release();
    await drain();
  }
  await clock.advance(BOUND - 800 - 1);
  expect(await settledYet(first), "GOOGLE_TRAINING_HELD_STILL_WAITING_BEFORE_THE_BOUND").toBe(
    "pending",
  );
  await clock.advance(1);
  expect(
    { settled: await settledYet(first) },
    "GOOGLE_TRAINING_HELD_ONE_BOUND_BRAIN_BUSY",
  ).toMatchObject({ settled: BRAIN_BUSY });
  expect([asked, f.cards.length, f.dispatched()], "GOOGLE_TRAINING_HELD_ASKED_AGAIN").toEqual([
    3, 0, 0,
  ]);
});

test("google a hold met as the card's answer arrives, with the account lock taken meanwhile, refuses brain_busy at the bound, never later (#6043 review F2, as after the training gate)", async () => {
  const BOUND = 1_000;
  const clock = controlledClock();
  const f = fixture();
  const h = holdable(f, BOUND);
  const answered = deferred<void>();
  let other: ReturnType<typeof lockedByAnotherCall> | undefined,
    sent = 0;
  // While the card is open, another chat's write on the account takes the lock; a hold begins as the owner answers.
  f.answer(async () => {
    if (!other) {
      other = lockedByAnotherCall(f, () => sent++);
      await other.entered;
      h.state.held = true;
      answered.resolve();
    }
    return { behavior: "allow" };
  });
  const first = f.call();
  // The owner answered: the call goes on from there before the clock moves, so its bound starts at `start`.
  await answered.promise;
  await drain();
  await clock.advance(BOUND / 2);
  h.release();
  await clock.advance(BOUND / 2 - 1);
  expect(await settledYet(first), "GOOGLE_CARD_HOLD_STILL_WAITING_BEFORE_THE_BOUND").toBe(
    "pending",
  );
  await clock.advance(1);
  expect(
    { settled: await settledYet(first) },
    "GOOGLE_CARD_HOLD_LOCK_BRAIN_BUSY_AT_THE_BOUND",
  ).toMatchObject({ settled: BRAIN_BUSY });
  other!.release();
  expect(await other!.call, "GOOGLE_CARD_HOLD_OTHER_CALL_GOES").toMatchObject({ ok: true });
  expect(sent, "GOOGLE_CARD_HOLD_ONLY_THE_OTHER_CALL_SENT").toBe(1);
  expect(heldDecisions(f)[0], "GOOGLE_CARD_HOLD_RECORDED_REFUSED").toBe("refused");
});

test("google a hold that clears while another call holds the account lock, with authority lost while it waits for that lock, answers authority_lost at the bound (#6043)", async () => {
  const BOUND = 1_000;
  const { clock, f, h, first } = heldAfterTheCard(BOUND);
  await h.waited;
  const other = lockedByAnotherCall(f);
  await other.entered;
  // The hold clears with the lock still taken, and the principal's authority goes while the call waits for it.
  h.release();
  h.state.authorized = false;
  await clock.advance(BOUND - 1);
  expect(await settledYet(first), "GOOGLE_HOLD_RELOCK_LOST_STILL_WAITING_BEFORE_THE_BOUND").toBe(
    "pending",
  );
  await clock.advance(1);
  const settled = await settledYet(first);
  other.release();
  expect({ settled }, "GOOGLE_HOLD_RELOCK_AUTHORITY_LOST").toMatchObject({
    settled: {
      ok: false,
      error: {
        code: "policy_denied",
        reason: "authority_lost",
        message:
          "Your sign-in or authority changed before this change ran; nothing was changed. Do not call again until the owner signs in again.",
      },
    },
  });
  expect(heldDecisions(f).slice(0, 1), "GOOGLE_HOLD_RELOCK_NOTHING_COMMITTED").toEqual(["refused"]);
  expect(await other.call, "GOOGLE_HOLD_RELOCK_OTHER_CALL_GOES").toMatchObject({ ok: true });
});

// #6043 item 7: refusals that said what did not happen.
test("google a write card the host withdrew because the chat's safety changed refuses withdrawn, never that the owner declined it (#6043)", async () => {
  const f = fixture();
  f.answer(async () => ({ behavior: "deny", message: STALE_SAFETY_ADMISSION }));
  expect(await f.call(), "GOOGLE_WITHDRAWN_CARD").toEqual({
    ok: false,
    tool: "brain_google_gmail_modify",
    error: {
      code: "policy_denied",
      reason: "withdrawn",
      message:
        "This chat's safety changed before the owner answered this change's card, so the card was withdrawn; nothing was changed.",
    },
  });
  expect(heldDecisions(f), "GOOGLE_WITHDRAWN_CARD_RECORDED_REFUSED").toEqual(["refused"]);
  // The owner's own denial still says it was declined.
  f.answer(async () => ({ behavior: "deny", message: "Not now." }));
  expect(await f.call(), "GOOGLE_OWNER_DECLINED_CARD").toMatchObject({
    ok: false,
    error: {
      code: "approval_declined",
      reason: "declined",
      message: "This Google change was declined; nothing was changed.",
    },
  });
  expect(f.dispatched()).toBe(0);
});

test("google a write card withdrawn because its turn ended answers the turn's end, not a withdrawal (#6043)", async () => {
  const f = fixture();
  f.answer(async () => {
    f.controller.abort();
    return { behavior: "deny", message: STALE_SAFETY_ADMISSION };
  });
  expect(await f.call(), "GOOGLE_WITHDRAWN_CARD_TURN_ENDED").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "cancelled" },
  });
});

/** A two-message modify whose second call's final admission meets `stop` after the first message changed. */
async function stoppedAfterFirstChange(f: ReturnType<typeof fixture>, stop: () => void) {
  const ids = ["19a0c3d2e4f50601", "19a0c3d2e4f50602"];
  const pair: GoogleToolCall = {
    tool: "brain_google_gmail_modify",
    input: { message_ids: ids, remove_label_ids: ["INBOX"] },
  };
  f.prepare(async (call) => {
    const p = googleModifyPrepared(call);
    p.facts = { items: 2, target_label_ids: ["INBOX"] };
    p.dispatches = 2;
    // The factory passes the engine's own refusal on as it is: the engine says what changed.
    p.execute = async (final) => {
      const first = final();
      if (first) return { ok: false, error: first, notDispatched: true };
      stop();
      const second = final();
      if (!second) throw new Error("The second call must not pass its check");
      return {
        ok: false,
        error: second,
        partial: {
          result: {
            changed_message_ids: [ids[0]!],
            unchanged_message_ids: [ids[1]!],
            unknown_message_ids: [],
          },
        },
      };
    };
    return p;
  });
  return { result: await f.call(pair), ids };
}

test("google a modify whose turn ends at its second call's final admission lists what changed and says no further changes were made (#6043)", async () => {
  const f = fixture("allow");
  const { result, ids } = await stoppedAfterFirstChange(f, () => f.change("authority"));
  expect(result, "GOOGLE_CANCELLED_AFTER_CHANGES").toMatchObject({
    ok: false,
    error: {
      code: "policy_denied",
      reason: "cancelled",
      message:
        "The turn ended before dispatch; no further changes were made. Call again in a current turn.",
    },
    partial: { changed_message_ids: [ids[0]], unchanged_message_ids: [ids[1]] },
  });
});

test("google a modify stopped for any other reason after its first change never says nothing was changed (#6043)", async () => {
  const f = fixture("allow");
  const { result } = await stoppedAfterFirstChange(f, () => f.change("evidenceRevision"));
  expect(result, "GOOGLE_STALE_AFTER_CHANGES").toMatchObject({
    ok: false,
    error: {
      code: "policy_denied",
      reason: "safety_changed",
      message:
        "Safety changed before dispatch. No further changes were made; call again for a fresh decision.",
    },
  });
});

// ------------------------------------------------------------------ #6061: Gmail write hold follow-ups

/** Another chat's turn on the same brain and account, which no hold stops. */
const anotherChat = (
  f: ReturnType<typeof fixture>,
  signal = f.turn.write!.signal,
): GoogleToolsTurn => ({
  ...f.turn,
  turnId: "turn-aeaea",
  sessionId: () => "aeaea",
  write: { ...f.turn.write!, signal, isCurrent: () => true, standing: undefined, hold: undefined },
});
/**
 * A modify of `ids`, one request per message, whose factory waits out a hold at each request's last check as the
 * host's client does (`waiting`, `packages/ui-server/src/google/gmail-writes.ts`): a request its final admission
 * refused is handed to the engine's `held`, and made again once that answers null. `before(n)` runs before the n-th
 * request's first final admission; `sent` counts each request that passed one.
 */
function retryingModify(
  call: GoogleToolCall,
  ids: string[],
  before: (n: number) => void,
  sent: () => void,
): PreparedGoogleWrite {
  const p = googleModifyPrepared(call);
  p.facts = { items: ids.length, target_label_ids: ["INBOX"] };
  p.dispatches = ids.length;
  p.execute = async (final, hooks) => {
    const changed: string[] = [];
    for (const [n, id] of ids.entries()) {
      before(n);
      for (let refusal = final(); refusal; refusal = final()) {
        const failure = await hooks!.held(refusal);
        if (!failure) continue;
        if (changed.length === 0) return { ok: false, error: failure, notDispatched: true };
        return {
          ok: false,
          error: failure,
          partial: {
            result: {
              changed_message_ids: changed,
              unchanged_message_ids: ids.filter((other) => !changed.includes(other)),
              unknown_message_ids: [],
            },
          },
        };
      }
      sent();
      changed.push(id);
    }
    return {
      ok: true,
      result: { message_ids: ids, add_label_ids: [], remove_label_ids: ["INBOX"] },
    };
  };
  return p;
}
/**
 * A modify whose messages already hold the change: it makes no request and passes the live checks once
 * (`prepareGmailModify`, `packages/common/src/google/mcp/writes.ts`). `before` runs as each run of it starts.
 */
function noRequestModify(call: GoogleToolCall, before: () => void): PreparedGoogleWrite {
  return {
    ...googleModifyPrepared(call, () => {
      throw new Error("A write that makes no request must not dispatch");
    }),
    dispatches: 0,
    execute: async (_final, hooks) => {
      before();
      const refusal = hooks!.check();
      return refusal
        ? { ok: false, error: refusal, notDispatched: true }
        : { ok: true, result: { ...structuredClone(GOOGLE_CARD.payload), message_ids: [] } };
    },
  };
}
const PAIR_IDS = ["19a0c3d2e4f50601", "19a0c3d2e4f50602"];
const PAIR: GoogleToolCall = {
  tool: "brain_google_gmail_modify",
  input: { message_ids: PAIR_IDS, remove_label_ids: ["INBOX"] },
};

// #6061 item 2: a modify whose messages already hold the change makes no request, and waits out a hold met at its one
// check as a request's last check does.
test("google a write that makes no request waits out a hold met at its one check, then answers once it clears and sends nothing (#6061)", async () => {
  const f = fixture("allow");
  const h = holdable(f);
  let runs = 0;
  f.prepare(async (call) =>
    noRequestModify(call, () => {
      if (runs++ === 0) h.state.held = true;
    }),
  );
  const call = f.call();
  await Promise.race([h.waited, call]);
  expect(await settledYet(call), "GOOGLE_NO_REQUEST_HOLD_WAITS").toBe("pending");
  h.release();
  expect(await call, "GOOGLE_NO_REQUEST_HOLD_ANSWERS_ONCE_CLEARED").toMatchObject({
    ok: true,
    admission: "policy",
    result: { message_ids: [] },
  });
  expect([runs, f.dispatched()], "GOOGLE_NO_REQUEST_HOLD_CHECKED_AGAIN_NOTHING_SENT").toEqual([
    2, 0,
  ]);
  expect(heldDecisions(f), "GOOGLE_NO_REQUEST_HOLD_RECORDED_ONCE").toEqual(["allowed"]);
});

// #6061 items 2 and 5: a hold met at a last check is waited out under the account lock (#6043). That part of the wait
// ends within 20 seconds of the call's first such wait, below the 30 seconds an owner's Undo waits for the same lock,
// though the hold's own bound (`AUTHORITY_HOLD_WAIT_MS`) is longer. A product timing, on the test's clock.
const UNDER_LOCK_MS = 20_000;
for (const [where, make] of [
  [
    "a request's last check",
    (call: GoogleToolCall, held: () => void, sent: () => void) =>
      retryingModify(call, [PAIR_IDS[0]!], held, sent),
  ],
  [
    "the one check of a write that makes no request",
    (call: GoogleToolCall, held: () => void) => noRequestModify(call, held),
  ],
] as const)
  test(`google a hold met at ${where} is waited out under the account lock only until the under-lock bound, then refuses brain_busy and lets the lock go (#6061)`, async () => {
    const clock = controlledClock();
    const f = fixture("allow");
    const h = holdable(f, AUTHORITY_HOLD_WAIT_MS);
    let prepared = 0,
      sent = 0,
      held = false;
    f.prepare(async (call) =>
      prepared++ === 0
        ? make(
            call,
            () => {
              if (held) return;
              held = true;
              h.state.held = true;
            },
            () => sent++,
          )
        : googleModifyPrepared(call, () => sent++),
    );
    const first = f.call();
    await Promise.race([h.waited, first]);
    // Another chat's write on the account waits for the lock meanwhile.
    const other = f.call(GOOGLE_MODIFY, anotherChat(f));
    await drain();
    await clock.advance(UNDER_LOCK_MS - 1);
    expect(
      [await settledYet(first), await settledYet(other), sent],
      "GOOGLE_UNDER_LOCK_STILL_WAITING_BEFORE_ITS_BOUND",
    ).toEqual(["pending", "pending", 0]);
    await clock.advance(1);
    expect(
      { settled: await settledYet(first) },
      "GOOGLE_UNDER_LOCK_BRAIN_BUSY_AT_ITS_BOUND",
    ).toMatchObject({ settled: BRAIN_BUSY });
    expect(await other, "GOOGLE_UNDER_LOCK_LOCK_LET_GO").toMatchObject({ ok: true });
    expect(sent, "GOOGLE_UNDER_LOCK_ONLY_THE_OTHER_SENT").toBe(1);
  });

test("google the under-lock bound is twenty seconds, below the thirty seconds the owner's Undo waits for the account lock (#6061)", () => {
  expect(
    [GOOGLE_HELD_UNDER_LOCK_MS, GOOGLE_UNDO_LOCK_WAIT_MS],
    "GOOGLE_UNDER_LOCK_BOUND_VALUES",
  ).toEqual([UNDER_LOCK_MS, 30_000]);
  expect(GOOGLE_HELD_UNDER_LOCK_MS, "GOOGLE_UNDER_LOCK_BELOW_THE_UNDO_WAIT").toBeLessThan(
    GOOGLE_UNDO_LOCK_WAIT_MS,
  );
});

test("google the under-lock bound is one per call: a hold at a later request's last check gets only what the first wait left of it (#6061)", async () => {
  const clock = controlledClock();
  const f = fixture("allow");
  const h = holdable(f, AUTHORITY_HOLD_WAIT_MS);
  let sent = 0;
  // A hold begins before each message's call's last check.
  f.prepare(async (call) =>
    retryingModify(
      call,
      PAIR_IDS,
      () => {
        h.state.held = true;
      },
      () => sent++,
    ),
  );
  const first = f.call(PAIR);
  await Promise.race([h.waited, first]);
  // The first hold clears after 15 seconds: the first message's call goes, and the second's last check meets a hold.
  await clock.advance(15_000);
  h.release();
  await drain();
  expect(sent, "GOOGLE_UNDER_LOCK_ONE_BOUND_FIRST_CALL_WENT").toBe(1);
  await clock.advance(UNDER_LOCK_MS - 15_000 - 1);
  expect(await settledYet(first), "GOOGLE_UNDER_LOCK_ONE_BOUND_STILL_WAITING").toBe("pending");
  await clock.advance(1);
  expect(
    { settled: await settledYet(first) },
    "GOOGLE_UNDER_LOCK_ONE_BOUND_BRAIN_BUSY_AFTER_CHANGES",
  ).toMatchObject({
    settled: {
      ok: false,
      error: {
        code: "unavailable",
        reason: "brain_busy",
        message:
          "The brain was busy recording changes, so this change stopped; no further changes were made. You may call again once for the rest.",
      },
      partial: { changed_message_ids: [PAIR_IDS[0]], unchanged_message_ids: [PAIR_IDS[1]] },
    },
  });
  expect(sent).toBe(1);
});

// #6061 item 4: the account lock is the account's alone. A call waiting out a hold under its own account's lock never
// holds up a write on another account: here the policy's account comes to resolve to another Google account (a
// reconnection), so the next write takes that account's lock and goes while the first still waits.
test("google a call waiting out a hold under its account's lock never holds up another account's write, which dispatches meanwhile (#6061)", async () => {
  const f = fixture("allow");
  const h = holdable(f);
  const sent: string[] = [];
  let prepared = 0;
  f.prepare(async (call) =>
    prepared++ === 0
      ? retryingModify(
          call,
          [PAIR_IDS[0]!],
          () => {
            h.state.held = true;
          },
          () => sent.push("odysseus"),
        )
      : googleModifyPrepared(call, () => sent.push("penelope")),
  );
  const first = f.call();
  await Promise.race([h.waited, first]);
  expect(await settledYet(first), "GOOGLE_TWO_ACCOUNTS_FIRST_WAITS_UNDER_ITS_LOCK").toBe("pending");
  f.identity("penelope@example.com");
  const other = f.call(GOOGLE_MODIFY, anotherChat(f));
  const raced = await Promise.race([
    other,
    Bun.sleep(watchdogMs(5_000)).then(() => "the other account's write still waits" as const),
  ]);
  expect(raced, "GOOGLE_TWO_ACCOUNTS_OTHER_ACCOUNT_GOES").toMatchObject({ ok: true });
  expect(
    [await settledYet(first), [...sent]],
    "GOOGLE_TWO_ACCOUNTS_FIRST_STILL_WAITS_WHILE_THE_OTHER_SENT",
  ).toEqual(["pending", ["penelope"]]);
  h.release();
  expect(await first, "GOOGLE_TWO_ACCOUNTS_FIRST_GOES_ONCE_CLEARED").toMatchObject({ ok: true });
  expect(sent).toEqual(["penelope", "odysseus"]);
});

// #6061 item 8, a documented no: an account-lock acquisition that meets no hold has no bound of its own. The call's
// turn bounds it: the host's hard turn timeout (`armTurnTimeout`, `packages/ui-server/src/ws/session-run/admission.ts`)
// aborts the turn's signal, and every acquisition passes that signal, so the wait ends then, whatever holds the lock
// (here another chat's write in its first preparation, where a Google read card may stay open). On the test's clock,
// with a short turn timeout standing in for `BRAIN_UI_TURN_TIMEOUT_MS`.
for (const where of ["first", "after its card"] as const)
  test(`google a call waiting for its account's lock ${where === "first" ? "before anything else" : "after its card's answer"} ends with its turn's timeout, refuses cancelled and sends nothing (#6061)`, async () => {
    const TURN_TIMEOUT_MS = 5_000;
    const clock = controlledClock();
    const f = fixture(where === "first" ? "allow" : "ask");
    const own = new AbortController();
    let sent = 0,
      other: ReturnType<typeof lockedByAnotherCall> | undefined;
    const turn: GoogleToolsTurn = {
      ...f.turn,
      turnId: "turn-ogygia",
      signal: own.signal,
      write: { ...f.turn.write!, signal: own.signal },
    };
    const entered = deferred<void>();
    if (where === "first") {
      other = lockedByAnotherCall(f, () => sent++);
      await other.entered;
      entered.resolve();
    } else
      f.answer(async () => {
        // While the card is open, another chat's write takes the account lock and keeps it; its own card is allowed.
        if (!other) {
          other = lockedByAnotherCall(f, () => sent++);
          await other.entered;
          entered.resolve();
        }
        return { behavior: "allow" };
      });
    // The host arms the turn's timeout as the turn starts (`armTurnTimeout`): it aborts the turn's signal.
    setTimeout(() => own.abort(), TURN_TIMEOUT_MS);
    const waiting = f.call(GOOGLE_MODIFY, turn);
    await entered.promise;
    await drain();
    await clock.advance(TURN_TIMEOUT_MS - 1);
    expect(await settledYet(waiting), "GOOGLE_LOCK_WAIT_PENDING_BEFORE_THE_TURN_TIMEOUT").toBe(
      "pending",
    );
    await clock.advance(1);
    expect(
      { settled: await settledYet(waiting) },
      "GOOGLE_LOCK_WAIT_ENDS_WITH_THE_TURN",
    ).toMatchObject({
      settled: { ok: false, error: { code: "policy_denied", reason: "cancelled" } },
    });
    other!.release();
    expect(await other!.call, "GOOGLE_LOCK_WAIT_OTHER_CALL_GOES").toMatchObject({ ok: true });
    expect(sent, "GOOGLE_LOCK_WAIT_ONLY_THE_OTHER_SENT").toBe(1);
  });

// ------------------------------------------------------------------ #6074 item 1: a hold met at Google's confirmation answer

/**
 * A one-message modify whose request Google asks to confirm, as the host's client meets it (`writeCall`,
 * `packages/common/src/google/mcp/client.ts`): the request passes its final admission, `asked` runs as Google asks to
 * confirm it, and the allowed answer's last check (`answer`) runs before it leaves. One that check refuses is handed to
 * `held` and checked again once that answers null; one `held` refuses is reported `unsent` and never made. `sent`
 * counts the answers that left.
 */
function confirmingModify(
  call: GoogleToolCall,
  asked: () => void,
  sent: () => void,
): PreparedGoogleWrite {
  const p = googleModifyPrepared(call);
  p.execute = async (final, hooks) => {
    const refusal = final();
    if (refusal) return { ok: false, error: refusal, notDispatched: true };
    asked();
    const declined = hooks!.confirm({
      tool: "update_message_labels",
      arguments: { messageId: PAIR_IDS[0]!, removeLabelIds: ["INBOX"] },
      choices: ["ALLOW_ONCE", "DENY_ONCE"],
    });
    if (declined) return { ok: false, error: declined, notDispatched: true };
    for (let late = hooks!.answer(); late; late = hooks!.answer()) {
      const failure = await hooks!.held(late);
      if (failure) {
        hooks!.unsent(failure);
        return { ok: false, error: failure, notDispatched: true };
      }
    }
    sent();
    return { ok: true, result: structuredClone(GOOGLE_CARD.payload) };
  };
  return p;
}

// A product timing, on the test's clock: the wait at the confirmation's answer is a wait under the account lock, so it
// ends at the under-lock bound (`GOOGLE_HELD_UNDER_LOCK_MS`), though the hold's own bound is longer.
test("google a hold met as Google asks to confirm a write is waited out under the account lock only until the under-lock bound, then refuses brain_busy, and the answer never leaves (#6074)", async () => {
  const clock = controlledClock();
  const f = fixture();
  const h = holdable(f, AUTHORITY_HOLD_WAIT_MS);
  let sent = 0;
  f.prepare(async (call) =>
    confirmingModify(
      call,
      () => {
        h.state.held = true;
      },
      () => sent++,
    ),
  );
  const call = f.call();
  await Promise.race([h.waited, call]);
  await clock.advance(UNDER_LOCK_MS - 1);
  expect(
    [await settledYet(call), sent],
    "GOOGLE_CONFIRMATION_HOLD_STILL_WAITING_BEFORE_ITS_BOUND",
  ).toEqual(["pending", 0]);
  await clock.advance(1);
  expect(
    { settled: await settledYet(call) },
    "GOOGLE_CONFIRMATION_HOLD_BRAIN_BUSY_AT_ITS_BOUND",
  ).toMatchObject({ settled: BRAIN_BUSY });
  expect(sent, "GOOGLE_CONFIRMATION_HOLD_NO_ANSWER_LEFT").toBe(0);
});

test("google a hold met as Google asks to confirm a write is waited out, and the same answer goes once it clears (#6074)", async () => {
  const f = fixture();
  const h = holdable(f);
  let sent = 0;
  f.prepare(async (call) =>
    confirmingModify(
      call,
      () => {
        h.state.held = true;
      },
      () => sent++,
    ),
  );
  const call = f.call();
  await Promise.race([h.waited, call]);
  expect([await settledYet(call), sent], "GOOGLE_CONFIRMATION_HOLD_WAITS").toEqual(["pending", 0]);
  h.release();
  expect(await call, "GOOGLE_CONFIRMATION_HOLD_ANSWER_GOES").toMatchObject({
    ok: true,
    admission: "card",
  });
  expect(sent, "GOOGLE_CONFIRMATION_HOLD_ONE_ANSWER").toBe(1);
});
