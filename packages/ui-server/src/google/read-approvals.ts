/** Google's read dialog is UI data only. It never becomes a model tool request. */
import { createHash, randomUUID } from "node:crypto";
import type { McpApproval } from "@schlessera/brain-common/internal/google-mcp";
import { readGoogleGeneration } from "@schlessera/brain-common/internal/google-token";
import {
  googleAccountsMatch,
  type GoogleError,
  type GooglePrincipalKind,
} from "@schlessera/brain-common/internal/google-operations";
import {
  GOOGLE_READ_APPROVAL_LIMITS as LIMITS,
  GOOGLE_READ_APPROVAL_SCHEMA,
  GOOGLE_READ_ANSWER_SCHEMA,
  GOOGLE_READ_ANSWERED_SCHEMA,
  type GoogleReadApproval,
  type GoogleReadAnswered,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { bindCalendarCard } from "./calendar-card.js";
import { waitForAuthority } from "../brain/authority-hold.js";
import type { GoogleAvailabilityStatus, GoogleCredential } from "./credential.js";
import type { GoogleToolsTurn } from "./host.js";
import type { GoogleReadGrantContext, GoogleReadGrants } from "./read-grants.js";
import type { GoogleItemGaps } from "./read-items.js";
import { googleFailureClass } from "./call-log.js";

/**
 * What an approval needs of the read Google asks about: a turn's call, or the owner's message-body display route
 * (#5278), which has no turn, offers no card and so answers only with the chat's session grant. `write`: the turn's
 * write surface, whose `standing` and `hold` name a transient hold a plain read's approval waits out (#6061).
 */
export type GoogleReadApprovalTurn = Pick<
  GoogleToolsTurn,
  | "turnId"
  | "sourceToolUseId"
  | "signal"
  | "principalId"
  | "sessionId"
  | "posture"
  | "policy"
  | "policyHash"
  | "requestPermission"
  | "cardAnswerWithheld"
  | "isCurrent"
  | "toolName"
  | "write"
>;

/** Bound when the Calendar call starts. Resolve the saved display fields only when raising its card. */
export interface CalendarReadApproval {
  sessionId: string | null;
  current(): boolean;
  connection?: { identity: string; generation: string | symbol };
  item?: () => GoogleReadApproval["item"] | null;
}

/**
 * `undo`: the owner's Undo click approved a precondition read of that undo's own target, or a draft update's undo's
 * read-back of its own draft (#4217, #5599, `answerUndoRead` in `./undo.ts`). `thread`: a thread page's message read
 * of a message its call's own listing returned (#6038, {@link GoogleThreadReads}).
 */
export interface GoogleReadApprovalAudit {
  tool: string;
  answeredBy: "card" | "grant" | "search" | "thread" | "write" | "undo" | "none";
  choice: string | null;
  reason: string | null;
  /**
   * The answer `answeredBy` chose never left (#5576): its request was refused at its last check, or failed
   * before it. `choice` is then null, as nothing was sent, and `reason` says why.
   */
  withheld?: true;
  /**
   * The card a withheld `card` answer marked (#5604 item 67): its `toolUseId`, as its `tool_resolution` names it, set
   * as the card is told. A session resume replays the mark from it once the host's memory of the card is gone. Absent
   * for every other answer, and for one the disconnect fence took, whose card is told nothing (#5604 item 15).
   */
  toolUseId?: string;
}

/**
 * An allowing answer chosen for a read, waiting for the request that carries
 * it (#5576, #5612 item 15). Each callback is the approval's own and never
 * changes whether the request leaves, except `check`.
 */
interface GoogleReadAnswerPending {
  /**
   * The answer's final admission: the turn's authority as it stands now, read
   * synchronously after every wait of its request, its token included, just
   * before it leaves. Null lets it go; an error withholds it.
   */
  check(): GoogleError | null;
  /** The request carrying the answer left: the answer is recorded as sent. */
  sent(): void;
  /**
   * The request carrying the answer did not leave, for `cause`: the answer is recorded withheld, on its stored item
   * too. `fenced`: the disconnect fence took the read's own call (#5604 item 15), so its item is marked but not sent
   * again; the purge is emptying the chat's store or deleting the chat.
   */
  withhold(cause: GoogleError, fenced?: boolean): void;
}

/**
 * One read's requests as the host's client sends them (#5576). An allowing
 * answer the host chose for the read waits here for the request that carries
 * it: the answer went once that request passed its last check, the answer's
 * own final admission included (#5612 item 15), and was withheld if that
 * check refused it or the read ended before the request reached it (the call
 * was cancelled, or its token failed). A read sends its requests one at a
 * time, so the first request to reach its check after an answer is the one
 * that carries it.
 */
export interface GoogleReadContinuation {
  /** An allowing answer was chosen for the read: it is recorded as its request leaves, or withheld. */
  served(answer: GoogleReadAnswerPending): void;
  /**
   * A request of the read reached its last check, with the read's own refusal or null. A waiting answer's final
   * admission runs here when the read's own check passed. The refusal that stops the request, or null: it leaves.
   */
  request(refusal: GoogleError | null): GoogleError | null;
  /** The read ended with `cause`: an answer still waiting never left, and one chosen after this never will. */
  ended(cause: GoogleError): void;
  /**
   * The approval itself refused the waiting answer before its request was built (#5604 item 55): the answer was
   * accepted, then a check after it failed. It never leaves and is withheld with `cause`, as one its request never
   * carried is.
   */
  refused(cause: GoogleError): void;
}

/** An answer whose final admission could not be read: withheld, never sent. */
const ANSWER_UNCHECKED: GoogleError = {
  code: "approval_denied",
  reason: "state_unavailable",
  message:
    "The host could not check this read's approval before its answer left, so it was not sent.",
};

export function googleReadContinuation(): GoogleReadContinuation {
  let waiting: GoogleReadAnswerPending | null = null;
  let over: GoogleError | null = null;
  const settle = (cause: GoogleError | null) => {
    const answer = waiting;
    waiting = null;
    if (!answer) return;
    try {
      if (cause) answer.withhold(cause);
      else answer.sent();
    } catch {
      /* The record is the approval's own; the request's fate is already decided. */
    }
  };
  return {
    served(answer) {
      waiting = answer;
      if (over) settle(over);
    },
    request(refusal) {
      let stop = refusal;
      if (!stop && waiting) {
        try {
          stop = waiting.check();
        } catch {
          stop = ANSWER_UNCHECKED;
        }
      }
      settle(stop);
      return stop;
    },
    ended(cause) {
      over ??= cause;
      settle(cause);
    },
    refused(cause) {
      settle(cause);
    },
  };
}

/**
 * A read's chosen answer whose turn, policy, chat or grant moved while its request waited, its token included
 * (#5612 item 15), or whose connection did (#5612 item 45): withheld at the answer's final admission, never sent.
 */
const ANSWER_STALE: GoogleError = {
  code: "approval_denied",
  reason: "stale_authority",
  message:
    "This read's approval no longer held when its answer was about to leave, so it was not sent.",
};

/** A cause as the record and the audit carry it: the host's reason token, or its code when the reason is not one. */
const withheldReason = (cause: GoogleError) =>
  cause.reason !== null && /^[a-z0-9_]{1,64}$/.test(cause.reason) ? cause.reason : cause.code;

/**
 * Why the approval refused an answer it had accepted, before its request was built (#5604 item 55): the host's own
 * reason token, as a decline names it.
 */
const refusedAs = (reason: string): GoogleError => ({
  code: "approval_denied",
  reason,
  message: "This read's answer was refused before its request was built, so it was not sent.",
});

/** An allowing answer the approval holds from the moment it is accepted until its request carries it (#5604 item 55). */
interface GoogleReadAnswerHeld {
  /** Handed to its request. With no continuation nothing reports that request, so it is recorded sent now. */
  go(): void;
  /** Refused before its request was built: withheld with `cause`, never sent. Always null, the approval's answer. */
  refuse(cause: GoogleError): null;
}

/**
 * One Gmail write call's own reads (#5517): the host keeps it with the call,
 * and the write engine moves it through the call's phases. Google may ask
 * approval for each read a write makes. The first preparation's reads are
 * answered as any read is, on the owner's card or under a session grant. The
 * host then answers Allow once for the write, without a card:
 *
 * - in the re-preparation after the card, and in a first preparation a
 *   transient hold stopped and the engine runs again (#6043), a read that
 *   repeats one the first preparation had answered Allow once: the same
 *   operation, tool and arguments, under the same credential;
 * - after dispatch, the read-back of a draft this call's own write created or
 *   updated under the same credential, whose content the call's card or
 *   admission covered.
 *
 * Nothing else: a read of anything the first preparation did not read, a read
 * from another call, a read under another credential, and a read once the
 * call settled go to the owner.
 *
 * Every read the call's preparations send, and every approval answer that
 * completes one, first passes the engine's fact-free check (`beforeRead`,
 * #5519): {@link admitGoogleWriteRead}; and again at the request boundary,
 * after every transport wait (`atRequest`, #5563): {@link admitGoogleWriteRequest}.
 */
export interface GoogleWriteReads {
  phase: "prepare" | "reprepare" | "execute" | "settled";
  /** The credential the call's first read approval was asked under. */
  credential: string | null;
  /**
   * The reads the first preparation had answered Allow once ({@link writeReadKey}), the owner's card answers included
   * from the moment the host accepts them, so one a hold kept from leaving is not asked again either (#6043).
   */
  readonly answered: Set<string>;
  /** The drafts this call's own write created or updated, by id, each with the credential ({@link googleCredentialKey}) that wrote it. */
  readonly written: Map<string, string>;
  /**
   * The write engine's check before each read its preparations send: live
   * authority, then what refuses the call whatever its pre-reads find, on the
   * turn's policy, posture and routing as they read now. Null lets the read go.
   */
  beforeRead?: () => Promise<GoogleError | null>;
  /**
   * The same check at the request boundary (#5563), synchronously: every part
   * of `beforeRead` the engine can read without waiting, as it reads now, and
   * routing as `beforeRead` last admitted it unless the turn's synchronous
   * reading of it has moved since. Null lets the request go.
   */
  atRequest?: () => GoogleError | null;
  /**
   * Why the call's turn may not act now, as the engine classes it (#6027, #6043), read synchronously wherever the
   * approval declines or withholds one of the preparation's reads: {@link GOOGLE_WRITE_READ_HELD} for a transient hold,
   * which the engine waits out before it prepares again, or the engine's own refusal for anything else (a turn that
   * ended, lost authority, recording unavailable, a policy change, a principal not the owner). Null when the engine
   * names no cause.
   */
  liveness?: () => GoogleError | null;
  /** The check's first refusal: every later read of the call's preparations refuses with it. */
  stopped: GoogleError | null;
}
export const googleWriteReads = (): GoogleWriteReads => ({
  phase: "prepare",
  credential: null,
  answered: new Set(),
  written: new Map(),
  stopped: null,
});

/**
 * A write's preparation read stopped only because a transient hold stops its turn (#6043): the write engine's public
 * reading of a hold for the call's reads, so what the read records (its audit entry's `reason`, a withheld answer's mark)
 * says `held`. The engine waits the hold out and prepares again; the engine's own reason for a hold never leaves it.
 */
export const GOOGLE_WRITE_READ_HELD: GoogleError = {
  code: "unavailable",
  reason: "held",
  message:
    "The brain was busy recording changes, so this read waits and is asked again once that ends.",
};

/**
 * A plain read (`brain_google_gmail_read` or `brain_google_gmail_search`) whose Google approval met a transient hold on
 * its turn that it could not wait out (#6061): one that outlasted the call's bound, or one met where the read cannot
 * wait, as its answer's request leaves. The write engine's `brain_busy`, said of a read: the brain's own state was busy,
 * and the read may simply be made again. The approval ends the read with it, never as Google's denial (`approve`,
 * #6074, #6110), also while a label is hidden, and the host answers it.
 */
export const GOOGLE_READ_HELD: GoogleError = {
  code: "unavailable",
  reason: "brain_busy",
  message:
    "The brain was busy recording changes, so this read did not run. You may call again once.",
};

/**
 * Whether a plain read's approvals declined or withheld one of its answers for a hold it could not wait out (#6061),
 * other than a label list's (`list_labels`) the read did not make as its own (`labelsOwn`: a read of the label list,
 * `gmail.labels.list`). A read survives a label list it reads on the side that fails, a hold included, and answers
 * without label names (#6121), so that hold says nothing about how the rest of the read ended: an owner who denied the
 * read's own card is answered as a denial, never as `brain_busy`.
 */
export const googleReadHeld = (
  audit: readonly GoogleReadApprovalAudit[],
  labelsOwn = false,
): boolean =>
  audit.some(
    (entry) =>
      entry.reason === GOOGLE_READ_HELD.reason && (labelsOwn || entry.tool !== "list_labels"),
  );

/** A read the write engine could not check: refused, never sent. */
const READ_UNCHECKED: GoogleError = {
  code: "unavailable",
  reason: "state_unavailable",
  message:
    "The host could not check this change before its next request to Google, so it stopped there.",
};
/** A read whose preparation ended before its request: refused, never sent. */
const PREPARATION_CLOSED: GoogleError = {
  code: "policy_denied",
  reason: "admission_closed",
  message: "This read's preparation ended before its request to Google, so it was not sent.",
};

/** Whether a phase is one of a write call's preparations. */
const preparing = (phase: GoogleWriteReads["phase"] | undefined) =>
  phase === "prepare" || phase === "reprepare";

/**
 * Whether a write call's preparation may send its next read, or answer
 * Google's approval of one (#5519): null lets it go. Outside a preparation
 * (no write call, or its execution and after) nothing is checked here: the
 * engine's final admission gates a dispatch. A preparation whose engine set
 * no check refuses, as does one whose check failed; the first refusal stops
 * every later read of the call.
 */
export async function admitGoogleWriteRead(
  write: GoogleWriteReads | undefined,
): Promise<GoogleError | null> {
  if (!write || !preparing(write.phase)) return null;
  if (!write.stopped) {
    const started = write.phase;
    let refusal: GoogleError | null;
    try {
      refusal = write.beforeRead ? await write.beforeRead() : READ_UNCHECKED;
    } catch {
      refusal = READ_UNCHECKED;
    }
    // A check that answers after its preparation ended belongs to a read no one awaited:
    // that read is refused alone, and its answer never stops the call (#5563).
    if (write.phase !== started) return PREPARATION_CLOSED;
    if (refusal) write.stopped ??= refusal;
  }
  return write.stopped;
}

/**
 * The same check, synchronously, at the request boundary (#5563): the host's
 * client asks it immediately before a preparation's read request leaves (and
 * an approval answer other than a denial), after catalog discovery, the
 * account's semaphore and the token, so a change during those waits stops
 * that request. Null lets it go. Scoped and failing closed as
 * {@link admitGoogleWriteRead}, whose first refusal it shares.
 *
 * `started`: the phase the read began in. A read a preparation began goes
 * only while that preparation is still open, so one its factory did not
 * await is refused at its request once the call has moved on. That refusal
 * is the stray read's own: it does not stop the call's later reads.
 */
export function admitGoogleWriteRequest(
  write: GoogleWriteReads | undefined,
  started?: GoogleWriteReads["phase"],
): GoogleError | null {
  if (!write) return null;
  if (preparing(started) && started !== write.phase) return PREPARATION_CLOSED;
  if (!preparing(write.phase)) return null;
  if (!write.stopped) {
    let refusal: GoogleError | null;
    try {
      refusal = write.atRequest ? write.atRequest() : READ_UNCHECKED;
    } catch {
      refusal = READ_UNCHECKED;
    }
    if (refusal) write.stopped ??= refusal;
  }
  return write.stopped;
}

/**
 * The connection a status's home holds now: the generation its marker names (`readGoogleGeneration`), which a
 * completed connect publishes last, so every reconnect moves it (#5612 item 45). Null when it cannot be read or the
 * status names no home: an answer chosen then is bound to nothing and never leaves.
 */
function connectionGeneration(status: Pick<GoogleAvailabilityStatus, "home">): string | null {
  try {
    const home = status.home?.path;
    return home ? readGoogleGeneration(home) : null;
  } catch {
    return null;
  }
}

/** The identity the host bound to an MCP client and its Calendar handles. */
export function googleConnectionIdentity(status: GoogleAvailabilityStatus): string {
  return JSON.stringify([
    status.home.path,
    status.account?.email,
    status.account?.subject,
    status.connectedAt,
  ]);
}

/** A credential grant's identity: a reconnection, even to the same email, is another one. Null when none is available. */
export function googleCredentialKey(
  status: Pick<GoogleAvailabilityStatus, "state" | "account" | "connectedAt">,
): string | null {
  if (status.state !== "available" || !status.account) return null;
  return JSON.stringify([
    status.account.subject,
    status.account.email.toLowerCase(),
    status.connectedAt,
  ]);
}

/** A read's identity for repeating it: its operation, tool and every argument, key order aside. */
function writeReadKey(request: McpApproval): string {
  const args = Object.fromEntries(
    Object.entries(request.arguments).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  return JSON.stringify([request.operation, request.tool, args]);
}

/**
 * Whether this call's own write answers the read (#5517), under the credential
 * the read is asked under: a repeat under the credential the call's first
 * approval was asked under, a draft's read-back under the one that wrote it. A
 * repeat is answered in the re-preparation after the card, and in a first
 * preparation that a transient hold stopped and the engine runs again (#6043):
 * an answer the owner already gave within the call is never asked again.
 */
function answeredByWrite(
  write: GoogleWriteReads | undefined,
  request: McpApproval,
  credential: string,
): boolean {
  if (!write) return false;
  if (preparing(write.phase))
    return write.credential === credential && write.answered.has(writeReadKey(request));
  if (write.phase !== "execute") return false;
  const draftId = request.arguments.draftId;
  return (
    request.operation === "gmail.draft.get" &&
    request.tool === "get_draft" &&
    typeof draftId === "string" &&
    write.written.get(draftId) === credential
  );
}

/**
 * One thread read call's own listing (#6038): the host keeps it with the call and closes it once the call settles.
 * A thread read lists its thread (`get_thread`, `MINIMAL`), then reads its page's messages one at a time
 * (`get_message`), and Google asks approval for each of those reads. The listing's answer, the owner's card, a session
 * grant or Google's own Always, answers the page's reads of the messages it returned, in the same call
 * ({@link answeredByThread}). Only a listing that returned is kept: Google returns one only once it is approved, so a
 * declined, refused or withheld listing lists nothing, and every read after it still asks.
 */
export interface GoogleThreadReads {
  /** The ids of the messages the call's listing returned. */
  readonly listed: Set<string>;
  /** False once the call settled: nothing is added, and nothing is answered. */
  open: boolean;
}
export const googleThreadReads = (): GoogleThreadReads => ({ listed: new Set(), open: true });

/**
 * A read of the call returned (#6038): a thread listing's messages join the call's listed ids. A listing is a
 * `gmail.thread.get` the call asks for itself; one another call owns (a search's hit read, `owner` `gmail.search`) is
 * not, and an answer that did not return carries no ids.
 */
export function noteThreadListing(
  reads: GoogleThreadReads | undefined,
  operation: string,
  owner: string | undefined,
  answer: { ok: true; value: unknown } | { ok: false },
): void {
  if (!reads?.open || !answer.ok || operation !== "gmail.thread.get" || owner !== undefined) return;
  const messages = (answer.value as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return;
  for (const message of messages) {
    const id = (message as { id?: unknown } | null)?.id;
    if (typeof id === "string") reads.listed.add(id);
  }
}

/** The call settled (#6038): its listing answers no read after it. */
export function settleThreadReads(reads: GoogleThreadReads | undefined): void {
  if (!reads) return;
  reads.open = false;
  reads.listed.clear();
}

/**
 * The thread rule (#6038), as the search rule matches a search's hit read: a thread page's message read (`get_message`
 * as `gmail.message.get`, owned by `gmail.thread.get`) of a message its call's own listing returned. The owner names
 * the call from the host's own read, never from model input.
 */
function answeredByThread(thread: GoogleThreadReads | undefined, request: McpApproval): boolean {
  const messageId = request.arguments.messageId;
  return (
    !!thread?.open &&
    request.owner === "gmail.thread.get" &&
    request.operation === "gmail.message.get" &&
    request.tool === "get_message" &&
    typeof messageId === "string" &&
    thread.listed.has(messageId)
  );
}
export interface GoogleReadApprovalStorage {
  store: GoogleReadGrants;
  brainId: string;
  hostEpoch: string;
  policyHash(): string;
  /** Called after the session-only record commits. Never send this through a model bridge. */
  calendarAnswered?(
    answer: import("@schlessera/brain-ui-sdk/tool-contracts").GoogleCalendarAnswered,
  ): void;
  answered(answer: GoogleReadAnswered): void;
}

function cut(value: string, limit: number): string {
  let end = Math.min(value.length, limit);
  if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1] ?? "")) end--;
  return value.slice(0, end);
}

/** No page token, endpoint or arbitrary Google-provided field crosses this projection. */
function payload(request: McpApproval, sessionGrant: boolean): GoogleReadApproval | null {
  if (
    request.choices.length === 0 ||
    request.choices.length > LIMITS.choices ||
    request.choices.some((choice) => choice.length === 0 || choice.length > LIMITS.choiceChars)
  )
    return null;
  const args: GoogleReadApproval["arguments"] = {};
  let argumentsTruncated = false;
  for (const key of [
    "query",
    "calendarId",
    "eventId",
    "threadId",
    "messageId",
    "draftId",
    "messageFormat",
  ] as const) {
    const value = request.arguments[key];
    if (typeof value !== "string") continue;
    const shown = cut(
      value,
      key === "query"
        ? LIMITS.queryChars
        : key === "messageFormat"
          ? LIMITS.formatChars
          : LIMITS.idChars,
    );
    args[key] = shown;
    argumentsTruncated ||= shown.length < value.length;
  }
  if (typeof request.arguments.pageSize === "number") args.pageSize = request.arguments.pageSize;
  for (const key of ["startTime", "endTime"] as const) {
    const value = request.arguments[key];
    if (typeof value === "string") args[key] = value;
  }
  if (typeof request.arguments.durationMinutes === "number")
    args.durationMinutes = request.arguments.durationMinutes;
  if (Array.isArray(request.arguments.attendeeEmails))
    args.attendeeEmails = request.arguments.attendeeEmails;
  const message =
    request.message === undefined ? undefined : cut(request.message, LIMITS.messageChars);
  const question =
    request.question === undefined ? undefined : cut(request.question, LIMITS.questionChars);
  const labels = request.labels?.map((value) => cut(value, LIMITS.labelChars));
  const parsed = GOOGLE_READ_APPROVAL_SCHEMA.safeParse({
    request: "read",
    operation: request.operation,
    ...(request.owner === "calendar.freebusy" ? { grantOperation: request.owner } : {}),
    tool: request.tool,
    arguments: args,
    ...(argumentsTruncated ? { argumentsTruncated: true } : {}),
    choices: [...request.choices],
    ...(message === undefined
      ? {}
      : { message, ...(message !== request.message ? { messageTruncated: true } : {}) }),
    ...(question === undefined
      ? {}
      : { question, ...(question !== request.question ? { questionTruncated: true } : {}) }),
    ...(labels === undefined
      ? {}
      : {
          labels,
          ...(labels.some((label, i) => label !== request.labels![i])
            ? { labelsTruncated: labels.map((label, i) => label !== request.labels![i]) }
            : {}),
        }),
    sessionGrant,
  });
  return parsed.success ? parsed.data : null;
}

export function createGoogleReadApprovals(options: {
  credential: Pick<GoogleCredential, "status">;
  principal(id: string): GooglePrincipalKind;
  storage?: GoogleReadApprovalStorage;
  now(): number;
  /** Where a voided grant's cause is recorded. A failing report changes nothing. */
  report?: (message: string) => void;
  /** Chats whose record of their results has a gap still held in memory (#5268 review F1). */
  itemGaps?: Pick<GoogleItemGaps, "held" | "retry">;
}) {
  const storage = options.storage;
  /** One hold bound per call (#6061), from the first hold its approvals wait out: keyed by the call's own audit. */
  const holdBounds = new WeakMap<GoogleReadApprovalAudit[], { deadline?: number }>();
  const report = (message: string) => {
    try {
      options.report?.(message);
    } catch {
      /* Dropped. */
    }
  };
  const current = (turn: GoogleReadApprovalTurn, signal?: AbortSignal): boolean => {
    try {
      return (
        !signal?.aborted &&
        !turn.signal?.aborted &&
        turn.isCurrent?.() === true &&
        options.principal(turn.principalId) === "owner"
      );
    } catch {
      return false;
    }
  };

  /** Reconcile even calls the policy will refuse: lost authority must not resurrect later. */
  async function context(
    turn: Pick<GoogleToolsTurn, "sessionId" | "principalId" | "policy" | "policyHash">,
  ): Promise<GoogleReadGrantContext | null> {
    if (!storage) return null;
    const account = turn.policy()?.account;
    const hash = storage.policyHash();
    // A turn whose policy names no account says nothing about the credential, so it voids no grant.
    if (!account || !hash) return null;
    const status = await options.credential.status(account);
    // Disconnect, revocation or another account: every read grant of this brain is void. The store hides them
    // before the delete, so they stay void when it fails, and its next reconcile tries the delete again (#5450).
    if (status.state !== "available" || !googleAccountsMatch(account, status.account?.email)) {
      await storage.store.invalidate(storage.brainId);
      report(
        `Google read grants voided: ${status.state !== "available" ? `the credential is unavailable (${status.reason})` : "the credential belongs to another account"}.`,
      );
      return null;
    }
    const sessionId = turn.sessionId();
    if (!sessionId) return null;
    // Reconnection to the same email is a different credential grant. No resurrection.
    const accountIdentity = createHash("sha256").update(googleCredentialKey(status)!).digest("hex");
    const c: GoogleReadGrantContext = {
      sessionId,
      principalId: turn.principalId,
      brainId: storage.brainId,
      accountIdentity,
      hostEpoch: storage.hostEpoch,
      policyHash: hash,
      now: options.now(),
      authorized: options.principal(turn.principalId) === "owner",
    };
    await storage.store.reconcile(c);
    return c.authorized && turn.policyHash?.() === hash ? c : null;
  }

  /**
   * The mail a thread or message read is for (#5268): the names this chat's
   * own successful results gave the id the read names. `not_returned`: the
   * chat's saved record has no entry for the id, and the chat has no gap,
   * saved or held in memory. `unavailable`: there is such a gap, or the record
   * cannot be read (review F1). Undefined when the host keeps no record or
   * the turn has no chat. Nothing is fetched to name it, and nothing is
   * awaited before the card.
   *
   * Residual (round 4): when the host can save neither a result's names nor
   * its gap marker, it holds the gap in memory and retries on the chat's next
   * call or card. A restart before that retry loses the gap, and a later card
   * may say `not_returned` for mail that result returned. The card then names
   * nothing and says so; it never names the wrong mail.
   */
  function itemFor(request: McpApproval, turn: GoogleReadApprovalTurn): GoogleReadApproval["item"] {
    const kind =
      request.operation === "gmail.thread.get"
        ? "thread"
        : request.operation === "gmail.message.get"
          ? "message"
          : null;
    const id = kind && request.arguments[kind === "thread" ? "threadId" : "messageId"];
    if (!storage || !kind || typeof id !== "string") return undefined;
    let sessionId: string | null = null;
    try {
      sessionId = turn.sessionId();
    } catch {
      /* Unbound. */
    }
    if (!sessionId) return undefined;
    const held = options.itemGaps?.held(sessionId) === true;
    if (held) void options.itemGaps!.retry(sessionId);
    try {
      const item = storage.store.item(sessionId, kind, id);
      return !item.known && held ? { known: false, reason: "unavailable" } : item;
    } catch (error) {
      report(
        `Google read card in chat ${sessionId} cannot name its mail: the chat's record of its results could not be read (${googleFailureClass(error)}).`,
      );
      return { known: false, reason: "unavailable" };
    }
  }

  /**
   * `write`: the call's own reads when the call is a write (#5517). `continuation`: the read's requests (#5576), told of
   * each allowing answer, so one whose request never leaves is recorded withheld. `thread`: the call's own thread
   * listing when the call is a thread read (#6038).
   *
   * A plain read's approval declined for a hold it could not wait out answers that hold itself,
   * {@link GOOGLE_READ_HELD}: the client ends the read, and the call it belongs to, with it, never as Google's denial.
   * A read of another call (`request.owner`: a search's hit read, a thread page's message read, #6074) so fails its
   * search rather than leaving the hit out, and a thread page is never hidden as a miss; a read's own approval, its
   * label pre-read's included, answers `brain_busy` while a label is hidden too, never `not_found` (#6110). A hold
   * does not depend on the target, so it says nothing about a hidden one.
   */
  async function approve(
    request: McpApproval,
    turn: GoogleReadApprovalTurn | undefined,
    audit: GoogleReadApprovalAudit[],
    signal: AbortSignal,
    write?: GoogleWriteReads,
    continuation?: GoogleReadContinuation,
    thread?: GoogleThreadReads,
    calendarRead?: CalendarReadApproval,
  ): Promise<string | null | GoogleError> {
    const entry: GoogleReadApprovalAudit = {
      tool: request.tool,
      answeredBy: "none",
      choice: null,
      reason: null,
    };
    audit.push(entry);
    const answer = await decide(
      request,
      turn,
      entry,
      audit,
      signal,
      write,
      continuation,
      thread,
      calendarRead,
    );
    return answer === null && !write && entry.reason === GOOGLE_READ_HELD.reason
      ? { ...GOOGLE_READ_HELD }
      : answer;
  }

  /** {@link approve}'s decision for its audit `entry`: the answer to send, or null to decline. */
  async function decide(
    request: McpApproval,
    turn: GoogleReadApprovalTurn | undefined,
    entry: GoogleReadApprovalAudit,
    audit: GoogleReadApprovalAudit[],
    signal: AbortSignal,
    write?: GoogleWriteReads,
    continuation?: GoogleReadContinuation,
    thread?: GoogleThreadReads,
    calendarRead?: CalendarReadApproval,
  ): Promise<string | null> {
    /**
     * The write engine's reading of why its turn may not act now (#6027, #6043), wherever the approval declines or
     * withholds one of a write's preparation reads: kept as the preparation's stop, as the read's own check would have
     * stopped it, so the engine waits a transient hold out and prepares again, and refuses with its own code and reason
     * for anything else (an ended turn, lost authority, recording unavailable, a policy change, a principal not the
     * owner), never as Google's denial of the read. A preparation already stopped keeps its first refusal.
     */
    const engineStop = (): GoogleError | null => {
      if (!write || !preparing(write.phase) || write.stopped) return null;
      try {
        return (write.stopped = write.liveness?.() ?? null);
      } catch {
        // Unclassified: the read is declined as before.
        return null;
      }
    };
    /**
     * Whether the last liveness check below failed only because a transient hold stops the turn (#6043, #6061): its
     * decline or withheld answer then records the hold, never a reason that reads as lost authority. A write's
     * preparation read records `held`, which the engine waits out; a plain read records `brain_busy`
     * ({@link GOOGLE_READ_HELD}), and the host answers that.
     */
    let onHold = false;
    const heldAs = write ? GOOGLE_WRITE_READ_HELD : GOOGLE_READ_HELD;
    const decline = (reason: string) => {
      engineStop();
      entry.reason = onHold ? heldAs.reason : reason;
      return null;
    };
    /** The chosen answer never left (#5576): the audit says nothing was sent, and why. */
    const unsent = (cause: GoogleError) => {
      entry.choice = null;
      entry.reason = withheldReason(cause);
      entry.withheld = true;
    };
    /**
     * The turn's liveness, at every check below that declines for it (#6027): a write's preparation read declined for
     * it stops that preparation with the engine's reading of why (`engineStop`). The read is declined for the same
     * reason as before, or as held when a hold alone is why (#6043).
     */
    const live = (asked: GoogleReadApprovalTurn): boolean => {
      onHold = false;
      if (calendarRead && !calendarRead.current()) return false;
      if (current(asked, signal)) return true;
      onHold = engineStop() === GOOGLE_WRITE_READ_HELD || plainHeld(asked);
      return false;
    };
    /**
     * Whether a plain read's turn is held (#6061): a journal observation, a scope pause or a sibling's pending evidence
     * write stops it while its authority stands, as its write surface names it (`standing`). A write's own reads never
     * are here: the engine waits those out (`engineStop`).
     */
    const plainHeld = (asked: GoogleReadApprovalTurn): boolean => {
      if (write) return false;
      try {
        return asked.write?.standing?.() === "held" && asked.write.hold?.active() === true;
      } catch {
        return false;
      }
    };
    /**
     * A plain read's hold waited out where the approval can wait (#6061), as a write waits out its own (`retryHeld`,
     * `../brain/authority-hold.ts`): rechecked until it clears, within one bound per call from the first hold the
     * call's approvals meet (`hold.waitMs`), and ended with the read. True once it cleared in time; false when no hold
     * alone failed the last check, past the bound, or once the read ended.
     */
    const heldOut = async (): Promise<boolean> => {
      const hold = turn?.write?.hold;
      if (!onHold || write || !hold) return false;
      let bound = holdBounds.get(audit);
      if (!bound) holdBounds.set(audit, (bound = {}));
      bound.deadline ??= Date.now() + hold.waitMs;
      const ended = turn?.signal ? AbortSignal.any([signal, turn.signal]) : signal;
      return waitForAuthority(hold, ended, bound.deadline);
    };
    /** `check`, with a plain read's hold waited out each time a hold alone fails it (#6061). */
    const settled = async (check: () => boolean | Promise<boolean>): Promise<boolean> => {
      for (;;) {
        onHold = false;
        if (await check()) return true;
        if (!(await heldOut())) return false;
      }
    };
    if (!turn) return decline("no_card");
    if (!(await settled(() => live(turn)))) return decline("no_card");
    const approval = payload(request, false);
    if (!approval) return decline("invalid_payload");
    // The call the request belongs to (#6012 review F1): a thread page's message read is its thread read's, a
    // search's hit read its search's (#6039). What answers that call (its session grant, its search, its own
    // listing, #6038) answers the request, and the card names the call it raises for; the card's words, its item and
    // the answered record name `request.operation`, what Google applies the answer to.
    const owner = GOOGLE_READ_APPROVAL_SCHEMA.shape.operation.safeParse(
      request.owner ?? approval.operation,
    );
    if (!owner.success) return decline("invalid_payload");
    const belongsTo = owner.data;
    // The owner's allowing card answer, held from the moment the host accepts it (#5604 item 55): an exit after that
    // which does not send it refuses it through `held`, so it is withheld rather than declined.
    let held: GoogleReadAnswerHeld | null = null;
    try {
      const before = await options.credential.status(turn.policy()?.account ?? undefined);
      if (
        before.state !== "available" ||
        !googleAccountsMatch(turn.policy()?.account, before.account?.email)
      )
        return decline("credential_unavailable");
      // The connection the answer is chosen under, read with nothing awaited after the status (#5612 item 45).
      const generation = connectionGeneration(before);
      // A reconnect while Google was deciding whether to ask must not give the new
      // connection an old event's card, or let its grant answer the earlier request.
      if (
        calendarRead &&
        (calendarRead.connection?.identity !== googleConnectionIdentity(before) ||
          calendarRead.connection.generation !== generation)
      )
        return decline("credential_changed");
      // A reconnection, even to the same email, is another credential.
      const credential = googleCredentialKey(before)!;
      if (write) write.credential ??= credential;
      // Only a grant and an answered record need this context; without it the owner's card
      // is still raised, without the session choice.
      let c: GoogleReadGrantContext | null = null;
      let grantsUnknown = false;
      try {
        c = await context(turn);
      } catch {
        grantsUnknown = true;
        report("Google read grant storage failed; this read offers no session grant.");
      }
      if (!(await settled(() => live(turn)))) return decline("stale_authority");
      if (
        calendarRead &&
        c &&
        (c.sessionId !== calendarRead.sessionId ||
          c.accountIdentity !== createHash("sha256").update(credential).digest("hex"))
      )
        return decline("stale_authority");
      // The host's current policy is compared even without a grant context: a card raised
      // for a turn whose policy was already edited still refuses a further edit while it waits.
      const hostHash = () => storage?.policyHash() ?? null;
      const baseline = {
        policyHash: turn.policyHash?.() ?? null,
        hostHash: hostHash(),
        sessionId: turn.sessionId(),
      };
      let grantExpiresAt: number | undefined,
        grantGeneration: number | undefined,
        byWrite = false,
        byThread = false;
      // Re-checked after every wait: the turn's authority, policy and chat, a grant's own policy and lifetime, and a write's phase.
      // A reserved grant also holds only while no host has seen the brain's policy change since (#5604 item 47), read
      // synchronously, so at the final admission nothing is awaited between that read and the request; a count that
      // cannot be read throws, and the answer is withheld.
      const stable = () => {
        // Only its own liveness check says whether a hold alone is why it fails (#6043).
        onHold = false;
        return (
          (grantExpiresAt === undefined || options.now() < grantExpiresAt) &&
          (grantGeneration === undefined ||
            (!!storage && !!c && storage.store.policyGeneration(c.brainId) === grantGeneration)) &&
          (!calendarRead || connectionGeneration(before) === generation) &&
          (!byWrite || answeredByWrite(write, request, credential)) &&
          (!byThread || answeredByThread(thread, request)) &&
          live(turn) &&
          (turn.policyHash?.() ?? null) === baseline.policyHash &&
          hostHash() === baseline.hostHash &&
          turn.sessionId() === baseline.sessionId &&
          (!c ||
            (!!storage &&
              storage.policyHash() === c.policyHash &&
              turn.policyHash?.() === c.policyHash &&
              turn.sessionId() === c.sessionId))
        );
      };
      /**
       * A chosen answer, pending from here until its request leaves (#5604 item 55). It is recorded in the audit as
       * that request leaves, after its final admission: `stable()` as it reads then (#5612 item 15). It is withheld,
       * through the read's continuation, when that request never leaves, or when the approval refuses it before the
       * request is built (`refuse`), so both reach the same withholding: the audit, `withheld`, and the fence's
       * suppression the continuation applies. Without a continuation nothing reports the request: `go` records the
       * answer sent and `refuse` withholds it here. `withheld` adds what else a withheld answer records, told whether
       * the fence took the read's call.
       */
      const pending = (
        kind: GoogleReadApprovalAudit["answeredBy"],
        choice: string,
        withheld?: (cause: GoogleError, fenced: boolean) => void,
      ): GoogleReadAnswerHeld => {
        const sent = () => {
          entry.answeredBy = kind;
          entry.choice = choice;
          entry.reason = null;
        };
        const withhold = (cause: GoogleError, fenced?: boolean) => {
          entry.answeredBy = kind;
          unsent(cause);
          withheld?.(cause, fenced === true);
        };
        continuation?.served({
          // After the token wait: a reconnect meanwhile gave the request a token from another connection (#5612 item 45).
          // Withheld as held when a hold alone stops it (#6043).
          check: () =>
            stable() && generation !== null && connectionGeneration(before) === generation
              ? null
              : onHold
                ? heldAs
                : ANSWER_STALE,
          sent,
          withhold,
        });
        return {
          go: () => {
            if (!continuation) sent();
          },
          refuse: (cause) => {
            engineStop();
            if (continuation) continuation.refused(cause);
            else
              try {
                withhold(cause);
              } catch {
                /* The audit is marked before anything else is told. */
              }
            return null;
          },
        };
      };
      const credentialsCurrent = async () => {
        const after = await options.credential.status(turn.policy()?.account ?? undefined);
        if (
          after.state === "available" &&
          (!calendarRead ||
            googleConnectionIdentity(after) === calendarRead.connection?.identity) &&
          googleAccountsMatch(turn.policy()?.account, after.account?.email) &&
          JSON.stringify([after.account, after.connectedAt]) ===
            JSON.stringify([before.account, before.connectedAt])
        )
          return stable();
        if (storage) await storage.store.invalidate(storage.brainId);
        return false;
      };
      let answeredBy: GoogleReadAnswered["answeredBy"] | undefined;
      if (approval.choices.includes("ALLOW_ONCE")) {
        // The search rule: a search's own hit read, which asks as the thread read Google applies the answer to and
        // names the search it belongs to (#6039), is answered by that search, which already ran. Its answered record
        // names the thread read.
        if (
          request.owner === "gmail.search" &&
          request.operation === "gmail.thread.get" &&
          request.tool === "get_thread"
        )
          answeredBy = { kind: "search" };
        // The thread rule (#6038): a thread page's message read of a message its call's own listing returned is
        // answered by that listing, which the owner approved. Its answered record names the message read. Only where
        // the answer can be recorded: otherwise the read goes to the owner's card, as before.
        else if (storage && c && answeredByThread(thread, request)) {
          answeredBy = { kind: "thread" };
          byThread = true;
        }
        // Only where the answer can be recorded: otherwise the read goes to the owner's card, as before #5517.
        else if (storage && c && answeredByWrite(write, request, credential)) {
          answeredBy = { kind: "write" };
          byWrite = true;
        } else if (storage && c) {
          // The store skips a grant this host withdrew.
          const grant = await storage.store.reserve(c, belongsTo);
          if (grant) {
            answeredBy = { kind: "grant", id: grant.id };
            grantExpiresAt = grant.expires_at;
            grantGeneration = grant.policy_generation;
          }
        }
      }
      // A write's preparation read is completed by its answer: the engine's fact-free check passes first (#5519), its
      // synchronous half immediately after, so nothing awaited inside the check escapes it (#5563).
      const writeStopped = async () =>
        (await admitGoogleWriteRead(write)) ?? admitGoogleWriteRequest(write);
      /** A write's refusal as a decline names it. */
      const stopReason = (stop: GoogleError) => stop.reason ?? stop.code;
      if (answeredBy) {
        if (!(await settled(stable))) return decline("stale_authority");
        const stop = await writeStopped();
        if (stop) return decline(stopReason(stop));
        // Without session storage there can be no honest answered chat item.
        if (!storage || !c) return decline("answer_recording_unavailable");
        // The causing call's id (#5343) lets a client draw one call's answers as one line; never authority. One
        // the record cannot carry is left out, so the live record is the one stored.
        const source = GOOGLE_READ_ANSWERED_SCHEMA.shape.sourceToolUseId.parse(
          turn.sourceToolUseId,
        );
        const answer: GoogleReadAnswered = {
          id: randomUUID(),
          sessionId: c.sessionId,
          turnId: turn.turnId,
          at: options.now(),
          operation: approval.operation,
          tool: approval.tool,
          choice: "ALLOW_ONCE",
          answeredBy,
          approval,
          ...(source ? { sourceToolUseId: source } : {}),
        };
        // Recorded pending, and selected only once the credential's check passes (#5388): a failure before the
        // select leaves a row the owner is never shown, even when its delete fails too.
        // A plain read's hold that begins during a storage step is waited out after it (#6074), as at every check above.
        try {
          await storage.store.recordAnswer(answer);
          if (!(await settled(credentialsCurrent))) {
            await storage.store.discardAnswer(answer.sessionId, answer.id);
            return decline("stale_authority");
          }
          // The store withholds a selected answer until it is served below. If this read is declined and the
          // delete fails, it stays withheld until the host restarts.
          await storage.store.selectAnswer(answer.sessionId, answer.id);
          // The credential may have been lost or replaced while the select waited; this check ends with `stable()`.
          if (!(await settled(credentialsCurrent))) {
            await storage.store.discardAnswer(answer.sessionId, answer.id);
            return decline("stale_authority");
          }
          // A write's check again after the storage waits, immediately before the answer is served and sent (#5563).
          const late = await writeStopped();
          if (late) {
            await storage.store.discardAnswer(answer.sessionId, answer.id);
            return decline(stopReason(late));
          }
        } catch {
          await storage.store.discardAnswer(answer.sessionId, answer.id);
          return decline("approval_storage_unavailable");
        }
        storage.store.serveAnswer(answer.id);
        // The committed item is the answer selected for dispatch, not a Google receipt.
        // A disconnected client replays it from storage; delivery failure cannot change the choice.
        try {
          storage.answered(answer);
        } catch {
          /* Replay uses the committed record. */
        }
        if (write?.phase === "prepare") write.answered.add(writeReadKey(request));
        // Shown as answered, then its request never left (#5576), or its final admission refused it (#5612 item 15):
        // the item is marked withheld, with its cause, in memory at once and then on its row, and sent again under its
        // id, so no record of it still reads as answered. Once the fence took the read's call (#5604 item 15) it is
        // marked all the same, so a chat the owner keeps replays it withheld and a purged one's row stays gone, but
        // nothing more of the call is sent to the chat.
        const store = storage.store,
          served = answer;
        pending(answeredBy.kind, "ALLOW_ONCE", (cause, fenced) => {
          const withheld = { reason: withheldReason(cause) };
          store.withholdAnswer(served.sessionId, served.id, withheld).catch(() => {
            /* Reported by the store; marked in memory. */
          });
          if (fenced) return;
          try {
            storage.answered({ ...served, withheld });
          } catch {
            /* Replay carries the mark. */
          }
        }).go();
        return "ALLOW_ONCE";
      }
      if (!(await settled(stable))) return decline("no_card");
      // With the grants unreadable a card-less read cannot tell "no grant" from "a grant it could not check" (#5542).
      if (turn.posture !== "interactive" || !turn.requestPermission)
        return decline(grantsUnknown ? "grant_storage_failed" : "no_card");
      approval.sessionGrant = !!c && !!storage && approval.choices.includes("ALLOW_ONCE");
      if (calendarRead && !calendarRead.current()) return decline("stale_authority");
      const calendar = belongsTo.startsWith("calendar.");
      const tool = calendar
        ? "brain_google_calendar_read"
        : belongsTo === "gmail.search"
          ? "brain_google_gmail_search"
          : "brain_google_gmail_read";
      const refresh = () => {
        if (request.operation === "calendar.events.get")
          approval.item = calendarRead?.item?.() ?? { known: false, reason: "unavailable" };
      };
      if (calendarRead?.sessionId) {
        bindCalendarCard(approval, {
          sessionId: calendarRead.sessionId,
          current: () => calendarRead.current() && connectionGeneration(before) === generation,
          refresh,
        });
      }
      if (request.operation === "calendar.events.get") refresh();
      else {
        const item = itemFor(request, turn);
        if (item) approval.item = item;
      }
      const toolUseId = `google-read-${randomUUID()}`;
      const decision = await turn.requestPermission({
        kind: "google",
        toolUseId,
        ...(turn.sourceToolUseId ? { sourceToolUseId: turn.sourceToolUseId } : {}),
        toolName: turn.toolName?.(tool) ?? tool,
        input: approval,
        description: calendar
          ? "Allow Google to complete this Calendar read?"
          : "Allow Google to complete this mail read?",
      });
      // The owner's answer, read before anything else is awaited (#5604 item 55). An allowing choice the card offered
      // is accepted here and held until its request carries it: every exit below that does not send it is withheld,
      // in the audit and on the card, as one whose request never left is (#5576, #5604 item 9). A denial is sent
      // unchecked, and an answer the card did not offer is declined as invalid, as before.
      let accepted: string | null = null;
      if (decision.behavior !== "deny") {
        const offered = GOOGLE_READ_ANSWER_SCHEMA.safeParse(decision.updatedInput);
        if (
          offered.success &&
          approval.choices.includes(offered.data.choice) &&
          (!decision.forSession || (offered.data.choice === "ALLOW_ONCE" && approval.sessionGrant))
        )
          accepted = offered.data.choice;
      }
      // The owner's Allow once for a write's first preparation is the call's from the moment it is accepted (#6043): a
      // preparation a hold stops and the engine runs again repeats this read without asking the owner again.
      if (accepted === "ALLOW_ONCE" && write?.phase === "prepare")
        write.answered.add(writeReadKey(request));
      // A withheld one is told to the card too (#5604 item 9), so its line says it never left, as the audit does;
      // once the fence took the read's call, nothing more of it is sent to the chat (#5604 item 15). The audit entry
      // names the card it marks before the card is told (#5604 item 67), so a resume replays the mark from the line.
      if (accepted !== null && accepted !== "DENY_ONCE")
        held = pending("card", accepted, (cause, fenced) => {
          if (fenced) return;
          entry.toolUseId = toolUseId;
          // A throw is the continuation's to swallow: the audit is already marked (`unsent`).
          turn.cardAnswerWithheld?.(toolUseId, { reason: withheldReason(cause) });
        });
      // A hold alone withholds it as held (#6043), and a plain read's after waiting it out where it can (#6061).
      const refuse = (reason: string, cause = refusedAs(reason)) =>
        held ? held.refuse(onHold ? heldAs : cause) : decline(reason);
      if (!(await settled(stable))) return refuse("stale_authority");
      if (!(await settled(credentialsCurrent))) return refuse("credential_changed");
      if (decision.behavior !== "deny") {
        const stop = await writeStopped();
        if (stop) return refuse(stopReason(stop), stop);
      }
      let choice: string;
      if (decision.behavior === "deny") {
        if (!decision.userDenied || !approval.choices.includes("DENY_ONCE"))
          return decline("unanswered");
        choice = "DENY_ONCE";
      } else {
        if (accepted === null) return decline("invalid_answer");
        choice = accepted;
        if (decision.forSession) {
          const grantId = randomUUID();
          // A grant this read cannot stand behind is withdrawn in the store before its end, so no reader of the
          // store lists or uses it when the end fails too (#5433). After a restart its old epoch keeps it out.
          try {
            // Kept for the call the request belongs to, the key `reserve` looks it up under: the session choice on
            // a thread page's message read answers that thread read's other page reads, as its listing's would.
            await storage!.store.grant({ ...c!, now: options.now() }, belongsTo, grantId);
          } catch {
            storage!.store.withdraw(grantId);
            try {
              await storage!.store.end(c!.sessionId, c!.principalId, c!.brainId, grantId);
            } catch {
              /* Withdrawn until the host restarts. */
            }
            return refuse("grant_storage_failed");
          }
          // A check that throws (a credential that cannot be read, or grants that cannot be voided) withdraws it too.
          // A plain read's hold that began while the grant was stored is waited out first (#6074): the grant stays.
          let kept = false;
          try {
            kept = await settled(credentialsCurrent);
          } finally {
            if (!kept) storage!.store.withdraw(grantId);
          }
          if (!kept) {
            await storage!.store.end(c!.sessionId, c!.principalId, c!.brainId, grantId);
            return refuse("stale_authority");
          }
          // A write's check again after the grant's storage waits, immediately before the answer is sent (#5563). The
          // owner's session choice stands; only this read's answer is withheld.
          const late = await writeStopped();
          if (late) return refuse(stopReason(late), late);
        }
      }
      // An allowing card answer is recorded as its request leaves, and one that never leaves as withheld (#5576,
      // #5612 item 15). A denial is sent unchecked, so nothing reports its request: the audit keeps the denial chosen.
      if (choice === "DENY_ONCE") {
        entry.answeredBy = "card";
        entry.choice = choice;
      } else held!.go();
      return choice;
    } catch {
      // A failure after the owner's allowing answer was accepted withholds it, as any other exit does (#5604 item 55).
      return held
        ? held.refuse(refusedAs("approval_storage_unavailable"))
        : decline("approval_storage_unavailable");
    }
  }
  return { context, approve };
}
