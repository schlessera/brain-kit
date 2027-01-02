/**
 * The owner's undo of a reversible Gmail write (#4217), through the host's
 * tools (`createGoogleToolsHost` with its inverse reader) and the production
 * Gmail write factories, against the fake MCP server and the Odysseus
 * mailbox: undo of an archive, a label change and a draft update; each
 * precondition failure refusing, saying what changed, with no write; a draft
 * create's undo refusing; a used inverse never running twice, concurrent
 * requests included; expired and unknown inverses refusing, the unknown ones
 * listed with what may have changed; the credential, account, owner and
 * policy guards; an undo whose request may have run stored unknown; and an
 * undo whose authority ends while a request waits for its token sending
 * nothing more, its audit keeping only the answers that were sent.
 *
 * Keyless and offline.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GOOGLE_GENERATION_FILE } from "@schlessera/brain-common/internal/google-token";
import { openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import type {
  GoogleError,
  GooglePolicy,
  GooglePrincipalKind,
} from "@schlessera/brain-common/internal/google-operations";
import type { GoogleToolCall } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { GoogleUndoAnsweredRead } from "@schlessera/brain-ui-sdk/protocol";
import type { PermissionDecision } from "@schlessera/brain-ui-sdk/server";
import { Hono } from "hono";
import { until } from "../../../tests/helpers/until";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createGoogleAllowances } from "../src/google/allowances.js";
import {
  createGoogleStateWrites,
  isDraftSendLocked,
  type GoogleUndoSettlement,
} from "../src/google/state-writes.js";
import { initializeGoogleWrites } from "../src/google/startup.js";
import { createGoogleHostLease } from "../src/google/host-lease.js";
import {
  createGoogleToolsHost,
  type GoogleCallAudit,
  type GoogleToolsTurn,
} from "../src/google/host.js";
import { createGmailWriteFactories } from "../src/google/gmail-writes.js";
import { calendarTargetDigest } from "../src/google/calendar-evidence.js";
import { createGoogleInverseReader } from "../src/google/undo.js";
import { createGoogleUndoRoutes } from "../src/routes/google-undo.js";
import type { AppEnv } from "../src/app-env.js";
import { createRecordingObservability } from "../src/observability/index.js";
import type { GoogleAvailabilityStatus } from "../src/google/credential.js";
import { GOVERNANCE_EVENT_SCHEMAS } from "../src/governance/events.js";
import { GOOGLE_SAFETY, googlePolicy } from "./helpers/google-write-fixture.js";
import { TRAINING_CONFIRMED } from "./fixtures/google-host-fixture.js";
import { fakeMcp, prompt } from "../../common/tests/support/google-mcp.js";
import {
  ACCOUNT,
  BOW,
  HALL,
  LOOM,
  SWINE,
  ithacaMailbox,
} from "../../common/tests/support/google-mcp-mailbox.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

const WRITE_TOOLS = [
  "update_message_labels",
  "create_draft",
  "update_draft",
  "send_message",
  "trash_message",
  "untrash_message",
];

type State = ReturnType<typeof createGoogleStateWrites>;
function fixture(
  mode: "ask" | "allow" = "allow",
  shape: (policy: GooglePolicy) => GooglePolicy = (policy) => policy,
  onCall?: (name: string) => void,
  wrapState: (state: State) => State = (state) => state,
  omitEmptyLabels = false,
) {
  const db = createUiDb(":memory:");
  cleanup.push(() => db.close());
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  db.query("UPDATE principals SET id='odysseus' WHERE id=?").run(principal.id);
  db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('ithaca',1,1)").run();
  mkdirSync(resolve("tmp"), { recursive: true });
  const root = mkdtempSync(resolve("tmp/google-undo-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = openGoogleLedger(join(root, "approvals.db"));
  cleanup.push(() => ledger.close());
  const home = join(root, "google");
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, ".generation.tmp"), "11111111111111111111111111111111\n", {
    mode: 0o600,
  });
  renameSync(join(home, ".generation.tmp"), join(home, GOOGLE_GENERATION_FILE));
  const mailbox = ithacaMailbox({ omitEmptyLabels });
  const fake = fakeMcp({
    respond: (name, args) => mailbox.respond(name, args),
    onCall: (name) => onCall?.(name),
  });
  cleanup.push(() => {
    void fake.stop();
  });
  const policy: GooglePolicy = shape(googlePolicy(mode));
  const state = wrapState(createGoogleStateWrites(db));
  const controller = new AbortController();
  const cards: unknown[] = [];
  let answer: () => PermissionDecision = () => ({ behavior: "allow" });
  const turn: GoogleToolsTurn = {
    turnId: "turn-ithaca",
    principalId: "odysseus",
    sessionId: () => "ithaca",
    posture: "interactive",
    policy: () => policy,
    routing: async () => null,
    tainted: () => false,
    signal: controller.signal,
    isCurrent: () => true,
    write: {
      signal: controller.signal,
      toolName: (name) => name,
      isCurrent: () => true,
      safety: () => ({ ...GOOGLE_SAFETY, policyHash: JSON.stringify(policy) }),
      routingNow: () => "allowed",
      record: (...args) => state.commitGoogleDecision(...args),
      requestPermission: async (card) => {
        cards.push(card);
        return answer();
      },
    },
  };
  const status: GoogleAvailabilityStatus = {
    state: "available",
    reason: null,
    detail: null,
    home: { path: home, check: "ok" },
    token: { present: true, opens: true },
    account: { email: ACCOUNT, subject: null },
    scopes: [],
    connectedAt: "2026-07-12T09:00:00Z",
    revoked: false,
  } as never;
  // The host's current policy, the owner and write readiness as the host knows them now; a test may change any.
  let livePolicy = policy,
    owner: GooglePrincipalKind = "owner",
    ready = true;
  // Runs once, as the credential issues the next token: after every other wait of that request, before it leaves. A throw fails the token.
  let onToken: (() => void) | null = null;
  let resolveAccount: () => Promise<
    { ok: true; value: string } | { ok: false; error: GoogleError }
  > = async () => ({ ok: true, value: ACCOUNT });
  // How often the credential was asked for the write identity.
  let resolved = 0;
  let statusFails = false;
  const audits: GoogleCallAudit[] = [];
  // What the host logs, in order.
  const reports: string[] = [];
  const host = createGoogleToolsHost({
    fetch: fake.fetch,
    report: (message) => {
      reports.push(message);
    },
    principal: () => owner,
    untrusted: async () => {},
    audit: (_scope, event) => {
      audits.push(event);
    },
    training: TRAINING_CONFIRMED,
    credential: {
      status: async () => {
        if (statusFails) throw new Error("The home cannot be read.");
        return structuredClone(status);
      },
      accessToken: async (_signal, _account, issued) => {
        const hook = onToken;
        onToken = null;
        hook?.();
        issued?.({ account: structuredClone(status.account!), connectedAt: status.connectedAt });
        return "loom";
      },
      onInvalidToken: async () => true,
    },
    inverses: createGoogleInverseReader(db),
    writes: {
      brainId: "brain",
      hostEpoch: "ithaca-epoch",
      ledger: () => ledger,
      allowances: createGoogleAllowances(db),
      state,
      ready: () => ready,
      resolveAccount: () => {
        resolved++;
        return resolveAccount();
      },
      currentPolicyHash: () => JSON.stringify(livePolicy),
      currentPolicy: () => livePolicy,
      isDraftLocked: (account, draft, epoch, at) =>
        isDraftSendLocked(db, "brain", account, draft, epoch, at),
      preparedWrites: createGmailWriteFactories({ db, brainId: "brain", ledger: () => ledger }),
    },
  });
  cleanup.unshift(() => host.close?.());
  const writes = () =>
    fake.requests.filter((request) => WRITE_TOOLS.includes(request.params.name ?? ""));
  const undo = host.undo!;
  return {
    db,
    fake,
    mailbox,
    host,
    state,
    audits,
    reports,
    cards,
    writes,
    undo,
    call: (call: GoogleToolCall) => host.call(turn, call),
    run: (inverseId: string) => undo.run("odysseus", "ithaca", inverseId),
    list: () => undo.list("ithaca"),
    answer: (next: () => PermissionDecision) => {
      answer = next;
    },
    livePolicy: (next: GooglePolicy) => {
      livePolicy = next;
    },
    owner: (next: GooglePrincipalKind) => {
      owner = next;
    },
    ready: (next: boolean) => {
      ready = next;
    },
    onToken: (next: () => void) => {
      onToken = next;
    },
    resolve: (next: typeof resolveAccount) => {
      resolveAccount = next;
    },
    resolved: () => resolved,
    /** The disconnect the home keeps, as the credential reports it; null for none. */
    disconnected: (next: GoogleAvailabilityStatus["disconnect"]) => {
      status.disconnect = next;
    },
    /** How the home's placement check answered, as the credential reports it. */
    homeCheck: (next: string | null) => {
      status.home.check = next as typeof status.home.check;
    },
    statusFails: (next: boolean) => {
      statusFails = next;
    },
  };
}
type Fixture = ReturnType<typeof fixture>;

const inverses = (db: Database) =>
  (
    db
      .query(
        "SELECT inverse_id,state,inverse_json,snapshot FROM google_inverses ORDER BY decision_event_id",
      )
      .all() as {
      inverse_id: string;
      state: string;
      inverse_json: string;
      snapshot: Uint8Array | null;
    }[]
  ).map((row) => ({ ...row, inverse: JSON.parse(row.inverse_json) }));
/** The id of the newest recorded inverse. */
const latest = (db: Database) => inverses(db).at(-1)!.inverse_id;
/** Every inverse outlives its seven days, as when the host stays down for longer. */
function age(db: Database) {
  const day = 86_400_000,
    now = Date.now();
  db.query("UPDATE google_inverses SET created_at=?, expires_at=?").run(now - 8 * day, now - day);
}
async function archive(f: Fixture, ids: string[]) {
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: ids, remove_label_ids: ["INBOX"] },
    }),
    "UNDO_SETUP_ARCHIVE",
  ).toMatchObject({ ok: true });
  return latest(f.db);
}
/** A draft brain-kit created, then updated: its update's inverse. */
async function updatedDraft(f: Fixture) {
  const created = await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  });
  const draftId = (created as { result: { draft_id: string } }).result.draft_id;
  expect(
    await f.call({
      tool: "brain_google_gmail_draft",
      input: { action: "update", draft_id: draftId, body: "The ship sails at dawn." },
    }),
    "UNDO_SETUP_DRAFT_UPDATE",
  ).toMatchObject({ ok: true, effect: "reversible" });
  return { draftId, inverseId: latest(f.db), createInverse: inverses(f.db)[0]!.inverse_id };
}

test("undo of an archive restores INBOX on exactly the changed messages, once, and records it used, without its snapshot", async () => {
  const f = fixture();
  const id = await archive(f, [HALL, LOOM]);
  expect(
    (await f.list()).inverses.map((item) => [item.inverseId, item.undo]),
    "UNDO_LIVE_OFFERED",
  ).toEqual([[id, { available: true, reason: null }]]);
  const before = f.writes().length;
  expect(await f.run(id), "UNDO_ARCHIVE_RESTORED").toEqual({
    ok: true,
    inverseId: id,
    operation: "gmail.modify",
    restored: [HALL, LOOM],
  });
  expect(
    f
      .writes()
      .slice(before)
      .map((request) => [
        request.params.arguments?.messageId,
        request.params.arguments?.addLabelIds,
        request.params.arguments?.removeLabelIds,
      ]),
    "UNDO_ARCHIVE_OPPOSITE_DELTA",
  ).toEqual([
    [HALL, ["INBOX"], undefined],
    [LOOM, ["INBOX"], undefined],
  ]);
  expect(f.mailbox.messages.get(HALL)!.labelIds, "UNDO_ARCHIVE_INBOX_BACK").toEqual([
    "UNREAD",
    "INBOX",
  ]);
  const row = inverses(f.db)[0]!;
  expect(
    [row.state, row.snapshot, row.inverse.undo.outcome, row.inverse.undo.restored],
    "UNDO_RECORDED_USED",
  ).toEqual(["undone", null, "done", [HALL, LOOM]]);
  expect((await f.list()).inverses[0]!.undo, "UNDO_USED_NOT_OFFERED").toEqual({
    available: false,
    reason: "undone",
  });
  // A used inverse never runs again.
  const after = f.fake.requests.length;
  expect(await f.run(id), "UNDO_USED_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "undone" },
  });
  expect(f.fake.requests.length, "UNDO_USED_SENDS_NOTHING").toBe(after);
  // Each undo is an audited Google call of its own, naming the call it undoes.
  const undone = (f.db.query("SELECT call_id FROM google_inverses").get() as { call_id: string })
    .call_id;
  const undos = f.audits.filter((audit) => audit.tool === "gmail_undo");
  expect(
    undos.map((audit) => [
      audit.outcome,
      audit.reason,
      audit.operation,
      audit.effect,
      audit.target,
    ]),
    "UNDO_AUDITED",
  ).toEqual([
    ["returned", null, "gmail.modify", "reversible", undone],
    ["refused", "undone", "gmail.modify", "reversible", undone],
  ]);
  expect(new Set(undos.map((audit) => audit.callId)).size, "UNDO_AUDIT_OWN_CALL_IDS").toBe(2);
  for (const audit of undos)
    expect(
      GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse(audit).success,
      "UNDO_AUDIT_SCHEMA",
    ).toBe(true);
});

// #6061 item 6: the owner's Undo waits for the write engine's account lock (`accountLock`) at most 30 seconds
// (`GOOGLE_UNDO_LOCK_WAIT_MS`). A lock that comes free once that wait is due, its timer not yet run (as a stalled event
// loop leaves it), is never granted to it: the undo answers account_busy, sends nothing and stays offered.
test("an owner's undo whose wait for the account's lock is due when the lock comes free refuses account_busy, sends nothing and stays offered (#6061)", async () => {
  const f = fixture();
  const id = await archive(f, [HALL]);
  const entered = Promise.withResolvers<void>(),
    gate = Promise.withResolvers<void>();
  const respond = f.mailbox.respond;
  f.mailbox.respond = (name, args) => {
    const step = respond(name, args);
    if (name !== "get_message" || args.messageId !== SWINE) return step;
    entered.resolve();
    return { ...step, wait: gate.promise };
  };
  // Another write on the account holds the account's lock while its pre-read waits for Google.
  const other = f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [SWINE], remove_label_ids: ["INBOX"] },
  });
  await entered.promise;
  const resolving = Promise.withResolvers<void>();
  f.resolve(async () => {
    resolving.resolve();
    return { ok: true, value: ACCOUNT };
  });
  const before = f.writes().length;
  const undo = f.run(id);
  // The undo reads its account, then waits for the lock.
  await resolving.promise;
  for (let turn = 0; turn < 10; turn++) await new Promise<void>((done) => setImmediate(done));
  setSystemTime(Date.now() + 30_000);
  let answer: Awaited<typeof undo>;
  try {
    gate.resolve();
    answer = await undo;
  } finally {
    setSystemTime();
  }
  expect(answer, "UNDO_OVERDUE_LOCK_WAIT_ACCOUNT_BUSY").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "account_busy" },
  });
  expect(await other, "UNDO_OVERDUE_LOCK_WAIT_OTHER_WRITE_GOES").toMatchObject({ ok: true });
  expect(
    f
      .writes()
      .slice(before)
      .map((request) => request.params.arguments?.messageId),
    "UNDO_OVERDUE_LOCK_WAIT_SENDS_NOTHING",
  ).toEqual([SWINE]);
  expect(
    (await f.list()).inverses.find((item) => item.inverseId === id)?.undo,
    "UNDO_OVERDUE_LOCK_WAIT_STILL_OFFERED",
  ).toEqual({ available: true, reason: null });
});

test("undo of a label change adds back what it removed and removes what it added", async () => {
  const f = fixture();
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [SWINE], add_label_ids: ["Label_13"], remove_label_ids: ["STARRED"] },
    }),
  ).toMatchObject({ ok: true });
  expect(f.mailbox.messages.get(SWINE)!.labelIds).toEqual(["INBOX", "Label_13"]);
  expect(await f.run(latest(f.db)), "UNDO_LABEL_RESTORED").toMatchObject({
    ok: true,
    restored: [SWINE],
  });
  expect([...f.mailbox.messages.get(SWINE)!.labelIds!].sort(), "UNDO_LABEL_STATE").toEqual([
    "INBOX",
    "STARRED",
  ]);
});

test("undo of a draft update restores the snapshot and reads it back; an escalated update of the owner's own draft restores too", async () => {
  const f = fixture();
  const { draftId, inverseId } = await updatedDraft(f);
  expect(await f.run(inverseId), "UNDO_DRAFT_RESTORED").toEqual({
    ok: true,
    inverseId,
    operation: "gmail.draft.save",
    restored: [draftId],
  });
  const restore = f.writes().at(-1)!;
  expect([restore.params.name, restore.params.arguments], "UNDO_DRAFT_SENDS_SNAPSHOT").toEqual([
    "update_draft",
    { draftId, to: ["penelope@example.com"], subject: "Ithaca", body: "The ship is ready." },
  ]);
  expect(f.mailbox.drafts.get(draftId)!.plaintextBody, "UNDO_DRAFT_TEXT_BACK").toBe(
    "The ship is ready.",
  );
  expect(inverses(f.db).at(-1)!.snapshot, "UNDO_DRAFT_SNAPSHOT_DROPPED").toBeNull();
  // The owner's own draft, overwritten on a card: its undo puts the owner's text back.
  const foreign = f.mailbox.seedDraft({ plaintextBody: "Penelope's own words." });
  expect(
    await f.call({
      tool: "brain_google_gmail_draft",
      input: { action: "update", draft_id: foreign, body: "The ship sails." },
    }),
  ).toMatchObject({ ok: true, effect: "irreversible", admission: "card" });
  expect(await f.run(latest(f.db)), "UNDO_ESCALATED_DRAFT_RESTORED").toMatchObject({
    ok: true,
    restored: [foreign],
  });
  expect(f.mailbox.drafts.get(foreign)!.plaintextBody).toBe("Penelope's own words.");
});

test("a modify's undo whose precondition fails refuses, says what changed, writes nothing and stays offered", async () => {
  for (const [name, setup, reason, says] of [
    [
      "back in the inbox",
      (f: Fixture) => {
        f.mailbox.messages.get(HALL)!.labelIds!.push("INBOX");
      },
      "precondition_failed",
      `message ${HALL} is in the Inbox again`,
    ],
    [
      "trashed",
      (f: Fixture) => {
        f.mailbox.messages.get(LOOM)!.labelIds!.push("TRASH");
      },
      "precondition_failed",
      `message ${LOOM} is in Trash`,
    ],
    [
      "all restored by hand",
      (f: Fixture) => {
        for (const id of [HALL, LOOM]) f.mailbox.messages.get(id)!.labelIds!.push("INBOX");
      },
      "already_restored",
      "already hold",
    ],
    // The fake answers a miss as Google's tool error, which is not proof of a miss: it says it could not read it.
    [
      "gone",
      (f: Fixture) => {
        f.mailbox.messages.delete(LOOM);
      },
      "undo_target_unreadable",
      `Message ${LOOM} could not be read in Gmail`,
    ],
    // The owner's Undo approves a target's read only with Allow once: one Google offers without it is declined.
    [
      "read not approved",
      (f: Fixture) => {
        f.mailbox.script(`get_message ${HALL}`, {
          result: prompt(["ALLOW_TOOL_ALWAYS", "DENY_ONCE"]),
        });
      },
      "undo_read_not_approved",
      "that read was not approved",
    ],
  ] as const) {
    const f = fixture();
    const id = await archive(f, [HALL, LOOM]);
    setup(f);
    const before = f.writes().length;
    const result = await f.run(id);
    expect(result, `UNDO_PRECONDITION_REFUSES ${name}`).toMatchObject({
      ok: false,
      error: { reason },
    });
    expect(
      (result as { error: GoogleError }).error.message,
      `UNDO_PRECONDITION_EXPLAINS ${name}`,
    ).toContain(says);
    expect(
      (result as { error: GoogleError }).error.message,
      `UNDO_PRECONDITION_NOTHING_CHANGED ${name}`,
    ).toContain("Nothing was changed.");
    expect(f.writes().length, `UNDO_PRECONDITION_NO_WRITE ${name}`).toBe(before);
    expect(
      [inverses(f.db)[0]!.state, (await f.list()).inverses[0]!.undo],
      `UNDO_PRECONDITION_STAYS_LIVE ${name}`,
    ).toEqual(["confirmed", { available: true, reason: null }]);
  }
  // A label the change added that is gone since, named by its id, while the rest of the change still holds.
  const f = fixture();
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [SWINE], add_label_ids: ["Label_13"], remove_label_ids: ["STARRED"] },
    }),
  ).toMatchObject({ ok: true });
  f.mailbox.messages.get(SWINE)!.labelIds = ["INBOX"];
  expect(
    ((await f.run(latest(f.db))) as { error: GoogleError }).error.message,
    "UNDO_PRECONDITION_LABEL",
  ).toContain(`message ${SWINE} lost label Label_13`);
});

test("a draft update's undo refuses when the draft was edited since, is gone, or already holds the earlier text, writing nothing", async () => {
  for (const [name, setup, reason] of [
    [
      "edited",
      (f: Fixture, id: string) => {
        f.mailbox.drafts.get(id)!.plaintextBody = "Penelope changed this.";
      },
      "precondition_failed",
    ],
    [
      "gone",
      (f: Fixture, id: string) => {
        f.mailbox.drafts.delete(id);
      },
      "undo_target_unreadable",
    ],
    [
      "restored by hand",
      (f: Fixture, id: string) => {
        f.mailbox.drafts.get(id)!.plaintextBody = "The ship is ready.";
      },
      "already_restored",
    ],
  ] as const) {
    const f = fixture();
    const { draftId, inverseId } = await updatedDraft(f);
    setup(f, draftId);
    const before = f.writes().length;
    expect(await f.run(inverseId), `UNDO_DRAFT_PRECONDITION ${name}`).toMatchObject({
      ok: false,
      error: { reason },
    });
    expect(f.writes().length, `UNDO_DRAFT_PRECONDITION_NO_WRITE ${name}`).toBe(before);
    expect(inverses(f.db).at(-1)!.state, `UNDO_DRAFT_PRECONDITION_STAYS ${name}`).toBe("confirmed");
  }
});

test("a draft create's undo refuses and says Gmail cannot delete a draft, reading and writing nothing", async () => {
  const f = fixture();
  await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  });
  const id = latest(f.db);
  expect((await f.list()).inverses[0]!.undo, "UNDO_DRAFT_CREATE_NOT_OFFERED").toEqual({
    available: false,
    reason: "draft_cannot_be_deleted",
  });
  const before = f.fake.requests.length;
  const result = await f.run(id);
  expect(result, "UNDO_DRAFT_CREATE_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "draft_cannot_be_deleted" },
  });
  expect((result as { error: GoogleError }).error.message).toContain("no way to delete a draft");
  expect(f.fake.requests.length, "UNDO_DRAFT_CREATE_SENDS_NOTHING").toBe(before);
});

test("each refusal is its own copy: a caller that changes one does not change the next", async () => {
  const f = fixture();
  await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  });
  const id = latest(f.db);
  const first = (await f.run(id)) as { ok: false; error: GoogleError };
  expect(first.error.reason, "UNDO_REFUSAL_FIRST").toBe("draft_cannot_be_deleted");
  Object.assign(first.error, { reason: "changed by a caller", message: "changed by a caller" });
  expect(await f.run(id), "UNDO_REFUSAL_OWN_COPY").toMatchObject({
    ok: false,
    error: {
      reason: "draft_cannot_be_deleted",
      message: expect.stringContaining("no way to delete a draft"),
    },
  });
});

test("two concurrent undos of one inverse: exactly one runs, even when both read it live before either claims it", async () => {
  // The claim goes through the writer, as in production: both requests read the inverse confirmed first.
  const f = fixture(
    "allow",
    (policy) => policy,
    undefined,
    (state) => ({
      ...state,
      claimInverseUndo: async (...args) => {
        await new Promise((settle) => setTimeout(settle, 5));
        return state.claimInverseUndo(...args);
      },
    }),
  );
  const id = await archive(f, [HALL, LOOM]);
  const before = f.writes().length;
  const results = await Promise.all([f.run(id), f.run(id)]);
  expect(
    results.filter((result) => result.ok),
    "UNDO_RACE_ONE_RUNS",
  ).toHaveLength(1);
  expect(
    results.find((result) => !result.ok),
    "UNDO_RACE_OTHER_REFUSES",
  ).toMatchObject({
    ok: false,
    error: { reason: expect.stringMatching(/^(undo_running|undone)$/) },
  });
  expect(f.writes().length - before, "UNDO_RACE_WRITES_ONCE").toBe(2);
  // The claim itself: one of two wins.
  const g = fixture();
  const other = await archive(g, [SWINE]);
  expect(
    [
      await g.state.claimInverseUndo("ithaca", other, "undo-a"),
      await g.state.claimInverseUndo("ithaca", other, "undo-b"),
    ],
    "UNDO_CLAIM_ONCE",
  ).toEqual([true, false]);
});

test("an expired inverse refuses and is not offered; an unknown one refuses, expired or not, and is listed with what may have changed", async () => {
  const f = fixture();
  const archived = await archive(f, [HALL]);
  f.mailbox.script(`update_message_labels ${SWINE}`, { result: { isError: true } });
  await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [LOOM, SWINE], remove_label_ids: ["INBOX"] },
  });
  const unknown = latest(f.db);
  expect(inverses(f.db).map((row) => row.state)).toEqual(["confirmed", "unknown"]);
  const listed = await f.list();
  expect(
    listed.inverses.map((item) => item.undo),
    "UNDO_UNKNOWN_NOT_OFFERED",
  ).toEqual([
    { available: true, reason: null },
    { available: false, reason: "outcome_unknown" },
  ]);
  expect(listed.unknown, "UNDO_UNKNOWN_LISTED").toEqual({
    count: 2,
    changes: [
      {
        inverseId: unknown,
        callId: expect.any(String),
        turnId: "turn-ithaca",
        operation: "gmail.modify",
        cause: "write",
        expired: false,
        messageIds: [LOOM, SWINE],
        draftIds: [],
        unnamedDraft: false,
        count: 2,
      },
    ],
  });
  const before = f.fake.requests.length;
  expect(await f.run(unknown), "UNDO_UNKNOWN_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "outcome_unknown" },
    mayHaveChanged: { messageIds: [LOOM, SWINE], count: 2 },
  });
  age(f.db);
  expect(
    (await f.list()).inverses.map((item) => item.undo.reason),
    "UNDO_EXPIRED_NOT_OFFERED",
  ).toEqual(["expired", "outcome_unknown"]);
  expect(
    (await f.list()).unknown.changes.map((change) => change.expired),
    "UNDO_EXPIRED_UNKNOWN_STILL_LISTED",
  ).toEqual([true]);
  expect(await f.run(archived), "UNDO_EXPIRED_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "expired" },
  });
  expect(await f.run(unknown), "UNDO_EXPIRED_UNKNOWN_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "outcome_unknown" },
  });
  expect(f.fake.requests.length, "UNDO_REFUSALS_SEND_NOTHING").toBe(before);
});

test("a disconnected host's listing offers no inverse a failed purge left, and still names what was used or may have changed (#5974)", async () => {
  const f = fixture();
  const used = await archive(f, [HALL]);
  expect(await f.run(used), "DISCONNECTED_LISTING_SETUP_USED").toMatchObject({ ok: true });
  f.mailbox.script(`update_message_labels ${SWINE}`, { result: { isError: true } });
  await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [SWINE], remove_label_ids: ["INBOX"] },
  });
  const unknown = latest(f.db);
  const offered = await archive(f, [LOOM]);
  const listed = async () => {
    const listing = await listedOverHttp(f);
    return [
      listing.inverses.map((entry) => [entry.inverseId, entry.undo.reason]),
      listing.unknown.changes.map((change) => change.inverseId),
      listing.withheld ?? false,
    ];
  };
  const all = [
    [
      [used, "undone"],
      [unknown, "outcome_unknown"],
      [offered, null],
    ],
    [unknown],
    false,
  ];
  const kept = [
    [
      [used, "undone"],
      [unknown, "outcome_unknown"],
    ],
    [unknown],
    true,
  ];
  expect(await listed(), "CONNECTED_LISTING_CONTROL").toEqual(all);
  // The kept disconnect decides after a restart, when no fence stands; one that cannot be read does too.
  for (const disconnect of [
    {
      phase: "ended",
      cause: null,
      at: "2026-07-12T09:00:00.000Z",
      purge: { state: "unfinished", confirm: ["host"] },
    },
    {
      phase: null,
      cause: "record_unreadable",
      at: null,
      purge: { state: "unknown", confirm: ["host", "cli"] },
    },
  ] as NonNullable<GoogleAvailabilityStatus["disconnect"]>[]) {
    f.disconnected(disconnect);
    expect(await listed(), `DISCONNECTED_LISTING_OFFERS_NOTHING ${disconnect.cause}`).toEqual(kept);
  }
  f.disconnected(null);
  // Nor does a status that never reached the kept disconnect: a home that failed its check, or a probe that failed.
  for (const check of ["home_permissions", null]) {
    f.homeCheck(check);
    expect(await listed(), `UNREAD_DISCONNECT_LISTING_OFFERS_NOTHING ${check}`).toEqual(kept);
  }
  f.homeCheck("ok");
  // A status that cannot be read never reads as connected.
  f.statusFails(true);
  expect(await listed(), "UNKNOWN_CONNECTION_LISTING_OFFERS_NOTHING").toEqual(kept);
  f.statusFails(false);
  expect(await listed(), "RECONNECTED_LISTING_CONTROL").toEqual(all);
  // The fence closes Google before the disconnect is kept, or when it could not be.
  await f.host.fence();
  expect(await listed(), "FENCED_LISTING_OFFERS_NOTHING").toEqual(kept);
  // With nothing left to hold back, a disconnected host's listing says so, and no reader keeps asking.
  f.db.query("DELETE FROM google_inverses WHERE inverse_id=?").run(offered);
  expect(await listed(), "PURGED_LISTING_HOLDS_NOTHING_BACK").toEqual([...kept.slice(0, 2), false]);
});

test("a row host start set aside is listed unknown with why and when it was set aside; another unknown change says nothing of it (#5604)", async () => {
  const f = fixture();
  const archived = await archive(f, [HALL]);
  // An undo a stopped host left once its request may have gone.
  expect(await f.state.claimInverseUndo("ithaca", archived, "undo-archived")).toBe(true);
  await f.state.markUndoDispatching("ithaca", archived, "undo-archived");
  // A modify whose second call may have run: unknown in the running process, never set aside.
  f.mailbox.script(`update_message_labels ${SWINE}`, { result: { isError: true } });
  await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [LOOM, SWINE], remove_label_ids: ["INBOX"] },
  });
  const unknown = latest(f.db);
  // A write a stopped host left, and the undo's record, neither JSON (only a bypassed check stores that).
  const at = Date.now();
  f.db.exec("PRAGMA ignore_check_constraints=ON");
  f.db
    .query("UPDATE google_inverses SET inverse_json=? WHERE inverse_id=?")
    .run('{"kind":"gmail.modify","undo":{', archived);
  f.db
    .query(`INSERT INTO google_inverses (session_id,inverse_id,call_id,turn_id,principal_id,brain_id,account_identity,
    operation,decision_event_id,state,inverse_json,precondition_json,snapshot,created_at,expires_at)
    VALUES ('ithaca','corrupt','call-corrupt','turn-ithaca','odysseus','brain',?,'gmail.modify',999,'prepared',?,'{}',NULL,?,?)`)
    .run(ACCOUNT, '{"kind":"gmail.modify","changes":[', at, at + 60_000);
  f.db.exec("PRAGMA ignore_check_constraints=OFF");
  const T = at + 1;
  expect(
    await f.state.settleInterruptedInversesAtHostStart(T),
    "UNDO_LIST_SET_ASIDE_SETTLED",
  ).toEqual({
    settled: 2,
    settledUndos: 1,
    unreadable: ["corrupt", archived],
    unreadableUndos: [1],
  });
  const changes = (await f.list()).unknown.changes;
  expect(
    changes.find((change) => change.inverseId === "corrupt"),
    "UNDO_LIST_SET_ASIDE_CAUSE",
  ).toMatchObject({
    cause: "write",
    messageIds: [],
    setAside: { reason: "write_record_unreadable", at: T },
  });
  // The undo kept as stored is listed as the undo that may have run, never as its write (#5599 item 41).
  expect(
    changes.find((change) => change.inverseId === archived),
    "UNDO_LIST_SET_ASIDE_UNDO_CAUSE",
  ).toMatchObject({
    cause: "undo",
    messageIds: [],
    setAside: { reason: "undo_record_unreadable", at: T },
  });
  expect(
    (await f.list()).inverses.find((item) => item.inverseId === archived)?.undo,
    "UNDO_LIST_SET_ASIDE_UNDO_REASON",
  ).toEqual({ available: false, reason: "undo_outcome_unknown" });
  expect(await f.run(archived), "UNDO_SET_ASIDE_POST_REASON").toMatchObject({
    ok: false,
    error: { reason: "undo_outcome_unknown" },
  });
  expect(
    "setAside" in changes.find((change) => change.inverseId === unknown)!,
    "UNDO_LIST_NO_SET_ASIDE_OTHERWISE",
  ).toBe(false);
});

test("a write host start set aside is listed as a write, whatever its record says of an undo (#5599 item 41)", async () => {
  const f = fixture();
  const at = Date.now();
  // A prepared write whose record parses but is not one, and claims an undo whose outcome is unknown.
  f.db
    .query(`INSERT INTO google_inverses (session_id,inverse_id,call_id,turn_id,principal_id,brain_id,account_identity,
    operation,decision_event_id,state,inverse_json,precondition_json,snapshot,created_at,expires_at)
    VALUES ('ithaca','undo-shaped','call-undo-shaped','turn-ithaca','odysseus','brain',?,'gmail.modify',999,'prepared',?,'{}',NULL,?,?)`)
    .run(
      ACCOUNT,
      JSON.stringify({ kind: "gmail.modify", changes: null, undo: { outcome: "unknown" } }),
      at,
      at + 60_000,
    );
  const T = at + 1;
  expect(
    await f.state.settleInterruptedInversesAtHostStart(T),
    "UNDO_SHAPED_WRITE_SET_ASIDE",
  ).toMatchObject({ unreadable: ["undo-shaped"], unreadableUndos: [] });
  expect(
    (await f.list()).unknown.changes.find((change) => change.inverseId === "undo-shaped"),
    "SET_ASIDE_WRITE_NEVER_AN_UNDO",
  ).toMatchObject({ cause: "write", setAside: { reason: "write_record_unreadable", at: T } });
  expect(
    (await f.list()).inverses.find((item) => item.inverseId === "undo-shaped")?.undo,
    "SET_ASIDE_WRITE_REASON",
  ).toEqual({ available: false, reason: "outcome_unknown" });
  expect(await f.run("undo-shaped"), "SET_ASIDE_WRITE_POST_REASON").toMatchObject({
    ok: false,
    error: { reason: "outcome_unknown" },
  });
});

test("host start names each unreadable row as what it was, though two chats' rows share an id (#5599 item 37)", async () => {
  const f = fixture();
  f.db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('scheria',1,1)").run();
  const at = Date.now();
  const insert = f.db
    .query(`INSERT INTO google_inverses (session_id,inverse_id,call_id,turn_id,principal_id,brain_id,account_identity,
    operation,decision_event_id,state,inverse_json,precondition_json,snapshot,created_at,expires_at)
    VALUES (?,'shared',?,?,'odysseus','brain',?,'gmail.modify',?,?,?,'{}',NULL,?,?)`);
  // Neither record is JSON (only a bypassed check stores that): a write a stopped host left in one chat, an undo in another.
  f.db.exec("PRAGMA ignore_check_constraints=ON");
  insert.run(
    "ithaca",
    "call-ithaca",
    "turn-ithaca",
    ACCOUNT,
    998,
    "prepared",
    '{"kind":"gmail.modify","changes":[',
    at,
    at + 60_000,
  );
  insert.run(
    "scheria",
    "call-scheria",
    "turn-scheria",
    ACCOUNT,
    999,
    "undoing",
    '{"kind":"gmail.modify","undo":{',
    at,
    at + 60_000,
  );
  f.db.exec("PRAGMA ignore_check_constraints=OFF");
  const log: string[] = [];
  const startup = await initializeGoogleWrites(createGoogleStateWrites(f.db), (message) => {
    log.push(message);
  });
  cleanup.unshift(() => startup.close());
  expect(
    log.filter((line) => line.includes(" shared ")).sort(),
    "SHARED_ID_EACH_NAMED_AS_WHAT_IT_WAS",
  ).toEqual([unreadableUndoLine("shared"), unreadableLine("shared")].sort());
});

test("an undo whose request may have run is stored unknown, never done, listed as the undo's, and never offered again", async () => {
  const f = fixture();
  const id = await archive(f, [HALL, LOOM]);
  f.mailbox.script(`update_message_labels ${LOOM}`, { result: { isError: true } });
  const result = await f.run(id);
  expect(result, "UNDO_UNKNOWN_ANSWER").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown" },
    mayHaveChanged: { cause: "undo", messageIds: [HALL, LOOM] },
  });
  const row = inverses(f.db)[0]!;
  expect(
    [
      row.state,
      row.snapshot,
      row.inverse.undo.outcome,
      row.inverse.undo.restored,
      row.inverse.undo.unknown,
    ],
    "UNDO_UNKNOWN_STORED",
  ).toEqual(["unknown", null, "unknown", [HALL], [LOOM]]);
  expect(
    (await f.list()).unknown.changes.map((change) => change.cause),
    "UNDO_UNKNOWN_LISTED_AS_UNDO",
  ).toEqual(["undo"]);
  const before = f.writes().length;
  expect(await f.run(id), "UNDO_UNKNOWN_NOT_AGAIN").toMatchObject({
    ok: false,
    error: { reason: "undo_outcome_unknown" },
  });
  expect(f.writes().length).toBe(before);
  // Expiry ends nothing of its record.
  age(f.db);
  expect(await f.state.pruneExpiredInverses(Date.now()), "UNDO_UNKNOWN_NOT_PRUNED").toBe(0);
});

test("a target moved to Trash while another target's inverse runs leaves the undo unknown, never undone (#5599)", async () => {
  for (const bin of ["TRASH", "SPAM"]) {
    let armed = false;
    // The undo reads both messages' precondition, then writes HALL's inverse: LOOM is binned meanwhile.
    const f = fixture(
      "allow",
      (policy) => policy,
      (name) => {
        if (!armed || name !== "update_message_labels") return;
        armed = false;
        f.mailbox.messages.get(LOOM)!.labelIds!.push(bin);
      },
    );
    const id = await archive(f, [HALL, LOOM]);
    armed = true;
    const result = await f.run(id);
    expect(result, `UNDO_BINNED_MEANWHILE_UNKNOWN ${bin}`).toMatchObject({
      ok: false,
      error: { code: "outcome_unknown" },
      mayHaveChanged: { cause: "undo", messageIds: [HALL, LOOM] },
    });
    expect(
      f.mailbox.messages.get(LOOM)!.labelIds,
      `UNDO_BINNED_MEANWHILE_INVERSE_WENT ${bin}`,
    ).toContain(bin);
    const row = inverses(f.db)[0]!;
    expect(
      [row.state, row.inverse.undo.outcome, row.inverse.undo.restored, row.inverse.undo.unknown],
      `UNDO_BINNED_MEANWHILE_STORED ${bin}`,
    ).toEqual(["unknown", "unknown", [HALL], [LOOM]]);
    expect((await f.list()).inverses[0]!.undo, `UNDO_BINNED_MEANWHILE_NOT_OFFERED ${bin}`).toEqual({
      available: false,
      reason: "undo_outcome_unknown",
    });
  }
});

test("an undo stopped by a definite refusal after a restore is used and partial; one refused at its first request is offered again", async () => {
  const f = fixture();
  const id = await archive(f, [HALL, LOOM]);
  f.mailbox.script(`update_message_labels ${LOOM}`, { status: 403 });
  const result = await f.run(id);
  expect(result, "UNDO_PARTIAL").toMatchObject({
    ok: false,
    error: { code: "forbidden" },
    partial: { restored: [HALL], unchanged: [LOOM] },
  });
  expect((await f.list()).inverses[0]!.undo, "UNDO_PARTIAL_USED").toEqual({
    available: false,
    reason: "undone_partly",
  });
  const g = fixture();
  const first = await archive(g, [HALL]);
  g.mailbox.script(`update_message_labels ${HALL}`, { status: 403 });
  expect(await g.run(first), "UNDO_REFUSED_FIRST").toMatchObject({
    ok: false,
    error: { code: "forbidden" },
  });
  expect(
    [inverses(g.db)[0]!.state, inverses(g.db)[0]!.inverse.undo],
    "UNDO_REFUSED_FIRST_LIVE_AGAIN",
  ).toEqual(["confirmed", undefined]);
  expect(await g.run(first), "UNDO_REFUSED_FIRST_RUNS_LATER").toMatchObject({ ok: true });
});

test("Google's confirmation of an undo's write without Allow once is declined: nothing runs, the inverse stays offered, and the audit says why", async () => {
  const f = fixture();
  const id = await archive(f, [HALL]);
  f.mailbox.script(`update_message_labels ${HALL}`, {
    result: prompt(["ALLOW_TOOL_ALWAYS", "DENY_ONCE"]),
  });
  expect(await f.run(id), "UNDO_CONFIRMATION_DECLINED").toMatchObject({
    ok: false,
    error: { reason: "undo_confirmation_declined" },
  });
  expect(f.mailbox.messages.get(HALL)!.labelIds, "UNDO_CONFIRMATION_NOTHING_RAN").not.toContain(
    "INBOX",
  );
  expect(inverses(f.db)[0]!.state, "UNDO_CONFIRMATION_STAYS_LIVE").toBe("confirmed");
  expect(f.audits.at(-1)!.confirmations, "UNDO_CONFIRMATION_DECLINE_AUDITED").toEqual([
    {
      tool: "update_message_labels",
      choices: ["ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
      answeredBy: "none",
      choice: null,
      reason: "allow_once_not_offered",
    },
  ]);
});

test("undo guards in order: the owner, the credential with its write scope, the inverse's account, the policy's write scope", async () => {
  const guards: [string, (f: Fixture) => void, Record<string, unknown>][] = [
    ["not the owner", (f) => f.owner("not_owner"), { reason: "not_owner" }],
    [
      "credential not connected",
      (f) =>
        f.resolve(async () => ({
          ok: false,
          error: { code: "unavailable", reason: "token_missing", message: "No token." },
        })),
      { reason: "token_missing" },
    ],
    [
      "write scope missing",
      (f) =>
        f.resolve(async () => ({
          ok: false,
          error: { code: "unavailable", reason: "write_scope_missing", message: "No write scope." },
        })),
      { reason: "write_scope_missing" },
    ],
    [
      "another account",
      (f) => f.resolve(async () => ({ ok: true, value: "telemachus@example.com" })),
      { reason: "account_changed" },
    ],
    [
      "reversible denied",
      (f) =>
        f.livePolicy({
          ...googlePolicy("allow"),
          modes: { ...googlePolicy("allow").modes, reversible: "deny" },
        }),
      { reason: "class_denied" },
    ],
    [
      "modify denied",
      (f) => f.livePolicy({ ...googlePolicy("allow"), operations: { "gmail.modify": "deny" } }),
      { reason: "operation_denied" },
    ],
    [
      "Google disabled",
      (f) => f.livePolicy({ ...googlePolicy("allow"), enabled: false }),
      { reason: "not_enabled" },
    ],
    [
      "hidden since",
      (f) =>
        f.livePolicy({
          ...googlePolicy("allow"),
          gmail: { ...googlePolicy("allow").gmail, hidden_labels: ["UNREAD"] },
        }),
      { code: "not_found" },
    ],
  ];
  for (const [name, setup, error] of guards) {
    const f = fixture();
    const id = await archive(f, [HALL]);
    setup(f);
    const before = f.writes().length,
      requests = f.fake.requests.length,
      resolved = f.resolved();
    expect(await f.run(id), `UNDO_GUARD ${name}`).toMatchObject({ ok: false, error });
    // The owner check comes first: the credential is not even asked.
    if (name === "not the owner")
      expect(f.resolved(), "UNDO_GUARD_ORDER owner before credential").toBe(resolved);
    expect(f.writes().length, `UNDO_GUARD_NO_WRITE ${name}`).toBe(before);
    // Each guard but the hidden label refuses before the undo reads anything from Google.
    if (name !== "hidden since")
      expect(f.fake.requests.length, `UNDO_GUARD_NO_REQUEST ${name}`).toBe(requests);
    expect(inverses(f.db)[0]!.state, `UNDO_GUARD_STAYS ${name}`).toBe("confirmed");
  }
  // An ask mode is met by the owner's own request: no card is raised.
  const f = fixture("ask");
  f.answer(() => ({ behavior: "allow" }));
  const id = await archive(f, [HALL]);
  const cards = f.cards.length;
  expect(await f.run(id), "UNDO_ASK_RUNS_WITHOUT_CARD").toMatchObject({ ok: true });
  expect(f.cards.length, "UNDO_RAISES_NO_CARD").toBe(cards);
});

test("host start settles an undo a stopped process left: unknown once it may have sent, live again before", async () => {
  const f = fixture();
  const sent = await archive(f, [HALL]);
  const unsent = await archive(f, [LOOM]);
  expect(await f.state.claimInverseUndo("ithaca", sent, "undo-sent")).toBe(true);
  await f.state.markUndoDispatching("ithaca", sent, "undo-sent");
  expect(await f.state.claimInverseUndo("ithaca", unsent, "undo-unsent")).toBe(true);
  expect(
    (await f.list()).inverses.map((item) => item.undo.reason),
    "UNDO_RUNNING_NOT_OFFERED",
  ).toEqual(["undo_running", "undo_running"]);
  const db = Database.deserialize(f.db.serialize());
  cleanup.push(() => db.close());
  const startup = await initializeGoogleWrites(createGoogleStateWrites(db), () => {});
  cleanup.unshift(() => startup.close());
  const rows = inverses(db);
  expect(
    rows.map((row) => [
      row.state,
      row.inverse.undo?.outcome ?? null,
      row.inverse.undo?.interrupted ?? null,
    ]),
    "UNDO_HOST_START_SETTLES",
  ).toEqual([
    ["unknown", "unknown", true],
    ["confirmed", null, null],
  ]);
});

test("host start settles an interrupted undo whose record is unreadable unknown as stored, names it, and settles every other row (#5599)", async () => {
  const f = fixture();
  const sent = await archive(f, [HALL]);
  const unsent = await archive(f, [LOOM]);
  const corrupt = await archive(f, [BOW]);
  for (const [inverseId, callId] of [
    [sent, "undo-sent"],
    [unsent, "undo-unsent"],
    [corrupt, "undo-corrupt"],
  ] as const)
    expect(await f.state.claimInverseUndo("ithaca", inverseId, callId)).toBe(true);
  await f.state.markUndoDispatching("ithaca", sent, "undo-sent");
  await f.state.markUndoDispatching("ithaca", corrupt, "undo-corrupt");
  const db = Database.deserialize(f.db.serialize());
  cleanup.push(() => db.close());
  // A record that is not JSON (only a bypassed check stores one), held by an undo a stopped process left.
  const broken = '{"kind":"gmail.modify","changes":[';
  db.exec("PRAGMA ignore_check_constraints=ON");
  db.query("UPDATE google_inverses SET inverse_json=? WHERE inverse_id=?").run(broken, corrupt);
  db.exec("PRAGMA ignore_check_constraints=OFF");
  const log: string[] = [];
  const startup = await initializeGoogleWrites(createGoogleStateWrites(db), (message) => {
    log.push(message);
  });
  cleanup.unshift(() => startup.close());
  expect(startup.ready(), "UNDO_UNREADABLE_SETTLEMENT_READY").toBe(true);
  const rows = db
    .query(
      "SELECT inverse_id,state,inverse_json,snapshot FROM google_inverses ORDER BY decision_event_id",
    )
    .all() as { inverse_id: string; state: string; inverse_json: string }[];
  // The unreadable one is unknown with its record byte for byte; the others settle as any interrupted undo.
  expect(
    rows.map((row) =>
      row.inverse_id === corrupt
        ? [row.state, row.inverse_json]
        : [row.state, JSON.parse(row.inverse_json).undo?.outcome ?? null],
    ),
    "UNDO_UNREADABLE_SETTLED_AS_STORED",
  ).toEqual([
    ["unknown", "unknown"],
    ["confirmed", null],
    ["unknown", broken],
  ]);
  // Named as the undo it was, never as a write (#5599 item 37).
  // Its count names undos as undos (#5599 item 48).
  expect(log, "UNDO_UNREADABLE_NAMED").toEqual([
    "Google writes: host start settled 2 interrupted Gmail undos as unknown.",
    `Google writes: interrupted Gmail undo ${corrupt} has an unreadable record; it was settled unknown with its record kept as stored.`,
  ]);
});

/* ── Host start's settlement of records that read two ways or none (#5599) ── */

interface StoredInverse {
  inverse_id: string;
  state: string;
  inverse_json: string;
  snapshot: Uint8Array | null;
}
/** Every inverse exactly as stored, by id: its state, record and snapshot. */
const storedRows = (db: Database) =>
  new Map(
    (
      db
        .query("SELECT inverse_id,state,inverse_json,snapshot FROM google_inverses")
        .all() as StoredInverse[]
    ).map((row) => [row.inverse_id, row]),
  );
/** One more inverse like `from`, under its own ids, so each probe has a row of its own. */
function copyInverse(db: Database, from: string, inverseId: string) {
  db.query(
    `INSERT INTO google_inverses (session_id,inverse_id,call_id,turn_id,principal_id,brain_id,account_identity,operation,
      decision_event_id,state,inverse_json,precondition_json,snapshot,created_at,expires_at)
    SELECT session_id,?,?,turn_id,principal_id,brain_id,account_identity,operation,
      decision_event_id,state,inverse_json,precondition_json,snapshot,created_at,expires_at
    FROM google_inverses WHERE inverse_id=?`,
  ).run(inverseId, `call-${inverseId}`, from);
}
/** Stores `json` as the inverse's record, in `state` when given, with the table's checks off: as only a bypassed check stores some. */
function storeRecord(db: Database, inverseId: string, json: string, state: string | null = null) {
  db.exec("PRAGMA ignore_check_constraints=ON");
  try {
    db.query(
      "UPDATE google_inverses SET inverse_json=?, state=coalesce(?,state) WHERE inverse_id=?",
    ).run(json, state, inverseId);
  } finally {
    db.exec("PRAGMA ignore_check_constraints=OFF");
  }
}
/** Host start on the fixture's own ui.db, as after a restart: whether writes became ready, and the host log. */
async function hostStart(db: Database) {
  const log: string[] = [];
  const startup = await initializeGoogleWrites(createGoogleStateWrites(db), (message) => {
    log.push(message);
  });
  cleanup.unshift(() => startup.close());
  return { ready: startup.ready(), log };
}
const unreadableLine = (inverseId: string) =>
  `Google writes: interrupted Gmail write ${inverseId} has an unreadable record; it was settled unknown with its record kept as stored.`;
/** The host log's line for an interrupted undo's unreadable record: named as the undo it was (#5599 item 37). */
const unreadableUndoLine = (inverseId: string) =>
  `Google writes: interrupted Gmail undo ${inverseId} has an unreadable record; it was settled unknown with its record kept as stored.`;
/** Why each listed unknown change is listed (#5599 item 41): `undo` when an undo of it may have run, else `write`. */
const causes = async (f: Fixture, ids: readonly string[]) => {
  const listed = new Map(
    (await f.list()).unknown.changes.map((change) => [change.inverseId, change]),
  );
  return ids.map((inverseId) => [inverseId, listed.get(inverseId)?.cause]);
};
/** Each row as host start must leave an unreadable one: unknown, its record and snapshot as `before` held them. */
const asStored = (rows: Map<string, StoredInverse>, ids: readonly string[]) =>
  ids.map((inverseId) => {
    const row = rows.get(inverseId)!;
    return [inverseId, row.state, row.inverse_json, row.snapshot];
  });
const unknownAsStored = (before: Map<string, StoredInverse>, ids: readonly string[]) =>
  asStored(before, ids).map(([inverseId, , json, snapshot]) => [
    inverseId,
    "unknown",
    json,
    snapshot,
  ]);

test("host start never confirms or offers an interrupted undo whose record names a key twice: unknown as stored and named, and every other row settles (#5599)", async () => {
  const f = fixture();
  const base = await archive(f, [HALL]);
  const sibling = "inv-sibling",
    twiceUndo = "inv-twice-undo",
    twiceFlag = "inv-twice-flag",
    twiceTarget = "inv-twice-target",
    twicePrepared = "inv-twice-prepared";
  for (const inverseId of [sibling, twiceUndo, twiceFlag, twiceTarget, twicePrepared])
    copyInverse(f.db, base, inverseId);
  for (const inverseId of [sibling, twiceUndo, twiceFlag, twiceTarget])
    expect(await f.state.claimInverseUndo("ithaca", inverseId, `undo-${inverseId}`)).toBe(true);
  for (const inverseId of [twiceUndo, twiceFlag])
    await f.state.markUndoDispatching("ithaca", inverseId, `undo-${inverseId}`);
  const record = (inverseId: string) => storedRows(f.db).get(inverseId)!.inverse_json;
  // JSON.parse keeps a key's last value and SQLite's JSON functions its first, so each reads two ways.
  const { undo: claim, ...rest } = JSON.parse(record(twiceUndo)) as { undo: object };
  const twice: Record<string, string> = {
    // An undo that may have sent, which the last of its two claims says never did.
    [twiceUndo]: `${JSON.stringify({ ...rest, undo: claim }).slice(0, -1)},"undo":${JSON.stringify({ ...claim, dispatching: false })}}`,
    [twiceFlag]: record(twiceFlag).replace(
      '"dispatching":true',
      '"dispatching":true,"dispatching":false',
    ),
    // An undo that never sent, whose target is named twice: an Undo offered would run one reading of it.
    [twiceTarget]: record(twiceTarget).replace(
      '"add_label_ids":["INBOX"]',
      '"add_label_ids":["INBOX"],"add_label_ids":[]',
    ),
    // A write a stopped process left, whose recorded changes are named twice: settling one reading drops the other.
    [twicePrepared]: `{"kind":"gmail.modify","changes":[{"message_id":"${HALL}","add_label_ids":["INBOX"],"remove_label_ids":[]}],"changed_message_ids":[],"changed_message_ids":["${HALL}"]}`,
  };
  for (const [inverseId, json] of Object.entries(twice)) {
    expect(json, `PROBE_NAMES_A_KEY_TWICE ${inverseId}`).not.toBe(record(inverseId));
    storeRecord(f.db, inverseId, json, inverseId === twicePrepared ? "prepared" : null);
  }
  const ids = Object.keys(twice);
  const before = storedRows(f.db);
  const { ready, log } = await hostStart(f.db);
  expect(ready, "UNDO_TWICE_SETTLEMENT_READY").toBe(true);
  const after = storedRows(f.db);
  expect(asStored(after, ids), "UNDO_TWICE_KEPT_AS_STORED").toEqual(unknownAsStored(before, ids));
  expect(
    [after.get(sibling)!.state, JSON.parse(after.get(sibling)!.inverse_json).undo ?? null],
    "UNDO_TWICE_SIBLING_SETTLES",
  ).toEqual(["confirmed", null]);
  const undos = [twiceUndo, twiceFlag, twiceTarget];
  const offered = new Map((await f.list()).inverses.map((item) => [item.inverseId, item.undo]));
  // An undo kept as stored is refused as one that may have run; the write as one whose outcome is unknown (#5599 item 41).
  expect(
    ids.map((inverseId) => [inverseId, offered.get(inverseId)]),
    "UNDO_TWICE_NEVER_OFFERED",
  ).toEqual(
    ids.map((inverseId) => [
      inverseId,
      {
        available: false,
        reason: undos.includes(inverseId) ? "undo_outcome_unknown" : "outcome_unknown",
      },
    ]),
  );
  expect(offered.get(sibling), "UNDO_TWICE_SIBLING_OFFERED").toEqual({
    available: true,
    reason: null,
  });
  expect(await causes(f, ids), "UNDO_TWICE_LISTED_BY_CAUSE").toEqual(
    ids.map((inverseId) => [inverseId, undos.includes(inverseId) ? "undo" : "write"]),
  );
  expect([log[0], ...log.slice(1).sort()], "UNDO_TWICE_NAMED").toEqual([
    "Google writes: host start settled 1 interrupted Gmail write and 3 interrupted Gmail undos as unknown.",
    ...[...undos.map(unreadableUndoLine), unreadableLine(twicePrepared)].sort(),
  ]);
});

test("host start keeps a record SQLite's JSON functions refuse unknown as stored and named, and every other row still settles (#5599)", async () => {
  const f = fixture();
  const { inverseId: draftUpdate } = await updatedDraft(f);
  const base = await archive(f, [HALL]);
  const unsent = "inv-unsent",
    sent = "inv-sent",
    deepUnsent = "inv-deep-unsent",
    deepPrepared = "inv-deep-prepared";
  for (const inverseId of [unsent, sent, deepUnsent, deepPrepared])
    copyInverse(f.db, base, inverseId);
  for (const inverseId of [unsent, sent, deepUnsent, draftUpdate])
    expect(await f.state.claimInverseUndo("ithaca", inverseId, `undo-${inverseId}`)).toBe(true);
  for (const inverseId of [sent, draftUpdate])
    await f.state.markUndoDispatching("ithaca", inverseId, `undo-${inverseId}`);
  // Nested deeper than SQLite's JSON functions read, though JSON.parse reads it: only a bypassed check stores one.
  const deep = "[".repeat(1_100) + "]".repeat(1_100);
  const deeper = (json: string) => `${json.slice(0, -1)},"trail":${deep}}`;
  const record = (inverseId: string) => storedRows(f.db).get(inverseId)!.inverse_json;
  // An undo that never sent, and a draft update's undo that may have, with its snapshot.
  storeRecord(f.db, deepUnsent, deeper(record(deepUnsent)));
  storeRecord(f.db, draftUpdate, deeper(record(draftUpdate)));
  // A write a stopped process left, whose recorded change keeps the nesting in the inverse it would settle to.
  storeRecord(
    f.db,
    deepPrepared,
    `{"kind":"gmail.modify","changes":[{"message_id":"${HALL}","add_label_ids":["INBOX"],"remove_label_ids":[],"trail":${deep}}],"changed_message_ids":["${HALL}"]}`,
    "prepared",
  );
  const refused = [deepUnsent, draftUpdate, deepPrepared];
  const before = storedRows(f.db);
  expect(before.get(draftUpdate)!.snapshot, "PROBE_DRAFT_UNDO_HAS_SNAPSHOT").not.toBeNull();
  const { ready, log } = await hostStart(f.db);
  expect(ready, "UNDO_SQLITE_REFUSED_SETTLEMENT_READY").toBe(true);
  const after = storedRows(f.db);
  expect(asStored(after, refused), "UNDO_SQLITE_REFUSED_KEPT_AS_STORED").toEqual(
    unknownAsStored(before, refused),
  );
  const undoOf = (inverseId: string) => JSON.parse(after.get(inverseId)!.inverse_json).undo;
  expect(
    [
      after.get(unsent)!.state,
      undoOf(unsent) ?? null,
      after.get(sent)!.state,
      undoOf(sent)?.outcome,
      undoOf(sent)?.interrupted,
    ],
    "UNDO_SQLITE_REFUSED_SIBLINGS_SETTLE",
  ).toEqual(["confirmed", null, "unknown", "unknown", true]);
  expect(await causes(f, refused), "UNDO_SQLITE_REFUSED_LISTED_BY_CAUSE").toEqual([
    [deepUnsent, "undo"],
    [draftUpdate, "undo"],
    [deepPrepared, "write"],
  ]);
  expect([log[0], ...log.slice(1).sort()], "UNDO_SQLITE_REFUSED_NAMED").toEqual([
    "Google writes: host start settled 1 interrupted Gmail write and 3 interrupted Gmail undos as unknown.",
    ...[
      unreadableUndoLine(deepUnsent),
      unreadableUndoLine(draftUpdate),
      unreadableLine(deepPrepared),
    ].sort(),
  ]);
});

test("host start keeps an interrupted undo whose claim is not one unknown as stored, with its claim, target and snapshot, and names it (#5599)", async () => {
  const f = fixture();
  const { inverseId: draftUpdate } = await updatedDraft(f);
  const base = await archive(f, [HALL]);
  const sibling = "inv-sibling",
    noClaim = "inv-no-claim";
  for (const inverseId of [sibling, noClaim]) copyInverse(f.db, base, inverseId);
  for (const inverseId of [sibling, noClaim, draftUpdate])
    expect(await f.state.claimInverseUndo("ithaca", inverseId, `undo-${inverseId}`)).toBe(true);
  // Well-formed records the table's checks accept, whose claim is not one: `dispatching` of the wrong type, or none at all.
  f.db
    .query(
      "UPDATE google_inverses SET inverse_json=json_set(inverse_json,'$.undo.dispatching','no') WHERE inverse_id=?",
    )
    .run(draftUpdate);
  f.db
    .query(
      "UPDATE google_inverses SET inverse_json=json_remove(inverse_json,'$.undo') WHERE inverse_id=?",
    )
    .run(noClaim);
  const invalid = [draftUpdate, noClaim];
  const before = storedRows(f.db);
  expect(
    [before.get(draftUpdate)!.snapshot, JSON.parse(before.get(draftUpdate)!.inverse_json).undo],
    "PROBE_CLAIM_IS_NOT_ONE",
  ).toEqual([expect.any(Uint8Array), expect.objectContaining({ dispatching: "no" })]);
  const { ready, log } = await hostStart(f.db);
  expect(ready, "UNDO_CLAIM_INVALID_SETTLEMENT_READY").toBe(true);
  const after = storedRows(f.db);
  expect(asStored(after, invalid), "UNDO_CLAIM_INVALID_KEPT_AS_STORED").toEqual(
    unknownAsStored(before, invalid),
  );
  expect(
    [after.get(sibling)!.state, JSON.parse(after.get(sibling)!.inverse_json).undo ?? null],
    "UNDO_CLAIM_INVALID_SIBLING_SETTLES",
  ).toEqual(["confirmed", null]);
  expect(await causes(f, invalid), "UNDO_CLAIM_INVALID_LISTED_AS_UNDO").toEqual(
    invalid.map((inverseId) => [inverseId, "undo"]),
  );
  expect([log[0], ...log.slice(1).sort()], "UNDO_CLAIM_INVALID_NAMED").toEqual([
    "Google writes: host start settled 2 interrupted Gmail undos as unknown.",
    ...invalid.map(unreadableUndoLine).sort(),
  ]);
});

test("a confirmed record that names a key twice is never offered or run: refused unreadable, nothing sent, its bytes as stored (#5599 item 40)", async () => {
  const f = fixture();
  const { inverseId: draftUpdate } = await updatedDraft(f);
  const base = await archive(f, [HALL, LOOM]);
  const sibling = "inv-sibling",
    twiceChanges = "inv-twice-changes",
    twiceLabels = "inv-twice-labels";
  for (const inverseId of [sibling, twiceChanges, twiceLabels]) copyInverse(f.db, base, inverseId);
  const record = (inverseId: string) => storedRows(f.db).get(inverseId)!.inverse_json;
  const change = (messageId: string) =>
    `{"message_id":"${messageId}","add_label_ids":["INBOX"],"remove_label_ids":[]}`;
  // JSON.parse keeps a key's last value and SQLite's JSON functions its first, so each reads two ways.
  const twice: Record<string, string> = {
    // JS would restore LOOM alone, SQLite reads HALL alone.
    [twiceChanges]: `{"kind":"gmail.modify","changes":[${change(HALL)}],"changes":[${change(LOOM)}]}`,
    // One target whose labels to put back read two ways.
    [twiceLabels]: record(twiceLabels).replace(
      '"add_label_ids":["INBOX"]',
      '"add_label_ids":["INBOX"],"add_label_ids":[]',
    ),
    // A draft update's undo naming its draft twice, the same both times: still two readings of one record.
    [draftUpdate]: record(draftUpdate).replace(
      /"draft_id":("[^"]+")/,
      '"draft_id":$1,"draft_id":$1',
    ),
  };
  for (const [inverseId, json] of Object.entries(twice)) {
    expect(json, `PROBE_CONFIRMED_NAMES_A_KEY_TWICE ${inverseId}`).not.toBe(record(inverseId));
    storeRecord(f.db, inverseId, json);
  }
  const ids = Object.keys(twice);
  const before = storedRows(f.db);
  expect(
    ids.map((inverseId) => before.get(inverseId)!.state),
    "PROBE_CONFIRMED_TWICE_STATE",
  ).toEqual(ids.map(() => "confirmed"));
  const offered = new Map((await f.list()).inverses.map((item) => [item.inverseId, item.undo]));
  expect(
    ids.map((inverseId) => [inverseId, offered.get(inverseId)]),
    "UNDO_CONFIRMED_TWICE_NOT_OFFERED",
  ).toEqual(ids.map((inverseId) => [inverseId, { available: false, reason: "record_unreadable" }]));
  expect(offered.get(sibling), "UNDO_CONFIRMED_TWICE_SIBLING_OFFERED").toEqual({
    available: true,
    reason: null,
  });
  const requests = f.fake.requests.length;
  for (const inverseId of ids)
    expect(await f.run(inverseId), `UNDO_CONFIRMED_TWICE_REFUSED ${inverseId}`).toMatchObject({
      ok: false,
      inverseId,
      error: { code: "unavailable", reason: "record_unreadable" },
    });
  expect(f.fake.requests.length, "UNDO_CONFIRMED_TWICE_SENDS_NOTHING").toBe(requests);
  expect(asStored(storedRows(f.db), ids), "UNDO_CONFIRMED_TWICE_AS_STORED").toEqual(
    asStored(before, ids),
  );
});

test("undo HTTP routes: owner and chat only, strict body, the listing and the result", async () => {
  const f = fixture();
  const id = await archive(f, [HALL]);
  let principal: { id: string; kind: string } | null = { id: "odysseus", kind: "owner" },
    authorized = true;
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    if (principal) c.set("principal", principal as never);
    await next();
  });
  app.route(
    "/api",
    createGoogleUndoRoutes({
      undo: () => f.host.undo,
      authorized: (who) => authorized && who === "odysseus",
      owns: (who, session) => who === "odysseus" && session === "ithaca",
    }),
  );
  const post = (path: string, body: unknown, type = "application/json") =>
    app.request(`/api/${path}`, {
      method: "POST",
      headers: { "Content-Type": type },
      body: JSON.stringify(body),
    });
  principal = null;
  expect((await app.request("/api/sessions/ithaca/google/inverses")).status, "UNDO_HTTP_AUTH").toBe(
    401,
  );
  principal = { id: "eurylochus", kind: "delegated" };
  expect(
    (await app.request("/api/sessions/ithaca/google/inverses")).status,
    "UNDO_HTTP_OWNER_ONLY",
  ).toBe(403);
  expect(
    (await post("sessions/ithaca/google/inverses/undo", { inverseId: id })).status,
    "UNDO_HTTP_OWNER_ONLY_POST",
  ).toBe(403);
  principal = { id: "odysseus", kind: "owner" };
  expect(
    (await app.request("/api/sessions/aeaea/google/inverses")).status,
    "UNDO_HTTP_CHAT_OWNED",
  ).toBe(404);
  const listed = await app.request("/api/sessions/ithaca/google/inverses");
  expect(listed.headers.get("Cache-Control")).toBe("private, no-store");
  expect(
    (await listed.json()).inverses.map((item: { inverseId: string }) => item.inverseId),
    "UNDO_HTTP_LIST",
  ).toEqual([id]);
  expect(
    (await post("sessions/ithaca/google/inverses/undo", { inverseId: id, extra: true })).status,
    "UNDO_HTTP_STRICT_BODY",
  ).toBe(400);
  expect(
    (await post("sessions/ithaca/google/inverses/undo", { inverseId: id }, "text/plain")).status,
    "UNDO_HTTP_JSON_ONLY",
  ).toBe(415);
  expect(
    f.writes().filter((request) => request.params.arguments?.addLabelIds).length,
    "UNDO_HTTP_REFUSALS_WRITE_NOTHING",
  ).toBe(0);
  expect(
    await (await post("sessions/ithaca/google/inverses/undo", { inverseId: id })).json(),
    "UNDO_HTTP_RUNS",
  ).toMatchObject({ ok: true, inverseId: id });
  authorized = false;
  expect(
    (await post("sessions/ithaca/google/inverses/undo", { inverseId: id })).status,
    "UNDO_HTTP_AUTHORITY_LOST",
  ).toBe(403);
});

test("undo HTTP listing: owner access and the chat are read again once the listing has waited, and a loss answers no row (#5974)", async () => {
  const f = fixture();
  const id = await archive(f, [HALL]);
  const sink = createRecordingObservability();
  const access = { owner: true, chat: true };
  // The listing's own wait, held until the test ends it: the account's state is read asynchronously.
  let waiting = Promise.withResolvers<void>();
  let answer = Promise.withResolvers<void>();
  const undo: typeof f.host.undo = {
    ...f.host.undo!,
    list: async (session) => {
      const listing = await f.host.undo!.list(session);
      waiting.resolve();
      await answer.promise;
      return listing;
    },
  };
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("principal", { id: "odysseus", kind: "owner" } as never);
    await next();
  });
  app.route(
    "/api",
    createGoogleUndoRoutes({
      undo: () => undo,
      authorized: (who) => access.owner && who === "odysseus",
      owns: (who, session) => access.chat && who === "odysseus" && session === "ithaca",
      log: sink.logger("brain"),
    }),
  );
  const read = async (during: () => void) => {
    Object.assign(access, { owner: true, chat: true });
    waiting = Promise.withResolvers<void>();
    answer = Promise.withResolvers<void>();
    sink.logs.clear();
    const pending = app.request("/api/sessions/ithaca/google/inverses");
    await waiting.promise;
    during();
    answer.resolve();
    const response = await pending;
    return {
      status: response.status,
      cache: response.headers.get("Cache-Control"),
      body: await response.json(),
      lines: sink.logs.records().map((line) => line.body),
    };
  };
  const refused = (status: number, error: string, code: string, reason: string) => ({
    status,
    cache: "private, no-store",
    body: { error },
    lines: [expect.stringMatching(new RegExp(`${code}.*${reason}`))],
  });
  const NOT_OWNER = refused(403, "Google undo requires owner access.", "forbidden", "not_owner");

  expect(await read(() => {}), "UNDO_LIST_UNCHANGED_ANSWERS").toEqual({
    status: 200,
    cache: "private, no-store",
    body: JSON.parse(JSON.stringify(await f.host.undo!.list("ithaca"))),
    lines: [],
  });
  expect(
    (await read(() => {})).body.inverses.map((row: { inverseId: string }) => row.inverseId),
    "UNDO_LIST_UNCHANGED_ROWS",
  ).toEqual([id]);
  expect(await read(() => (access.owner = false)), "UNDO_LIST_OWNER_LOST").toEqual(NOT_OWNER);
  expect(await read(() => (access.chat = false)), "UNDO_LIST_CHAT_UNAVAILABLE").toEqual(
    refused(404, "Session unavailable.", "not_found", "not_in_session"),
  );
  expect(
    await read(() => Object.assign(access, { owner: false, chat: false })),
    "UNDO_LIST_OWNER_DECIDED_FIRST",
  ).toEqual(NOT_OWNER);
  // A listing that fails keeps its own answer, whoever still has access.
  expect(
    await read(() => answer.reject(new Error("The suitors hold the ledger."))),
    "UNDO_LIST_FAILED",
  ).toEqual(
    refused(
      503,
      "Google undo storage is temporarily unavailable.",
      "unavailable",
      "state_unavailable",
    ),
  );
});

test("undo HTTP run: owner access and the chat are read again once the body has arrived, and a loss runs nothing", async () => {
  const f = fixture();
  const id = await archive(f, [HALL]);
  const access = { owner: true, chat: true };
  const ran: string[] = [];
  const undo: typeof f.host.undo = {
    ...f.host.undo!,
    run: async (principal, session, inverseId) => {
      ran.push(inverseId);
      return f.host.undo!.run(principal, session, inverseId);
    },
  };
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("principal", { id: "odysseus", kind: "owner" } as never);
    await next();
  });
  app.route(
    "/api",
    createGoogleUndoRoutes({
      undo: () => undo,
      authorized: () => access.owner,
      owns: () => access.chat,
    }),
  );
  // The body arrives only after `during` ran: the route's first check admitted the request by then.
  const send = async (during: () => void) => {
    Object.assign(access, { owner: true, chat: true });
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          during();
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ inverseId: id })));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const response = await app.request("/api/sessions/ithaca/google/inverses/undo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    return [response.status, await response.json()];
  };
  expect(await send(() => (access.owner = false)), "UNDO_RUN_OWNER_LOST").toEqual([
    403,
    { error: "Google undo requires owner access." },
  ]);
  expect(await send(() => (access.chat = false)), "UNDO_RUN_CHAT_UNAVAILABLE").toEqual([
    404,
    { error: "Session unavailable." },
  ]);
  expect(ran, "UNDO_RUN_LOST_RUNS_NOTHING").toEqual([]);
  expect(await send(() => {}), "UNDO_RUN_UNCHANGED").toEqual([
    200,
    expect.objectContaining({ ok: true, inverseId: id }),
  ]);
  expect(ran, "UNDO_RUN_ONCE").toEqual([id]);
});

test("an escalated draft update's undo is decided on the class its reads prove: an irreversible deny refuses after the read, writing nothing", async () => {
  const f = fixture();
  const foreign = f.mailbox.seedDraft({ plaintextBody: "Penelope's own words." });
  expect(
    await f.call({
      tool: "brain_google_gmail_draft",
      input: { action: "update", draft_id: foreign, body: "The ship sails." },
    }),
  ).toMatchObject({ ok: true, effect: "irreversible" });
  f.livePolicy({
    ...googlePolicy("allow"),
    modes: { ...googlePolicy("allow").modes, irreversible: "deny" },
  });
  const before = f.writes().length;
  expect(await f.run(latest(f.db)), "UNDO_FINAL_DECISION_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "class_denied" },
  });
  expect(f.writes().length, "UNDO_FINAL_DECISION_NO_WRITE").toBe(before);
  expect(f.mailbox.drafts.get(foreign)!.plaintextBody).toBe("The ship sails.");
});

test("an undo killed at its request leaves, after restart, an unknown undo that never runs again", async () => {
  let snapshot: Uint8Array | null = null,
    armed = false;
  const f = fixture(
    "allow",
    (policy) => policy,
    (name) => {
      if (armed && name === "update_message_labels" && !snapshot) snapshot = f.db.serialize();
    },
  );
  const id = await archive(f, [HALL]);
  armed = true;
  expect(await f.run(id)).toMatchObject({ ok: true });
  expect(snapshot, "UNDO_KILL_POINT_REACHED").not.toBeNull();
  const db = Database.deserialize(snapshot!);
  cleanup.push(() => db.close());
  const startup = await initializeGoogleWrites(createGoogleStateWrites(db), () => {});
  cleanup.unshift(() => startup.close());
  expect(
    inverses(db).map((row) => [
      row.state,
      row.inverse.undo?.outcome,
      row.inverse.undo?.interrupted,
      row.snapshot,
    ]),
    "UNDO_KILLED_AT_REQUEST_UNKNOWN",
  ).toEqual([["unknown", "unknown", true, null]]);
});

// ------------------------------------------------------------------ the owner's Undo answers Google for its own requests (#4217 Q1, Q3)

/** Every answer the host sent Google for an approval or a confirmation: the tool, the id it named, and the choice. */
const answered = (f: Fixture) =>
  f.fake.requests
    .filter((request) => request.params.inputResponses !== undefined)
    .map((request) => {
      const args = request.params.arguments ?? {};
      return [
        request.params.name,
        args.messageId ?? args.threadId ?? args.draftId,
        (
          request.params.inputResponses as {
            approval_choice: { content: { approval_choice: string } };
          }
        ).approval_choice.content.approval_choice,
      ];
    });
const hiding = (policy: GooglePolicy): GooglePolicy => ({
  ...policy,
  gmail: { ...policy.gmail, hidden_labels: ["Label_13"] },
});

test("Google's confirmation of an undo's own write is answered Allow once, for each request with exactly its own input, and the undo runs", async () => {
  const f = fixture();
  const id = await archive(f, [HALL, LOOM]);
  const before = answered(f).length;
  for (const message of [HALL, LOOM])
    f.mailbox.script(`update_message_labels ${message}`, { result: prompt() });
  expect(await f.run(id), "UNDO_CONFIRMATION_ALLOWED").toEqual({
    ok: true,
    inverseId: id,
    operation: "gmail.modify",
    restored: [HALL, LOOM],
  });
  expect(answered(f).slice(before), "UNDO_CONFIRMATION_ALLOW_ONCE_SENT").toEqual([
    ["update_message_labels", HALL, "ALLOW_ONCE"],
    ["update_message_labels", LOOM, "ALLOW_ONCE"],
  ]);
  expect(
    [HALL, LOOM].map((message) => f.mailbox.messages.get(message)!.labelIds!.includes("INBOX")),
    "UNDO_CONFIRMATION_RAN",
  ).toEqual([true, true]);
  const audit = f.audits.at(-1)!;
  expect(audit.confirmations, "UNDO_CONFIRMATION_AUDITED").toEqual(
    [HALL, LOOM].map(() => ({
      tool: "update_message_labels",
      choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
      answeredBy: "undo",
      choice: "ALLOW_ONCE",
      reason: null,
    })),
  );
  expect(
    GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse(audit).success,
    "UNDO_CONFIRMATION_AUDIT_SCHEMA",
  ).toBe(true);
  // A draft update's undo: its confirmation names the snapshot it sends back.
  const g = fixture();
  const { draftId, inverseId } = await updatedDraft(g);
  g.mailbox.script(`update_draft ${draftId}`, { result: prompt() });
  expect(await g.run(inverseId), "UNDO_DRAFT_CONFIRMATION_ALLOWED").toMatchObject({
    ok: true,
    restored: [draftId],
  });
  expect(g.mailbox.drafts.get(draftId)!.plaintextBody, "UNDO_DRAFT_CONFIRMATION_RAN").toBe(
    "The ship is ready.",
  );
  expect(
    g.audits.at(-1)!.confirmations?.map((item) => [item.tool, item.answeredBy, item.choice]),
    "UNDO_DRAFT_CONFIRMATION_AUDITED",
  ).toEqual([["update_draft", "undo", "ALLOW_ONCE"]]);
});

test("the owner's Undo approves each precondition read of its own targets once, a target's thread included while labels are hidden, and the undo runs", async () => {
  const f = fixture("allow", hiding);
  const id = await archive(f, [HALL, LOOM]);
  const before = answered(f).length,
    audits = f.audits.length;
  for (const key of [
    `get_message ${HALL}`,
    `get_message ${LOOM}`,
    `get_thread ${HALL}`,
    `get_thread ${LOOM}`,
  ])
    f.mailbox.script(key, { result: prompt() });
  expect(await f.run(id), "UNDO_READ_APPROVED_RUNS").toEqual({
    ok: true,
    inverseId: id,
    operation: "gmail.modify",
    restored: [HALL, LOOM],
    reads: (
      [
        ["get_message", HALL],
        ["get_thread", HALL],
        ["get_message", LOOM],
        ["get_thread", LOOM],
      ] as const
    ).map(([tool, target]) => ({ tool, target, answer: "allowed_once", reason: null })),
  });
  expect(answered(f).slice(before), "UNDO_READ_ALLOW_ONCE_SENT").toEqual([
    ["get_message", HALL, "ALLOW_ONCE"],
    ["get_thread", HALL, "ALLOW_ONCE"],
    ["get_message", LOOM, "ALLOW_ONCE"],
    ["get_thread", LOOM, "ALLOW_ONCE"],
  ]);
  const [audit] = f.audits.slice(audits);
  expect(audit!.approvals, "UNDO_READ_AUDITED").toEqual(
    ["get_message", "get_thread", "get_message", "get_thread"].map((tool) => ({
      tool,
      answeredBy: "undo",
      choice: "ALLOW_ONCE",
      reason: null,
    })),
  );
  expect(
    GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse(audit).success,
    "UNDO_READ_AUDIT_SCHEMA",
  ).toBe(true);
  // An undo raises no card, and nothing it read reaches a model: no read grant, no answered line.
  expect(f.cards, "UNDO_READ_RAISES_NO_CARD").toEqual([]);
  // The draft an update overwrote: its read is approved once, and the undo restores it.
  const g = fixture();
  const { draftId, inverseId } = await updatedDraft(g);
  g.mailbox.script(`get_draft ${draftId}`, { result: prompt() });
  expect(await g.run(inverseId), "UNDO_DRAFT_READ_APPROVED_RUNS").toMatchObject({
    ok: true,
    restored: [draftId],
  });
  expect(g.audits.at(-1)!.approvals, "UNDO_DRAFT_READ_AUDITED").toEqual([
    { tool: "get_draft", answeredBy: "undo", choice: "ALLOW_ONCE", reason: null },
  ]);
});

test("the thread the owner's Undo approves is the one its target's read names, not one its message id names (#5599)", async () => {
  // HALL is a reply in the bow's thread: its own read names BOW's thread, never a thread with HALL's id.
  const f = fixture("allow", hiding);
  f.mailbox.messages.get(HALL)!.threadId = BOW;
  const id = await archive(f, [HALL]);
  const before = answered(f).length,
    writes = f.writes().length;
  for (const key of [`get_message ${HALL}`, `get_thread ${BOW}`])
    f.mailbox.script(key, { result: prompt() });
  expect(await f.run(id), "UNDO_OWN_THREAD_APPROVED_RUNS").toEqual({
    ok: true,
    inverseId: id,
    operation: "gmail.modify",
    restored: [HALL],
    reads: [
      { tool: "get_message", target: HALL, answer: "allowed_once", reason: null },
      { tool: "get_thread", target: BOW, answer: "allowed_once", reason: null },
    ],
  });
  expect(answered(f).slice(before), "UNDO_OWN_THREAD_ALLOW_ONCE_SENT").toEqual([
    ["get_message", HALL, "ALLOW_ONCE"],
    ["get_thread", BOW, "ALLOW_ONCE"],
  ]);
  expect(f.writes().length - writes, "UNDO_OWN_THREAD_WROTE_ONCE").toBe(1);
});

test("the owner's Undo approves its draft's read-back once, as it approves the precondition read, and the undo is done (#5599)", async () => {
  let readBack = "";
  // Google asks for the precondition read, then again for the read-back once the undo's write went.
  const f = fixture(
    "allow",
    (policy) => policy,
    (name) => {
      if (readBack && name === "update_draft") f.mailbox.script(readBack, { result: prompt() });
    },
  );
  const { draftId, inverseId } = await updatedDraft(f);
  readBack = `get_draft ${draftId}`;
  f.mailbox.script(readBack, { result: prompt() });
  const before = answered(f).length;
  expect(await f.run(inverseId), "UNDO_READBACK_APPROVED_RUNS").toEqual({
    ok: true,
    inverseId,
    operation: "gmail.draft.save",
    restored: [draftId],
    reads: [draftId, draftId].map((target) => ({
      tool: "get_draft",
      target,
      answer: "allowed_once",
      reason: null,
    })),
  });
  // The precondition read, then the read-back once the undo's write went: each Allow once, for that draft.
  expect(answered(f).slice(before), "UNDO_READBACK_ALLOW_ONCE_SENT").toEqual([
    ["get_draft", draftId, "ALLOW_ONCE"],
    ["get_draft", draftId, "ALLOW_ONCE"],
  ]);
  expect(f.audits.at(-1)!.approvals, "UNDO_READBACK_APPROVED_AUDITED").toEqual([
    { tool: "get_draft", answeredBy: "undo", choice: "ALLOW_ONCE", reason: null },
    { tool: "get_draft", answeredBy: "undo", choice: "ALLOW_ONCE", reason: null },
  ]);
  expect(inverses(f.db).at(-1)!.state, "UNDO_READBACK_APPROVED_DONE").toBe("undone");
  expect(f.cards, "UNDO_READBACK_RAISES_NO_CARD").toEqual([]);
});

// ------------------------------------------------------------------ the undo of a trash (#6003)

/** Trashes these messages, after giving them these labels: the trash's inverse. */
async function trashed(f: Fixture, labels: Record<string, string[]>) {
  for (const [id, own] of Object.entries(labels)) f.mailbox.messages.get(id)!.labelIds = own;
  expect(
    await f.call({
      tool: "brain_google_gmail_trash",
      input: { message_ids: Object.keys(labels) },
    }),
    "UNDO_SETUP_TRASH",
  ).toMatchObject({ ok: true, effect: "reversible" });
  for (const id of Object.keys(labels))
    expect(f.mailbox.messages.get(id)!.labelIds).toContain("TRASH");
  return latest(f.db);
}
/** The writes from `from` on: the tool and its input. */
const wrote = (f: Fixture, from: number) =>
  f
    .writes()
    .slice(from)
    .map((request) => [request.params.name, request.params.arguments]);
const labelsOf = (f: Fixture, id: string) => [...f.mailbox.messages.get(id)!.labelIds!].sort();

test("undo of a trash untrashes each message and puts back exactly the labels it held, once, and records it used (#6003)", async () => {
  const f = fixture();
  const id = await trashed(f, {
    [HALL]: ["INBOX", "UNREAD", "Label_12"],
    // Sent and archived: the untrash alone restores it.
    [SWINE]: ["SENT"],
  });
  expect(
    (await f.list()).inverses.map((item) => [item.operation, item.undo]),
    "UNDO_TRASH_OFFERED",
  ).toEqual([["gmail.trash", { available: true, reason: null }]]);
  const before = f.writes().length;
  expect(await f.run(id), "UNDO_TRASH_RESTORED").toEqual({
    ok: true,
    inverseId: id,
    operation: "gmail.trash",
    restored: [HALL, SWINE],
  });
  expect(wrote(f, before), "UNDO_TRASH_WRITES").toEqual([
    ["untrash_message", { messageId: HALL }],
    ["update_message_labels", { messageId: HALL, addLabelIds: ["INBOX"] }],
    ["untrash_message", { messageId: SWINE }],
  ]);
  expect([labelsOf(f, HALL), labelsOf(f, SWINE)], "UNDO_TRASH_LABELS").toEqual([
    ["INBOX", "Label_12", "UNREAD"],
    ["SENT"],
  ]);
  const row = inverses(f.db)[0]!;
  expect([row.state, row.inverse.undo.outcome, row.inverse.undo.restored]).toEqual([
    "undone",
    "done",
    [HALL, SWINE],
  ]);
  expect(await f.run(id), "UNDO_TRASH_ONCE").toMatchObject({
    ok: false,
    error: { reason: "undone" },
  });
  expect(f.writes().length).toBe(before + 3);
  // The trash's own card; its undo raises none.
  expect(f.cards.length, "UNDO_TRASH_NO_CARD").toBe(1);
  const audit = f.audits.filter((item) => item.tool === "gmail_undo")[0]!;
  expect([audit.outcome, audit.operation, audit.effect], "UNDO_TRASH_AUDITED").toEqual([
    "returned",
    "gmail.trash",
    "reversible",
  ]);
});

test("undo restores a trash the owner approved and one gmail.trash: allow admitted, and a policy that now denies a trash refuses its undo (#6003)", async () => {
  const trashing =
    (modes: Partial<GooglePolicy["modes"]>, trash: "deny" | "allow" | null) =>
    (p: GooglePolicy): GooglePolicy => ({
      ...p,
      modes: { ...p.modes, ...modes },
      operations: { ...p.operations, ...(trash ? { "gmail.trash": trash } : {}) },
    });
  for (const [name, shape, cards] of [
    ["approved", trashing({ reversible: "allow" }, null), 1],
    ["allowed", trashing({ reversible: "ask", irreversible: "deny" }, "allow"), 0],
  ] as const) {
    const f = fixture("ask", shape);
    const id = await trashed(f, { [HALL]: ["INBOX", "UNREAD"] });
    expect(f.cards.length, `UNDO_TRASH_CARDS ${name}`).toBe(cards);
    // A trash denied by now, by its class or by name, has its undo denied as the write it is, with nothing sent.
    for (const [denial, now] of [
      ["class", trashing({ reversible: "allow", irreversible: "deny" }, null)],
      ["operation", trashing({}, "deny")],
    ] as const) {
      f.livePolicy(now(googlePolicy("ask")));
      const sent = f.fake.requests.length;
      expect(await f.run(id), `UNDO_TRASH_DENIED ${name} ${denial}`).toMatchObject({
        ok: false,
        error: { code: "policy_denied", reason: `${denial}_denied` },
      });
      expect(f.fake.requests.length, `UNDO_TRASH_DENIED_SENDS_NOTHING ${name} ${denial}`).toBe(
        sent,
      );
    }
    f.livePolicy(shape(googlePolicy("ask")));
    expect(await f.run(id), `UNDO_TRASH_RESTORES ${name}`).toMatchObject({
      ok: true,
      restored: [HALL],
    });
    expect(labelsOf(f, HALL), `UNDO_TRASH_LABELS_BACK ${name}`).toEqual(["INBOX", "UNREAD"]);
    expect(f.cards.length, `UNDO_TRASH_NO_NEW_CARD ${name}`).toBe(cards);
  }
});

test("undo of a trash refuses, says why, never untrashes and stays offered when a message left Trash or cannot be read; one label the policy hides now refuses it too (#6003)", async () => {
  const cases: Array<
    [string, (f: Fixture) => void, Record<string, unknown>, ((p: GooglePolicy) => GooglePolicy)?]
  > = [
    [
      "left Trash",
      (f) => void (f.mailbox.messages.get(LOOM)!.labelIds = ["INBOX"]),
      {
        reason: "precondition_failed",
        message: expect.stringContaining(`message ${LOOM} left Trash`),
      },
    ],
    [
      "unreadable",
      (f) => void f.mailbox.messages.delete(LOOM),
      { reason: "undo_target_unreadable" },
    ],
    [
      "hidden",
      (f) => void (f.mailbox.messages.get(LOOM)!.labelIds = ["TRASH"]),
      { code: "not_found" },
      hiding,
    ],
  ];
  for (const [name, change, error, policy] of cases) {
    const f = fixture();
    const id = await trashed(f, { [HALL]: ["INBOX"], [LOOM]: ["INBOX", "Label_13"] });
    change(f);
    if (policy) f.livePolicy(policy(googlePolicy("allow")));
    const before = f.writes().length;
    expect(await f.run(id), `UNDO_TRASH_REFUSES ${name}`).toMatchObject({ ok: false, error });
    expect(wrote(f, before), `UNDO_TRASH_REFUSED_WRITES_NOTHING ${name}`).toEqual([]);
    expect(
      [inverses(f.db)[0]!.state, (await f.list()).inverses[0]!.undo.available],
      `UNDO_TRASH_REFUSED_STAYS ${name}`,
    ).toEqual(["confirmed", true]);
  }
});

test("undo of a trash whose labels cannot be confirmed after the untrash is unknown and never offered again; a refused later untrash leaves it partial (#6003)", async () => {
  const f = fixture();
  const id = await trashed(f, { [HALL]: ["INBOX"], [LOOM]: ["INBOX", "Label_12"] });
  f.mailbox.script(`update_message_labels ${LOOM}`, { status: 403 });
  expect(await f.run(id), "UNDO_TRASH_UNKNOWN").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown" },
    mayHaveChanged: { cause: "undo", operation: "gmail.trash", messageIds: [HALL, LOOM] },
  });
  const undone = inverses(f.db)[0]!;
  expect(
    [undone.state, undone.inverse.undo.restored, undone.inverse.undo.unknown],
    "UNDO_TRASH_UNKNOWN_STORED",
  ).toEqual(["unknown", [HALL], [LOOM]]);
  expect((await f.list()).inverses[0]!.undo, "UNDO_TRASH_UNKNOWN_NOT_OFFERED").toEqual({
    available: false,
    reason: "undo_outcome_unknown",
  });
  const g = fixture();
  const partly = await trashed(g, { [HALL]: ["INBOX"], [LOOM]: ["INBOX"] });
  g.mailbox.script(`untrash_message ${LOOM}`, { status: 403 });
  expect(await g.run(partly), "UNDO_TRASH_PARTIAL").toMatchObject({
    ok: false,
    error: { code: "forbidden" },
    partial: { restored: [HALL], unchanged: [LOOM] },
  });
});

test("undo of a trash puts back a read message's only label when Google's re-read omits its empty labelIds (#6003)", async () => {
  // Read mail that held INBOX alone holds no label once untrashed, and ProtoJSON leaves an empty list out.
  const f = fixture("allow", (policy) => policy, undefined, undefined, true);
  const id = await trashed(f, { [HALL]: ["INBOX"], [SWINE]: ["Label_12"] });
  const before = f.writes().length;
  expect(await f.run(id), "UNDO_TRASH_OMITTED_RESTORED").toMatchObject({
    ok: true,
    restored: [HALL, SWINE],
  });
  expect(wrote(f, before), "UNDO_TRASH_OMITTED_WRITES").toEqual([
    ["untrash_message", { messageId: HALL }],
    ["update_message_labels", { messageId: HALL, addLabelIds: ["INBOX"] }],
    ["untrash_message", { messageId: SWINE }],
  ]);
  expect([labelsOf(f, HALL), labelsOf(f, SWINE)], "UNDO_TRASH_OMITTED_LABELS").toEqual([
    ["INBOX"],
    ["Label_12"],
  ]);
});

/** What a message without `labelIds` reads as, but for the label list. */
const unlabelled = { id: HALL, threadId: HALL, subject: "The suitors" };
test.each([
  ["another message", { ...unlabelled, id: LOOM }],
  ["another thread", { ...unlabelled, threadId: LOOM }],
  ["no thread", { id: HALL }],
  ["no message", {}],
  ["null labels", { ...unlabelled, labelIds: null }],
  ["labels that are not a list", { ...unlabelled, labelIds: "INBOX" }],
  ["a label that is not text", { ...unlabelled, labelIds: [7] }],
  ["Trash still", { ...unlabelled, labelIds: ["TRASH"] }],
  ["Spam", { ...unlabelled, labelIds: ["SPAM"] }],
] as const)(
  "undo of a trash whose re-read answers %s writes no label and stays unknown (#6003)",
  async (_name, data) => {
    const f = fixture("allow", (policy) => policy, undefined, undefined, true);
    const id = await trashed(f, { [HALL]: ["INBOX"] });
    const first = structuredClone(f.mailbox.messages.get(HALL)!);
    f.mailbox.script(`get_message ${HALL}`, { data: first }, { data });
    const before = f.writes().length;
    expect(await f.run(id), "UNDO_TRASH_REREAD_UNKNOWN").toMatchObject({
      ok: false,
      error: { code: "outcome_unknown" },
    });
    expect(wrote(f, before), "UNDO_TRASH_REREAD_WRITES_NO_LABEL").toEqual([
      ["untrash_message", { messageId: HALL }],
    ]);
    expect(inverses(f.db)[0]!.state).toBe("unknown");
  },
);

test.each([
  ["neither read names", undefined, undefined],
  ["both reads name as empty", "", ""],
  ["both reads name as the same malformed text", "the loom", "the loom"],
  ["only the re-read names", undefined, HALL],
  ["only the first read names", HALL, undefined],
  ["the re-read names as empty", HALL, ""],
  ["the two reads name differently", LOOM, HALL],
] as const)(
  "undo of a trash whose re-read omits labelIds, with a thread %s, writes no label and stays unknown (#6003)",
  async (_name, before, after) => {
    const f = fixture();
    const id = await trashed(f, { [HALL]: ["INBOX"] });
    const naming = (threadId: string | undefined) => (threadId === undefined ? {} : { threadId });
    f.mailbox.script(
      `get_message ${HALL}`,
      { data: { id: HALL, labelIds: ["TRASH"], ...naming(before) } },
      { data: { id: HALL, ...naming(after) } },
    );
    const from = f.writes().length;
    const outcome = await f.run(id);
    expect(wrote(f, from), "UNDO_TRASH_THREAD_UNPROVEN_WRITES_NO_LABEL").toEqual([
      ["untrash_message", { messageId: HALL }],
    ]);
    expect(outcome, "UNDO_TRASH_THREAD_UNPROVEN_UNKNOWN").toMatchObject({
      ok: false,
      error: { code: "outcome_unknown" },
      mayHaveChanged: { cause: "undo", operation: "gmail.trash", messageIds: [HALL] },
    });
    expect(
      [inverses(f.db)[0]!.state, (await f.list()).inverses[0]!.undo.available],
      "UNDO_TRASH_THREAD_UNPROVEN_STORED",
    ).toEqual(["unknown", false]);
  },
);

test("undo of a trash whose reads name no thread still restores it when the re-read lists its labels (#6003)", async () => {
  const f = fixture();
  const id = await trashed(f, { [HALL]: ["INBOX", "UNREAD"] });
  f.mailbox.script(
    `get_message ${HALL}`,
    { data: { id: HALL, labelIds: ["TRASH", "UNREAD"] } },
    { data: { id: HALL, labelIds: ["UNREAD"] } },
  );
  expect(await f.run(id), "UNDO_TRASH_LISTED_NEEDS_NO_THREAD").toMatchObject({
    ok: true,
    restored: [HALL],
  });
  expect(labelsOf(f, HALL)).toEqual(["INBOX", "UNREAD"]);
});

test("undo of a trash never takes an omitted labelIds as the confirmation itself (#6003)", async () => {
  const whole = (labels: string[]) => ({ ...unlabelled, labelIds: labels });
  for (const [name, held, answer, writes] of [
    // Nothing to put back: only a list Google sends can show the message holds none.
    ["no recorded label", [], null, 1],
    // An untrash keeps SENT, so an answer without it does not show the message as it was.
    ["a kept label", ["SENT"], null, 1],
    ["SENT among others", ["SENT", "INBOX"], null, 1],
    ["no labels in the write's answer", ["INBOX"], { messageId: HALL }, 2],
    ["Spam in the write's answer", ["INBOX"], { messageId: HALL, labelIds: ["INBOX", "SPAM"] }, 2],
    [
      "Trash in the write's answer",
      ["INBOX"],
      { messageId: HALL, labelIds: ["INBOX", "TRASH"] },
      2,
    ],
    ["another message's answer", ["INBOX"], { messageId: LOOM, labelIds: ["INBOX"] }, 2],
  ] as const) {
    const f = fixture();
    const id = await trashed(f, { [HALL]: [...held] });
    f.mailbox.script(`get_message ${HALL}`, { data: whole(["TRASH"]) }, { data: unlabelled });
    if (answer) f.mailbox.script(`update_message_labels ${HALL}`, { data: answer });
    const before = f.writes().length;
    expect(await f.run(id), `UNDO_TRASH_ABSENCE_UNKNOWN ${name}`).toMatchObject({
      ok: false,
      error: { code: "outcome_unknown" },
    });
    expect(wrote(f, before).length, `UNDO_TRASH_ABSENCE_WRITES ${name}`).toBe(writes);
  }
});

test("a trash and its undo still refuse a message their pre-read answers without labelIds, with nothing written (#6003)", async () => {
  const f = fixture("allow", (policy) => policy, undefined, undefined, true);
  const id = await trashed(f, { [HALL]: ["INBOX"] });
  f.mailbox.script(`get_message ${HALL}`, { data: unlabelled });
  const before = f.writes().length;
  expect(await f.run(id), "UNDO_TRASH_PREREAD_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "undo_target_unreadable" },
  });
  expect(wrote(f, before), "UNDO_TRASH_PREREAD_WRITES_NOTHING").toEqual([]);
  expect((await f.list()).inverses[0]!.undo.available, "UNDO_TRASH_PREREAD_STAYS").toBe(true);
  // A trash's own pre-read refuses it too: the labels to put back would be a guess.
  f.mailbox.messages.get(SWINE)!.labelIds = [];
  expect(
    await f.call({ tool: "brain_google_gmail_trash", input: { message_ids: [SWINE] } }),
    "TRASH_PREREAD_REFUSES",
  ).toMatchObject({ ok: false, error: { reason: "unexpected_shape" } });
  expect(wrote(f, before), "TRASH_PREREAD_WRITES_NOTHING").toEqual([]);
});

test("undo of a thread's trash is offered, and restores both messages, only when each message's own read named the thread (#6003)", async () => {
  for (const named of [true, false]) {
    const f = fixture();
    f.mailbox.messages.get(SWINE)!.threadId = HALL;
    const respond = f.mailbox.respond;
    f.mailbox.respond = (name, args) => {
      const step = respond(name, args);
      if (named || name !== "get_message" || !step || !("data" in step)) return step;
      const { threadId: _own, ...rest } = step.data as Record<string, unknown>;
      return { data: rest };
    };
    const held = [labelsOf(f, HALL), labelsOf(f, SWINE)];
    expect(
      await f.call({ tool: "brain_google_gmail_trash", input: { thread_ids: [HALL] } }),
      `UNDO_THREAD_TRASHED ${named}`,
    ).toMatchObject({ ok: true, effect: named ? "reversible" : "irreversible" });
    for (const id of [HALL, SWINE]) expect(labelsOf(f, id)).toContain("TRASH");
    expect(
      (await f.list()).inverses.map((item) => item.undo.available),
      `UNDO_THREAD_OFFERED ${named}`,
    ).toEqual(named ? [true] : []);
    // An irreversible trash that finished left nothing in doubt either.
    expect((await f.list()).unknown.changes, `UNDO_THREAD_NOTHING_UNKNOWN ${named}`).toEqual([]);
    if (!named) continue;
    expect(await f.run(latest(f.db)), "UNDO_THREAD_RESTORED").toMatchObject({
      ok: true,
      restored: [HALL, SWINE],
    });
    expect([labelsOf(f, HALL), labelsOf(f, SWINE)], "UNDO_THREAD_LABELS").toEqual(held);
  }
});

test("a trash whose outcome is unknown is listed with what may have moved and never undone (#6003)", async () => {
  const f = fixture();
  f.mailbox.script(`trash_message ${SWINE}`, { status: 503 });
  await f.call({
    tool: "brain_google_gmail_trash",
    input: { message_ids: [HALL, SWINE] },
  });
  const id = latest(f.db);
  expect((await f.list()).unknown.changes, "UNDO_TRASH_UNKNOWN_LISTED").toEqual([
    expect.objectContaining({
      inverseId: id,
      operation: "gmail.trash",
      cause: "write",
      messageIds: [HALL, SWINE],
    }),
  ]);
  const before = f.fake.requests.length;
  expect(await f.run(id), "UNDO_TRASH_UNKNOWN_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "outcome_unknown" },
  });
  expect(f.fake.requests.length, "UNDO_TRASH_UNKNOWN_SENDS_NOTHING").toBe(before);
});

test("the owner's Undo of a trash answers Google's confirmation of each request it sends and each read-back once, and nothing else (#6003)", async () => {
  let untrashes = 0;
  const f = fixture(
    "allow",
    (policy) => policy,
    (name) => {
      // Google asks for the read-back too, once the confirmed untrash went (its second request).
      if (name === "untrash_message" && ++untrashes === 2)
        f.mailbox.script(`get_message ${HALL}`, { result: prompt() });
    },
  );
  const id = await trashed(f, { [HALL]: ["INBOX", "UNREAD"] });
  for (const key of ["get_message", "untrash_message", "update_message_labels"])
    f.mailbox.script(`${key} ${HALL}`, { result: prompt() });
  const before = answered(f).length;
  const read = {
    tool: "get_message",
    target: HALL,
    answer: "allowed_once",
    reason: null,
  } as const;
  const reads = [read, read];
  expect(await f.run(id), "UNDO_TRASH_CONFIRMED").toEqual({
    ok: true,
    inverseId: id,
    operation: "gmail.trash",
    restored: [HALL],
    reads,
  });
  expect(answered(f).slice(before), "UNDO_TRASH_ALLOW_ONCE").toEqual([
    ["get_message", HALL, "ALLOW_ONCE"],
    ["untrash_message", HALL, "ALLOW_ONCE"],
    ["get_message", HALL, "ALLOW_ONCE"],
    ["update_message_labels", HALL, "ALLOW_ONCE"],
  ]);
  const audit = f.audits.at(-1)!;
  expect(
    audit.confirmations?.map((item) => [item.tool, item.answeredBy, item.choice]),
    "UNDO_TRASH_CONFIRMATIONS_AUDITED",
  ).toEqual([
    ["untrash_message", "undo", "ALLOW_ONCE"],
    ["update_message_labels", "undo", "ALLOW_ONCE"],
  ]);
  expect(
    GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse(audit).success,
    "UNDO_TRASH_AUDIT_SCHEMA",
  ).toBe(true);
});

test("the undo of a full trash of 25 messages keeps an audit its schema takes, though Google asks about every request (#6003)", async () => {
  const f = fixture();
  const ids = Array.from({ length: 25 }, (_, i) => `19a0c3d2e4f5${(0x0a00 + i).toString(16)}`);
  for (const id of ids)
    f.mailbox.messages.set(id, { id, threadId: id, labelIds: ["INBOX"] } as never);
  const id = await trashed(f, Object.fromEntries(ids.map((message) => [message, ["INBOX"]])));
  for (const message of ids)
    for (const key of ["untrash_message", "update_message_labels"])
      f.mailbox.script(`${key} ${message}`, { result: prompt() });
  expect(await f.run(id), "UNDO_TRASH_FULL").toMatchObject({ ok: true, restored: ids });
  const audit = f.audits.at(-1)!;
  expect(audit.confirmations, "UNDO_TRASH_FULL_CONFIRMATIONS").toHaveLength(50);
  expect(
    GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse(audit).success,
    "UNDO_TRASH_FULL_AUDIT_SCHEMA",
  ).toBe(true);
});

// ------------------------------------------------------------------ an undo that stops sends nothing more, and its audit keeps only answers sent (#4217)

/** The two ways an undo's authority ends while it runs, and the refusal each gives. */
const STOPS = [
  [
    "readiness",
    (f: Fixture) => f.ready(false),
    { code: "unavailable", reason: "state_unavailable" },
  ],
  ["owner", (f: Fixture) => f.owner("not_owner"), { code: "policy_denied", reason: "not_owner" }],
] as const;
/** What reached Google since `from`: each request's tool, the id it named, and whether it carried an answer. */
const sent = (f: Fixture, from: number) =>
  f.fake.requests.slice(from).map((request) => {
    const args = request.params.arguments ?? {};
    return [
      request.params.name,
      args.messageId ?? args.threadId ?? args.draftId,
      request.params.inputResponses !== undefined,
    ];
  });

test("an undo stopped while its first precondition read waits for its token sends Google nothing and ends as a revoked undo does", async () => {
  for (const [name, stop, error] of STOPS) {
    const f = fixture();
    const id = await archive(f, [HALL, LOOM]);
    const requests = f.fake.requests.length;
    f.onToken(() => stop(f));
    expect(await f.run(id), `UNDO_READ_STOPPED_FIRST_REFUSES ${name}`).toMatchObject({
      ok: false,
      error,
    });
    expect(sent(f, requests), `UNDO_READ_STOPPED_FIRST_SENDS_NOTHING ${name}`).toEqual([]);
    expect(inverses(f.db)[0]!.state, `UNDO_READ_STOPPED_FIRST_STAYS_LIVE ${name}`).toBe(
      "confirmed",
    );
  }
});

test("an undo stopped while a precondition read's approval answer waits for its token sends no answer and no further read", async () => {
  for (const [name, stop, error] of STOPS) {
    let armed = false;
    // Google asked approval for HALL's read; the next token issued is its answer's.
    const f = fixture(
      "allow",
      (policy) => policy,
      (call) => {
        if (armed && call === "get_message") {
          armed = false;
          f.onToken(() => stop(f));
        }
      },
    );
    const id = await archive(f, [HALL, LOOM]);
    f.mailbox.script(`get_message ${HALL}`, { result: prompt() });
    const requests = f.fake.requests.length,
      audits = f.audits.length;
    armed = true;
    expect(await f.run(id), `UNDO_READ_STOPPED_REFUSES ${name}`).toMatchObject({
      ok: false,
      error,
    });
    expect(sent(f, requests), `UNDO_READ_STOPPED_NO_ANSWER ${name}`).toEqual([
      ["get_message", HALL, false],
    ]);
    expect(
      f.writes().filter((request) => request.params.arguments?.addLabelIds).length,
      `UNDO_READ_STOPPED_NO_WRITE ${name}`,
    ).toBe(0);
    expect(inverses(f.db)[0]!.state, `UNDO_READ_STOPPED_STAYS_LIVE ${name}`).toBe("confirmed");
    // Decided, never sent: withheld under the one rule (#5576, #5599 item 7), no choice, and the reason is what stopped it.
    expect(
      f.audits.slice(audits).map((audit) => audit.approvals),
      `UNDO_READ_STOPPED_AUDITED ${name}`,
    ).toEqual([
      [
        {
          tool: "get_message",
          answeredBy: "undo",
          choice: null,
          reason: error.reason,
          withheld: true,
        },
      ],
    ]);
  }
});

test("an undo's approval answer whose token fails is never sent: the audit records no answer, with the failure's reason", async () => {
  let armed = false;
  const f = fixture(
    "allow",
    (policy) => policy,
    (call) => {
      if (armed && call === "get_message") {
        armed = false;
        f.onToken(() => {
          throw new Error("The loom's thread broke.");
        });
      }
    },
  );
  const id = await archive(f, [HALL, LOOM]);
  f.mailbox.script(`get_message ${HALL}`, { result: prompt() });
  const requests = f.fake.requests.length,
    audits = f.audits.length;
  armed = true;
  expect(await f.run(id), "UNDO_READ_UNSENT_REFUSES").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "credential" },
  });
  expect(sent(f, requests), "UNDO_READ_UNSENT_NOTHING_SENT").toEqual([
    ["get_message", HALL, false],
  ]);
  expect(
    f.audits.slice(audits).map((audit) => audit.approvals),
    "UNDO_READ_UNSENT_AUDITED",
  ).toEqual([
    [
      {
        tool: "get_message",
        answeredBy: "undo",
        choice: null,
        reason: "credential",
        withheld: true,
      },
    ],
  ]);
  expect(
    GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse(f.audits.at(-1)).success,
    "UNDO_READ_UNSENT_AUDIT_SCHEMA",
  ).toBe(true);
  // A line recorded before #5599 kept such an answer as `none` with its reason: it stays readable.
  expect(
    GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse({
      ...f.audits.at(-1),
      approvals: [{ tool: "get_message", answeredBy: "none", choice: null, reason: "credential" }],
    }).success,
    "UNDO_READ_UNSENT_OLD_SHAPE_READABLE",
  ).toBe(true);
  expect(inverses(f.db)[0]!.state, "UNDO_READ_UNSENT_STAYS_LIVE").toBe("confirmed");
});

test("an undo's confirmation answer that never leaves, its token failed or its undo stopped, is withheld, with why (#5599 item 49)", async () => {
  const failures = [
    [
      "token failed",
      () => {
        throw new Error("The loom's thread broke.");
      },
      "credential",
    ],
    ...STOPS.map(([name, stop, error]) => [name, stop, error.reason] as const),
  ] as const;
  for (const [name, fail, reason] of failures) {
    let armed = false;
    const f: Fixture = fixture(
      "allow",
      (policy) => policy,
      (call) => {
        if (armed && call === "update_message_labels") {
          armed = false;
          f.onToken(() => fail(f));
        }
      },
    );
    const id = await archive(f, [HALL]);
    f.mailbox.script(`update_message_labels ${HALL}`, { result: prompt() });
    const requests = f.fake.requests.length,
      audits = f.audits.length;
    armed = true;
    expect(await f.run(id), `UNDO_CONFIRMATION_UNSENT_REFUSES ${name}`).toMatchObject({
      ok: false,
      error: { reason },
    });
    expect(
      sent(f, requests).filter(([, , answer]) => answer),
      `UNDO_CONFIRMATION_UNSENT_NOTHING_SENT ${name}`,
    ).toEqual([]);
    expect(
      f.mailbox.messages.get(HALL)!.labelIds,
      `UNDO_CONFIRMATION_UNSENT_NOTHING_RAN ${name}`,
    ).not.toContain("INBOX");
    expect(
      f.audits.slice(audits).map((audit) => audit.confirmations),
      `UNDO_CONFIRMATION_UNSENT_AUDITED ${name}`,
    ).toEqual([
      [
        {
          tool: "update_message_labels",
          choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
          answeredBy: "undo",
          choice: null,
          reason,
          withheld: true,
        },
      ],
    ]);
    expect(inverses(f.db)[0]!.state, `UNDO_CONFIRMATION_UNSENT_STAYS_LIVE ${name}`).toBe(
      "confirmed",
    );
  }
});

test("an undo stopped once its write went sends no read-back: it is recorded unknown, never done", async () => {
  let armed = false;
  // The owner's authority ends while the undo's write is with Google.
  const f = fixture(
    "allow",
    (policy) => policy,
    (call) => {
      if (armed && call === "update_draft") {
        armed = false;
        f.owner("not_owner");
      }
    },
  );
  const { draftId, inverseId } = await updatedDraft(f);
  const requests = f.fake.requests.length;
  armed = true;
  expect(await f.run(inverseId), "UNDO_READBACK_STOPPED_UNKNOWN").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown", reason: "undo_outcome_unknown" },
  });
  expect(sent(f, requests), "UNDO_READBACK_STOPPED_NOT_SENT").toEqual([
    ["get_draft", draftId, false],
    ["update_draft", draftId, false],
  ]);
  expect(inverses(f.db).at(-1)!.state, "UNDO_READBACK_STOPPED_NOT_DONE").toBe("unknown");
});

// ------------------------------------------------------------------ #5756: the disconnect fence holds the owner's undo too

test("a fenced host refuses to start an owner's undo: Google is sent nothing, no line is written, and the inverse is kept (#5756)", async () => {
  const f = fixture();
  const id = await archive(f, [HALL]);
  const requests = f.fake.requests.length,
    lines = f.audits.length;
  await f.host.fence();
  const result = await f.run(id);
  expect(result, "UNDO_FENCED_REFUSES_DISCONNECTED").toMatchObject({
    ok: false,
    inverseId: id,
    error: { code: "unavailable", reason: "disconnected" },
  });
  expect(f.fake.requests.length, "UNDO_FENCED_SENDS_NOTHING").toBe(requests);
  expect(f.audits.length, "UNDO_FENCED_NO_LINE").toBe(lines);
  // The inverse is kept as it was, and not listed while Google is closed (#5974).
  expect(
    inverses(f.db).find((entry) => entry.inverse_id === id)?.state,
    "UNDO_FENCED_KEEPS_INVERSE",
  ).toBe("confirmed");
  expect(
    (await f.list()).inverses.some((entry) => entry.inverseId === id),
    "UNDO_FENCED_LISTS_NO_OFFER",
  ).toBe(false);
});

test("a disconnect while an owner's undo reads its precondition aborts it: nothing more reaches Google, and the inverse is kept (#5756)", async () => {
  const f = fixture();
  const id = await archive(f, [HALL]);
  const requests = f.fake.requests.length;
  let fenced: Promise<void> | undefined;
  // The disconnect arrives as the undo's first precondition read waits for its token, before that read leaves.
  f.onToken(() => {
    fenced = f.host.fence();
  });
  const result = await f.run(id);
  await fenced;
  expect(fenced, "UNDO_FENCE_RAISED").toBeDefined();
  expect(f.fake.requests.length, "UNDO_FENCE_ABORTS_READS_AND_WRITES").toBe(requests);
  expect(result, "UNDO_FENCE_ENDS_UNDO").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "disconnected" },
  });
  // The inverse is kept as it was, and not listed while Google is closed (#5974).
  expect(
    inverses(f.db).find((entry) => entry.inverse_id === id)?.state,
    "UNDO_FENCE_KEEPS_INVERSE",
  ).toBe("confirmed");
  expect(
    (await f.list()).inverses.some((entry) => entry.inverseId === id),
    "UNDO_FENCE_LISTS_NO_OFFER",
  ).toBe(false);
});

test("an owner's undo the fence takes is waited for, and writes no google_call line, even once the purge has run (#5756)", async () => {
  const held = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  let hold = false;
  const f = fixture("allow", undefined, undefined, (state) => ({
    ...state,
    claimInverseUndo: async (...args: Parameters<State["claimInverseUndo"]>) => {
      if (hold) {
        entered.resolve();
        await held.promise;
      }
      return state.claimInverseUndo(...args);
    },
  }));
  const id = await archive(f, [HALL]);
  const requests = f.fake.requests.length,
    lines = f.audits.length;
  hold = true;
  const answer = f.run(id);
  await entered.promise;
  let drained = false;
  const fenced = f.host.fence().then(() => {
    drained = true;
  });
  await Bun.sleep(50);
  expect(drained, "UNDO_FENCE_WAITS_FOR_UNDO").toBe(false);
  // Disconnect purges while the undo still runs.
  f.host.purge();
  held.resolve();
  const result = await answer;
  await fenced;
  expect(result, "UNDO_PURGED_ANSWER").toMatchObject({ ok: false });
  expect(f.audits.length, "UNDO_NO_LINE_AFTER_PURGE").toBe(lines);
  expect(f.fake.requests.length, "UNDO_PURGED_SENDS_NOTHING").toBe(requests);
});

// ------------------------------------------------------------------ #5604 item 20: a fenced undo writes nothing more to its claim

/** A fixture whose claim and undo writes are counted, and whose claim can be held while a test raises the fence. */
function claimWatched() {
  const held = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  const watch = { hold: false, releases: 0, settles: 0 };
  const f = fixture("allow", undefined, undefined, (state) => ({
    ...state,
    claimInverseUndo: async (...args: Parameters<State["claimInverseUndo"]>) => {
      if (watch.hold) {
        entered.resolve();
        await held.promise;
      }
      return state.claimInverseUndo(...args);
    },
    releaseInverseUndo: async (...args: Parameters<State["releaseInverseUndo"]>) => {
      watch.releases++;
      return state.releaseInverseUndo(...args);
    },
    settleInverseUndo: async (...args: Parameters<State["settleInverseUndo"]>) => {
      watch.settles++;
      return state.settleInverseUndo(...args);
    },
  }));
  return { f, watch, held, entered };
}

test("the disconnect waits for an owner's undo its fence takes, so the undo's release of its claim lands before the purge (#5604 item 20)", async () => {
  const { f, watch, held, entered } = claimWatched();
  const id = await archive(f, [HALL]);
  watch.hold = true;
  const answer = f.run(id);
  await entered.promise;
  // The fence's drain is what the disconnect awaits before it purges (`confirm`, `./disconnect.ts`).
  let releasesAtDrain = -1;
  const fenced = f.host.fence().then(() => {
    releasesAtDrain = watch.releases;
  });
  await Bun.sleep(20);
  expect(releasesAtDrain, "UNDO_DRAIN_WAITS_FOR_THE_UNDO_CONTROL").toBe(-1);
  held.resolve();
  expect(await answer, "UNDO_DRAINED_DISCONNECTED").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "disconnected" },
  });
  await fenced;
  expect(releasesAtDrain, "UNDO_RELEASE_LANDS_BEFORE_THE_DRAIN_ENDS").toBe(1);
  expect(
    inverses(f.db).find((row) => row.inverse_id === id)?.state,
    "UNDO_RELEASED_BEFORE_THE_PURGE",
  ).toBe("confirmed");
});

test("an owner's undo still running when the purge began writes no release to its claim, now or on a retry: the purge removes it, and host start would confirm it again (#5604 item 20)", async () => {
  const { f, watch, held, entered } = claimWatched();
  const id = await archive(f, [HALL]);
  const requests = f.fake.requests.length;
  watch.hold = true;
  const answer = f.run(id);
  await entered.promise;
  // Past the drain bound: the disconnect purges while the undo's claim is still on its way; the claim then lands.
  const fenced = f.host.fence();
  f.host.purge();
  held.resolve();
  const result = await answer;
  await fenced;
  expect(result, "PURGED_UNDO_DISCONNECTED").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "disconnected" },
  });
  expect(f.fake.requests.length, "PURGED_UNDO_SENDS_NOTHING").toBe(requests);
  await Bun.sleep(20);
  expect(watch.releases, "PURGED_UNDO_WRITES_NO_RELEASE").toBe(0);
  expect(
    inverses(f.db).find((row) => row.inverse_id === id)?.state,
    "PURGED_UNDO_CLAIM_LEFT_FOR_THE_PURGE",
  ).toBe("undoing");
  // Were the purge to fail, host start settles the claim by itself: it never reached its request, so it is offered again.
  await f.state.settleInterruptedInversesAtHostStart();
  expect(
    inverses(f.db).find((row) => row.inverse_id === id)?.state,
    "PURGED_UNDO_HOST_START_RECOVERS",
  ).toBe("confirmed");
});

test("an owner's undo whose write left and that the purge began behind settles nothing: its claim stays for the purge, and host start would mark it unknown (#5604 item 20)", async () => {
  const { f, watch } = claimWatched();
  const id = await archive(f, [HALL]);
  // The disconnect arrives while Google holds the undo's write: the write has left, and its answer never arrives.
  const writes = f.writes().length;
  f.mailbox.script("update_message_labels", { wait: new Promise<void>(() => {}) });
  const pending = f.run(id);
  await until(() => f.writes().length > writes, "the undo's write");
  const fenced = f.host.fence();
  f.host.purge();
  const result = await pending;
  await fenced;
  expect(f.writes().length, "PURGED_UNDO_WRITE_LEFT_CONTROL").toBe(writes + 1);
  expect(result, "PURGED_UNDO_AFTER_WRITE_ANSWERS").toMatchObject({ ok: false });
  await Bun.sleep(20);
  expect([watch.releases, watch.settles], "PURGED_UNDO_SETTLES_NOTHING").toEqual([0, 0]);
  const row = () => inverses(f.db).find((entry) => entry.inverse_id === id);
  expect(row()?.state, "PURGED_UNDO_DISPATCHED_CLAIM_LEFT_FOR_THE_PURGE").toBe("undoing");
  await f.state.settleInterruptedInversesAtHostStart();
  expect(row()?.state, "PURGED_UNDO_DISPATCHED_HOST_START_UNKNOWN").toBe("unknown");
});

test("an undo's claim, dispatch, release and settlement act on no record that names a key twice: each refuses and leaves it as stored, and host start sets the claimed ones aside (#5599 item 47)", async () => {
  const f = fixture();
  const base = await archive(f, [HALL]);
  const ids = {
    claim: "inv-claim-twice",
    dispatch: "inv-dispatch-twice",
    release: "inv-release-twice",
    settle: "inv-settle-twice",
    sibling: "inv-sibling",
  };
  for (const inverseId of Object.values(ids)) copyInverse(f.db, base, inverseId);
  const record = (inverseId: string) => storedRows(f.db).get(inverseId)!.inverse_json;
  // JSON.parse keeps a key's last value and SQLite's JSON functions its first: one target's labels read two ways.
  const twice = (inverseId: string) =>
    storeRecord(
      f.db,
      inverseId,
      record(inverseId).replace(
        '"add_label_ids":["INBOX"]',
        '"add_label_ids":["INBOX"],"add_label_ids":[]',
      ),
    );
  const callOf = (inverseId: string) => `undo-${inverseId}`;
  const done: GoogleUndoSettlement = {
    outcome: "done",
    restored: [HALL],
    unchanged: [],
    unknown: [],
    partial: false,
  };
  const outcome = (work: Promise<unknown>) =>
    work.then(
      (value) => (value === undefined ? "done" : value),
      () => "refused",
    );
  // Claimed, and dispatching, as each step finds it; the record then made to read two ways.
  for (const inverseId of [ids.dispatch, ids.release, ids.settle, ids.sibling])
    expect(await f.state.claimInverseUndo("ithaca", inverseId, callOf(inverseId))).toBe(true);
  await f.state.markUndoDispatching("ithaca", ids.settle, callOf(ids.settle));
  for (const inverseId of [ids.claim, ids.dispatch, ids.release, ids.settle]) twice(inverseId);
  const before = storedRows(f.db);
  expect(
    [
      await outcome(f.state.claimInverseUndo("ithaca", ids.claim, callOf(ids.claim))),
      await outcome(f.state.markUndoDispatching("ithaca", ids.dispatch, callOf(ids.dispatch))),
      await outcome(f.state.releaseInverseUndo("ithaca", ids.release, callOf(ids.release))),
      await outcome(f.state.settleInverseUndo("ithaca", ids.settle, callOf(ids.settle), done)),
    ],
    "UNDO_TWICE_STEPS_REFUSED",
  ).toEqual([false, "refused", 0, "refused"]);
  const twiceIds = [ids.claim, ids.dispatch, ids.release, ids.settle];
  expect(asStored(storedRows(f.db), twiceIds), "UNDO_TWICE_STEPS_LEAVE_AS_STORED").toEqual(
    asStored(before, twiceIds),
  );
  // A record read one way takes every step.
  await f.state.markUndoDispatching("ithaca", ids.sibling, callOf(ids.sibling));
  await f.state.settleInverseUndo("ithaca", ids.sibling, callOf(ids.sibling), done);
  expect(storedRows(f.db).get(ids.sibling)!.state, "UNDO_TWICE_SIBLING_UNDONE").toBe("undone");
  // The confirmed one is refused unreadable; host start sets the claimed ones aside as undos that may have run.
  expect(
    (await f.list()).inverses.find((item) => item.inverseId === ids.claim)?.undo,
    "UNDO_TWICE_CLAIM_REFUSED_UNREADABLE",
  ).toEqual({ available: false, reason: "record_unreadable" });
  const { log } = await hostStart(f.db);
  const claimed = [ids.dispatch, ids.release, ids.settle];
  expect(asStored(storedRows(f.db), claimed), "UNDO_TWICE_CLAIMED_SET_ASIDE_AS_STORED").toEqual(
    unknownAsStored(before, claimed),
  );
  expect([log[0], ...log.slice(1).sort()], "UNDO_TWICE_CLAIMED_NAMED").toEqual([
    "Google writes: host start settled 3 interrupted Gmail undos as unknown.",
    ...claimed.map(unreadableUndoLine).sort(),
  ]);
});

test("an undo whose settlement fails on its own record logs it once and is not retried, and host start sets it aside; another failure is retried until it lands (#5599 item 52)", async () => {
  // Which inverse's settlement finds its record read two ways, and how many settlements of each the state saw.
  let unreadableOn: string | null = null,
    transientOn: string | null = null;
  const calls = new Map<string, number>();
  let db: Database | undefined;
  const f = fixture("allow", undefined, undefined, (state) => ({
    ...state,
    settleInverseUndo: async (...args: Parameters<State["settleInverseUndo"]>) => {
      const [, inverseId] = args;
      const seen = (calls.get(inverseId) ?? 0) + 1;
      calls.set(inverseId, seen);
      // The record is made to read two ways once the undo has run, as only a bypassed check stores it.
      if (inverseId === unreadableOn && seen === 1) {
        const stored = storedRows(db!).get(inverseId)!.inverse_json;
        storeRecord(
          db!,
          inverseId,
          stored.replace(
            '"add_label_ids":["INBOX"]',
            '"add_label_ids":["INBOX"],"add_label_ids":[]',
          ),
        );
      }
      // Any other failure: the settlement and its first unknown marking fail, and the retry lands.
      if (inverseId === transientOn && seen <= 2) throw new Error("database is locked");
      return state.settleInverseUndo(...args);
    },
  }));
  db = f.db;
  const unreadable = await archive(f, [HALL]);
  const transient = await archive(f, [LOOM]);
  unreadableOn = unreadable;
  transientOn = transient;
  expect(
    [(await f.run(unreadable)).ok, (await f.run(transient)).ok],
    "UNDO_SETTLEMENT_FAILED_SETUP",
  ).toEqual([false, false]);
  // The other failure's retry lands after its first backoff; the record's failure, met first, would retry before it.
  const landed = await until(() => storedRows(f.db).get(transient)?.state === "unknown").then(
    () => true,
    () => false,
  );
  await new Promise((settle) => setTimeout(settle, 50));
  expect(
    [landed, storedRows(f.db).get(transient)?.state, calls.get(transient)],
    "UNDO_OTHER_FAILURE_RETRIED",
  ).toEqual([true, "unknown", 3]);
  expect(calls.get(unreadable), "UNDO_RECORD_FAILURE_NOT_RETRIED").toBe(2);
  expect(
    f.reports.filter((line) => line.startsWith("Google undo unknown marking failed")),
    "UNDO_RECORD_FAILURE_LOGGED_ONCE",
  ).toEqual([
    "Google undo unknown marking failed: its record is unreadable, so it is not retried; host start sets it aside.",
    "Google undo unknown marking failed: Error",
  ]);
  // Host start sets the unreadable one aside as an undo that may have run, its record as stored.
  const before = storedRows(f.db);
  const { log } = await hostStart(f.db);
  expect(
    [asStored(storedRows(f.db), [unreadable]), log.slice(1)],
    "UNDO_RECORD_FAILURE_SET_ASIDE",
  ).toEqual([unknownAsStored(before, [unreadable]), [unreadableUndoLine(unreadable)]]);
});

// ------------------------------------------------------------------ a draft's undo honours its send lock (#5604 item 63)

/**
 * Another host on the same database whose lease is live (#5604 item 63): `take` opens its send card on a draft, as its
 * own write path would, at the moment a test chooses.
 */
async function otherHost(f: Fixture) {
  f.db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('aeaea',1,1)").run();
  await createGoogleHostLease(f.db, "aeaea-epoch").acquire(Date.now());
  return {
    take: (draftId: string) => {
      const now = Date.now();
      f.db
        .query(`INSERT INTO google_send_locks (session_id,card_id,turn_id,principal_id,brain_id,account,draft_id,host_epoch,
          created_at,expires_at) VALUES ('aeaea','card-aeaea','turn-aeaea','odysseus','brain',?,?,'aeaea-epoch',?,?)`)
        .run(ACCOUNT, draftId, now, now + 60 * 60_000);
    },
  };
}
const UNDO_DRAFT_LOCKED = { code: "draft_locked", reason: "draft_locked" };
/** What a refused draft undo leaves: no write sent, the draft as its update left it, and the undo offered again. */
const undoUntouched = async (f: Fixture, draftId: string, inverseId: string, writes: number) => [
  f.writes().length - writes,
  f.mailbox.drafts.get(draftId)!.plaintextBody,
  inverses(f.db).find((row) => row.inverse_id === inverseId)!.state,
  (await f.list()).inverses.find((entry) => entry.inverseId === inverseId)!.undo,
];
const UNDO_UNTOUCHED = [
  0,
  "The ship sails at dawn.",
  "confirmed",
  { available: true, reason: null },
];

test("a draft update's undo refuses draft_locked while this host's send card holds the draft, writes nothing, and runs once the card ends (#5604 item 63)", async () => {
  const f = fixture();
  const { draftId, inverseId } = await updatedDraft(f);
  let decide: (answer: PermissionDecision) => void = () => {};
  f.answer(() => new Promise<PermissionDecision>((resolve) => (decide = resolve)) as never);
  const sending = f.call({ tool: "brain_google_gmail_send", input: { draft_id: draftId } });
  await until(() => f.cards.length === 1, "the send card");
  const writes = f.writes().length;
  expect(await f.run(inverseId), "UNDO_HELD_BY_THIS_HOSTS_SEND_CARD").toMatchObject({
    ok: false,
    inverseId,
    error: UNDO_DRAFT_LOCKED,
  });
  expect(
    await undoUntouched(f, draftId, inverseId, writes),
    "UNDO_HELD_BY_SEND_CARD_NOTHING_WRITTEN",
  ).toEqual(UNDO_UNTOUCHED);
  decide({ behavior: "deny", message: "Not to Penelope yet" });
  expect(await sending, "UNDO_HOLDING_SEND_DECLINED").toMatchObject({ ok: false });
  expect(await f.run(inverseId), "UNDO_RUNS_ONCE_THE_CARD_ENDED").toMatchObject({
    ok: true,
    restored: [draftId],
  });
  expect(f.mailbox.drafts.get(draftId)!.plaintextBody).toBe("The ship is ready.");
});

test("a draft update's undo whose earlier checks passed refuses at its dispatch once another running host's send card took the draft (#5604 item 63)", async () => {
  let onCall: (name: string) => void = () => {};
  const f = fixture(
    "allow",
    (policy) => policy,
    (name) => onCall(name),
  );
  const { draftId, inverseId } = await updatedDraft(f);
  const aeaea = await otherHost(f);
  // The other host takes the draft while the undo reads its precondition, after every check before it.
  let taken = false;
  onCall = (name) => {
    if (name !== "get_draft" || taken) return;
    taken = true;
    aeaea.take(draftId);
  };
  const writes = f.writes().length;
  expect(await f.run(inverseId), "UNDO_REFUSED_AT_DISPATCH_BY_OTHER_HOST").toMatchObject({
    ok: false,
    error: UNDO_DRAFT_LOCKED,
  });
  expect(taken, "OTHER_HOST_TOOK_DRAFT_DURING_UNDO_READ").toBe(true);
  expect(
    await undoUntouched(f, draftId, inverseId, writes),
    "UNDO_AT_DISPATCH_NOTHING_WRITTEN",
  ).toEqual(UNDO_UNTOUCHED);
});

test("a draft update's undo whose send lock cannot be read at its dispatch refuses state_unavailable and writes nothing (#5604 item 63)", async () => {
  let onCall: (name: string) => void = () => {};
  const f = fixture(
    "allow",
    (policy) => policy,
    (name) => onCall(name),
  );
  const { draftId, inverseId } = await updatedDraft(f);
  let failed = false;
  onCall = (name) => {
    if (name !== "get_draft" || failed) return;
    failed = true;
    f.db.exec("ALTER TABLE google_send_locks RENAME TO google_send_locks_away");
  };
  const writes = f.writes().length;
  expect(await f.run(inverseId), "UNDO_UNREADABLE_LOCK_REFUSED").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "state_unavailable" },
  });
  expect(failed, "LOCK_STORE_FAILED_DURING_UNDO_READ").toBe(true);
  expect(
    await undoUntouched(f, draftId, inverseId, writes),
    "UNDO_UNREADABLE_LOCK_NOTHING_WRITTEN",
  ).toEqual(UNDO_UNTOUCHED);
  // The refusal is this undo's alone (#5604 item 73): once the store reads again, the undo offered again runs.
  f.db.exec("ALTER TABLE google_send_locks_away RENAME TO google_send_locks");
  expect(await f.run(inverseId), "UNDO_UNREADABLE_LOCK_RECOVERS_ON_RETRY").toMatchObject({
    ok: true,
    restored: [draftId],
  });
  expect(f.mailbox.drafts.get(draftId)!.plaintextBody, "UNDO_RETRY_RESTORED_THE_DRAFT").toBe(
    "The ship is ready.",
  );
});

test("a draft update's undo withholds its confirmation answer once another running host's send card took the draft after Google asked (#5604 item 63)", async () => {
  let armed = false;
  const f: Fixture = fixture(
    "allow",
    (policy) => policy,
    (name) => {
      // Google asks to confirm the undo's write; the other host takes the draft as the answer's token is issued.
      if (armed && name === "update_draft") {
        armed = false;
        f.onToken(() => aeaea.take(draftId));
      }
    },
  );
  const { draftId, inverseId } = await updatedDraft(f);
  const aeaea = await otherHost(f);
  f.mailbox.script(`update_draft ${draftId}`, { result: prompt() });
  const requests = f.fake.requests.length,
    audits = f.audits.length;
  armed = true;
  expect(await f.run(inverseId), "UNDO_ANSWER_HELD_BY_OTHER_HOST").toMatchObject({
    ok: false,
    error: UNDO_DRAFT_LOCKED,
  });
  expect(
    sent(f, requests).filter(([, , answer]) => answer),
    "UNDO_ANSWER_HELD_NOT_SENT",
  ).toEqual([]);
  expect(f.mailbox.drafts.get(draftId)!.plaintextBody, "UNDO_ANSWER_HELD_DRAFT_KEPT").toBe(
    "The ship sails at dawn.",
  );
  expect(
    f.audits.slice(audits).map((audit) => audit.confirmations),
    "UNDO_ANSWER_HELD_AUDITED",
  ).toEqual([
    [
      {
        tool: "update_draft",
        choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
        answeredBy: "undo",
        choice: null,
        reason: "draft_locked",
        withheld: true,
      },
    ],
  ]);
  expect(inverses(f.db).at(-1)!.state, "UNDO_ANSWER_HELD_STAYS_OFFERED").toBe("confirmed");
});

test("a draft update's undo declines Google's confirmation once another running host's send card took the draft while its write was on its way, and sends no answer (#5604 item 73)", async () => {
  let armed = false;
  const f: Fixture = fixture(
    "allow",
    (policy) => policy,
    (name) => {
      // The undo's write passed its dispatch check and left; the other host takes the draft before Google asks.
      if (armed && name === "update_draft") {
        armed = false;
        aeaea.take(draftId);
      }
    },
  );
  const { draftId, inverseId } = await updatedDraft(f);
  const aeaea = await otherHost(f);
  f.mailbox.script(`update_draft ${draftId}`, { result: prompt() });
  const requests = f.fake.requests.length,
    audits = f.audits.length;
  armed = true;
  expect(await f.run(inverseId), "UNDO_CONFIRMATION_HELD_BY_OTHER_HOST").toMatchObject({
    ok: false,
    error: UNDO_DRAFT_LOCKED,
  });
  expect(
    sent(f, requests).filter(([, , answer]) => answer),
    "UNDO_CONFIRMATION_HELD_NO_ANSWER_SENT",
  ).toEqual([]);
  // Declined as Google asked, never decided: the check that refuses is the confirmation's own, not the answer's.
  expect(
    f.audits.slice(audits).map((audit) => audit.confirmations),
    "UNDO_CONFIRMATION_DECLINED_AS_ASKED",
  ).toEqual([
    [
      {
        tool: "update_draft",
        choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
        answeredBy: "none",
        choice: null,
        reason: "draft_locked",
      },
    ],
  ]);
  expect(
    [f.mailbox.drafts.get(draftId)!.plaintextBody, inverses(f.db).at(-1)!.state],
    "UNDO_CONFIRMATION_HELD_STAYS_OFFERED",
  ).toEqual(["The ship sails at dawn.", "confirmed"]);
});

test("a draft create's undo under another card's send lock still refuses draft_cannot_be_deleted before any read: it has no dispatch to hold (#5604 item 63)", async () => {
  const f = fixture();
  const { draftId, inverseId, createInverse } = await updatedDraft(f);
  const aeaea = await otherHost(f);
  aeaea.take(draftId);
  const before = f.fake.requests.length;
  expect(await f.run(createInverse), "UNDO_DRAFT_CREATE_UNDER_LOCK").toMatchObject({
    ok: false,
    error: { reason: "draft_cannot_be_deleted" },
  });
  expect(f.fake.requests.length, "UNDO_DRAFT_CREATE_UNDER_LOCK_SENDS_NOTHING").toBe(before);
  // The same lock holds the draft update's undo (#5604 item 73): the create's refusal is its own, not a missing lock check.
  expect(await f.run(inverseId), "UNDO_DRAFT_UPDATE_UNDER_THE_SAME_LOCK").toMatchObject({
    ok: false,
    error: UNDO_DRAFT_LOCKED,
  });
});

/**
 * The undo's settlement retries on a logical clock (#5599 item 56): the first timer of a second or more registered
 * after a failed attempt is the retry it schedules, and is held (`fire` runs it, at its own due time); every other
 * timer runs natively. Restores the complete descriptors.
 */
function retryClock() {
  const descriptors = (["setTimeout", "clearTimeout"] as const).map((name) =>
    Object.getOwnPropertyDescriptor(globalThis, name)!,
  );
  const nativeSet = globalThis.setTimeout,
    nativeClear = globalThis.clearTimeout;
  type Held = { due: number; delay: number; fn: () => void; unref(): Held };
  const held = new Set<Held>();
  let now = 0,
    armed = false;
  Object.defineProperty(globalThis, "setTimeout", {
    ...descriptors[0],
    value: ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      // A retry waits a second or more; a shorter timer (the test's own polling) runs natively.
      if (!armed || (delay ?? 0) < 1_000) return nativeSet(fn, delay, ...args);
      armed = false;
      const timer: Held = {
        due: now + (delay ?? 0),
        delay: delay ?? 0,
        fn: () => fn(...args),
        unref: () => timer,
      };
      held.add(timer);
      return timer as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    ...descriptors[1],
    value: ((handle: unknown) => {
      if (!held.delete(handle as Held)) nativeClear(handle as ReturnType<typeof setTimeout>);
    }) as typeof clearTimeout,
  });
  return {
    get now() {
      return now;
    },
    /** The next timer registered is the retry a failed attempt schedules. */
    arm() {
      armed = true;
    },
    next: () => [...held].sort((a, b) => a.due - b.due)[0],
    fire(timer: Held) {
      held.delete(timer);
      now = timer.due;
      timer.fn();
    },
    restore() {
      Object.defineProperty(globalThis, "setTimeout", descriptors[0]);
      Object.defineProperty(globalThis, "clearTimeout", descriptors[1]);
    },
  };
}

test("an undo settlement that keeps failing for another reason is retried on a backoff that doubles to its 30-second cap until it lands, on a controlled clock (#5599 item 56)", async () => {
  let failingOn: string | null = null;
  // When each settlement of the failing inverse ran, on the logical clock.
  const attempts: number[] = [];
  let clock: ReturnType<typeof retryClock> | undefined;
  const f = fixture("allow", undefined, undefined, (state) => ({
    ...state,
    settleInverseUndo: async (...args: Parameters<State["settleInverseUndo"]>) => {
      if (args[1] !== failingOn) return state.settleInverseUndo(...args);
      attempts.push(clock!.now);
      // The settlement and its first six unknown markings fail; the seventh marking, past the cap, lands.
      if (attempts.length <= 7) {
        clock!.arm();
        throw new Error("database is locked");
      }
      return state.settleInverseUndo(...args);
    },
  }));
  const inverseId = await archive(f, [LOOM]);
  failingOn = inverseId;
  clock = retryClock();
  try {
    expect((await f.run(inverseId)).ok, "UNDO_RETRY_SETUP").toBe(false);
    const landed = () => storedRows(f.db).get(inverseId)?.state === "unknown";
    // Each retry runs at its due time; a failing one schedules the next before the wait ends.
    for (let timer = clock.next(); timer; timer = clock.next()) {
      const ran = attempts.length;
      clock.fire(timer);
      const settled = await until(
        () => attempts.length > ran && (clock!.next() !== undefined || landed()),
        "the retry's attempt",
        2_000,
      ).then(
        () => true,
        () => false,
      );
      if (!settled) break;
    }
    expect(attempts, "UNDO_RETRY_BACKOFF_CAPPED").toEqual([
      0, 0, 1_000, 3_000, 7_000, 15_000, 31_000, 61_000,
    ]);
    // Landed, nothing left to retry, and each failed marking logged once.
    expect(
      [
        landed(),
        clock.next() === undefined,
        f.reports.filter((line) => line.startsWith("Google undo unknown marking failed")),
      ],
      "UNDO_RETRY_LANDS_AFTER_CAP",
    ).toEqual([true, true, Array(6).fill("Google undo unknown marking failed: Error")]);
  } finally {
    clock.restore();
  }
});

test("closing the host cancels an undo settlement retry the engine had pending: nothing runs after the close, on a controlled clock (#5599 item 57)", async () => {
  let failingOn: string | null = null;
  // When each settlement of the failing inverse ran, on the logical clock.
  const attempts: number[] = [];
  let clock: ReturnType<typeof retryClock> | undefined;
  const f = fixture("allow", undefined, undefined, (state) => ({
    ...state,
    settleInverseUndo: async (...args: Parameters<State["settleInverseUndo"]>) => {
      if (args[1] !== failingOn) return state.settleInverseUndo(...args);
      attempts.push(clock!.now);
      clock!.arm();
      throw new Error("database is locked");
    },
  }));
  const inverseId = await archive(f, [LOOM]);
  failingOn = inverseId;
  clock = retryClock();
  try {
    expect((await f.run(inverseId)).ok, "UNDO_CLOSE_RETRY_SETUP").toBe(false);
    // The settlement and its first unknown marking failed; the marking's retry waits its second.
    expect([attempts, clock.next()?.delay], "PROBE_UNDO_RETRY_PENDING_BEFORE_CLOSE").toEqual([
      [0, 0],
      1_000,
    ]);
    f.host.close?.();
    // What a retry the close left behind would do: run at its due time.
    const left = clock.next();
    if (left) {
      clock.fire(left);
      await until(() => attempts.length > 2, "the retry the close left", 2_000).catch(() => {});
    }
    expect([left === undefined, attempts], "UNDO_CLOSE_CANCELS_PENDING_RETRY").toEqual([
      true,
      [0, 0],
    ]);
  } finally {
    clock.restore();
  }
});

test("closing the host while an undo settlement retry is running schedules no retry after it: the attempt fails after the close and nothing runs again, on a controlled clock (#5599 item 59)", async () => {
  let failingOn: string | null = null;
  // When each settlement of the failing inverse ran, on the logical clock.
  const attempts: number[] = [];
  let clock: ReturnType<typeof retryClock> | undefined;
  // Holds the retry's attempt in flight until the test lets it fail.
  const inFlight = Promise.withResolvers<void>();
  const f = fixture("allow", undefined, undefined, (state) => ({
    ...state,
    settleInverseUndo: async (...args: Parameters<State["settleInverseUndo"]>) => {
      if (args[1] !== failingOn) return state.settleInverseUndo(...args);
      attempts.push(clock!.now);
      if (attempts.length === 3) await inFlight.promise;
      clock!.arm();
      throw new Error("database is locked");
    },
  }));
  const inverseId = await archive(f, [LOOM]);
  failingOn = inverseId;
  clock = retryClock();
  const failures = () =>
    f.reports.filter((line) => line.startsWith("Google undo unknown marking failed")).length;
  try {
    expect((await f.run(inverseId)).ok, "UNDO_CLOSE_IN_FLIGHT_SETUP").toBe(false);
    // The settlement and its first unknown marking failed; the marking's retry runs at its due time and waits there.
    const pending = clock.next();
    expect([attempts, pending?.delay], "PROBE_UNDO_RETRY_PENDING_BEFORE_IN_FLIGHT").toEqual([
      [0, 0],
      1_000,
    ]);
    clock.fire(pending!);
    await until(() => attempts.length === 3, "the retry's attempt", 2_000);
    expect(
      [attempts, clock.next() === undefined, failures()],
      "PROBE_UNDO_RETRY_IN_FLIGHT_AT_CLOSE",
    ).toEqual([[0, 0, 1_000], true, 1]);
    f.host.close?.();
    inFlight.resolve();
    // The attempt fails after the close: its failure is logged where a retry would be scheduled.
    await until(() => failures() === 2, "the in-flight attempt's failure", 2_000);
    // What a retry scheduled after the close would do: run at its due time.
    const left = clock.next();
    if (left) {
      clock.fire(left);
      await until(() => attempts.length > 3, "the retry scheduled after the close", 2_000).catch(
        () => {},
      );
    }
    expect([left === undefined, attempts], "UNDO_CLOSE_SCHEDULES_NO_RETRY_AFTER_ATTEMPT").toEqual([
      true,
      [0, 0, 1_000],
    ]);
  } finally {
    inFlight.resolve();
    clock.restore();
  }
});

describe("a draft update's undo reserves its draft against every host's send cards until its request settles (#5604 item 72)", () => {
  /**
   * A send card another running host opens on `draftId`, through its own state, as its write path takes the lock. This
   * fixture's own state names no host, so its reservation holds until it expires, as a running host's does.
   */
  const aeaeaCard = (draftId: string, cardId = "card-aeaea") => {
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
  const reservations = (f: Fixture) =>
    f.db.query("SELECT COUNT(*) AS n FROM google_draft_mutations").get();

  test("another running host's send card opened while the undo's request is on its way refuses, and takes the draft once the undo settled", async () => {
    let onCall: (name: string) => void = () => {};
    const f = fixture(
      "allow",
      (policy) => policy,
      (name) => onCall(name),
    );
    const { draftId, inverseId } = await updatedDraft(f);
    await otherHost(f);
    const aeaea = createGoogleStateWrites(f.db, undefined, "aeaea-epoch");
    // The other host's card opens as the undo's request reaches Google: after the undo's last lock check.
    let attempt: Promise<"acquired" | "draft_locked"> | undefined;
    onCall = (name) => {
      if (name !== "update_draft" || attempt) return;
      attempt = aeaea.acquireSendLock(aeaeaCard(draftId));
    };
    expect(await f.run(inverseId), "UNDO_WENT").toMatchObject({ ok: true, restored: [draftId] });
    expect(attempt, "OTHER_HOST_CARD_OPENED_DURING_THE_UNDO").toBeDefined();
    expect(await attempt, "UNDO_HOLDS_OFF_OTHER_HOST_CARD").toBe("draft_locked");
    expect(reservations(f), "UNDO_RESERVATION_ENDED").toEqual({ n: 0 });
    expect(await aeaea.acquireSendLock(aeaeaCard(draftId)), "OTHER_HOST_CARD_AFTER_UNDO").toBe(
      "acquired",
    );
    expect(f.mailbox.drafts.get(draftId)!.plaintextBody, "UNDO_RESTORED_ITS_DRAFT").toBe(
      "The ship is ready.",
    );
  });

  test("an undo whose reservation cannot be written refuses state_unavailable, writes nothing, stays offered, and runs when asked again", async () => {
    let failing = false;
    const f = fixture(
      "allow",
      (policy) => policy,
      undefined,
      (state) => ({
        ...state,
        reserveDraftMutation: (...args: Parameters<typeof state.reserveDraftMutation>) =>
          failing
            ? Promise.reject(new Error("The draft reservation store is unavailable."))
            : state.reserveDraftMutation(...args),
      }),
    );
    const { draftId, inverseId } = await updatedDraft(f);
    failing = true;
    const writes = f.writes().length;
    expect(await f.run(inverseId), "UNDO_RESERVATION_UNWRITABLE_REFUSED").toMatchObject({
      ok: false,
      inverseId,
      error: { code: "unavailable", reason: "state_unavailable" },
    });
    expect(
      [...(await undoUntouched(f, draftId, inverseId, writes)), reservations(f)],
      "UNDO_RESERVATION_UNWRITABLE_NOTHING_WRITTEN",
    ).toEqual([...UNDO_UNTOUCHED, { n: 0 }]);
    failing = false;
    expect(await f.run(inverseId), "UNDO_AFTER_RESERVATION_RECOVERED").toMatchObject({
      ok: true,
      restored: [draftId],
    });
  });

  test("an undo whose reservation found another running host's send card refuses draft_locked and stays offered, even once that card ended before its request", async () => {
    let aeaea: ReturnType<typeof createGoogleStateWrites> | undefined;
    // The other host's card holds the draft as the undo reserves it, and ends right after.
    const f = fixture(
      "allow",
      (policy) => policy,
      undefined,
      (state) => ({
        ...state,
        reserveDraftMutation: async (...args: Parameters<typeof state.reserveDraftMutation>) => {
          if (!aeaea) return state.reserveDraftMutation(...args);
          await aeaea.acquireSendLock(aeaeaCard(args[3]));
          try {
            return await state.reserveDraftMutation(...args);
          } finally {
            await aeaea.releaseSendLock("aeaea", "card-aeaea");
          }
        },
      }),
    );
    const { draftId, inverseId } = await updatedDraft(f);
    await otherHost(f);
    aeaea = createGoogleStateWrites(f.db, undefined, "aeaea-epoch");
    const writes = f.writes().length;
    expect(await f.run(inverseId), "UNDO_RESERVATION_REFUSED_BY_CARD").toMatchObject({
      ok: false,
      inverseId,
      error: UNDO_DRAFT_LOCKED,
    });
    expect(
      [...(await undoUntouched(f, draftId, inverseId, writes)), reservations(f)],
      "UNDO_RESERVATION_REFUSED_NOTHING_WRITTEN",
    ).toEqual([...UNDO_UNTOUCHED, { n: 0 }]);
  });
});

// ------------------------------------------------------------------ the reads the owner's Undo answered, shown to the owner (#5774)

/** One read the owner's Undo answered, as the answer and the listing carry it: Allow once sent. */
const allowedRead = (
  tool: GoogleUndoAnsweredRead["tool"],
  target: string,
): GoogleUndoAnsweredRead => ({
  tool,
  target,
  answer: "allowed_once",
  reason: null,
});

/** The listing as the journal reads it later, through the owner's route: nothing in memory joins it. */
async function listedOverHttp(f: Fixture) {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("principal", { id: "odysseus", kind: "owner" } as never);
    await next();
  });
  app.route(
    "/api",
    createGoogleUndoRoutes({
      undo: () => f.host.undo,
      authorized: () => true,
      owns: () => true,
    }),
  );
  return (await (await app.request("/api/sessions/ithaca/google/inverses")).json()) as Awaited<
    ReturnType<Fixture["list"]>
  >;
}

test("an undo's answer names each read its Undo answered: the tool, the target, the answer and why, on success and on refusal (#5774)", async () => {
  // Allowed once and sent: each precondition read of its own targets, and a target's thread while labels are hidden.
  const f = fixture("allow", hiding);
  const id = await archive(f, [HALL, LOOM]);
  for (const key of [
    `get_message ${HALL}`,
    `get_message ${LOOM}`,
    `get_thread ${HALL}`,
    `get_thread ${LOOM}`,
  ])
    f.mailbox.script(key, { result: prompt() });
  expect(await f.run(id), "UNDO_ANSWER_READS_OK").toEqual({
    ok: true,
    inverseId: id,
    operation: "gmail.modify",
    restored: [HALL, LOOM],
    reads: [
      allowedRead("get_message", HALL),
      allowedRead("get_thread", HALL),
      allowedRead("get_message", LOOM),
      allowedRead("get_thread", LOOM),
    ],
  });
  // Declined: Google offered no Allow once, so the Undo answered nothing and the undo refused, writing nothing.
  const g = fixture();
  const declined = await archive(g, [HALL]);
  g.mailbox.script(`get_message ${HALL}`, { result: prompt(["ALLOW_TOOL_ALWAYS", "DENY_ONCE"]) });
  const refused = await g.run(declined);
  expect(refused, "UNDO_ANSWER_READS_REFUSED").toMatchObject({
    ok: false,
    inverseId: declined,
    reads: [
      { tool: "get_message", target: HALL, answer: "declined", reason: "allow_once_not_offered" },
    ],
  });
  expect((refused as { reads: unknown[] }).reads, "UNDO_ANSWER_READS_REFUSED_ONLY_IDS").toEqual([
    { tool: "get_message", target: HALL, answer: "declined", reason: "allow_once_not_offered" },
  ]);
  // Withheld: Allow once was chosen, and the undo's authority ended before it left.
  for (const [name, stop, error] of STOPS) {
    let armed = false;
    const h = fixture(
      "allow",
      (policy) => policy,
      (call) => {
        if (armed && call === "get_message") {
          armed = false;
          h.onToken(() => stop(h));
        }
      },
    );
    const stopped = await archive(h, [HALL, LOOM]);
    h.mailbox.script(`get_message ${HALL}`, { result: prompt() });
    armed = true;
    expect(await h.run(stopped), `UNDO_ANSWER_READS_WITHHELD ${name}`).toMatchObject({
      ok: false,
      error,
      reads: [
        {
          tool: "get_message",
          target: HALL,
          answer: "allowed_once",
          reason: error.reason,
          withheld: true,
        },
      ],
    });
  }
  // An undo Google asked nothing of answers with no reads at all.
  const n = fixture();
  const quiet = await archive(n, [HALL]);
  const ran = await n.run(quiet);
  expect([ran.ok, "reads" in ran], "UNDO_ANSWER_NO_READS").toEqual([true, false]);
  expect("reads" in (await n.list()).inverses[0]!, "UNDO_LISTING_NO_READS").toBe(false);
});

test("the used inverse keeps the reads its Undo answered, and the listing returns them after a reload, an unknown change's too (#5774)", async () => {
  // A draft update's undo: its precondition read and its read-back of its own draft, each allowed once.
  let readBack = "";
  const f = fixture(
    "allow",
    (policy) => policy,
    (name) => {
      if (readBack && name === "update_draft") f.mailbox.script(readBack, { result: prompt() });
    },
  );
  const { draftId, inverseId } = await updatedDraft(f);
  readBack = `get_draft ${draftId}`;
  f.mailbox.script(readBack, { result: prompt() });
  const reads = [allowedRead("get_draft", draftId), allowedRead("get_draft", draftId)];
  expect(await f.run(inverseId), "UNDO_ANSWER_READS_DRAFT").toMatchObject({ ok: true, reads });
  const row = inverses(f.db).at(-1)!;
  expect([row.state, row.inverse.undo.reads], "UNDO_RECORD_KEEPS_READS").toEqual(["undone", reads]);
  const listed = await listedOverHttp(f);
  expect(
    listed.inverses.find((entry) => entry.inverseId === inverseId),
    "UNDO_LISTING_READS_USED",
  ).toMatchObject({ undo: { available: false, reason: "undone" }, reads });
  expect(
    listed.inverses
      .filter((entry) => entry.inverseId !== inverseId)
      .map((entry) => "reads" in entry),
    "UNDO_LISTING_READS_ONLY_ITS_OWN",
  ).toEqual([false]);
  // An undo whose request may have run: its unknown change, and its entry, keep the reads its Undo answered.
  const g = fixture();
  const id = await archive(g, [HALL, LOOM]);
  for (const message of [HALL, LOOM])
    g.mailbox.script(`get_message ${message}`, { result: prompt() });
  g.mailbox.script(`update_message_labels ${LOOM}`, { result: { isError: true } });
  const unknownReads = [allowedRead("get_message", HALL), allowedRead("get_message", LOOM)];
  expect(await g.run(id), "UNDO_ANSWER_READS_UNKNOWN").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown" },
    reads: unknownReads,
  });
  const later = await listedOverHttp(g);
  expect(later.unknown.changes, "UNDO_LISTING_READS_UNKNOWN").toMatchObject([
    { inverseId: id, cause: "undo", reads: unknownReads },
  ]);
  expect(later.inverses[0], "UNDO_LISTING_READS_UNKNOWN_ENTRY").toMatchObject({
    inverseId: id,
    undo: { reason: "undo_outcome_unknown" },
    reads: unknownReads,
  });
  // An undo refused before it could have run gives its inverse back as it was: the answer named its reads, the
  // listing keeps none.
  const h = fixture();
  const offered = await archive(h, [HALL]);
  h.mailbox.script(`get_message ${HALL}`, { result: prompt(["ALLOW_TOOL_ALWAYS", "DENY_ONCE"]) });
  expect(await h.run(offered), "UNDO_RELEASED_ANSWER_READS").toMatchObject({
    ok: false,
    reads: [{ tool: "get_message", target: HALL, answer: "declined" }],
  });
  const released = (await listedOverHttp(h)).inverses[0]!;
  expect([released.undo, "reads" in released], "UNDO_LISTING_RELEASED_NO_READS").toEqual([
    { available: true, reason: null },
    false,
  ]);
});

test("calendar journal contains an unreadable operation without blocking recovery or listing", async () => {
  const f = fixture();
  const good = await archive(f, [HALL]);
  for (const id of ["bad-write", "bad-undo", "sibling"]) copyInverse(f.db, good, id);
  f.db
    .query(
      "UPDATE google_inverses SET state='prepared' WHERE inverse_id IN ('bad-write','sibling')",
    )
    .run();
  expect(await f.state.claimInverseUndo("ithaca", "bad-undo", "restore")).toBe(true);
  f.db
    .query(
      "UPDATE google_inverses SET operation=x'00ff' WHERE inverse_id IN ('bad-write','bad-undo')",
    )
    .run();
  const startup = await hostStart(f.db);
  expect(startup.ready, "CALENDAR_BLOB_RECOVERY").toBe(true);
  const list = await f.list();
  expect(list.inverses.find((row) => row.inverseId === good)?.undo.available).toBe(true);
  expect(list.unknown.changes.map((c) => c.inverseId).sort()).toEqual([
    "bad-undo",
    "bad-write",
    "sibling",
  ]);
  for (const id of ["bad-write", "bad-undo"]) {
    const row = list.unknown.changes.find((c) => c.inverseId === id);
    expect(row).toMatchObject({
      operation: "unknown",
      count: 1,
      setAside: {
        reason: id === "bad-write" ? "write_record_unreadable" : "undo_record_unreadable",
      },
    });
    expect(storedRows(f.db).get(id)?.state).toBe("unknown");
  }
});
test("calendar journal lists a non-text operation without exposing its bytes or offering undo", async () => {
  const f = fixture();
  const id = await archive(f, [HALL]);
  f.db.query("UPDATE google_inverses SET operation=x'00ff'").run();
  expect((await f.list()).inverses, "CALENDAR_BLOB_LISTING").toMatchObject([
    { operation: "unknown", undo: { available: false, reason: "record_unreadable" } },
  ]);
  expect(await f.run(id)).toMatchObject({ ok: false, error: { reason: "record_unreadable" } });
});

function calendarPrecondition(create: boolean) {
  return {
    binding: "c".repeat(64),
    target: calendarTargetDigest(ACCOUNT, "primary", create ? null : "raft"),
    returnedTarget: calendarTargetDigest(ACCOUNT, "primary", "raft"),
    snapshot: create ? null : "d".repeat(64),
  };
}

for (const create of [false, true]) {
  test(`calendar journal retains a conflicting ${create ? "creation" : "cancellation"} digest after expiry`, async () => {
    const f = fixture();
    const id = await archive(f, [HALL]);
    const operation = create ? "calendar.event.create" : "calendar.event.delete";
    const pre = calendarPrecondition(create);
    const record = {
      kind: "calendar.receipt",
      operation,
      calendar: "primary",
      eventId: create ? null : "raft",
      binding: pre.binding,
      result: {
        id: "raft",
        fingerprint: "a".repeat(64),
        calendarSelfAttendee: false,
        calendarNamedZone: false,
      },
    };
    const other = calendarTargetDigest(ACCOUNT, "primary", "loom");
    const damaged = [
      { ...pre, returnedTarget: other },
      { ...pre, target: other },
      { ...pre, target: other, returnedTarget: other },
      { ...pre, binding: "0".repeat(64) },
      { ...pre, snapshot: create ? "d".repeat(64) : null },
    ];
    f.db
      .query(
        "UPDATE google_inverses SET operation=?, state='confirmed',inverse_json=?, precondition_json=?,snapshot=?",
      )
      .run(operation, JSON.stringify(record), JSON.stringify(pre), new Uint8Array([1]));
    for (const [i, value] of damaged.entries()) {
      copyInverse(f.db, id, "bad-" + i);
      f.db
        .query("UPDATE google_inverses SET precondition_json=? WHERE inverse_id=?")
        .run(JSON.stringify(value), "bad-" + i);
    }
    const reader = createGoogleInverseReader(f.db);
    const blocked = () =>
      reader.calendarChanged("brain", ACCOUNT, "primary", "loom", "e".repeat(64));
    expect(blocked()).toBe(true);
    expect((await f.list()).unknown.changes, "CALENDAR_DIGEST_WARNING").toHaveLength(
      damaged.length,
    );
    expect(reader.rows("ithaca", "brain", 1).unknown).toHaveLength(damaged.length);
    expect(reader.row("ithaca", "brain", "bad-0")?.state).toBe("unknown");
    expect(await f.state.inverseState("ithaca", "bad-0", record.result)).toBe("unknown");
    expect(await f.state.claimInverseUndo("ithaca", "bad-0", "retry")).toBe(false);
    age(f.db);
    expect(await f.state.pruneExpiredInverses(Date.now()), "CALENDAR_DIGEST_EXPIRY").toBe(1);
    expect(blocked(), "CALENDAR_DIGEST_STILL_BLOCKS").toBe(true);
    expect(storedRows(f.db).has(id)).toBe(false);
    expect([...storedRows(f.db).values()].every((row) => row.snapshot === null)).toBe(true);
    expect((await f.list()).unknown.changes).toHaveLength(damaged.length);
  });
}

test("calendar journal and expiry preserve a cancellation with an ambiguous target", async () => {
  const f = fixture();
  const id = await archive(f, [HALL]);
  const operation = "calendar.event.delete";
  f.db
    .query(
      "UPDATE google_inverses SET operation=?, state='confirmed',snapshot=NULL,precondition_json=?",
    )
    .run(operation, JSON.stringify(calendarPrecondition(false)));
  const record = {
    kind: "calendar.receipt",
    operation,
    calendar: "primary",
    binding: "c".repeat(64),
    eventId: "raft",
    result: {
      id: "raft",
      fingerprint: "a".repeat(64),
      calendarSelfAttendee: false,
      calendarNamedZone: false,
    },
  };
  storeRecord(f.db, id, JSON.stringify(record));
  const damaged = [
    JSON.stringify({ ...record, eventId: "loom" }),
    JSON.stringify({ ...record, eventId: null }),
    JSON.stringify({ ...record, calendar: undefined }),
    JSON.stringify({ ...record, calendar: " " }),
    JSON.stringify({ ...record, operation: "calendar.event.respond" }),
    JSON.stringify(record).replace('{"kind"', '{"calendar":"loom@example.com","kind"'),
    JSON.stringify(record).replace('{"kind"', '{"eventId":"raft","kind"'),
  ];
  for (const [i, json] of damaged.entries()) {
    copyInverse(f.db, id, "bad-" + i);
    storeRecord(f.db, "bad-" + i, json);
  }
  const listing = await f.list();
  expect(listing.inverses.find((row) => row.inverseId === id)?.undo.reason).toBe(
    "snapshot_not_restorable",
  );
  expect(listing.unknown.changes, "CALENDAR_RECEIPT_TARGET").toHaveLength(damaged.length);
  expect(listing.unknown.changes.every((row) => row.cause === "write")).toBe(true);
  age(f.db);
  expect(await f.state.pruneExpiredInverses(Date.now()), "CALENDAR_TARGET_EXPIRY").toBe(1);
  const retained = storedRows(f.db);
  expect(retained.has(id)).toBe(false);
  expect(damaged.map((_, i) => retained.get("bad-" + i)?.inverse_json)).toEqual(damaged);
});

for (const create of [false, true]) {
  test(`calendar journal and expiry require complete evidence of a compensating ${create ? "removal" : "restoration"}`, async () => {
    const f = fixture();
    const id = await archive(f, [HALL]);
    const operation = create ? "calendar.event.create" : "calendar.event.update";
    f.db
      .query(
        "UPDATE google_inverses SET operation=?, state='undone',snapshot=NULL,precondition_json=?",
      )
      .run(operation, JSON.stringify(calendarPrecondition(create)));
    const { decision } = f.db
      .query("SELECT decision_event_id AS decision FROM google_inverses")
      .get() as { decision: number };
    const undo = {
      call_id: "restore",
      started_at: 1,
      dispatching: true,
      outcome: "done",
      at: 2,
      restored: [],
      unchanged: [],
      unknown: [],
      partial: false,
      calendarDecisionId: decision + 1,
      calendarFingerprint: create ? undefined : "b".repeat(64),
    };
    const record = {
      kind: create ? "calendar.remove" : "calendar.restore",
      calendar: "primary",
      binding: "c".repeat(64),
      eventId: create ? null : "raft",
      result: {
        id: "raft",
        fingerprint: "a".repeat(64),
        calendarSelfAttendee: false,
        calendarNamedZone: false,
      },
      undo,
    };
    storeRecord(f.db, id, JSON.stringify(record));
    const reader = createGoogleInverseReader(f.db);
    const evidence = () =>
      reader.calendarEvidence("brain", ACCOUNT, "primary", "raft", "b".repeat(64));
    if (!create) expect(evidence()?.decision).toBe(decision + 1);
    // Calendar changes exactly one event. None of the batch result lists
    // may contradict its settlement, even if the outcome says "done".
    const damage = [
      { unknown: ["raft"] },
      { restored: ["raft"] },
      { unchanged: ["raft"] },
      { unknown: undefined },
      { unchanged: null },
      { restored: "[]" },
      { unknown: {} },
      { call_id: "" },
      { started_at: -1 },
      { at: undefined },
      { reads: [] },
      { partial: true },
      { calendarDecisionId: undefined },
      { calendarDecisionId: decision },
      { calendarDecisionId: Number.MAX_SAFE_INTEGER + 1 },
      { calendarDecisionId: String(decision + 1) },
      ...(create
        ? [{ calendarFingerprint: "a".repeat(64) }]
        : [
            { calendarFingerprint: undefined },
            { calendarFingerprint: "z".repeat(64) },
            { calendarFingerprint: "a".repeat(63) },
          ]),
    ];
    const damaged = damage.map((fields) =>
      JSON.stringify({ ...record, undo: { ...undo, ...fields } }),
    );
    damaged.push(
      JSON.stringify(record).replace('"undo":{', `"undo":{"calendarDecisionId":${decision + 1},`),
    );
    if (!create)
      damaged.push(
        JSON.stringify(record).replace(
          '"undo":{',
          `"undo":{"calendarFingerprint":"${undo.calendarFingerprint}",`,
        ),
      );
    damaged.push(
      JSON.stringify({ ...record, kind: "calendar.receipt" }),
      JSON.stringify({ ...record, eventId: "loom" }),
      JSON.stringify({ ...record, calendar: undefined }),
      JSON.stringify(record).replace('{"kind"', '{"calendar":"loom@example.com","kind"'),
    );
    // Check each record in isolation so another conflict cannot mask a
    // bad baseline. A confirmed removal already has no live baseline.
    for (const json of damaged) {
      storeRecord(f.db, id, json);
      if (!create) expect(evidence(), "CALENDAR_SETTLEMENT_BASELINE").toBeNull();
      expect((await f.list()).unknown.count, "CALENDAR_SETTLEMENT_WARNING").toBe(1);
    }
    storeRecord(f.db, id, JSON.stringify(record));
    const ids = damaged.map((json, i) => {
      const bad = "damaged-" + String(i).padStart(2, "0");
      copyInverse(f.db, id, bad);
      storeRecord(f.db, bad, json);
      return bad;
    });
    copyInverse(f.db, id, "damaged-target");
    f.db
      .query(
        "UPDATE google_inverses SET precondition_json=json_set(precondition_json,'$.returnedTarget',?) WHERE inverse_id='damaged-target'",
      )
      .run(calendarTargetDigest(ACCOUNT, "primary", "loom"));
    ids.push("damaged-target");
    damaged.push(JSON.stringify(record));
    const listing = await f.list();
    expect(
      listing.inverses.find((row) => row.inverseId === id)?.undo.reason,
      "CALENDAR_COMPLETE_SETTLEMENT",
    ).toBe("undone");
    expect(
      listing.unknown.changes.map((row) => row.inverseId).sort(),
      "CALENDAR_SETTLEMENT_EVIDENCE",
    ).toEqual(ids);
    for (const bad of ids) {
      expect(listing.inverses.find((row) => row.inverseId === bad)?.undo.reason).toBe(
        "undo_outcome_unknown",
      );
      expect(await f.state.inverseState("ithaca", bad)).toBe("unknown");
    }
    age(f.db);
    expect(await f.state.pruneExpiredInverses(Date.now()), "CALENDAR_SETTLEMENT_PRUNE").toBe(1);
    const retained = storedRows(f.db);
    expect(retained.has(id)).toBe(false);
    expect(ids.map((bad) => retained.get(bad)?.inverse_json)).toEqual(damaged);
    const expired = (await f.list()).unknown.changes;
    expect(expired).toHaveLength(ids.length);
    expect(expired.every((row) => row.cause === "undo" && row.expired)).toBe(true);
  });
}

for (const state of ["confirmed", "undone", "unknown"])
  test(`calendar journal attributes interrupted compensation under ${state} to the possible deletion`, async () => {
    const f = fixture();
    const id = await archive(f, [HALL]);
    f.db.query("UPDATE google_inverses SET operation='calendar.event.create'").run();
    const record = {
      kind: "calendar.remove",
      calendar: "primary",
      eventId: null,
      result: {
        id: "raft",
        fingerprint: "a".repeat(64),
        calendarSelfAttendee: false,
        calendarNamedZone: false,
      },
    };
    for (const evidence of [
      { dispatching: true },
      { calendarEventId: "loom" },
      { interrupted: true },
      { dispatching: false, outcome: "done" },
      { dispatching: true, outcome: "done", interrupted: true },
      { dispatching: true, outcome: "done", calendarTarget: "b".repeat(64) },
    ]) {
      storeRecord(
        f.db,
        id,
        JSON.stringify({ ...record, undo: { call_id: "restore", started_at: 1, ...evidence } }),
        state,
      );
      expect(await f.list(), "CALENDAR_COMPENSATION_CAUSE").toMatchObject({
        inverses: [
          { compensation: false, undo: { available: false, reason: "undo_outcome_unknown" } },
        ],
        unknown: { count: 1, changes: [{ cause: "undo" }] },
      });
    }
  });

for (const conflict of ["outcome", "target", "separate digest", "release", "dispatching"])
  test(`calendar recovery keeps a compensation claim with conflicting ${conflict} evidence`, async () => {
    const f = fixture();
    const id = await archive(f, [HALL]);
    const undo = {
      call_id: "restore",
      started_at: 1,
      dispatching: conflict === "dispatching",
      ...(conflict === "separate digest"
        ? {}
        : conflict === "target"
          ? { calendarEventId: "loom" }
          : { outcome: "unknown", calendarTarget: "b".repeat(64) }),
    };
    const text = JSON.stringify({
      kind: "calendar.remove",
      calendar: "primary",
      eventId: null,
      result: {
        id: "raft",
        fingerprint: "a".repeat(64),
        calendarSelfAttendee: false,
        calendarNamedZone: false,
      },
      undo,
    });
    f.db.query("UPDATE google_inverses SET operation='calendar.event.create'").run();
    if (conflict === "separate digest")
      f.db
        .query(
          "UPDATE google_inverses SET precondition_json=json_set(precondition_json,'$.unsettledTarget',?)",
        )
        .run("b".repeat(64));
    storeRecord(f.db, id, text, "undoing");
    if (conflict === "release")
      expect(
        await f.state.releaseInverseUndo("ithaca", id, "restore"),
        "CALENDAR_CONFLICT_RELEASE",
      ).toBe(0);
    expect((await hostStart(f.db)).ready).toBe(true);
    expect(storedRows(f.db).get(id), "CALENDAR_CONFLICT_RECOVERY").toMatchObject({
      state: "unknown",
      inverse_json: text,
    });
    expect(await f.list()).toMatchObject({
      inverses: [
        { compensation: false, undo: { available: false, reason: "undo_outcome_unknown" } },
      ],
      unknown: { count: 1, changes: [{ cause: "undo" }] },
    });
    expect(await f.state.claimInverseUndo("ithaca", id, "retry")).toBe(false);
  });
