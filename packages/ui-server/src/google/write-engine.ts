/** Google write sequencing: the MCP write factories (`./gmail-writes.ts`) and
 * offline test factories run through it. */
import { createHash, randomUUID } from "node:crypto";
import {
  createKeyedLock,
  LockBusyError,
  safetyAdmissionRefusalCause,
  type PermissionDecision,
  type PermissionRequest,
} from "@schlessera/brain-ui-sdk/server";
import { sameSafetyAdmission } from "@schlessera/brain-ui-sdk/internal";
import {
  safetyAdmissionRefusal,
  type AdmissionSafetySnapshot,
} from "@schlessera/brain-ui-sdk/server";
import {
  decideGoogleCall,
  decideGoogleCallBeforePreReads,
  type GoogleCallFacts,
  type GoogleDecision,
  type GoogleDecisionFacts,
  type GoogleError,
  type GooglePolicy,
} from "@schlessera/brain-common/internal/google-operations";

import {
  GOOGLE_APPROVAL_CARD_BYTES,
  GOOGLE_WRITE_APPROVAL_SCHEMA,
  GOOGLE_WRITE_SUCCESS_SCHEMA,
  type GoogleWriteApproval,
  type GoogleToolCall,
  type GoogleToolResult,
  type GoogleWriteSuccess,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  isGmailMessageOperation,
  type GoogleLedger,
} from "@schlessera/brain-common/internal/google-ledger";
import {
  GMAIL_CONFIRMATION_NOT_SHOWN,
  gmailWriteConfirmation,
  type GmailModifyPartial,
  type GmailWriteConfirmationState,
  type GoogleMcpClient,
  type McpUnansweredConfirmation,
  type McpWriteConfirmation,
} from "@schlessera/brain-common/internal/google-mcp";
import { GooglePreparationError } from "@schlessera/brain-common/internal/google-operations";
import { waitForAuthority, type AuthorityHold } from "../brain/authority-hold.js";
import {
  googleFailureClass,
  googleFailureFields,
  googleRefusalFrom,
  logGoogleCall,
  type GoogleCallLogger,
  type GoogleFailureAnswered,
} from "./call-log.js";
import type {
  createGoogleAllowances,
  GoogleAllowanceContext,
  GoogleAllowanceRow,
} from "./allowances.js";
import type { GoogleToolsTurn, GoogleCallAudit } from "./host.js";
import { GOOGLE_WRITE_READ_HELD, type GoogleWriteReads } from "./read-approvals.js";
import { GOOGLE_TRAINING_HELD, type GoogleTrainingLive } from "./training.js";
import type {
  createGoogleStateWrites,
  GoogleDecisionEvent,
  GoogleInversePrepared,
  GoogleInverseResult,
} from "./state-writes.js";

/** How long the owner's Undo waits for the account's write lock before it answers `account_busy` (`./undo.ts`). */
export const GOOGLE_UNDO_LOCK_WAIT_MS = 30_000;
/**
 * How long one call may wait out holds with the account's write lock held, from its first such wait, at a request's
 * last check, where Google's confirmation of one meets a hold (#6110), or at the one check of a write that makes no
 * request (#6043, #6061): well below
 * {@link GOOGLE_UNDO_LOCK_WAIT_MS}. It bounds this call's hold waits, not its whole time under the lock: an Undo that
 * queued while the call was already working, or behind other writes, can still answer busy. Past it the
 * call refuses `brain_busy`, as past its hold bound (`AUTHORITY_HOLD_WAIT_MS`, `../brain/authority-hold.ts`).
 */
export const GOOGLE_HELD_UNDER_LOCK_MS = 20_000;

/** A send that may have reached Google: its digest stays pending, so the same input is never sent again. */
export const SEND_MAY_HAVE_GONE =
  "This send may have gone out. Check Gmail's Sent folder, or edit the draft to send new input. This input will not be sent again.";

/**
 * The turn's own write surface behind one call's view of it (#5756): the host
 * hands the engine each call's fenced view (`fenced`, `./host.ts`), and the
 * turn's card-less item count is kept on the surface every view shares.
 */
export const GOOGLE_WRITE_SURFACE: unique symbol = Symbol("google write surface");

/**
 * What the host gives one write call beyond its turn (#5756). `training`: the
 * training gate (#5127) for the policy's account, asked once, before the
 * first Google request, the pre-reads included, and only once nothing they
 * cannot change refuses the call; null admits. `dispatched`: told each time
 * whether a request of the call may have reached Google: true once a dispatch
 * passed its final admission, false again when the factory proves none left.
 * `live`: false once the disconnect fence took the call (#5604 B review F1),
 * whatever ended its turn first, and from then on; read before each write to
 * the Google stores the disconnect empties. Without it, no fence takes the call.
 * The training gate is handed the engine's own reading of the turn (`live`, #6043), which it uses in place of its own:
 * null while the turn may act, `held` for a transient hold, and otherwise the engine's own refusal, an ended turn's or
 * lost authority's included. A hold the gate meets before the owner answered comes back as `GOOGLE_TRAINING_HELD`,
 * which the engine waits out before it asks the gate again; one met after the owner answered admits, and the engine
 * waits it out after the gate.
 */
interface GoogleWriteCallHooks {
  training?(account: string, live: GoogleTrainingLive): Promise<GoogleError | null>;
  dispatched?(sent: boolean): void;
  live?(): boolean;
}

/**
 * The answer of a write one of whose requests may have reached Google and
 * whose outcome is unknown (#4657, #5577): it may have happened, and a send's
 * digest stays pending, so its input is never sent again.
 */
export function googleWriteOutcomeUnknown(operation: string, reason: string): GoogleError {
  return operation === "gmail.draft.send"
    ? { code: "outcome_unknown", reason, message: SEND_MAY_HAVE_GONE }
    : writeError("outcome_unknown", reason);
}

type State = ReturnType<typeof createGoogleStateWrites>;
/** Why a turn cannot apply a Google change now (`GoogleWriteTurn.standing`, #6027). */
export type GoogleWriteStanding = "current" | "ended" | "revoked" | "held" | "unrecorded";
type Operation = GoogleWriteApproval["operation"];
type WriteCall = Extract<GoogleToolCall, { tool: GoogleWriteSuccess["tool"] }>;
export interface GoogleWriteTurn {
  /** Set on one call's fenced view of the turn's surface: that surface (#5756). */
  readonly [GOOGLE_WRITE_SURFACE]?: GoogleWriteTurn;
  signal: AbortSignal;
  requestPermission(request: PermissionRequest): Promise<PermissionDecision>;
  toolName(name: string): string;
  isCurrent(): boolean;
  /**
   * Why the turn is not current, read only once `isCurrent` is false (#6027): `ended` (its signal aborted, it was
   * cancelled or its slot moved on), `revoked` (its principal, authorization or identity is no longer current),
   * `held` (a transient hold stops it: a journal observation, a scope pause or a sibling's pending evidence write,
   * `hold`), `unrecorded` (its input recording is unavailable) or `current` again. Without it, any reason reads as
   * the turn's end.
   */
  standing?(): GoogleWriteStanding;
  /** The turn's transient holds (`hold`, `BridgeContext`): what a call waits out, bounded, instead of refusing (#6027). */
  hold?: AuthorityHold;
  safety(): AdmissionSafetySnapshot;
  /** Synchronous exposure read at the final dispatch boundary. */
  routingNow(): GoogleDecisionFacts["routing"];
  /** Commit-confirmed transaction only: never the optional catalog recorder. */
  record: State["commitGoogleDecision"];
}
/** Internal prepared operation. Pre-reads happen
 * under the host account lock. Re-preparing must expose changes in payload or
 * preconditions, so an approval cannot silently change targets.
 * execute MUST call finalAdmission synchronously immediately before each
 * dispatch, after all transport waits, and MUST NOT dispatch on an error.
 * It may dispatch at most `dispatches` times (default once), each dispatch
 * acting on one item, which a card-less admission charges to the turn: a
 * modify or trash makes one call per message it changes. A write that needs no call
 * (`dispatches: 0`) passes `hooks.check` once instead, and charges nothing;
 * when that check refuses for a hold, the engine waits the hold out and runs
 * `execute` again (#6061), so it must make no request of its own.
 * A transport invokes this callback immediately before its request.
 * Google may ask to confirm a dispatched write: the transport asks `confirm`,
 * which allows it once only for this call's own approved, unedited card, and
 * `answer` immediately before that answer goes (#4211 scope 6).
 * A send makes exactly one call and nothing after it: the draft stays where
 * it is (#4214), and its recorded digest refuses to send it again. */
export interface PreparedGoogleWrite {
  operation: Operation;
  input: WriteCall["input"];
  facts: Pick<GoogleDecisionFacts, "items" | "recipients" | "self_addresses" | "target_label_ids">;
  classificationFacts: GoogleCallFacts;
  /** A concurrent confirmed change can precede its visibility on Google. */
  calendarBaseline?: { decision: number; fingerprint: string | null };
  card: GoogleWriteApproval;
  inverse?: Omit<
    GoogleInversePrepared,
    | "sessionId"
    | "turnId"
    | "principalId"
    | "brainId"
    | "callId"
    | "inverseId"
    | "operation"
    | "accountIdentity"
  >;
  sendLock?: string;
  dispatches?: number;
  execute(
    finalAdmission: () => GoogleError | null,
    hooks?: GoogleWriteHooks,
  ): Promise<
    | {
        ok: true;
        result: GoogleWriteSuccess["result"];
        inverseResult?: GoogleInverseResult;
        /** Publish the chat handle only after recording the verified effect. */
        saveHandle?: () => Promise<void>;
      }
    | {
        ok: false;
        error: GoogleError;
        notDispatched?: true;
        /** A modify or trash that stopped at a failed call: what changed, and the inverse of exactly that when it has one. */
        partial?: { result: GmailModifyPartial; inverse?: Record<string, unknown> };
        /** A draft Google answered with that could not be verified: kept as a known target, never executable. */
        unverified?: { id: string };
        /** A returned event can identify an uncertain change even if the approved fields do not match. */
        unverifiedEvent?: GoogleInverseResult;
      }
  >;
}
/** The engine's other hooks for one call: the live checks of a write that needs no request, and Google's confirmation of a dispatched write. */
interface GoogleWriteHooks {
  /** The final admission's live checks with nothing dispatched or charged; only a write prepared with no dispatch may pass it, once. */
  check(): GoogleError | null;
  /** A modify's or reversible trash's message whose call Google confirmed: recorded in its prepared inverse before the next call (#5520). */
  changed(messageId: string): Promise<void>;
  /** Google asked to confirm a dispatched write: null allows it once. */
  confirm(request: McpWriteConfirmation): GoogleError | null;
  /** The last check before an allowed answer goes. */
  answer(): GoogleError | null;
  /** A confirmation the transport declined itself; metadata only. */
  unanswered(request: McpUnansweredConfirmation): void;
  /** An allowed answer that never left, so the write did not run; metadata only. */
  unsent(failure: GoogleError): void;
  /**
   * A request's last check (`finalAdmission`) refused it with `failure`, and nothing was sent (#6043). For a transient
   * hold, waits it out under the account lock, within the call's one bound and its under-lock bound
   * ({@link GOOGLE_HELD_UNDER_LOCK_MS}, #6061), and answers null once it clears: the request is then checked again and
   * made again, so nothing is ever sent while held. Otherwise, or once either bound passed or the turn ended, answers
   * the refusal the call answers with.
   */
  held(failure: GoogleError): Promise<GoogleError | null>;
}
/** What a factory reaches Google through: the account's MCP client, opened by the host. */
interface GoogleWriteIo {
  calendar?: (
    identity: string,
    mailbox: string,
  ) => Promise<import("./calendar-writes.js").CalendarWriteContext>;
  transport(
    account: string,
  ): Promise<{ ok: true; client: GoogleMcpClient } | { ok: false; error: GoogleError }>;
}
export type GoogleWriteFactories = Partial<
  Record<
    Operation,
    (
      turn: GoogleToolsTurn,
      call: WriteCall,
      accountIdentity: string,
      io: GoogleWriteIo,
    ) => Promise<PreparedGoogleWrite>
  >
>;
export interface GoogleWriteOptions {
  brainId: string;
  hostEpoch: string;
  ledger(): GoogleLedger;
  allowances: ReturnType<typeof createGoogleAllowances>;
  /**
   * The identity a write runs as, read before any pre-read or card, again
   * before the re-preparation after a card, and again before dispatch. The
   * host's (`GoogleCredential.resolveAccount`) refuses a connection without
   * the service’s write scope.
   */
  resolveAccount(
    alias: string,
    service?: "gmail" | "calendar",
  ): Promise<{ ok: true; value: string } | { ok: false; error: GoogleError }>;
  /** Full governance hash, not merely the Google block. */
  currentPolicyHash(): string;
  /** A journal request has no active turn. Use the chat's current safety projection. */
  sessionTainted?(sessionId: string): boolean;
  state: State;
  ready(): boolean;
  currentPolicy(): GooglePolicy | null | undefined;
  isDraftLocked(account: string, draft: string, epoch: string, now: number): boolean;
  /** Concrete operation factories; overridable by offline tests, never configuration. */
  preparedWrites?: GoogleWriteFactories;
  /** The host's MCP client for an account (`./host.ts`); without it, a factory's transport is unavailable. */
  transport?: GoogleWriteIo["transport"];
  calendar?: GoogleWriteIo["calendar"];
}

/** Sorted JSON, identical echoes compare equal regardless of key order. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
const hash = (value: unknown) =>
  createHash("sha256")
    .update(canonical(value ?? null))
    .digest("hex");
const error = (
  reason: string,
  message: string,
  code: GoogleError["code"] = "policy_denied",
): GoogleError => ({ code, reason, message });
// A write may already have read its target from Google, so a refusal says only what holds either way: nothing was changed (#5563).
const recordingUnavailable = error(
  "recording_unavailable",
  "The decision could not be recorded, so nothing was changed.",
  "unavailable",
);
/** A change Google confirmed whose inverse could not be confirmed here (#5577): made, with no undo. */
const unrecordedChange = error(
  "recording_unavailable",
  "Gmail made this change, but its undo record could not be kept. Do not repeat it.",
  "unavailable",
);
export const CALENDAR_HANDLE_NOT_SAVED = error(
  "calendar_handle_not_saved",
  "Calendar made this change, but the chat could not save its event reference. Do not repeat the change. Read the event again for a new reference.",
  "unavailable",
);
const stateUnavailable = error(
  "state_unavailable",
  "Google write state is unavailable; the host will retry initialization.",
  "unavailable",
);
/** A send card whose own send lock expired or was taken before its send left (#5604 item 64). */
const cardLockLost = error(
  "card_lock_expired",
  "This approval card expired or lost its lock. Make a new request; nothing was changed.",
  "unavailable",
);
const writeError = (code: "draft_locked" | "outcome_unknown", reason: string): GoogleError => ({
  code,
  reason,
  message:
    code === "draft_locked"
      ? "This draft is waiting on an open send card."
      : "The write may or may not have happened at Google; check before trying again.",
});
const cancelled = error(
  "cancelled",
  "The turn ended before dispatch; nothing was changed. Call again in a current turn.",
);
/** The same, once an earlier call of the same write changed a message (#5563). */
const cancelledAfterChanges = error(
  "cancelled",
  "The turn ended before dispatch; no further changes were made. Call again in a current turn.",
);
/**
 * The turn's principal lost its authority (#6027): its sign-in, authorization or identity is no longer current. The
 * host's own refusal of a turn it may not act for, like `not_owner`; the turn itself may still be running.
 */
const authorityLost = error(
  "authority_lost",
  "Your sign-in or authority changed before this change ran; nothing was changed. Do not call again until the owner signs in again.",
);
const authorityLostAfterChanges = error(
  "authority_lost",
  "Your sign-in or authority changed before this change finished; no further changes were made. Do not call again until the owner signs in again.",
);
/**
 * A transient hold (a journal observation, a scope pause or a sibling's pending evidence write) that outlasted the
 * call's bounded wait, or that stopped it where it cannot wait, at a request's last check (#6027): the host's own state
 * was busy, as `recording_unavailable` and `state_unavailable` are, and the call may simply be made again.
 */
const brainBusy = error(
  "brain_busy",
  "The brain was busy recording changes, so this change did not run; nothing was changed. You may call again once.",
  "unavailable",
);
const brainBusyAfterChanges = error(
  "brain_busy",
  "The brain was busy recording changes, so this change stopped; no further changes were made. You may call again once for the rest.",
  "unavailable",
);
/**
 * Internal only: a transient hold stops the turn and its authority stands (#6027). The engine waits it out, bounded,
 * wherever it can and answers `brain_busy` wherever it cannot; it never reaches a caller.
 */
const authorityHeld = error(
  "authority_held",
  "This turn's changes are held by a journal observation, a scope pause or a pending evidence write.",
);
/**
 * What a failure of a modify or trash that changed some messages answers with (#5563, #6027, #6043): never that nothing
 * was changed, whichever check stopped it, the turn's end at a final admission included.
 */
const afterChanges = (failure: GoogleError, changed: number): GoogleError => {
  if (changed === 0) return failure;
  if (failure.reason === "brain_busy") return brainBusyAfterChanges;
  if (failure.reason === "authority_lost") return authorityLostAfterChanges;
  if (failure.reason === "cancelled" && failure.code === "policy_denied")
    return cancelledAfterChanges;
  const message = failure.message.replace(
    /\b([Nn])othing was changed\b/g,
    (_said, n: string) => `${n}o further changes were made`,
  );
  // A copy in other words stands for the failure (#6118): the call's line names what its request's answer showed.
  return message === failure.message
    ? failure
    : googleRefusalFrom({ ...failure, message }, failure);
};
/**
 * The transport's own cancellation (`cancelled`, `packages/common/src/google/mcp/request.ts`) of a request
 * that never left: the turn ended before dispatch, not Google's failure, so it answers as the engine's (#5521).
 * One that may have left is the transport's `outcome_unknown/cancelled` instead, and keeps it.
 */
const unsentCancellation = (failure: GoogleError) =>
  failure.code === "upstream_error" && failure.reason === "cancelled";
/**
 * Google refused a dispatched write outright, so it cannot have happened (#5604 B item 7): the transport
 * (`createRequester`, `packages/common/src/google/mcp/request.ts`) classes a 403 as `forbidden` and a 401, a
 * rejected or revoked token included, as `unavailable`, and once a request has passed its admission it answers
 * `unavailable` for nothing else. A cancellation that lands meanwhile makes it `outcome_unknown` instead. Every
 * timeout, lost connection, 5xx and unclassified failure after dispatch may have run.
 */
const googleRefusedOutright = (failure: GoogleError) =>
  failure.code === "forbidden" || failure.code === "unavailable";
// The requester reports refused statuses separately from timeouts, 5xx
// and malformed successful replies, which can still mean a change ran.
export const calendarRefusedOutright = (failure: GoogleError) =>
  googleRefusedOutright(failure) ||
  (failure.code === "rate_limited" && failure.reason === "http_429") ||
  (failure.code === "transport_incompatible" &&
    (failure.reason === "http_404" || failure.reason === "http_status"));
const changed = error(
  "policy_changed",
  "The Google policy changed during this turn. Nothing was changed; the current policy applies from the next message.",
);
const stale = error(
  "safety_changed",
  "Safety changed before dispatch. Nothing was changed; call again for a fresh decision.",
);
/**
 * A write card the host withdrew before the owner answered it (#6043): the chat's safety changed while it was open
 * (one of the permission gate's `SAFETY_ADMISSION_REFUSALS`), so the owner declined nothing.
 */
const withdrawn = error(
  "withdrawn",
  "This chat's safety changed before the owner answered this change's card, so the card was withdrawn; nothing was changed.",
);
const writesUnavailable = error(
  "writes_unavailable",
  "This Google change is not available on this host. Nothing was changed.",
  "transport_incompatible",
);
const noTransport = error(
  "transport_unavailable",
  "The host has no Google transport for writes; nothing was sent.",
  "unavailable",
);
/** A modify reports its earned changes with the failure. */
type Refusal =
  | GoogleToolResult
  | { ok: false; tool: WriteCall["tool"]; error: GoogleError; partial: GmailModifyPartial };

/** At most this many Google confirmations are kept with one call's audit: one per call of a modify's 25, and one asked again. */
const GOOGLE_CONFIRMATIONS_AUDITED = 26;
type ConfirmationAudit = NonNullable<GoogleCallAudit["confirmations"]>[number];

/**
 * A confirmation's Allow once that never left (#5599 item 49): one rule with an approval's answer (#5576), so it keeps
 * the `answeredBy` that chose it (`card`, or `undo` for the owner's Undo click), with `withheld: true`, no choice, and
 * why.
 */
export function withholdConfirmation(
  item: ConfirmationAudit,
  answeredBy: "card" | "undo",
  failure: GoogleError,
): void {
  item.answeredBy = answeredBy;
  item.choice = null;
  item.reason = failure.reason ?? failure.code;
  item.withheld = true;
}

/**
 * Google's confirmation of one call's dispatched writes (#4211 scope 6). Allow
 * once goes only for this call's own approved, unedited card, and only when
 * the live re-check passes again immediately before the answer is sent. Every
 * request is kept with the call's audit as metadata (never Google's text),
 * and its answer is recorded where it is decided to go: `answeredBy: "card"`
 * only once `answer` passed; `none`, with why, when it was declined. An Allow
 * once decided and never sent (its last check refused it, or the call failed
 * before it left) is withheld (#5599 item 49): `card`, `withheld: true`, no
 * choice, and why, the rule an approval's answer follows (#5576). A transient
 * hold is no answer of its own (#6074): one met as Google asks leaves the
 * decision to the answer's last check, and one that check meets keeps the
 * Allow once decided while the transport waits it out (`held`), so it is
 * checked again and sent once the hold clears, and withheld, with the
 * refusal, only when the wait refuses (`unsent`). The call's bounded wait for
 * that hold starts where it is first met, as Google asks or at the answer's
 * last check, and the answer leaves only before it ends (`heldUntil`, #6110):
 * past it, that last check refuses `brain_busy` even when the hold cleared
 * meanwhile, the answer's token wait included, and the transport's wait finds
 * no budget left.
 */
export function googleWriteConfirmations(options: {
  /** How the call was admitted and the owner's answer on its own card. */
  state(): GmailWriteConfirmationState;
  /** The live re-check of a dispatched call, or why it has no admission. */
  current(): GoogleError | null;
  audit: Partial<GoogleCallAudit>;
  /**
   * When the call's bounded wait for a hold ends, started now if it has not started (#6110): the bound `held` waits
   * within. Without it, nothing bounds the answer but its last check.
   */
  heldUntil?(): number;
}): Pick<GoogleWriteHooks, "confirm" | "answer" | "unanswered" | "unsent"> {
  let pending: ConfirmationAudit | null = null;
  /** The end of the bounded wait for a hold the pending answer met (#6110); null while it met none. */
  let until: number | null = null;
  const entry = (request: Pick<McpWriteConfirmation, "tool" | "choices">): ConfirmationAudit => {
    const item: ConfirmationAudit = {
      tool: request.tool,
      choices: request.choices.slice(0, 16).map((choice) => choice.slice(0, 128)),
      answeredBy: "none",
      choice: null,
      reason: null,
    };
    const kept = (options.audit.confirmations ??= []);
    if (kept.length < GOOGLE_CONFIRMATIONS_AUDITED) kept.push(item);
    return item;
  };
  return {
    confirm: (request) => {
      pending = null;
      until = null;
      const item = entry(request);
      const verdict = gmailWriteConfirmation(options.state());
      if (!verdict.allow) {
        item.reason = verdict.reason;
        return GMAIL_CONFIRMATION_NOT_SHOWN;
      }
      if (!request.choices.includes("ALLOW_ONCE")) {
        item.reason = "allow_once_not_offered";
        return GMAIL_CONFIRMATION_NOT_SHOWN;
      }
      const failure = options.current();
      // A hold here is the answer's to wait out (#6074): its last check, immediately before it leaves, meets it too.
      if (failure && failure !== brainBusy) {
        item.reason = failure.reason;
        return failure;
      }
      // Its bounded wait starts here, where it is first met, never only once the answer's token arrived (#6110).
      if (failure) until = options.heldUntil?.() ?? null;
      // Decided, not yet sent: the answer is recorded only once its last check passes.
      pending = item;
      return null;
    },
    answer: () => {
      const item = pending;
      pending = null;
      if (!item)
        return error(
          "missing_confirmation",
          "No allowed confirmation is waiting for its answer; nothing was changed.",
        );
      // Past the bound of a hold it met, an answer this check would let go is late (#6110), the hold cleared meanwhile
      // or not: as held, it goes to `held`, which finds no budget left and reads the turn again. Any other refusal
      // answers for itself.
      const now = options.current();
      const failure = until !== null && Date.now() >= until && !now ? brainBusy : now;
      // A hold keeps the Allow once decided (#6074): the transport waits it out and asks again, or reports it unsent.
      if (failure === brainBusy) {
        until ??= options.heldUntil?.() ?? null;
        pending = item;
        return failure;
      }
      if (failure) {
        withholdConfirmation(item, "card", failure);
        return failure;
      }
      item.answeredBy = "card";
      item.choice = "ALLOW_ONCE";
      return null;
    },
    unanswered: (request) => {
      const item = entry(request);
      item.reason = request.reason;
      if (request.validation) item.validation = request.validation;
    },
    // An allowed answer that failed before it left is withheld with the failure's reason; nothing was sent.
    unsent: (failure) => {
      const item = pending;
      pending = null;
      until = null;
      if (item) withholdConfirmation(item, "card", failure);
    },
  };
}

/** One host epoch and one concrete account lock; never the transport semaphore. */
export function createGoogleWriteEngine(
  options: GoogleWriteOptions,
  principal: (id: string) => GoogleDecisionFacts["principal"],
  report: (message: string) => void,
  now: () => number,
  /** Where a write that threw writes its one line (#6013): its tool, operation, code and reason, never its message. */
  log?: GoogleCallLogger,
  /**
   * What the failed request a thrown `GoogleError` is the refusal of showed (#6073): Google's status, or an oversized
   * answer's bytes, for that line only.
   */
  answered?: GoogleFailureAnswered,
) {
  const hostEpoch = options.hostEpoch,
    lock = createKeyedLock(),
    aliasLock = createKeyedLock();
  const counts = new WeakMap<GoogleWriteTurn, number>();
  let closed = false;
  const retries = new Set<ReturnType<typeof setTimeout>>();
  /** Idempotent host-state cleanup only (never a Google call): retried with capped backoff until it lands or the host closes. */
  const retryCleanup = (label: string, work: () => unknown, delay = 1_000) => {
    if (closed) return;
    const timer = setTimeout(async () => {
      retries.delete(timer);
      try {
        await work();
      } catch (cause) {
        report(`${label} retry failed: ${googleFailureClass(cause)}`);
        retryCleanup(label, work, Math.min(30_000, delay * 2));
      }
    }, delay);
    timer.unref?.();
    retries.add(timer);
  };
  const cleanup = async (label: string, work: () => unknown) => {
    try {
      await work();
    } catch (cause) {
      report(`${label} failed: ${googleFailureClass(cause)}`);
      retryCleanup(label, work);
    }
  };
  /**
   * `reads`: the call's own reads (#5517), which the host's read approvals
   * answer for the write in its re-preparation and its draft's read-back. The
   * engine moves it through the call's phases and sets its `beforeRead`, the
   * fact-free check the host's client runs before each read a preparation
   * sends (#5519); without it, every read Google asks approval for is the
   * owner's, and only the checks at the preparations' entries run.
   * `callHooks`: the call's training gate and dispatch report (#5756).
   */
  const write = async (
    turn: GoogleToolsTurn,
    call: WriteCall,
    operation: Operation,
    audit: Partial<GoogleCallAudit>,
    reads?: GoogleWriteReads,
    callHooks?: GoogleWriteCallHooks,
  ): Promise<GoogleToolResult> => {
    const refuse = (failure: GoogleError): GoogleToolResult => ({
      ok: false,
      tool: call.tool,
      error: failure,
    });
    const phase = (next: GoogleWriteReads["phase"]) => {
      if (reads) reads.phase = next;
    };
    // Availability first: an operation without a port refuses before any state, card or Google request.
    const factory = options.preparedWrites?.[operation];
    if (!factory) return refuse(writesUnavailable);
    if (!options.ready()) return refuse(stateUnavailable);
    const service = operation.startsWith("calendar.") ? "calendar" : "gmail";
    const io: GoogleWriteIo = {
      calendar: options.calendar,
      transport: (account) =>
        options.transport
          ? options.transport(account)
          : Promise.resolve({ ok: false, error: noTransport }),
    };
    const ctx = turn.write;
    if (!ctx) return refuse(error("no_write_surface", "This turn cannot authorize Google writes."));
    // The turn's card-less items are counted on its own surface, whichever call's view of it this is (#5756).
    const surface = ctx[GOOGLE_WRITE_SURFACE] ?? ctx;
    /**
     * Whether the disconnect fence took this call (#5604 B item 19): the host's own liveness of the call
     * (`callHooks.live`), never inferred from the call's signal, which keeps the reason of whatever ended it first,
     * a turn that ended before the fence included (review F1). From then on the engine adds and changes nothing in
     * the Google stores the disconnect empties, so nothing lands after its purge: no decision event, no inverse
     * mark, narrowing or confirmation. A withdrawal only deletes the call's own prepared inverse, so it still runs
     * (Q2): one whose admission commit lands after the purge is removed all the same. The host answers such a call.
     */
    const fenced = (): boolean => callHooks?.live?.() === false;
    /** A Google store write that runs, and on a retry runs again, only while the fence has not taken the call. */
    const unlessFenced =
      (work: () => unknown): (() => unknown) =>
      () =>
        fenced() ? undefined : work();
    const policy = turn.policy(),
      policyHash = hash(policy),
      callId = randomUUID(),
      cardId = `google-${randomUUID()}`;
    const sessionId = turn.sessionId();
    if (!sessionId) return refuse(recordingUnavailable);
    let prepared: PreparedGoogleWrite | undefined, decision: GoogleDecision | undefined;
    let card: GoogleWriteApproval | undefined,
      admission: GoogleWriteSuccess["admission"] = "card";
    let before: AdmissionSafetySnapshot, pinned: AdmissionSafetySnapshot | undefined;
    try {
      before = ctx.safety();
    } catch {
      return refuse(stale);
    }
    let held: (() => void) | undefined,
      dispatched = false,
      dispatches = 0;
    /**
     * The draft this call's send card holds the send lock of, from the card until the call ends (#5604 item 64): another
     * host's draft save between the card's answer and the send's request is held off too. The call's `finally` releases
     * it once, whichever way the call ends.
     */
    let sendLocked: string | undefined;
    /**
     * Whether this draft save asked for its draft's reservation (#5604 item 72), under the call's own id: the call's
     * `finally` ends it once, whichever way the call ends, and whether or not it was granted.
     */
    let draftReserved = false;
    /** The card-less items this call has already charged to the turn: never counted against itself. */
    let charged = 0;
    // The owner's answer on this call's own card, for Google's confirmation of the write.
    let shownCard: GmailWriteConfirmationState["card"] = null;
    let inverseId: string | null = null,
      committedInverse: string | null = null;
    const alias = policy?.account ?? "";
    let account = "",
      resolved = false,
      releaseAlias: (() => void) | undefined;
    let grant: "always" | "session" | undefined;
    let standingChoiceNotKept = false;
    let reserved: GoogleAllowanceRow[] | undefined;
    /**
     * Whether the card's own send lock is gone (#5604 item 64): it expired, or another host's start took it once this
     * host's lease lapsed. Read synchronously, as the card's own row (#5604 I1 D10): a lock another card took once
     * this one's ended is that card's, so this send refuses too. The draft's sent digest stays the second guard.
     */
    const ownLockLost = (): GoogleError | null => {
      if (!sendLocked) return null;
      try {
        return options.state.holdsSendLock(sessionId, cardId, sendLocked, now())
          ? null
          : cardLockLost;
      } catch {
        return stateUnavailable;
      }
    };
    const fullPolicyHash = before.policyHash ?? "missing";
    const allowanceContext = (): GoogleAllowanceContext => ({
      sessionId,
      principalId: turn.principalId,
      brainId: options.brainId,
      accountIdentity: account || "unresolved",
      hostEpoch,
      policyHash: options.currentPolicyHash(),
      now: now(),
      tainted: turn.tainted() || ctx.safety().restricted,
      authorized: principal(turn.principalId) === "owner",
    });
    const approvalScope = () => ({
      principal_id: turn.principalId,
      brain_id: options.brainId,
      account_identity: account,
    });
    const storageFailure = (
      store: "remembered_approvals" | "session_allowances",
      site: "read" | "reconcile" | "grant" | "reserve",
      cause: unknown,
    ) => {
      const diagnostic = {
        store,
        site,
        errorClass:
          cause instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(cause.name)
            ? cause.name
            : "Error",
        message:
          site === "grant"
            ? "The standing choice was not kept; this call uses its exact approval."
            : "Google standing approval storage is unavailable.",
      };
      const failures = (audit.standingFailures ??= []);
      if (
        failures.length < 4 &&
        !failures.some((item) => item.store === store && item.site === site)
      )
        failures.push(diagnostic);
      // The error's class from the fixed list, never its text, which can name the call's ids (#6112).
      report(
        `Google standing storage unavailable: ${JSON.stringify({ ...diagnostic, errorClass: googleFailureClass(cause) })}`,
      );
    };
    const grants = (tainted: boolean) => {
      if (!resolved) return { remembered_approvals: [], session_allowances: [] };
      try {
        if (tainted) {
          const rows = options.allowances.read(allowanceContext());
          // The reservation already charged this call; only the identical live grant can redeem it.
          const allowances = reserved
            ? rows
                .filter((row) =>
                  reserved!.some(
                    (r) =>
                      r.operation === row.operation &&
                      r.entity === row.entity &&
                      r.granted_card_id === row.granted_card_id,
                  ),
                )
                .map((row) => ({ ...row, remaining_items: 100 }))
            : rows;
          return { remembered_approvals: [], session_allowances: allowances };
        }
        return {
          remembered_approvals: options.ledger().approvals(approvalScope()),
          session_allowances: [],
        };
      } catch (cause) {
        // One store failing removes only its standing admission. An exact card can still run.
        storageFailure(tainted ? "session_allowances" : "remembered_approvals", "read", cause);
        return { remembered_approvals: [], session_allowances: [] };
      }
    };
    const live = (): GoogleError | null => {
      try {
        if (ctx.signal.aborted) return cancelled;
        // Only a turn that really ended says so (#6027): lost authority and a transient hold answer for themselves.
        if (!ctx.isCurrent()) {
          const standing = ctx.standing?.() ?? "ended";
          if (standing === "ended") return cancelled;
          if (standing === "revoked") return authorityLost;
          if (standing === "held") return authorityHeld;
          if (standing !== "current") return recordingUnavailable;
        }
        if (principal(turn.principalId) !== "owner")
          return error("not_owner", "The Google tools serve the brain's owner only.");
        if (
          hash(options.currentPolicy()) !== policyHash ||
          options.currentPolicyHash() !== fullPolicyHash
        )
          return changed;
        if (safetyAdmissionRefusal({ read: ctx.safety, subscribe: () => () => {} }, before))
          return stale;
        // An exact card is approved against the safety it was decided and shown under; any later change needs a fresh card.
        if (
          pinned &&
          (!sameSafetyAdmission(pinned, ctx.safety()) ||
            (turn.tainted() || ctx.safety().restricted) !== card?.tainted)
        )
          return stale;
        if (!options.ready()) return stateUnavailable;
        return null;
      } catch {
        return stale;
      }
    };
    /** The live checks where the call cannot wait (#6027): a hold there answers `brain_busy`. */
    const liveNow = (): GoogleError | null => {
      const failure = live();
      return failure === authorityHeld ? brainBusy : failure;
    };
    /** A hold, the engine's own or its reads' (#6043), as the call answers it: `brain_busy`. */
    const unheld = (failure: GoogleError): GoogleError =>
      failure === authorityHeld || failure === GOOGLE_WRITE_READ_HELD ? brainBusy : failure;
    /**
     * `live()` as the call's reads take it (#6043): a hold is `GOOGLE_WRITE_READ_HELD`, which their records name `held`
     * and the engine waits out; the internal `authority_held` never leaves the engine.
     */
    const liveForReads = (): GoogleError | null => {
      const failure = live();
      return failure === authorityHeld ? GOOGLE_WRITE_READ_HELD : failure;
    };
    /**
     * One bound for the holds this call waits out, from the first (#6027). The owner's time on a card or the training
     * warning is never a hold's: the bound starts again after each. The holds the training gate meets before the owner
     * answered share one bound, from the first of them, however often it asks again (#6043 review F3).
     */
    let holdDeadline: number | undefined;
    /**
     * The end of the call's waits under the account lock (#6061): {@link GOOGLE_HELD_UNDER_LOCK_MS} from the first, and
     * shared by every later one, the card's and the training gate's time never among them, since none is under the lock.
     */
    let underLockDeadline: number | undefined;
    /**
     * Takes the account lock again by `deadline`, the end of the call's one hold bound (#6043): not at all once it
     * passed, never waiting past it, and let go at once when it is granted only at or after the deadline (review F1):
     * a late lock never permits a dispatch. `createKeyedLock` never grants a waiter whose own bound passed (#6061); the
     * deadline is read again here all the same, since that bound starts a moment after it was computed. `held` says
     * whether the lock is held after.
     */
    const relockBy = async (deadline: number): Promise<void> => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      let release: () => void;
      try {
        release = await lock.acquire(account, { signal: ctx.signal, timeoutMs: remaining });
      } catch (cause) {
        // A lock wait the bound or the turn's end stopped: the caller reads the turn again.
        if (!(cause instanceof LockBusyError) && !ctx.signal.aborted) throw cause;
        return;
      }
      if (Date.now() < deadline) held = release;
      else release();
    };
    /**
     * Waits out the turn's transient holds as other host effects do (`retryHeld`, `../brain/authority-hold.ts`,
     * #6027): bounded, rechecked at least every `AUTHORITY_RECHECK_MS`, and never under the account lock. With
     * `relock`, by default when the caller held the lock, the lock is taken again only within what remains of the bound
     * (`relockBy`, #6043): another call holding it never keeps this one past the bound, past it the lock is not taken at
     * all, and a lock granted late is let go. Then the turn is read again: an ended turn, lost authority or any other
     * cause the engine refuses for answers for itself, never `brain_busy`. Null: no hold remains and the lock is held
     * again where asked, and the caller runs its checks again. Otherwise `brain_busy`: the hold, or the wait for the
     * lock, outlasted the bound.
     */
    const waitOut = async (relock = held !== undefined): Promise<GoogleError | null> => {
      const hold = ctx.hold;
      if (!hold) return brainBusy;
      holdDeadline ??= Date.now() + hold.waitMs;
      held?.();
      held = undefined;
      const cleared = await waitForAuthority(hold, ctx.signal, holdDeadline);
      if (relock) await relockBy(holdDeadline);
      const failure = live();
      if (failure && failure !== authorityHeld) return failure;
      return cleared && (!relock || held) ? null : brainBusy;
    };
    /** `live()`, with a hold waited out: `again` when the caller must run everything since its last lock again. */
    const settle = async (): Promise<GoogleError | null | "again"> => {
      const failure = live();
      if (failure !== authorityHeld) return failure;
      return (await waitOut()) ?? "again";
    };
    /** A preparation the live check stopped for a hold: cleared so the preparation can run again (#6027). */
    const preparationHeld = (): boolean => {
      if (reads?.stopped !== GOOGLE_WRITE_READ_HELD) return false;
      reads.stopped = null;
      return true;
    };
    const facts = (routing: GoogleDecisionFacts["routing"]): GoogleDecisionFacts => ({
      ...prepared?.facts,
      principal: principal(turn.principalId),
      posture: turn.posture,
      tainted: turn.tainted() || ctx.safety().restricted,
      card_available: turn.posture === "interactive" && !!ctx.requestPermission,
      routing,
      ...grants(turn.tainted() || ctx.safety().restricted),
      turn_reversible_items: (counts.get(surface) ?? 0) - charged,
    });
    const decide = (routing: GoogleDecisionFacts["routing"]) =>
      decideGoogleCall(
        policy,
        { operation, input: prepared?.input ?? call.input, facts: prepared?.classificationFacts },
        facts(routing),
      );
    const record = async (
      verdict: "allowed" | "approved" | "declined" | "refused",
    ): Promise<boolean> => {
      // A call the fence took records no decision (#5604 B item 19): it is not recorded, so it authorizes nothing.
      if (fenced()) return false;
      const effect = decision?.effect === "reversible" ? "reversible" : "irreversible";
      const accepted = verdict === "allowed" || verdict === "approved";
      const target =
        prepared?.card.payload && "draft_id" in prepared.card.payload
          ? prepared.card.payload.draft_id
          : operation;
      inverseId =
        accepted &&
        (effect === "reversible" ||
          ((operation === "gmail.draft.save" || service === "calendar") && prepared?.inverse))
          ? randomUUID()
          : null;
      Object.assign(audit, {
        callId,
        effect,
        target,
        decisionEventId: null,
        decision: verdict,
        admission: verdict === "allowed" ? admission : null,
      });
      const base = {
        sessionId,
        turnId: turn.turnId,
        actor: turn.posture,
        model: null,
        profile: null,
      };
      // Explicit metadata projection: no subjects, recipients, body or raw bytes.
      const payload = prepared?.card.payload;
      const metadata = {
        operation,
        ...(payload && "message_ids" in payload
          ? { message_ids: payload.message_ids, items: payload.message_ids.length }
          : {}),
        ...(payload && "draft_id" in payload ? { draft_id: payload.draft_id } : {}),
        ...(payload && "message" in payload
          ? { digest: payload.message.digest, bytes: payload.message.bytes }
          : {}),
        ...(payload && "digest" in payload ? { digest: payload.digest } : {}),
      };
      const event: GoogleDecisionEvent =
        effect === "reversible"
          ? {
              ...base,
              kind: "google_reversible_action",
              payload: {
                callId,
                tool: ctx.toolName(call.tool),
                operation,
                effect,
                target,
                tainted: decision?.tainted ?? true,
                decision: verdict,
                admission: verdict === "allowed" && admission !== "card" ? admission : null,
                inverseId,
              },
            }
          : {
              ...base,
              kind: "outward_action",
              payload: {
                tool: ctx.toolName(call.tool),
                action: "google_write",
                input: canonical(metadata),
                inputTruncated: false,
                target,
                historyRewrite: false,
                tainted: decision?.tainted ?? true,
                decision: verdict === "allowed" ? "refused" : verdict,
                rule: null,
                google: { callId, operation, effect },
              },
            };
      try {
        if (inverseId && !prepared?.inverse)
          throw new Error("A reversible Google write requires its inverse");
        const inverse =
          inverseId && prepared?.inverse
            ? {
                ...prepared.inverse,
                inverseId,
                callId,
                sessionId,
                turnId: turn.turnId,
                principalId: turn.principalId,
                brainId: options.brainId,
                accountIdentity: account,
                operation,
              }
            : null;
        const receipt = await ctx.record(event, inverse);
        if (!receipt || !Number.isSafeInteger(receipt.eventId) || receipt.inverseId !== inverseId)
          throw new Error("Google decision did not commit");
        audit.decisionEventId = receipt.eventId;
        return true;
      } catch (cause) {
        report(`Google decision recording failed: ${googleFailureClass(cause)}`);
        return false;
      }
    };
    // A call the fence took keeps its refusal unrecorded; the host answers it (#5604 B item 19).
    const refused = async (failure: GoogleError, verdict: "declined" | "refused" = "refused") => {
      // A hold never reaches a caller as such (#6027, #6043): one the call could not wait out answers `brain_busy`.
      const answer = unheld(failure);
      return refuse(fenced() || (await record(verdict)) ? answer : recordingUnavailable);
    };
    /** After the admission committed but before any dispatch: record the refusal and drop the inverse nothing can need. */
    const withdraw = async (failure: GoogleError) => {
      if (committedInverse) {
        const id = committedInverse;
        committedInverse = null;
        // Only deletes the call's own prepared inverse: it runs whether or not the fence took the call (#5604 B Q2).
        await cleanup("Google undispatched inverse withdrawal", () =>
          options.state.withdrawInverse(sessionId, id),
        );
      }
      return refused(failure);
    };
    const preparedKey = (p: PreparedGoogleWrite) =>
      canonical({
        operation: p.operation,
        input: p.input,
        payload: p.card.payload,
        facts: p.facts,
        classificationFacts: p.classificationFacts,
        calendarBaseline: p.calendarBaseline,
        precondition: p.inverse?.precondition,
        sendLock: p.sendLock,
      });
    const prepare = async () => {
      let p: PreparedGoogleWrite;
      // A read the fact-free check stopped refuses the call with that check's answer, whatever the factory made of the failed read.
      try {
        p = await factory(turn, call, account, io);
      } catch (cause) {
        throw reads?.stopped ? new GooglePreparationError(reads.stopped) : cause;
      }
      if (reads?.stopped) throw new GooglePreparationError(reads.stopped);
      if (
        p.operation !== operation ||
        canonical(p.input) !== canonical(call.input) ||
        p.card.operation !== operation
      )
        throw new Error("Google prepared operation mismatch");
      return p;
    };
    /** What refuses this call whatever its pre-reads find (plan §6 step 3, #5519), on routing as it reads now. */
    const beforePreReads = (routing: GoogleDecisionFacts["routing"]) =>
      decideGoogleCallBeforePreReads(policy, { operation, input: call.input }, facts(routing));
    if (reads) {
      /** Routing as the turn reads it synchronously, the dispatch boundary's reading; unreadable is unproven. */
      const routingNow = (): GoogleDecisionFacts["routing"] => {
        try {
          return ctx.routingNow();
        } catch {
          return "recipient_unproven";
        }
      };
      /** The routing the last admitting check decided on, and the synchronous reading taken before it (#5563). */
      let admitted: {
        routing: GoogleDecisionFacts["routing"];
        witness: GoogleDecisionFacts["routing"];
      } | null = null;
      // Before each read a preparation sends, whichever factory sends it: live authority and policy, then posture
      // and routing as they read now (#5519). The first preparation records its refusal as the entry check does.
      reads.beforeRead = async () => {
        // Taken before the routing read is awaited: a change during that wait reads differently at the request.
        const witness = routingNow();
        let routing: GoogleDecisionFacts["routing"];
        try {
          routing = (await turn.routing("google")) ?? "allowed";
        } catch {
          routing = "recipient_unproven";
        }
        const failure = liveForReads();
        if (failure) return failure;
        const unread = beforePreReads(routing);
        if (unread && reads.phase === "prepare") decision = unread;
        if (!unread) admitted = { routing, witness };
        return unread?.error ?? null;
      };
      // The same check at the request, synchronously, after discovery, the account's semaphore and the token (#5563):
      // live authority, policy, safety and posture as they are now, and routing as the check above decided it unless
      // the synchronous reading moved since, which then decides. Only an exposure not yet committed escapes both.
      reads.atRequest = () => {
        const failure = liveForReads();
        if (failure) return failure;
        const now = routingNow();
        const unread = beforePreReads(
          admitted && now === admitted.witness ? admitted.routing : now,
        );
        if (unread && reads.phase === "prepare") decision = unread;
        return unread?.error ?? null;
      };
      // The turn's liveness alone, for a read approval that declines or withholds one of the preparation's reads
      // (#6027, #6043): a hold stops the preparation so that it is waited out, as `preparationHeld` expects; every other
      // cause (an ended turn, lost authority, recording unavailable, a policy change, a principal not the owner)
      // refuses with the engine's own code and reason, never as Google's denial of the read.
      reads.liveness = liveForReads;
    }
    try {
      // Invalidation runs even on a refused call; a later restoration never revives a grant.
      try {
        await options.allowances.reconcile(allowanceContext());
      } catch (cause) {
        storageFailure("session_allowances", "reconcile", cause);
      }
      // Ownership and policy availability precede the account and every pre-read.
      decision = decide("recipient_unproven");
      if (decision.outcome === "refused" && decision.step <= 2)
        return await refused(decision.error);
      let failure: GoogleError | null, step: GoogleError | null | "again";
      // Before the account's lock, a transient hold is waited out where it is met (#6027).
      do step = await settle();
      while (step === "again");
      if (step) return await refused(step);
      releaseAlias = await aliasLock.acquire(alias, { signal: ctx.signal });
      const identity = await options.resolveAccount(alias, service);
      if (!identity.ok) return await refused(identity.error);
      account = identity.value;
      resolved = true;
      // A wait for the lock that meets no hold has no bound of its own (#6061): the turn's signal ends it, which the host's
      // hard turn timeout aborts (`armTurnTimeout`, `packages/ui-server/src/ws/session-run/admission.ts`), whatever holds
      // the lock meanwhile. So do the waits after the training gate and after the card.
      held = await lock.acquire(account, { signal: ctx.signal });
      releaseAlias();
      releaseAlias = undefined;
      try {
        await options.allowances.reconcile(allowanceContext());
      } catch (cause) {
        storageFailure("session_allowances", "reconcile", cause);
      }
      const draft = "draft_id" in call.input ? call.input.draft_id : undefined;
      let trained = !callHooks?.training,
        // Whether the training gate met a hold before the owner answered (#6043 review F3): its waits share one bound.
        trainingHeld = false,
        decidedSafety: AdmissionSafetySnapshot | undefined,
        freshRouting: Awaited<ReturnType<GoogleToolsTurn["routing"]>> = null;
      // Everything before the card runs under the account lock. A transient hold met there is waited out with the lock
      // released, and then all of it runs again under the lock taken again, the preparation's reads included (#6027).
      for (;;) {
        step = await settle();
        if (step === "again") continue;
        if (step) return await refused(step);
        if (draft && options.isDraftLocked(account, draft, hostEpoch, now()))
          return await refused(writeError("draft_locked", "draft_locked"));
        // Policy denials, posture and routing the pre-reads cannot change refuse before the first Google request.
        const early = await turn.routing("google");
        step = await settle();
        if (step === "again") continue;
        if (step) return await refused(step);
        const unread = beforePreReads(early ?? "allowed");
        if (unread) {
          decision = unread;
          return await refused(unread.error);
        }
        // The training gate (#5127, #5756): what the call reads and returns reaches the turn's model provider, so it is
        // asked before the first Google request, pre-reads included, and, as a read's, once nothing they cannot change
        // refuses the call. Its warning never waits under the account lock: the lock is taken again after it. The gate
        // reads the turn as the engine does (#6043): an ended turn, lost authority or any other cause answers the
        // engine's own refusal. A hold met before the owner answered (review F3) is waited out here and the gate asked
        // again; one met after the owner's consent admits.
        if (!trained && callHooks?.training) {
          held?.();
          held = undefined;
          if (!trainingHeld) holdDeadline = undefined;
          const untrained = await callHooks.training(alias, () => {
            const failure = live();
            return failure === authorityHeld ? "held" : failure;
          });
          if (untrained === GOOGLE_TRAINING_HELD) {
            trainingHeld = true;
            if ((failure = await waitOut(true))) return await refused(failure);
            continue;
          }
          if (untrained) return await refused(untrained);
          trained = true;
          holdDeadline = undefined;
          // A hold met as the gate admits (review F2) starts the bound before the account lock is taken again, so the
          // wait for that lock counts against it too: the hold is waited out with the lock released, and then
          // everything since the lock runs again.
          if (live() === authorityHeld) {
            if ((failure = await waitOut(true))) return await refused(failure);
            continue;
          }
          held = await lock.acquire(account, { signal: ctx.signal });
          step = await settle();
          if (step === "again") continue;
          if (step) return await refused(step);
          if (draft && options.isDraftLocked(account, draft, hostEpoch, now()))
            return await refused(writeError("draft_locked", "draft_locked"));
        }
        try {
          prepared = await prepare();
        } catch (cause) {
          if (!preparationHeld()) throw cause;
          if ((failure = await waitOut())) return await refused(failure);
          continue;
        }
        const routed = await turn.routing("google");
        step = await settle();
        if (step === "again") continue;
        if (step) return await refused(step);
        decidedSafety = ctx.safety();
        decision = decide(routed ?? "allowed");
        if (decision.outcome === "refused") return await refused(decision.error);
        // A card's re-preparation reads from Google again: routing that refuses those reads refuses before the card.
        const rereads =
          decision.outcome === "needs_card" ? beforePreReads(routed ?? "allowed") : null;
        if (rereads) return await refused(rereads.error);
        card = GOOGLE_WRITE_APPROVAL_SCHEMA.parse({
          ...prepared.card,
          operation,
          effect: decision.effect,
          tainted: decision.tainted,
          entities: decision.entities,
          offers:
            decision.outcome === "needs_card"
              ? decision.offers
              : { allow_always: false, allow_for_session: false },
        });
        if (decision.outcome === "needs_card") {
          admission = "card";
          break;
        }
        admission = decision.admission;
        // Fresh routing and safety under the account lock, immediately before recording.
        const safetyBeforeRouting = ctx.safety();
        freshRouting = await turn.routing("google");
        step = await settle();
        if (step === "again") continue;
        if (step) return await refused(step);
        if (!sameSafetyAdmission(safetyBeforeRouting, ctx.safety())) return await refused(stale);
        break;
      }
      if (decision.outcome === "needs_card") {
        pinned = decidedSafety;
        // The approval frame must reach the owner byte for byte; replication shrinks oversized frames.
        if (new TextEncoder().encode(JSON.stringify(card)).length > GOOGLE_APPROVAL_CARD_BYTES) {
          return await refused(
            error(
              "card_too_large",
              "This change is too large to show exactly on one approval card. Nothing was changed.",
              "draft_not_displayable",
            ),
          );
        }
        if (prepared.sendLock) {
          const at = now();
          let acquired: "acquired" | "draft_locked";
          try {
            acquired = await options.state.acquireSendLock({
              sessionId,
              turnId: turn.turnId,
              principalId: turn.principalId,
              brainId: options.brainId,
              account,
              cardId,
              draftId: prepared.sendLock,
              hostEpoch,
              createdAt: at,
              expiresAt: at + 24 * 60 * 60_000,
            });
          } catch (cause) {
            // The lock may have committed with its reply lost: release this card's own row so the draft is not wedged.
            await cleanup("Google card lock release", () =>
              options.state.releaseSendLock(sessionId, cardId),
            );
            throw cause;
          }
          if (acquired !== "acquired")
            return await refused(writeError("draft_locked", "draft_locked"));
          sendLocked = prepared.sendLock;
        }
        // Everything before the card ran under the account lock: a wait that took it again answers null only with it held.
        held!();
        held = undefined;
        let answer: PermissionDecision;
        try {
          answer = await ctx.requestPermission({
            kind: "google",
            toolUseId: cardId,
            toolName: ctx.toolName(call.tool),
            input: structuredClone(card),
            description: `Approve this ${decision.effect} Google change exactly as shown, once.`,
          });
        } finally {
          // Never hold the account lock while waiting for the card answer. The card's send lock stays held until the
          // call ends (#5604 item 64): the call's `finally` releases it. The owner's time on the card is never a hold's:
          // the bound starts again here. A hold met as the answer arrives starts it before the lock is taken again, as
          // after the training gate (#6043 review F2), so a wait for that lock counts against it too.
          holdDeadline = undefined;
          if (live() === authorityHeld && ctx.hold) {
            holdDeadline = Date.now() + ctx.hold.waitMs;
            await relockBy(holdDeadline);
          } else held = await lock.acquire(account, { signal: ctx.signal });
        }
        // The card's own send lock must have outlived the card: one another host's start or its expiry took refuses.
        const lockLost = ownLockLost();
        if (lockLost) return await refused(lockLost);
        const edited =
          answer.behavior === "allow" &&
          (answer.updatedInput === undefined
            ? service === "calendar"
            : canonical(answer.updatedInput) !== canonical(card));
        shownCard = { answer: answer.behavior === "allow" ? "allow" : "deny", edited };
        // A card the host withdrew because safety or authority changed while it was open (#6043): the owner declined
        // nothing. A turn that ended or lost its authority meanwhile says so; otherwise the chat's safety changed.
        if (answer.behavior === "deny" && safetyAdmissionRefusalCause(answer.message) !== null) {
          const failure = live();
          return await refused(
            failure === cancelled || failure === authorityLost ? failure : withdrawn,
          );
        }
        if (answer.behavior !== "allow" || edited)
          return await refused(
            error(
              edited ? "edited" : "declined",
              "This Google change was declined; nothing was changed.",
              "approval_declined",
            ),
            "declined",
          );
        if (
          (answer.always && !card.offers.allow_always) ||
          (answer.forSession && !card.offers.allow_for_session) ||
          (answer.always && answer.forSession)
        )
          return await refused(
            error(
              "standing_choice_unavailable",
              "This standing choice is not offered by this card; nothing was changed.",
              "approval_declined",
            ),
            "declined",
          );
        grant = answer.always ? "always" : answer.forSession ? "session" : undefined;
        // A lock the bound or the turn's end kept from this call: the turn's own reason, or `brain_busy`.
        if (!held) {
          const failure = live();
          return await refused(failure && failure !== authorityHeld ? failure : brainBusy);
        }
        // From the answer until the decision commits, a transient hold is waited out with the account lock released,
        // and then everything after the card runs again, the re-preparation's reads included (#6027). The card's pinned
        // safety still decides each time: a safety change while waiting needs a fresh card, as before.
        for (;;) {
          // The card's own send lock must have outlived the card and every wait since.
          const lockLost = ownLockLost();
          if (lockLost) return await refused(lockLost);
          step = await settle();
          if (step === "again") continue;
          if (step) return await refused(step);
          // An older save/delete card must still respect another send's lock. A send's own card holds its draft's
          // lock still (#5604 item 64), checked above.
          if (draft && !sendLocked && options.isDraftLocked(account, draft, hostEpoch, now()))
            return await refused(writeError("draft_locked", "draft_locked"));
          // The connection may have lost the write scope, or changed, while the card was open: read it again before any further read.
          const rescoped = await options.resolveAccount(alias, service);
          if (!rescoped.ok) return await refused(rescoped.error);
          if (rescoped.value !== account)
            return await refused(
              error(
                "account_changed",
                "The Google account changed; call again for a fresh decision.",
                "unavailable",
              ),
            );
          // The re-preparation's reads are Google requests too, on routing as it reads now.
          const again = await turn.routing("google");
          step = await settle();
          if (step === "again") continue;
          if (step) return await refused(step);
          const reread = beforePreReads(again ?? "allowed");
          if (reread) return await refused(reread.error);
          phase("reprepare");
          let refreshed: PreparedGoogleWrite;
          try {
            refreshed = await prepare();
          } catch (cause) {
            if (!preparationHeld()) throw cause;
            if ((failure = await waitOut())) return await refused(failure);
            continue;
          }
          if (preparedKey(refreshed) !== preparedKey(prepared))
            return await refused(
              error(
                "prepared_changed",
                "The prepared change no longer matches the approved card; call again.",
              ),
            );
          prepared = refreshed;
          // Fresh routing and safety under the account lock, immediately before recording.
          const safetyBeforeRouting = ctx.safety();
          freshRouting = await turn.routing("google");
          step = await settle();
          if (step === "again") continue;
          if (step) return await refused(step);
          if (!sameSafetyAdmission(safetyBeforeRouting, ctx.safety())) return await refused(stale);
          break;
        }
      }
      if (admission !== "card") {
        decision = decide(freshRouting ?? "allowed");
        if (decision.outcome !== "admitted")
          return await refused(decision.outcome === "refused" ? decision.error : stale);
        admission = decision.admission;
      }
      // The decision function never admits an irreversible write without its card; never record or send one that way.
      if (decision.effect !== "reversible" && admission !== "card")
        return await refused(
          error(
            "card_required",
            "An irreversible Google change needs its exact card; nothing was changed.",
          ),
        );
      const dispatchSafety = ctx.safety();
      if (!(await record(admission === "card" ? "approved" : "allowed"))) {
        // The commit may have landed with its reply lost; nothing will dispatch, so nothing can need its inverse.
        if (inverseId) {
          const id = inverseId;
          // A deletion only, so the fence does not stop it (#5604 B Q2).
          await cleanup("Google undispatched inverse withdrawal", () =>
            options.state.withdrawInverse(sessionId, id),
          );
        }
        // Best effort: if the admission did land, the refusal that follows it lands too. Nothing dispatches either way.
        await record("refused");
        return refuse(recordingUnavailable);
      }
      committedInverse = inverseId;
      // Persist only a checked, unedited screen answer, after the decision committed. From here the prepared inverse
      // stands for what the lock-held reads saw, so a hold is no longer waited out without the lock: it refuses (#6027).
      failure = liveNow();
      if (failure) return await withdraw(failure);
      if (admission === "session_allowance") {
        try {
          reserved = await options.allowances.reserve(
            allowanceContext(),
            operation,
            decision.entities,
            decision.items!,
          );
        } catch (cause) {
          storageFailure("session_allowances", "reserve", cause);
          throw cause;
        }
      }
      // Re-read under the account lock before keeping any standing choice.
      const latestIdentity = await options.resolveAccount(alias, service);
      if (!latestIdentity.ok) return await withdraw(latestIdentity.error);
      if (latestIdentity.value !== account)
        return await withdraw(
          error(
            "account_changed",
            "The Google account changed; call again for a fresh decision.",
            "unavailable",
          ),
        );
      failure = liveNow();
      if (failure) return await withdraw(failure);
      try {
        if (grant === "always")
          options.ledger().remember(approvalScope(), operation, decision.entities, now());
        if (grant === "session")
          await options.allowances.grant(allowanceContext(), operation, decision.entities, cardId);
      } catch (cause) {
        storageFailure(
          grant === "always" ? "remembered_approvals" : "session_allowances",
          "grant",
          cause,
        );
        if (grant === "session") {
          const finishWithdrawal = options.allowances.withdraw(cardId);
          await cleanup("Google unkept session grant withdrawal", async () => {
            await options.allowances.revoke(sessionId, turn.principalId, options.brainId, cardId);
            finishWithdrawal();
          });
        }
        standingChoiceNotKept = true; // The exact card still authorizes this one call.
      }
      // Session grants await the writer; close that wait with another identity read.
      if (grant === "session") {
        const confirmed = await options.resolveAccount(alias, service);
        if (!confirmed.ok || confirmed.value !== account) {
          const finishWithdrawal = options.allowances.withdraw(cardId);
          await cleanup("Google changed-account session grant withdrawal", async () => {
            await options.allowances.revoke(sessionId, turn.principalId, options.brainId, cardId);
            finishWithdrawal();
          });
          return await withdraw(
            confirmed.ok
              ? error(
                  "account_changed",
                  "The Google account changed; call again for a fresh decision.",
                  "unavailable",
                )
              : confirmed.error,
          );
        }
      }
      let finalError: GoogleError | null = null,
        settled = false,
        checked = false;
      const allowed = prepared.dispatches === undefined ? 1 : prepared.dispatches;
      // Each dispatch acts on one item: a write can never dispatch more calls than the items it was decided for.
      if (
        !Number.isSafeInteger(allowed) ||
        allowed < 0 ||
        allowed > Math.max(1, decision.items ?? 0)
      )
        return await withdraw(
          error(
            "state_unavailable",
            "Google write preparation or state failed; nothing was changed.",
            "unavailable",
          ),
        );
      /**
       * Whether a send card holds the draft now (#5604 item 48). Another host's card can take it after every earlier
       * check passed, since the account lock is this process's own; a lock that cannot be read refuses. A send's own
       * card holds it until the call ends, so a send instead needs that lock still there (#5604 item 64).
       */
      const draftHeld = (): GoogleError | null => {
        if (sendLocked) return ownLockLost();
        if (!draft) return null;
        try {
          return options.isDraftLocked(account, draft, hostEpoch, now())
            ? writeError("draft_locked", "draft_locked")
            : null;
        } catch {
          return stateUnavailable;
        }
      };
      /** The live re-check every dispatch and every confirmation answer passes. */
      const current = (): GoogleError | null => {
        // A transport that kept the callback past its own answer can never dispatch late.
        if (settled)
          return error(
            "admission_closed",
            "This Google change's admission closed when its call ended; nothing was changed.",
          );
        // Synchronous at each request: a hold here cannot be waited out (#6027).
        let failure = liveNow();
        if (!failure && !sameSafetyAdmission(dispatchSafety, ctx.safety())) failure = stale;
        if (!failure && admission !== "card") {
          const now = decide(ctx.routingNow());
          if (now.outcome !== "admitted") failure = now.outcome === "refused" ? now.error : stale;
          else if (now.admission !== admission) failure = stale;
        }
        // Synchronous with the admission it decides: nothing runs between this read and the request it lets go.
        return failure ?? draftHeld();
      };
      /**
       * The end of the call's waits for holds under the account lock (#6061): its one hold bound and the under-lock
       * bound, each started by the first hold it covers and shared by every later one, a hold Google's confirmation
       * meets included (#6110). A turn with no holds to wait has no time to wait them: the bound ended.
       */
      const heldUntil = (): number => {
        const hold = ctx.hold;
        if (!hold) return -Infinity;
        holdDeadline ??= Date.now() + hold.waitMs;
        underLockDeadline ??= Date.now() + GOOGLE_HELD_UNDER_LOCK_MS;
        return Math.min(holdDeadline, underLockDeadline);
      };
      const finalAdmission = (): GoogleError | null => {
        if (dispatches >= allowed)
          return error("already_dispatched", "This Google change already used its admission.");
        finalError = current();
        if (finalError) return finalError;
        // Each card-less dispatch charges its one item to the turn, and this call's later checks discount it.
        if (admission !== "card") {
          counts.set(surface, (counts.get(surface) ?? 0) + 1);
          charged++;
        }
        dispatches++;
        dispatched = true;
        callHooks?.dispatched?.(true);
        return null;
      };
      const hooks: GoogleWriteHooks = {
        // A write that needs no request still passes the live checks once, and charges nothing.
        check: () => {
          if (allowed !== 0 || checked || settled)
            return error(
              "check_not_admitted",
              "This Google change has no admission without a dispatch; nothing was changed.",
            );
          finalError = current();
          if (finalError) return finalError;
          checked = true;
          return null;
        },
        // Only this call's own prepared modify or trash inverse records a change, and only while the call runs.
        changed: async (messageId) => {
          if (settled || !dispatched || !isGmailMessageOperation(operation) || !inverseId)
            throw new Error("No prepared inverse records this change");
          // The fence took the call: nothing is recorded, so the write stops before its next call (#5604 B item 19).
          if (fenced())
            throw new Error("The disconnect took this call; its change is not recorded");
          await options.state.recordInverseChange(sessionId, inverseId, messageId);
        },
        ...googleWriteConfirmations({
          state: () => ({ admission, card: shownCard }),
          audit,
          current: () =>
            dispatched
              ? current()
              : error("missing_admission", "The prepared write did not reach final admission."),
          heldUntil,
        }),
        // A hold met at a request's last check (#6043), or at the one check of a write that makes no request (#6061), is
        // waited out where it is met, under the account lock: from the commit on, the prepared inverse stands for what the
        // lock-held reads saw, so no other write may change those messages meanwhile. One bound for the call's holds, the
        // one after its card included, and the under-lock bound within it, so an Undo's wait for the lock outlasts it.
        held: async (failure) => {
          const hold = ctx.hold;
          if (failure !== brainBusy || settled || !hold) return failure;
          const deadline = heldUntil();
          const cleared =
            Date.now() < deadline && (await waitForAuthority(hold, ctx.signal, deadline));
          // The turn read again: an ended turn, lost authority or any other cause answers for itself.
          const now = live();
          const answer = now && now !== authorityHeld ? now : cleared ? null : brainBusy;
          // The call answers with it when nothing was sent (`finalError`), as with any other refusal at a last check.
          if (answer) finalError = answer;
          return answer;
        },
      };
      // A draft save's last send-lock check is one transaction with its draft's reservation (#5604 item 72): from then
      // until the save settles, no host's send card takes the draft, so none opens between that check and the request.
      // A reservation that cannot be written refuses the save, which may be called again; nothing was sent.
      if (operation === "gmail.draft.save" && draft && !sendLocked) {
        draftReserved = true;
        let reservation: "reserved" | "draft_locked";
        try {
          reservation = await options.state.reserveDraftMutation(
            callId,
            options.brainId,
            account,
            draft,
          );
        } catch (cause) {
          report(`Google draft reservation failed: ${googleFailureClass(cause)}`);
          return await withdraw(stateUnavailable);
        }
        if (reservation !== "reserved")
          return await withdraw(writeError("draft_locked", "draft_locked"));
      }
      // No retries. The concrete operation owns the last synchronous check before each request.
      let outcome: Awaited<ReturnType<PreparedGoogleWrite["execute"]>>;
      phase("execute");
      try {
        for (;;) {
          outcome = await prepared.execute(finalAdmission, hooks);
          // A write that makes no request whose one check met a hold (#6061 item 2) waits it out as a request's last
          // check does (`held`), and then runs again: it sends nothing, so running it again repeats only that check.
          if (allowed !== 0 || checked || dispatches > 0 || finalError !== brainBusy) break;
          if (await hooks.held(finalError)) break;
          finalError = null;
        }
      } finally {
        settled = true;
        phase("settled");
      }
      if (finalError && dispatches === 0) return await withdraw(finalError);
      if (!outcome.ok && outcome.notDispatched) {
        dispatched = false;
        callHooks?.dispatched?.(false);
        // Nothing left: a transport cancellation is the turn's end before dispatch, never Google's failure (#5521).
        return await withdraw(unsentCancellation(outcome.error) ? cancelled : outcome.error);
      }
      if (!dispatched && !(checked && outcome.ok))
        return await withdraw(
          error("missing_admission", "The prepared write did not reach final admission."),
        );
      if (!outcome.ok && outcome.partial) {
        // A modify or trash that stopped at a failed call keeps the inverses it earned and only those.
        const partial = outcome.partial;
        if (inverseId && partial.inverse && !fenced()) {
          const id = inverseId,
            earned = partial.inverse;
          try {
            await options.state.narrowInverse(sessionId, id, earned);
          } catch (cause) {
            // Not confirmed, so unknown, but with exactly what the write earned and its own unknown set: the
            // record of every change Google confirmed survives, and no message never sent reads unknown (#5604 B item 3).
            report(`Google partial inverse not kept: ${googleFailureClass(cause)}`);
            await cleanup(
              "Google inverse unknown marking",
              unlessFenced(() => options.state.markInverseUnknown(sessionId, id, [], earned)),
            );
          }
        }
        // Unknown only when the failed call may have run; one that never ran leaves its message unchanged.
        const ambiguous =
          partial.result.unknown_message_ids.length > 0 &&
          (outcome.error.code === "outcome_unknown" || outcome.error.code === "upstream_error");
        // A call the turn's end stopped before it left answers the engine's cancellation, after what changed (#5521).
        // An unknown outcome made from the call's refusal stands for it (#6118): its line names that request's status.
        const failure = ambiguous
          ? googleRefusalFrom(
              writeError("outcome_unknown", outcome.error.reason ?? "dispatch_failed"),
              outcome.error,
            )
          : unsentCancellation(outcome.error)
            ? partial.result.changed_message_ids.length > 0
              ? cancelledAfterChanges
              : cancelled
            : afterChanges(outcome.error, partial.result.changed_message_ids.length);
        return {
          ok: false,
          tool: call.tool,
          error: failure,
          partial: partial.result,
        } as Refusal as GoogleToolResult;
      }
      if (!outcome.ok) {
        // A draft Google answered with but could not be verified stays a known target, never executable.
        const known = operation === "gmail.draft.save" ? outcome.unverified : undefined;
        const event = service === "calendar" ? outcome.unverifiedEvent : undefined;
        const ambiguous =
          outcome.error.code === "outcome_unknown" ||
          outcome.error.code === "upstream_error" ||
          ctx.signal.aborted;
        // An outright refusal cannot supersede the last confirmed draft
        // or Calendar event fingerprint (#5604 B item 7).
        const refusedOutright =
          !known &&
          !event &&
          !ambiguous &&
          (service === "calendar"
            ? calendarRefusedOutright(outcome.error)
            : operation === "gmail.draft.save" && googleRefusedOutright(outcome.error));
        if (inverseId) {
          const id = inverseId;
          // The withdrawal only deletes, so the fence does not stop it (#5604 B Q2); a mark is not written once fenced.
          await cleanup(
            refusedOutright
              ? "Google refused inverse withdrawal"
              : "Google inverse unknown marking",
            refusedOutright
              ? () => options.state.withdrawInverse(sessionId, id)
              : unlessFenced(() =>
                  known
                    ? options.state.markInverseUnverified(sessionId, id, known.id)
                    : options.state.markInverseUnknown(sessionId, id, event),
                ),
          );
        }
        // A send factory owns every answer after dispatch: a failure proven
        // pre-request keeps its own, even if the turn was cancelled meanwhile,
        // and anything else already says the bytes stay pending.
        if (operation === "gmail.draft.send") return refuse(outcome.error);
        // A refusal that lands as the turn ends is unknown, and stands for the request that was refused (#6118): its line
        // names that request's status, a 401's included, which the answer never does.
        const failure = ambiguous
          ? googleRefusalFrom(
              writeError("outcome_unknown", outcome.error.reason ?? "dispatch_failed"),
              outcome.error,
            )
          : outcome.error;
        return known
          ? {
              ok: false,
              tool: call.tool as "brain_google_gmail_draft",
              error: failure,
              draft_id: known.id,
            }
          : refuse(failure);
      }
      const result = GOOGLE_WRITE_SUCCESS_SCHEMA.parse({
        ok: true,
        tool: call.tool,
        operation,
        effect: decision.effect,
        admission,
        result: outcome.result,
        ...(standingChoiceNotKept ? { standingChoice: "not_kept" } : {}),
      });
      const { saveHandle } = outcome;
      const deliver = async () => {
        if (saveHandle && !fenced()) {
          try {
            await saveHandle();
          } catch {
            return refuse({ ...CALENDAR_HANDLE_NOT_SAVED });
          }
        }
        return result;
      };
      // A call the fence took confirms nothing (#5604 B item 19); the host answers it.
      if (inverseId && !fenced()) {
        const id = inverseId;
        try {
          await options.state.confirmInverse(sessionId, id, outcome.inverseResult);
        } catch (cause) {
          // A confirmation can commit before its reply is lost: a row read back confirmed is the success it is,
          // a draft's with this write's own fingerprint (#5604 B item 5). Any other state, or a failed read, takes
          // the fallback below (#5592).
          if (
            await Promise.resolve()
              .then(() => options.state.inverseState(sessionId, id, outcome.inverseResult))
              .then(
                (state) => state === "confirmed",
                () => false,
              )
          )
            return await deliver();
          // A write that sent nothing (a modify whose messages already held the change) withdraws as before.
          if (!dispatched) throw cause;
          // Google confirmed the change; only its undo record failed, which is no ambiguity about the write (#5577).
          // The record stays, never executable, with what Google confirmed: every changed message, the last one's
          // record included if that failed too (#5592), the draft's id or the verified Calendar result.
          report(`Google inverse not confirmed: ${googleFailureClass(cause)}`);
          const draftId =
            result.operation === "gmail.draft.save" ? result.result.draft_id : undefined;
          const changed =
            service === "calendar"
              ? outcome.inverseResult
              : result.operation === "gmail.modify" || result.operation === "gmail.trash"
                ? result.result.message_ids
                : [];
          // A draft's record confirmed with another result leaves `confirmed` too (#5604 item 35); only its own stays.
          await cleanup(
            "Google inverse unknown marking",
            unlessFenced(() =>
              draftId
                ? options.state.markInverseUnverified(sessionId, id, draftId, outcome.inverseResult)
                : options.state.markInverseUnknown(sessionId, id, changed),
            ),
          );
          return draftId
            ? {
                ok: false,
                tool: call.tool as "brain_google_gmail_draft",
                error: unrecordedChange,
                draft_id: draftId,
              }
            : refuse(
                service === "calendar"
                  ? {
                      ...unrecordedChange,
                      message:
                        "Calendar made this change, but its journal record could not be confirmed. Do not repeat it.",
                    }
                  : unrecordedChange,
              );
        }
      }
      return await deliver();
    } catch (cause) {
      // The fixed line only (#6013): a thrown message can name an id, a subject or an address.
      logGoogleCall(
        log,
        { tool: call.tool, operation, ...googleFailureFields(cause, answered) },
        "failed",
      );
      if (dispatched) {
        if (inverseId) {
          const id = inverseId;
          await cleanup(
            "Google inverse unknown marking",
            unlessFenced(() => options.state.markInverseUnknown(sessionId, id)),
          );
        }
        // A send's bytes stay pending: never suggest trying them again.
        return refuse(googleWriteOutcomeUnknown(operation, "dispatch_failed"));
      }
      return await withdraw(
        ctx.signal.aborted
          ? cancelled
          : cause instanceof GooglePreparationError
            ? unheld(cause.error)
            : error(
                "state_unavailable",
                "Google write preparation or state failed; nothing was changed.",
                "unavailable",
              ),
      );
    } finally {
      phase("settled");
      releaseAlias?.();
      // The send card's lock goes once, after the send left or was refused, before the account lock (#5604 item 64). A
      // release that fails is reported and retried until it lands; the call's answer stands. It only deletes the card's
      // own row, so it runs whether or not the fence took the call.
      if (sendLocked) {
        sendLocked = undefined;
        await cleanup("Google card lock release", () =>
          options.state.releaseSendLock(sessionId, cardId),
        );
      }
      // The draft save's reservation goes once its request settled, or it was refused (#5604 item 72): retried until it
      // lands, as the card's lock is. It only deletes this call's own row, so the fence does not stop it.
      if (draftReserved) {
        draftReserved = false;
        await cleanup("Google draft reservation release", () =>
          options.state.releaseDraftMutation(callId),
        );
      }
      held?.();
    }
  };
  return Object.assign(write, {
    close: () => {
      closed = true;
      for (const timer of retries) clearTimeout(timer);
      retries.clear();
    },
    /** The account lock every write holds while it pre-reads, records and dispatches: an undo (#4217) holds it too. */
    accountLock: (account: string, opts: { signal?: AbortSignal; timeoutMs?: number }) =>
      lock.acquire(account, opts),
  });
}
