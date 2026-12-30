/**
 * The host's Gmail writes through the write engine with the production MCP
 * factories (`createGmailWriteFactories`), against the fake MCP server and a
 * hand-written Odysseus mailbox: a modify that stops at a failed call, the
 * draft update's provenance and snapshot, and the update refusals
 * `update_draft`'s merge semantics force, before any card (#4213); a send
 * bound to exactly the fields its card shows and to the digest ledger, the
 * send lock against a draft save (#4214), and a trash that records the inverse
 * an undo restores it from, or, holding a label no undo can put back, asks and
 * records none (#6003).
 *
 * Keyless and offline.
 */
import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { until } from "../../../tests/helpers/until";
import {
  GOOGLE_GENERATION_FILE,
  GoogleTokenError,
} from "@schlessera/brain-common/internal/google-token";
import { openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import {
  GMAIL_CONFIRMATION_NOT_SHOWN,
  gmailDraftFingerprint,
  type GmailWriteConfirmationState,
  type McpDraft,
} from "@schlessera/brain-common/internal/google-mcp";
import {
  GMAIL_LIMITS,
  gmailItemsPerCallError,
  type GoogleError,
  type GooglePolicy,
  type GoogleRoutingVerdict,
} from "@schlessera/brain-common/internal/google-operations";
import {
  GOOGLE_RESULT_SCHEMAS,
  type GoogleToolCall,
  type GoogleToolResult,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  STALE_SAFETY_ADMISSION,
  type PermissionDecision,
  type PermissionRequest,
} from "@schlessera/brain-ui-sdk/server";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { createGoogleAllowances } from "../src/google/allowances.js";
import { createGoogleStateWrites, isDraftSendLocked } from "../src/google/state-writes.js";
import { initializeGoogleWrites } from "../src/google/startup.js";
import { createGoogleHostLease } from "../src/google/host-lease.js";
import {
  createGoogleToolsHost,
  refusal,
  type GoogleCallAudit,
  type GoogleToolsTurn,
} from "../src/google/host.js";
import { createGmailWriteFactories, gmailDraftProvenance } from "../src/google/gmail-writes.js";
import {
  GOOGLE_HELD_UNDER_LOCK_MS,
  googleWriteConfirmations,
  SEND_MAY_HAVE_GONE,
  type GoogleWriteFactories,
} from "../src/google/write-engine.js";
import { AUTHORITY_HOLD_WAIT_MS } from "../src/brain/authority-hold.js";
import { createGoogleReadGrants } from "../src/google/read-grants.js";
import type {
  GoogleReadAnswered,
  GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { GoogleAvailabilityStatus } from "../src/google/credential.js";
import { createHash } from "node:crypto";
import { GOVERNANCE_EVENT_SCHEMAS, recordGovernanceEvent } from "../src/governance/events.js";
import { googleWithheldCardMarks } from "../src/activity/google-call-marks.js";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import {
  GOOGLE_SAFETY,
  engineRetries,
  googleModifyPrepared,
  googlePolicy,
} from "./helpers/google-write-fixture.js";
import { fakeMcp, prompt } from "../../common/tests/support/google-mcp.js";
import {
  ACCOUNT,
  BOW,
  HALL,
  LOOM,
  SWINE,
  ithacaMailbox,
} from "../../common/tests/support/google-mcp-mailbox.js";
import { accountCall } from "../../common/src/google/mcp/concurrency.js";
import { TRAINING_CONFIRMED } from "./fixtures/google-host-fixture.js";
import { createGoogleTrainingGate, type GoogleTrainingGate } from "../src/google/training.js";
import { createGoogleTrainingConfirmations } from "../src/google/training-confirmations.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

interface FixtureOptions {
  limits?: Partial<GooglePolicy["limits"]>;
  /** Without the digest ledger, a send refuses before any card. */
  noLedger?: boolean;
  /** Observes each Google tool call as it arrives. */
  onCall?: (name: string) => void;
  /** The policy block beyond its mode and limits. */
  policy?: (policy: GooglePolicy) => GooglePolicy;
  /**
   * Google asks approval for every message, thread and draft read, each asked
   * again whenever it repeats, and the host keeps the session's answered reads
   * (#5517).
   */
  approvals?: boolean;
  /** Wraps the production write factories. */
  factories?: (base: GoogleWriteFactories) => GoogleWriteFactories;
  /** Whether host start has made Google writes ready; always, unless a test runs it. */
  ready?: () => boolean;
  /** Wraps the host's Google state procedures. */
  state?: (
    base: ReturnType<typeof createGoogleStateWrites>,
  ) => ReturnType<typeof createGoogleStateWrites>;
  /** The training gate (#5127, #5756) over the fixture's database, in place of one that admits every call. */
  training?: (db: Database) => Pick<GoogleTrainingGate, "admit">;
  /** The turn's own fields beyond the fixture's. */
  turn?: Partial<GoogleToolsTurn>;
  /** The note rule's record of what a call returned (#5126, #5756); none by default. */
  noted?: Parameters<typeof createGoogleToolsHost>[0]["noted"];
  /** The chat's cover in the note rule's record and its Google mark, a write's provenance (#5756); none by default. */
  covered?: Parameters<typeof createGoogleToolsHost>[0]["covered"];
  marked?: Parameters<typeof createGoogleToolsHost>[0]["marked"];
  /** Runs once each `google_call` audit line is recorded, before the call goes on. */
  audited?: (event: GoogleCallAudit) => void;
  /** The turn's hold bound (`hold.waitMs`); a watchdog by default. */
  holdWaitMs?: number;
}
/** The reads Google asks approval for in the `approvals` fixture. */
const APPROVED_READS = new Set(["get_message", "get_thread", "get_draft"]);
function fixture(mode: "ask" | "allow" = "ask", options: FixtureOptions = {}) {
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
  const root = mkdtempSync(resolve("tmp/google-gmail-writes-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const ledger = openGoogleLedger(join(root, "approvals.db"));
  cleanup.push(() => ledger.close());
  // The connection generation the host reads before it builds a client.
  const home = join(root, "google");
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, ".generation.tmp"), "11111111111111111111111111111111\n", {
    mode: 0o600,
  });
  renameSync(join(home, ".generation.tmp"), join(home, GOOGLE_GENERATION_FILE));
  const mailbox = ithacaMailbox();
  // Each read is asked on its first request and answered on the one that carries the choice.
  const asked = new Map<string, number>();
  const answerFor = (name: string, args: Record<string, unknown>) => {
    if (!options.approvals || !APPROVED_READS.has(name)) return mailbox.respond(name, args);
    const key = `${name} ${String(args.messageId ?? args.threadId ?? args.draftId)}`,
      n = asked.get(key) ?? 0;
    asked.set(key, n + 1);
    return n % 2 === 0 ? { result: prompt() } : mailbox.respond(name, args);
  };
  // A tool's next answer a test holds (`hold`): Google ran the request, and its answer waits until the test lets it go.
  const holds = new Map<string, Promise<void>>();
  const respond = (name: string, args: Record<string, unknown>) => {
    const step = answerFor(name, args),
      wait = holds.get(name);
    if (!wait) return step;
    holds.delete(name);
    return { ...step, wait };
  };
  const fake = fakeMcp({ respond, onCall: (name) => options.onCall?.(name) });
  cleanup.push(() => {
    void fake.stop();
  });
  // Every request the host makes, in order, as `<method> <tool>`; and the tools whose response is lost after Google answered (#4657).
  const fetched: string[] = [],
    dropped = new Set<string>();
  const fetchMcp: typeof fake.fetch = async (url, init) => {
    const headers = new Headers(init.headers);
    const tool = headers.get("mcp-name") ?? headers.get("mcp-method") ?? "";
    fetched.push(`${init.method ?? "GET"} ${tool}`);
    const response = await fake.fetch(url, init);
    if (!dropped.has(tool)) return response;
    // Google ran the request and answered; the connection resets before the host reads a byte of it.
    await response.body?.cancel();
    throw new TypeError("The connection was reset");
  };
  const base = googlePolicy(mode);
  const limited: GooglePolicy = { ...base, limits: { ...base.limits, ...options.limits } };
  // The host's state carries its epoch, as the app's does (#5604).
  const procedures = createGoogleStateWrites(db, undefined, "ithaca-epoch"),
    state = options.state ? options.state(procedures) : procedures;
  const policy: GooglePolicy = options.policy ? options.policy(limited) : limited;
  const cards: PermissionRequest[] = [];
  // A read card takes Google's choice; a write card takes the plain allow.
  let answer: (card: PermissionRequest) => Promise<PermissionDecision> = async (card) =>
    (card.input as { request?: string }).request === "read"
      ? { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } }
      : { behavior: "allow" };
  const controller = new AbortController();
  // The turn stays current until a test ends it; `onToken` runs before every access token the host asks for, and a
  // promise it returns holds that token until it settles (#5604 B item 8).
  // Admission's routing is always allowed; the final dispatch boundary reads `routingNow`, which a test may change.
  let current = true,
    onToken: () => void | Promise<unknown> = () => {},
    routingNow: GoogleRoutingVerdict = "allowed";
  // Admission's routing, read before the first pre-read, after preparation and before recording; `routingNow` is the dispatch boundary's.
  let routing: () => "recipient_restricted" | "recipient_unproven" | null = () => null;
  // The host's turns are interactive or voice; an autonomous one is cast in, as the decision must still refuse it.
  let posture: GoogleToolsTurn["posture"] = "interactive";
  // The admission safety's authority epoch, which a test may move on.
  let authorityEpoch = GOOGLE_SAFETY.authorityEpoch;
  const audits: GoogleCallAudit[] = [],
    answered: GoogleReadAnswered[] = [];
  // Why the turn is not current, as the bridge's Google write surface names it (#6027, #6043): `held` while a transient
  // hold stops it and its authority stands, until a test releases it; `unrecorded` while its input recording is
  // unavailable. `waits` counts the engine's waits on the hold.
  const turnHold = {
    held: false,
    unrecorded: false,
    revoked: false,
    waits: 0,
    wake: undefined as (() => void) | undefined,
  };
  let owner = true;
  const live = () => current && !turnHold.held && !turnHold.unrecorded && !turnHold.revoked;
  const turn: GoogleToolsTurn = {
    turnId: "turn-ithaca",
    principalId: "odysseus",
    sessionId: () => "ithaca",
    get posture() {
      return posture;
    },
    policy: () => policy,
    routing: async () => routing(),
    tainted: () => false,
    signal: controller.signal,
    isCurrent: live,
    ...(options.approvals
      ? {
          policyHash: () => "ithaca-policy",
          requestPermission: async (card: PermissionRequest) => {
            cards.push(card);
            return answer(card);
          },
        }
      : {}),
    write: {
      signal: controller.signal,
      toolName: (name) => name,
      isCurrent: live,
      standing: () =>
        controller.signal.aborted || !current
          ? "ended"
          : turnHold.revoked
            ? "revoked"
            : turnHold.held
              ? "held"
              : turnHold.unrecorded
                ? "unrecorded"
                : "current",
      hold: {
        waitMs: options.holdWaitMs ?? watchdogMs(10_000),
        active: () => !controller.signal.aborted && current && !turnHold.revoked && turnHold.held,
        settled: () => {
          turnHold.waits++;
          return new Promise<void>((resolve) => {
            turnHold.wake = resolve;
          });
        },
      },
      safety: () => ({ ...GOOGLE_SAFETY, authorityEpoch, policyHash: JSON.stringify(policy) }),
      routingNow: () => routingNow,
      record: (...args) => state.commitGoogleDecision(...args),
      requestPermission: async (card) => {
        cards.push(card);
        return answer(card);
      },
    },
    ...options.turn,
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
  // The host's current policy, which a test may change while the turn keeps its own.
  let livePolicy = policy;
  // The identity a write runs as (`GoogleCredential.resolveAccount`), which a test may make refuse.
  let resolveAccount: () => Promise<
    { ok: true; value: string } | { ok: false; error: GoogleError }
  > = async () => ({ ok: true, value: ACCOUNT });
  // Each token names the credential it was issued under, as the token file holds it then (#5563), unless a test withholds it.
  let identified = true;
  const store = createGoogleReadGrants(db);
  // What the host logs, in order.
  const reports: string[] = [];
  const production = createGmailWriteFactories({
    db,
    brainId: "brain",
    ...(options.noLedger ? {} : { ledger: () => ledger }),
  });
  const hostOptions: Parameters<typeof createGoogleToolsHost>[0] = {
    training: options.training ? options.training(db) : TRAINING_CONFIRMED,
    fetch: fetchMcp,
    report: (message) => {
      reports.push(message);
    },
    principal: () => (owner ? "owner" : "none"),
    untrusted: async () => {},
    audit: (_scope, event) => {
      audits.push(event);
      options.audited?.(event);
    },
    ...(options.noted ? { noted: options.noted } : {}),
    ...(options.covered ? { covered: options.covered } : {}),
    ...(options.marked ? { marked: options.marked } : {}),
    credential: {
      status: async () => structuredClone(status),
      accessToken: async (_signal, _account, issued) => {
        const held = onToken();
        if (held) await held;
        if (identified)
          issued?.({ account: structuredClone(status.account!), connectedAt: status.connectedAt });
        return "loom";
      },
      onInvalidToken: async () => true,
    },
    ...(options.approvals
      ? {
          readApprovals: {
            store,
            brainId: "brain",
            hostEpoch: "ithaca-epoch",
            policyHash: () => "ithaca-policy",
            answered: (item) => {
              answered.push(item);
            },
          },
        }
      : {}),
    writes: {
      brainId: "brain",
      hostEpoch: "ithaca-epoch",
      ledger: () => ledger,
      allowances: createGoogleAllowances(db),
      state,
      ready: options.ready ?? (() => true),
      resolveAccount: () => resolveAccount(),
      currentPolicyHash: () => JSON.stringify(livePolicy),
      currentPolicy: () => livePolicy,
      isDraftLocked: (account, draft, epoch, at) =>
        isDraftSendLocked(db, "brain", account, draft, epoch, at),
      preparedWrites: options.factories ? options.factories(production) : production,
    },
  };
  const host = createGoogleToolsHost(hostOptions);
  cleanup.unshift(() => host.close?.());
  /**
   * Another running host on this database and mailbox (#5604 item 71): its own write engine and state under `epoch`,
   * and its own chat's turn, so its draft writes check this host's send locks as its own write path does.
   */
  const hostAs = (epoch: string, sessionId: string) => {
    const hostState = createGoogleStateWrites(db, undefined, epoch);
    const other = createGoogleToolsHost({
      ...hostOptions,
      writes: { ...hostOptions.writes!, hostEpoch: epoch, state: hostState },
    });
    cleanup.unshift(() => other.close?.());
    const otherTurn: GoogleToolsTurn = {
      ...turn,
      turnId: `turn-${sessionId}`,
      sessionId: () => sessionId,
      write: { ...turn.write!, record: (...args) => hostState.commitGoogleDecision(...args) },
    };
    return { call: (call: GoogleToolCall) => other.call(otherTurn, call) };
  };
  const writes = () =>
    fake.requests.filter((request) =>
      [
        "update_message_labels",
        "create_draft",
        "update_draft",
        "send_message",
        "trash_message",
        "untrash_message",
      ].includes(request.params.name ?? ""),
    );
  /** Read cards and write cards, in the order shown. */
  const readCards = () =>
    cards.filter((card) => (card.input as { request?: string }).request === "read");
  const writeCards = () =>
    cards.filter((card) => (card.input as { request?: string }).request !== "read");
  return {
    db,
    fake,
    mailbox,
    host,
    hostAs,
    reports,
    /** Holds `tool`'s next answer until the returned release runs (Google ran the request meanwhile). */
    hold: (tool: string) => {
      const held = Promise.withResolvers<void>();
      holds.set(tool, held.promise);
      return () => held.resolve();
    },
    cards,
    readCards,
    writeCards,
    answered,
    writes,
    audits,
    ledger,
    status,
    fetched,
    ledgerPath: join(root, "approvals.db"),
    dropResponse: (tool: string) => {
      dropped.add(tool);
    },
    answer: (next: typeof answer) => {
      answer = next;
    },
    end: () => {
      current = false;
    },
    /** A transient hold stops the turn, its authority standing, until `releaseTurn` (#6043). */
    holdTurn: () => {
      turnHold.held = true;
    },
    releaseTurn: () => {
      turnHold.held = false;
      turnHold.wake?.();
    },
    /** How often the engine has waited on the turn's hold. */
    turnWaits: () => turnHold.waits,
    /** The turn's input recording is unavailable from now on (#6043). */
    unrecord: () => {
      turnHold.unrecorded = true;
    },
    /** The turn's principal lost its sign-in or authority from now on (#6043 review F3). */
    revoke: () => {
      turnHold.revoked = true;
    },
    /** The turn's principal is no longer the brain's owner from now on (#6043). */
    disown: () => {
      owner = false;
    },
    abort: () => controller.abort(),
    beforeToken: (next: () => void | Promise<unknown>) => {
      onToken = next;
    },
    route: (next: GoogleRoutingVerdict) => {
      routingNow = next;
    },
    routing: (next: typeof routing) => {
      routing = next;
    },
    posture: (next: string) => {
      posture = next as GoogleToolsTurn["posture"];
    },
    livePolicy: (next: GooglePolicy) => {
      livePolicy = next;
    },
    store,
    resolve: (next: typeof resolveAccount) => {
      resolveAccount = next;
    },
    reviseSafety: () => {
      authorityEpoch = String(Number(authorityEpoch) + 1);
    },
    unidentified: () => {
      identified = false;
    },
    call: (call: GoogleToolCall) => host.call(turn, call),
  };
}
const valid = (result: GoogleToolResult) =>
  (
    GOOGLE_RESULT_SCHEMAS[result.tool] as { safeParse(value: unknown): { success: boolean } }
  ).safeParse(result).success;
const inverses = (db: ReturnType<typeof createUiDb>) =>
  (
    db
      .query(
        "SELECT state,operation,inverse_json,snapshot FROM google_inverses ORDER BY decision_event_id",
      )
      .all() as {
      state: string;
      operation: string;
      inverse_json: string;
      snapshot: Uint8Array | null;
    }[]
  ).map((row) => ({ ...row, inverse: JSON.parse(row.inverse_json) }));

test("host three-message modify whose second call fails changes the first, keeps only its inverse, and reports the second and third unchanged", async () => {
  const f = fixture("allow");
  f.mailbox.script(`update_message_labels ${LOOM}`, { status: 403 });
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL, LOOM, SWINE], remove_label_ids: ["INBOX"] },
  });
  expect(result, "HOST_MODIFY_PARTIAL").toEqual({
    ok: false,
    tool: "brain_google_gmail_modify",
    error: { code: "forbidden", reason: "http_403", message: "Google refused access." },
    partial: {
      changed_message_ids: [HALL],
      unchanged_message_ids: [LOOM, SWINE],
      unknown_message_ids: [],
    },
  });
  expect(valid(result), "HOST_MODIFY_PARTIAL_SCHEMA").toBe(true);
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse]),
    "HOST_MODIFY_ONLY_EARNED_INVERSE",
  ).toEqual([
    [
      "confirmed",
      {
        kind: "gmail.modify",
        changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }],
        unknown_message_ids: [],
      },
    ],
  ]);
  expect(f.writes().map((request) => request.params.arguments?.messageId)).toEqual([HALL, LOOM]);
  expect(f.mailbox.messages.get(SWINE)!.labelIds, "HOST_MODIFY_THIRD_UNCHANGED").toContain("INBOX");
});

/** A host restarted on what a kill left behind: the database as committed at that moment, through the host's own startup. */
async function restartFrom(committed: Uint8Array) {
  const db = Database.deserialize(committed);
  cleanup.push(() => db.close());
  const startup = await initializeGoogleWrites(createGoogleStateWrites(db), () => {});
  cleanup.unshift(() => startup.close());
  return { db, ready: startup.ready() };
}
/** The opposite delta of removing INBOX from one message. */
const undoArchive = (id: string) => ({
  message_id: id,
  add_label_ids: ["INBOX"],
  remove_label_ids: [],
});
/** Every inverse outlives its seven days, as when the host stays down for longer. */
function age(db: Database) {
  const day = 86_400_000,
    now = Date.now();
  db.query("UPDATE google_inverses SET created_at=?, expires_at=?").run(now - 8 * day, now - day);
}

test("host modify whose failed call may have run stores its inverse unknown, with the changed messages' undo and that message unknown, and keeps it past its expiry (#5577)", async () => {
  for (const [name, targets, ambiguous, changed, unchanged] of [
    ["first call", [HALL, LOOM], HALL, [], [LOOM]],
    ["second call", [HALL, LOOM, SWINE], LOOM, [HALL], [SWINE]],
  ] as const) {
    const f = fixture("allow");
    f.mailbox.script(`update_message_labels ${ambiguous}`, { result: { isError: true } });
    expect(
      await f.call({
        tool: "brain_google_gmail_modify",
        input: { message_ids: [...targets], remove_label_ids: ["INBOX"] },
      }),
      `HOST_PARTIAL_UNKNOWN_ANSWER ${name}`,
    ).toEqual({
      ok: false,
      tool: "brain_google_gmail_modify",
      error: { code: "outcome_unknown", reason: "tool_error", message: expect.any(String) },
      partial: {
        changed_message_ids: [...changed],
        unchanged_message_ids: [...unchanged],
        unknown_message_ids: [ambiguous],
      },
    });
    const kept = [
      [
        "unknown",
        {
          kind: "gmail.modify",
          changes: changed.map(undoArchive),
          unknown_message_ids: [ambiguous],
        },
      ],
    ];
    expect(
      inverses(f.db).map((row) => [row.state, row.inverse]),
      `HOST_PARTIAL_UNKNOWN_STORED_UNKNOWN ${name}`,
    ).toEqual(kept);
    // Its seven days end its undo, never the record that the failed call may have changed its message.
    age(f.db);
    expect(
      await createGoogleStateWrites(f.db).pruneExpiredInverses(Date.now()),
      `HOST_PARTIAL_UNKNOWN_NOT_PRUNED ${name}`,
    ).toBe(0);
    expect(
      inverses(f.db).map((row) => [row.state, row.inverse]),
      `HOST_PARTIAL_UNKNOWN_OUTLIVES_EXPIRY ${name}`,
    ).toEqual(kept);
  }
});

test("host three-message modify killed after its second call leaves, after restart, an unknown inverse of exactly the first two and the third unknown (#5520)", async () => {
  // The kill: the database as committed when Google receives the third call, the second call's answer already in.
  let calls = 0,
    atKill: Uint8Array | undefined;
  const f: ReturnType<typeof fixture> = fixture("allow", {
    onCall: (name) => {
      if (name === "update_message_labels" && ++calls === 3) atKill = f.db.serialize();
    },
  });
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL, LOOM, SWINE], remove_label_ids: ["INBOX"] },
    }),
  ).toMatchObject({ ok: true });
  const restarted = await restartFrom(atKill!);
  expect(restarted.ready, "HOST_KILLED_RESTART_READY").toBe(true);
  expect(
    inverses(restarted.db).map((row) => [row.state, row.inverse]),
    "HOST_KILLED_MODIFY_UNKNOWN_PREFIX",
  ).toEqual([
    [
      "unknown",
      {
        kind: "gmail.modify",
        changes: [undoArchive(HALL), undoArchive(LOOM)],
        unknown_message_ids: [SWINE],
      },
    ],
  ]);
  // The run that was not killed confirms its whole inverse, with no record of its calls left in it.
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse]),
    "HOST_MODIFY_CONFIRMED_WHOLE",
  ).toEqual([
    [
      "confirmed",
      { kind: "gmail.modify", changes: [undoArchive(HALL), undoArchive(LOOM), undoArchive(SWINE)] },
    ],
  ]);
});

test("host start settles every modify a stopped host left, one killed at its first call included; a write that never dispatched leaves no row (#5520)", async () => {
  const f = fixture("allow");
  f.route("recipient_restricted");
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL, LOOM], remove_label_ids: ["INBOX"] },
    }),
  ).toMatchObject({ ok: false, error: { reason: "recipient_restricted" } });
  expect(f.writes()).toHaveLength(0);
  expect(
    inverses((await restartFrom(f.db.serialize())).db),
    "HOST_UNDISPATCHED_NO_ROW_AFTER_RESTART",
  ).toEqual([]);
  // Killed as Google receives the first call: nothing is recorded as changed, and that call may have run, so every message is unknown.
  let atKill: Uint8Array | undefined;
  const g: ReturnType<typeof fixture> = fixture("allow", {
    onCall: (name) => {
      if (name === "update_message_labels" && !atKill) atKill = g.db.serialize();
    },
  });
  expect(
    await g.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL, LOOM], remove_label_ids: ["INBOX"] },
    }),
  ).toMatchObject({ ok: true });
  expect(
    inverses((await restartFrom(atKill!)).db).map((row) => [row.state, row.inverse]),
    "HOST_FIRST_CALL_KILL_UNKNOWN",
  ).toEqual([
    ["unknown", { kind: "gmail.modify", changes: [], unknown_message_ids: [HALL, LOOM] }],
  ]);
});

test("host start settles an expired orphaned modify unknown and keeps it past its expiry, with its recorded changes and unknown messages, and logs the count (#5520, #5577)", async () => {
  // The kill: the database as committed when Google receives the third call, the first two recorded as changed.
  let calls = 0,
    atKill: Uint8Array | undefined;
  const f: ReturnType<typeof fixture> = fixture("allow", {
    onCall: (name) => {
      if (name === "update_message_labels" && ++calls === 3) atKill = f.db.serialize();
    },
  });
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL, LOOM, SWINE], remove_label_ids: ["INBOX"] },
    }),
  ).toMatchObject({ ok: true });
  // The host stays down past the inverse's seven days.
  const db = Database.deserialize(atKill!);
  cleanup.push(() => db.close());
  const day = 86_400_000,
    now = Date.now();
  db.query("UPDATE google_inverses SET created_at=?, expires_at=?").run(now - 8 * day, now - day);
  const state = createGoogleStateWrites(db);
  const settled: number[] = [],
    log: string[] = [];
  const startup = await initializeGoogleWrites(
    {
      ...state,
      settleInterruptedInversesAtHostStart: async () => {
        const count = await state.settleInterruptedInversesAtHostStart();
        settled.push(count.settled);
        return count;
      },
    },
    (message) => {
      log.push(message);
    },
  );
  cleanup.unshift(() => startup.close());
  expect(settled, "HOST_START_SETTLES_EXPIRED_ORPHAN").toEqual([1]);
  // Its seven days are over, so it can no longer be undone, but the record of what may have changed outlives the prune.
  expect(
    [startup.ready(), inverses(db).map((row) => [row.state, row.inverse])],
    "HOST_EXPIRED_UNKNOWN_KEPT",
  ).toEqual([
    true,
    [
      [
        "unknown",
        {
          kind: "gmail.modify",
          changes: [undoArchive(HALL), undoArchive(LOOM)],
          unknown_message_ids: [SWINE],
        },
      ],
    ],
  ]);
  expect(log, "HOST_SETTLEMENT_LOGGED").toEqual([
    "Google writes: host start settled 1 interrupted Gmail write as unknown.",
  ]);
});

test("host start settles a draft save a stopped host left unknown, keeping the identity and snapshot it recorded and inventing no draft id, and keeps it past its expiry (#5577)", async () => {
  // An update of a draft brain-kit created, killed as Google receives update_draft.
  let atUpdate: Uint8Array | undefined,
    updating = false;
  const f: ReturnType<typeof fixture> = fixture("allow", {
    onCall: (name) => {
      if (name === "update_draft" && updating) atUpdate = f.db.serialize();
    },
  });
  const created = await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  });
  const id = (created as { result: { draft_id: string } }).result.draft_id;
  updating = true;
  expect(
    await f.call({
      tool: "brain_google_gmail_draft",
      input: { action: "update", draft_id: id, body: "The ship sails at dawn." },
    }),
  ).toMatchObject({ ok: true, admission: "policy" });
  // A create, killed as Google receives create_draft: Google never answered with an id.
  let atCreate: Uint8Array | undefined;
  const g: ReturnType<typeof fixture> = fixture("allow", {
    onCall: (name) => {
      if (name === "create_draft") atCreate = g.db.serialize();
    },
  });
  expect(
    await g.call({
      tool: "brain_google_gmail_draft",
      input: {
        action: "create",
        to: ["penelope@example.com"],
        subject: "Ithaca",
        body: "The ship is ready.",
      },
    }),
  ).toMatchObject({ ok: true });
  for (const [name, committed, kept] of [
    [
      "update",
      atUpdate!,
      { kind: "gmail.draft.restore", draft_id: id, created_by_brain_kit: true },
    ],
    ["create", atCreate!, { kind: "gmail.draft.delete", created_by_brain_kit: true }],
  ] as const) {
    const db = Database.deserialize(committed);
    cleanup.push(() => db.close());
    // The snapshot the interrupted save recorded, byte for byte (#5577 review): settlement keeps it as it was.
    const recorded = inverses(db).find((row) => row.state === "prepared")!.snapshot;
    // The host stays down past the inverses' seven days: the confirmed create before the update expires, the interrupted save stays.
    age(db);
    const log: string[] = [];
    const startup = await initializeGoogleWrites(createGoogleStateWrites(db), (message) => {
      log.push(message);
    });
    cleanup.unshift(() => startup.close());
    const rows = inverses(db);
    expect(
      [startup.ready(), rows.map((row) => [row.state, row.operation, row.inverse])],
      `HOST_DRAFT_ORPHAN_UNKNOWN ${name}`,
    ).toEqual([true, [["unknown", "gmail.draft.save", kept]]]);
    expect(
      [rows[0]!.snapshot === null, rows[0]!.snapshot],
      `HOST_DRAFT_ORPHAN_SNAPSHOT_KEPT ${name}`,
    ).toEqual([name === "create", recorded]);
    expect(log, `HOST_DRAFT_SETTLEMENT_LOGGED ${name}`).toEqual([
      "Google writes: host start settled 1 interrupted Gmail write as unknown.",
    ]);
  }
});

test("host start settles an orphan with an unreadable record unknown as stored and names it, settles the others, and Google writes become ready (#5592)", async () => {
  let startup: Awaited<ReturnType<typeof initializeGoogleWrites>> | undefined;
  const f = fixture("allow", { ready: () => startup?.ready() ?? false });
  const now = Date.now();
  const orphan = (inverseId: string, json: string) =>
    f.db
      .query(`INSERT INTO google_inverses (session_id,inverse_id,call_id,turn_id,principal_id,brain_id,
    account_identity,operation,decision_event_id,state,inverse_json,precondition_json,snapshot,created_at,expires_at)
    VALUES ('ithaca',?,?,'turn-ithaca','odysseus','brain',?,'gmail.modify',1,'prepared',?,'{}',NULL,?,?)`)
      .run(inverseId, `call-${inverseId}`, ACCOUNT, json, now, now + 60_000);
  // A modify a stopped host left after its first call, one whose record is not JSON (only a bypassed check stores that), and one not a modify's shape.
  const corrupt = '{"kind":"gmail.modify","changes":[',
    misshapen = JSON.stringify({ kind: "gmail.modify", changes: HALL });
  orphan(
    "interrupted",
    JSON.stringify({
      kind: "gmail.modify",
      changes: [undoArchive(HALL), undoArchive(LOOM)],
      changed_message_ids: [HALL],
    }),
  );
  f.db.exec("PRAGMA ignore_check_constraints=ON");
  orphan("corrupt", corrupt);
  f.db.exec("PRAGMA ignore_check_constraints=OFF");
  orphan("misshapen", misshapen);
  const log: string[] = [];
  startup = await initializeGoogleWrites(createGoogleStateWrites(f.db), (message) => {
    log.push(message);
  });
  cleanup.unshift(() => startup!.close());
  expect(startup.ready(), "HOST_UNREADABLE_ORPHAN_READY").toBe(true);
  // The unreadable ones are unknown with their records byte for byte; the other is settled as any interrupted modify.
  expect(
    f.db
      .query("SELECT inverse_id,state,inverse_json FROM google_inverses ORDER BY inverse_id")
      .all(),
    "HOST_UNREADABLE_ORPHAN_KEPT_AS_STORED",
  ).toEqual([
    { inverse_id: "corrupt", state: "unknown", inverse_json: corrupt },
    {
      inverse_id: "interrupted",
      state: "unknown",
      inverse_json: JSON.stringify({
        kind: "gmail.modify",
        changes: [undoArchive(HALL)],
        unknown_message_ids: [LOOM],
      }),
    },
    { inverse_id: "misshapen", state: "unknown", inverse_json: misshapen },
  ]);
  // The count keeps every write it settled; each unreadable one is named once.
  const named = (id: string) =>
    `Google writes: interrupted Gmail write ${id} has an unreadable record; it was settled unknown with its record kept as stored.`;
  expect([log[0], log.slice(1).sort()], "HOST_UNREADABLE_ORPHAN_LOGGED").toEqual([
    "Google writes: host start settled 3 interrupted Gmail writes as unknown.",
    [named("corrupt"), named("misshapen")],
  ]);
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [BOW], remove_label_ids: ["INBOX"] },
    }),
    "HOST_UNREADABLE_ORPHAN_WRITES",
  ).toMatchObject({ ok: true });
});

test("host start's settlement never touches a write of this process: a write while a retried settlement runs refuses before any state (#5520)", async () => {
  let ready = () => false;
  const f = fixture("allow", { ready: () => ready() });
  const state = createGoogleStateWrites(f.db);
  let failFirst = true,
    settling!: () => void,
    release!: () => void;
  const started = new Promise<void>((resolve) => {
      settling = resolve;
    }),
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
  // The first attempt fails before it settles; the retry settles while the host already serves.
  const startup = await initializeGoogleWrites(
    {
      ...state,
      settleInterruptedInversesAtHostStart: async () => {
        settling();
        await held;
        return state.settleInterruptedInversesAtHostStart();
      },
    },
    () => {},
    async () => {
      if (failFirst) {
        failFirst = false;
        throw new Error("allowance cleanup failed");
      }
    },
  );
  cleanup.unshift(() => startup.close());
  ready = startup.ready;
  let bound: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      started,
      new Promise((_, reject) => {
        bound = setTimeout(
          () => reject(new Error("HOST_SETTLEMENT_RETRIED: the retry never settled")),
          watchdogMs(10_000),
        );
      }),
    ]);
  } finally {
    clearTimeout(bound);
  }
  const during = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
  });
  expect([during, f.writes().length, inverses(f.db)], "HOST_SETTLING_REFUSES_WRITES").toEqual([
    {
      ok: false,
      tool: "brain_google_gmail_modify",
      error: expect.objectContaining({ code: "unavailable", reason: "state_unavailable" }),
    },
    0,
    [],
  ]);
  release();
  const until = Date.now() + watchdogMs(10_000);
  while (!startup.ready()) {
    if (Date.now() > until) throw new Error("HOST_SETTLED_READY: writes never became ready");
    await Bun.sleep(20);
  }
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
    }),
  ).toMatchObject({ ok: true });
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse]),
    "HOST_SETTLED_WRITE_CONFIRMS",
  ).toEqual([["confirmed", { kind: "gmail.modify", changes: [undoArchive(HALL)] }]]);
}, 30_000);

test("a second host's start while this host's write runs leaves the write's row prepared, and the write confirms (#5604)", async () => {
  let beside: (() => Promise<string>) | undefined;
  const during: string[] = [];
  const f = fixture("allow", {
    state: (base) => ({
      ...base,
      // Google has answered; before the write confirms, another host on the same database starts.
      confirmInverse: async (...args: Parameters<typeof base.confirmInverse>) => {
        if (beside) during.push(await beside());
        beside = undefined;
        return base.confirmInverse(...args);
      },
    }),
  });
  // This host started: its lease is live.
  await createGoogleHostLease(f.db, "ithaca-epoch").acquire(Date.now());
  beside = async () => {
    const startup = await initializeGoogleWrites(
      createGoogleStateWrites(f.db, undefined, "aeaea-epoch"),
      () => {},
      undefined,
      { lease: createGoogleHostLease(f.db, "aeaea-epoch") },
    );
    cleanup.unshift(() => void startup.close());
    return inverses(f.db)[0]!.state;
  };
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
  });
  expect(during, "SECOND_START_LEAVES_LIVE_WRITE_PREPARED").toEqual(["prepared"]);
  expect(result, "LIVE_WRITE_ANSWERS").toMatchObject({ ok: true });
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse]),
    "LIVE_WRITE_CONFIRMS_AFTER_SECOND_START",
  ).toEqual([["confirmed", { kind: "gmail.modify", changes: [undoArchive(HALL)] }]]);
});

test("host modify whose record of a changed message fails stops before its next call and keeps the inverse it earned (#5520)", async () => {
  const f = fixture("allow");
  // The record of the second changed message fails; the narrowing after it does not.
  f.db.exec(`CREATE TRIGGER google_change_record_failure BEFORE UPDATE ON google_inverses
    WHEN NEW.state='prepared' AND json_array_length(NEW.inverse_json,'$.changed_message_ids')=2 BEGIN SELECT RAISE(ABORT,'record failed'); END`);
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL, LOOM, SWINE], remove_label_ids: ["INBOX"] },
  });
  expect(result, "HOST_UNRECORDED_CHANGE_STOPS").toEqual({
    ok: false,
    tool: "brain_google_gmail_modify",
    error: { code: "unavailable", reason: "state_unavailable", message: expect.any(String) },
    partial: {
      changed_message_ids: [HALL, LOOM],
      unchanged_message_ids: [SWINE],
      unknown_message_ids: [],
    },
  });
  expect(valid(result), "HOST_UNRECORDED_CHANGE_SCHEMA").toBe(true);
  expect(
    f.writes().map((request) => request.params.arguments?.messageId),
    "HOST_UNRECORDED_CHANGE_NO_NEXT_CALL",
  ).toEqual([HALL, LOOM]);
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse]),
    "HOST_UNRECORDED_CHANGE_KEEPS_EARNED",
  ).toEqual([
    [
      "confirmed",
      {
        kind: "gmail.modify",
        changes: [undoArchive(HALL), undoArchive(LOOM)],
        unknown_message_ids: [],
      },
    ],
  ]);
});

test("host modify whose last message's record and then its confirmation fail keeps every message Google changed in its unknown record (#5592)", async () => {
  const f = fixture("allow");
  // The record of the last changed message fails, so its call still counts as the write's success; then its confirmation fails.
  f.db.exec(`CREATE TRIGGER google_last_record_failure BEFORE UPDATE ON google_inverses
    WHEN NEW.state='prepared' AND json_array_length(NEW.inverse_json,'$.changed_message_ids')=2 BEGIN SELECT RAISE(ABORT,'record failed'); END`);
  f.db.exec(
    `CREATE TRIGGER google_confirm_failure BEFORE UPDATE ON google_inverses WHEN NEW.state='confirmed' BEGIN SELECT RAISE(ABORT,'confirm failed'); END`,
  );
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL, LOOM], remove_label_ids: ["INBOX"] },
  });
  expect(
    [result, f.writes().map((request) => request.params.arguments?.messageId)],
    "HOST_LAST_UNRECORDED_ANSWER",
  ).toEqual([
    {
      ok: false,
      tool: "brain_google_gmail_modify",
      error: {
        code: "unavailable",
        reason: "recording_unavailable",
        message: "Gmail made this change, but its undo record could not be kept. Do not repeat it.",
      },
    },
    [HALL, LOOM],
  ]);
  // Google confirmed both: the record keeps the undo of both, and no message is unknown.
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse]),
    "HOST_LAST_UNRECORDED_KEEPS_EVERY_CHANGE",
  ).toEqual([
    [
      "unknown",
      {
        kind: "gmail.modify",
        changes: [undoArchive(HALL), undoArchive(LOOM)],
        unknown_message_ids: [],
      },
    ],
  ]);
});

test("host modify whose second message's record and then its narrowing fail keeps exactly what it earned: HALL and LOOM undone, SWINE neither changed nor unknown (#5604 B item 3)", async () => {
  const f = fixture("allow");
  // HALL and LOOM change; LOOM's own record fails, so SWINE is never sent; the narrowing to what changed fails too.
  f.db.exec(`CREATE TRIGGER google_change_record_failure BEFORE UPDATE ON google_inverses
    WHEN NEW.state='prepared' AND json_array_length(NEW.inverse_json,'$.changed_message_ids')=2 BEGIN SELECT RAISE(ABORT,'record failed'); END`);
  f.db.exec(
    `CREATE TRIGGER google_narrow_failure BEFORE UPDATE ON google_inverses WHEN NEW.state='confirmed' BEGIN SELECT RAISE(ABORT,'narrowing failed'); END`,
  );
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL, LOOM, SWINE], remove_label_ids: ["INBOX"] },
  });
  expect(
    [result as unknown, f.writes().map((request) => request.params.arguments?.messageId)],
    "HOST_PARTIAL_FALLBACK_ANSWER",
  ).toEqual([
    {
      ok: false,
      tool: "brain_google_gmail_modify",
      error: { code: "unavailable", reason: "state_unavailable", message: expect.any(String) },
      partial: {
        changed_message_ids: [HALL, LOOM],
        unchanged_message_ids: [SWINE],
        unknown_message_ids: [],
      },
    },
    [HALL, LOOM],
  ]);
  // Unknown, since nothing confirmed it, with the partial's own inverse: both changes' undo, and no message unknown.
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse]),
    "HOST_PARTIAL_FALLBACK_KEEPS_EARNED",
  ).toEqual([
    [
      "unknown",
      {
        kind: "gmail.modify",
        changes: [undoArchive(HALL), undoArchive(LOOM)],
        unknown_message_ids: [],
      },
    ],
  ]);
});

test("host modify whose call failed ambiguously and whose narrowing then fails keeps exactly what it earned with its own unknown set: HALL undone, LOOM unknown, SWINE neither (#5604 B item 3)", async () => {
  // HALL changes; LOOM's call fails as a tool error, so it may have run, and SWINE is never sent; the narrowing fails.
  const narrowings: unknown[] = [];
  const f = fixture("allow", {
    state: (base) => ({
      ...base,
      narrowInverse: async (...[, , inverse]: Parameters<typeof base.narrowInverse>) => {
        narrowings.push(inverse);
        throw new Error("The narrowing could not be stored.");
      },
    }),
  });
  f.mailbox.script(`update_message_labels ${LOOM}`, { result: { isError: true } });
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL, LOOM, SWINE], remove_label_ids: ["INBOX"] },
  });
  const earned = {
    kind: "gmail.modify",
    changes: [undoArchive(HALL)],
    unknown_message_ids: [LOOM],
  };
  expect(
    [
      result as unknown,
      f.writes().map((request) => request.params.arguments?.messageId),
      narrowings,
    ],
    "HOST_PARTIAL_UNKNOWN_FALLBACK_ANSWER",
  ).toEqual([
    {
      ok: false,
      tool: "brain_google_gmail_modify",
      error: { code: "outcome_unknown", reason: "tool_error", message: expect.any(String) },
      partial: {
        changed_message_ids: [HALL],
        unchanged_message_ids: [SWINE],
        unknown_message_ids: [LOOM],
      },
    },
    [HALL, LOOM],
    [earned],
  ]);
  // The partial's own inverse, its unknown set included: LOOM stays unknown, and SWINE, never sent, is not.
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse]),
    "HOST_PARTIAL_UNKNOWN_FALLBACK_KEEPS_UNKNOWN",
  ).toEqual([["unknown", earned]]);
});

test("host draft update escalates unless brain-kit created the draft and it is unchanged since brain-kit last wrote it", async () => {
  const f = fixture("allow");
  // Created here: a later card-less update is reversible.
  const created = await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  });
  expect(created, "HOST_DRAFT_CREATE").toMatchObject({
    ok: true,
    admission: "policy",
    effect: "reversible",
    operation: "gmail.draft.save",
  });
  const id = (created as { result: { draft_id: string; fingerprint: string } }).result.draft_id;
  expect((created as { result: { fingerprint: string } }).result.fingerprint).toBe(
    await gmailDraftFingerprint(f.mailbox.drafts.get(id)!),
  );
  expect(
    gmailDraftProvenance(
      f.db,
      { sessionId: "ithaca", principalId: "odysseus", brainId: "brain", account: ACCOUNT },
      id,
    ),
  ).toEqual({
    createdByBrainKit: true,
    fingerprint: (created as { result: { fingerprint: string } }).result.fingerprint,
  });
  const updated = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "update", draft_id: id, body: "The ship sails at dawn." },
  });
  expect(updated, "HOST_DRAFT_OWN_UPDATE_REVERSIBLE").toMatchObject({
    ok: true,
    admission: "policy",
    effect: "reversible",
  });
  expect(f.cards).toHaveLength(0);
  // Edited outside brain-kit since: the fingerprint no longer matches, so the update escalates to a card.
  f.mailbox.drafts.get(id)!.plaintextBody = "Penelope changed this.";
  const escalated = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "update", draft_id: id, subject: "Ithaca at dawn" },
  });
  expect(escalated, "HOST_DRAFT_CHANGED_ESCALATES").toMatchObject({
    ok: true,
    admission: "card",
    effect: "irreversible",
  });
  expect(f.cards.map((card) => (card.input as { effect: string }).effect)).toEqual([
    "irreversible",
  ]);
  // A draft brain-kit did not create escalates too, and its update keeps the overwritten draft as the undo snapshot.
  const foreign = f.mailbox.seedDraft();
  expect(
    await f.call({
      tool: "brain_google_gmail_draft",
      input: { action: "update", draft_id: foreign, body: "The ship sails." },
    }),
    "HOST_DRAFT_FOREIGN_ESCALATES",
  ).toMatchObject({ ok: true, admission: "card", effect: "irreversible" });
  const rows = inverses(f.db);
  expect(
    rows.map((row) => [row.state, row.inverse.kind]),
    "HOST_DRAFT_INVERSES",
  ).toEqual([
    ["confirmed", "gmail.draft.delete"],
    ["confirmed", "gmail.draft.restore"],
    ["confirmed", "gmail.draft.restore"],
    ["confirmed", "gmail.draft.restore"],
  ]);
  expect(rows[3]!.snapshot, "HOST_DRAFT_UPDATE_SNAPSHOT").not.toBeNull();
  expect(
    JSON.parse(new TextDecoder().decode(rows[3]!.snapshot!)),
    "HOST_DRAFT_UPDATE_SNAPSHOT",
  ).toEqual({
    to: ["penelope@example.com"],
    cc: [],
    bcc: [],
    subject: "Ithaca",
    body: "The ship is ready.",
  });
});

test("host draft update escalates when the draft's own record names a key twice: that record is no proof of provenance (#5599 item 47)", async () => {
  const scope = {
    sessionId: "ithaca",
    principalId: "odysseus",
    brainId: "brain",
    account: ACCOUNT,
  };
  // JSON.parse keeps a key's last value and SQLite's JSON functions its first, so each record reads two ways.
  for (const [name, twice] of [
    [
      "created by brain-kit",
      (json: string) =>
        json.replace(
          '"created_by_brain_kit":true',
          '"created_by_brain_kit":false,"created_by_brain_kit":true',
        ),
    ],
    [
      "fingerprint",
      (json: string) =>
        json.replace(
          /"fingerprint":("[^"]+")/,
          `"fingerprint":"${"b".repeat(64)}","fingerprint":$1`,
        ),
    ],
  ] as const) {
    const f = fixture("allow");
    const created = await f.call({
      tool: "brain_google_gmail_draft",
      input: {
        action: "create",
        to: ["penelope@example.com"],
        subject: "Ithaca",
        body: "The ship is ready.",
      },
    });
    const id = (created as { result: { draft_id: string } }).result.draft_id;
    const stored = inverses(f.db)[0]!.inverse_json;
    expect(twice(stored), `PROBE_DRAFT_RECORD_NAMES_A_KEY_TWICE ${name}`).not.toBe(stored);
    f.db.query("UPDATE google_inverses SET inverse_json=?").run(twice(stored));
    expect(gmailDraftProvenance(f.db, scope, id), `DRAFT_TWICE_NO_PROVENANCE ${name}`).toEqual({
      createdByBrainKit: false,
      fingerprint: null,
    });
    // The update asks on a card, as for a draft brain-kit never created.
    expect(
      await f.call({
        tool: "brain_google_gmail_draft",
        input: { action: "update", draft_id: id, body: "The ship sails at dawn." },
      }),
      `DRAFT_TWICE_UPDATE_ESCALATES ${name}`,
    ).toMatchObject({ ok: true, admission: "card", effect: "irreversible" });
  }
});

test("host draft update escalates when the chat's newest draft record is JSON but not an object: provenance stops there and never trusts an older record (#5599 item 54)", async () => {
  const scope = {
    sessionId: "ithaca",
    principalId: "odysseus",
    brainId: "brain",
    account: ACCOUNT,
  };
  const create = (f: ReturnType<typeof fixture>, subject: string) =>
    f.call({
      tool: "brain_google_gmail_draft",
      input: {
        action: "create",
        to: ["penelope@example.com"],
        subject,
        body: "The ship is ready.",
      },
    });
  for (const probe of ["5", "[]", '"penelope"', "true", "null"]) {
    const f = fixture("allow");
    const created = await create(f, "Ithaca");
    const id = (created as { result: { draft_id: string } }).result.draft_id;
    // The older record proves brain-kit created this draft.
    expect(gmailDraftProvenance(f.db, scope, id), `PROBE_DRAFT_PROVENANCE ${probe}`).toMatchObject({
      createdByBrainKit: true,
    });
    await create(f, "Aeaea");
    // The newest record reads no way; only a bypassed check stores one that is not an object.
    f.db.exec("PRAGMA ignore_check_constraints=ON");
    try {
      f.db
        .query(
          "UPDATE google_inverses SET inverse_json=? WHERE decision_event_id=(SELECT max(decision_event_id) FROM google_inverses)",
        )
        .run(probe);
    } finally {
      f.db.exec("PRAGMA ignore_check_constraints=OFF");
    }
    expect(
      gmailDraftProvenance(f.db, scope, id),
      `DRAFT_NON_OBJECT_NO_PROVENANCE ${probe}`,
    ).toEqual({ createdByBrainKit: false, fingerprint: null });
    expect(
      await f.call({
        tool: "brain_google_gmail_draft",
        input: { action: "update", draft_id: id, body: "The ship sails at dawn." },
      }),
      `DRAFT_NON_OBJECT_UPDATE_ESCALATES ${probe}`,
    ).toMatchObject({ ok: true, admission: "card", effect: "irreversible" });
  }
});

test("host draft update escalates when the chat's newest draft record names a key twice: provenance stops there and never trusts an older record (#5599 item 57)", async () => {
  const scope = {
    sessionId: "ithaca",
    principalId: "odysseus",
    brainId: "brain",
    account: ACCOUNT,
  };
  const f = fixture("allow");
  const create = (subject: string) =>
    f.call({
      tool: "brain_google_gmail_draft",
      input: {
        action: "create",
        to: ["penelope@example.com"],
        subject,
        body: "The ship is ready.",
      },
    });
  const created = await create("Ithaca");
  const id = (created as { result: { draft_id: string } }).result.draft_id;
  // The older record proves brain-kit created this draft.
  expect(
    gmailDraftProvenance(f.db, scope, id),
    "PROBE_DRAFT_PROVENANCE_BEFORE_TWICE",
  ).toMatchObject({ createdByBrainKit: true });
  await create("Aeaea");
  // The newest record, another draft's, names a key twice. Its JSON.parse reading is that other draft's, so a reader
  // that let the duplicate through would skip it and trust the older record.
  const newest = inverses(f.db).at(-1)!.inverse_json;
  const twice = newest.replace(
    '"created_by_brain_kit":true',
    '"created_by_brain_kit":false,"created_by_brain_kit":true',
  );
  expect(twice, "PROBE_NEWEST_DRAFT_RECORD_NAMES_A_KEY_TWICE").not.toBe(newest);
  f.db
    .query(
      "UPDATE google_inverses SET inverse_json=? WHERE decision_event_id=(SELECT max(decision_event_id) FROM google_inverses)",
    )
    .run(twice);
  expect(gmailDraftProvenance(f.db, scope, id), "DRAFT_NEWEST_TWICE_NO_PROVENANCE").toEqual({
    createdByBrainKit: false,
    fingerprint: null,
  });
  expect(
    await f.call({
      tool: "brain_google_gmail_draft",
      input: { action: "update", draft_id: id, body: "The ship sails at dawn." },
    }),
    "DRAFT_NEWEST_TWICE_UPDATE_ESCALATES",
  ).toMatchObject({ ok: true, admission: "card", effect: "irreversible" });
});

test("host draft write Google refuses outright (401, 403) withdraws its prepared inverse; an ambiguous failure keeps it unknown (#5604 B item 7)", async () => {
  for (const [name, status, error, kept] of [
    ["a 403", 403, { code: "forbidden", reason: "http_403" }, []],
    ["a 401", 401, { code: "unavailable", reason: "revoked" }, []],
    ["a 500", 500, { code: "outcome_unknown", reason: "transient_http" }, ["unknown"]],
  ] as const) {
    const f = fixture("allow");
    f.mailbox.script("create_draft", { status });
    const result = await f.call(DRAFT_CREATE);
    expect(
      [result, f.writes().map((request) => request.params.name)],
      `HOST_DRAFT_REFUSAL_ANSWER ${name}`,
    ).toEqual([
      {
        ok: false,
        tool: "brain_google_gmail_draft",
        error: { ...error, message: expect.any(String) },
      },
      ["create_draft"],
    ]);
    // Google refused it, so the write cannot have happened: nothing can need its inverse. Anything ambiguous keeps it.
    expect(
      inverses(f.db).map((row) => row.state),
      `HOST_DRAFT_REFUSAL_INVERSE ${name}`,
    ).toEqual([...kept]);
  }
});

test("host draft write Google refused outright whose withdrawal is retried after the disconnect fence rose still withdraws it: a deletion passes the fence (#5604 B Q2)", async () => {
  const f = fixture("allow");
  f.db.exec(
    "CREATE TRIGGER google_withdraw_failure BEFORE DELETE ON google_inverses BEGIN SELECT RAISE(ABORT, 'withdraw failed'); END",
  );
  const retries = engineRetries((restore) => cleanup.push(restore));
  f.mailbox.script("create_draft", { status: 403 });
  expect(await f.call(DRAFT_CREATE), "FENCED_REFUSED_WITHDRAWAL_ANSWER").toMatchObject({
    ok: false,
    error: { code: "forbidden", reason: "http_403" },
  });
  expect(
    [inverses(f.db).map((row) => row.state), retries.pending()],
    "FENCED_REFUSED_WITHDRAWAL_RETRY_REGISTERED",
  ).toEqual([["prepared"], 1]);
  f.db.exec("DROP TRIGGER google_withdraw_failure");
  await f.host.fence();
  await retries.run();
  expect(inverses(f.db), "FENCED_REFUSED_WITHDRAWAL_RETRIED").toEqual([]);
});

test("host draft update Google refuses outright leaves the last confirmed fingerprint, so the same update runs again as it was classed before (#5604 B item 7)", async () => {
  const f = fixture("allow");
  const created = await f.call(DRAFT_CREATE);
  expect(created, "HOST_REFUSED_UPDATE_CREATE").toMatchObject({ ok: true, admission: "policy" });
  const id = (created as { result: { draft_id: string } }).result.draft_id;
  const update: GoogleToolCall = {
    tool: "brain_google_gmail_draft",
    input: { action: "update", draft_id: id, body: "The ship sails at dawn." },
  };
  f.mailbox.script("update_draft", { status: 403 });
  expect(await f.call(update), "HOST_REFUSED_UPDATE_ANSWER").toMatchObject({
    ok: false,
    error: { code: "forbidden", reason: "http_403" },
  });
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse.kind]),
    "HOST_REFUSED_UPDATE_WITHDRAWN",
  ).toEqual([["confirmed", "gmail.draft.delete"]]);
  // The refused update left no record in front of the create's: the retry is still brain-kit's own, unchanged draft.
  expect(await f.call(update), "HOST_REFUSED_UPDATE_RETRY_REVERSIBLE").toMatchObject({
    ok: true,
    admission: "policy",
    effect: "reversible",
  });
  expect(f.cards, "HOST_REFUSED_UPDATE_RETRY_NO_CARD").toEqual([]);
});

test("host draft update that would clear a field or drop an HTML part or attachments refuses before any card or write", async () => {
  for (const [name, draft, change, error] of [
    ["clear", {}, { body: "" }, { code: "invalid_input", reason: "update_would_clear" }],
    [
      "html",
      { htmlBody: "<p>The ship is ready.</p>" },
      { body: "The ship sails." },
      { code: "draft_not_displayable", reason: "update_draft_has_html" },
    ],
    [
      "attachments",
      { attachmentIds: ["map"] },
      { body: "The ship sails." },
      { code: "draft_not_displayable", reason: "update_draft_has_attachments" },
    ],
  ] as const) {
    const f = fixture();
    const id = f.mailbox.seedDraft(draft);
    expect(
      await f.call({
        tool: "brain_google_gmail_draft",
        input: { action: "update", draft_id: id, ...change },
      }),
      `HOST_UPDATE_REFUSES ${name}`,
    ).toMatchObject({ ok: false, error });
    expect([f.cards.length, f.writes().length], `HOST_UPDATE_REFUSES_BEFORE_CARD ${name}`).toEqual([
      0, 0,
    ]);
  }
});

test("host reply card shows the host-composed fields exactly and the original Google quotes apart, and create_draft gets only the host-composed fields", async () => {
  const f = fixture();
  const result = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "reply", message_id: HALL, body: "I am coming home." },
  });
  expect(result).toMatchObject({ ok: true, admission: "card" });
  expect(f.cards[0]!.input, "HOST_REPLY_CARD").toMatchObject({
    operation: "gmail.draft.save",
    payload: {
      action: "reply",
      draft_id: null,
      thread_id: HALL,
      message: {
        to: [{ address: "penelope@example.com", display_name: null }],
        cc: [],
        subject: "Re: The suitors",
        body_text: "I am coming home.",
        from: { address: ACCOUNT },
      },
      quoted_original: {
        appended_by: "google",
        message_id: HALL,
        body_text: "The suitors are still at the hall.",
      },
    },
  });
  expect(
    f.writes().map((request) => request.params.arguments),
    "HOST_REPLY_CREATE_DRAFT_INPUT",
  ).toEqual([
    {
      to: ["penelope@example.com"],
      subject: "Re: The suitors",
      body: "I am coming home.",
      replyToMessageId: HALL,
      includeSignature: false,
    },
  ]);
});

// ------------------------------------------------------------------ the turn's card-less budget (reversible_per_turn)

test("host card-less modify under reversible_per_turn charges each message once: two of two change card-less, three of two ask", async () => {
  const two = fixture("allow", { limits: { reversible_per_turn: 2 } });
  const both = await two.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL, SWINE], remove_label_ids: ["INBOX"] },
  });
  expect(both, "HOST_TURN_BUDGET_OWN_CHARGE_EXCLUDED").toEqual({
    ok: true,
    tool: "brain_google_gmail_modify",
    operation: "gmail.modify",
    effect: "reversible",
    admission: "policy",
    result: { message_ids: [HALL, SWINE], add_label_ids: [], remove_label_ids: ["INBOX"] },
  });
  expect([
    two.cards.length,
    two.writes().map((request) => request.params.arguments?.messageId),
  ]).toEqual([0, [HALL, SWINE]]);
  const three = fixture("allow", { limits: { reversible_per_turn: 2 } });
  const asked = await three.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL, LOOM, SWINE], remove_label_ids: ["INBOX"] },
  });
  expect(asked, "HOST_TURN_BUDGET_OVER_ASKS").toMatchObject({
    ok: true,
    admission: "card",
    result: { message_ids: [HALL, LOOM, SWINE] },
  });
  expect(three.cards).toHaveLength(1);
});

test("host modify whose messages already hold the change makes no request and charges nothing; a real archive after it stays card-less", async () => {
  const f = fixture("allow", { limits: { reversible_per_turn: 1 } });
  const noop = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL], add_label_ids: ["INBOX"] },
  });
  expect(noop, "HOST_NOOP_MODIFY").toMatchObject({
    ok: true,
    admission: "policy",
    result: { message_ids: [], add_label_ids: ["INBOX"] },
  });
  expect(f.writes(), "HOST_NOOP_NO_REQUEST").toEqual([]);
  const archive = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [SWINE], remove_label_ids: ["INBOX"] },
  });
  expect(archive, "HOST_NOOP_CHARGES_NOTHING").toMatchObject({
    ok: true,
    admission: "policy",
    result: { message_ids: [SWINE] },
  });
  expect(f.cards).toHaveLength(0);
  // The budget is now used: one more real change asks.
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
    }),
    "HOST_BUDGET_USED_ASKS",
  ).toMatchObject({ ok: true, admission: "card" });
});

test("host card-less modify re-checks every live guard before each later call: a routing change after the first message stops the rest", async () => {
  let f: ReturnType<typeof fixture> | undefined;
  f = fixture("allow", {
    onCall: (name) => {
      if (name === "update_message_labels") f!.route("recipient_restricted");
    },
  });
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL, SWINE], remove_label_ids: ["INBOX"] },
  });
  expect(result, "HOST_LATER_CALL_RECHECKED").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "recipient_restricted" },
    partial: {
      changed_message_ids: [HALL],
      unchanged_message_ids: [SWINE],
      unknown_message_ids: [],
    },
  });
  expect(f.writes().map((request) => request.params.arguments?.messageId)).toEqual([HALL]);
});

test("host modify that needs no call still passes the live checks at the final boundary: a routing change refuses it", async () => {
  const f = fixture("allow");
  f.route("recipient_restricted");
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL], add_label_ids: ["INBOX"] },
    }),
    "HOST_NOOP_LIVE_CHECK",
  ).toMatchObject({ ok: false, error: { code: "policy_denied", reason: "recipient_restricted" } });
  expect([f.writes().length, inverses(f.db).length], "HOST_NOOP_REFUSAL_WITHDRAWS").toEqual([0, 0]);
});

// ------------------------------------------------------------------ drafts: undo and the id Google returned

test("host draft update that sets a field the draft holds empty asks, records no executable inverse, and card and result say undo is unavailable", async () => {
  const f = fixture("allow");
  const created = await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  });
  const id = (created as { result: { draft_id: string } }).result.draft_id;
  const undo = { reason: "undo_would_clear", fields: ["cc"] };
  const updated = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "update", draft_id: id, cc: ["eurycleia@example.com"] },
  });
  expect(updated, "HOST_UNDO_UNAVAILABLE_RESULT").toMatchObject({
    ok: true,
    admission: "card",
    effect: "irreversible",
    result: { draft_id: id, undo_unavailable: undo },
  });
  expect(valid(updated as GoogleToolResult), "HOST_UNDO_UNAVAILABLE_SCHEMA").toBe(true);
  expect(
    f.cards.map((card) => card.input),
    "HOST_UNDO_UNAVAILABLE_CARD",
  ).toMatchObject([
    { effect: "irreversible", payload: { action: "update", draft_id: id, undo_unavailable: undo } },
  ]);
  const row = inverses(f.db).at(-1)!;
  expect(
    [row.state, row.inverse.kind, row.inverse.undo_unavailable, row.snapshot],
    "HOST_UNDO_NO_EXECUTABLE_INVERSE",
  ).toEqual(["confirmed", "gmail.draft.restore", undo, null]);
});

test("host draft create whose read-back fails is unconfirmed but keeps the draft id Google returned, in the result and as an unverified inverse target", async () => {
  const f = fixture("allow");
  f.mailbox.script("get_draft", { result: { isError: true } });
  const result = await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  });
  const id = [...f.mailbox.drafts.keys()][0]!;
  expect(result, "HOST_DRAFT_ID_KEPT").toEqual({
    ok: false,
    tool: "brain_google_gmail_draft",
    error: { code: "outcome_unknown", reason: "write_unconfirmed", message: expect.any(String) },
    draft_id: id,
  });
  expect(valid(result), "HOST_DRAFT_ID_KEPT_SCHEMA").toBe(true);
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse]),
    "HOST_DRAFT_ID_UNVERIFIED_TARGET",
  ).toEqual([
    [
      "unknown",
      { kind: "gmail.draft.delete", created_by_brain_kit: true, result: { id, verified: false } },
    ],
  ]);
  // Known but unverified: a later update of it escalates.
  expect(
    gmailDraftProvenance(
      f.db,
      { sessionId: "ithaca", principalId: "odysseus", brainId: "brain", account: ACCOUNT },
      id,
    ),
  ).toEqual({ createdByBrainKit: true, fingerprint: null });
});

test("host write Google confirmed whose undo record fails answers recording_unavailable, not outcome_unknown, and keeps a draft's id in the answer and its record (#5577)", async () => {
  for (const name of ["modify", "draft create"] as const) {
    const f = fixture("allow");
    // Google's change is confirmed; only the host's confirmation of its inverse fails.
    f.db.exec(
      `CREATE TRIGGER google_confirm_failure BEFORE UPDATE ON google_inverses WHEN NEW.state='confirmed' BEGIN SELECT RAISE(ABORT,'confirm failed'); END`,
    );
    const result = await f.call(
      name === "modify"
        ? {
            tool: "brain_google_gmail_modify",
            input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
          }
        : {
            tool: "brain_google_gmail_draft",
            input: {
              action: "create",
              to: ["penelope@example.com"],
              subject: "Ithaca",
              body: "The ship is ready.",
            },
          },
    );
    const id = [...f.mailbox.drafts.keys()][0];
    expect(result, `HOST_CONFIRMED_UNRECORDED_ANSWER ${name}`).toEqual({
      ok: false,
      tool: name === "modify" ? "brain_google_gmail_modify" : "brain_google_gmail_draft",
      error: {
        code: "unavailable",
        reason: "recording_unavailable",
        message: "Gmail made this change, but its undo record could not be kept. Do not repeat it.",
      },
      ...(name === "modify" ? {} : { draft_id: id }),
    });
    expect(valid(result), `HOST_CONFIRMED_UNRECORDED_SCHEMA ${name}`).toBe(true);
    // Never executable, and the record keeps what Google confirmed: every changed message, or the draft's id.
    expect(
      inverses(f.db).map((row) => [row.state, row.inverse]),
      `HOST_CONFIRMED_UNRECORDED_RECORD ${name}`,
    ).toEqual([
      [
        "unknown",
        name === "modify"
          ? { kind: "gmail.modify", changes: [undoArchive(HALL)], unknown_message_ids: [] }
          : {
              kind: "gmail.draft.delete",
              created_by_brain_kit: true,
              result: { id, verified: false },
            },
      ],
    ]);
    if (name === "modify")
      expect(
        f.mailbox.messages.get(HALL)!.labelIds,
        "HOST_CONFIRMED_UNRECORDED_CHANGE_MADE",
      ).not.toContain("INBOX");
  }
  // A modify whose messages already hold the change sent nothing: a failed confirmation claims no change and keeps no record.
  const noop = fixture("allow");
  noop.db.exec(
    `CREATE TRIGGER google_confirm_failure BEFORE UPDATE ON google_inverses WHEN NEW.state='confirmed' BEGIN SELECT RAISE(ABORT,'confirm failed'); END`,
  );
  expect(
    [
      await noop.call({
        tool: "brain_google_gmail_modify",
        input: { message_ids: [HALL], add_label_ids: ["INBOX"] },
      }),
      noop.writes().length,
      inverses(noop.db),
    ],
    "HOST_NOOP_UNRECORDED_CLAIMS_NOTHING",
  ).toEqual([
    {
      ok: false,
      tool: "brain_google_gmail_modify",
      error: {
        code: "unavailable",
        reason: "state_unavailable",
        message: "Google write preparation or state failed; nothing was changed.",
      },
    },
    0,
    [],
  ]);
});

test("host write whose confirmation committed before its reply was lost answers its success with its record kept; a row it cannot read back takes the fallback (#5592)", async () => {
  for (const name of ["modify", "draft create"] as const) {
    for (const readBack of ["read", "unreadable"] as const) {
      // The confirmation commits, and its reply is lost.
      const f = fixture("allow", {
        state: (base) => ({
          ...base,
          confirmInverse: async (...args: Parameters<typeof base.confirmInverse>) => {
            await base.confirmInverse(...args);
            throw new Error("confirmation reply lost");
          },
          ...(readBack === "unreadable"
            ? {
                inverseState: async () => {
                  throw new Error("read-back failed");
                },
              }
            : {}),
        }),
      });
      const result = await f.call(
        name === "modify"
          ? {
              tool: "brain_google_gmail_modify",
              input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
            }
          : {
              tool: "brain_google_gmail_draft",
              input: {
                action: "create",
                to: ["penelope@example.com"],
                subject: "Ithaca",
                body: "The ship is ready.",
              },
            },
      );
      const id = [...f.mailbox.drafts.keys()][0];
      const draft = id ? await gmailDraftFingerprint(f.mailbox.drafts.get(id)!) : undefined;
      if (readBack === "read") {
        const answered: unknown = "result" in result ? result.result : null;
        expect([result.ok, valid(result), answered], `HOST_LOST_REPLY_SUCCESS ${name}`).toEqual([
          true,
          true,
          name === "modify"
            ? { message_ids: [HALL], add_label_ids: [], remove_label_ids: ["INBOX"] }
            : { draft_id: id, fingerprint: draft },
        ]);
        // The record is the confirmed one the commit made: a draft's keeps its fingerprint, so its provenance stands.
        expect(
          inverses(f.db).map((row) => [row.state, row.inverse]),
          `HOST_LOST_REPLY_RECORD_CONFIRMED ${name}`,
        ).toEqual([
          [
            "confirmed",
            name === "modify"
              ? { kind: "gmail.modify", changes: [undoArchive(HALL)] }
              : {
                  kind: "gmail.draft.delete",
                  created_by_brain_kit: true,
                  result: { id, fingerprint: draft },
                },
          ],
        ]);
      } else {
        expect(result, `HOST_LOST_REPLY_UNREAD_FALLBACK ${name}`).toEqual({
          ok: false,
          tool: name === "modify" ? "brain_google_gmail_modify" : "brain_google_gmail_draft",
          error: {
            code: "unavailable",
            reason: "recording_unavailable",
            message:
              "Gmail made this change, but its undo record could not be kept. Do not repeat it.",
          },
          ...(name === "modify" ? {} : { draft_id: id }),
        });
        // The confirmation had committed (#5604 B item 6): a modify's record is marked unknown and keeps the undo
        // Google confirmed; a draft's stays confirmed, its fingerprint kept, since the unverified mark downgrades only
        // a record that is not confirmed.
        expect(
          inverses(f.db).map((row) => [row.state, row.inverse]),
          `HOST_LOST_REPLY_UNREAD_RECORD ${name}`,
        ).toEqual([
          name === "modify"
            ? ["unknown", { kind: "gmail.modify", changes: [undoArchive(HALL)] }]
            : [
                "confirmed",
                {
                  kind: "gmail.draft.delete",
                  created_by_brain_kit: true,
                  result: { id, fingerprint: draft },
                },
              ],
        ]);
      }
    }
  }
});

test("host write whose confirmation committed another fingerprint before its reply was lost is not read back as confirmed (#5604 B item 5)", async () => {
  // The confirmation commits a fingerprint other than this write's, and its reply is lost.
  const f = fixture("allow", {
    state: (base) => ({
      ...base,
      confirmInverse: async (
        ...[sessionId, inverseId, result]: Parameters<typeof base.confirmInverse>
      ) => {
        await base.confirmInverse(
          sessionId,
          inverseId,
          result && { ...result, fingerprint: "0".repeat(64) },
        );
        throw new Error("confirmation reply lost");
      },
    }),
  });
  const result = await f.call(DRAFT_CREATE);
  const id = [...f.mailbox.drafts.keys()][0];
  expect(result, "HOST_LOST_REPLY_FINGERPRINT_MISMATCH").toEqual({
    ok: false,
    tool: "brain_google_gmail_draft",
    error: {
      code: "unavailable",
      reason: "recording_unavailable",
      message: "Gmail made this change, but its undo record could not be kept. Do not repeat it.",
    },
    draft_id: id,
  });
  // The record another fingerprint confirmed leaves confirmed as a prepared one would (#5604 item 35): unknown, so
  // never offered for undo, with the draft's id kept unverified.
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse.result]),
    "HOST_LOST_REPLY_FINGERPRINT_MISMATCH_RECORD",
  ).toEqual([["unknown", { id, verified: false }]]);
});

// ------------------------------------------------------------------ Google's confirmation: the audit names what was sent

test("host confirmation audit records Allow once only when it was sent: a turn that ends before the answer withholds it and says why", async () => {
  let armed = false;
  const f = fixture("ask", {
    onCall: (name) => {
      if (name === "update_message_labels") armed = true;
    },
  });
  f.mailbox.script(`update_message_labels ${HALL}`, { result: prompt() });
  // The turn ends after the confirmation was decided and before its answer goes (the continuation's token wait).
  f.beforeToken(() => {
    if (armed) f.end();
  });
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
  });
  expect(result, "HOST_CONFIRM_WITHHELD").toMatchObject({
    ok: false,
    error: { reason: "cancelled" },
  });
  expect(
    f.writes().map((request) => request.params.inputResponses ?? null),
    "HOST_CONFIRM_NO_ANSWER_SENT",
  ).toEqual([null]);
  expect(
    f.audits.map((audit) => audit.confirmations),
    "HOST_CONFIRM_AUDIT_WITHHELD",
  ).toEqual([
    [
      {
        tool: "update_message_labels",
        choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
        answeredBy: "card",
        choice: null,
        reason: "cancelled",
        withheld: true,
      },
    ],
  ]);
});

test("host confirmation audit records a repeated prompt and an unreadable one, with no Google text", async () => {
  const repeated = fixture("ask");
  repeated.mailbox.script(
    `update_message_labels ${HALL}`,
    { result: prompt() },
    { result: prompt(["ALLOW_ONCE", "DENY_ONCE"]) },
  );
  expect(
    await repeated.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
    }),
  ).toMatchObject({
    ok: false,
    error: { code: "outcome_unknown", reason: "confirmation_repeated" },
  });
  expect(
    repeated.audits.map((audit) => audit.confirmations),
    "HOST_CONFIRM_AUDIT_REPEATED",
  ).toEqual([
    [
      {
        tool: "update_message_labels",
        choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
        answeredBy: "card",
        choice: "ALLOW_ONCE",
        reason: null,
      },
      {
        tool: "update_message_labels",
        choices: ["ALLOW_ONCE", "DENY_ONCE"],
        answeredBy: "none",
        choice: null,
        reason: "confirmation_repeated",
      },
    ],
  ]);
  const unreadable = fixture("allow");
  unreadable.mailbox.script(`update_message_labels ${HALL}`, {
    result: { resultType: "input_required", requestState: " loom / 12 ", content: [] },
  });
  expect(
    await unreadable.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
    }),
  ).toMatchObject({
    ok: false,
    error: { code: "approval_denied", reason: "confirmation_unreadable" },
  });
  expect(
    unreadable.audits.map((audit) => audit.confirmations),
    "HOST_CONFIRM_AUDIT_UNREADABLE",
  ).toEqual([
    [
      {
        tool: "update_message_labels",
        choices: [],
        answeredBy: "none",
        choice: null,
        reason: "confirmation_unreadable",
      },
    ],
  ]);
  expect(JSON.stringify([...repeated.audits, ...unreadable.audits])).not.toContain(
    "Penelope waits",
  );
});

test("engine confirmation hook never answers Allow once for an edited, declined or card-less call, and records an answer only once it is sent", () => {
  const metadata = { tool: "update_message_labels" as const, choices: ["ALLOW_ONCE", "DENY_ONCE"] };
  const request = {
    ...metadata,
    arguments: { messageId: "19a0c3d2e4f50601", removeLabelIds: ["INBOX"] },
  };
  const approved = { answer: "allow", edited: false } as const;
  for (const [name, state, reason] of [
    ["edited", { admission: "card", card: { answer: "allow", edited: true } }, "edited"],
    ["declined", { admission: "card", card: { answer: "deny", edited: false } }, "declined"],
    ["card never shown", { admission: "card", card: null }, "card_less"],
    ["policy", { admission: "policy", card: approved }, "card_less"],
    ["remembered approval", { admission: "remembered_approval", card: approved }, "card_less"],
    ["session allowance", { admission: "session_allowance", card: approved }, "card_less"],
  ] as const satisfies readonly (readonly [string, GmailWriteConfirmationState, string])[]) {
    const audit: Partial<GoogleCallAudit> = {};
    let checks = 0;
    const hooks = googleWriteConfirmations({
      state: () => state,
      current: () => {
        checks++;
        return null;
      },
      audit,
    });
    expect(hooks.confirm(request), `ENGINE_CONFIRM_REFUSES ${name}`).toEqual(
      GMAIL_CONFIRMATION_NOT_SHOWN,
    );
    expect(hooks.answer(), `ENGINE_NO_ANSWER_UNCONFIRMED ${name}`).toMatchObject({
      reason: "missing_confirmation",
    });
    expect([checks, audit.confirmations], `ENGINE_CONFIRM_AUDIT ${name}`).toEqual([
      0,
      [{ ...metadata, answeredBy: "none", choice: null, reason }],
    ]);
  }
  // Control: this call's own approved, unedited card is answered, recorded as sent only once the answer's check passes.
  const audit: Partial<GoogleCallAudit> = {};
  let late: GoogleError | null = null;
  const hooks = googleWriteConfirmations({
    state: () => ({ admission: "card", card: approved }),
    current: () => late,
    audit,
  });
  expect(hooks.confirm(request), "ENGINE_CONFIRM_APPROVED").toBeNull();
  expect(audit.confirmations![0], "ENGINE_CONFIRM_NOT_YET_SENT").toMatchObject({
    answeredBy: "none",
    choice: null,
  });
  expect(hooks.answer(), "ENGINE_ANSWER_SENT").toBeNull();
  expect(audit.confirmations![0], "ENGINE_ANSWER_RECORDED").toEqual({
    ...metadata,
    answeredBy: "card",
    choice: "ALLOW_ONCE",
    reason: null,
  });
  // A failing check at the decision chooses nothing: declined, with why.
  late = { code: "policy_denied", reason: "safety_changed", message: "Safety changed." };
  expect(hooks.confirm(request)).toEqual(late);
  // An allowed answer a failing last check withholds, or that fails before it leaves, is withheld under the rule an
  // approval's follows (#5576, #5599 item 49): the card that chose it, no choice, and why.
  late = null;
  expect(hooks.confirm(request)).toBeNull();
  late = { code: "policy_denied", reason: "cancelled", message: "Cancelled." };
  expect(hooks.answer(), "ENGINE_ANSWER_WITHHELD").toEqual(late);
  late = null;
  expect(hooks.confirm(request)).toBeNull();
  hooks.unsent({ code: "unavailable", reason: "token_unavailable", message: "No token." });
  expect(audit.confirmations!.slice(1), "ENGINE_WITHHELD_AUDIT").toEqual([
    { ...metadata, answeredBy: "none", choice: null, reason: "safety_changed" },
    { ...metadata, answeredBy: "card", choice: null, reason: "cancelled", withheld: true },
    { ...metadata, answeredBy: "card", choice: null, reason: "token_unavailable", withheld: true },
  ]);
  // The event's schema takes a withheld confirmation, and still reads one recorded before as `none`.
  const spec = GOVERNANCE_EVENT_SCHEMAS.google_call.payload;
  const line = {
    tool: "brain_google_gmail_modify",
    operation: "gmail.modify",
    view: null,
    outcome: "returned",
    code: null,
    reason: null,
  } as const;
  expect(
    [
      spec.safeParse({ ...line, confirmations: audit.confirmations }).success,
      spec.safeParse({
        ...line,
        confirmations: [{ ...metadata, answeredBy: "none", choice: null, reason: "cancelled" }],
      }).success,
    ],
    "SCHEMA_CONFIRMATION_WITHHELD_READS",
  ).toEqual([true, true]);
});

// ------------------------------------------------------------------ the undo snapshot must be one update_draft takes

test("host update of a long reply whose stored quote update_draft cannot take back asks, keeps no snapshot, and card and result say undo is unavailable", async () => {
  const f = fixture("allow");
  const created = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "reply", message_id: HALL, body: "o".repeat(GMAIL_LIMITS.draftBodyChars) },
  });
  expect(created, "HOST_LONG_REPLY_SAVED").toMatchObject({
    ok: true,
    admission: "policy",
    effect: "reversible",
  });
  const id = (created as { result: { draft_id: string } }).result.draft_id;
  const undo = { reason: "snapshot_not_restorable", fields: ["body"] };
  const updated = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "update", draft_id: id, body: "The ship sails at dawn." },
  });
  expect(updated, "HOST_SNAPSHOT_UNRESTORABLE_RESULT").toMatchObject({
    ok: true,
    admission: "card",
    effect: "irreversible",
    result: { draft_id: id, undo_unavailable: undo },
  });
  expect(valid(updated as GoogleToolResult), "HOST_SNAPSHOT_UNRESTORABLE_SCHEMA").toBe(true);
  expect(
    f.cards.map((card) => card.input),
    "HOST_SNAPSHOT_UNRESTORABLE_CARD",
  ).toMatchObject([
    { effect: "irreversible", payload: { action: "update", draft_id: id, undo_unavailable: undo } },
  ]);
  const row = inverses(f.db).at(-1)!;
  expect(
    [row.state, row.inverse.kind, row.inverse.undo_unavailable, row.snapshot],
    "HOST_SNAPSHOT_NO_EXECUTABLE_INVERSE",
  ).toEqual(["confirmed", "gmail.draft.restore", undo, null]);
});

// ------------------------------------------------------------------ Google's confirmation: an allowed answer that never left

test("host confirmation whose allowed answer never leaves did not run: the turn's abort or a credential failure withdraws the inverse and settles the audit", async () => {
  for (const [name, fail, error] of [
    ["cancelled", (f: ReturnType<typeof fixture>) => f.abort(), { reason: "cancelled" }],
    [
      "credential",
      () => {
        throw new GoogleTokenError("refresh_refused");
      },
      { code: "unavailable", reason: "refresh_refused" },
    ],
  ] as const) {
    let armed = false;
    const f: ReturnType<typeof fixture> = fixture("ask", {
      onCall: (tool) => {
        if (tool === "create_draft") armed = true;
      },
    });
    f.mailbox.script("create_draft", { result: prompt() });
    // The owner approved the card; Google asks to confirm; the answer's token wait ends the call.
    f.beforeToken(() => {
      if (armed) fail(f);
    });
    const result = await f.call({
      tool: "brain_google_gmail_draft",
      input: {
        action: "create",
        to: ["penelope@example.com"],
        subject: "Ithaca",
        body: "The ship is ready.",
      },
    });
    expect(result, `HOST_UNSENT_NOT_RUN ${name}`).toMatchObject({ ok: false, error });
    expect(
      (result as { error: GoogleError }).error.code,
      `HOST_UNSENT_NOT_UNKNOWN ${name}`,
    ).not.toBe("outcome_unknown");
    expect(
      f.writes().map((request) => request.params.inputResponses ?? null),
      `HOST_UNSENT_NO_ANSWER ${name}`,
    ).toEqual([null]);
    expect(
      [inverses(f.db), f.mailbox.drafts.size],
      `HOST_UNSENT_INVERSE_WITHDRAWN ${name}`,
    ).toEqual([[], 0]);
    expect(
      f.audits.map((audit) => audit.confirmations),
      `HOST_UNSENT_AUDIT_SETTLED ${name}`,
    ).toEqual([
      [
        {
          tool: "create_draft",
          choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
          answeredBy: "card",
          choice: null,
          reason: error.reason,
          withheld: true,
        },
      ],
    ]);
  }
});

test("host modify whose allowed answer never leaves keeps what changed, reports that message unchanged, and settles the audit", async () => {
  let armed = false;
  const f: ReturnType<typeof fixture> = fixture("ask", {
    onCall: (tool) => {
      if (tool === "update_message_labels" && f.writes().length === 2) armed = true;
    },
  });
  f.mailbox.script(`update_message_labels ${SWINE}`, { result: prompt() });
  f.beforeToken(() => {
    if (armed) f.abort();
  });
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL, SWINE, BOW], remove_label_ids: ["INBOX"] },
  });
  expect(result, "HOST_MODIFY_UNSENT_UNCHANGED").toMatchObject({
    ok: false,
    error: { reason: "cancelled" },
    partial: {
      changed_message_ids: [HALL],
      unchanged_message_ids: [SWINE, BOW],
      unknown_message_ids: [],
    },
  });
  expect((result as { error: GoogleError }).error.code, "HOST_MODIFY_UNSENT_NOT_UNKNOWN").not.toBe(
    "outcome_unknown",
  );
  expect(valid(result), "HOST_MODIFY_UNSENT_SCHEMA").toBe(true);
  expect(
    f
      .writes()
      .map((request) => [
        request.params.arguments?.messageId,
        request.params.inputResponses ?? null,
      ]),
  ).toEqual([
    [HALL, null],
    [SWINE, null],
  ]);
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse]),
    "HOST_MODIFY_UNSENT_EARNED_ONLY",
  ).toEqual([
    [
      "confirmed",
      {
        kind: "gmail.modify",
        changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }],
        unknown_message_ids: [],
      },
    ],
  ]);
  expect(
    f.audits.map((audit) => audit.confirmations),
    "HOST_MODIFY_UNSENT_AUDIT",
  ).toEqual([
    [
      {
        tool: "update_message_labels",
        choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
        answeredBy: "card",
        choice: null,
        reason: "cancelled",
        withheld: true,
      },
    ],
  ]);
  // Control: a failed call that may have run (a tool error after it was sent) leaves its message unknown, and the whole answer is unknown.
  const ran = fixture("allow");
  ran.mailbox.script(`update_message_labels ${SWINE}`, { result: { isError: true } });
  expect(
    await ran.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL, SWINE, BOW], remove_label_ids: ["INBOX"] },
    }),
    "HOST_MODIFY_MAY_HAVE_RUN_UNKNOWN",
  ).toMatchObject({
    ok: false,
    error: { code: "outcome_unknown", reason: "tool_error" },
    partial: {
      changed_message_ids: [HALL],
      unchanged_message_ids: [BOW],
      unknown_message_ids: [SWINE],
    },
  });
});

// ------------------------------------------------------------------ bounds and concurrency

test("a write's confirmation audit keeps at most 26 entries, and the governance schema takes an undo's 51 and refuses 52", () => {
  const metadata = { tool: "update_message_labels" as const, choices: ["ALLOW_ONCE", "DENY_ONCE"] };
  const request = {
    ...metadata,
    arguments: { messageId: "19a0c3d2e4f50601", removeLabelIds: ["INBOX"] },
  };
  const audit: Partial<GoogleCallAudit> = {};
  const hooks = googleWriteConfirmations({
    state: () => ({ admission: "card", card: { answer: "allow", edited: false } }),
    current: () => null,
    audit,
  });
  for (let i = 0; i < 27; i++) {
    expect(hooks.confirm(request)).toBeNull();
    // The bound limits the record, never the answer.
    expect(hooks.answer(), `ENGINE_ANSWER_PAST_BOUND ${i + 1}`).toBeNull();
  }
  expect(audit.confirmations, "ENGINE_CONFIRMATIONS_BOUNDED").toHaveLength(26);
  const spec = GOVERNANCE_EVENT_SCHEMAS.google_call.payload;
  const base = {
    tool: "brain_google_gmail_modify",
    operation: "gmail.modify",
    view: null,
    outcome: "returned",
    code: null,
    reason: null,
  } as const;
  expect(
    spec.safeParse({ ...base, confirmations: audit.confirmations }).success,
    "SCHEMA_CONFIRMATIONS_26_ACCEPTED",
  ).toBe(true);
  // A trash's undo confirms two requests for each of its 25 messages (#6003).
  const many = (count: number) =>
    spec.safeParse({ ...base, confirmations: Array(count).fill(audit.confirmations![0]) }).success;
  expect([many(51), many(52)], "SCHEMA_CONFIRMATIONS_51_ACCEPTED_52_REFUSED").toEqual([
    true,
    false,
  ]);
});

test("host concurrent card-less modifies in one turn share reversible_per_turn: one of two-message pairs runs card-less under a budget of two, the other asks", async () => {
  const f = fixture("allow", { limits: { reversible_per_turn: 2 } });
  const [first, second] = await Promise.all([
    f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL, SWINE], remove_label_ids: ["INBOX"] },
    }),
    f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [LOOM, BOW], remove_label_ids: ["INBOX"] },
    }),
  ]);
  expect(
    [first, second]
      .map(
        (result) =>
          (result as { ok: boolean; admission?: string }).ok &&
          (result as { admission: string }).admission,
      )
      .sort(),
    "HOST_CONCURRENT_BUDGET_SHARED",
  ).toEqual(["card", "policy"]);
  expect(f.cards, "HOST_CONCURRENT_ONE_CARD").toHaveLength(1);
  expect(
    f
      .writes()
      .map((request) => request.params.arguments?.messageId)
      .sort(),
    "HOST_CONCURRENT_EACH_MESSAGE_ONCE",
  ).toEqual([HALL, LOOM, SWINE, BOW].sort());
});

// ------------------------------------------------------------------ #4214: send and trash

/** The test's own canonical form of a sent input: keys sorted at every level, written here rather than taken from production. */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${sortedJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
type SendCardInput = {
  operation: string;
  effect: string;
  payload: {
    draft_id: string;
    thread_id: string | null;
    include_signature: false;
    message: {
      digest: string;
      to: { address: string }[];
      cc: { address: string }[];
      bcc: { address: string }[];
      subject: string | null;
      body_text: string;
      reply_to: unknown[];
    };
  };
};
const SEND_FIELDS = {
  toRecipients: ["penelope@example.com"],
  ccRecipients: ["telemachus@example.com"],
  bccRecipients: [],
  subject: "Re: The suitors",
  plaintextBody: "Keep the suitors at the hall.\r\nO.",
};
const sendCall = (draftId: string): GoogleToolCall => ({
  tool: "brain_google_gmail_send",
  input: { draft_id: draftId },
});

test("host send whose digest confirmation committed before the ledger failed to close answers its success, and the failure is reported (#5604 item 34)", async () => {
  const f = fixture("allow");
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  // Closing the host's ledger fails once its digest is recorded as sent: after the confirmation committed.
  const close = Database.prototype.close;
  let failed = 0;
  const spy = spyOn(Database.prototype, "close").mockImplementation(function (
    this: Database,
    ...args: Parameters<Database["close"]>
  ) {
    let sent = false;
    if (this.filename === f.ledgerPath)
      try {
        sent = !!this.query("SELECT 1 FROM sent_digests WHERE state='sent'").get();
      } catch {
        /* Not the digest store. */
      }
    close.apply(this, args);
    if (!sent) return;
    failed++;
    throw new Error("The ledger could not be closed.");
  });
  cleanup.push(() => spy.mockRestore());
  // The fixture's ledger reports with its default, a warning.
  const warnings: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation((message: unknown) => {
    warnings.push(String(message));
  });
  cleanup.push(() => warn.mockRestore());
  const result = await f.call(sendCall(draftId));
  spy.mockRestore();
  warn.mockRestore();
  expect(result, "HOST_SEND_CLOSE_FAILED_SUCCESS").toMatchObject({
    ok: true,
    tool: "brain_google_gmail_send",
    operation: "gmail.draft.send",
    result: { draft_id: draftId, thread_id: HALL },
  });
  const digest = (f.cards[0]!.input as SendCardInput).payload.message.digest;
  expect(
    [failed, f.ledger.sentDigest(ACCOUNT, digest), f.mailbox.sent.length],
    "HOST_SEND_CLOSE_FAILED_RECORDED_SENT",
  ).toEqual([1, "sent", 1]);
  expect(warnings, "HOST_SEND_CLOSE_FAILED_REPORTED").toEqual([
    "The Google ledger could not be closed after its operation (Error); the operation's own outcome stands.",
  ]);
});

test("host send: one card with exactly the send_message fields, one send, the digest recorded, and the draft left in place never sent again unchanged", async () => {
  const f = fixture("allow");
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  const result = await f.call(sendCall(draftId));
  expect(result, "HOST_SEND_ONE_CARD").toMatchObject({
    ok: true,
    tool: "brain_google_gmail_send",
    operation: "gmail.draft.send",
    effect: "irreversible",
    admission: "card",
    result: { draft_id: draftId, thread_id: HALL },
  });
  expect(valid(result)).toBe(true);
  expect(f.cards, "HOST_SEND_CARD").toHaveLength(1);
  const card = f.cards[0]!.input as SendCardInput;
  const expected = {
    to: ["penelope@example.com"],
    cc: ["telemachus@example.com"],
    subject: "Re: The suitors",
    body: "Keep the suitors at the hall.\nO.",
    replyThreadId: HALL,
    includeSignature: false,
  };
  expect(f.mailbox.sent, "HOST_SEND_EXACT").toEqual([expected]);
  expect(card.payload, "HOST_SEND_CARD_SHOWS_INPUT").toMatchObject({
    draft_id: draftId,
    thread_id: HALL,
    include_signature: false,
    message: {
      to: [{ address: "penelope@example.com" }],
      cc: [{ address: "telemachus@example.com" }],
      bcc: [],
      reply_to: [],
      subject: "Re: The suitors",
      body_text: "Keep the suitors at the hall.\nO.",
    },
  });
  expect(card.payload.message.digest, "HOST_SEND_DIGEST_EQUALS_SHOWN").toBe(
    sha256(sortedJson(f.writes()[0]!.params.arguments)),
  );
  expect(
    f.ledger.sentDigest(ACCOUNT, card.payload.message.digest),
    "HOST_SEND_DIGEST_RECORDED",
  ).toBe("sent");
  expect(
    [f.mailbox.drafts.has(draftId), f.db.query("SELECT COUNT(*) n FROM google_send_locks").get()],
    "HOST_SEND_DRAFT_STAYS_LOCK_RELEASED",
  ).toEqual([true, { n: 0 }]);
  expect(f.audits.at(-1)?.reason ?? null, "HOST_SEND_NO_CLEANUP_AUDIT").toBeNull();
  // The draft left in place, sent again unchanged: refused before any card, nothing sent.
  const again = await f.call(sendCall(draftId));
  expect(again, "HOST_SEND_SECOND_REFUSED").toEqual({
    ok: false,
    tool: "brain_google_gmail_send",
    error: expect.objectContaining({ code: "already_sent", reason: "digest_recorded" }),
  });
  // The same fields from another draft are the same input.
  expect(
    await f.call(sendCall(f.mailbox.seedDraft(SEND_FIELDS))),
    "HOST_SEND_SAME_FIELDS_OTHER_DRAFT",
  ).toMatchObject({ ok: false, error: { code: "already_sent" } });
  expect([f.cards.length, f.mailbox.sent.length], "HOST_SEND_SECOND_NO_CARD_NO_SEND").toEqual([
    1, 1,
  ]);
  // An edited draft is new input: one more card, one more send.
  f.mailbox.drafts.get(draftId)!.plaintextBody = "Keep the suitors at the hall until dusk.";
  expect(await f.call(sendCall(draftId)), "HOST_SEND_EDITED_DRAFT_SENDS").toMatchObject({
    ok: true,
    admission: "card",
  });
  expect([f.cards.length, f.mailbox.sent.length]).toEqual([2, 2]);
});

test("host send whose outcome is unknown keeps its digest pending: it is never sent again, and the answer says it may have gone", async () => {
  const f = fixture();
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  f.mailbox.script("send_message", { status: 503 });
  const result = await f.call(sendCall(draftId));
  expect(result, "HOST_SEND_UNKNOWN").toEqual({
    ok: false,
    tool: "brain_google_gmail_send",
    error: { code: "outcome_unknown", reason: "transient_http", message: SEND_MAY_HAVE_GONE },
  });
  const digest = (f.cards[0]!.input as SendCardInput).payload.message.digest;
  expect(f.ledger.sentDigest(ACCOUNT, digest), "HOST_SEND_UNKNOWN_PENDING").toBe("pending");
  expect(await f.call(sendCall(draftId)), "HOST_SEND_PENDING_REFUSED").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown", reason: "digest_pending" },
  });
  expect([f.cards.length, f.writes().length], "HOST_SEND_PENDING_NO_CARD_NO_SEND").toEqual([1, 1]);
});

test("host send that Google ran nothing for releases its reservation, so the same input can be approved again", async () => {
  const f = fixture();
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  // Google asks to confirm without offering Allow once: the host declines, and Google runs nothing.
  f.mailbox.script("send_message", { result: prompt(["DENY_ONCE"]) });
  expect(await f.call(sendCall(draftId)), "HOST_SEND_NOT_RUN").toMatchObject({
    ok: false,
    error: { code: "approval_denied", reason: "confirmation_not_shown" },
  });
  const digest = (f.cards[0]!.input as SendCardInput).payload.message.digest;
  expect(f.ledger.sentDigest(ACCOUNT, digest), "HOST_SEND_NOT_RUN_RELEASED").toBeNull();
  expect(f.mailbox.sent).toHaveLength(0);
  expect(await f.call(sendCall(draftId)), "HOST_SEND_AFTER_RELEASE").toMatchObject({
    ok: true,
    admission: "card",
  });
  expect([f.cards.length, f.mailbox.sent.length]).toEqual([2, 1]);
});

test("host send refuses before any card: another sender, an HTML part, a recipient off the list, no digest ledger", async () => {
  type Seed = NonNullable<Parameters<ReturnType<typeof ithacaMailbox>["seedDraft"]>[0]>;
  const cases: [string, Seed, Pick<GoogleError, "code" | "reason">, boolean][] = [
    [
      "another sender",
      { sender: "telemachus@example.com" },
      { code: "draft_not_displayable", reason: "send_from_not_account" },
      false,
    ],
    [
      "HTML",
      { htmlBody: "<p>Keep the suitors</p>" },
      { code: "draft_not_displayable", reason: "send_draft_has_html" },
      false,
    ],
    [
      "a Bcc off the list",
      { bccRecipients: ["suitor@ithaca.example"] },
      { code: "policy_denied", reason: "recipient_not_allowed" },
      false,
    ],
    ["no digest ledger", {}, { code: "unavailable", reason: "digest_store_unavailable" }, true],
  ];
  for (const [name, over, error, noLedger] of cases) {
    const f = fixture("ask", { noLedger });
    const result = await f.call(sendCall(f.mailbox.seedDraft({ ...SEND_FIELDS, ...over })));
    expect(result, `HOST_SEND_REFUSED_BEFORE_CARD ${name}`).toMatchObject({ ok: false, error });
    expect(
      [
        f.cards.length,
        f.writes().length,
        f.db.query("SELECT COUNT(*) n FROM google_send_locks").get(),
      ],
      `HOST_SEND_NO_CARD_NO_SEND ${name}`,
    ).toEqual([0, 0, { n: 0 }]);
  }
});

test("host send denied by its operation or its class reaches Google with no request; gmail.draft.send: ask over a class deny reads the draft, asks, and sends nothing on a decline (#6003)", async () => {
  for (const [override, reason] of [
    [null, "class_denied"],
    ["deny", "operation_denied"],
    ["ask", null],
  ] as const) {
    const name = `gmail.draft.send=${override}`;
    const f = fixture("ask", {
      policy: (p) => ({
        ...p,
        modes: { ...p.modes, irreversible: "deny" },
        operations: { ...p.operations, ...(override ? { "gmail.draft.send": override } : {}) },
      }),
    });
    const draftId = f.mailbox.seedDraft(SEND_FIELDS);
    f.answer(async () => ({ behavior: "deny", message: "Keep the letter." }));
    expect(await f.call(sendCall(draftId)), `HOST_SEND_DENY ${name}`).toMatchObject({
      ok: false,
      error: reason ? { code: "policy_denied", reason } : { code: "approval_declined" },
    });
    expect(f.cards, `HOST_SEND_DENY_CARDS ${name}`).toHaveLength(reason ? 0 : 1);
    if (reason) expect(f.fake.requests, `HOST_SEND_DENY_NO_REQUEST ${name}`).toEqual([]);
    else expect(callNames(f), `HOST_SEND_ASK_READS ${name}`).not.toEqual([]);
    expect([f.writes(), f.mailbox.sent], `HOST_SEND_DENY_NOTHING_SENT ${name}`).toEqual([[], []]);
  }
});

test("host send's edited approval is refused, and nothing is sent or reserved", async () => {
  const f = fixture();
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  f.answer(async (card) => {
    const input = card.input as SendCardInput;
    return {
      behavior: "allow",
      updatedInput: {
        ...input,
        payload: {
          ...input.payload,
          message: { ...input.payload.message, body_text: "Send the suitors home." },
        },
      },
    };
  });
  expect(await f.call(sendCall(draftId)), "HOST_SEND_EDITED_REFUSED").toMatchObject({
    ok: false,
    error: { code: "approval_declined", reason: "edited" },
  });
  const digest = (f.cards[0]!.input as SendCardInput).payload.message.digest;
  expect(
    [f.mailbox.sent.length, f.ledger.sentDigest(ACCOUNT, digest)],
    "HOST_SEND_EDITED_NOTHING_SENT",
  ).toEqual([0, null]);
});

test("host send whose draft changes while its card is open refuses after the card: nothing sent, nothing reserved", async () => {
  const cases: [string, (draft: McpDraft) => void, Pick<GoogleError, "code" | "reason">][] = [
    [
      "the body",
      (draft) => {
        draft.plaintextBody = "Send the suitors home.";
      },
      { code: "policy_denied", reason: "prepared_changed" },
    ],
    [
      "a recipient",
      (draft) => {
        draft.ccRecipients = ["medon@example.com"];
      },
      { code: "policy_denied", reason: "prepared_changed" },
    ],
    [
      "a whitespace-only HTML part",
      (draft) => {
        draft.htmlBody = " \n\t ";
      },
      { code: "draft_not_displayable", reason: "send_draft_has_html" },
    ],
  ];
  for (const [name, change, error] of cases) {
    const f = fixture();
    // Every reservation, of any digest: the approved one or the changed draft's.
    const reserved: string[] = [];
    const reserve = f.ledger.reserveSentDigest.bind(f.ledger);
    f.ledger.reserveSentDigest = (account, digest, at) => {
      reserved.push(digest);
      return reserve(account, digest, at);
    };
    const draftId = f.mailbox.seedDraft(SEND_FIELDS);
    f.answer(async () => {
      change(f.mailbox.drafts.get(draftId)!);
      return { behavior: "allow" };
    });
    expect(await f.call(sendCall(draftId)), `HOST_SEND_CHANGED_REFUSED ${name}`).toMatchObject({
      ok: false,
      error,
    });
    const digest = (f.cards[0]!.input as SendCardInput).payload.message.digest;
    expect(
      [f.cards.length, f.writes().length, f.ledger.sentDigest(ACCOUNT, digest), reserved],
      `HOST_SEND_CHANGED_NOTHING_SENT ${name}`,
    ).toEqual([1, 0, null, []]);
  }
});

test("host send lock: a draft save while the send card is open refuses, and a save card answered after a send locked the draft refuses", async () => {
  const f = fixture("allow");
  // A draft brain-kit created: under allow its update runs card-less, so only the send lock can stop it.
  const created = await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "The suitors",
      body: "Keep the suitors at the hall.",
    },
  });
  const draftId = (created as { result: { draft_id: string } }).result.draft_id;
  const shown = Promise.withResolvers<void>(),
    release = Promise.withResolvers<PermissionDecision>();
  f.answer(async () => {
    shown.resolve();
    return release.promise;
  });
  const sending = f.call(sendCall(draftId));
  await shown.promise;
  // The model saves the draft while its send card is open: refused, and the draft is untouched.
  const save = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "update", draft_id: draftId, body: "Send the suitors home." },
  });
  expect(save, "HOST_SAVE_WHILE_SEND_CARD_OPEN").toMatchObject({
    ok: false,
    error: { code: "draft_locked", reason: "draft_locked" },
  });
  release.resolve({ behavior: "allow" });
  expect(await sending, "HOST_SEND_AFTER_REFUSED_SAVE").toMatchObject({ ok: true });
  expect(
    f.mailbox.sent.map((input) => input.body),
    "HOST_SEND_SENT_WHAT_IT_SHOWED",
  ).toEqual(["Keep the suitors at the hall."]);
  // The other order: a save card is open, a send card locks the draft, then the save is allowed: refused.
  const other = f.mailbox.seedDraft({ ...SEND_FIELDS, plaintextBody: "The bow is strung." });
  const saveShown = Promise.withResolvers<void>(),
    saveAnswer = Promise.withResolvers<PermissionDecision>();
  const sendShown = Promise.withResolvers<void>(),
    sendAnswer = Promise.withResolvers<PermissionDecision>();
  f.answer(async (card) => {
    if ((card.input as { operation: string }).operation === "gmail.draft.save") {
      saveShown.resolve();
      return saveAnswer.promise;
    }
    sendShown.resolve();
    return sendAnswer.promise;
  });
  // A draft brain-kit did not create: its update escalates to a card.
  const saving = f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "update", draft_id: other, body: "The bow is strung at dawn." },
  });
  await saveShown.promise;
  const sendingOther = f.call(sendCall(other));
  await sendShown.promise;
  saveAnswer.resolve({ behavior: "allow" });
  expect(await saving, "HOST_SAVE_CARD_AFTER_SEND_LOCK").toMatchObject({
    ok: false,
    error: { code: "draft_locked" },
  });
  sendAnswer.resolve({ behavior: "allow" });
  expect(await sendingOther).toMatchObject({ ok: true });
  expect(f.mailbox.sent.at(-1)?.body, "HOST_SEND_RACE_SENT_UNCHANGED").toBe("The bow is strung.");
});

/**
 * Another host on the same database (#5604 item 48): its lease is live, and `take` opens its send card on a draft,
 * as its own write path would, at the moment a test chooses. `saveHeldOff` is whether its draft save of a draft
 * refuses now (#5604 item 64): the lock read each check of its save makes, with its own host epoch
 * (`isDraftLocked`, `createGoogleWriteEngine`). `save` is that save itself, through its own write engine (#5604
 * item 71).
 */
async function otherHost(f: ReturnType<typeof fixture>) {
  f.db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('aeaea',1,1)").run();
  await createGoogleHostLease(f.db, "aeaea-epoch").acquire(Date.now());
  const aeaea = f.hostAs("aeaea-epoch", "aeaea");
  return {
    save: (draftId: string) =>
      aeaea.call({
        tool: "brain_google_gmail_draft",
        input: { action: "update", draft_id: draftId, body: "Bring the bow to the hall." },
      }),
    take: (draftId: string) => {
      const now = Date.now();
      f.db
        .query(`INSERT INTO google_send_locks (session_id,card_id,turn_id,principal_id,brain_id,account,draft_id,host_epoch,
          created_at,expires_at) VALUES ('aeaea','card-aeaea','turn-aeaea','odysseus','brain',?,?,'aeaea-epoch',?,?)`)
        .run(ACCOUNT, draftId, now, now + 60 * 60_000);
    },
    saveHeldOff: (draftId: string) =>
      isDraftSendLocked(f.db, "brain", ACCOUNT, draftId, "aeaea-epoch", Date.now()),
  };
}

test("host draft save whose lock checks passed refuses at its dispatch once another running host's send card took the draft (#5604 item 48)", async () => {
  // Reads draw the draft; the other host takes it while this save prepares, after its early check.
  let onRead: (name: string) => void = () => {};
  const f = fixture("allow", { onCall: (name) => onRead(name) });
  // A draft brain-kit created: under allow its update runs card-less, so only the send lock can stop it.
  const created = await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "The suitors",
      body: "Keep the suitors at the hall.",
    },
  });
  const draftId = (created as { result: { draft_id: string } }).result.draft_id;
  const aeaea = await otherHost(f);
  let taken = false;
  onRead = (name) => {
    if (name !== "get_draft" || taken) return;
    taken = true;
    aeaea.take(draftId);
  };
  const before = f.writes().length;
  const save = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "update", draft_id: draftId, body: "Send the suitors home." },
  });
  expect(taken, "OTHER_HOST_TOOK_DRAFT_BETWEEN_CHECKS").toBe(true);
  expect(save, "HOST_SAVE_REFUSED_AT_DISPATCH").toMatchObject({
    ok: false,
    error: { code: "draft_locked", reason: "draft_locked" },
  });
  expect(
    [f.writes().length - before, f.mailbox.drafts.get(draftId)?.plaintextBody],
    "HOST_SAVE_AT_DISPATCH_NOTHING_SENT",
  ).toEqual([0, "Keep the suitors at the hall."]);
});

test("host draft save whose send lock cannot be read at its dispatch refuses, and nothing is sent (#5604 item 48)", async () => {
  let onRead: (name: string) => void = () => {};
  const f = fixture("allow", { onCall: (name) => onRead(name) });
  const created = await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "The suitors",
      body: "Keep the suitors at the hall.",
    },
  });
  const draftId = (created as { result: { draft_id: string } }).result.draft_id;
  // The lock store fails after the save's early check, while it prepares.
  let failed = false;
  onRead = (name) => {
    if (name !== "get_draft" || failed) return;
    failed = true;
    f.db.exec("ALTER TABLE google_send_locks RENAME TO google_send_locks_away");
  };
  const before = f.writes().length;
  const save = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "update", draft_id: draftId, body: "Send the suitors home." },
  });
  expect(failed, "LOCK_STORE_FAILED_BETWEEN_CHECKS").toBe(true);
  expect(save, "HOST_SAVE_UNREADABLE_LOCK_REFUSED").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "state_unavailable" },
  });
  expect(f.writes().length - before, "HOST_SAVE_UNREADABLE_LOCK_NOTHING_SENT").toBe(0);
});

test("host draft save card answered before another running host's send card took the draft refuses at its dispatch (#5604 item 48)", async () => {
  let onRead: (name: string) => void = () => {};
  const f = fixture("allow", { onCall: (name) => onRead(name) });
  // A draft brain-kit did not create: its update escalates to a card.
  const draftId = f.mailbox.seedDraft({ ...SEND_FIELDS, plaintextBody: "The bow is strung." });
  const aeaea = await otherHost(f);
  // The second read of the draft is the re-preparation after the card's answer and its lock check.
  let reads = 0,
    cardsWhenTaken = -1;
  onRead = (name) => {
    if (name !== "get_draft" || ++reads !== 2) return;
    cardsWhenTaken = f.writeCards().length;
    aeaea.take(draftId);
  };
  const save = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "update", draft_id: draftId, body: "The bow is strung at dawn." },
  });
  expect(save, "HOST_SAVE_CARD_REFUSED_AT_DISPATCH").toMatchObject({
    ok: false,
    error: { code: "draft_locked", reason: "draft_locked" },
  });
  expect(cardsWhenTaken, "OTHER_HOST_TOOK_DRAFT_AFTER_THE_CARD").toBe(1);
  expect(
    [f.writes().length, f.mailbox.drafts.get(draftId)?.plaintextBody],
    "HOST_SAVE_CARD_AT_DISPATCH_NOTHING_SENT",
  ).toEqual([0, "The bow is strung."]);
});

/**
 * A send's fixture whose host counts each release of a send lock it sends (#5604 item 64), by card. `onCall` sees each
 * Google tool call as it arrives; `releaseFails` fails that many releases first, as a store that cannot be reached.
 * `events` is what the call did, in order (#5604 item 71): each decision it recorded once that committed, its send's
 * request as it reached Google, and each release.
 */
function sendLockFixture(
  onCall: (name: string) => void,
  releaseFails = 0,
  options: Pick<FixtureOptions, "factories"> = {},
) {
  const releases: string[] = [],
    events: string[] = [];
  let failures = releaseFails;
  const f = fixture("allow", {
    ...options,
    onCall: (name) => {
      if (name === "send_message") events.push("request");
      onCall(name);
    },
    state: (base) => ({
      ...base,
      commitGoogleDecision: async (...args: Parameters<typeof base.commitGoogleDecision>) => {
        const receipt = await base.commitGoogleDecision(...args);
        events.push(`decision ${String((args[0].payload as { decision?: unknown }).decision)}`);
        return receipt;
      },
      releaseSendLock: async (sessionId: string, cardId: string, requireLive?: boolean) => {
        releases.push(cardId);
        events.push("release");
        if (failures > 0) {
          failures--;
          throw new Error("The send lock store is out of reach");
        }
        return base.releaseSendLock(sessionId, cardId, requireLive);
      },
    }),
  });
  const locks = () =>
    (f.db.query("SELECT COUNT(*) AS n FROM google_send_locks").get() as { n: number }).n;
  return { f, releases, events, locks };
}

test("host send card holds its draft's lock until its send leaves: another running host's save is refused from the card's answer to the request, and the lock goes once after it (#5604 items 64 and 71)", async () => {
  let onCall: (name: string) => void = () => {};
  const { f, releases, locks } = sendLockFixture((name) => onCall(name));
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  const aeaea = await otherHost(f);
  // This host holds its lease, as a running host does: only then does another host honour its lock (#5604 item 31).
  await createGoogleHostLease(f.db, "ithaca-epoch").acquire(Date.now());
  // The send reads the draft to prepare its card, and again to re-prepare once the card is answered. The re-read's
  // answer and the send's are each held while the other host saves the draft through its own write engine.
  const reread = Promise.withResolvers<void>(),
    request = Promise.withResolvers<void>();
  let reads = 0,
    releaseReread = () => {};
  onCall = (name) => {
    if (name === "get_draft" && ++reads === 1) releaseReread = f.hold("get_draft");
    else if (name === "get_draft" && reads === 2) reread.resolve();
    if (name === "send_message") request.resolve();
  };
  const releaseRequest = f.hold("send_message");
  const sending = f.call(sendCall(draftId));
  await reread.promise;
  const atReread = await aeaea.save(draftId);
  releaseReread();
  // The send's request, unless the call ended without one (a save that went through changed the draft).
  const requested = await Promise.race([
    request.promise.then(() => true),
    sending.then(() => false),
  ]);
  const atRequest = requested ? await aeaea.save(draftId) : null;
  const releasedInFlight = releases.length;
  releaseRequest();
  expect([atReread, atRequest], "SEND_LOCK_HELD_FROM_ANSWER_TO_REQUEST").toMatchObject([
    { ok: false, error: { code: "draft_locked", reason: "draft_locked" } },
    { ok: false, error: { code: "draft_locked", reason: "draft_locked" } },
  ]);
  expect(await sending, "HELD_SEND_SENT").toMatchObject({ ok: true });
  expect(
    [f.writeCards().length, f.mailbox.sent.length, releasedInFlight],
    "HELD_SEND_ONE_CARD_ONE_SEND",
  ).toEqual([1, 1, 0]);
  expect([locks(), releases.length], "SEND_LOCK_RELEASED_ONCE_AFTER_DISPATCH").toEqual([0, 1]);
  // Once released, the other host's save of the draft goes on.
  expect(aeaea.saveHeldOff(draftId), "SEND_LOCK_GONE_AFTER_DISPATCH").toBe(false);
  expect(
    [await aeaea.save(draftId), f.mailbox.drafts.get(draftId)?.plaintextBody],
    "OTHER_HOSTS_SAVE_AFTER_THE_SEND",
  ).toMatchObject([{ ok: true }, "Bring the bow to the hall."]);
});

/**
 * Each way a send ends after its card's answer and before its request, set up while the card is open (#5604 item 64):
 * the answer, the step it takes first, its refusal, and how many times the send read the draft (a second read is the
 * re-preparation after the answer). Each refuses, sends nothing, and releases the card's lock exactly once.
 */
const SEND_EXITS: Array<
  [
    string,
    PermissionDecision["behavior"],
    (f: ReturnType<typeof fixture>, draftId: string) => Promise<unknown> | void,
    Record<string, unknown>,
    number,
  ]
> = [
  ["the owner declines", "deny", () => {}, { code: "approval_declined", reason: "declined" }, 1],
  [
    "the draft changed while the card was open",
    "allow",
    (f, draftId) => {
      f.mailbox.drafts.get(draftId)!.plaintextBody = "Send the suitors home.";
    },
    { code: "policy_denied", reason: "prepared_changed" },
    2,
  ],
  [
    "the account read throws",
    "allow",
    (f) => {
      f.resolve(async () => {
        throw new Error("The loom unravelled");
      });
    },
    { code: "unavailable", reason: "state_unavailable" },
    1,
  ],
  ["the turn ended", "allow", (f) => f.end(), { code: "policy_denied", reason: "cancelled" }, 1],
  [
    "the card's lock expired while the card was open",
    "allow",
    (f, draftId) => {
      // Its lifetime ran out (#5604 item 71): refused before the draft is read again, though the row is still there.
      expireSendLock(f, draftId);
    },
    { code: "unavailable", reason: "card_lock_expired" },
    1,
  ],
];
/** A send lock whose lifetime ran out, its row still in place: as if it began, and ended, before this test. */
function expireSendLock(f: ReturnType<typeof fixture>, draftId: string) {
  f.db
    .query(
      "UPDATE google_send_locks SET created_at=created_at-120000, expires_at=created_at-60000 WHERE draft_id=?",
    )
    .run(draftId);
}

for (const [exit, behavior, step, refusal, reads] of SEND_EXITS)
  test(`host send card whose send is refused after its answer releases its lock exactly once, once the refusal is recorded: ${exit} (#5604 items 64 and 71)`, async () => {
    const { f, releases, events, locks } = sendLockFixture(() => {});
    const draftId = f.mailbox.seedDraft(SEND_FIELDS);
    f.answer(async () => {
      await step(f, draftId);
      return behavior === "allow"
        ? { behavior: "allow" }
        : { behavior: "deny", message: "Not to the suitors" };
    });
    expect(await f.call(sendCall(draftId)), "SEND_EXIT_REFUSED").toMatchObject({
      ok: false,
      error: refusal,
    });
    expect(
      [f.mailbox.sent.length, locks(), releases.length],
      "SEND_EXIT_NOTHING_SENT_LOCK_RELEASED_ONCE",
    ).toEqual([0, 0, 1]);
    expect(
      f.fetched.filter((request) => request.endsWith(" get_draft")).length,
      "SEND_EXIT_DRAFT_READS",
    ).toBe(reads);
    // The lock is held until the call settled: its release follows the refusal's own record (#5604 item 71).
    expect(events, "SEND_EXIT_RELEASED_AFTER_THE_REFUSAL").toEqual([
      behavior === "allow" ? "decision refused" : "decision declined",
      "release",
    ]);
  });

/**
 * Each way a send ends once its request reached Google (#5604 item 71): the step after it throws, the turn stops, or
 * the owner disconnects, while its answer is on its way. Google ran it; the lock is held while the request is out,
 * and goes exactly once after the call settled. A step that returns a promise (the disconnect's fence, which waits
 * for the call) is awaited after the call's answer.
 */
const SENT_EXITS: Array<
  [
    string,
    (f: ReturnType<typeof fixture>) => Promise<unknown> | void,
    Pick<FixtureOptions, "factories">,
    Record<string, unknown>,
  ]
> = [
  [
    "the send's own step throws once its request left",
    () => {},
    {
      factories: (base) => ({
        ...base,
        "gmail.draft.send": async (...args) => {
          const prepared = await base["gmail.draft.send"]!(...args);
          return {
            ...prepared,
            execute: async (finalAdmission, hooks) => {
              await prepared.execute(finalAdmission, hooks);
              throw new Error("The loom unravelled after the send");
            },
          };
        },
      }),
    },
    { code: "outcome_unknown", reason: "dispatch_failed" },
  ],
  [
    "the turn is stopped while its request is on its way",
    (f) => {
      f.end();
      f.abort();
    },
    {},
    { code: "outcome_unknown", reason: "cancelled" },
  ],
  [
    "the owner disconnects while its request is on its way",
    (f) => f.host.fence(),
    {},
    { code: "outcome_unknown", reason: "cancelled" },
  ],
];

for (const [exit, step, options, refusal] of SENT_EXITS)
  test(`host send card whose send ends once its request reached Google releases its lock exactly once, after the call settled: ${exit} (#5604 item 71)`, async () => {
    let onCall: (name: string) => void = () => {};
    const { f, releases, events, locks } = sendLockFixture((name) => onCall(name), 0, options);
    const draftId = f.mailbox.seedDraft(SEND_FIELDS);
    let inFlight: number[] = [];
    const request = Promise.withResolvers<void>();
    onCall = (name) => {
      if (name !== "send_message") return;
      inFlight = [releases.length, locks()];
      request.resolve();
    };
    const releaseRequest = f.hold("send_message");
    const sending = f.call(sendCall(draftId));
    await request.promise;
    const stepped = step(f);
    releaseRequest();
    expect(await sending, "SENT_EXIT_ANSWER").toMatchObject({ ok: false, error: refusal });
    await stepped;
    expect(
      [f.mailbox.sent.length, inFlight, locks(), releases.length],
      "SENT_EXIT_LOCK_HELD_IN_FLIGHT_RELEASED_ONCE",
    ).toEqual([1, [0, 1], 0, 1]);
    expect(events, "SENT_EXIT_RELEASED_LAST").toEqual(["decision approved", "request", "release"]);
  });

test("host send card whose owner disconnects while it is open sends nothing and releases its lock exactly once (#5604 item 64)", async () => {
  const { f, releases, locks } = sendLockFixture(() => {});
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  let fenced: Promise<unknown> | undefined;
  f.answer(async () => {
    // The disconnect's fence rises while the card is open; it waits for this call, so it is not awaited here.
    fenced = f.host.fence();
    return { behavior: "allow" };
  });
  expect(await f.call(sendCall(draftId)), "FENCED_SEND_REFUSED").toMatchObject({ ok: false });
  await fenced;
  expect(
    [f.mailbox.sent.length, locks(), releases.length],
    "FENCED_SEND_NOTHING_SENT_LOCK_RELEASED_ONCE",
  ).toEqual([0, 0, 1]);
});

test("host send card whose lock expired after its answer refuses at its request, and sends nothing (#5604 items 64 and 71)", async () => {
  let onCall: (name: string) => void = () => {};
  const { f, releases, locks } = sendLockFixture((name) => onCall(name));
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  // The lock's lifetime runs out while the send re-prepares, after the card's answer (#5604 item 71): its row stays.
  let reads = 0;
  onCall = (name) => {
    if (name === "get_draft" && ++reads === 2) expireSendLock(f, draftId);
  };
  expect(await f.call(sendCall(draftId)), "SEND_LOCK_LOST_BEFORE_REQUEST").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "card_lock_expired" },
  });
  expect(
    [reads, f.mailbox.sent.length, locks(), releases.length],
    "SEND_LOCK_LOST_NOTHING_SENT",
  ).toEqual([2, 0, 0, 1]);
});

/** A send card's own lock expired and another running host's send card took the draft (#5604 I1 D10). */
const takenByAnotherCard = (f: ReturnType<typeof fixture>, draftId: string, take: () => void) => {
  // The expired row goes as an acquire deletes it, and the other card's takes its place.
  f.db.query("DELETE FROM google_send_locks WHERE draft_id=?").run(draftId);
  take();
};

test("host send card whose own lock expired and was taken by another card while it was open refuses card_lock_expired after its answer, and sends nothing (#5604 I1 D10)", async () => {
  const { f, releases, locks } = sendLockFixture(() => {});
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  const aeaea = await otherHost(f);
  f.answer(async () => {
    takenByAnotherCard(f, draftId, () => aeaea.take(draftId));
    return { behavior: "allow" };
  });
  expect(await f.call(sendCall(draftId)), "SEND_LOCK_TAKEN_BY_ANOTHER_CARD_REFUSED").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "card_lock_expired" },
  });
  expect(
    [
      f.mailbox.sent.length,
      f.fetched.filter((request) => request.endsWith(" get_draft")).length,
      releases.length,
    ],
    "SEND_LOCK_TAKEN_BY_ANOTHER_CARD_NOTHING_SENT",
  ).toEqual([0, 1, 1]);
  // This card's release deletes only its own row: the other card's lock stays.
  expect([locks(), aeaea.saveHeldOff(draftId)], "SEND_LOCK_OTHER_CARDS_LOCK_KEPT").toEqual([
    1,
    true,
  ]);
});

test("host send card whose own lock expired and was taken by another card after its answer refuses at its request, and sends nothing (#5604 I1 D10)", async () => {
  let onCall: (name: string) => void = () => {};
  const { f, releases } = sendLockFixture((name) => onCall(name));
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  const aeaea = await otherHost(f);
  // Another running host's send card takes the draft while this send re-prepares, after the card's answer.
  let reads = 0;
  onCall = (name) => {
    if (name === "get_draft" && ++reads === 2)
      takenByAnotherCard(f, draftId, () => aeaea.take(draftId));
  };
  expect(
    await f.call(sendCall(draftId)),
    "SEND_LOCK_TAKEN_BY_ANOTHER_CARD_BEFORE_REQUEST",
  ).toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "card_lock_expired" },
  });
  expect(
    [reads, f.mailbox.sent.length, releases.length],
    "SEND_LOCK_TAKEN_BEFORE_REQUEST_NOTHING_SENT",
  ).toEqual([2, 0, 1]);
});

test("host send card whose lock cannot be released after its send left answers the send, reports it, and releases it on the retry (#5604 item 64)", async () => {
  const retries = engineRetries((restore) => cleanup.push(restore));
  const { f, releases, locks } = sendLockFixture(() => {}, 1);
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  expect(await f.call(sendCall(draftId)), "UNRELEASED_SEND_ANSWERS").toMatchObject({ ok: true });
  expect(
    [f.mailbox.sent.length, locks(), releases.length, retries.pending()],
    "UNRELEASED_SEND_LOCK_KEPT_FOR_RETRY",
  ).toEqual([1, 1, 1, 1]);
  await retries.run();
  expect([locks(), releases.length], "UNRELEASED_SEND_LOCK_RETRIED").toEqual([0, 2]);
  // The failed release is told to the host log once, by the error's class only (#6112); the retry that lands adds
  // nothing (#5604 item 71).
  expect(
    f.reports.filter((message) => message.startsWith("Google card lock release")),
    "UNRELEASED_SEND_LOCK_REPORTED",
  ).toEqual(["Google card lock release failed: Error"]);
});

/** The labels a message no undo can restore carries: `update_message_labels` cannot add SPAM. */
const spam = (f: ReturnType<typeof fixture>, id: string) => {
  f.mailbox.messages.get(id)!.labelIds = ["SPAM"];
};

test("host trash of a message an undo cannot restore: a card whatever the policy allows, one trash_message call per message, and no inverse recorded", async () => {
  // Reversible writes run card-less here, a trash by name too; one with a label no undo can put back still asks.
  const f = fixture("allow", { policy: trashPolicy({}, "allow") });
  spam(f, SWINE);
  const result = await f.call({
    tool: "brain_google_gmail_trash",
    input: { message_ids: [HALL, SWINE] },
  });
  expect(result, "HOST_TRASH_RESULT").toEqual({
    ok: true,
    tool: "brain_google_gmail_trash",
    operation: "gmail.trash",
    effect: "irreversible",
    admission: "card",
    result: { message_ids: [HALL, SWINE] },
  });
  expect(
    f.cards.map((card) => card.input),
    "HOST_TRASH_CARD_REQUIRED",
  ).toEqual([
    expect.objectContaining({
      operation: "gmail.trash",
      effect: "irreversible",
      offers: { allow_always: false, allow_for_session: false },
      payload: { message_ids: [HALL, SWINE] },
    }),
  ]);
  expect(
    f.writes().map((request) => [request.params.name, request.params.arguments]),
    "HOST_TRASH_ONE_CALL_PER_MESSAGE",
  ).toEqual([
    ["trash_message", { messageId: HALL }],
    ["trash_message", { messageId: SWINE }],
  ]);
  expect(inverses(f.db), "HOST_TRASH_NO_INVERSE").toEqual([]);
  expect(
    f.db
      .query("SELECT payload FROM governance_events WHERE kind='outward_action'")
      .all()
      .map((row) => JSON.parse((row as { payload: string }).payload)),
    "HOST_TRASH_OUTWARD_RECORD",
  ).toEqual([
    expect.objectContaining({
      action: "google_write",
      decision: "approved",
      google: expect.objectContaining({ operation: "gmail.trash" }),
    }),
  ]);
});

/** The labels each message carried before its trash, as its inverse keeps them. */
const HELD: Record<string, string[]> = {
  [HALL]: ["INBOX", "UNREAD"],
  [LOOM]: ["INBOX", "Label_12"],
  [SWINE]: ["INBOX", "STARRED"],
  [BOW]: ["INBOX"],
};
const held = (...ids: string[]) => ids.map((id) => ({ message_id: id, label_ids: HELD[id]! }));
const TRASH_TWO: GoogleToolCall = {
  tool: "brain_google_gmail_trash",
  input: { message_ids: [HALL, LOOM] },
};

/** The MCP tools Google was asked to run, in order. */
const callNames = (f: ReturnType<typeof fixture>) =>
  f.fake.requests.flatMap((request) => request.params.name ?? []);

/** The policy with these class modes and trash override: every other field the fixture's. */
const trashPolicy =
  (
    modes: Partial<GooglePolicy["modes"]>,
    trash: "deny" | "ask" | "allow" | null,
  ): ((p: GooglePolicy) => GooglePolicy) =>
  (p) => ({
    ...p,
    modes: { ...p.modes, ...modes },
    operations: { ...p.operations, ...(trash ? { "gmail.trash": trash } : {}) },
  });

test("host trash an undo can restore runs without a card only under gmail.trash: allow, its inverse durable before the first trash_message and each move recorded before the next (#6003)", async () => {
  for (const [reversible, irreversible] of [
    ["ask", "ask"],
    ["deny", "deny"],
  ] as const) {
    const name = `${reversible}/${irreversible}`;
    const atCall: unknown[] = [];
    const f = fixture("ask", {
      policy: trashPolicy({ reversible, irreversible }, "allow"),
      onCall: (tool) => {
        if (tool === "trash_message")
          atCall.push(inverses(f.db).map((row) => [row.state, row.inverse]));
      },
    });
    expect(await f.call(TRASH_TWO), `HOST_TRASH_CARD_LESS ${name}`).toEqual({
      ok: true,
      tool: "brain_google_gmail_trash",
      operation: "gmail.trash",
      effect: "reversible",
      admission: "policy",
      result: { message_ids: [HALL, LOOM] },
    });
    expect(f.cards, `HOST_TRASH_NO_CARD ${name}`).toEqual([]);
    const planned = { kind: "gmail.trash", changes: held(HALL, LOOM) };
    expect(atCall, `HOST_TRASH_INVERSE_FIRST ${name}`).toEqual([
      [["prepared", planned]],
      [["prepared", { ...planned, changed_message_ids: [HALL] }]],
    ]);
    expect(
      inverses(f.db).map((row) => [row.operation, row.state, row.inverse, row.snapshot]),
      `HOST_TRASH_INVERSE_CONFIRMED ${name}`,
    ).toEqual([["gmail.trash", "confirmed", planned, null]]);
    expect(
      f.db.query("SELECT expires_at-created_at AS life FROM google_inverses").get(),
      `HOST_TRASH_INVERSE_SEVEN_DAYS ${name}`,
    ).toEqual({ life: 7 * 86_400_000 });
    expect(decisions(f.db), `HOST_TRASH_REVERSIBLE_RECORD ${name}`).toEqual([
      ["google_reversible_action", "allowed"],
    ]);
  }
});

test("host trash under every policy accepted before it could be undone asks or is denied as it was, and moves nothing until the owner approves (#6003)", async () => {
  for (const reversible of ["deny", "ask", "allow"] as const)
    for (const irreversible of ["deny", "ask"] as const)
      for (const override of [null, "deny", "ask"] as const)
        for (const spammed of [false, true]) {
          const name = `modes=${reversible}/${irreversible} trash=${override} spam=${spammed}`;
          const f = fixture("ask", { policy: trashPolicy({ reversible, irreversible }, override) });
          if (spammed) spam(f, LOOM);
          if ((override ?? irreversible) === "deny") {
            expect(await f.call(TRASH_TWO), `HOST_TRASH_DENIED ${name}`).toMatchObject({
              ok: false,
              error: {
                code: "policy_denied",
                reason: override ? "operation_denied" : "class_denied",
              },
            });
            // Its denial depends on no label, so not even a message id went to Google.
            expect(
              [f.cards, f.fake.requests, inverses(f.db)],
              `HOST_TRASH_DENIED_SENDS_NOTHING ${name}`,
            ).toEqual([[], [], []]);
            continue;
          }
          // What had gone to Google while the card waited, then a decline.
          const waiting: unknown[] = [];
          f.answer(async () => {
            waiting.push(f.writes(), inverses(f.db));
            // `ask` replaces a class deny, so Google was asked for both messages before the card.
            expect(callNames(f), `HOST_TRASH_READS_BEFORE_CARD ${name}`).toEqual([
              "get_message",
              "get_message",
            ]);
            return { behavior: "deny", message: "Leave them in the hall." };
          });
          expect(await f.call(TRASH_TWO), `HOST_TRASH_DECLINED ${name}`).toMatchObject({
            ok: false,
            error: { code: "approval_declined" },
          });
          expect(
            [waiting, f.writes(), inverses(f.db)],
            `HOST_TRASH_CARD_MOVES_NOTHING ${name}`,
          ).toEqual([[[], []], [], []]);
          f.answer(async () => ({ behavior: "allow" }));
          const effect = spammed ? "irreversible" : "reversible";
          expect(await f.call(TRASH_TWO), `HOST_TRASH_ASKED ${name}`).toMatchObject({
            ok: true,
            effect,
            admission: "card",
          });
          const card = expect.objectContaining({
            operation: "gmail.trash",
            effect,
            offers: { allow_always: false, allow_for_session: false },
            payload: { message_ids: [HALL, LOOM] },
          });
          expect(
            f.cards.map((shown) => shown.input),
            `HOST_TRASH_CARD ${name}`,
          ).toEqual([card, card]);
          expect(
            [
              f.writes().map((request) => request.params.name),
              inverses(f.db).map((row) => row.state),
            ],
            `HOST_TRASH_APPROVED ${name}`,
          ).toEqual([["trash_message", "trash_message"], spammed ? [] : ["confirmed"]]);
        }
});

test("host trash under gmail.trash: allow still asks in a session that read untrusted content, and refuses a mail no undo restores where irreversible changes are denied (#6003)", async () => {
  const tainted = fixture("ask", {
    policy: trashPolicy({}, "allow"),
    turn: { tainted: () => true },
  });
  const waiting: unknown[] = [];
  tainted.answer(async () => {
    waiting.push(tainted.writes());
    return { behavior: "deny", message: "Leave them in the hall." };
  });
  expect(await tainted.call(TRASH_TWO), "HOST_TRASH_TAINTED_ASKS").toMatchObject({
    ok: false,
    error: { code: "approval_declined" },
  });
  expect(
    [tainted.cards.length, waiting, tainted.writes()],
    "HOST_TRASH_TAINTED_MOVES_NOTHING",
  ).toEqual([1, [[]], []]);
  const denied = fixture("ask", { policy: trashPolicy({ irreversible: "deny" }, "allow") });
  spam(denied, LOOM);
  expect(await denied.call(TRASH_TWO), "HOST_TRASH_ALLOW_KEEPS_DENY").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "class_denied" },
  });
  expect(
    [denied.cards, denied.writes(), inverses(denied.db)],
    "HOST_TRASH_ALLOW_DENIED_NOTHING",
  ).toEqual([[], [], []]);
  // Only its labels say an undo cannot restore it, so this denial comes after the reads.
  expect(callNames(denied), "HOST_TRASH_ALLOW_DENIED_AFTER_READS").toEqual([
    "get_message",
    "get_message",
  ]);
});

test("host trash of a draft's message refuses before any card or call, though the policy allows a trash (#6003)", async () => {
  const f = fixture("allow", { policy: trashPolicy({}, "allow") });
  f.mailbox.messages.get(HALL)!.labelIds = ["DRAFT"];
  expect(await f.call(TRASH_TWO), "HOST_TRASH_DRAFT").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "draft_message" },
  });
  expect([f.cards, f.writes(), inverses(f.db)], "HOST_TRASH_DRAFT_NOTHING").toEqual([[], [], []]);
});

test("host trash whose second call may have run stops there and reports what it moved, what it did not, and what it may have", async () => {
  const f = fixture();
  f.mailbox.script(`trash_message ${SWINE}`, { status: 503 });
  const result = await f.call({
    tool: "brain_google_gmail_trash",
    input: { message_ids: [HALL, SWINE, BOW] },
  });
  expect(result, "HOST_TRASH_PARTIAL").toEqual({
    ok: false,
    tool: "brain_google_gmail_trash",
    error: expect.objectContaining({ code: "outcome_unknown" }),
    partial: {
      changed_message_ids: [HALL],
      unchanged_message_ids: [BOW],
      unknown_message_ids: [SWINE],
    },
  });
  expect(valid(result), "HOST_TRASH_PARTIAL_SCHEMA").toBe(true);
  expect(f.writes().map((request) => request.params.arguments?.messageId)).toEqual([HALL, SWINE]);
  // What it moved is kept with its labels, unknown with the one that may have moved: never offered to undo (#5577).
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse]),
    "HOST_TRASH_PARTIAL_INVERSE_UNKNOWN",
  ).toEqual([
    ["unknown", { kind: "gmail.trash", changes: held(HALL), unknown_message_ids: [SWINE] }],
  ]);
  // Stopped by a call Google refused outright: the inverse of what moved stays live.
  const g = fixture();
  g.mailbox.script(`trash_message ${SWINE}`, { status: 403 });
  await g.call({ tool: "brain_google_gmail_trash", input: { message_ids: [HALL, SWINE] } });
  expect(
    inverses(g.db).map((row) => [row.state, row.inverse.changes]),
    "HOST_TRASH_PARTIAL_INVERSE_LIVE",
  ).toEqual([["confirmed", held(HALL)]]);
});

/**
 * One thread's two messages as Google answers each one's own read: `get_thread` lists both under HALL, and
 * `get_message` names the thread given here, or none (`undefined`), every time it is read.
 */
const threadOfTwo = (
  f: ReturnType<typeof fixture>,
  first: string | undefined,
  second: string | undefined,
) => {
  f.mailbox.messages.get(SWINE)!.threadId = HALL;
  const respond = f.mailbox.respond;
  f.mailbox.respond = (name, args) => {
    const step = respond(name, args);
    if (name !== "get_message" || !step || !("data" in step)) return step;
    const { threadId: _own, ...rest } = step.data as Record<string, unknown>;
    const named = args.messageId === HALL ? first : second;
    return { data: { ...rest, ...(named === undefined ? {} : { threadId: named }) } };
  };
};
const TRASH_THREAD: GoogleToolCall = {
  tool: "brain_google_gmail_trash",
  input: { thread_ids: [HALL] },
};
/** A trash stands on what each message's own read names: one that does not prove its thread makes it irreversible. */
const THREAD_READS = [
  ["both messages name it", HALL, HALL, "reversible"],
  ["neither message names one", undefined, undefined, "irreversible"],
  ["only the second message names it", undefined, HALL, "irreversible"],
  ["only the first message names it", HALL, undefined, "irreversible"],
  ["a message names an empty one", HALL, "", "irreversible"],
  ["a message names malformed text", HALL, "the loom", "irreversible"],
  ["a message names a thread not asked for", HALL, LOOM, "irreversible"],
  ["both messages name a thread not asked for", LOOM, LOOM, "irreversible"],
] as const;

test.each(THREAD_READS)(
  "host trash of a thread where %s: its card, its record, its inverse and every move agree (#6003)",
  async (_name, first, second, effect) => {
    const undoable = effect === "reversible";
    for (const [name, policy, cards] of [
      ["asks", trashPolicy({}, null), 1],
      ["reversible allowed", trashPolicy({ reversible: "allow" }, null), 1],
      ["trash allowed", trashPolicy({}, "allow"), undoable ? 0 : 1],
    ] as const) {
      const atCall: unknown[] = [];
      const f = fixture("ask", {
        policy,
        onCall: (tool) => {
          if (tool === "trash_message")
            atCall.push(inverses(f.db).map((row) => row.inverse.changed_message_ids ?? []));
        },
      });
      threadOfTwo(f, first, second);
      expect(await f.call(TRASH_THREAD), `THREAD_TRASH_RESULT ${name}`).toEqual({
        ok: true,
        tool: "brain_google_gmail_trash",
        operation: "gmail.trash",
        effect,
        admission: cards ? "card" : "policy",
        result: { message_ids: [HALL, SWINE] },
      });
      expect(
        f.cards.map((card) => card.input),
        `THREAD_TRASH_CARD ${name}`,
      ).toEqual(
        Array.from({ length: cards }, () =>
          expect.objectContaining({
            effect,
            offers: { allow_always: false, allow_for_session: false },
            payload: { message_ids: [HALL, SWINE] },
          }),
        ),
      );
      expect(
        f.writes().map((request) => request.params.arguments),
        `THREAD_TRASH_MOVES_BOTH ${name}`,
      ).toEqual([{ messageId: HALL }, { messageId: SWINE }]);
      // Each move is recorded before the next only in an inverse; without one, nothing asks for a record.
      expect(atCall, `THREAD_TRASH_RECORDS ${name}`).toEqual(
        undoable ? [[[]], [[HALL]]] : [[], []],
      );
      expect(
        inverses(f.db).map((row) => [row.state, row.inverse]),
        `THREAD_TRASH_INVERSE ${name}`,
      ).toEqual(
        undoable ? [["confirmed", { kind: "gmail.trash", changes: held(HALL, SWINE) }]] : [],
      );
      expect(decisions(f.db), `THREAD_TRASH_RECORD ${name}`).toEqual([
        [undoable ? "google_reversible_action" : "outward_action", cards ? "approved" : "allowed"],
      ]);
    }
    // A policy that denies irreversible changes keeps denying it, and `gmail.trash: allow` moves only what an undo restores.
    for (const [name, trash, moves] of [
      ["denied", null, false],
      ["denied but for restorable mail", "allow", undoable],
    ] as const) {
      const f = fixture("ask", { policy: trashPolicy({ irreversible: "deny" }, trash) });
      threadOfTwo(f, first, second);
      expect(await f.call(TRASH_THREAD), `THREAD_TRASH_POLICY ${name}`).toMatchObject(
        moves
          ? { ok: true, effect: "reversible", admission: "policy" }
          : { ok: false, error: { code: "policy_denied", reason: "class_denied" } },
      );
      expect(
        [f.cards.length, f.writes().length, inverses(f.db).length],
        `THREAD_TRASH_POLICY_MOVES ${name}`,
      ).toEqual(moves ? [0, 2, 1] : [0, 0, 0]);
    }
  },
);

test.each(THREAD_READS)(
  "host trash of a thread where %s: a second call that fails keeps an inverse only of what it can undo (#6003)",
  async (_name, first, second, effect) => {
    const undoable = effect === "reversible";
    for (const [status, code, unchanged, unknown, state] of [
      [503, "outcome_unknown", [], [SWINE], "unknown"],
      [403, "forbidden", [SWINE], [], "confirmed"],
    ] as const) {
      const f = fixture("ask");
      threadOfTwo(f, first, second);
      f.mailbox.script(`trash_message ${SWINE}`, { status });
      expect(await f.call(TRASH_THREAD), `THREAD_TRASH_STOPPED ${status}`).toEqual({
        ok: false,
        tool: "brain_google_gmail_trash",
        error: expect.objectContaining({ code }),
        partial: {
          changed_message_ids: [HALL],
          unchanged_message_ids: [...unchanged],
          unknown_message_ids: [...unknown],
        },
      });
      expect(f.writes().length, `THREAD_TRASH_STOPPED_CALLS ${status}`).toBe(2);
      expect(
        f.cards.map((card) => (card.input as { effect: string }).effect),
        `THREAD_TRASH_STOPPED_CARD ${status}`,
      ).toEqual([effect]);
      expect(
        inverses(f.db).map((row) => [row.state, row.inverse.changes]),
        `THREAD_TRASH_STOPPED_INVERSE ${status}`,
      ).toEqual(undoable ? [[state, held(HALL)]] : []);
    }
  },
);

test("host trash of a thread whose messages change what they name while the card waits moves nothing (#6003)", async () => {
  for (const [name, shown, afterwards] of [
    ["named, then not", HALL, undefined],
    ["not named, then named", undefined, HALL],
  ] as const) {
    const f = fixture("ask");
    let named: string | undefined = shown;
    f.mailbox.messages.get(SWINE)!.threadId = HALL;
    const respond = f.mailbox.respond;
    f.mailbox.respond = (tool, args) => {
      const step = respond(tool, args);
      if (tool !== "get_message" || !step || !("data" in step)) return step;
      const { threadId: _own, ...rest } = step.data as Record<string, unknown>;
      return { data: { ...rest, ...(named === undefined ? {} : { threadId: named }) } };
    };
    f.answer(async () => {
      named = afterwards;
      return { behavior: "allow" };
    });
    expect(await f.call(TRASH_THREAD), `THREAD_TRASH_DRIFTED ${name}`).toMatchObject({
      ok: false,
    });
    expect(
      [f.cards.length, f.writes().length, inverses(f.db).length],
      `THREAD_TRASH_DRIFTED_MOVES_NOTHING ${name}`,
    ).toEqual([1, 0, 0]);
  }
});

test("host trash of a thread whose first move cannot be recorded stops with its inverse when it has one, and asks for no record when it has none (#6003)", async () => {
  for (const [named, records] of [
    [HALL, 1],
    [undefined, 0],
  ] as const) {
    let asked = 0;
    const f = fixture("ask", {
      state: (state) => ({
        ...state,
        recordInverseChange: async () => {
          asked++;
          throw new Error("The loom is unravelled");
        },
      }),
    });
    threadOfTwo(f, named, named);
    const result = await f.call(TRASH_THREAD);
    expect(asked, `THREAD_TRASH_UNRECORDED_ASKED ${named}`).toBe(records);
    if (named) {
      expect(result, "THREAD_TRASH_UNRECORDED_STOPS").toMatchObject({
        ok: false,
        error: { code: "unavailable", reason: "state_unavailable" },
        partial: { changed_message_ids: [HALL], unchanged_message_ids: [SWINE] },
      });
      expect(
        inverses(f.db).map((row) => [row.state, row.inverse.changes]),
        "THREAD_TRASH_UNRECORDED_KEEPS_INVERSE",
      ).toEqual([["confirmed", held(HALL)]]);
    } else {
      expect(result, "THREAD_TRASH_NO_RECORD_MOVES_BOTH").toMatchObject({
        ok: true,
        effect: "irreversible",
        result: { message_ids: [HALL, SWINE] },
      });
      expect(inverses(f.db), "THREAD_TRASH_NO_RECORD_NO_INVERSE").toEqual([]);
    }
  }
});

test("host trash of two threads is reversible only when each is named by a message, and by id needs no thread (#6003)", async () => {
  // HALL and SWINE share a thread, LOOM has its own; LOOM's own read names HALL's, so nothing names LOOM's.
  const cases: Array<
    [
      string,
      { message_ids?: string[]; thread_ids?: string[] },
      string | undefined,
      "reversible" | "irreversible",
    ]
  > = [
    ["both named", { thread_ids: [HALL, LOOM] }, LOOM, "reversible"],
    ["one never named", { thread_ids: [HALL, LOOM] }, HALL, "irreversible"],
    ["by id", { message_ids: [HALL, LOOM, SWINE] }, undefined, "reversible"],
  ];
  for (const [name, input, loom, effect] of cases) {
    const f = fixture("ask");
    threadOfTwo(f, HALL, HALL);
    const respond = f.mailbox.respond;
    f.mailbox.respond = (tool, args) => {
      const step = respond(tool, args);
      if (tool !== "get_message" || !step || !("data" in step)) return step;
      const { threadId, ...rest } = step.data as Record<string, unknown>;
      const named = input.message_ids ? undefined : args.messageId === LOOM ? loom : threadId;
      return { data: { ...rest, ...(named === undefined ? {} : { threadId: named }) } };
    };
    expect(
      await f.call({ tool: "brain_google_gmail_trash", input }),
      `THREADS_TRASH_RESULT ${name}`,
    ).toMatchObject({ ok: true, effect, result: { message_ids: [HALL, LOOM, SWINE].sort() } });
    expect(f.writes().length, `THREADS_TRASH_MOVES_ALL ${name}`).toBe(3);
    expect(
      inverses(f.db).map((row) => [row.state, row.inverse.changes.length]),
      `THREADS_TRASH_INVERSE ${name}`,
    ).toEqual(effect === "reversible" ? [["confirmed", 3]] : []);
  }
});

// ------------------------------------------------------------------ #5519: what no pre-read can change refuses before the first Google request

const REPLY_HALL: GoogleToolCall = {
  tool: "brain_google_gmail_draft",
  input: { action: "reply", message_id: HALL, body: "I am coming home." },
};
const ARCHIVE_THREE: GoogleToolCall = {
  tool: "brain_google_gmail_modify",
  input: { message_ids: [HALL, LOOM, SWINE], remove_label_ids: ["INBOX"] },
};
/** A modify, a draft update and a reply: each reads its target from Google before its card. */
const PRE_READ_WRITES: Array<
  [string, (f: ReturnType<typeof fixture>) => GoogleToolCall, "gmail.modify" | "gmail.draft.save"]
> = [
  ["modify", () => ARCHIVE_THREE, "gmail.modify"],
  [
    "update",
    (f) => ({
      tool: "brain_google_gmail_draft",
      input: { action: "update", draft_id: f.mailbox.seedDraft(), body: "The ship sails at dawn." },
    }),
    "gmail.draft.save",
  ],
  ["reply", () => REPLY_HALL, "gmail.draft.save"],
];
/** Every decision this host recorded: kind and verdict. */
const decisions = (db: ReturnType<typeof createUiDb>) =>
  (
    db
      .query(
        "SELECT kind, payload FROM governance_events WHERE kind IN ('outward_action','google_reversible_action') ORDER BY id",
      )
      .all() as { kind: string; payload: string }[]
  ).map((row) => [row.kind, (JSON.parse(row.payload) as { decision: string }).decision]);

const FACT_FREE: Array<
  [string, FixtureOptions["policy"], (f: ReturnType<typeof fixture>) => void, string]
> = [
  ["operation deny", undefined, () => {}, "operation_denied"],
  [
    "class deny",
    (policy) => ({
      ...policy,
      modes: { ...policy.modes, reversible: "deny", irreversible: "deny" },
    }),
    () => {},
    "class_denied",
  ],
  ["autonomous turn", undefined, (f) => f.posture("autonomous"), "autonomous_turn"],
  ["voice turn", undefined, (f) => f.posture("voice"), "voice_posture"],
  [
    "routing restricted",
    undefined,
    (f) => f.routing(() => "recipient_restricted"),
    "recipient_restricted",
  ],
  [
    "routing unproven",
    undefined,
    (f) => f.routing(() => "recipient_unproven"),
    "recipient_unproven",
  ],
];
for (const [check, policy, arrange, reason] of FACT_FREE)
  for (const [label, build, operation] of PRE_READ_WRITES)
    test(`host ${label} refused for ${check} before its first pre-read: Google gets no request (#5519)`, async () => {
      const f = fixture("ask", {
        policy:
          check === "operation deny"
            ? (p) => ({ ...p, operations: { ...p.operations, [operation]: "deny" } })
            : policy,
      });
      const call = build(f);
      arrange(f);
      const result = await f.call(call);
      expect(result, `PRE_READ_REFUSED ${check} ${label}`).toMatchObject({
        ok: false,
        error: { reason },
      });
      expect(f.fake.requests, `PRE_READ_NOTHING_SENT ${check} ${label}`).toEqual([]);
      expect(f.cards, `PRE_READ_NO_CARD ${check} ${label}`).toEqual([]);
      // Recorded as the same refusal is after preparation.
      expect(
        decisions(f.db).map(([, verdict]) => verdict),
        `PRE_READ_RECORDED ${check} ${label}`,
      ).toEqual(["refused"]);
      if (reason.startsWith("recipient_"))
        expect(
          (result as { error: GoogleError }).error.message,
          `PRE_READ_ROUTING_SAYS_WHY ${check} ${label}`,
        ).toContain("reads its target from Google before it can be shown for approval");
    });

test("host draft update under a class denial its facts could escape still reads first, and runs on the class they prove (#5519)", async () => {
  // reversible: deny, irreversible: ask. An update is reversible only if brain-kit wrote it; this one it did not.
  const f = fixture("ask", {
    policy: (p) => ({ ...p, modes: { ...p.modes, reversible: "deny" } }),
  });
  const id = f.mailbox.seedDraft();
  const result = await f.call({
    tool: "brain_google_gmail_draft",
    input: { action: "update", draft_id: id, body: "The ship sails at dawn." },
  });
  expect(result, "PRE_READ_FACT_DEPENDENT_DENY_WAITS").toMatchObject({
    ok: true,
    effect: "irreversible",
    admission: "card",
  });
  expect(
    f.fake.calls.filter((name) => name === "get_draft").length,
    "PRE_READ_FACT_DEPENDENT_READS",
  ).toBeGreaterThan(0);
});

test("host plain draft create in a conversation routed away from Google still shows its card; a forward, which reads first, is refused (#5519)", async () => {
  const create = fixture("ask");
  create.routing(() => "recipient_restricted");
  const created = await create.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  });
  expect(created, "PLAIN_CREATE_ROUTED_AWAY_CARD").toMatchObject({ ok: true, admission: "card" });
  expect(
    create.writeCards().map((card) => (card.input as { operation: string }).operation),
  ).toEqual(["gmail.draft.save"]);
  const forward = fixture("ask");
  forward.routing(() => "recipient_restricted");
  const refused = await forward.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["telemachus@example.com"],
      subject: "The suitors",
      body: "See below.",
      quote_message_id: HALL,
    },
  });
  expect(refused, "FORWARD_ROUTED_AWAY_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "recipient_restricted" },
  });
  expect(
    [forward.fake.requests.length, forward.cards.length],
    "FORWARD_ROUTED_AWAY_NOTHING_SENT",
  ).toEqual([0, 0]);
});

test("host routing that changes after the first check still refuses: card-less after preparation, and a carded write before its card (#5519)", async () => {
  for (const mode of ["allow", "ask"] as const) {
    const f = fixture(mode);
    let reads = 0;
    f.routing(() => (reads++ === 0 ? null : "recipient_restricted"));
    const result = await f.call(ARCHIVE_THREE);
    expect(result, `CHANGE_ROUTING_REFUSES ${mode}`).toMatchObject({
      ok: false,
      error: { reason: "recipient_restricted" },
    });
    expect([f.writes().length, f.cards.length], `CHANGE_ROUTING_NO_CARD_NO_WRITE ${mode}`).toEqual([
      0, 0,
    ]);
  }
});

test("host posture or policy that changes during preparation still refuses before any card (#5519)", async () => {
  let f: ReturnType<typeof fixture> | undefined;
  f = fixture("ask", {
    onCall: (name) => {
      if (name === "get_message") f!.posture("voice");
    },
  });
  expect(await f.call(ARCHIVE_THREE), "CHANGE_POSTURE_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "voice_posture" },
  });
  expect([f.writes().length, f.cards.length]).toEqual([0, 0]);
  // The next read is checked first: Google received the one read made before the change, and no more (#5519 F1).
  expect(
    f.fake.calls.filter((name) => name === "get_message"),
    "CHANGE_POSTURE_STOPS_READS",
  ).toHaveLength(1);
  let g: ReturnType<typeof fixture> | undefined;
  g = fixture("ask", {
    onCall: (name) => {
      if (name === "get_message")
        g!.livePolicy({ ...googlePolicy("ask"), operations: { "gmail.modify": "deny" } });
    },
  });
  expect(await g.call(ARCHIVE_THREE), "CHANGE_POLICY_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "policy_changed" },
  });
  expect([g.writes().length, g.cards.length]).toEqual([0, 0]);
  expect(
    g.fake.calls.filter((name) => name === "get_message"),
    "CHANGE_POLICY_STOPS_READS",
  ).toHaveLength(1);
});

test("host routing that changes while the card is open refuses before the re-preparation reads again (#5519)", async () => {
  const f = fixture("ask");
  let shown = false;
  f.routing(() => (shown ? "recipient_restricted" : null));
  f.answer(async () => {
    shown = true;
    return { behavior: "allow" };
  });
  const result = await f.call(ARCHIVE_THREE);
  expect(result, "CHANGE_ROUTING_AT_CARD_REFUSES").toMatchObject({
    ok: false,
    error: { reason: "recipient_restricted" },
  });
  expect(
    f.fake.calls.filter((name) => name === "get_message"),
    "CHANGE_ROUTING_AT_CARD_NO_REREAD",
  ).toHaveLength(3);
  expect(f.writes()).toEqual([]);
});

test("host routing that turns away after the first pre-read stops the next one: Google received one read, and the refusal does not say it received none (#5519)", async () => {
  for (const mode of ["allow", "ask"] as const) {
    let turned = false;
    const f = fixture(mode, {
      onCall: (name) => {
        if (name === "get_message") turned = true;
      },
    });
    f.routing(() => (turned ? "recipient_restricted" : null));
    const result = await f.call(ARCHIVE_THREE);
    expect(result, `PER_READ_ROUTING_REFUSED ${mode}`).toMatchObject({
      ok: false,
      error: { reason: "recipient_restricted" },
    });
    expect(
      f.fake.calls.filter((name) => name === "get_message"),
      `PER_READ_ROUTING_ONE_READ ${mode}`,
    ).toHaveLength(1);
    expect(
      [f.writes().length, f.cards.length],
      `PER_READ_ROUTING_NO_CARD_NO_WRITE ${mode}`,
    ).toEqual([0, 0]);
    const message = (result as { error: GoogleError }).error.message;
    expect(
      [
        message.includes("sent nothing"),
        message.includes("stopped before its next request to Google"),
      ],
      `PER_READ_ROUTING_MESSAGE_TRUE ${mode}`,
    ).toEqual([false, true]);
    expect(
      decisions(f.db).map(([, verdict]) => verdict),
      `PER_READ_ROUTING_RECORDED ${mode}`,
    ).toEqual(["refused"]);
  }
});

test("host stopped read answers the check's own refusal, not a miss, while labels are hidden (#5519)", async () => {
  let turned = false;
  const f = fixture("ask", {
    policy: (p) => ({ ...p, gmail: { ...p.gmail, hidden_labels: ["Label_7"] } }),
    onCall: (name) => {
      if (name === "get_message") turned = true;
    },
  });
  f.routing(() => (turned ? "recipient_restricted" : null));
  // The modify reads each message, then its thread for hidden labels: the thread read is stopped.
  expect(await f.call(ARCHIVE_THREE), "PER_READ_STOP_ANSWERS_ITS_CAUSE").toMatchObject({
    ok: false,
    error: { reason: "recipient_restricted" },
  });
  expect(f.fake.calls, "PER_READ_STOP_HIDDEN_ONE_READ").toEqual(["get_message"]);
});

test("host factory that goes on past a stopped read cannot reach a card or a write (#5519)", async () => {
  let lists = 0,
    flips = 0;
  const f = fixture("ask", {
    onCall: (name) => {
      if (name === "list_labels") lists++;
    },
    factories: (base) => ({
      ...base,
      "gmail.modify": async (turn, call, account, io) => {
        const opened = await io.transport(ACCOUNT);
        if (!opened.ok) throw new Error("no transport");
        // Two reads whose answers it ignores, then a change prepared from nothing it read.
        await opened.client.execute("gmail.labels.list", {}, turn.signal);
        await opened.client.execute("gmail.labels.list", {}, turn.signal);
        return googleModifyPrepared(call as GoogleToolCall);
      },
    }),
  });
  // Routing turns away for the second read only, and is allowed again for every later check.
  f.routing(() => (lists === 1 && flips++ === 0 ? "recipient_restricted" : null));
  expect(await f.call(ARCHIVE_THREE), "STOPPED_FACTORY_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "recipient_restricted" },
  });
  expect([lists, f.cards.length, f.writes().length], "STOPPED_FACTORY_NO_CARD").toEqual([1, 0, 0]);
});

test("host routing that turns away during the re-preparation after the card stops its next read, and the write never runs (#5519)", async () => {
  let reads = 0;
  const f = fixture("ask", {
    onCall: (name) => {
      if (name === "get_message") reads++;
    },
  });
  // The first re-preparation read arrives fourth.
  f.routing(() => (reads >= 4 ? "recipient_restricted" : null));
  const result = await f.call(ARCHIVE_THREE);
  expect(result, "PER_REREAD_ROUTING_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "recipient_restricted" },
  });
  expect(reads, "PER_REREAD_ROUTING_STOPS").toBe(4);
  expect([f.writes().length, f.writeCards().length], "PER_REREAD_ROUTING_NO_WRITE").toEqual([0, 1]);
});

test("host routing that turns away while Google's read approval is open sends no answer: the read is not completed (#5519)", async () => {
  let turned = false;
  const f = fixture("ask", { approvals: true });
  f.routing(() => (turned ? "recipient_restricted" : null));
  f.answer(async (card) => {
    turned = true;
    return (card.input as { request?: string }).request === "read"
      ? { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } }
      : { behavior: "allow" };
  });
  const result = await f.call(ARCHIVE_THREE);
  expect(result, "CONTINUATION_ROUTING_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "recipient_restricted" },
  });
  expect(
    f.fake.requests.filter((request) => request.params.inputResponses),
    "CONTINUATION_NOT_SENT",
  ).toEqual([]);
  expect(
    [
      f.fake.calls.filter((name) => name === "get_message").length,
      f.readCards().length,
      f.writeCards().length,
    ],
    "CONTINUATION_ONE_READ_ONE_CARD",
  ).toEqual([1, 1, 0]);
  // The owner's card had answered Allow once: the write's refusal withholds that answer (#5604 item 55).
  expect(f.audits[0]!.approvals, "CONTINUATION_DECLINED").toEqual([
    {
      tool: "get_message",
      answeredBy: "card",
      choice: null,
      reason: "recipient_restricted",
      withheld: true,
      toolUseId: f.readCards()[0]!.toolUseId,
    },
  ]);
});

test("host send under an empty send_to, and a modify whose own ids exceed items_per_call, refuse before any Google request (#5519)", async () => {
  const send = fixture("ask", { policy: (p) => ({ ...p, gmail: { ...p.gmail, send_to: [] } }) });
  const draft = send.mailbox.seedDraft();
  expect(
    await send.call({ tool: "brain_google_gmail_send", input: { draft_id: draft } }),
    "SEND_TO_EMPTY_REFUSED",
  ).toMatchObject({ ok: false, error: { reason: "send_to_empty" } });
  expect([send.fake.requests.length, send.cards.length], "SEND_TO_EMPTY_NOTHING_SENT").toEqual([
    0, 0,
  ]);
  const modify = fixture("allow", { limits: { items_per_call: 1 } });
  expect(await modify.call(ARCHIVE_THREE), "IDS_OVER_LIMIT_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "items_per_call" },
  });
  expect([modify.fake.requests.length, modify.cards.length], "IDS_OVER_LIMIT_NOTHING_SENT").toEqual(
    [0, 0],
  );
});

test("host modify over a per-call limit names the messages it counted and the limit, in a result the renderers accept (#6029)", async () => {
  /** Adds messages to the hall's thread, which holds one of its own. */
  const grow = (f: ReturnType<typeof fixture>, more: number) => {
    for (let i = 0; i < more; i++) {
      const id = `19a0c3d2e4f5${(0x1000 + i).toString(16)}`;
      f.mailbox.messages.set(id, { id, threadId: HALL, labelIds: ["INBOX"] });
    }
  };
  const archiveHall: GoogleToolCall = {
    tool: "brain_google_gmail_modify",
    input: { thread_ids: [HALL], remove_label_ids: ["INBOX"] },
  };
  const refusedWith = (message: string, count: number, limit: number) => ({
    ok: false as const,
    tool: "brain_google_gmail_modify" as const,
    error: { code: "policy_denied" as const, reason: "items_per_call", message, count, limit },
  });
  // The policy's limit, once the pre-reads resolved the thread to its three messages. The one
  // thread is over each limit by itself, so the refusal names its message ids (#6085).
  const policy = fixture("allow", { limits: { items_per_call: 2 } });
  grow(policy, 2);
  const limited = await policy.call(archiveHall);
  expect(limited, "HOST_POLICY_LIMIT_NAMES_COUNT").toEqual(
    refusedWith(
      "This modify covers 3 messages in its threads; the policy's google.limits.items_per_call allows at most 2 per call. One thread holds 3 messages; act on its messages by id from a read, only those the change applies to. Nothing was changed.",
      3,
      2,
    ),
  );
  expect(valid(limited), "HOST_POLICY_LIMIT_RESULT_VALID").toBe(true);
  // The catalog's limit, met while the thread is read: 26 messages.
  const catalog = fixture("allow");
  grow(catalog, 25);
  const over = await catalog.call(archiveHall);
  expect(over, "HOST_CATALOG_LIMIT_NAMES_COUNT").toEqual(
    refusedWith(
      "This modify covers 26 messages in its threads; at most 25 per call. One thread holds 26 messages; act on its messages by id from a read, only those the change applies to. Nothing was changed.",
      26,
      25,
    ),
  );
  expect(valid(over), "HOST_CATALOG_LIMIT_RESULT_VALID").toBe(true);
  expect([policy.writes().length, catalog.writes().length], "HOST_LIMIT_NOTHING_WRITTEN").toEqual([
    0, 0,
  ]);
});

test("host modify and trash under a policy limit below 25 name the policy's limit first and stop reading at it (#6053)", async () => {
  // The policy allows 10. The hall's thread holds 12 messages and the loom's 18: 30 together, past 25 too.
  const limited = (mode: "ask" | "allow") => {
    const f = fixture(mode, { limits: { items_per_call: 10 } });
    for (const [thread, base, more] of [
      [HALL, 0x1000, 11],
      [LOOM, 0x2000, 17],
    ] as const)
      for (let i = 0; i < more; i++) {
        const id = `19a0c3d2e4f5${(base + i).toString(16)}`;
        f.mailbox.messages.set(id, { id, threadId: thread, labelIds: ["INBOX"] });
      }
    return f;
  };
  const reads = (f: ReturnType<typeof fixture>) =>
    ["get_thread", "get_message"].map(
      (name) => f.fake.requests.filter((request) => request.params.name === name).length,
    );
  const refusedWith = (tool: "brain_google_gmail_modify" | "brain_google_gmail_trash") => ({
    ok: false as const,
    tool,
    error: {
      code: "policy_denied" as const,
      reason: "items_per_call",
      message: `This ${tool === "brain_google_gmail_trash" ? "trash" : "modify"} covers at least 12 messages in its threads; the policy's google.limits.items_per_call allows at most 10 per call. One thread holds 12 messages; act on its messages by id from a read, only those the change applies to. Nothing was changed.`,
      count: 12,
      limit: 10,
    },
  });
  const modify = limited("allow");
  const archived = await modify.call({
    tool: "brain_google_gmail_modify",
    input: { thread_ids: [HALL, LOOM], remove_label_ids: ["INBOX"] },
  });
  expect(archived, "HOST_MODIFY_POLICY_LIMIT_FIRST").toEqual(
    refusedWith("brain_google_gmail_modify"),
  );
  expect(valid(archived), "HOST_MODIFY_POLICY_LIMIT_RESULT_VALID").toBe(true);
  expect(reads(modify), "HOST_MODIFY_POLICY_LIMIT_STOPS_READS").toEqual([1, 0]);
  const trash = limited("ask");
  const binned = await trash.call({
    tool: "brain_google_gmail_trash",
    input: { thread_ids: [HALL, LOOM] },
  });
  expect(binned, "HOST_TRASH_POLICY_LIMIT_FIRST").toEqual(refusedWith("brain_google_gmail_trash"));
  expect(reads(trash), "HOST_TRASH_POLICY_LIMIT_STOPS_READS").toEqual([1, 0]);
  expect(
    [modify.writes().length, trash.writes().length, modify.cards.length, trash.cards.length],
    "HOST_POLICY_LIMIT_NOTHING_WRITTEN",
  ).toEqual([0, 0, 0, 0]);
});

test("a host refusal keeps a per-call limit's count and limit, and only as whole numbers (#6053)", () => {
  const over = gmailItemsPerCallError("gmail.trash", 3, 2, {
    threads: false,
    floor: false,
    policy: true,
    thread: null,
  });
  const kept = refusal("brain_google_gmail_trash", over);
  expect(kept, "REFUSAL_KEEPS_COUNT_AND_LIMIT").toEqual({
    ok: false,
    tool: "brain_google_gmail_trash",
    error: {
      code: "policy_denied",
      reason: "items_per_call",
      message: over.message,
      count: 3,
      limit: 2,
    },
  });
  expect(valid(kept), "REFUSAL_KEEPS_COUNT_AND_LIMIT_VALID").toBe(true);
  // A refusal without them adds neither, and a value the result schema would refuse is dropped.
  const plain = {
    code: "policy_denied" as const,
    reason: "plain",
    message: "Nothing was changed.",
  };
  const fields = (result: GoogleToolResult) => (result.ok ? null : Object.keys(result.error));
  expect(fields(refusal("brain_google_gmail_modify", plain)), "REFUSAL_ADDS_NO_COUNT").toEqual([
    "code",
    "reason",
    "message",
  ]);
  const malformed = refusal("brain_google_gmail_modify", { ...plain, count: 2.5, limit: -1 });
  expect([fields(malformed), valid(malformed)], "REFUSAL_DROPS_MALFORMED_COUNT").toEqual([
    ["code", "reason", "message"],
    true,
  ]);
});

test("host modify whose input alone makes it irreversible is refused on that class before any Google request (#5519)", async () => {
  const f = fixture("allow", {
    policy: (p) => ({ ...p, modes: { ...p.modes, irreversible: "deny" } }),
  });
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL], add_label_ids: ["SPAM"] },
  });
  expect(result, "INPUT_ESCALATION_DENIED").toMatchObject({
    ok: false,
    error: { reason: "class_denied" },
  });
  expect([f.fake.requests.length, f.cards.length], "INPUT_ESCALATION_NOTHING_SENT").toEqual([0, 0]);
});

test("host write scope lost while the card is open refuses before the re-preparation reads again (#5518)", async () => {
  const f = fixture("ask");
  f.answer(async () => {
    f.resolve(async () => ({
      ok: false,
      error: {
        code: "unavailable",
        reason: "write_scope_missing",
        message: "This Google connection cannot change Gmail.",
      },
    }));
    return { behavior: "allow" };
  });
  const result = await f.call(ARCHIVE_THREE);
  expect(result, "SCOPE_LOST_AT_CARD_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "write_scope_missing" },
  });
  expect(
    f.fake.calls.filter((name) => name === "get_message"),
    "SCOPE_LOST_AT_CARD_NO_REREAD",
  ).toHaveLength(3);
  expect(f.writes()).toEqual([]);
});

// ------------------------------------------------------------------ #5517: a write's own later reads are answered by the write

const readTools = (cards: PermissionRequest[]) =>
  cards.map((card) => {
    const input = card.input as { tool: string; arguments: Record<string, string> };
    return `${input.tool} ${input.arguments.messageId ?? input.arguments.threadId ?? input.arguments.draftId}`;
  });
const answeredBy = (answers: GoogleReadAnswered[]) =>
  answers.map((answer) => `${answer.tool} ${answer.answeredBy.kind}`);

test("host three-message modify with a card shows exactly three read cards and one write card; its re-preparation's reads are answered by the write (#5517)", async () => {
  const f = fixture("ask", { approvals: true });
  const result = await f.call(ARCHIVE_THREE);
  expect(result, "WRITE_REPREP_MODIFY_RUNS").toMatchObject({
    ok: true,
    admission: "card",
    result: { message_ids: [HALL, LOOM, SWINE] },
  });
  expect(readTools(f.readCards()), "WRITE_REPREP_THREE_READ_CARDS").toEqual([
    `get_message ${HALL}`,
    `get_message ${LOOM}`,
    `get_message ${SWINE}`,
  ]);
  expect(f.writeCards(), "WRITE_REPREP_ONE_WRITE_CARD").toHaveLength(1);
  expect(answeredBy(f.answered), "WRITE_REPREP_ANSWERED_BY_WRITE").toEqual([
    "get_message write",
    "get_message write",
    "get_message write",
  ]);
  expect(
    f.audits[0]!.approvals!.map((entry) => entry.answeredBy),
    "WRITE_REPREP_AUDIT",
  ).toEqual(["card", "card", "card", "write", "write", "write"]);
  expect(
    GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse(f.audits[0]).success,
    "WRITE_REPREP_AUDIT_EVENT_VALID",
  ).toBe(true);
  // Every read Google asked about was answered Allow once, the re-preparation's included.
  expect(
    f.fake.requests
      .filter((request) => request.params.inputResponses)
      .map(
        (request) =>
          (
            request.params.inputResponses as {
              approval_choice: { content: { approval_choice: string } };
            }
          ).approval_choice.content.approval_choice,
      ),
    "WRITE_REPREP_ALLOW_ONCE",
  ).toEqual(Array(6).fill("ALLOW_ONCE"));
});

test("host draft create shows no read card for its read-back, with a card or without one (#5517)", async () => {
  for (const mode of ["ask", "allow"] as const) {
    const f = fixture(mode, { approvals: true });
    const result = await f.call({
      tool: "brain_google_gmail_draft",
      input: {
        action: "create",
        to: ["penelope@example.com"],
        subject: "Ithaca",
        body: "The ship is ready.",
      },
    });
    expect(structuredClone(result), `WRITE_READBACK_VERIFIED ${mode}`).toMatchObject({
      ok: true,
      result: { fingerprint: expect.any(String) },
    });
    expect(f.readCards(), `WRITE_READBACK_NO_READ_CARD ${mode}`).toEqual([]);
    const id = (result as { result: { draft_id: string } }).result.draft_id;
    expect(
      f.answered.map((answer) => [
        answer.tool,
        answer.answeredBy,
        answer.approval.arguments.draftId,
      ]),
      `WRITE_READBACK_ANSWERED_BY_WRITE ${mode}`,
    ).toEqual([["get_draft", { kind: "write" }, id]]);
  }
});

test("host draft read-back under a credential reconnected since the write goes to the owner's card (#5517)", async () => {
  const create: GoogleToolCall = {
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  };
  // Reconnected while the write was in flight, or after it answered and before its read-back.
  for (const when of ["during the write", "before the read-back"] as const) {
    let wrote = false;
    let f: ReturnType<typeof fixture> | undefined;
    f = fixture("allow", {
      approvals: true,
      onCall: (name) => {
        if (name !== "create_draft") return;
        wrote = true;
        if (when === "during the write") f!.status.connectedAt = "2026-07-12T10:00:00Z";
      },
    });
    f.beforeToken(() => {
      if (wrote && when === "before the read-back") f!.status.connectedAt = "2026-07-12T10:00:00Z";
    });
    const result = await f.call(create);
    expect(structuredClone(result), `READBACK_RECONNECTED_VERIFIED ${when}`).toMatchObject({
      ok: true,
      result: { fingerprint: expect.any(String) },
    });
    const id = (result as { result: { draft_id: string } }).result.draft_id;
    expect(readTools(f.readCards()), `READBACK_RECONNECTED_CARD ${when}`).toEqual([
      `get_draft ${id}`,
    ]);
    expect(f.answered, `READBACK_RECONNECTED_NOT_ANSWERED ${when}`).toEqual([]);
  }
});

test("host re-preparation read of a target the first preparation did not read goes to the owner's card (#5517)", async () => {
  const f = fixture("ask", { approvals: true });
  const NEW = "19a0c3d2e4f50605";
  // While the card is open, a new message joins the thread.
  f.answer(async (card) => {
    if ((card.input as { request?: string }).request === "read")
      return { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } };
    f.mailbox.messages.set(NEW, {
      id: NEW,
      threadId: HALL,
      labelIds: ["INBOX"],
      sender: "penelope@example.com",
      toRecipients: [ACCOUNT],
      subject: "The suitors",
      plaintextBody: "Still here.",
    });
    return { behavior: "allow" };
  });
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { thread_ids: [HALL], remove_label_ids: ["INBOX"] },
  });
  expect(result, "WRITE_REPREP_CHANGED").toMatchObject({
    ok: false,
    error: { reason: "prepared_changed" },
  });
  expect(readTools(f.readCards()), "WRITE_REPREP_NEW_TARGET_CARD").toEqual([
    `get_thread ${HALL}`,
    `get_message ${HALL}`,
    `get_message ${NEW}`,
  ]);
  expect(answeredBy(f.answered), "WRITE_REPREP_REPEATS_ANSWERED").toEqual([
    "get_thread write",
    "get_message write",
  ]);
});

test("host read another call already had answered goes to the owner's card (#5517)", async () => {
  const f = fixture("ask", { approvals: true });
  // The first call reads LOOM on its own card.
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [LOOM], remove_label_ids: ["INBOX"] },
    }),
  ).toMatchObject({ ok: true });
  const before = f.readCards().length;
  // The second call's thread gains LOOM while its card is open: its re-preparation reads LOOM, which only the first call had answered.
  f.answer(async (card) => {
    if ((card.input as { request?: string }).request === "read")
      return { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } };
    f.mailbox.messages.get(LOOM)!.threadId = HALL;
    return { behavior: "allow" };
  });
  expect(
    await f.call({
      tool: "brain_google_gmail_modify",
      input: { thread_ids: [HALL], remove_label_ids: ["INBOX"] },
    }),
  ).toMatchObject({ ok: false, error: { reason: "prepared_changed" } });
  expect(readTools(f.readCards().slice(before)), "WRITE_OTHER_CALL_CARD").toEqual([
    `get_thread ${HALL}`,
    `get_message ${HALL}`,
    `get_message ${LOOM}`,
  ]);
});

test("host read after the write call settled goes to the owner's card (#5517)", async () => {
  let late: Promise<unknown> | undefined;
  const f = fixture("allow", {
    approvals: true,
    factories: (base) => ({
      ...base,
      "gmail.draft.save": async (turn, call, account, io) => {
        const prepared = await base["gmail.draft.save"]!(turn, call, account, io);
        return {
          ...prepared,
          execute: async (admit, hooks) => {
            const outcome = await prepared.execute(admit, hooks);
            const opened = await io.transport(ACCOUNT);
            // A read this call's own context makes once it has settled.
            if (outcome.ok && opened.ok)
              late = new Promise((resolve) =>
                setTimeout(
                  () =>
                    resolve(
                      opened.client.execute("gmail.draft.get", {
                        draftId: (outcome.result as { draft_id: string }).draft_id,
                        messageFormat: "FULL_CONTENT",
                      }),
                    ),
                  0,
                ),
              );
            return outcome;
          },
        };
      },
    }),
  });
  const result = await f.call({
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  });
  expect(result).toMatchObject({ ok: true });
  await late;
  const id = (result as { result: { draft_id: string } }).result.draft_id;
  expect(readTools(f.readCards()), "WRITE_AFTER_SETTLE_CARD").toEqual([`get_draft ${id}`]);
  expect(answeredBy(f.answered), "WRITE_AFTER_SETTLE_ONLY_READBACK").toEqual(["get_draft write"]);
});

test("host write's answer passes the credential check a search's does: a credential replaced while it records refuses it (#5517)", async () => {
  const f = fixture("ask", { approvals: true });
  const record = f.store.recordAnswer.bind(f.store);
  f.store.recordAnswer = async (answer) => {
    await record(answer);
    // Reconnected while the answer was recorded.
    if (answer.answeredBy.kind === "write") f.status.connectedAt = "2026-07-12T10:00:00Z";
  };
  const result = await f.call(ARCHIVE_THREE);
  expect(result, "WRITE_ANSWER_CREDENTIAL_CHECKED").toMatchObject({
    ok: false,
    error: { code: "approval_denied" },
  });
  expect(f.answered, "WRITE_ANSWER_NOT_SERVED").toEqual([]);
  expect(f.writes(), "WRITE_ANSWER_NOTHING_WRITTEN").toEqual([]);
  expect(f.audits[0]!.approvals!.slice(3), "WRITE_ANSWER_DECLINED_STALE").toEqual([
    { tool: "get_message", answeredBy: "none", choice: null, reason: "stale_authority" },
  ]);
});

test("host re-preparation under a credential reconnected while the card was open goes to the owner's cards (#5517)", async () => {
  const f = fixture("ask", { approvals: true });
  f.answer(async (card) => {
    if ((card.input as { request?: string }).request === "read")
      return { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } };
    // The same account, connected again: another credential.
    f.status.connectedAt = "2026-07-12T10:00:00Z";
    return { behavior: "allow" };
  });
  expect(await f.call(ARCHIVE_THREE)).toMatchObject({ ok: true });
  expect(readTools(f.readCards()), "WRITE_REPREP_RECONNECTED_CARD").toEqual(
    [HALL, LOOM, SWINE, HALL, LOOM, SWINE].map((id) => `get_message ${id}`),
  );
  expect(f.answered, "WRITE_REPREP_RECONNECTED_NOT_ANSWERED").toEqual([]);
});

// ------------------------------------------------------------------ #5563: the check holds at the request, and the writer is the request's credential

/** What may change while a pre-read waits in the transport, and what each refuses. Routing moves in both of the turn's readings. */
const TRANSPORT_CHANGES: Array<[string, (f: ReturnType<typeof fixture>) => void, string]> = [
  [
    "routing",
    (f) => {
      f.routing(() => "recipient_restricted");
      f.route("recipient_restricted");
    },
    "recipient_restricted",
  ],
  [
    "policy",
    (f) => f.livePolicy({ ...googlePolicy("ask"), operations: { "gmail.modify": "deny" } }),
    "policy_changed",
  ],
  ["authority", (f) => f.end(), "cancelled"],
];
/** Every request Google received: its method and, for a call, its tool. */
const received = (f: ReturnType<typeof fixture>) =>
  f.fake.requests.map((request) => request.params.name ?? request.method);

for (const [what, change, reason] of TRANSPORT_CHANGES)
  test(`host ${what} that changes during catalog discovery stops the pre-read waiting on it: Google receives no request for it (#5563)`, async () => {
    let f: ReturnType<typeof fixture> | undefined;
    // The client discovers its catalog inside the first pre-read, after that read's own check passed.
    f = fixture("ask", {
      onCall: (name) => {
        if (name === "tools/list") change(f!);
      },
    });
    const result = await f.call(ARCHIVE_THREE);
    expect(result, `DISCOVERY_WAIT_REFUSED ${what}`).toMatchObject({
      ok: false,
      error: { reason },
    });
    expect(received(f), `DISCOVERY_WAIT_NO_READ ${what}`).toEqual(["tools/list"]);
    expect([f.writes().length, f.cards.length], `DISCOVERY_WAIT_NO_CARD_NO_WRITE ${what}`).toEqual([
      0, 0,
    ]);
  });

for (const [what, change, reason] of TRANSPORT_CHANGES)
  test(`host ${what} that changes while a pre-read waits for its token stops that read: Google receives no request for it (#5563)`, async () => {
    const f = fixture("ask");
    let tokens = 0;
    // The first token is the catalog discovery's; the second is the first pre-read's own.
    f.beforeToken(() => {
      if (++tokens === 2) change(f);
    });
    const result = await f.call(ARCHIVE_THREE);
    expect(result, `TOKEN_WAIT_REFUSED ${what}`).toMatchObject({ ok: false, error: { reason } });
    expect(received(f), `TOKEN_WAIT_NO_READ ${what}`).toEqual(["tools/list"]);
    expect(
      decisions(f.db).map(([, verdict]) => verdict),
      `TOKEN_WAIT_RECORDED ${what}`,
    ).toEqual(["refused"]);
  });

for (const [what, change, reason] of TRANSPORT_CHANGES)
  test(`host ${what} that changes while a pre-read waits for the account's read slot stops that read: Google receives no request for it (#5563)`, async () => {
    const f = fixture("ask");
    // The account's four read slots, held until the change has landed.
    const gate = Promise.withResolvers<void>(),
      signal = new AbortController().signal;
    const held = Array.from({ length: 4 }, () =>
      accountCall(ACCOUNT, "read", signal, () => gate.promise),
    );
    // Routing is read before the first pre-read, then by that read's own check.
    const checked = Promise.withResolvers<void>();
    let reads = 0;
    f.routing(() => {
      if (++reads === 2) checked.resolve();
      return null;
    });
    const pending = f.call(ARCHIVE_THREE);
    await checked.promise;
    // Only promise continuations stand between that check and the slot wait, so one turn of the event loop parks the
    // read there: the change lands after its check passed and before its request.
    await new Promise((resolve) => setImmediate(resolve));
    change(f);
    gate.resolve();
    await Promise.all(held);
    const result = await pending;
    expect(result, `SLOT_WAIT_REFUSED ${what}`).toMatchObject({ ok: false, error: { reason } });
    expect(received(f), `SLOT_WAIT_NO_READ ${what}`).toEqual(["tools/list"]);
  });

test("host routing that turns away while a pre-read's own check waits for it stops that read: the check's stale answer does not stand at the request (#5563)", async () => {
  const f = fixture("ask");
  let reads = 0;
  // The first pre-read's check reads routing as allowed, while the turn's synchronous reading turns away during that wait.
  f.routing(() => {
    if (++reads === 2) f.route("recipient_restricted");
    return null;
  });
  const result = await f.call(ARCHIVE_THREE);
  expect(result, "CHECK_WAIT_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "recipient_restricted" },
  });
  expect(received(f), "CHECK_WAIT_NO_READ").toEqual(["tools/list"]);
  // The stop is that call's alone: the next call is checked afresh, on a reading that no longer moves under it.
  expect(await f.call(ARCHIVE_THREE), "CHECK_WAIT_NEXT_CALL_RUNS").toMatchObject({
    ok: true,
    admission: "card",
  });
});

test("host routing that turns away while a write's answer to Google's read approval is recorded sends no answer and shows no answered item (#5563)", async () => {
  const f = fixture("ask", { approvals: true });
  const record = f.store.recordAnswer.bind(f.store);
  f.store.recordAnswer = async (answer) => {
    await record(answer);
    // The re-preparation's first read, answered for the write: routing turns away while that answer is recorded.
    if (answer.answeredBy.kind === "write") {
      f.routing(() => "recipient_restricted");
      f.route("recipient_restricted");
    }
  };
  const result = await f.call(ARCHIVE_THREE);
  expect(result, "RECORDING_ROUTING_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "recipient_restricted" },
  });
  const answers = f.fake.requests
    .filter((request) => request.params.inputResponses)
    .map((request) => request.params.arguments?.messageId);
  // The first preparation's three answers went; the re-preparation's first did not.
  expect(answers, "RECORDING_ROUTING_NO_ANSWER").toEqual([HALL, LOOM, SWINE]);
  expect(f.answered, "RECORDING_ROUTING_NO_ITEM").toEqual([]);
  expect(f.store.answers("ithaca"), "RECORDING_ROUTING_DISCARDED").toEqual([]);
  expect(f.audits[0]!.approvals!.slice(3), "RECORDING_ROUTING_DECLINED").toEqual([
    { tool: "get_message", answeredBy: "none", choice: null, reason: "recipient_restricted" },
  ]);
  expect(f.writes(), "RECORDING_ROUTING_NO_WRITE").toEqual([]);
});

test("host routing that turns away while the owner's session grant for a pre-read is stored sends no answer for that read (#5563)", async () => {
  const f = fixture("ask", { approvals: true });
  f.answer(async (card) =>
    (card.input as { request?: string }).request === "read"
      ? { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" }, forSession: true }
      : { behavior: "allow" },
  );
  const grant = f.store.grant.bind(f.store);
  f.store.grant = async (...args) => {
    await grant(...args);
    f.routing(() => "recipient_restricted");
    f.route("recipient_restricted");
  };
  const result = await f.call(ARCHIVE_THREE);
  expect(result, "GRANT_STORAGE_ROUTING_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "recipient_restricted" },
  });
  expect(
    f.fake.requests.filter((request) => request.params.inputResponses),
    "GRANT_STORAGE_ROUTING_NO_ANSWER",
  ).toEqual([]);
  // The owner's card had answered Allow for this session: the write's refusal withholds that answer (#5604 item 55).
  expect(f.audits[0]!.approvals, "GRANT_STORAGE_ROUTING_DECLINED").toEqual([
    {
      tool: "get_message",
      answeredBy: "card",
      choice: null,
      reason: "recipient_restricted",
      withheld: true,
      toolUseId: f.readCards()[0]!.toolUseId,
    },
  ]);
  expect(
    [f.readCards().length, f.writeCards().length, f.writes().length],
    "GRANT_STORAGE_ROUTING_NO_WRITE",
  ).toEqual([1, 0, 0]);
});

// ------------------------------------------------------------------ #5576: an answer that never left never reads as answered

/** The answered items the owner's screen keeps: one per id, the later frame for an id in its place. */
const drawnItems = (answers: GoogleReadAnswered[]) => [
  ...new Map(answers.map((answer) => [answer.id, answer])).values(),
];

for (const [what, change, reason] of TRANSPORT_CHANGES)
  test(`host ${what} that changes while a write's own answer to Google's read approval waits for its token leaves no item that reads as answered: it is withheld, with its cause (#5576)`, async () => {
    const f = fixture("ask", { approvals: true });
    let changed = false;
    // The re-preparation's first read is answered for the write and its item emitted before the request carrying that
    // answer takes its token: the change lands in that token wait.
    f.beforeToken(() => {
      if (!changed && f.answered.length === 1) {
        changed = true;
        change(f);
      }
    });
    const result = await f.call(ARCHIVE_THREE);
    expect(result, `WITHHELD_REFUSED ${what}`).toMatchObject({ ok: false, error: { reason } });
    const sent = f.fake.requests
      .filter((request) => request.params.inputResponses)
      .map((request) => request.params.arguments?.messageId);
    // The first preparation's three answers went; the one answered for the write did not.
    expect(sent, `WITHHELD_ANSWER_NOT_SENT ${what}`).toEqual([HALL, LOOM, SWINE]);
    const shown = f.answered[0]!;
    expect(shown, `WITHHELD_ITEM_SHOWN_FIRST ${what}`).toMatchObject({
      tool: "get_message",
      answeredBy: { kind: "write" },
    });
    const withheld = { ...shown, withheld: { reason } };
    expect(drawnItems(f.answered), `WITHHELD_FRAME ${what}`).toEqual([withheld]);
    expect(f.store.answers("ithaca"), `WITHHELD_REPLAY ${what}`).toEqual([withheld]);
    const row = f.db
      .query("SELECT answer_json FROM google_read_answers WHERE id=?")
      .get(shown.id) as { answer_json: string };
    expect(JSON.parse(row.answer_json), `WITHHELD_ROW ${what}`).toEqual(withheld);
    expect(f.audits[0]!.approvals!.slice(3), `WITHHELD_AUDIT ${what}`).toEqual([
      { tool: "get_message", answeredBy: "write", choice: null, reason, withheld: true },
    ]);
    expect(
      GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse(f.audits[0]).success,
      `WITHHELD_AUDIT_EVENT_VALID ${what}`,
    ).toBe(true);
    expect(f.writes(), `WITHHELD_NO_WRITE ${what}`).toEqual([]);
  });

test("host write's own answer whose request went keeps its item answered, and its audit records the answer sent (#5576)", async () => {
  const f = fixture("ask", { approvals: true });
  const result = await f.call(ARCHIVE_THREE);
  expect(result, "SENT_ANSWER_CALL_RUNS").toMatchObject({ ok: true });
  expect(f.answered.length, "SENT_ANSWER_ITEMS").toBeGreaterThan(0);
  expect(
    f.answered.filter((answer) => answer.withheld),
    "SENT_ANSWER_NONE_WITHHELD",
  ).toEqual([]);
  expect(
    f.store.answers("ithaca").filter((answer) => answer.withheld),
    "SENT_ANSWER_REPLAY_NONE_WITHHELD",
  ).toEqual([]);
  expect(
    f.audits[0]!.approvals!.filter((entry) => entry.withheld || entry.choice === null),
    "SENT_ANSWER_AUDIT_ALL_SENT",
  ).toEqual([]);
});

test("host write's answer the owner chose on a pre-read's card whose request was refused before it left is not audited as sent (#5576)", async () => {
  const f = fixture("ask", { approvals: true });
  let changed = false;
  // The first preparation's first read: its card is answered, and routing turns away while the answer's request waits for its token.
  f.answer(async (card) => {
    if ((card.input as { request?: string }).request === "read" && !changed) {
      f.beforeToken(() => {
        if (!changed) {
          changed = true;
          f.routing(() => "recipient_restricted");
          f.route("recipient_restricted");
        }
      });
    }
    return (card.input as { request?: string }).request === "read"
      ? { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } }
      : { behavior: "allow" };
  });
  const result = await f.call(ARCHIVE_THREE);
  expect(result, "CARD_WITHHELD_REFUSED").toMatchObject({
    ok: false,
    error: { reason: "recipient_restricted" },
  });
  expect(
    f.fake.requests.filter((request) => request.params.inputResponses),
    "CARD_WITHHELD_NOT_SENT",
  ).toEqual([]);
  expect(f.audits[0]!.approvals, "CARD_WITHHELD_AUDIT").toEqual([
    {
      tool: "get_message",
      answeredBy: "card",
      choice: null,
      reason: "recipient_restricted",
      withheld: true,
      toolUseId: f.readCards()[0]!.toolUseId,
    },
  ]);
  expect(f.answered, "CARD_WITHHELD_NO_ITEM").toEqual([]);
});

const CREATE_ITHACA: GoogleToolCall = {
  tool: "brain_google_gmail_draft",
  input: {
    action: "create",
    to: ["penelope@example.com"],
    subject: "Ithaca",
    body: "The ship is ready.",
  },
};

for (const posture of ["interactive", "voice"] as const)
  test(`host ${posture} draft written after a reconnect that landed once the call began binds its read-back to the credential that wrote it: answered by the write (#5563)`, async () => {
    const f = fixture("allow", { approvals: true });
    f.posture(posture);
    let reconnected = false;
    // The call's first token: the same account, connected again before the write request takes its own.
    f.beforeToken(() => {
      if (!reconnected) {
        reconnected = true;
        f.status.connectedAt = "2026-07-12T10:00:00Z";
      }
    });
    const result = await f.call(CREATE_ITHACA);
    expect(result, `WRITER_AT_REQUEST_VERIFIED ${posture}`).toMatchObject({
      ok: true,
      result: { fingerprint: expect.any(String) },
    });
    expect(f.readCards(), `WRITER_AT_REQUEST_NO_CARD ${posture}`).toEqual([]);
    expect(answeredBy(f.answered), `WRITER_AT_REQUEST_ANSWERED_BY_WRITE ${posture}`).toEqual([
      "get_draft write",
    ]);
  });

test("host draft whose write request's token names no credential binds nothing: its read-back goes to the owner's card (#5563)", async () => {
  const f = fixture("allow", { approvals: true });
  f.unidentified();
  const result = await f.call(CREATE_ITHACA);
  expect(structuredClone(result), "WRITER_UNNAMED_VERIFIED").toMatchObject({
    ok: true,
    result: { fingerprint: expect.any(String) },
  });
  const id = (result as { result: { draft_id: string } }).result.draft_id;
  expect(readTools(f.readCards()), "WRITER_UNNAMED_CARD").toEqual([`get_draft ${id}`]);
  expect(f.answered, "WRITER_UNNAMED_NOT_ANSWERED").toEqual([]);
});

/** Write refusals that can follow a pre-read, each made after the first `get_message` went (#5563 M1). */
const AFTER_READ: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
  [
    "policy_changed",
    (f) => f.livePolicy({ ...googlePolicy("ask"), operations: { "gmail.modify": "deny" } }),
  ],
  ["voice_posture", (f) => f.posture("voice")],
  ["cancelled", (f) => f.end()],
  ["safety_changed", (f) => f.reviseSafety()],
  // The owner declines the card its three pre-reads came before.
  ["declined", (f) => f.answer(async () => ({ behavior: "deny", message: "Not today." }))],
];
for (const [reason, change] of AFTER_READ)
  test(`host write refused ${reason} after one of its pre-reads went says nothing was changed, never that nothing was sent (#5563)`, async () => {
    let f: ReturnType<typeof fixture> | undefined,
      changed = false;
    f = fixture("ask", {
      onCall: (name) => {
        if (name === "get_message" && !changed) {
          changed = true;
          change(f!);
        }
      },
    });
    const result = await f.call(ARCHIVE_THREE);
    expect(result, `AFTER_READ_REFUSED ${reason}`).toMatchObject({ ok: false, error: { reason } });
    expect(
      f.fake.calls.filter((name) => name === "get_message").length,
      `AFTER_READ_READ_WENT ${reason}`,
    ).toBeGreaterThan(0);
    const message = (result as { error: GoogleError }).error.message;
    expect(
      [/nothing was sent|sent nothing/i.test(message), /nothing was changed/i.test(message)],
      `AFTER_READ_MESSAGE_TRUE ${reason}`,
    ).toEqual([false, true]);
  });

// ------------------------------------------------------------------ #5563 fix round: refusals after a partial write, and stray preparation reads

/** What stops a card-less modify between its calls once its first message changed (#5563 review F1). */
const BETWEEN_CALLS: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
  [
    "policy_changed",
    (f) => f.livePolicy({ ...googlePolicy("ask"), operations: { "gmail.modify": "deny" } }),
  ],
  ["cancelled", (f) => f.end()],
  ["safety_changed", (f) => f.reviseSafety()],
];
const ARCHIVE_TWO: GoogleToolCall = {
  tool: "brain_google_gmail_modify",
  input: { message_ids: [HALL, SWINE], remove_label_ids: ["INBOX"] },
};
/** Whether a refusal says no further changes were made, and whether it claims nothing was changed or sent. */
const furtherClaims = (result: GoogleToolResult) => {
  const message = (result as { error: GoogleError }).error.message;
  return [
    /no further changes were made/i.test(message),
    /nothing was changed|nothing was sent|sent nothing/i.test(message),
  ];
};

for (const [reason, change] of BETWEEN_CALLS)
  test(`host card-less modify stopped ${reason} after its first message changed says no further changes were made, and keeps what changed (#5563)`, async () => {
    let f: ReturnType<typeof fixture> | undefined,
      changed = false;
    f = fixture("allow", {
      onCall: (name) => {
        if (name === "update_message_labels" && !changed) {
          changed = true;
          change(f!);
        }
      },
    });
    const result = await f.call(ARCHIVE_TWO);
    expect(result, `BETWEEN_CALLS_PARTIAL ${reason}`).toMatchObject({
      ok: false,
      error: { reason },
      partial: {
        changed_message_ids: [HALL],
        unchanged_message_ids: [SWINE],
        unknown_message_ids: [],
      },
    });
    expect(
      f.mailbox.messages.get(HALL)!.labelIds,
      `BETWEEN_CALLS_CHANGE_STANDS ${reason}`,
    ).not.toContain("INBOX");
    expect(furtherClaims(result), `BETWEEN_CALLS_MESSAGE_TRUE ${reason}`).toEqual([true, false]);
  });

test("host card-less modify whose second call Google asks to confirm declines it and says no further changes were made (#5563)", async () => {
  const f = fixture("allow");
  f.mailbox.script(`update_message_labels ${SWINE}`, { result: prompt() });
  const result = await f.call(ARCHIVE_TWO);
  expect(result, "CONFIRMATION_AFTER_CHANGE_PARTIAL").toMatchObject({
    ok: false,
    error: { code: "approval_denied", reason: "confirmation_not_shown" },
    partial: {
      changed_message_ids: [HALL],
      unchanged_message_ids: [SWINE],
      unknown_message_ids: [],
    },
  });
  expect(furtherClaims(result), "CONFIRMATION_AFTER_CHANGE_MESSAGE_TRUE").toEqual([true, false]);
});

test("host card-less modify whose routing turns away after its first message changed says it stopped before its next request, never that nothing changed (#5563)", async () => {
  let f: ReturnType<typeof fixture> | undefined;
  f = fixture("allow", {
    onCall: (name) => {
      if (name === "update_message_labels") f!.route("recipient_restricted");
    },
  });
  const result = await f.call(ARCHIVE_TWO);
  expect(result, "ROUTING_AFTER_CHANGE_PARTIAL").toMatchObject({
    ok: false,
    error: { reason: "recipient_restricted" },
    partial: { changed_message_ids: [HALL] },
  });
  expect(
    [
      (result as { error: GoogleError }).error.message.includes(
        "stopped before its next request to Google",
      ),
      furtherClaims(result)[1],
    ],
    "ROUTING_AFTER_CHANGE_MESSAGE_TRUE",
  ).toEqual([true, false]);
});

test("host trash stopped after its first message moved says no further changes were made, and keeps what moved (#5563)", async () => {
  let f: ReturnType<typeof fixture> | undefined,
    changed = false;
  f = fixture("allow", {
    onCall: (name) => {
      if (name === "trash_message" && !changed) {
        changed = true;
        f!.livePolicy({ ...googlePolicy("ask"), operations: { "gmail.trash": "deny" } });
      }
    },
  });
  const result = await f.call({
    tool: "brain_google_gmail_trash",
    input: { message_ids: [HALL, SWINE] },
  });
  expect(result, "TRASH_BETWEEN_CALLS_PARTIAL").toMatchObject({
    ok: false,
    error: { reason: "policy_changed" },
    partial: {
      changed_message_ids: [HALL],
      unchanged_message_ids: [SWINE],
      unknown_message_ids: [],
    },
  });
  expect(furtherClaims(result), "TRASH_BETWEEN_CALLS_MESSAGE_TRUE").toEqual([true, false]);
});

/** A modify factory that starts one more read of its own and does not await it, parked on the account's read slots (#5563 review R4). */
function strayRead(
  options: {
    onPrepare?: (stray: { release(): Promise<unknown> }) => Promise<void>;
    beforeStray?: () => void;
  } = {},
) {
  const gate = Promise.withResolvers<void>(),
    signal = new AbortController().signal;
  let held: Promise<unknown>[] = [],
    answer: Promise<unknown> | undefined,
    prepared = 0;
  const release = async () => {
    gate.resolve();
    await Promise.all(held);
    return answer;
  };
  const factories = (base: GoogleWriteFactories): GoogleWriteFactories => ({
    ...base,
    "gmail.modify": async (turn, call, account, io) => {
      if (++prepared === 2) await options.onPrepare?.({ release });
      const result = await base["gmail.modify"]!(turn, call, account, io);
      if (prepared === 1) {
        const opened = await io.transport(ACCOUNT);
        if (!opened.ok) throw new Error("no transport");
        // Every read slot is taken, so the stray read waits for one after its preparation.
        held = Array.from({ length: 4 }, () =>
          accountCall(ACCOUNT, "read", signal, () => gate.promise),
        );
        options.beforeStray?.();
        answer = opened.client.execute(
          "gmail.message.get",
          { messageId: LOOM, messageFormat: "MINIMAL" },
          signal,
        );
      }
      return result;
    },
  });
  return { factories, release };
}

test("host read a preparation started but did not await is refused at its request once the write settled: Google never receives it (#5563)", async () => {
  const stray = strayRead();
  const f = fixture("allow", { factories: stray.factories });
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
  });
  expect(result, "STRAY_READ_WRITE_RAN").toMatchObject({
    ok: true,
    admission: "policy",
    result: { message_ids: [HALL] },
  });
  expect(await stray.release(), "STRAY_READ_REFUSED").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "admission_closed" },
  });
  expect(
    f.fake.requests.filter((request) => request.params.arguments?.messageId === LOOM),
    "STRAY_READ_NOT_SENT",
  ).toEqual([]);
});

test("host read the first preparation started but did not await is refused at its request in the re-preparation, which still runs (#5563)", async () => {
  let refused: unknown;
  const stray = strayRead({
    onPrepare: async ({ release }) => {
      refused = await release();
    },
  });
  const f = fixture("ask", { factories: stray.factories });
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
  });
  expect(refused, "STRAY_REPREPARE_READ_REFUSED").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "admission_closed" },
  });
  expect(
    f.fake.requests.filter((request) => request.params.arguments?.messageId === LOOM),
    "STRAY_REPREPARE_READ_NOT_SENT",
  ).toEqual([]);
  // The stray read's refusal is its own: the re-preparation's reads go, and the change runs on its card.
  expect(result, "STRAY_REPREPARE_WRITE_RAN").toMatchObject({
    ok: true,
    admission: "card",
    result: { message_ids: [HALL] },
  });
});

test("host read whose own check was still waiting when its preparation ended is refused at its request: its preparation is the one it began in (#5563)", async () => {
  // The stray read's check waits on routing until the write has settled.
  const checking = Promise.withResolvers<null>();
  let blockNext = false;
  const stray = strayRead({
    beforeStray: () => {
      blockNext = true;
    },
  });
  const f = fixture("allow", { factories: stray.factories });
  f.routing(() => {
    if (!blockNext) return null;
    blockNext = false;
    return checking.promise as unknown as null;
  });
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
  });
  expect(result, "STRAY_CHECKING_WRITE_RAN").toMatchObject({
    ok: true,
    result: { message_ids: [HALL] },
  });
  checking.resolve(null);
  expect(await stray.release(), "STRAY_CHECKING_READ_REFUSED").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "admission_closed" },
  });
  expect(
    f.fake.requests.filter((request) => request.params.arguments?.messageId === LOOM),
    "STRAY_CHECKING_READ_NOT_SENT",
  ).toEqual([]);
});

// ------------------------------------------------------------------ #5521: a cancelled write that never left; #4657: one approved write, one request

/** The engine's answer when the turn ends before a request leaves, and its form once an earlier call of the same write changed a message. */
const CANCELLED: GoogleError = {
  code: "policy_denied",
  reason: "cancelled",
  message: "The turn ended before dispatch; nothing was changed. Call again in a current turn.",
};
const CANCELLED_AFTER_CHANGE: GoogleError = {
  ...CANCELLED,
  message:
    "The turn ended before dispatch; no further changes were made. Call again in a current turn.",
};
const DRAFT_CREATE: GoogleToolCall = {
  tool: "brain_google_gmail_draft",
  input: {
    action: "create",
    to: ["penelope@example.com"],
    subject: "Ithaca",
    body: "The ship is ready.",
  },
};

/**
 * A token wait the turn's cancellation lands in while the token is genuinely pending (#5604 B item 8): the next token
 * the host asks for once `armed` says so is held, the turn is aborted while it waits, and the token is released only
 * when the test ends or, as a bound, after `TOKEN_HELD_MS`, so a call that waited for it is seen to have waited.
 */
const TOKEN_HELD_MS = 2_000;
function heldToken(f: ReturnType<typeof fixture>, armed: () => boolean = () => true) {
  const seen = { held: false, pendingAtAbort: false, settled: false };
  let release = () => {};
  cleanup.push(() => release());
  f.beforeToken(() => {
    if (seen.held || !armed()) return;
    seen.held = true;
    const token = new Promise<void>((resolve) => {
      const bound = setTimeout(resolve, TOKEN_HELD_MS);
      release = () => {
        clearTimeout(bound);
        resolve();
      };
    }).then(() => {
      seen.settled = true;
    });
    // The cancellation lands after the wait began, while the token is still pending.
    setTimeout(() => {
      seen.pendingAtAbort = !seen.settled;
      f.abort();
    }, 0);
    return token;
  });
  return seen;
}

test("host card-less draft create cancelled while it waits for its token answers policy_denied/cancelled: Google receives nothing, and its inverse is withdrawn (#5521)", async () => {
  // The first request of a fresh host is the catalog's; the second create's first request is its own.
  for (const when of ["first request", "own request"] as const) {
    const f = fixture("allow");
    if (when === "own request")
      expect(await f.call(DRAFT_CREATE), "CANCELLED_CREATE_EARLIER").toMatchObject({
        ok: true,
        admission: "policy",
      });
    const before = {
      requests: f.fake.requests.length,
      inverses: inverses(f.db),
      drafts: f.mailbox.drafts.size,
    };
    const token = heldToken(f);
    const result = await f.call(DRAFT_CREATE);
    // The cancellation reached the call while its token was still pending, and the call answered without it (#5604 B item 8).
    expect(
      [token.held, token.pendingAtAbort, token.settled],
      `CANCELLED_CREATE_TOKEN_PENDING ${when}`,
    ).toEqual([true, true, false]);
    expect(result, `CANCELLED_CREATE_ANSWER ${when}`).toEqual({
      ok: false,
      tool: "brain_google_gmail_draft",
      error: CANCELLED,
    });
    expect(
      f.fake.requests.length - before.requests,
      `CANCELLED_CREATE_NOTHING_RECEIVED ${when}`,
    ).toBe(0);
    expect(
      [inverses(f.db), f.mailbox.drafts.size],
      `CANCELLED_CREATE_INVERSE_WITHDRAWN ${when}`,
    ).toEqual([before.inverses, before.drafts]);
  }
});

test("host card-less modify whose second call is cancelled while it waits for its token answers policy_denied/cancelled and lists that message unchanged (#5521)", async () => {
  let armed = false;
  const f: ReturnType<typeof fixture> = fixture("allow", {
    onCall: (name) => {
      if (name === "update_message_labels") armed = true;
    },
  });
  const token = heldToken(f, () => armed);
  const result = await f.call(ARCHIVE_TWO);
  expect(
    [token.held, token.pendingAtAbort, token.settled],
    "CANCELLED_MODIFY_TOKEN_PENDING",
  ).toEqual([true, true, false]);
  expect(result, "CANCELLED_MODIFY_ANSWER").toEqual({
    ok: false,
    tool: "brain_google_gmail_modify",
    error: CANCELLED_AFTER_CHANGE,
    partial: {
      changed_message_ids: [HALL],
      unchanged_message_ids: [SWINE],
      unknown_message_ids: [],
    },
  });
  expect(valid(result), "CANCELLED_MODIFY_SCHEMA").toBe(true);
  expect(
    [
      f.writes().map((request) => request.params.arguments?.messageId),
      f.mailbox.messages.get(SWINE)!.labelIds?.includes("INBOX"),
    ],
    "CANCELLED_MODIFY_SECOND_NOT_SENT",
  ).toEqual([[HALL], true]);
  expect(
    inverses(f.db).map((row) => [row.state, row.inverse]),
    "CANCELLED_MODIFY_EARNED_INVERSE",
  ).toEqual([
    ["confirmed", { kind: "gmail.modify", changes: [undoArchive(HALL)], unknown_message_ids: [] }],
  ]);
});

test("host write cancelled once its request left still answers outcome_unknown: a draft create, and a modify's second call (#5521)", async () => {
  let f: ReturnType<typeof fixture> | undefined;
  f = fixture("allow", {
    onCall: (name) => {
      if (name === "create_draft") f!.abort();
    },
  });
  expect(await f.call(DRAFT_CREATE), "CANCELLED_AFTER_ADMISSION_CREATE").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown", reason: "cancelled" },
  });
  expect(
    [inverses(f.db).map((row) => row.state), f.mailbox.drafts.size],
    "CANCELLED_AFTER_ADMISSION_CREATE_UNKNOWN",
  ).toEqual([["unknown"], 1]);
  let g: ReturnType<typeof fixture> | undefined,
    calls = 0;
  g = fixture("allow", {
    onCall: (name) => {
      if (name === "update_message_labels" && ++calls === 2) g!.abort();
    },
  });
  expect(await g.call(ARCHIVE_TWO), "CANCELLED_AFTER_ADMISSION_MODIFY").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown", reason: "cancelled" },
    partial: {
      changed_message_ids: [HALL],
      unchanged_message_ids: [],
      unknown_message_ids: [SWINE],
    },
  });
});

/** A digest's ledger row as stored, its cause included; null when there is none. */
function digestRow(path: string, digest: string): { state: string; cause: string | null } | null {
  if (!existsSync(path)) return null;
  const db = new Database(path, { readonly: true });
  try {
    return db
      .query<{ state: string; cause: string | null }, [string]>(
        "SELECT state,cause FROM sent_digests WHERE digest=?",
      )
      .get(digest);
  } finally {
    db.close();
  }
}
const sendRequests = (f: ReturnType<typeof fixture>) =>
  f.fetched.filter((entry) => entry === "POST send_message").length;
const shownDigest = (f: ReturnType<typeof fixture>) =>
  (f.cards[0]!.input as SendCardInput).payload.message.digest;

/** What can follow a send's request when its answer never says it sent (#4657). Only the first was run by Google here. */
const SEND_AFTER_REQUEST: Array<[string, (f: ReturnType<typeof fixture>) => void, string]> = [
  ["accepted with its response dropped", (f) => f.dropResponse("send_message"), "connection"],
  ["a 5xx", (f) => f.mailbox.script("send_message", { status: 500 }), "transient_http"],
  [
    "a stream that ends without a result",
    (f) =>
      f.mailbox.script("send_message", {
        stream: ["event: message\n", 'data: {"jsonrpc":"2.0","result":'],
      }),
    "invalid_json",
  ],
  ["a 401", (f) => f.mailbox.script("send_message", { status: 401 }), "revoked"],
  ["a 403", (f) => f.mailbox.script("send_message", { status: 403 }), "http_403"],
];
for (const [what, arrange, reason] of SEND_AFTER_REQUEST)
  test(`host send ${what} made exactly one request and nothing after it, keeps its digest pending with an outcome-unknown cause, and refuses a second approval (#4657)`, async () => {
    const f = fixture();
    const draftId = f.mailbox.seedDraft(SEND_FIELDS);
    arrange(f);
    expect(await f.call(sendCall(draftId)), `ONE_SEND_ANSWER ${what}`).toEqual({
      ok: false,
      tool: "brain_google_gmail_send",
      error: { code: "outcome_unknown", reason, message: SEND_MAY_HAVE_GONE },
    });
    expect(
      [sendRequests(f), f.fetched.at(-1)],
      `ONE_SEND_ONE_REQUEST_NOTHING_AFTER ${what}`,
    ).toEqual([1, "POST send_message"]);
    expect(
      digestRow(f.ledgerPath, shownDigest(f)),
      `ONE_SEND_PENDING_UNKNOWN_CAUSE ${what}`,
    ).toEqual({ state: "pending", cause: `outcome_unknown/${reason}` });
    // The same input approved again: refused before any card, and Google receives no second send.
    expect(await f.call(sendCall(draftId)), `ONE_SEND_SECOND_REFUSED ${what}`).toMatchObject({
      ok: false,
      error: { code: "outcome_unknown", reason: "digest_pending" },
    });
    expect(
      [f.cards.length, sendRequests(f), f.mailbox.sent.length],
      `ONE_SEND_NEVER_TWICE ${what}`,
    ).toEqual([1, 1, what.startsWith("accepted") ? 1 : 0]);
  });

test("host send whose token refresh fails before its request reserves nothing and sends nothing; approved again, it sends once (#4657)", async () => {
  let executions = 0,
    armed = false;
  // The send's own token is the first one after its execution starts: the catalog is already known. Only the first send's fails.
  const f = fixture("ask", {
    factories: (base) => ({
      ...base,
      "gmail.draft.send": async (...args) => {
        const prepared = await base["gmail.draft.send"]!(...args);
        return {
          ...prepared,
          execute: (admit, hooks) => {
            armed = ++executions === 1;
            return prepared.execute(admit, hooks);
          },
        };
      },
    }),
  });
  f.beforeToken(() => {
    if (armed) {
      armed = false;
      throw new GoogleTokenError("refresh_refused");
    }
  });
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  expect(await f.call(sendCall(draftId)), "TOKEN_FAILED_SEND_ANSWER").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "refresh_refused" },
  });
  expect(
    [digestRow(f.ledgerPath, shownDigest(f)), sendRequests(f)],
    "TOKEN_FAILED_SEND_NOTHING_RESERVED_OR_SENT",
  ).toEqual([null, 0]);
  expect(await f.call(sendCall(draftId)), "TOKEN_FAILED_SEND_APPROVED_AGAIN").toMatchObject({
    ok: true,
    admission: "card",
  });
  expect(
    [f.cards.length, sendRequests(f), f.mailbox.sent.length],
    "TOKEN_FAILED_SEND_ONCE",
  ).toEqual([2, 1, 1]);
});

test("host send whose allowed confirmation answer fails its token refresh releases its reservation as not dispatched; approved again, it sends once (#4657)", async () => {
  let armed = false;
  const f = fixture("ask", {
    onCall: (name) => {
      if (name === "send_message") armed = true;
    },
  });
  f.beforeToken(() => {
    if (armed) {
      armed = false;
      throw new GoogleTokenError("refresh_refused");
    }
  });
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  f.mailbox.script("send_message", { result: prompt() });
  expect(await f.call(sendCall(draftId)), "TOKEN_FAILED_ANSWER_ANSWER").toMatchObject({
    ok: false,
    error: { code: "unavailable", reason: "refresh_refused" },
  });
  expect(
    f.writes().map((request) => request.params.inputResponses ?? null),
    "TOKEN_FAILED_ANSWER_NOT_SENT",
  ).toEqual([null]);
  expect(
    [digestRow(f.ledgerPath, shownDigest(f)), f.ledger.sentDigest(ACCOUNT, shownDigest(f))],
    "TOKEN_FAILED_ANSWER_RELEASED",
  ).toEqual([{ state: "pending", cause: "mcp/not_dispatched" }, null]);
  expect(await f.call(sendCall(draftId)), "TOKEN_FAILED_ANSWER_APPROVED_AGAIN").toMatchObject({
    ok: true,
    admission: "card",
  });
  expect(
    [f.cards.length, sendRequests(f), f.mailbox.sent.length],
    "TOKEN_FAILED_ANSWER_SENDS_ONCE",
  ).toEqual([2, 2, 1]);
});

test("host send whose execution asks for a second admission is refused already_dispatched: one approved card is one send (#4657)", async () => {
  let second: unknown;
  const f = fixture("ask", {
    factories: (base) => ({
      ...base,
      "gmail.draft.send": async (...args) => {
        const prepared = await base["gmail.draft.send"]!(...args);
        // A factory that tries the same send again after it went: the engine admits one dispatch per card.
        return {
          ...prepared,
          execute: async (admit, hooks) => {
            const first = await prepared.execute(admit, hooks);
            second = await prepared.execute(admit, hooks);
            return first;
          },
        };
      },
    }),
  });
  const draftId = f.mailbox.seedDraft(SEND_FIELDS);
  expect(await f.call(sendCall(draftId)), "SECOND_ADMISSION_FIRST_SENT").toMatchObject({
    ok: true,
    admission: "card",
  });
  expect(second, "SECOND_ADMISSION_REFUSED").toMatchObject({
    ok: false,
    notDispatched: true,
    error: { code: "policy_denied", reason: "already_dispatched" },
  });
  expect(
    [sendRequests(f), f.mailbox.sent.length, f.ledger.sentDigest(ACCOUNT, shownDigest(f))],
    "SECOND_ADMISSION_ONE_SEND",
  ).toEqual([1, 1, "sent"]);
});

// ------------------------------------------------------------------ #5756: the training gate on writes

/** The model provider the turn sends to (#5127). */
const RECIPIENT: GoogleTrainingModelRecipient = {
  kind: "model",
  backend: "claude",
  origin: "https://api.anthropic.com",
  billing: "subscription",
  vendor: "anthropic",
};
/** The real training gate over the fixture's own confirmation store, with no confirmation recorded. */
const untrained = (db: Database) =>
  createGoogleTrainingGate({
    store: createGoogleTrainingConfirmations(db),
    brainId: "brain",
    principal: () => "owner",
    now: () => Date.parse("2026-07-12T09:00:00Z"),
  });
/** One call of each Gmail write tool. */
const WRITE_CALLS: GoogleToolCall[] = [
  {
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
  },
  { tool: "brain_google_gmail_trash", input: { message_ids: [HALL] } },
  {
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  },
  { tool: "brain_google_gmail_send", input: { draft_id: "r-1234567890123456789" } },
];

// A voice turn's irreversible write needs a card voice cannot show, and the policy refuses it (`voice_posture`) before any
// Google request whatever the training gate holds; its reversible writes run card-less here, and reach the gate.
const UNATTENDED: [string, Partial<GoogleToolsTurn>, GoogleToolCall][] = [
  ...WRITE_CALLS.map((call): [string, Partial<GoogleToolsTurn>, GoogleToolCall] => [
    "no owner's client to see the warning",
    { connectedPrincipals: () => [] },
    call,
  ]),
  ...WRITE_CALLS.filter(
    (call) => call.tool === "brain_google_gmail_modify" || call.tool === "brain_google_gmail_draft",
  ).map((call): [string, Partial<GoogleToolsTurn>, GoogleToolCall] => [
    "a voice turn",
    { posture: "voice", connectedPrincipals: () => ["odysseus"] },
    call,
  ]),
];
for (const [unattended, turn, call] of UNATTENDED)
  test(`host ${call.tool} with no training confirmation and ${unattended} refuses training_unconfirmed before any Google request (#5756)`, async () => {
    // The turn's own permission callback, which a training warning would be raised through: it never reaches
    // `f.cards`, so it is spied on itself (#5604 B item 21).
    const asked: PermissionRequest[] = [];
    const f = fixture("allow", {
      training: untrained,
      turn: {
        trainingRecipient: () => RECIPIENT,
        trainingGeneration: () => 1,
        requestPermission: async (request) => {
          asked.push(request);
          return { behavior: "allow", updatedInput: { choice: "PROCEED" } };
        },
        ...turn,
      },
    });
    const result = await f.call(call);
    expect(f.fake.requests, `UNTRAINED_WRITE_NOTHING_SENT ${call.tool}`).toEqual([]);
    expect(result, `UNTRAINED_WRITE_REFUSED ${call.tool}`).toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "training_unconfirmed" },
    });
    expect(f.cards, `UNTRAINED_WRITE_NO_CARD ${call.tool}`).toEqual([]);
    expect(asked, `UNTRAINED_WRITE_NO_PERMISSION_ASKED ${call.tool}`).toEqual([]);
    expect(f.writes(), `UNTRAINED_WRITE_NO_WRITE ${call.tool}`).toEqual([]);
  });

test("host write whose model recipient changes between its pre-read and its dispatch sends no write: the per-request recheck withholds it (#5756)", async () => {
  // The recipient stands until Google receives the write's pre-read, and has changed by the time its write would leave.
  let changed = false;
  const stages: string[] = [];
  const f = fixture("allow", {
    training: () => ({
      admit: async () => ({
        ok: true,
        recheck: (stage) => {
          stages.push(stage);
          return changed
            ? {
                code: "policy_denied",
                reason: "training_recipient_unknown",
                message: "The model provider changed.",
              }
            : null;
        },
      }),
    }),
    onCall: (name) => {
      if (name === "get_message") changed = true;
    },
  });
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
  });
  expect(f.fake.calls, "RECHECK_PREREAD_SENT").toContain("get_message");
  expect(f.writes(), "RECHECK_WITHHOLDS_DISPATCH").toEqual([]);
  expect(stages, "RECHECK_RAN_AT_DISPATCH").toContain("dispatch");
  expect(result, "RECHECK_REFUSES_WRITE").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "training_recipient_unknown" },
  });
  expect(
    (result as { error: { message: string } }).error.message,
    "RECHECK_SAYS_NOT_SENT",
  ).toContain("was not sent");
  expect(f.mailbox.messages.get(HALL)!.labelIds, "RECHECK_MESSAGE_UNCHANGED").toContain("INBOX");
});

// ------------------------------------------------------------------ #5756 review F1: a refusal's Gmail ids pass the release check

/** The release check's refusal once the turn's model recipient changed (#5550). */
const RECIPIENT_CHANGED: GoogleError = {
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message: "The model provider changed.",
};
/** An admission whose recipient stands until `changed()` says otherwise, at every stage. */
const admittedUntil = (changed: () => boolean) => () => ({
  admit: async () => ({
    ok: true as const,
    recheck: () => (changed() ? RECIPIENT_CHANGED : null),
  }),
});

test("host thread modify whose model recipient changes after its first message's write returns none of the ids it discovered (#5756 review F1)", async () => {
  // The recipient stands until Google receives the thread's first write; the second write is refused before it leaves.
  let changed = false;
  const noted: string[][] = [];
  const f = fixture("allow", {
    training: admittedUntil(() => changed),
    onCall: (name) => {
      if (name === "update_message_labels") changed = true;
    },
    noted: async (_turn, prints) => {
      noted.push(prints.ids);
    },
  });
  // The model names only the thread; the write discovers the hall's message and the loom's in it.
  f.mailbox.messages.get(LOOM)!.threadId = HALL;
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { thread_ids: [HALL], remove_label_ids: ["INBOX"] },
  });
  expect(
    f.writes().map((request) => request.params.arguments?.messageId),
    "THREAD_RECHECK_FIRST_WRITE_ONLY",
  ).toEqual([HALL]);
  expect(f.mailbox.messages.get(LOOM)!.labelIds, "THREAD_RECHECK_SECOND_UNCHANGED").toContain(
    "INBOX",
  );
  // The note rule records nothing the model did not receive.
  expect(noted, "THREAD_RECHECK_NOTHING_NOTED").toEqual([]);
  expect(result, "THREAD_RECHECK_RETURNS_NO_IDS").toEqual({
    ok: false,
    tool: "brain_google_gmail_modify",
    error: {
      code: "policy_denied",
      reason: "training_recipient_unknown",
      message: expect.stringContaining("was not sent"),
    },
  });
  expect(JSON.stringify(result), "THREAD_RECHECK_NO_DISCOVERED_ID").not.toContain(LOOM);
  expect(valid(result), "THREAD_RECHECK_SCHEMA").toBe(true);
});

test("host withholds partial Gmail ids when the reply is lost and the recipient changes during audit", async () => {
  let changed = false;
  const f = fixture("allow", {
    training: admittedUntil(() => changed),
    audited: () => {
      changed = true;
    },
  });
  f.dropResponse("update_message_labels");
  const result = await f.call(ARCHIVE_TWO);
  expect(f.writes()).toHaveLength(1);
  expect(result, "UNKNOWN_PARTIAL_WITHHELD").toEqual({
    ok: false,
    tool: "brain_google_gmail_modify",
    error: { code: "outcome_unknown", reason: "connection", message: expect.any(String) },
  });
});

test("host modify that stops at a failed call and whose model recipient changes while its line is written returns none of its ids, and its note record is taken back (#5756 review F1)", async () => {
  let changed = false;
  const noted: string[][] = [],
    takenBack: string[][] = [];
  const f = fixture("allow", {
    training: admittedUntil(() => changed),
    noted: async (_turn, prints) => {
      noted.push(prints.ids);
      return async () => {
        takenBack.push(prints.ids);
      };
    },
    // The recipient changes while the call's line is written.
    audited: () => {
      changed = true;
    },
  });
  f.mailbox.script(`update_message_labels ${LOOM}`, { status: 403 });
  const result = await f.call({
    tool: "brain_google_gmail_modify",
    input: { message_ids: [HALL, LOOM, SWINE], remove_label_ids: ["INBOX"] },
  });
  expect(
    f.writes().map((request) => request.params.arguments?.messageId),
    "PARTIAL_RECHECK_STOPPED",
  ).toEqual([HALL, LOOM]);
  // The refusal keeps its own error, which says what Google answered, and drops the ids it carried.
  expect(result, "PARTIAL_RECHECK_RETURNS_NO_IDS").toEqual({
    ok: false,
    tool: "brain_google_gmail_modify",
    error: { code: "forbidden", reason: "http_403", message: "Google refused access." },
  });
  expect(valid(result), "PARTIAL_RECHECK_SCHEMA").toBe(true);
  expect(noted.length, "PARTIAL_RECHECK_NOTED_BEFORE_LINE").toBe(1);
  expect(takenBack, "PARTIAL_RECHECK_RECORD_TAKEN_BACK").toEqual(noted);
  // Its line named no id and still says how the call ended: it needs no correction.
  expect(
    f.audits.map((line) => [line.outcome, line.code, line.reason]),
    "PARTIAL_RECHECK_ONE_LINE",
  ).toEqual([["refused", "forbidden", "http_403"]]);
});

// ------------------------------------------------------------------ #5604 item 25: an outcome-bearing refusal keeps its own error

/** When the turn's model recipient changes after a send's request left: before the call's line, or while it is written. */
const SEND_OUTCOME_STAGES: Array<["the send request" | "the call's line", boolean]> = [
  ["the send request", false],
  ["the call's line", true],
];
for (const [after, whileLined] of SEND_OUTCOME_STAGES)
  test(`host send whose outcome is unknown keeps "may have gone" when its model recipient changes after ${after} (#5604 item 25)`, async () => {
    let changed = false;
    const f = fixture("ask", {
      training: admittedUntil(() => changed),
      onCall: (name) => {
        if (name === "send_message" && !whileLined) changed = true;
      },
      audited: () => {
        if (whileLined) changed = true;
      },
    });
    const draftId = f.mailbox.seedDraft(SEND_FIELDS);
    f.mailbox.script("send_message", { status: 503 });
    const result = await f.call(sendCall(draftId));
    expect(sendRequests(f), `SEND_OUTCOME_REQUEST_LEFT ${after}`).toBe(1);
    expect(changed, `SEND_OUTCOME_RECIPIENT_CHANGED_CONTROL ${after}`).toBe(true);
    // The model is told the mail may have gone, never the generic training refusal that says nothing was sent.
    expect(result, `SEND_OUTCOME_KEEPS_MAY_HAVE_GONE ${after}`).toEqual({
      ok: false,
      tool: "brain_google_gmail_send",
      error: { code: "outcome_unknown", reason: "transient_http", message: SEND_MAY_HAVE_GONE },
    });
    expect(valid(result), `SEND_OUTCOME_SCHEMA ${after}`).toBe(true);
    // Its line says how the call ended, which the change does not alter: no correction follows.
    expect(
      f.audits.map((line) => [line.outcome, line.code, line.reason]),
      `SEND_OUTCOME_ONE_LINE ${after}`,
    ).toEqual([["refused", "outcome_unknown", "transient_http"]]);
  });

// ------------------------------------------------------------------ #5604 review F4: a write that may have been made keeps saying so

/**
 * Which record of a successful write's chat fails while the turn's model recipient changes: its cover in the note
 * rule's record, its Google mark (the write's provenance), or the note rule's record of the ids it returned.
 */
const UNRECORDED_STAGES: Array<["covered" | "marked" | "noted", string]> = [
  ["covered", "note_record_unavailable"],
  ["marked", "chat_not_marked"],
  ["noted", "note_record_unavailable"],
];
for (const [stage, reason] of UNRECORDED_STAGES)
  test(`host write whose ${stage} record fails while its model recipient changes keeps saying it may have been made (#5604 review F4)`, async () => {
    let changed = false;
    const fail = async () => {
      changed = true;
      throw new Error("The loom's ledger is closed.");
    };
    const f = fixture("allow", {
      training: admittedUntil(() => changed),
      ...(stage === "covered"
        ? { covered: fail }
        : stage === "marked"
          ? { marked: fail }
          : { noted: fail }),
    });
    const result = await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
    });
    expect(f.writes().length, `UNRECORDED_WRITE_LEFT ${stage}`).toBe(1);
    expect(changed, `UNRECORDED_RECIPIENT_CHANGED_CONTROL ${stage}`).toBe(true);
    // The model is told the change may have been made, never the training refusal that says its request was not sent.
    expect(result, `UNRECORDED_KEEPS_MAY_HAVE_BEEN_MADE ${stage}`).toEqual({
      ok: false,
      tool: "brain_google_gmail_modify",
      error: {
        code: "recording_unavailable",
        reason,
        message: expect.stringContaining("It may have been made"),
      },
    });
    expect(valid(result), `UNRECORDED_SCHEMA ${stage}`).toBe(true);
    expect(
      f.audits.map((line) => [line.outcome, line.code, line.reason]),
      `UNRECORDED_ONE_LINE ${stage}`,
    ).toEqual([["refused", "recording_unavailable", reason]]);
  });

// ------------------------------------------------------------------ #5604 review F2: no audit write starts after the purge

/**
 * Where the disconnect fences the host and begins its purge: while the note record of a result its changed model
 * recipient withholds is taken back, before the call's line is written, or after it and before its correction.
 */
const PURGED_WHILE_TAKEN_BACK: Array<["the call's line" | "the line's correction", boolean]> = [
  ["the call's line", false],
  ["the line's correction", true],
];
for (const [before, afterLine] of PURGED_WHILE_TAKEN_BACK)
  test(`host write fenced and purged while its note record is taken back for a changed recipient starts no audit write before ${before} (#5604 review F2)`, async () => {
    let changed = false,
      purged = false,
      fenced: Promise<void> | undefined;
    const late: GoogleCallAudit[] = [];
    const f = fixture("allow", {
      training: admittedUntil(() => changed),
      noted: async () => {
        // Before the line: the recipient changes while the record is written, so the result is withheld at once.
        if (!afterLine) changed = true;
        return async () => {
          fenced = f.host.fence();
          f.host.purge();
          purged = true;
        };
      },
      audited: (event) => {
        if (purged) late.push(event);
        // After the line: the recipient changes while it is written, so the returned result is withheld after it.
        if (afterLine) changed = true;
      },
    });
    const result = await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
    });
    await fenced;
    expect(f.writes().length, `PURGED_TAKEN_BACK_WRITE_LEFT ${before}`).toBe(1);
    expect(purged, `PURGED_TAKEN_BACK_CONTROL ${before}`).toBe(true);
    expect(late, `PURGED_TAKEN_BACK_NO_LINE_AFTER_PURGE ${before}`).toEqual([]);
    // The fence wins: the write's request reached Google, so its outcome is unknown, and the purge counted it.
    expect(result, `PURGED_TAKEN_BACK_ANSWER ${before}`).toMatchObject({
      ok: false,
      tool: "brain_google_gmail_modify",
      error: { code: "outcome_unknown", reason: "cancelled" },
    });
    expect(f.audits.length, `PURGED_TAKEN_BACK_LINES ${before}`).toBe(afterLine ? 1 : 0);
  });

// ------------------------------------------------------------------ #5604 item 11: a late refusal corrects the call's line

for (const fenced of [false, true])
  test(`host write whose unawaited pre-read is refused after the call's line was written ${fenced ? "and after the disconnect fence, records no correction" : "records a correction of that line's approvals, content-free"} (#5604 item 11)`, async () => {
    // Each line as the audit store serializes it when it is recorded, never the host's objects by reference.
    const lines: string[] = [];
    let lined!: () => void;
    const written = new Promise<void>((resolve) => {
      lined = resolve;
    });
    let strayRead: Promise<unknown> | undefined;
    const f = fixture("allow", {
      approvals: true,
      audited: (event) => {
        lines.push(JSON.stringify(event));
        lined();
      },
      factories: (base) => ({
        ...base,
        "gmail.modify": async (turn, call, account, io) => {
          // A pre-read the factory never awaits (a thread read, so its audit entry is told apart from the
          // modify's own message reads): it is still waiting on its card when the call writes its line.
          strayRead = io
            .transport(account)
            .then((opened) =>
              opened.ok
                ? opened.client.execute(
                    "gmail.thread.get",
                    { threadId: LOOM, messageFormat: "MINIMAL" },
                    turn.write?.signal,
                  )
                : null,
            )
            .catch(() => null);
          return base["gmail.modify"]!(turn, call, account, io);
        },
      }),
    });
    let strayCard = false,
      unfence!: () => void;
    const afterFence = new Promise<void>((resolve) => {
      unfence = resolve;
    });
    f.answer(async (card) => {
      const input = card.input as { request?: string; arguments?: { threadId?: string } };
      if (input.request !== "read") return { behavior: "allow" };
      // The stray read's card is answered only once the call's line is written, or once the fence went up.
      if (input.arguments?.threadId === LOOM) {
        strayCard = true;
        await (fenced ? afterFence : written);
      }
      return { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } };
    });
    const result = await f.call({
      tool: "brain_google_gmail_modify",
      input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
    });
    expect(result, "STRAY_CALL_RETURNS").toMatchObject({ ok: true });
    expect(strayCard, "the stray read raised its card").toBe(true);
    const stray = (entries: GoogleCallAudit["approvals"]) =>
      entries?.filter((entry) => entry.tool === "get_thread");
    if (fenced) {
      // The owner disconnects after the call returned and before the stray answer is refused: the fence wins.
      await f.host.fence();
      unfence();
      // The stray answer is refused at its request, as in the unfenced case, and the call writes nothing more.
      expect(await strayRead, "STRAY_FENCED_REFUSED_CONTROL").toMatchObject({
        ok: false,
        error: { reason: "admission_closed" },
      });
      await Bun.sleep(5);
      expect(lines.length, "STRAY_FENCED_WRITES_NO_CORRECTION").toBe(1);
      return;
    }
    await until(() => lines.length >= 2, "the correction line", 2_000).catch(() => undefined);
    const [line, ...rest] = lines.map((text) => JSON.parse(text) as GoogleCallAudit);
    // The line was written while the stray answer waited: it could not say how that answer ended.
    expect(stray(line!.approvals), "STRAY_LINE_HAD_IT_UNSETTLED").toEqual([
      { tool: "get_thread", answeredBy: "none", choice: null, reason: null },
    ]);
    // Once its request was refused, the same call's line is corrected: content-free, the approvals as they ended.
    expect(rest, "STRAY_REFUSAL_CORRECTS_THE_LINE").toEqual([
      {
        callId: line!.callId,
        tool: "brain_google_gmail_modify",
        operation: "gmail.modify",
        view: null,
        outcome: "returned",
        code: null,
        reason: null,
        corrects: "approvals",
        approvals: line!.approvals!.map((entry) =>
          entry.tool === "get_thread"
            ? {
                tool: "get_thread",
                answeredBy: "card",
                choice: null,
                reason: "admission_closed",
                withheld: true,
                toolUseId: f
                  .readCards()
                  .find(
                    (card) =>
                      (card.input as { arguments?: { threadId?: string } }).arguments?.threadId ===
                      LOOM,
                  )!.toolUseId,
              }
            : entry,
        ),
      },
    ]);
    expect(JSON.stringify(rest), "STRAY_CORRECTION_NAMES_NO_MAIL").not.toContain(LOOM);
    // The audit store takes the correction as a `google_call` line.
    expect(
      GOVERNANCE_EVENT_SCHEMAS.google_call.payload.safeParse(rest[0]).success,
      "STRAY_CORRECTION_IS_A_GOOGLE_CALL_LINE",
    ).toBe(true);
    // The line the audit sink was handed stays as it was written, whenever the sink reads it.
    expect(stray(f.audits[0]!.approvals), "STRAY_LINE_KEPT_AS_WRITTEN").toEqual([
      { tool: "get_thread", answeredBy: "none", choice: null, reason: null },
    ]);
  });

describe("host draft save's reservation of its draft against every host's send cards (#5604 item 72)", () => {
  /** A send card another running host opens on `draftId`, through its own state, as its write path takes the lock. */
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
  /** A draft brain-kit created: under allow its update runs card-less, so only the send lock can stop it. */
  const created = async (f: ReturnType<typeof fixture>) => {
    const draft = await f.call({
      tool: "brain_google_gmail_draft",
      input: {
        action: "create",
        to: ["penelope@example.com"],
        subject: "The suitors",
        body: "Keep the suitors at the hall.",
      },
    });
    return (draft as { result: { draft_id: string } }).result.draft_id;
  };
  const update = (draftId: string): GoogleToolCall => ({
    tool: "brain_google_gmail_draft",
    input: { action: "update", draft_id: draftId, body: "Send the suitors home." },
  });
  const reservations = (f: ReturnType<typeof fixture>) =>
    f.db.query("SELECT COUNT(*) AS n FROM google_draft_mutations").get();

  test("another running host's send card opened while the save's request is on its way refuses, and takes the draft once the save settled", async () => {
    let onCall: (name: string) => void = () => {};
    const f = fixture("allow", { onCall: (name) => onCall(name) });
    const draftId = await created(f);
    // Two running hosts, each with its live lease.
    await createGoogleHostLease(f.db, "ithaca-epoch").acquire(Date.now());
    await otherHost(f);
    const aeaea = createGoogleStateWrites(f.db, undefined, "aeaea-epoch");
    // The other host's card opens as the save's request reaches Google: after the save's last lock check.
    let attempt: Promise<"acquired" | "draft_locked"> | undefined;
    onCall = (name) => {
      if (name !== "update_draft" || attempt) return;
      attempt = aeaea.acquireSendLock(aeaeaCard(draftId));
    };
    expect(await f.call(update(draftId)), "SAVE_WENT").toMatchObject({ ok: true });
    expect(attempt, "OTHER_HOST_CARD_OPENED_DURING_THE_REQUEST").toBeDefined();
    expect(await attempt, "OTHER_HOST_CARD_HELD_OFF_WHILE_SAVE_IN_FLIGHT").toBe("draft_locked");
    expect(reservations(f), "SAVE_RESERVATION_ENDED").toEqual({ n: 0 });
    expect(await aeaea.acquireSendLock(aeaeaCard(draftId)), "OTHER_HOST_CARD_AFTER_SAVE").toBe(
      "acquired",
    );
    expect(f.mailbox.drafts.get(draftId)?.plaintextBody, "SAVE_WROTE_ITS_DRAFT").toBe(
      "Send the suitors home.",
    );
  });

  test("a save whose reservation cannot be written refuses state_unavailable, sends nothing, and goes through when called again", async () => {
    let failing = true;
    const f = fixture("allow", {
      state: (base) => ({
        ...base,
        reserveDraftMutation: (...args: Parameters<typeof base.reserveDraftMutation>) =>
          failing
            ? Promise.reject(new Error("The draft reservation store is unavailable."))
            : base.reserveDraftMutation(...args),
      }),
    });
    const draftId = await created(f);
    const before = f.writes().length;
    expect(await f.call(update(draftId)), "SAVE_RESERVATION_UNWRITABLE_REFUSED").toMatchObject({
      ok: false,
      error: { code: "unavailable", reason: "state_unavailable" },
    });
    expect(
      [f.writes().length - before, f.mailbox.drafts.get(draftId)?.plaintextBody, reservations(f)],
      "SAVE_RESERVATION_UNWRITABLE_NOTHING_SENT",
    ).toEqual([0, "Keep the suitors at the hall.", { n: 0 }]);
    failing = false;
    expect(await f.call(update(draftId)), "SAVE_AFTER_RESERVATION_RECOVERED").toMatchObject({
      ok: true,
    });
  });

  test("a save whose reservation found another running host's send card refuses draft_locked, even once that card ended before its request", async () => {
    let aeaea: ReturnType<typeof createGoogleStateWrites> | undefined;
    // The other host's card holds the draft as the save reserves it, and ends right after.
    const f = fixture("allow", {
      state: (base) => ({
        ...base,
        reserveDraftMutation: async (...args: Parameters<typeof base.reserveDraftMutation>) => {
          if (!aeaea) return base.reserveDraftMutation(...args);
          await aeaea.acquireSendLock(aeaeaCard(args[3]));
          try {
            return await base.reserveDraftMutation(...args);
          } finally {
            await aeaea.releaseSendLock("aeaea", "card-aeaea");
          }
        },
      }),
    });
    const draftId = await created(f);
    await otherHost(f);
    aeaea = createGoogleStateWrites(f.db, undefined, "aeaea-epoch");
    const before = f.writes().length;
    expect(await f.call(update(draftId)), "SAVE_RESERVATION_REFUSED_BY_CARD").toMatchObject({
      ok: false,
      error: { code: "draft_locked", reason: "draft_locked" },
    });
    expect(
      [f.writes().length - before, f.mailbox.drafts.get(draftId)?.plaintextBody, reservations(f)],
      "SAVE_RESERVATION_REFUSED_NOTHING_SENT",
    ).toEqual([0, "Keep the suitors at the hall.", { n: 0 }]);
  });
});

// ------------------------------------------------------------------ #5604 item 75: a fenced card answer names no card

/**
 * A draft create reaches Google, and its read-back goes to the owner's card, since the write's token named no
 * credential (#5563). The owner allows it, and as the request carrying that answer asks for its token, the disconnect
 * fences the host before its purge: the one line the fence keeps for a write that reached Google (#5756) carries the
 * answer withheld and names no card, so no resume marks it (#5604 items 15 and 67). Unfenced, the turn ends there
 * instead: the answer is withheld at its last check, and the line names its card, which a resume marks.
 */
for (const fenced of [true, false])
  test(`host draft that reached Google, whose read-back card's answer is then ${fenced ? "taken by the disconnect fence before the purge, keeps a line that names no card and marks nothing" : "withheld because its turn ended, keeps a line that names its card and marks it"} (#5604 item 75)`, async () => {
    let fence: Promise<void> | undefined,
      stopped = false;
    const f: ReturnType<typeof fixture> = fixture("allow", {
      approvals: true,
      // The line as the audit store keeps it: in the chat's governance events, read back as a resume reads it.
      audited: (event) => {
        recordGovernanceEvent(f.db, {
          kind: "google_call",
          payload: event,
          sessionId: "ithaca",
          turnId: "turn-ithaca",
          actor: "interactive",
          model: null,
          profile: null,
        });
      },
    });
    f.unidentified();
    f.beforeToken(() => {
      // The read-back's card was answered; this token is for the request carrying that answer.
      if (stopped || f.readCards().length === 0) return;
      stopped = true;
      if (fenced) fence = f.host.fence();
      else f.end();
    });
    const result = await f.call(CREATE_ITHACA);
    await fence;
    expect(stopped, "the read-back card was answered and its request stopped").toBe(true);
    expect(f.writes().length, `FENCED_CARD_WRITE_REACHED_GOOGLE ${fenced}`).toBe(1);
    expect(readTools(f.readCards()), `FENCED_CARD_READ_BACK_CARD ${fenced}`).toEqual([
      expect.stringMatching(/^get_draft /),
    ]);
    if (fenced)
      expect(result, "FENCED_CARD_OUTCOME_UNKNOWN").toMatchObject({
        ok: false,
        error: { code: "outcome_unknown", reason: "cancelled" },
      });
    const card = f.readCards()[0]!.toolUseId;
    const entries = f.audits.flatMap((line) => line.approvals ?? []);
    // The line keeps the read-back's answer withheld; fenced, it names no card (#5604 item 15).
    expect(entries, `FENCED_CARD_LINE_ENTRY ${fenced}`).toEqual([
      {
        tool: "get_draft",
        answeredBy: "card",
        choice: null,
        reason: expect.any(String),
        withheld: true,
        ...(fenced ? {} : { toolUseId: card }),
      },
    ]);
    expect(
      googleWithheldCardMarks(f.db, "ithaca").marks.map((mark) => mark.toolUseId),
      `FENCED_CARD_MARKS ${fenced}`,
    ).toEqual(fenced ? [] : [card]);
  });

// ------------------------------------------------------------------ #6043: Gmail write hold hardening

/** Archives the hall message: one read, one call. */
const ARCHIVE_HALL: GoogleToolCall = {
  tool: "brain_google_gmail_modify",
  input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
};
/**
 * `waiting` once the write waits on its turn's hold, or the write's answer if it settles first (as it must not).
 * The bound is a watchdog: it only stops a wait that would hang.
 */
async function waitedOrAnswered(
  f: ReturnType<typeof fixture>,
  call: Promise<GoogleToolResult>,
): Promise<GoogleToolResult | "waiting"> {
  let answer: GoogleToolResult | undefined;
  void call.then(
    (result) => {
      answer = result;
    },
    () => {},
  );
  await until(() => answer !== undefined || f.turnWaits() > 0, "the write waits or answers");
  return f.turnWaits() > 0 ? "waiting" : answer!;
}
/** Every read approval entry of every audit line, in order. */
const approvalEntries = (f: ReturnType<typeof fixture>) =>
  f.audits.flatMap((line) => line.approvals ?? []);

test("host write whose turn is held right after the owner's training consent waits the hold out and goes once it clears, never training_unconfirmed (#6043)", async () => {
  let f: ReturnType<typeof fixture> | undefined;
  const warnings: PermissionRequest[] = [];
  f = fixture("allow", {
    training: (db) => {
      const store = createGoogleTrainingConfirmations(db);
      return createGoogleTrainingGate({
        store: {
          find: (...args) => store.find(...args),
          withdraw: (...args) => store.withdraw(...args),
          // A journal observation begins as the owner's consent is recorded.
          confirm: async (input) => {
            await store.confirm(input);
            f!.holdTurn();
          },
        },
        brainId: "brain",
        principal: () => "owner",
        now: () => Date.parse("2026-07-12T09:00:00Z"),
      });
    },
    turn: {
      trainingRecipient: () => RECIPIENT,
      trainingGeneration: () => 1,
      connectedPrincipals: () => ["odysseus"],
      requestPermission: async (request) => {
        warnings.push(request);
        return { behavior: "allow", updatedInput: { choice: "PROCEED" } };
      },
    },
  });
  const call = f.call(ARCHIVE_HALL);
  expect(await waitedOrAnswered(f, call), "TRAINING_CONSENT_HOLD_WAITED").toBe("waiting");
  expect(f.fake.requests, "TRAINING_CONSENT_HOLD_NOTHING_SENT_WHILE_HELD").toEqual([]);
  f.releaseTurn();
  expect(await call, "TRAINING_CONSENT_HOLD_WRITE_GOES").toMatchObject({
    ok: true,
    admission: "policy",
  });
  expect(
    [warnings.length, f.writes().length],
    "TRAINING_CONSENT_HOLD_ONE_WARNING_ONE_WRITE",
  ).toEqual([1, 1]);
});

test("host card-less modify whose second call meets a hold at its last check waits it out, sends nothing while held, and sends it once the hold clears (#6043)", async () => {
  let f: ReturnType<typeof fixture> | undefined,
    calls = 0;
  f = fixture("allow", {
    onCall: (name) => {
      // A journal observation begins as the first message's call reaches Google, before the second's last check.
      if (name === "update_message_labels" && ++calls === 1) f!.holdTurn();
    },
  });
  const call = f.call(ARCHIVE_TWO);
  expect(await waitedOrAnswered(f, call), "LAST_CHECK_HOLD_WAITED").toBe("waiting");
  expect(f.writes().length, "LAST_CHECK_HOLD_NOTHING_SENT_WHILE_HELD").toBe(1);
  f.releaseTurn();
  expect(await call, "LAST_CHECK_HOLD_BOTH_CHANGED").toMatchObject({
    ok: true,
    result: { message_ids: [HALL, SWINE] },
  });
  expect(f.writes().length, "LAST_CHECK_HOLD_SECOND_CALL_ONCE").toBe(2);
});

test("host write whose first preparation a hold stops after the owner answered its read card prepares again without asking the owner again (#6043)", async () => {
  let f: ReturnType<typeof fixture> | undefined,
    reads = 0;
  f = fixture("ask", {
    approvals: true,
    onCall: (name) => {
      // The owner's answer reached Google with the read's second request; a journal observation begins there.
      if (name === "get_message" && ++reads === 2) f!.holdTurn();
    },
  });
  const call = f.call(ARCHIVE_HALL);
  expect(await waitedOrAnswered(f, call), "RESTARTED_PREPARATION_WAITED").toBe("waiting");
  f.releaseTurn();
  expect(await call, "RESTARTED_PREPARATION_WRITE_GOES").toMatchObject({
    ok: true,
    admission: "card",
  });
  const cards = readTools(f.readCards());
  expect(cards.length, "RESTARTED_PREPARATION_NO_CARD_TWICE").toBe(new Set(cards).size);
  expect(f.writes().length, "RESTARTED_PREPARATION_WRITE_ONCE").toBe(1);
});

test("host write read whose allowed answer a hold stops at its request is recorded withheld as held, never an internal reason, and is not asked again (#6043)", async () => {
  let answered = false,
    held = false;
  const f = fixture("ask", { approvals: true });
  f.answer(async (card) => {
    if ((card.input as { request?: string }).request !== "read") return { behavior: "allow" };
    answered = true;
    return { behavior: "allow", updatedInput: { choice: "ALLOW_ONCE" } };
  });
  // A journal observation begins while the request carrying the owner's answer waits for its token.
  f.beforeToken(() => {
    if (answered && !held) {
      held = true;
      f.holdTurn();
    }
  });
  const call = f.call(ARCHIVE_HALL);
  expect(await waitedOrAnswered(f, call), "HELD_AT_REQUEST_WAITED").toBe("waiting");
  f.releaseTurn();
  expect(await call, "HELD_AT_REQUEST_WRITE_GOES").toMatchObject({ ok: true, admission: "card" });
  const first = f.readCards()[0]!.toolUseId;
  expect(approvalEntries(f)[0], "HELD_AT_REQUEST_AUDIT_HELD").toEqual({
    tool: "get_message",
    answeredBy: "card",
    choice: null,
    reason: "held",
    withheld: true,
    toolUseId: first,
  });
  expect(JSON.stringify(f.audits), "HELD_AT_REQUEST_NO_INTERNAL_REASON").not.toContain(
    "authority_held",
  );
  expect(
    readTools(f.readCards()).filter((card) => card.startsWith("get_message")),
    "HELD_AT_REQUEST_ASKED_ONCE",
  ).toEqual([`get_message ${HALL}`]);
});

test("host write read Google asks to approve while its turn is held is declined as held, and asked again once the hold clears (#6043)", async () => {
  let f: ReturnType<typeof fixture> | undefined,
    reads = 0;
  f = fixture("ask", {
    approvals: true,
    onCall: (name) => {
      // A journal observation begins as the read reaches Google, before its approval's first check.
      if (name === "get_message" && ++reads === 1) f!.holdTurn();
    },
  });
  const call = f.call(ARCHIVE_HALL);
  expect(await waitedOrAnswered(f, call), "HELD_AT_APPROVAL_WAITED").toBe("waiting");
  f.releaseTurn();
  expect(await call, "HELD_AT_APPROVAL_WRITE_GOES").toMatchObject({ ok: true });
  expect(approvalEntries(f)[0], "HELD_AT_APPROVAL_AUDIT_HELD").toEqual({
    tool: "get_message",
    answeredBy: "none",
    choice: null,
    reason: "held",
  });
});

/** Liveness causes a write's preparation read meets at Google's approval, other than a hold (#6043 item 8). */
const LIVENESS_AT_APPROVAL: Array<
  [
    string,
    (f: ReturnType<typeof fixture>) => void,
    Pick<GoogleError, "code" | "reason" | "message">,
  ]
> = [
  [
    "recording unavailable",
    (f) => f.unrecord(),
    {
      code: "unavailable",
      reason: "recording_unavailable",
      message: "The decision could not be recorded, so nothing was changed.",
    },
  ],
  [
    "a principal not the owner",
    (f) => f.disown(),
    {
      code: "policy_denied",
      reason: "not_owner",
      message: "The Google tools serve the brain's owner only.",
    },
  ],
];
for (const [cause, stop, refusal] of LIVENESS_AT_APPROVAL)
  test(`host write whose preparation read meets ${cause} at Google's approval refuses ${refusal.reason}, never Google's denial (#6043)`, async () => {
    let f: ReturnType<typeof fixture> | undefined,
      reads = 0;
    f = fixture("ask", {
      approvals: true,
      onCall: (name) => {
        if (name === "get_message" && ++reads === 1) stop(f!);
      },
    });
    const result = await f.call(ARCHIVE_HALL);
    expect(result, `LIVENESS_AT_APPROVAL_ENGINE_REFUSAL ${refusal.reason}`).toEqual({
      ok: false,
      tool: "brain_google_gmail_modify",
      error: refusal,
    });
    expect(
      [f.writes().length, f.writeCards().length],
      `LIVENESS_AT_APPROVAL_NOTHING_SENT ${refusal.reason}`,
    ).toEqual([0, 0]);
  });

// #6043 review F3: a training warning that closes unanswered or is withdrawn is classified by the write's own reading
// of its turn, which the gate consults after the owner's (missing) answer.

/** A card-less write under the real training gate, whose warning `warn` answers; `warnings` lists those shown. */
function trainingWarned(
  warn: (f: ReturnType<typeof fixture>, warning: PermissionRequest) => Promise<PermissionDecision>,
) {
  let f: ReturnType<typeof fixture> | undefined;
  const warnings: PermissionRequest[] = [];
  f = fixture("allow", {
    training: (db) =>
      createGoogleTrainingGate({
        store: createGoogleTrainingConfirmations(db),
        brainId: "brain",
        principal: () => "owner",
        now: () => Date.parse("2026-07-12T09:00:00Z"),
      }),
    turn: {
      trainingRecipient: () => RECIPIENT,
      trainingGeneration: () => 1,
      connectedPrincipals: () => ["odysseus"],
      requestPermission: async (request) => {
        warnings.push(request);
        return warn(f!, request);
      },
    },
  });
  return { f, warnings };
}
/** The permission gate's withdrawal of an open card, and a card that closes with no answer. */
const WARNING_CLOSED: Record<"withdrawn" | "unanswered", () => Promise<PermissionDecision>> = {
  withdrawn: async () => ({ behavior: "deny", message: STALE_SAFETY_ADMISSION }),
  unanswered: async () => {
    throw new Error("The warning closed unanswered.");
  },
};
const WARNING_STOPPED: Array<
  [
    string,
    (f: ReturnType<typeof fixture>) => void,
    keyof typeof WARNING_CLOSED,
    Pick<GoogleError, "code" | "reason" | "message">,
  ]
> = [
  [
    "the turn ended",
    (f) => f.end(),
    "withdrawn",
    {
      code: "policy_denied",
      reason: "cancelled",
      message: "The turn ended before dispatch; nothing was changed. Call again in a current turn.",
    },
  ],
  [
    "the turn ended",
    (f) => f.end(),
    "unanswered",
    {
      code: "policy_denied",
      reason: "cancelled",
      message: "The turn ended before dispatch; nothing was changed. Call again in a current turn.",
    },
  ],
  [
    "the principal lost its authority",
    (f) => f.revoke(),
    "withdrawn",
    {
      code: "policy_denied",
      reason: "authority_lost",
      message:
        "Your sign-in or authority changed before this change ran; nothing was changed. Do not call again until the owner signs in again.",
    },
  ],
];
for (const [cause, stop, closed, refusal] of WARNING_STOPPED)
  test(`host write whose training warning is ${closed} because ${cause} refuses ${refusal.reason}, never training_unconfirmed (#6043 review F3)`, async () => {
    const { f, warnings } = trainingWarned(async (f) => {
      stop(f);
      return WARNING_CLOSED[closed]();
    });
    const result = await f.call(ARCHIVE_HALL);
    expect(result, `TRAINING_WARNING_STOPPED ${closed} ${refusal.reason}`).toEqual({
      ok: false,
      tool: "brain_google_gmail_modify",
      error: refusal,
    });
    expect(
      [warnings.length, f.fake.requests.length],
      `TRAINING_WARNING_STOPPED_NOTHING_SENT ${closed} ${refusal.reason}`,
    ).toEqual([1, 0]);
  });

test("host write whose training warning closes unanswered while its turn stands still refuses training_unconfirmed (#6043 review F3)", async () => {
  const { f } = trainingWarned(WARNING_CLOSED.unanswered);
  expect(await f.call(ARCHIVE_HALL), "TRAINING_WARNING_UNANSWERED_UNCONFIRMED").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "training_unconfirmed" },
  });
  expect(f.fake.requests, "TRAINING_WARNING_UNANSWERED_NOTHING_SENT").toEqual([]);
});

test("host write whose training warning a hold withdraws waits the hold out, asks again, and goes once the owner proceeds (#6043 review F3)", async () => {
  let asked = 0;
  const { f, warnings } = trainingWarned(async (f) => {
    if (asked++ > 0) return { behavior: "allow", updatedInput: { choice: "PROCEED" } };
    f.holdTurn();
    return WARNING_CLOSED.withdrawn();
  });
  const call = f.call(ARCHIVE_HALL);
  expect(await waitedOrAnswered(f, call), "TRAINING_WITHDRAWN_HOLD_WAITED").toBe("waiting");
  expect(
    [warnings.length, f.fake.requests.length],
    "TRAINING_WITHDRAWN_HOLD_NOTHING_SENT_WHILE_HELD",
  ).toEqual([1, 0]);
  f.releaseTurn();
  expect(await call, "TRAINING_WITHDRAWN_HOLD_WRITE_GOES").toMatchObject({
    ok: true,
    admission: "policy",
  });
  expect(
    [warnings.length, f.writes().length],
    "TRAINING_WITHDRAWN_HOLD_ASKED_AGAIN_ONE_WRITE",
  ).toEqual([2, 1]);
});

test("host write whose turn a hold stops as the training gate would ask raises no warning while held, and asks once the hold clears (#6043 review F3)", async () => {
  let generations = 0,
    f: ReturnType<typeof fixture> | undefined;
  const warnings: PermissionRequest[] = [];
  let shownWhileHeld = 0,
    held = false;
  f = fixture("allow", {
    training: (db) =>
      createGoogleTrainingGate({
        store: createGoogleTrainingConfirmations(db),
        brainId: "brain",
        principal: () => "owner",
        now: () => Date.parse("2026-07-12T09:00:00Z"),
      }),
    turn: {
      trainingRecipient: () => RECIPIENT,
      // The gate reads the recipient's generation first as it admits: a hold begins there, after the write's own check.
      trainingGeneration: () => {
        if (generations++ === 0) {
          held = true;
          f!.holdTurn();
        }
        return 1;
      },
      connectedPrincipals: () => ["odysseus"],
      requestPermission: async (request) => {
        warnings.push(request);
        if (held) shownWhileHeld++;
        return { behavior: "allow", updatedInput: { choice: "PROCEED" } };
      },
    },
  });
  const call = f.call(ARCHIVE_HALL);
  expect(await waitedOrAnswered(f, call), "TRAINING_HELD_BEFORE_WARNING_WAITED").toBe("waiting");
  held = false;
  f.releaseTurn();
  expect(await call, "TRAINING_HELD_BEFORE_WARNING_WRITE_GOES").toMatchObject({ ok: true });
  expect(
    [shownWhileHeld, warnings.length, f.writes().length],
    "TRAINING_HELD_BEFORE_WARNING_NONE_WHILE_HELD",
  ).toEqual([0, 1, 1]);
});

// ------------------------------------------------------------------ #6074: a hold met at Google's confirmation answer

const ALLOW_ONCE_RESPONSE = {
  approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
};
/**
 * A fixture whose first `tool` request Google asks to confirm, with a hold that begins `at` one point of that: as Google
 * holds the request (the host meets it as Google asks to confirm), or as the allowed answer waits for its token (its
 * last check meets it). Once only: the answer made again after the wait meets no new hold.
 */
function heldAtConfirmation(
  tool: string,
  at: "confirmation" | "answer",
  options: FixtureOptions = {},
): ReturnType<typeof fixture> {
  let f: ReturnType<typeof fixture> | undefined,
    asked = false,
    armed = true;
  const arm = () => {
    if (!armed) return;
    armed = false;
    f!.holdTurn();
  };
  f = fixture("ask", {
    ...options,
    onCall: (name) => {
      if (name !== tool || asked) return;
      asked = true;
      if (at === "confirmation") arm();
    },
  });
  f.beforeToken(() => {
    if (asked && at === "answer") arm();
  });
  return f;
}

for (const at of ["confirmation", "answer"] as const)
  test(`host modify whose hold begins ${at === "confirmation" ? "as Google asks to confirm it" : "as its allowed answer waits to leave"} waits it out under the account lock and sends that answer once the hold clears: one answer, one change (#6074)`, async () => {
    const f = heldAtConfirmation("update_message_labels", at);
    f.mailbox.script(`update_message_labels ${HALL}`, { result: prompt() });
    const call = f.call(ARCHIVE_HALL);
    expect(await waitedOrAnswered(f, call), `CONFIRMATION_HOLD_WAITED ${at}`).toBe("waiting");
    expect(
      f.writes().map((request) => request.params.inputResponses ?? null),
      `CONFIRMATION_HOLD_NO_ANSWER_WHILE_HELD ${at}`,
    ).toEqual([null]);
    f.releaseTurn();
    expect(await call, `CONFIRMATION_HOLD_ANSWER_GOES ${at}`).toMatchObject({
      ok: true,
      admission: "card",
    });
    expect(
      f
        .writes()
        .map((request) => [
          request.params.requestState ?? null,
          request.params.inputResponses ?? null,
        ]),
      `CONFIRMATION_HOLD_ONE_ANSWER_SAME_STATE ${at}`,
    ).toEqual([
      [null, null],
      [" loom / 12 ", ALLOW_ONCE_RESPONSE],
    ]);
    expect(
      f.audits.map((audit) => audit.confirmations),
      `CONFIRMATION_HOLD_AUDIT_ANSWERED ${at}`,
    ).toEqual([
      [
        {
          tool: "update_message_labels",
          choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
          answeredBy: "card",
          choice: "ALLOW_ONCE",
          reason: null,
        },
      ],
    ]);
    expect(f.mailbox.messages.get(HALL)!.labelIds, `CONFIRMATION_HOLD_CHANGED ${at}`).not.toContain(
      "INBOX",
    );
  });

for (const at of ["confirmation", "answer"] as const)
  test(`host send whose hold begins ${at === "confirmation" ? "as Google asks to confirm it" : "as its allowed answer waits to leave"} and outlasts the bound refuses brain_busy: the answer never leaves, nothing is sent again, its reservation is released, and approved again it sends once (#6074)`, async () => {
    const f = heldAtConfirmation("send_message", at, { holdWaitMs: 1000 });
    const draftId = f.mailbox.seedDraft(SEND_FIELDS);
    f.mailbox.script("send_message", { result: prompt() });
    expect(
      await f.call(sendCall(draftId)),
      `CONFIRMATION_HOLD_PAST_BOUND_BRAIN_BUSY ${at}`,
    ).toMatchObject({
      ok: false,
      error: {
        code: "unavailable",
        reason: "brain_busy",
        message:
          "The brain was busy recording changes, so this change did not run; nothing was changed. You may call again once.",
      },
    });
    expect(f.turnWaits(), `CONFIRMATION_HOLD_PAST_BOUND_WAITED ${at}`).toBeGreaterThan(0);
    const digest = (f.cards[0]!.input as SendCardInput).payload.message.digest;
    expect(
      [
        f.writes().map((request) => request.params.inputResponses ?? null),
        f.mailbox.sent.length,
        f.ledger.sentDigest(ACCOUNT, digest),
      ],
      `CONFIRMATION_HOLD_PAST_BOUND_NOTHING_SENT_RELEASED ${at}`,
    ).toEqual([[null], 0, null]);
    expect(
      f.audits.map((audit) => audit.confirmations),
      `CONFIRMATION_HOLD_PAST_BOUND_WITHHELD ${at}`,
    ).toEqual([
      [
        {
          tool: "send_message",
          choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
          answeredBy: "card",
          choice: null,
          reason: "brain_busy",
          withheld: true,
        },
      ],
    ]);
    f.releaseTurn();
    expect(
      await f.call(sendCall(draftId)),
      `CONFIRMATION_HOLD_SENDS_ONCE_AGAIN ${at}`,
    ).toMatchObject({
      ok: true,
      admission: "card",
    });
    expect([f.cards.length, f.mailbox.sent.length]).toEqual([2, 1]);
  });

// ------------------------------------------------------------------ #6110 F1: a confirmation's hold bound starts where it is first met

/**
 * The bound a hold met as Google asks to confirm a write is waited out within (#6110 F1), on controlled time
 * (`setSystemTime`): the turn's own hold bound (`hold.waitMs`) when it is the shorter, and the call's under-lock bound
 * (`GOOGLE_HELD_UNDER_LOCK_MS`) when the turn's is the production one (`AUTHORITY_HOLD_WAIT_MS`).
 */
const CONFIRMATION_BOUNDS = [
  ["its hold bound", 10_000, 10_000],
  ["the under-lock bound", AUTHORITY_HOLD_WAIT_MS, GOOGLE_HELD_UNDER_LOCK_MS],
] as const;
/**
 * A modify whose first `update_message_labels` request Google asks to confirm, with a hold that begins as Google asks
 * (the host's confirmation meets it). The allowed answer's token then takes `tokenMs` of controlled time, the only time
 * that passes on that clock, and the hold clears during that token wait when `clears` says so.
 */
function heldThroughConfirmationToken(
  holdWaitMs: number,
  tokenMs: number,
  clears: boolean,
): ReturnType<typeof fixture> {
  let f: ReturnType<typeof fixture> | undefined,
    asked = false,
    moved = false;
  f = fixture("ask", {
    holdWaitMs,
    onCall: (name) => {
      if (name !== "update_message_labels" || asked) return;
      asked = true;
      f!.holdTurn();
    },
  });
  f.beforeToken(() => {
    if (!asked || moved) return;
    moved = true;
    setSystemTime(Date.now() + tokenMs);
    if (clears) f!.releaseTurn();
  });
  f.mailbox.script(`update_message_labels ${HALL}`, { result: prompt() });
  return f;
}
/** The one confirmation of a modify whose Allow once never left: withheld, as held. */
const WITHHELD_AS_HELD: Array<GoogleCallAudit["confirmations"]> = [
  [
    {
      tool: "update_message_labels",
      choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
      answeredBy: "card",
      choice: null,
      reason: "brain_busy",
      withheld: true,
    },
  ],
];

for (const [bound, holdWaitMs, boundMs] of CONFIRMATION_BOUNDS)
  for (const clears of [false, true])
    test(`host modify whose hold Google's confirmation meets, and whose answer's token wait outlasts ${bound} ${clears ? "while the hold clears" : "with the hold still on"}, refuses brain_busy: no fresh wait, and the answer never leaves (#6110)`, async () => {
      const f = heldThroughConfirmationToken(holdWaitMs, boundMs + 1, clears);
      try {
        const call = f.call(ARCHIVE_HALL);
        // Unchanged code waits the hold out again with a fresh budget; released, the late answer would then leave.
        if ((await waitedOrAnswered(f, call)) === "waiting") f.releaseTurn();
        expect(
          await call,
          `CONFIRMATION_TOKEN_PAST_BOUND_BRAIN_BUSY ${bound} ${clears}`,
        ).toMatchObject({
          ok: false,
          error: {
            code: "unavailable",
            reason: "brain_busy",
            message:
              "The brain was busy recording changes, so this change did not run; nothing was changed. You may call again once.",
          },
        });
        expect(
          f.turnWaits(),
          `CONFIRMATION_TOKEN_PAST_BOUND_NO_FRESH_WAIT ${bound} ${clears}`,
        ).toBe(0);
        expect(
          f.writes().map((request) => request.params.inputResponses ?? null),
          `CONFIRMATION_TOKEN_PAST_BOUND_NO_ANSWER ${bound} ${clears}`,
        ).toEqual([null]);
        expect(
          f.audits.map((audit) => audit.confirmations),
          `CONFIRMATION_TOKEN_PAST_BOUND_WITHHELD ${bound} ${clears}`,
        ).toEqual(WITHHELD_AS_HELD);
        expect(
          f.mailbox.messages.get(HALL)!.labelIds,
          `CONFIRMATION_TOKEN_PAST_BOUND_UNCHANGED ${bound} ${clears}`,
        ).toContain("INBOX");
      } finally {
        setSystemTime();
      }
    });

for (const [bound, holdWaitMs, boundMs] of CONFIRMATION_BOUNDS)
  test(`host modify whose hold Google's confirmation meets, and clears while its answer's token wait stays within ${bound}, sends that answer once (#6110)`, async () => {
    const f = heldThroughConfirmationToken(holdWaitMs, boundMs / 2, true);
    try {
      expect(await f.call(ARCHIVE_HALL), `CONFIRMATION_TOKEN_IN_TIME_GOES ${bound}`).toMatchObject({
        ok: true,
        admission: "card",
      });
      expect(
        f.writes().map((request) => request.params.inputResponses ?? null),
        `CONFIRMATION_TOKEN_IN_TIME_ONE_ANSWER ${bound}`,
      ).toEqual([null, ALLOW_ONCE_RESPONSE]);
      expect(
        f.audits.map((audit) => audit.confirmations?.map((item) => [item.answeredBy, item.choice])),
        `CONFIRMATION_TOKEN_IN_TIME_ANSWERED ${bound}`,
      ).toEqual([[["card", "ALLOW_ONCE"]]]);
      expect(
        f.mailbox.messages.get(HALL)!.labelIds,
        `CONFIRMATION_TOKEN_IN_TIME_CHANGED ${bound}`,
      ).not.toContain("INBOX");
    } finally {
      setSystemTime();
    }
  });
