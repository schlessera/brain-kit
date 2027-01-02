/**
 * The host Gmail and Calendar tools (#4207, #4222; plan
 * [`docs/plans/google-workspace.md`](../../../../docs/plans/google-workspace.md)
 * §6, §9). A hosted turn reaches Google through these tools: the host holds the
 * credential (`./credential.ts`), binds the turn, decides every call with
 * the pure decision function in common under the turn's frozen policy, runs
 * the read through the Workspace MCP transport, enforces `hidden_labels` on
 * what came back, projects it into one of the two views, and records the
 * session's taint before any content view returns. It mirrors the host
 * GitHub tools (`../github/host.ts`).
 *
 * Per call, in this order (plan §6 steps 1 to 5, 10 and 13):
 *
 * 1. Write availability: a host built without write state refuses the four
 *    write tools `transport_incompatible/writes_unavailable` before input,
 *    audit or I/O.
 * 2. Input: the strict schema (`parseGoogleToolCall`) identifies the operation.
 *    A modify, a draft save, a send or a trash enters the write engine (`./write-engine.ts`),
 *    whose factories (`./gmail-writes.ts`) pre-read and write through this
 *    host's MCP client: each pre-read, and each approval answer that
 *    completes one, first passes the engine's fact-free check
 *    (`admitGoogleWriteRead`, #5519), and again at the request itself, after
 *    the transport's waits (`admitGoogleWriteRequest`, #5563); a pre-read
 *    Google asks approval for is answered as any read is, its repeat in the
 *    re-preparation after the card and the read-back of a draft the call
 *    wrote, under the credential whose token its write request carried, are
 *    answered for the write (`GoogleWriteReads`, #5517), and
 *    Google's confirmation of a write is answered only from the call's own
 *    approved card (#4211 scope 6).
 * 3. The gate: the decision function with every host fact except the
 *    targets' labels, which only the read itself can give: availability
 *    (owner only, an enabled block naming an account, Gmail listed), input,
 *    mode, card need and posture, and routing as the provider-policy
 *    recipient `google`. A refusal sends Google nothing.
 *    Then, once the account's credential is available, the training gate
 *    (#5127, `./training.ts`): the result may reach the turn's model provider
 *    only under the owner's confirmation that it does not train on their
 *    data, for this account, asked for on a warning card the first time. A
 *    refusal sends Google nothing. The admission is for one recipient
 *    generation (#5550): it is checked again immediately before the read,
 *    inside the transport before each Google request leaves, after its token
 *    loaded (#5573), and after every await on the way to the model, the
 *    taint, the names and the audit line included, up to `call`'s return. A
 *    recipient that changed in between refuses (`training_recipient_unknown`):
 *    a request not yet sent sends nothing, and a result is withheld; one
 *    withheld after its audit line was written records that line's
 *    correction, `withheld`, under the same call id.
 * 4. The read, through the account's transport. A thread read, a message
 *    read and a draft read under a non-empty `hidden_labels` also read the
 *    target's thread, so the decision sees the labels of every message in it.
 * 5. The final decision, with those labels: a target in a thread any of
 *    whose messages carries a hidden label answers exactly as a missing one
 *    does (`not_found`, no reason). While any label is hidden, so does a
 *    target whose labels could not be established: a fetch that failed in a
 *    way that may be the target's own, an answer for another id, a draft
 *    with no message, or a thread that could not be read. A search drops
 *    every hit whose thread carries one, and the label list drops the
 *    hidden labels themselves. Label names come from the label list, so a
 *    result carries them only where the policy admits `gmail.labels.list`.
 * 6. Provenance: every result, of either view, marks its chat as holding
 *    data from the policy's Google account through the `marked` callback
 *    before it returns (#5124, #5547), so disconnect can find the chat and a
 *    later turn's inference, a voice provider and a handoff are admitted per
 *    account; a subagent's call is marked the same way, here at the host
 *    boundary. A failure to mark it withholds the result. Just before it is
 *    marked, the chat's note rule record is covered (`covered`, #5126), and a
 *    failure to cover it withholds the result. A `content` result then records `google_result` through the
 *    `untrusted` callback, and a failure to record it withholds the result. A `structured` result records nothing: the
 *    call's collector obligation is discharged by its result with nothing to
 *    record, as for any result without an input or output signal. The label
 *    list is always structured. Last, once the result has passed every
 *    admission that could withhold it (its taint, the training release and
 *    the fence), the note rule's content-free record of what it returned is
 *    committed through `noted` (#5126 review F5): a result withheld before
 *    then leaves no record, one whose record cannot be kept is withheld, and
 *    one the fence or a changed training recipient (#5573) takes after its
 *    record is kept releases its share of each print. A shared print stays
 *    until the last result that holds it is withheld.
 * 7. Names (#5268): a successful search or read records, with the chat's
 *    state, the subject, sender display name and date of each thread and
 *    message it returned, from what Google answered whatever the view
 *    (`./read-items.ts`), so a later read's card can name its mail. Display
 *    data: it never enters the result, and a failure to record it changes no
 *    answer.
 *
 * A Gmail write (#5756) passes the same training gate in the write engine,
 * once nothing its pre-reads cannot change refuses it and before its first
 * Google request, its pre-reads included; the admission travels with the call,
 * so the transport checks it before each request, the write's own included,
 * and `call` after each await. A write whose request may have reached Google,
 * or whose pre-read returned data, covers and marks its chat as a read's
 * result does, whatever its outcome, and the Gmail ids its answer returns are
 * committed to the note rule's record. The engine works on the call's fenced
 * view of the turn (`fenced`).
 *
 * The admission fence (disconnect, #5124, `fence`): once the owner confirms a
 * disconnect, every new call and display read refuses `unavailable` /
 * `disconnected` before anything but write availability (step 1), and
 * records nothing. A call already
 * running is cancelled: its transport is aborted, a card it waits on is
 * withdrawn, and its result is withheld, checked after every step that could
 * keep something, so it records no mark, taint, named item, cursor or audit
 * line. That includes the call's own audit line: one fenced while a line was
 * being written answers `disconnected`, never Google's answer nor a training
 * refusal, and writes no further line (#5573); every await on its path is
 * followed by that check before the next write and before it returns (#5571).
 * A Google write the fence takes once a request of it may have reached Google
 * is never told it did nothing: it answers `outcome_unknown/cancelled` and
 * records one content-free audit line, unless the purge already began, when
 * the disconnect counts it instead (`purge`, #5756). The owner's undo is fenced
 * the same way: a fenced host refuses it `disconnected`, a running one is
 * aborted and waited for, and one the fence took writes no line, nor, once the
 * purge began, any release or settlement of its claim (#5604 item 20). A read
 * answer of a call the fence took that never left is still marked withheld on
 * its row, which a chat the owner keeps replays, but sends no frame (`noticed`,
 * #5604 item 15). Every line names its generation, this host's audit writer
 * and the fence epoch its call was admitted in, so the audit store refuses one
 * of a call admitted before the purge, wherever it still is (#5604 review F1):
 * the purge neither waits for a line on its way nor sweeps again (#5604 item
 * 43). The model request admission's lines name this writer too, with the
 * epoch of the last purge (`auditGeneration`, #5604 item 42).
 * The fence lifts by itself only once a connect completed after it: the first
 * call that finds the home available with a connection marker that only a
 * completed connect writes, other than the one the fence closed. A grant put
 * back by hand, or one that becomes readable again, never lifts it. It is held
 * in memory; across a restart the disconnect kept in the home (#5571,
 * `./credential.ts`) keeps Google closed until a connect completes.
 *
 * Search cursors are host-minted (`gc_` and 18 random bytes) and kept here,
 * in memory, bound to the conversation and the query that produced them:
 * Google's page token never reaches the model, and a cursor from another
 * conversation or for another query is refused (`invalid_input`, `cursor`).
 * A search page holds as many hits as fit the result budget (#6012); its
 * cursor keeps the thread ids of the hits left out, which the next page reads
 * again before Google's next page. A thread read is paged the same way: its
 * cursor names the message the next page starts at, bound to the
 * conversation, the thread and the view. Every cursor is also bound to the
 * account identity and connection generation it was minted under. The table
 * is bounded and its entries expire; a restart forgets them, and the model
 * searches or reads again.
 *
 * Every read and search result is held to `GMAIL_RESULT_CHARS` once
 * JSON-encoded with its envelope, by the shared reads (`createGmailReads`,
 * `packages/common/src/google/mcp/reads.ts`) that page and cut it.
 */
import {
  CALENDAR_HANDLE_NOT_SAVED,
  createGoogleWriteEngine,
  googleWriteOutcomeUnknown,
  GOOGLE_WRITE_SURFACE,
  type GoogleWriteTurn,
  type GoogleWriteOptions,
} from "./write-engine.js";
import {
  admitUndoRead,
  answerUndoRead,
  createGoogleUndo,
  googleUndoRead,
  googleUndoReads,
  undoAnsweredReads,
  unsentUndoRead,
  type GoogleInverseReader,
  type GoogleUndoListing,
  type GoogleUndoRead,
  type GoogleUndoReads,
  type GoogleUndoResult,
} from "./undo.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { PermissionDecision, PermissionRequest } from "@schlessera/brain-ui-sdk/server";
import {
  admitGoogleWriteRead,
  admitGoogleWriteRequest,
  createGoogleReadApprovals,
  googleConnectionIdentity,
  googleCredentialKey,
  googleReadContinuation,
  googleReadHeld,
  googleThreadReads,
  GOOGLE_READ_HELD,
  googleWriteReads,
  noteThreadListing,
  settleThreadReads,
  type CalendarReadApproval,
  type GoogleReadApprovalAudit,
  type GoogleReadApprovalStorage,
  type GoogleReadApprovalTurn,
  type GoogleReadContinuation,
  type GoogleThreadReads,
  type GoogleWriteReads,
} from "./read-approvals.js";
import type { GoogleTrainingCause, GoogleTrainingGate } from "./training.js";
import { createItemGaps, itemsOf, mailSeen, seeMail, type GoogleMailSeen } from "./read-items.js";
import { notePrintsOf, writeNotePrintsOf, type GoogleNotePrints } from "./note-rule.js";
import { createCalendarCompensation, type CalendarCompensate } from "./calendar-compensation.js";
import { calendarAnswerReceipt } from "./calendar-answers.js";
import { calendarTargetDigest } from "./calendar-evidence.js";
import { readCalendar } from "./calendar-reads.js";
import type { CalendarRecord, CalendarScope } from "./read-grants.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readGoogleGeneration } from "@schlessera/brain-common/internal/google-token";
import {
  createGoogleMcpClient,
  createGmailReads,
  gmailFetchFailure,
  gmailHiddenLabels,
  gmailMismatch,
  gmailSearchHitOmitted,
  GMAIL_SEARCH_TOO_LARGE,
  type McpSearchPage,
  type GoogleMcpClient,
  type McpFetch,
  type McpInput,
  type McpMessage,
  type McpReadOperation,
  type McpResult,
  type McpValue,
} from "@schlessera/brain-common/internal/google-mcp";
import {
  GooglePreparationError,
  CALENDAR_WRITE_SCOPE,
  calendarScopeFor,
  hasCalendarScope,
  type CalendarConfirmationFailure,
  type CalendarReadInput,
  type CalendarScopeKind,
  decideGoogleCall,
  googleAccountsMatch,
  parseGoogleMailbox,
  parseGoogleToolCall,
  GMAIL_LIMITS,
  GOOGLE_HOST_CURSOR_PREFIX,
  GOOGLE_NOT_FOUND_MESSAGE,
  type GmailReadInput,
  type GmailSearchInput,
  type GoogleDecisionFacts,
  type GoogleError,
  type GoogleOperation,
  type GooglePolicy,
  type GooglePrincipalKind,
} from "@schlessera/brain-common/internal/google-operations";
import {
  GMAIL_DETAIL_LIMITS,
  GMAIL_TOOL_NAMES,
  isGmailReadToolName,
  type GmailMessageBody,
  type GmailReadPayload,
  type GmailReadToolName,
  type GmailSearchPayload,
  CALENDAR_TOOL_NAMES,
  isGoogleToolName,
  type GoogleToolName,
  type CalendarReadPayload,
  type GoogleToolCall,
  type GoogleToolResult,
  type GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { RecipientRoutingRefusal } from "../web-tools/routing.js";
import type { GovernanceWriterGeneration } from "../governance/writer-fence.js";
import { bindCalendarCard } from "./calendar-card.js";
import type { GoogleCredential } from "./credential.js";
import {
  googleFailureClass,
  googleRefusalFrom,
  googleRefusalOrigin,
  logGoogleCall,
  type GoogleCallLogger,
  type GoogleFailureAnswered,
} from "./call-log.js";

// Who a principal is to the Google tools lives apart, so the write worker's chat deletion can ask it too (#5553).
export { googlePrincipalKind } from "./authority.js";

/** Google's name as a provider-policy recipient (G2), as the Gemini provider's is. */
const GOOGLE_RECIPIENT = "google";

/** The turn a call belongs to, bound by the host, never by the call. */
export interface GoogleToolsTurn {
  readonly write?: GoogleWriteTurn;
  readonly turnId: string;
  /** Runtime-issued causing call id for card placement, never approval authority. */
  readonly sourceToolUseId?: string;
  readonly signal?: AbortSignal;
  readonly principalId: string;
  readonly sessionId: () => string | null;
  /** Voice cannot raise a card, but can use a read grant given on screen. */
  readonly posture: "interactive" | "voice";
  /** The turn's frozen admitted policy's `google` block; null when the turn runs under no governance policy. */
  readonly policy: () => GooglePolicy | null | undefined;
  /**
   * Data routing (G2) under the turn's frozen policy and the conversation's
   * recorded exposures, asked before any read. A throw counts as unproven.
   */
  readonly routing: (recipient: typeof GOOGLE_RECIPIENT) => Promise<RecipientRoutingRefusal | null>;
  /** Whether the session has ingested untrusted input; a failing read counts as tainted. */
  readonly tainted: () => boolean;
  readonly policyHash?: () => string | null;
  readonly requestPermission?: (request: PermissionRequest) => Promise<PermissionDecision>;
  /**
   * Told when the allowing answer the owner chose on one of this turn's read
   * cards never left (#5604 item 9), by the card's `toolUseId` and the host's
   * reason token: the card's resolution is marked and sent again, so its line
   * says so. Not told once the disconnect fence took the read's call. A throw
   * changes nothing.
   */
  readonly cardAnswerWithheld?: (toolUseId: string, withheld: { reason: string }) => void;
  readonly isCurrent?: () => boolean;
  readonly toolName?: (name: string) => string;
  /**
   * The model provider this turn's backend sends to (#5127): the origin its
   * host inference relay reported forwarding to and the billing class of what
   * it sends there (#5550, #5573). Null or absent when the host
   * cannot name it, and then no Google result may reach it.
   */
  readonly trainingRecipient?: () => GoogleTrainingModelRecipient | null;
  /**
   * Whether the turn names no recipient because its relay reported a
   * credential with no billing class, such as a login and a key together
   * (#5573). The turn runs; its Google calls refuse
   * `training_recipient_unknown`, naming that credential as the cause.
   */
  readonly trainingRecipientUnclassified?: () => boolean;
  /**
   * Changes whenever the turn's recipient does, including when it is lost
   * (#5550). A training admission is bound to the generation it was decided
   * under and stands only while it is unchanged: before the Google request,
   * after a warning is answered and before a result returns. Absent, it
   * reads as one generation for the turn, and the recipient itself is still
   * compared.
   */
  readonly trainingGeneration?: () => number;
  /**
   * The principals with a client connected now, where a card could be shown
   * (#5550). The training warning is raised, and first delivered, only while
   * one of them is the owner; absent, empty or throwing, a call that would
   * need it is refused instead of parking a card for a reconnect. Once
   * delivered, the warning stays pending across a disconnect like any other
   * approval and is redelivered on reconnect (#5573).
   */
  readonly connectedPrincipals?: () => readonly string[];
  /**
   * Calls `listener` whenever the turn's recipient changes (#5550), so an
   * open training warning is withdrawn. Returns the unsubscribe.
   */
  readonly watch?: (listener: () => void) => () => void;
  /**
   * Told just before the host marks the turn's chat as holding Google data
   * (#5124), whether or not the mark is then kept: the turn's Activity keeps
   * no model text from here on (#5537), not only from its next Google tool
   * frame, which a subagent's own call may never produce. A throw changes
   * nothing.
   */
  readonly chatMarked?: () => void;
}

type NoteRollback = (() => Promise<void>) & { publish?: () => Promise<void> };

interface GoogleToolsHostOptions {
  /** Concrete host-owned state and live policy. */
  writes?: GoogleWriteOptions;
  /** This host's recorded inverses (`createGoogleInverseReader`): with `writes`, the owner's undo (#4217) runs through this host. */
  inverses?: GoogleInverseReader;
  readApprovals?: GoogleReadApprovalStorage;
  /** The training gate (#5127): whether a result may reach the turn's model provider, asked before anything reaches Google. */
  training: Pick<GoogleTrainingGate, "admit">;
  /** The host's credential: the account's transport, or why Google is unavailable. */
  credential: Pick<GoogleCredential, "accessToken" | "onInvalidToken" | "status">;
  /** Test transport; production uses Google’s fixed MCP endpoint. */
  fetch?: McpFetch;
  /** Who a principal is to Google: the brain's owner, another principal, or nobody the host could establish. */
  principal: (principalId: string) => GooglePrincipalKind;
  /**
   * Records the session's untrusted-input taint (`google_result`). Awaited
   * before a content result is returned; when it throws, the result is
   * withheld.
   */
  untrusted: (
    turn: GoogleToolsTurn,
    event: { tool: GmailReadToolName | typeof CALENDAR_TOOL_NAMES.read; detail: string },
  ) => Promise<void>;
  /**
   * Marks the turn's chat as holding data from `account` (#5124, #5547): the
   * policy's Google account as the training gate normalizes it,
   * content-free, at its first Google result of either view. Awaited before
   * any result is returned; when it throws, the result is withheld. Without
   * it nothing is marked.
   */
  marked?: (turn: GoogleToolsTurn, account: string) => Promise<void>;
  /**
   * Covers the turn's chat in the note rule's record (#5126 review F4,
   * `./note-prints.ts`): from here on the record holds every result the chat
   * is delivered. Awaited before the chat is marked, so a marked chat without
   * it is a gap; when it throws, the result is withheld.
   */
  covered?: (turn: GoogleToolsTurn) => Promise<void>;
  /**
   * Commits the note rule's content-free record of a result for the turn's
   * chat (#5126, `./note-rule.ts`): the hashes of every Gmail id it
   * returned, of either view, and of every run of words in the message
   * bodies or Calendar text a content result carried. Awaited before audit.
   * Failure withholds the result so the record covers every delivery.
   * A staged record returns an undo for withheld results and a synchronous
   * publish step for delivery. Until then other writes and chat handoffs see
   * only previously delivered prints. Without this hook nothing is kept.
   */
  noted?: (turn: GoogleToolsTurn, prints: GoogleNotePrints) => Promise<NoteRollback | void>;
  /**
   * Records one audit line per Google call except write availability refusals
   * and calls the disconnect fence refused or took (#5124) (plan §6 step 13):
   * the governance event `google_call`, which the safety projection never
   * reads, and a second, `withheld`, line for a call whose returned result was
   * withheld after its line was written (#5573), and a `corrects: "approvals"`
   * line for one whose read answer was withheld after it (#5604 item 11). Each
   * line is handed its own copy of the call's approvals, and the scope's chat is
   * the one the call started in, for every line of the call (#5604 item 75). A Google write the fence took
   * once a request of it may have reached Google records one further line,
   * `outcome_unknown/cancelled`, unless a purge counted it (#5756). Awaited, but
   * never load-bearing: a failure to record it is reported and changes no answer.
   * `generation`: this host's audit writer and the fence epoch the line's call
   * was admitted in (#5604 review F1). The store refuses the line once a purge
   * raised the fence `purge` answers past that epoch.
   */
  audit?: (
    scope: GoogleAuditScope,
    event: GoogleCallAudit,
    generation: GovernanceWriterGeneration,
  ) => Promise<void> | void;
  report?: (message: string) => void;
  /**
   * The host's `brain` logger (#6013): each call that returns a refusal writes one line of its tool, operation, code
   * and reason (`logGoogleCall`, `./call-log.ts`), never what the call or Google's answer named.
   */
  log?: GoogleCallLogger;
  now?: () => number;
  /** How long a search cursor stands. Default {@link GOOGLE_CURSOR_TTL_MS}. */
  cursorTtlMs?: number;
  /** How long the account's label list is reused for label names. Default {@link GOOGLE_LABEL_TTL_MS}. */
  labelTtlMs?: number;
  /**
   * Withdraws a Google card a running call still waits on when disconnect
   * fences it (#5124): the coordinator expires it with `reason`. False while
   * the coordinator does not hold the card yet; it is asked again until the
   * card's wait ends or the drain bound passes. Without it the call stops
   * waiting all the same, and the card stays until its turn ends.
   */
  withdrawCard?: (toolUseId: string, reason: string) => boolean;
  /** How long `fence` waits for running calls to end. Default {@link GOOGLE_FENCE_DRAIN_MS}. */
  fenceDrainMs?: number;
  /**
   * @internal Test seam (#5604 item 70): the clock `fence` arms its drain bound on, so a test holds that one timer
   * by identity. It runs `pass` after `ms` and returns what cancels it. Default the real timers.
   */
  fenceClock?: (pass: () => void, ms: number) => () => void;
}

/**
 * What a refused or oversized HTTP answer showed (#6059): Google's status, or the answer's bytes. For a host log line
 * only, never in a value a model or the owner reads.
 */
type GoogleFailureFacts = NonNullable<ReturnType<GoogleFailureAnswered>>;

/**
 * The owner's undo's answer (#4217); a refusal with what the HTTP answer of the undo's own request it was made from
 * showed (#6112), for the route's log line only: the route never answers it.
 */
type GoogleUndoRun =
  | Extract<GoogleUndoResult, { ok: true }>
  | (Extract<GoogleUndoResult, { ok: false }> & { facts?: GoogleFailureFacts });

type GoogleMessageBodyResult =
  | { ok: true; body: GmailMessageBody }
  | {
      ok: false;
      error: GoogleError;
      /**
       * What the HTTP answer the refusal is the body read's own refusal of showed (#6073), for the route's log line
       * only: the route never answers it.
       */
      facts?: GoogleFailureFacts;
    };

/**
 * One confirmation Google asked for a write, and the host's answer: `card` for
 * Allow once on the call's own card, `undo` for Allow once on the owner's Undo
 * of exactly that request (#4217), `none` with why it declined.
 */
interface GoogleWriteConfirmationAudit {
  validation?: CalendarConfirmationFailure;
  tool: string;
  choices: string[];
  answeredBy: "card" | "undo" | "none";
  choice: string | null;
  reason: string | null;
  /**
   * The Allow once `answeredBy` chose never left (#5599 item 49), under the rule an approval's answer follows
   * (`GoogleReadApprovalAudit`, #5576): refused at its last check, or failed before it. `choice` is then null and
   * `reason` says why.
   */
  withheld?: true;
}

/**
 * What the display route knows of its request (#5278), so Google's read approval for the body can be answered
 * with the chat's session grant for reading emails, under the same live checks as a turn's read.
 */
interface GoogleMessageBodyRequest {
  /** The hash of the admitted policy the route's `policy` came from: a grant answers only while it is the host's current one. */
  policyHash: string | null;
  /** Whether the request still stands: the caller's login is valid, it owns the chat, the chat is live. */
  isCurrent: () => boolean;
  signal?: AbortSignal;
}

/** Who an audit line is attributed to: a turn's call, or the owner's display route. */
interface GoogleAuditScope {
  turnId: string | null;
  sessionId: string | null;
  actor: "interactive" | "voice" | "user";
}

/** One Google call's audit line: what was asked and how it ended, never what Google returned. */
export interface GoogleCallAudit {
  tool: string;
  /** The catalog operation, or null when the input named none. */
  operation: GoogleOperation | null;
  /**
   * This call's own opaque id (#5573): every line of one call carries it,
   * and no other call's line does. A Gmail write's line carries the id its
   * write engine gave the call, which its decision receipt names (#4211).
   */
  callId: string;
  /** The view a returned result carries; null for a refusal or a withholding. */
  view: "structured" | "content" | null;
  /**
   * How the call ended. `withheld` corrects the same call's earlier
   * `returned` line: its result was withheld after that line was written
   * (#5573).
   */
  outcome: "returned" | "refused" | "withheld";
  /**
   * `approvals` (#5604 item 11): this line corrects the same call's earlier line, whose view, outcome, code and
   * reason it repeats, with its `approvals` as they ended: an answer chosen for one of the call's reads was withheld
   * after that line was written.
   */
  corrects?: "approvals";
  code: GoogleError["code"] | null;
  reason: string | null;
  effect?: "read" | "reversible" | "irreversible";
  target?: string | null;
  decision?: "allowed" | "approved" | "declined" | "refused";
  admission?: "policy" | "remembered_approval" | "session_allowance" | null;
  decisionEventId?: number | null;
  /** Fixed diagnostics for authenticated audit readers; host-only detail stays in logs. */
  standingFailures?: Array<{
    store: "remembered_approvals" | "session_allowances";
    site: "read" | "reconcile" | "grant" | "reserve";
    errorClass: string;
    message: string;
  }>;
  approvals?: GoogleReadApprovalAudit[];
  /**
   * Google's confirmations of this call's writes (#4211 scope 6), metadata
   * only: the tool, the choices offered, and the host's answer, `card` only
   * once Allow once was sent. A request the transport declined itself
   * (`confirmation_unreadable`, `confirmation_repeated`) is kept too. Google's
   * text is never kept. At most 26 for a write, one per call of a modify's 25 and one
   * asked again, and 51 for an undo, two per message of a trash's (#6003).
   */
  confirmations?: GoogleWriteConfirmationAudit[];
  /** Owner-only causes for unreadable search hits; at most 25, with no ids or mail text. */
  omitted?: { count: number; causes: Pick<GoogleError, "code" | "reason">[] };
  /**
   * Why a refusal's reason holds, where the reason alone does not say (#5573 review Q7):
   * `credential_unclassified` for `training_recipient_unknown` when the turn's relay credential has no billing class;
   * `retained_google_data` on a turn's inference refused because the chat already holds Google results (#5547).
   */
  cause?: GoogleTrainingCause;
}

export interface GoogleToolsHost {
  /** Stop host-owned lock cleanup retries. */
  close?(): void;
  call(turn: GoogleToolsTurn, call: GoogleToolCall): Promise<GoogleToolResult>;
  /**
   * One message's full text body for the owner's display (the internal
   * detail route): decided as a read of it, with its thread's labels against
   * `hidden_labels`, and never provider context, so it is neither routed nor
   * recorded as taint. The route scopes the id to this session's results.
   * With the chat and its `request`, Google's approval for the read is
   * answered by the chat's live session grant for reading emails, as a
   * turn's read would be (#5278). There is never a card: without a grant
   * Google gets no answer and the read refuses `approval_denied`
   * (`no_session_grant`), or `not_found` while any label is hidden.
   */
  messageBody(
    principalId: string,
    policy: GooglePolicy | null | undefined,
    messageId: string,
    sessionId?: string | null,
    request?: GoogleMessageBodyRequest,
  ): Promise<GoogleMessageBodyResult>;
  /**
   * The owner's undo of a recorded inverse (#4217, `./undo.ts`): its listing
   * for the journal, and one undo, through this host's credential, transport
   * and the write engine's account lock, recorded as a `google_call` audit
   * line (`tool` `gmail_undo`, `actor` `user`). Absent on a host without write
   * state.
   */
  undo?: {
    compensate?: CalendarCompensate;
    /** Offers nothing a disconnected host cannot run (#5974): see `list`, `./undo.ts`. */
    list(sessionId: string): Promise<GoogleUndoListing>;
    run(principalId: string, sessionId: string, inverseId: string): Promise<GoogleUndoRun>;
  };
  /**
   * Closes Google admission on this host (disconnect, #5124): every new call
   * and display read refuses `unavailable` / `disconnected` and records
   * nothing. Every call already running is cancelled, a card it waits on
   * withdrawn, and its result withheld, recording nothing more. Resolves once
   * each of those calls has ended, or once the drain bound passed. The fence
   * lifts by itself only once a connect completed after it (#5571).
   */
  fence(): Promise<void>;
  /**
   * Runs `work` as one of this host's flights, so the admission fence covers
   * it as it covers a call (Settings' endpoint check, #4218 review F2):
   * while a fence stands it never starts, and so asks for no token and sends
   * nothing; once a fence rises, the signal it was given aborts and `live()`
   * answers false, and the fence's drain waits for it. Null when the fence
   * refused it or took its answer.
   */
  admit<T>(work: (signal: AbortSignal, live: () => boolean) => Promise<T>): Promise<T | null>;
  /**
   * Forgets everything this host holds in memory from the account (disconnect,
   * #5124): the account's transports with their label lists and tool catalog,
   * and every search cursor with Google's page token. A fence that could not
   * read the connection marker it closed takes the purged home's as its own.
   * Answers how many Google writes the fence took after a request of theirs may
   * have reached Google still run (#5756): none of them records an audit line
   * from here on, since the purge empties that store. That count is an upper
   * bound (#5604 item 24): such a write may later prove that its request never
   * left. And `fence` (#5604 review F1): this host's audit writer and the
   * epoch the purge began in, which the audit store's purge raises, so it
   * refuses every line of a call admitted before then, and every line
   * {@link auditGeneration} named before then, whenever it lands: the purge
   * neither waits for a line on its way nor sweeps the store again (#5604
   * item 43).
   */
  purge(): {
    unrecordedWrites: number;
    fence: GovernanceWriterGeneration;
  };
  /**
   * The generation a `google_call` line this host's calls do not write names
   * (#5604 item 42): the model request admission's line (`tool`
   * `google_retained_history`). This host's audit writer and the epoch of its
   * last purge, read as the line is handed to the store: the next purge raises
   * the writer's fence past it, so the store refuses a line named before a
   * purge that lands after it, and keeps one named after it. That admission is
   * not held by this host's fence, so the epoch is the last purge's, not the
   * fence's: a line named while a disconnect's fence stands, before its purge,
   * is refused too.
   */
  auditGeneration(): GovernanceWriterGeneration;
}

/** A search cursor stands this long. */
const GOOGLE_CURSOR_TTL_MS = 30 * 60_000;
/** At most this many cursors are kept; the oldest goes first. */
const GOOGLE_CURSOR_LIMIT = 512;
/** The account's label list is reused this long for label names. */
const GOOGLE_LABEL_TTL_MS = 5 * 60_000;
/** How long a fence waits for the calls it cancelled to end before disconnect goes on without them. */
const GOOGLE_FENCE_DRAIN_MS = 30_000;
/** The real timers a fence's drain bound runs on, unless a test gives its own (`fenceClock`). */
function realFenceClock(pass: () => void, ms: number): () => void {
  const timer = setTimeout(pass, ms);
  return () => clearTimeout(timer);
}

const writesUnavailable = (tool: string): GoogleError => ({
  code: "transport_incompatible",
  reason: "writes_unavailable",
  message: `${serviceName(tool)} changes are not available on this host: it keeps no Google write state. Nothing was changed.`,
});
const SHAPE: GoogleError = {
  code: "transport_incompatible",
  reason: "unexpected_shape",
  message: "The Google transport answered in a shape brain-kit does not read.",
};
const serviceName = (tool: string) =>
  tool.startsWith("brain_google_calendar_") ? "Calendar" : "Gmail";
const CURSOR: GoogleError = {
  code: "invalid_input",
  reason: "cursor",
  message:
    "That cursor is not one this conversation's search for this query returned, or it expired. Search again without it.",
};
const CONNECTION_CHANGED: GoogleError = {
  code: "unavailable",
  reason: "connection_changed",
  message:
    "The Google connection changed or its generation could not be read. Search again without the cursor.",
};
/** A thread cursor this conversation's read of this thread, in this view, did not return (#6012): as search's {@link CURSOR}. */
const THREAD_CURSOR: GoogleError = {
  code: "invalid_input",
  reason: "cursor",
  message:
    "That cursor is not one this conversation's read of this thread in this view returned, or it expired. Read the thread again without it.",
};
/** A thread cursor from an earlier connection (#6012): as search's {@link CONNECTION_CHANGED}. */
const THREAD_CONNECTION_CHANGED: GoogleError = {
  code: "unavailable",
  reason: "connection_changed",
  message:
    "The Google connection changed or its generation could not be read. Read the thread again without the cursor.",
};

const NOT_RECORDED: GoogleError = {
  code: "recording_unavailable",
  reason: "recording_unavailable",
  message: "The read could not be recorded as untrusted input, so its content was withheld.",
};
const NOT_MARKED: GoogleError = {
  code: "recording_unavailable",
  reason: "chat_not_marked",
  message: "The read could not be recorded for this chat, so its result was withheld.",
};
/** The note rule's record of the result (#5126) could not be kept, so a later write could not be checked against it. */
const NOT_NOTED: GoogleError = {
  code: "recording_unavailable",
  reason: "note_record_unavailable",
  message: "The read could not be recorded for this chat's note check, so its result was withheld.",
};
const NOT_FOUND: GoogleError = {
  code: "not_found",
  reason: null,
  message: GOOGLE_NOT_FOUND_MESSAGE,
};
/** The admission fence (#5124): a disconnect closed Google on this host until a reconnect. */
const DISCONNECTED: GoogleError = {
  code: "unavailable",
  reason: "disconnected",
  message:
    "Google was disconnected on this host, so this call did nothing and nothing from it was kept. Reconnect the account to use Google tools.",
};
/**
 * A Google write whose model recipient changed after it was admitted (#5756): the transport sent none of its requests
 * from then on (#5573), the write's own included.
 */
const writeRecipientChanged = (tool: string): GoogleError => ({
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message: `The model provider this turn sends to changed while this change was prepared, so the host cannot say which provider its result would reach. Its next request to ${serviceName(tool)} was not sent.`,
});
/** A Gmail write's answer withheld because its chat could not be covered or marked (#5756): it may have been made. */
const WRITE_UNRECORDED =
  "This Gmail change could not be recorded for this chat, so its result was withheld. It may have been made: check Gmail before trying it again.";
const CALENDAR_WRITE_WITHHELD =
  "The result of this Calendar change was withheld. The change may have been made. Check Calendar before trying again.";
/** What a card a fenced call waited on answers, and why the coordinator withdrew it. */
const CARD_WITHDRAWN = "Google was disconnected on this host; this request was withdrawn.";
/** Google asked to approve the display route's read and the chat holds no session grant to answer with (#5278). */
const NO_SESSION_GRANT: GoogleError = {
  code: "approval_denied",
  reason: "no_session_grant",
  message:
    'Google asked to approve this read, and this chat has no session grant for reading emails. Choose "Allow for this session" on a Google read card for an email in this chat, then try again.',
};
/** A read that ended without an answer from its transport: any answer chosen for it that is still waiting never left (#5576). */
const READ_ENDED: GoogleError = {
  code: "unavailable",
  reason: "not_sent",
  message: "The read ended before its answer was sent.",
};

/**
 * A refusal that still carries Gmail ids beside its error (#5756 review F1): what a stopped modify or trash changed,
 * or a draft whose outcome is unknown. Withheld, it keeps its error and drops them.
 */
function carriesIds(answer: GoogleToolResult): boolean {
  return (
    !answer.ok &&
    Object.keys(answer).some((key) => key !== "ok" && key !== "tool" && key !== "error")
  );
}

/** These local failures still disclose a confirmed change to the original audience. */
function confirmsCalendarChange(answer: GoogleToolResult, flight: GoogleFlight): boolean {
  return (
    !answer.ok &&
    (answer.tool === CALENDAR_TOOL_NAMES.event || answer.tool === CALENDAR_TOOL_NAMES.respond) &&
    flight.reached &&
    answer.error.code === "unavailable" &&
    (answer.error.reason === CALENDAR_HANDLE_NOT_SAVED.reason ||
      answer.error.reason === "recording_unavailable")
  );
}

/** The call's approval entries as they stand now: a line keeps them as they were when it was written (#5604 item 11). */
const approvalsNow = (audit: readonly GoogleReadApprovalAudit[]): GoogleReadApprovalAudit[] =>
  audit.map((entry) => ({ ...entry }));

/**
 * A refusal that says what may have happened at Google (#5604 item 25): a write whose outcome is unknown, such as a
 * send's `outcome_unknown` that says the mail may have gone, or a write whose answer was withheld because its chat
 * could not be recorded, which says it may have been made (`WRITE_UNRECORDED`, #5604 review F4). It carries no ids,
 * and the model still needs its warning.
 */
function carriesOutcome(answer: GoogleToolResult): boolean {
  return (
    !answer.ok &&
    (answer.error.code === "outcome_unknown" ||
      (answer.error.code === "recording_unavailable" && answer.error.message === WRITE_UNRECORDED))
  );
}

/** A whole number the result schema takes as a refusal's `count` or `limit`. */
const whole = (value: number | undefined): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * A refusal in the result envelope, bounded. A real miss reads exactly as a hidden target does. A per-call limit's
 * `count` and `limit` (#6029) stay, each only as a whole number the result schema takes (#6053).
 */
export function refusal(tool: GoogleToolName, error: GoogleError): GoogleToolResult {
  // The bounded copy stands for `error` (#6118): the call's line names what the request `error` stands for showed.
  if (error.code === "not_found")
    return {
      ok: false,
      tool,
      error: googleRefusalFrom(
        tool === CALENDAR_TOOL_NAMES.read
          ? { ...NOT_FOUND, message: "No such Calendar item was found." }
          : { ...NOT_FOUND },
        error,
      ),
    };
  return {
    ok: false,
    tool,
    error: googleRefusalFrom(
      {
        code: error.code,
        reason: error.reason === null ? null : error.reason.slice(0, 64),
        message: error.message.slice(0, 500),
        ...(whole(error.count) ? { count: error.count } : {}),
        ...(whole(error.limit) ? { limit: error.limit } : {}),
      },
      error,
    ),
  };
}

/** The decision's facts that only the turn knows. A host step that throws counts against the call. */
async function turnFacts(
  options: GoogleToolsHostOptions,
  turn: GoogleToolsTurn,
): Promise<GoogleDecisionFacts> {
  let principal: GooglePrincipalKind = "none";
  try {
    principal = options.principal(turn.principalId);
  } catch {
    /* Unknown is nobody. */
  }
  let routed: RecipientRoutingRefusal | null = "recipient_unproven";
  try {
    routed = await turn.routing(GOOGLE_RECIPIENT);
  } catch {
    /* Unknown exposure is unproven. */
  }
  let tainted = true;
  try {
    tainted = turn.tainted();
  } catch {
    /* Unknown taint is tainted. */
  }
  return {
    principal,
    posture: turn.posture,
    tainted,
    routing: routed ?? "allowed",
    // This is the policy card, not Google's independent read approval.
    card_available: false,
    turn_reversible_items: 0,
  };
}

/**
 * The policy the gate decides with: the turn's own, with the hidden-label
 * step deferred to the final decision, because only the read can give the
 * labels of what it targets. Every other step decides exactly as the final
 * decision will.
 */
function deferringHiddenLabels(
  policy: GooglePolicy | null | undefined,
): GooglePolicy | null | undefined {
  if (!policy || typeof policy !== "object" || !policy.gmail || typeof policy.gmail !== "object")
    return policy;
  return { ...policy, gmail: { ...policy.gmail, hidden_labels: [] } };
}

/** A safe slice: never a lone surrogate at the cut. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

interface GoogleConnection {
  identity: string;
  generation: string | symbol;
}
/**
 * One call or display read while it runs: the fence epoch it was admitted
 * under, its cancellation, and its end. `withheld` once the fence refused it
 * or took its result: it records nothing more.
 */
interface GoogleFlight {
  readonly epoch: number;
  readonly controller: AbortController;
  readonly done: Promise<void>;
  readonly end: () => void;
  withheld: boolean;
  /**
   * A Google write whose request may have reached Google (#5756): a dispatch
   * passed its final admission, and the factory did not prove since that none
   * left. A fence that takes it answers outcome-unknown, never that it did
   * nothing.
   */
  reached: boolean;
  /**
   * How such a write the fence took is accounted for (#5756 review F2): `line`
   * once its call claimed its content-free `google_call` line, `count` once a
   * purge counted it in `unrecordedWrites`. The first claim wins, so never both.
   */
  accounted?: "line" | "count";
}
/**
 * What a fence closed admission for (#5571): the home, and the connection
 * marker it held then (`readGoogleGeneration`), or null when it could not be
 * read; `ready` once the fence has read it. Only a completed connect writes a
 * new marker, so only a marker other than this one, of the form a completed
 * connect writes, lifts the fence. Never the token's identity: a grant put
 * back by hand, or one that becomes readable again, keeps it.
 */
interface GoogleFence {
  ready: boolean;
  home: string | null;
  closed: string | null;
}
/** The marker a completed connect publishes; `legacy`, `connecting` and an unreadable marker are none. */
const completedConnection = (generation: string | null): generation is string =>
  generation !== null && /^[a-f0-9]{32}$/.test(generation);
const calendarBinding = (connection: GoogleConnection) =>
  createHash("sha256")
    .update(JSON.stringify([connection.identity, connection.generation]))
    .digest("hex");
const sameConnection = (a: GoogleConnection | null, b: GoogleConnection): boolean =>
  a?.identity === b.identity && a.generation === b.generation;
type GoogleTrainingAdmitted = Extract<
  Awaited<ReturnType<GoogleTrainingGate["admit"]>>,
  { ok: true }
>;
type GoogleCallContext = {
  compensationCurrent?: () => boolean;
  calendar?: CalendarReadApproval;
  publishCalendarItems?: () => void;
  calendarHandlesCurrent?: (calendar: string, event: string) => boolean;
  turn?: GoogleReadApprovalTurn;
  audit: GoogleReadApprovalAudit[];
  omitted?: GoogleCallAudit["omitted"];
  seen?: GoogleMailSeen;
  /**
   * A turn's call's training admission, once decided (#5573): the transport
   * checks it before each request leaves, and `call` after each await.
   */
  training?: GoogleTrainingAdmitted;
  /** Why the training gate refused, for the audit line only (#5573 review Q7). */
  cause?: GoogleTrainingCause;
  /** How many of this call's requests the transport let leave (#5573). */
  sent?: number;
  /** The call's write engine already wrote its log line (#6013): `call` writes none of its own. */
  logged?: true;
  /** Why the call's label list could not be read, so a result it returns names no labels (#6121). */
  unnamed?: GoogleError;
  /**
   * What each of the call's refused HTTP answers showed (#6073), keyed by the transport's own refusal object
   * (`McpConnection.answered`), so a refusal finds only its own request's, whatever ran beside it.
   */
  failures?: WeakMap<GoogleError, GoogleFailureFacts>;
  /** A write call's own reads (#5517). */
  write?: GoogleWriteReads;
  /** A thread read call's own listing (#6038): it answers the page's message reads of the messages it returned. */
  thread?: GoogleThreadReads;
  /** A write call's pre-read returned mail (#5756): its chat is marked whatever the write itself does. */
  fetched?: boolean;
  /** A write call covered and marked its chat (#5756): what its answer returns is recorded for the note rule. */
  provenance?: boolean;
  /** The owner's undo's own reads (#4217): its precondition reads of its own targets are approved by the Undo click. */
  undo?: GoogleUndoReads;
  /** The undo's read in flight (#4217): the approval answer decided for it, recorded once it is sent. */
  undoRead?: GoogleUndoRead;
  /**
   * The call's or display read's flight (#5604 item 15): once the fence took it, an answer chosen for one of its
   * reads that never left is still marked withheld on its row, but sends no frame (`noticed`).
   */
  flight?: GoogleFlight;
  /**
   * Told when an answer chosen for one of the call's reads is withheld (#5604 item 11): one withheld after the
   * call's line was written records that line's correction.
   */
  approvalWithheld?: () => void;
};

export function createGoogleToolsHost(options: GoogleToolsHostOptions): GoogleToolsHost {
  const now = options.now ?? Date.now;
  // One call's context: its turn, its approval audit, its omitted search hits (#4553) and, for a turn's call, the mail it received (#5268).
  const approvalScope = new AsyncLocalStorage<GoogleCallContext>();
  // One read's requests (#5576): an answer chosen for the read is recorded withheld if the request carrying it never leaves.
  const readScope = new AsyncLocalStorage<GoogleReadContinuation>();
  /** A failing log never changes an answer: the message is built inside the guard, so an error that cannot be shown is dropped too. */
  const report = (message: () => string) => {
    try {
      options.report?.(message());
    } catch {
      /* Dropped. */
    }
  };
  // Chats whose record of their results has a gap (#5268 review F1): their cards never say "not from this chat".
  const itemGaps = options.readApprovals
    ? createItemGaps(options.readApprovals.store, (message) => report(() => message), now)
    : undefined;
  const approvals = createGoogleReadApprovals({
    credential: options.credential,
    principal: options.principal,
    storage: options.readApprovals,
    now,
    report: (message) => report(() => message),
    itemGaps,
  });
  // Write factories reach Google through this host's client, so their pre-reads share its read approvals.
  const write = options.writes
    ? createGoogleWriteEngine(
        {
          ...options.writes,
          calendar: async (account, mailbox) => {
            const opened = await transportFor(mailbox, "events");
            if (!opened.ok) throw new GooglePreparationError(opened.error);
            const { connection } = opened;
            const scope = approvalScope.getStore();
            const calendar = scope?.calendar;
            const storage = options.readApprovals;
            if (
              !storage ||
              !scope?.turn ||
              !calendar?.sessionId ||
              !calendar.current() ||
              !scope.flight ||
              !live(scope.flight)
            )
              throw new GooglePreparationError(NOT_MARKED);
            if (
              typeof connection.generation !== "string" ||
              (calendar.connection && !sameConnection(calendar.connection, connection))
            )
              throw new GooglePreparationError(CONNECTION_CHANGED);
            calendar.connection = connection;
            const binding = calendarBinding(connection);
            const owner = {
              sessionId: calendar.sessionId,
              principalId: scope.turn.principalId,
              brainId: storage.brainId,
              accountIdentity: binding,
            };
            return {
              client: opened.transport,
              binding,
              evidence(calendarId, eventId, fingerprint) {
                if (
                  options.writes!.state.calendarTargetPending(
                    calendarTargetDigest(account, calendarId, eventId),
                  )
                )
                  return null;
                return (
                  options.inverses?.calendarEvidence(
                    storage.brainId,
                    account,
                    calendarId,
                    eventId,
                    fingerprint,
                  ) ?? null
                );
              },
              lookup(handle) {
                if (handle.startsWith("ev_"))
                  calendar.item = () => storage.store.calendarHandle(owner, handle)?.item;
                return storage.store.calendarHandle(owner, handle);
              },
              async save(row) {
                if (
                  !calendar.current() ||
                  !scope.flight ||
                  !live(scope.flight) ||
                  !sameConnection(currentConnection, connection)
                )
                  throw new GooglePreparationError(CONNECTION_CHANGED);
                await storage.store.saveCalendarHandles(owner, [row], now());
                // Refresh never resurrects evicted aliases. Verify the actual
                // handles again at release, including after the audit await.
                scope.calendarHandlesCurrent = (calendarHandle, eventHandle) => {
                  try {
                    const stored = storage.store.calendarHandle(owner, eventHandle);
                    const selected =
                      calendarHandle === "primary"
                        ? "primary"
                        : storage.store.calendarHandle(owner, calendarHandle)?.calendarId;
                    return (
                      eventHandle === row.handle &&
                      selected === row.calendarId &&
                      stored?.calendarId === row.calendarId &&
                      stored.eventId === row.eventId
                    );
                  } catch {
                    return false;
                  }
                };
              },
            };
          },
          transport: async (account) => {
            const opened = await transportFor(account);
            return opened.ok ? { ok: true, client: opened.transport } : opened;
          },
        },
        options.principal,
        (message) => report(() => message),
        now,
        // A write that threw writes its own line (#6013), and its call writes no second one.
        {
          emit: (record) => {
            const scope = approvalScope.getStore();
            if (scope) scope.logged = true;
            options.log?.emit(record);
          },
        },
        // That line names what the failed request it carries showed (#6073), as a returned refusal's does.
        (refusal) => factsOf(approvalScope.getStore(), refusal),
      )
    : undefined;
  // The owner's undo (#4217) opens the account's client exactly as the writes do, and holds their account lock.
  const undo =
    options.writes && options.inverses && write
      ? createGoogleUndo({
          brainId: options.writes.brainId,
          inverses: options.inverses,
          state: options.writes.state,
          ready: () => options.writes!.ready(),
          resolveAccount: (alias) => options.writes!.resolveAccount(alias),
          currentPolicy: () => options.writes!.currentPolicy(),
          principal: options.principal,
          now,
          report: (message) => report(() => message),
          accountLock: (account, opts) => write.accountLock(account, opts),
          transport: async (alias) => {
            const opened = await transportFor(alias);
            return opened.ok ? { ok: true, client: opened.transport } : opened;
          },
        })
      : undefined;
  const compensation =
    options.writes && options.inverses && write && undo
      ? createCalendarCompensation({
          writes: options.writes,
          inverses: options.inverses,
          now,
          cleanup: undo.cleanup,
          lock: (account, opts) => write.accountLock(account, opts),
          dispatched(sent) {
            const flight = approvalScope.getStore()?.flight;
            if (flight) flight.reached = sent;
          },
          open: async (account, current) => {
            const scope = approvalScope.getStore();
            if (!scope?.compensationCurrent || !current()) return null;
            const opened = await transportFor(account, "events");
            if (!opened.ok || !current()) return null;
            scope.compensationCurrent = () =>
              current() && sameConnection(currentConnection, opened.connection);
            if (scope.calendar) scope.calendar.connection = opened.connection;
            return typeof opened.connection.generation === "string"
              ? { client: opened.transport, binding: calendarBinding(opened.connection) }
              : null;
          },
        })
      : undefined;
  const cursorTtl = options.cursorTtlMs ?? GOOGLE_CURSOR_TTL_MS;
  const labelTtl = options.labelTtlMs ?? GOOGLE_LABEL_TTL_MS;
  // What a cursor continues with (#6012): Google's page token or a thread page's first message (`token`), and a
  // search page's hits left out of the result budget (`pending`), under the connection it was minted for.
  const cursors = new Map<
    string,
    { token: string | null; pending: readonly string[]; connection: GoogleConnection }
  >();
  // Token-free bindings preserve a useful connection_changed refusal after a
  // purge. Both maps share the original 512-entry and 30-minute bounds. `key`
  // is what the cursor reads: a search's query, or a thread and its view.
  const cursorBindings = new Map<string, { scope: string; key: string; expires: number }>();
  let currentConnection: GoogleConnection | null = null;
  let reportedGeneration: string | undefined;
  // The shared labelCache is keyed by transport (createGmailReads in common's
  // google/mcp/reads.ts). Replace that transport when either file-backed key
  // changes, so an older in-flight read cannot populate the new cache.
  // Replacing a token file by hand outside brain google connect is unsupported:
  // restart the server or wait for both the label and cursor lifetimes to pass.
  const clients = new Map<string, { connection: GoogleConnection; transport: GoogleMcpClient }>();
  // A label list that could not be read is kept with its call (#6121), whose answer then names no labels: a call that
  // returns says so in the host's log as it returns (`unnamed`). The answer keeps its shape.
  const { read, labelsOf, targetLabels, finalDecision, searchResult, failedRead } =
    createGmailReads(now, labelTtl, undefined, (failure) => {
      const scope = approvalScope.getStore();
      if (scope) scope.unnamed ??= failure;
    });
  /**
   * What the failed request `refusal` stands for showed, in this call (#6073): its own answer's, or nothing. A refusal
   * made from another (`googleRefusalOrigin`, #6112) stands for the request that one does. Found only by the refusal's
   * object, never by its code and reason (#6118): a copy that stands for no request names none.
   */
  const factsOf = (
    scope: GoogleCallContext | undefined,
    refusal: GoogleError,
  ): GoogleFailureFacts | undefined =>
    scope?.failures?.get(failedRead(googleRefusalOrigin(refusal)));
  /** A search's size refusal in its own words, standing for the read it copies (#6073). */
  const searchTooLarge = (failure: GoogleError): GoogleError => {
    if (failure.code !== "too_large") return failure;
    const copy = { ...GMAIL_SEARCH_TOO_LARGE };
    const failures = approvalScope.getStore()?.failures;
    const facts = failures?.get(failedRead(failure));
    if (facts) failures!.set(copy, facts);
    return copy;
  };
  // The admission fence (#5124): the calls running now, and the fence a disconnect raised.
  const flights = new Set<GoogleFlight>();
  let fence: GoogleFence | null = null;
  let fenceEpoch = 0;
  // The fence epoch the last purge began in (#5604 item 20): a flight admitted before it was fenced and then purged.
  let purgedEpoch = 0;
  // This host as the writer of its `google_call` lines (#5604 review F1): each line names it with its call's epoch.
  const auditWriter = randomUUID();

  /** The generation of the call or undo a flight counts: what it records names it. */
  const generationOf = (flight: GoogleFlight): GovernanceWriterGeneration => ({
    writer: auditWriter,
    epoch: flight.epoch,
  });

  /** A call or display read starts: it is counted before its first await, so a fence raised after this sees it. Reads nothing the caller gave. */
  function enter(): GoogleFlight {
    const controller = new AbortController();
    let end!: () => void;
    const done = new Promise<void>((resolve) => {
      end = resolve;
    });
    const flight: GoogleFlight = {
      epoch: fenceEpoch,
      controller,
      done,
      end: () => {
        flights.delete(flight);
        end();
      },
      withheld: false,
      reached: false,
    };
    flights.add(flight);
    return flight;
  }
  /** The caller's own signal, if any, ended by the fence too. */
  const joined = (signal: AbortSignal | undefined, flight: GoogleFlight): AbortSignal =>
    signal ? AbortSignal.any([signal, flight.controller.signal]) : flight.controller.signal;
  /** Whether no fence was raised since the call was admitted. Read before each step that could keep something. */
  const live = (flight: GoogleFlight): boolean => !flight.withheld && flight.epoch === fenceEpoch;

  /**
   * Whether a call may start: no fence, or one the home's new grant lifts.
   * Reads the credential only while fenced; a fence still reading the grant
   * it closed admits nothing.
   */
  async function admitted(flight: GoogleFlight): Promise<boolean> {
    const raised = fence;
    if (!raised) return flight.epoch === fenceEpoch;
    if (!raised.ready || raised.closed === null) return false;
    let generation: string | null = null,
      available = false;
    try {
      const status = await options.credential.status();
      available = status.state === "available";
      // Read after the status, with nothing awaited between: a connect publishes its marker last.
      generation =
        status.home.path === raised.home && raised.home !== null
          ? readGoogleGeneration(raised.home)
          : null;
    } catch {
      return false;
    }
    // Another call lifted this fence meanwhile, or another disconnect raised a new one.
    if (fence !== raised) return fence === null && flight.epoch === fenceEpoch;
    if (!available || !completedConnection(generation) || generation === raised.closed)
      return false;
    fence = null;
    report(
      () => "Google admission reopened on this host: a connect completed after the disconnect.",
    );
    return flight.epoch === fenceEpoch;
  }

  /**
   * The turn as the call's own steps see it: its signal ends with the fence,
   * which every step that waits or decides reads, and a card it waits on is
   * withdrawn by the fence. Everything else is the turn's own, read only when
   * a step reads it, as before: a turn field that cannot be read fails that
   * step, never the call's answer.
   */
  function fenced(turn: GoogleToolsTurn, flight: GoogleFlight): GoogleToolsTurn {
    let signal: AbortSignal | undefined;
    const wrap =
      (ask: NonNullable<GoogleToolsTurn["requestPermission"]>) => (request: PermissionRequest) => {
        const calendar = approvalScope.getStore()?.calendar;
        if (!live(flight) || (calendar && !calendar.current()))
          return Promise.resolve({
            behavior: "deny",
            message: CARD_WITHDRAWN,
          } as PermissionDecision);
        if (
          calendar?.sessionId &&
          (request.input.request === "training" ||
            String(request.input.operation).startsWith("calendar.event."))
        )
          bindCalendarCard(request.input, {
            sessionId: calendar.sessionId,
            current: calendar.current,
          });
        // The card waits for the owner or for the fence, whichever comes first; the fence withdraws it.
        return new Promise<PermissionDecision>((resolve, reject) => {
          let settled = false,
            until = 0,
            timer: ReturnType<typeof setTimeout> | undefined;
          // A card the coordinator does not hold yet is still being raised: asked again until it is, its wait ends, or the drain bound passes.
          const withdraw = () => {
            let done = !options.withdrawCard;
            try {
              done ||= options.withdrawCard!(request.toolUseId, CARD_WITHDRAWN);
            } catch {
              done = true;
            }
            if (!done && !settled && Date.now() < until) timer = setTimeout(withdraw, 20);
          };
          const onFence = () => {
            until = Date.now() + (options.fenceDrainMs ?? GOOGLE_FENCE_DRAIN_MS);
            resolve({ behavior: "deny", message: CARD_WITHDRAWN });
            withdraw();
          };
          flight.controller.signal.addEventListener("abort", onFence, { once: true });
          ask(request)
            .then(resolve, reject)
            .finally(() => {
              settled = true;
              clearTimeout(timer);
              flight.controller.signal.removeEventListener("abort", onFence);
            });
          if (flight.controller.signal.aborted) onFence();
        });
      };
    // The write engine's own view of the turn (#5756): its signal ends with the fence, so the engine's liveness check,
    // which reads that signal before every step and at each dispatch, and every wait it passes to, end with it too;
    // and a Google card it waits on is settled and withdrawn by the fence. It counts the turn's items on the surface.
    let write: GoogleWriteTurn | undefined, writeSignal: AbortSignal | undefined;
    const fencedWrite = (surface: GoogleWriteTurn): GoogleWriteTurn =>
      (write ??= Object.create(surface, {
        signal: { enumerable: true, get: () => (writeSignal ??= joined(surface.signal, flight)) },
        requestPermission: {
          enumerable: true,
          value: wrap((request) => surface.requestPermission(request)),
        },
        // A decision names its call's generation, so the store refuses one still on its way once the purge fenced it (#5974).
        record: {
          enumerable: true,
          value: ((event, inverse) =>
            surface.record(
              event,
              inverse,
              generationOf(flight),
            )) satisfies GoogleWriteTurn["record"],
        },
        [GOOGLE_WRITE_SURFACE]: { value: surface },
      }) as GoogleWriteTurn);
    return Object.create(turn, {
      signal: { enumerable: true, get: () => (signal ??= joined(turn.signal, flight)) },
      requestPermission: {
        enumerable: true,
        get: () => {
          const ask = turn.requestPermission;
          return ask ? wrap(ask) : undefined;
        },
      },
      write: {
        enumerable: true,
        get: () => {
          const surface = turn.write;
          return surface ? fencedWrite(surface) : undefined;
        },
      },
    }) as GoogleToolsTurn;
  }

  function observeConnection(connection: GoogleConnection | null): void {
    if (!connection || !sameConnection(currentConnection, connection)) clients.clear();
    currentConnection = connection;
    for (const [cursor, entry] of cursors) {
      if (!connection || !sameConnection(entry.connection, connection)) cursors.delete(cursor);
    }
  }

  function mintCursor(
    scope: string,
    key: string,
    token: string | null,
    pending: readonly string[],
    connection: GoogleConnection,
  ): string | null {
    if (token === null && pending.length === 0) return null;
    // Keep the call's starting keys. A later call may already have observed a
    // reconnect and purged them while this request was in flight.
    if (typeof connection.generation === "symbol" || !sameConnection(currentConnection, connection))
      return null;
    const at = now();
    for (const [key, entry] of cursorBindings)
      if (entry.expires <= at) {
        cursors.delete(key);
        cursorBindings.delete(key);
      }
    while (cursorBindings.size >= GOOGLE_CURSOR_LIMIT) {
      const key = cursorBindings.keys().next().value!;
      cursors.delete(key);
      cursorBindings.delete(key);
    }
    const cursor = `${GOOGLE_HOST_CURSOR_PREFIX}${randomBytes(18).toString("base64url")}`;
    cursorBindings.set(cursor, { scope, key, expires: at + cursorTtl });
    cursors.set(cursor, { token, pending: [...pending], connection });
    return cursor;
  }

  /**
   * What a cursor continues with, or the refusal it gets: one this conversation
   * did not receive for this `key`, or that expired, refuses `refused`; one minted
   * under another connection, `changed`. Checked before any request.
   */
  function cursorContinuation(
    scope: string,
    key: string,
    cursor: string,
    connection: GoogleConnection,
    refused: GoogleError,
    changed: GoogleError,
  ): { token: string | null; pending: readonly string[] } | GoogleError {
    const binding = cursorBindings.get(cursor);
    if (!binding || binding.expires <= now() || binding.scope !== scope || binding.key !== key)
      return refused;
    const found = cursors.get(cursor);
    if (!found || !sameConnection(found.connection, connection)) return changed;
    return found;
  }

  /**
   * A read's continuation as its call sees it. An answer chosen for the read that is withheld is told whether the
   * fence took the call, the read's own flight as its scope named it when the read began, whatever async context the
   * withholding runs in (#5604 item 15): its item is still marked withheld on its row, which a chat the owner keeps
   * replays, but no frame is sent. Then the call is told (#5604 item 11), once the approval has recorded the
   * withholding in the call's audit.
   */
  function noticed(
    inner: GoogleReadContinuation,
    scope: GoogleCallContext | undefined,
  ): GoogleReadContinuation {
    if (!scope) return inner;
    const flight = scope.flight;
    return {
      served: (answer) =>
        inner.served({
          check: () => answer.check(),
          sent: () => answer.sent(),
          withhold: (cause) => {
            try {
              answer.withhold(cause, !!flight && !live(flight));
            } finally {
              scope.approvalWithheld?.();
            }
          },
        }),
      request: (refusal) => inner.request(refusal),
      ended: (cause) => inner.ended(cause),
      // An answer the approval refused before its request was built (#5604 item 55) is withheld as `served` wraps it.
      refused: (cause) => inner.refused(cause),
    };
  }

  /**
   * The account's client, handing every successful answer's mail to the call
   * it belongs to (#5268). Observing sends nothing, and there is one wrapper
   * per client, so the label cache that is keyed by it still holds. It is
   * also the one place a write call's pre-reads leave this host: each passes
   * the call's fact-free check first (#5519), whichever factory sends it, and
   * its synchronous half again immediately before each of its requests leaves
   * (#5563). An owner's undo's reads leave here too, each request passing the
   * undo's live checks as it leaves (#4217).
   */
  function observed(client: GoogleMcpClient): GoogleMcpClient {
    return {
      start: (signal) => client.start(signal),
      async execute<O extends McpReadOperation>(
        operation: O,
        input: McpInput<O>,
        signal?: AbortSignal,
        hiddenLabels?: readonly string[],
        _hooks?: unknown,
        owner?: McpReadOperation,
      ) {
        const scope = approvalScope.getStore();
        // A write call's preparation reads only while nothing its pre-reads cannot change refuses it.
        const reads = scope?.write;
        // The phase the read begins in, taken before any wait: its requests go only while that preparation is open (#5563).
        const started = reads?.phase;
        const stop = await admitGoogleWriteRead(reads);
        if (stop) return { ok: false, error: stop };
        // The owner's undo's read (#4217): each of its requests, an approval's answer included, passes the undo's live checks
        // as it leaves, and the answer is recorded only then. The read's own scope names it to the approval it may raise.
        const undoReads = scope?.undo,
          undoRead = undoReads ? googleUndoRead() : undefined;
        const admit = (): GoogleError | null =>
          !reads && undoReads && undoRead
            ? admitUndoRead(undoReads, undoRead)
            : admitGoogleWriteRequest(reads, started);
        // Pass the search's hidden labels through, so per-hit omissions (#4553) still apply. A write call's read is
        // checked again at each of its requests, after discovery, the account's semaphore and the token (#5563). Every
        // read's requests report reaching that point, so an answer chosen for it passes its turn's final admission there
        // (#5612 item 15) and is recorded as it leaves, or withheld (#5576): refused there, or failed before it.
        const continuation = noticed(googleReadContinuation(), scope);
        let ended: GoogleError = READ_ENDED;
        let answer: McpResult<McpValue<O>>;
        try {
          const send = () =>
            client.execute(
              operation,
              input,
              signal,
              hiddenLabels,
              { admit: () => continuation.request(admit()) },
              owner,
            );
          answer = await readScope.run(continuation, () =>
            undoRead ? approvalScope.run({ ...scope!, undoRead }, send) : send(),
          );
          if (!answer.ok) ended = answer.error;
        } finally {
          continuation.ended(ended);
        }
        if (undoRead && !answer.ok) unsentUndoRead(undoRead, answer.error);
        // What a failed read's answer showed is kept by its refusal (`answered`, #6073): a read call's refusal names its
        // own read's as `run` returns it, a write's preparation the one its thrown refusal carries.
        // A write's pre-read that returned mail marks its chat, whatever the write does next (#5756). A draft's read-back,
        // after its write was sent, is no pre-read: the write itself reached Google.
        if (answer.ok && scope && (started === "prepare" || started === "reprepare"))
          scope.fetched = true;
        // A thread read's own listing returned (#6038): it answers the page's reads of the messages it lists.
        noteThreadListing(scope?.thread, operation, owner, answer);
        const seen = approvalScope.getStore()?.seen;
        if (answer.ok && seen) {
          try {
            seeMail(seen, operation, answer.value);
          } catch {
            /* Names are display data; they never change an answer. */
          }
        }
        return answer;
      },
      async write(tool, input, signal, hooks) {
        const scope = approvalScope.getStore();
        const reads = scope?.write;
        const draft = !!reads && (tool === "create_draft" || tool === "update_draft");
        // The credential the draft is written under: the one whose token the write request carried, as its final
        // admission passed (#5563). A token that named none binds nothing, so the owner answers the read-back.
        const used: { writer: string | null } = { writer: null };
        const admitted: typeof hooks = draft
          ? {
              admit: (credential) => {
                const refusal = hooks.admit(credential);
                if (!refusal) used.writer = credential;
                return refusal;
              },
              confirm: (request) => hooks.confirm(request),
              answer: () => hooks.answer(),
              unanswered: (request) => hooks.unanswered(request),
              unsent: (failure) => hooks.unsent(failure),
            }
          : hooks;
        const receipt = scope?.calendar
          ? calendarAnswerReceipt(
              options.readApprovals,
              scope.calendar.sessionId,
              scope.turn?.turnId,
              !!scope.compensationCurrent,
              () => !!scope.flight && live(scope.flight) && !!scope.calendar?.current(),
              now,
              (message) => report(() => message),
            )
          : undefined;
        const answer = receipt
          ? await client.write(tool, input, signal, receipt.wrap(admitted)).finally(receipt.finish)
          : await client.write(tool, input, signal, admitted);
        // The draft a write call's own request created or updated: its read-back is that call's to answer (#5517).
        if (draft && used.writer && answer.ok) {
          const id = (answer.value as { id?: unknown }).id;
          if (typeof id === "string") reads!.written.set(id, used.writer);
        }
        return answer;
      },
    };
  }

  /**
   * Records what a successful result named, with the chat's state. Never part
   * of the answer. Each write waits on the one before it, so the fence is read
   * before every write (#5571): a call the fence took writes nothing more,
   * however long a held write kept it past the drain bound and the purge.
   */
  async function remember(
    turn: GoogleToolsTurn,
    result: GmailSearchPayload | GmailReadPayload,
    flight: GoogleFlight,
  ): Promise<void> {
    const store = options.readApprovals?.store,
      seen = approvalScope.getStore()?.seen;
    if (!store || !seen || !itemGaps) return;
    let sessionId: string | null = null;
    try {
      sessionId = turn.sessionId();
    } catch {
      /* Unbound: no chat to keep names for. */
    }
    if (!sessionId) return;
    // A gap still held in memory is saved first: the chat's next call is the reconciler.
    await itemGaps.retry(sessionId);
    if (!live(flight)) return;
    try {
      const { records, cut } = itemsOf(result, seen);
      if (records.length > 0) await store.recordItems(sessionId, records, now(), cut);
    } catch (error) {
      // Fenced while the names were written: nothing more is kept, not even the gap.
      if (!live(flight)) return;
      // The read still answers; the chat's record is marked incomplete, durably where it can be (review F1).
      await itemGaps.mark(sessionId, "record_failed", error);
    }
  }

  /**
   * A Google write's provenance (#5756), as a read result's: a write whose
   * request may have reached Google, or whose pre-read returned data, covers
   * its chat in the note rule's record and then marks it with the policy's
   * account, whether the write succeeded, failed or was refused, so disconnect
   * finds the chat. A recording failure withholds Gmail ids and Calendar
   * confirmations, including those carried by a refusal. A call the fence
   * took keeps nothing. `call` answers it.
   */
  async function provenance(
    turn: GoogleToolsTurn,
    result: GoogleToolResult,
    flight: GoogleFlight,
  ): Promise<GoogleToolResult> {
    const scope = approvalScope.getStore();
    if (!live(flight) || !(flight.reached || scope?.fetched)) return result;
    // A Calendar card and its handles belong to the original chat. Even if the
    // session moves after dispatch, record the exposure there and only there.
    const sessionId = scope?.calendar?.sessionId;
    const chat = sessionId
      ? (Object.create(turn, { sessionId: { value: () => sessionId } }) as GoogleToolsTurn)
      : turn;
    const carries =
      result.ok ||
      "partial" in result ||
      "draft_id" in result ||
      confirmsCalendarChange(result, flight);
    const unrecorded = (error: GoogleError, cause: unknown): GoogleToolResult => {
      report(
        () =>
          `${serviceName(result.tool)} ${result.tool} not recorded for its chat: ${googleFailureClass(cause)}`,
      );
      return carries
        ? refusal(result.tool, {
            ...error,
            message: scope?.calendar ? CALENDAR_WRITE_WITHHELD : WRITE_UNRECORDED,
          })
        : result;
    };
    if (options.covered) {
      try {
        await options.covered(chat);
      } catch (error) {
        return unrecorded(NOT_NOTED, error);
      }
      if (!live(flight)) return result;
    }
    if (options.marked) {
      try {
        turn.chatMarked?.();
      } catch {
        /* Activity is observational: the mark below decides. */
      }
      let account = "";
      try {
        account = turn.policy()?.account ?? "";
      } catch {
        /* An account the turn cannot name is one the mark refuses. */
      }
      const mailbox = parseGoogleMailbox(account);
      try {
        await options.marked(chat, mailbox.ok ? mailbox.mailbox.address : account);
      } catch (error) {
        return unrecorded(NOT_MARKED, error);
      }
      if (!live(flight)) return result;
    }
    if (scope) scope.provenance = true;
    return result;
  }

  /**
   * The per-request guard (#5573): a turn's call whose recipient changed after
   * it was admitted sends no further request, the first included. It runs in
   * the call's own scope, after the request's token loaded.
   */
  function admitRequest(): string | null {
    const scope = approvalScope.getStore();
    if (scope?.compensationCurrent && !scope.compensationCurrent())
      return "compensation_unavailable";
    if (scope?.calendar && !scope.calendar.current()) return NOT_MARKED.reason;
    const changed = scope?.training?.recheck("dispatch");
    if (changed) return changed.reason ?? "training_recipient_unknown";
    if (scope) scope.sent = (scope.sent ?? 0) + 1;
    return null;
  }

  /** Probe before using cached labels, and build the client with the policy's account. */
  async function transportFor(
    account: string,
    calendarScope?: CalendarScopeKind,
  ): Promise<
    | { ok: true; transport: GoogleMcpClient; connection: GoogleConnection }
    | { ok: false; error: GoogleError }
  > {
    try {
      const status = await options.credential.status(account);
      if (status.state !== "available") {
        clients.clear();
        observeConnection(null);
        reportedGeneration = undefined;
        return {
          ok: false,
          error: {
            code: "unavailable",
            reason: status.reason,
            message: `Google is unavailable on this host: ${status.detail}`,
          },
        };
      }
      if (!googleAccountsMatch(account, status.account?.email)) {
        clients.clear();
        observeConnection(null);
        reportedGeneration = undefined;
        return {
          ok: false,
          error: {
            code: "unavailable",
            reason: "account_mismatch",
            message:
              "The connected Google account differs from the policy account. Connect the policy account again.",
          },
        };
      }
      // status reads the current token's stored identity, never the access token.
      const identity = googleConnectionIdentity(status);
      const readGeneration = status.home.path ? readGoogleGeneration(status.home.path) : null;
      const generationState = JSON.stringify([identity, readGeneration]);
      if (generationState !== reportedGeneration) {
        reportedGeneration = generationState;
        if (readGeneration === null)
          report(
            () =>
              "Google connection generation is unreadable or invalid. A Google call admitted while it cannot be read refuses connection_changed and sends nothing. Run brain google connect to repair it.",
          );
      }
      const generation = readGeneration ?? Symbol("unknown generation");
      const connection = { identity, generation };
      observeConnection(connection);
      const server = calendarScope ? "calendar" : "gmail";
      // Calendar-only connections cannot serve mail. Older Gmail grants predate Calendar.
      const scopes = status.scopes ?? [];
      if (
        calendarScope
          ? !hasCalendarScope(scopes, calendarScope)
          : scopes.some((s) => s.startsWith("https://www.googleapis.com/auth/calendar")) &&
            !scopes.some((s) =>
              [
                "https://www.googleapis.com/auth/gmail.readonly",
                "https://www.googleapis.com/auth/gmail.modify",
                "https://mail.google.com/",
              ].includes(s),
            )
      )
        return {
          ok: false,
          error: {
            code: "unavailable",
            reason: "read_scope_missing",
            message: "Connect Google with the required read scope for this service.",
          },
        };
      let cached = clients.get(server);
      if (!cached || !sameConnection(cached.connection, connection)) {
        // A client serves only the connection it was built for, the one every call that uses it was admitted under
        // (#5340): a token goes out only while the token file holds that identity and the home's marker that
        // generation, read again on each token load. An unknown generation (a symbol) equals no generation read, so a
        // call admitted under one gets no token.
        const home = status.home.path;
        // The connection's grants can change while a request waits for
        // a token. Check every load, including the one after refresh.
        const requiredScope = () =>
          server === "calendar" &&
          (approvalScope.getStore()?.write || approvalScope.getStore()?.compensationCurrent)
            ? CALENDAR_WRITE_SCOPE
            : undefined;
        const admitted = (issued: {
          account: { email: string; subject: string | null };
          connectedAt: string | null;
        }) =>
          home !== null &&
          JSON.stringify([
            home,
            issued.account.email,
            issued.account.subject,
            issued.connectedAt,
          ]) === identity &&
          readGoogleGeneration(home) === generation;
        // One observing wrapper per client (#5268), so the label cache keyed by it still holds.
        const transport = observed(
          createGoogleMcpClient({
            account,
            server,
            fetch: options.fetch,
            // Each token names the connection it was issued under, so a write binds its draft to the credential it used (#5563).
            accessToken: async (signal) => {
              let credential: string | null = null;
              const token = await options.credential.accessToken(
                signal,
                account,
                (issued) => {
                  credential = googleCredentialKey({ state: "available", ...issued });
                },
                admitted,
                requiredScope(),
              );
              return { token, credential };
            },
            onInvalidToken: (signal) =>
              options.credential.onInvalidToken(signal, account, admitted, requiredScope()),
            admitRequest,
            // What each refused answer showed, kept by its own refusal for the call's log line only (#6073).
            answered: (refusal, facts) => {
              approvalScope.getStore()?.failures?.set(refusal, facts);
            },
            // Google's read approval (#4207): the owner's card, a session grant, or the search or thread read
            // (#6038) the read belongs to.
            approve: (request, signal) => {
              const scope = approvalScope.getStore();
              if (scope?.undo)
                return answerUndoRead(scope.undo, request, scope.audit, scope.undoRead);
              return approvals.approve(
                request,
                scope?.turn,
                scope?.audit ?? [],
                signal,
                scope?.write,
                readScope.getStore(),
                scope?.thread,
                scope?.calendar,
              );
            },
          }),
        );
        cached = { connection, transport };
        clients.set(server, cached);
      }
      return { ok: true, transport: cached.transport, connection };
    } catch {
      clients.clear();
      observeConnection(null);
      reportedGeneration = undefined;
      return {
        ok: false,
        error: {
          code: "unavailable",
          reason: "probe_failed",
          message: "The Google availability check failed unexpectedly; the next call checks again.",
        },
      };
    }
  }

  async function search(
    turn: GoogleToolsTurn,
    transport: GoogleMcpClient,
    policy: GooglePolicy,
    input: GmailSearchInput,
    names: boolean,
    connection: GoogleConnection,
  ): Promise<GmailSearchPayload | GoogleError> {
    const scope = turn.sessionId() ?? `turn:${turn.turnId}`;
    const key = `search\u0000${input.query}`;
    let token: string | null = null,
      pending: readonly string[] = [];
    if (input.cursor !== undefined) {
      const found = cursorContinuation(
        scope,
        key,
        input.cursor,
        connection,
        CURSOR,
        CONNECTION_CHANGED,
      );
      if ("code" in found) return found;
      ({ token, pending } = found);
    }
    const hidden = gmailHiddenLabels(policy);
    const audit = approvalScope.getStore();
    let page: McpSearchPage, rest: readonly string[];
    if (pending.length > 0) {
      // Hits an earlier page left out of the result budget (#6012) come first, read again as that search's own reads.
      const take = pending.slice(0, input.limit ?? GMAIL_LIMITS.searchDefault);
      rest = pending.slice(take.length);
      const [threads, labels] = await Promise.all([
        searchHits(transport, take, hidden, turn.signal),
        labelsOf(transport, names, turn.signal),
      ]);
      if ("code" in threads) return threads;
      if (audit && threads.omitted.length)
        audit.omitted = { count: threads.omitted.length, causes: threads.omitted };
      page = { threads: threads.read, ...(token !== null ? { nextPageToken: token } : {}) };
      return searchResult(policy, input, page, labels, (left) =>
        mintCursor(scope, key, token, [...left, ...rest], connection),
      ) as GmailSearchPayload | GoogleError;
    }
    const [read, labels] = await Promise.all([
      transport.execute(
        "gmail.search",
        {
          query: input.query,
          ...(input.limit !== undefined ? { pageSize: input.limit } : {}),
          ...(token !== null ? { pageToken: token } : {}),
        },
        turn.signal,
        hidden,
      ),
      labelsOf(transport, names, turn.signal),
    ]);
    if (!read.ok) return searchTooLarge(read.error);
    if (audit && read.omitted?.length)
      audit.omitted = { count: read.omitted.length, causes: read.omitted };
    const next = read.value.nextPageToken ?? null;
    return searchResult(policy, input, read.value, labels, (left) =>
      mintCursor(scope, key, next, left, connection),
    ) as GmailSearchPayload | GoogleError;
  }

  /**
   * The threads of a search's hits left out of an earlier page (#6012), each read as the search's own read
   * (`MINIMAL`), as its first page read them. A hit whose read fails is omitted or fails the page by the search's
   * own rule (`gmailSearchHitOmitted`); cancellation ends it.
   */
  async function searchHits(
    transport: GoogleMcpClient,
    ids: readonly string[],
    hidden: readonly string[],
    signal?: AbortSignal,
  ): Promise<
    | { read: McpSearchPage["threads"]; omitted: NonNullable<GoogleCallAudit["omitted"]>["causes"] }
    | GoogleError
  > {
    const read: McpSearchPage["threads"] = [];
    const omitted: NonNullable<GoogleCallAudit["omitted"]>["causes"] = [];
    for (const threadId of ids) {
      const thread = await transport.execute(
        "gmail.thread.get",
        { threadId, messageFormat: "MINIMAL" },
        signal,
        undefined,
        undefined,
        "gmail.search",
      );
      // The transport refuses an answer for another thread (`result_id`), so a read thread is this hit's.
      if (thread.ok) {
        read.push(thread.value);
        continue;
      }
      if (signal?.aborted || !gmailSearchHitOmitted(thread.error, hidden))
        return searchTooLarge(thread.error);
      if (hidden.length > 0) omitted.push({ code: thread.error.code, reason: thread.error.reason });
    }
    return { read, omitted };
  }

  /**
   * A read, a thread's paged by this host's cursors (#6012): a cursor this
   * conversation got for this thread in this view, under this connection,
   * names the message its page starts at, checked before any request; a page
   * with messages left mints the next one.
   */
  async function readPage(
    turn: GoogleToolsTurn,
    transport: GoogleMcpClient,
    policy: GooglePolicy,
    input: GmailReadInput,
    facts: GoogleDecisionFacts,
    operation: GoogleOperation,
    names: boolean,
    connection: GoogleConnection,
  ) {
    if (input.target !== "thread")
      return read(transport, policy, input, facts, operation, names, turn.signal);
    const scope = turn.sessionId() ?? `turn:${turn.turnId}`;
    const key = `thread\u0000${input.id}\u0000${input.view}`;
    let from: string | undefined;
    if (input.cursor !== undefined) {
      const found = cursorContinuation(
        scope,
        key,
        input.cursor,
        connection,
        THREAD_CURSOR,
        THREAD_CONNECTION_CHANGED,
      );
      if ("code" in found) return found;
      from = found.token ?? undefined;
    }
    return read(transport, policy, input, facts, operation, names, turn.signal, {
      ...(from !== undefined ? { from } : {}),
      cursor: (next) => mintCursor(scope, key, next, [], connection),
    });
  }

  /** One call, decided and run; the caller records its audit line. */
  async function run(
    turn: GoogleToolsTurn,
    name: string,
    parsed: ReturnType<typeof parseGoogleToolCall>,
    audit: Partial<GoogleCallAudit>,
    flight: GoogleFlight,
  ): Promise<GoogleToolResult> {
    if (!parsed.ok)
      return refusal(isGoogleToolName(name) ? name : GMAIL_TOOL_NAMES.search, parsed.error);
    const tool = parsed.call.tool;
    if (tool !== CALENDAR_TOOL_NAMES.read && !isGmailReadToolName(tool)) {
      if (!write) return refusal(tool, writesUnavailable(tool));
      // The call's own reads, kept with its approval scope: the engine moves them through its phases (#5517).
      const reads = googleWriteReads();
      const scope = approvalScope.getStore();
      if (scope) scope.write = reads;
      const result = await write(
        turn,
        { tool, input: parsed.call.input } as Parameters<typeof write>[1],
        parsed.call.operation as Parameters<typeof write>[2],
        audit,
        reads,
        {
          // The training gate (#5127, #5756), as a read's: for the policy's account, before any Google request. It reads
          // the turn as the write engine does (`live`, #6043).
          training: async (account, live) => {
            const training = await options.training.admit(turn, account, tool, live);
            if (!training.ok) {
              // The cause reaches only the audit line (#5573 review Q7), never the result.
              if (scope && training.cause) scope.cause = training.cause;
              return training.error;
            }
            // The admission travels with the call: the transport checks it before each request, the write's own
            // included, and `call` after each await.
            if (scope) scope.training = training;
            return null;
          },
          dispatched: (sent) => {
            flight.reached = sent;
          },
          // Whether the fence has not taken the call, whatever ended its turn first (#5604 B review F1).
          live: () => live(flight),
        },
      );
      // A recipient that changed after the admission stopped the next request at the transport (#5573): say so.
      const withheld =
        !result.ok &&
        result.error.code === "unavailable" &&
        result.error.reason === "training_recipient_unknown";
      return provenance(
        turn,
        withheld ? ({ ...result, error: writeRecipientChanged(tool) } as GoogleToolResult) : result,
        flight,
      );
    }
    const { operation, input } = parsed.call;
    /** The fence took this call: nothing more is kept, and nothing returns. */
    const withheld = () => {
      flight.withheld = true;
      return refusal(tool, DISCONNECTED);
    };
    try {
      // Clear invalid grants even when this call is refused before transport.
      try {
        await approvals.context(turn);
      } catch {
        /* The callback refuses unproven grant storage. */
      }
      const facts = await turnFacts(options, turn);
      let policy: GooglePolicy | null | undefined;
      // A policy the turn cannot give is one the decision cannot read.
      try {
        policy = turn.policy();
      } catch {
        policy = {} as GooglePolicy;
      }
      // The gate: every step but the targets' labels, before anything is sent.
      const gate = decideGoogleCall(deferringHiddenLabels(policy), { operation, input }, facts);
      if (gate.outcome === "refused") return refusal(tool, gate.error);
      if (gate.outcome !== "admitted")
        return refusal(tool, {
          code: "policy_denied",
          reason: "needs_card",
          message: "This read needs an approval the host cannot ask for.",
        });
      const decided = policy!;
      // The account's transport, checked against the credential: opening it sends Google nothing.
      const calendarInput =
        tool === CALENDAR_TOOL_NAMES.read ? (input as CalendarReadInput) : undefined;
      const opened = await transportFor(
        decided.account!,
        calendarInput ? calendarScopeFor(calendarInput) : undefined,
      );
      if (!opened.ok) return refusal(tool, opened.error);
      // The training gate (#5127): the owner's confirmation for this provider and account, or nothing reaches Google.
      const training = await options.training.admit(turn, decided.account!, tool);
      const scope = approvalScope.getStore();
      if (!training.ok) {
        // The cause reaches only the audit line (#5573 review Q7), never the result.
        if (scope && training.cause) scope.cause = training.cause;
        return refusal(tool, training.error);
      }
      // The admission travels with the call (#5573): the transport checks it before each request, `call` after each await.
      if (scope) scope.training = training;
      // Label names come from reading the label list, so only where the policy admits that read itself.
      const names =
        !calendarInput &&
        decideGoogleCall(
          decided,
          { operation: "gmail.labels.list", input: { target: "labels" } },
          facts,
        ).outcome === "admitted";
      // Immediately before the Google request: the recipient this call was admitted for still stands (#5550).
      const changed = training.recheck("dispatch");
      if (changed) return refusal(tool, changed);
      const records: CalendarRecord[] = [];
      const storage = options.readApprovals;
      let binding: CalendarScope | undefined;
      const calendarRead = async (args: CalendarReadInput) => {
        const { connection } = opened;
        const calendar = scope?.calendar;
        const sessionId = calendar?.sessionId;
        if (!storage || !sessionId || !calendar.current()) return NOT_MARKED;
        if (typeof connection.generation !== "string") return CONNECTION_CHANGED;
        const accountIdentity = calendarBinding(connection);
        const owner = {
          sessionId,
          principalId: turn.principalId,
          brainId: storage.brainId,
          accountIdentity,
        };
        binding = owner;
        calendar.connection = connection;
        // A concurrent page can refresh this event while Google or the grant store is answering.
        if (args.target === "event")
          calendar.item = () => storage.store.calendarHandle(owner, args.event!)?.item;
        const key = JSON.stringify([
          "calendar",
          owner,
          args.target,
          args.query,
          args.calendar,
          args.start,
          args.end,
          args.limit,
          args.view ?? "structured",
        ]);
        const continuation = args.cursor
          ? cursorContinuation(sessionId, key, args.cursor, connection, CURSOR, CONNECTION_CHANGED)
          : null;
        if (continuation && "code" in continuation) return continuation;
        return readCalendar(args, {
          client: opened.transport,
          account: decided.account!,
          signal: turn.signal,
          lookup: (handle) => storage.store.calendarHandle(owner, handle),
          remember: (row) => records.push(row),
          pageToken: continuation?.token ?? undefined,
          cursor: (token) => mintCursor(sessionId, key, token, [], connection),
        });
      };
      const result = calendarInput
        ? await calendarRead(calendarInput)
        : tool === GMAIL_TOOL_NAMES.search
          ? await search(
              turn,
              opened.transport,
              decided,
              input as GmailSearchInput,
              names,
              opened.connection,
            )
          : await readPage(
              turn,
              opened.transport,
              decided,
              input as GmailReadInput,
              facts,
              operation,
              names,
              opened.connection,
            );
      // Fenced while it ran: Google's answer is withheld and nothing of it is kept.
      if (!live(flight)) return withheld();
      // A recipient that changed before any request left sent Google nothing; after one, the result is withheld.
      if (!("kind" in result)) {
        // The refusal names what its own read's answer showed (#6073), never a label read's beside it: its bounded copy
        // stands for it (`refusal`, #6118).
        return refusal(tool, training.recheck(scope?.sent ? "release" : "dispatch") ?? result);
      }
      if (scope?.calendar && !scope.calendar.current()) return refusal(tool, NOT_MARKED);
      // The note rule's record covers the chat from its first result on (#5126): kept before the mark, so a marked chat without it is a gap.
      if (options.covered) {
        try {
          await options.covered(turn);
        } catch (error) {
          report(
            () =>
              `${serviceName(tool)} ${operation} result's chat not covered by the note rule, result withheld: ${googleFailureClass(error)}`,
          );
          return refusal(tool, NOT_NOTED);
        }
        if (!live(flight)) return withheld();
      }
      if (scope?.calendar && !scope.calendar.current()) return refusal(tool, NOT_MARKED);
      // The chat holds this account's data from here on (#5124, #5547): marked before anything returns, or nothing
      // returns. The address is the one the training gate admitted the call for.
      if (options.marked) {
        // The turn's Activity withholds model text from this moment (#5537), before the mark is written.
        try {
          turn.chatMarked?.();
        } catch {
          /* Activity is observational: the mark below decides. */
        }
        const mailbox = parseGoogleMailbox(decided.account!);
        try {
          await options.marked(turn, mailbox.ok ? mailbox.mailbox.address : decided.account!);
        } catch (error) {
          report(
            () =>
              `${serviceName(tool)} ${operation} result not marked on its chat, result withheld: ${googleFailureClass(error)}`,
          );
          return refusal(tool, NOT_MARKED);
        }
        // A mark written while the fence went up names a chat the owner did not review: disconnect reports it, and this result is withheld.
        if (!live(flight)) return withheld();
      }
      if (scope?.calendar && !scope.calendar.current()) return refusal(tool, NOT_MARKED);
      // Provenance before return: a content view taints first, and an unrecorded taint withholds it.
      if (result.view === "content") {
        const target = tool === GMAIL_TOOL_NAMES.read ? ` ${(input as GmailReadInput).target}` : "";
        try {
          await options.untrusted(turn, { tool, detail: `${operation}${target}` });
        } catch (error) {
          report(
            () =>
              `${serviceName(tool)} ${operation} taint not recorded, content withheld: ${googleFailureClass(error)}`,
          );
          return refusal(tool, NOT_RECORDED);
        }
        if (!live(flight)) return withheld();
      }
      // Only now is it this session's successful result: what it named is kept for a later read's card.
      // A fence raised while it was kept stops its next write and withholds the result here, before anything else is consulted.
      if (tool === CALENDAR_TOOL_NAMES.read) {
        const late = training.recheck("release");
        if (late) return refusal(tool, late);
        if (!storage || !binding || !scope?.calendar?.current()) return refusal(tool, NOT_MARKED);
        if (!sameConnection(currentConnection, opened.connection))
          return refusal(tool, CONNECTION_CHANGED);
        if (records.length) {
          // Commit new, unguessable mappings before releasing their handles. No title or
          // start, including on an older alias, may come from a result withheld later.
          const owner = binding;
          const at = now();
          const fresh = records
            .filter((row) => !row.refresh)
            .map((row) => ({ ...row, item: null }));
          scope.publishCalendarItems = () => storage.store.publishCalendarItems(owner, records, at);
          try {
            if (fresh.length) await storage.store.saveCalendarHandles(owner, fresh, at);
          } catch {
            return refusal(tool, {
              code: "recording_unavailable",
              reason: "calendar_handles",
              message: "Calendar handles could not be recorded for this chat.",
            });
          }
        }
      } else await remember(turn, result as GmailReadPayload | GmailSearchPayload, flight);
      if (!live(flight)) return withheld();
      // Last, before the result reaches the model: a recipient that changed while Google answered withholds it (#5550).
      const late = training.recheck("release");
      if (late) return refusal(tool, late);
      if (tool === CALENDAR_TOOL_NAMES.read)
        return { ok: true, tool, result: result as CalendarReadPayload };
      return tool === GMAIL_TOOL_NAMES.search
        ? { ok: true, tool, result: result as GmailSearchPayload }
        : { ok: true, tool, result: result as GmailReadPayload };
    } catch (error) {
      report(() => `${serviceName(tool)} tool ${tool} failed: ${googleFailureClass(error)}`);
      return refusal(tool, {
        code: "upstream_error",
        reason: null,
        message: `The ${serviceName(tool)} read failed.`,
      });
    }
  }

  /**
   * Records an audit line of `flight`'s call; never changes the answer. It names its generation, so the store refuses
   * it once a purge fenced the epoch its call was admitted in (#5604 review F1), however long it took to land: the
   * purge neither waits for it nor sweeps again (#5604 item 43).
   */
  async function audited(
    flight: GoogleFlight,
    scope: () => GoogleAuditScope,
    event: () => GoogleCallAudit,
  ): Promise<void> {
    const generation = generationOf(flight);
    // Everything, the line's own fields included, is read inside the guard.
    let service = "Google";
    try {
      if (!options.audit) return;
      const context = scope();
      const line = event();
      service = serviceName(line.tool);
      await options.audit(context, line, generation);
    } catch (error) {
      report(() => `${service} call audit not recorded: ${googleFailureClass(error)}`);
    }
  }

  /**
   * The call's answer, with its one host log line (#6013) when it is a refusal, unless its write engine already wrote
   * the call's line. A refusal that is the failure the call's refusal stands for names what that failure's HTTP answer
   * showed (#6059, #6073). A thread page returned with a message Google answered over the size cap writes that
   * message read's line, naming its bytes, which the page does not (#6073).
   */
  const settled = (
    answer: GoogleToolResult,
    operation: GoogleOperation | null,
    scope?: GoogleCallContext,
  ): GoogleToolResult => {
    try {
      if (answer.ok && "kind" in answer.result && answer.result.kind === "thread") {
        for (const { error } of answer.result.message_refusals ?? []) {
          // Only a refusal of Google's own answer: a message the page's budget left out is the host's decision.
          if (failedRead(error) === error) continue;
          const facts = factsOf(scope, error);
          logGoogleCall(options.log, {
            tool: answer.tool,
            operation: "gmail.message.get",
            code: error.code,
            reason: error.reason,
            ...(facts?.httpStatus !== undefined ? { httpStatus: facts.httpStatus } : {}),
            ...(facts?.bytes !== undefined ? { bytes: facts.bytes } : {}),
          });
        }
      }
    } catch {
      /* A failing log never changes the answer. */
    }
    if (!answer.ok && !scope?.logged) {
      const facts = factsOf(scope, answer.error);
      logGoogleCall(options.log, {
        tool: answer.tool,
        operation,
        code: answer.error.code,
        reason: answer.error.reason,
        ...(facts?.httpStatus !== undefined ? { httpStatus: facts.httpStatus } : {}),
        ...(facts?.bytes !== undefined ? { bytes: facts.bytes } : {}),
      });
    }
    return answer;
  };

  return {
    close: () => {
      write?.close();
      undo?.close();
      options.writes?.state.clearCalendarTargets();
    },
    async call(given, call) {
      // Availability is first: a host without write state has no write path.
      // Reads stay usable, and nothing records a write attempt.
      if (
        !write &&
        [
          CALENDAR_TOOL_NAMES.event,
          CALENDAR_TOOL_NAMES.respond,
          GMAIL_TOOL_NAMES.modify,
          GMAIL_TOOL_NAMES.trash,
          GMAIL_TOOL_NAMES.draft,
          GMAIL_TOOL_NAMES.send,
        ].some((tool) => tool === call.tool)
      )
        return settled(refusal(call.tool, writesUnavailable(call.tool)), null);
      // Counted before anything is awaited: a fence raised from here on cancels this call and waits for it.
      const flight = enter();
      let takeBackNote: NoteRollback | void = undefined;
      try {
        const turn = fenced(given, flight);
        // The chat the call started in, read once (#5604 item 75): every line of the call, each correction included, is
        // filed there, the chat its cards were shown in, even when the turn's chat changes while one waits.
        let callSession: string | null = null;
        try {
          callSession = turn.sessionId();
        } catch {
          /* Unbound. */
        }
        const approvalAudit: GoogleReadApprovalAudit[] = [];
        const callScope: GoogleCallContext = {
          turn,
          audit: approvalAudit,
          seen: mailSeen(),
          flight,
          failures: new WeakMap(),
          // A read's own thread listing answers its page's message reads (#6038), until the call settles.
          ...(call.tool === GMAIL_TOOL_NAMES.read ? { thread: googleThreadReads() } : {}),
        };
        // Every line of this call carries this id, so a correction is told apart from another call (#5573).
        const callId = randomUUID();
        let tool: string = GMAIL_TOOL_NAMES.search;
        let parsed: ReturnType<typeof parseGoogleToolCall> | null = null;
        let result: GoogleToolResult | undefined;
        const writeAudit: Partial<GoogleCallAudit> = {};
        // Always an answer: nothing a call brings, or any step throws, escapes as a rejection.
        try {
          tool = call.tool;
          if (
            tool === CALENDAR_TOOL_NAMES.read ||
            tool === CALENDAR_TOOL_NAMES.event ||
            tool === CALENDAR_TOOL_NAMES.respond
          ) {
            callScope.calendar = {
              sessionId: callSession,
              current() {
                try {
                  return !!callSession && turn.sessionId() === callSession;
                } catch {
                  return false;
                }
              },
            };
          }
          // The fence first (#5124): a disconnected host sends Google nothing and keeps nothing for the call, its audit line included.
          if (!(await admitted(flight))) flight.withheld = true;
          else {
            parsed = parseGoogleToolCall(tool, call.input);
            try {
              result = await approvalScope.run(callScope, () =>
                run(turn, tool, parsed!, writeAudit, flight),
              );
            } finally {
              // The call's reads are over: its listing answers no read after it (#6038).
              settleThreadReads(callScope.thread);
            }
          }
        } catch (error) {
          report(
            () =>
              `${serviceName(String(tool))} tool ${String(tool)} failed: ${googleFailureClass(error)}`,
          );
          result = refusal(isGoogleToolName(tool) ? tool : GMAIL_TOOL_NAMES.search, {
            code: "upstream_error",
            reason: null,
            message: `The ${serviceName(String(tool))} read failed.`,
          });
        }
        const scope = () => ({ turnId: turn.turnId, sessionId: callSession, actor: turn.posture });
        const operation = () => (parsed?.ok ? parsed.call.operation : null);
        /**
         * Every way the fence takes this call ends here (#5124, #5756 review F2): nothing of it returns, and it
         * writes no further line of its own, since the store it would land in is being emptied. A write one of whose
         * requests may have reached Google is never told it did nothing: its outcome is unknown, as a write request
         * cancelled after it left is (`outcome_unknown/cancelled`). It is accounted for exactly once, whichever
         * step the fence took it at: one content-free `google_call` line while no purge has counted it, or the
         * disconnect's `unrecordedWrites` once one has, since a line written after the purge would outlive it.
         */
        const disconnected = async (): Promise<GoogleToolResult> => {
          const withheld = refusal(
            isGoogleToolName(tool) ? tool : GMAIL_TOOL_NAMES.search,
            flight.reached
              ? googleWriteOutcomeUnknown(operation() ?? "", "cancelled")
              : DISCONNECTED,
          );
          if (!flight.reached || withheld.ok) return settled(withheld, operation(), callScope);
          if (flight.accounted === "count")
            report(
              () =>
                `${serviceName(tool)} write ${String(tool)} ended after the disconnect's purge began; its outcome is unknown and no audit line of it is kept.`,
            );
          else if (!flight.accounted) {
            // Claimed before the line is awaited: a purge from here on finds it on its way, and does not count it.
            flight.accounted = "line";
            const { code, reason } = withheld.error;
            await audited(flight, scope, () => ({
              callId,
              tool,
              operation: operation(),
              view: null,
              outcome: "refused",
              code,
              reason,
              ...writeAudit,
              ...(approvalAudit.length ? { approvals: approvalsNow(approvalAudit) } : {}),
            }));
          }
          return settled(withheld, operation(), callScope);
        };
        // A call the fence refused or took records no audit line of its own.
        if (!live(flight) || !result) return await disconnected();
        // A write the engine found unavailable records nothing, as the availability check above does.
        if (
          !result.ok &&
          result.error.code === "transport_incompatible" &&
          result.error.reason === "writes_unavailable"
        )
          return settled(result, operation(), callScope);
        // A plain read whose Google approval its turn's hold kept from an answer it could not wait for (#6061) answers
        // the hold, never Google's denial: the approval ends the read with it itself (`approve`, `./read-approvals.ts`),
        // also while a label is hidden, since a hold says nothing about the target (#6074, #6110). A read that still
        // ended as Google's denial after one of its approvals was declined so answers the hold here, unless only its label
        // list's was: the read went on without label names, and the owner's denial of its own card stands (#6121).
        if (
          !result.ok &&
          result.error.code === "approval_denied" &&
          (result.tool === CALENDAR_TOOL_NAMES.read ||
            result.tool === GMAIL_TOOL_NAMES.read ||
            result.tool === GMAIL_TOOL_NAMES.search) &&
          googleReadHeld(approvalAudit, operation() === "gmail.labels.list")
        )
          result = refusal(result.tool, GOOGLE_READ_HELD);
        // After each await on the way to the model, the admission is checked again (#5573): a recipient that
        // changed withholds the answer. A result becomes the training refusal. A refusal that carries Gmail ids keeps
        // its own error and drops them, whatever its reason (#5756 review F1); one that says what may have happened
        // at Google keeps its own error too (#5604 item 25), since it holds nothing to withhold; any other becomes
        // the training refusal, unless it already refuses for that reason.
        const released = (answer: GoogleToolResult): GoogleToolResult => {
          // A Calendar refusal after dispatch carries only its status. Keep the
          // warning even when the session moves. Gmail partials must still pass
          // the recipient check below before their ids can leave the host.
          const calendarWrite =
            (answer.tool === CALENDAR_TOOL_NAMES.event ||
              answer.tool === CALENDAR_TOOL_NAMES.respond) &&
            flight.reached;
          const confirmed = answer.ok || confirmsCalendarChange(answer, flight);
          if (calendarWrite && !confirmed && !carriesIds(answer)) return answer;
          const withhold = (error: GoogleError) =>
            refusal(
              answer.tool,
              calendarWrite ? { ...error, message: CALENDAR_WRITE_WITHHELD } : error,
            );
          if (callScope.calendar?.sessionId && !callScope.calendar.current())
            return withhold(NOT_MARKED);
          if (
            confirmed &&
            callScope.calendar?.connection &&
            !sameConnection(currentConnection, callScope.calendar.connection)
          )
            return withhold(CONNECTION_CHANGED);
          const late = callScope.training?.recheck("release");
          if (!late) {
            if (
              answer.ok &&
              (answer.tool === CALENDAR_TOOL_NAMES.event ||
                answer.tool === CALENDAR_TOOL_NAMES.respond) &&
              !callScope.calendarHandlesCurrent?.(answer.result.calendar, answer.result.event)
            )
              return refusal(answer.tool, { ...CALENDAR_HANDLE_NOT_SAVED });
            return answer;
          }
          if (confirmed) return withhold(late);
          if (carriesIds(answer)) return refusal(answer.tool, answer.error);
          if (carriesOutcome(answer)) return answer;
          return answer.error.reason !== late.reason ? refusal(answer.tool, late) : answer;
        };
        // The note rule's record of what the result returned (#5126 review F5): committed only for a result still
        // released, and taken back with the result whenever it is withheld after all (a fence, or a recipient
        // that changed while the record or the audit line was written).
        const service = serviceName(tool);
        const takeBack = async (why: string) => {
          const pending = takeBackNote;
          takeBackNote = undefined;
          if (!pending) return;
          try {
            await pending();
          } catch (error) {
            report(
              () =>
                `${service} result withheld by ${why}, but its note rule record could not be taken back: ${googleFailureClass(error)}`,
            );
          }
        };
        // A read's result is recorded (#5126), and so is a Gmail write's answer in a chat its call marked (#5756): the
        // Gmail ids it returned, since it carries no mail text.
        const read =
          result.ok &&
          (result.tool === GMAIL_TOOL_NAMES.search || result.tool === GMAIL_TOOL_NAMES.read)
            ? result.result
            : result.ok &&
                result.tool === CALENDAR_TOOL_NAMES.read &&
                result.result.view === "content"
              ? result.result
              : null;
        const prints = read
          ? notePrintsOf(read)
          : callScope.provenance
            ? writeNotePrintsOf(result)
            : null;
        if (prints && options.noted && released(result) === result) {
          const delivered = result;
          try {
            takeBackNote = await options.noted(turn, prints);
          } catch (error) {
            report(
              () =>
                `${service} ${operation() ?? delivered.tool} result not recorded for the note rule, result withheld: ${googleFailureClass(error)}`,
            );
            result = refusal(
              delivered.tool,
              read ? NOT_NOTED : { ...NOT_NOTED, message: WRITE_UNRECORDED },
            );
          }
          if (!live(flight)) {
            await takeBack("disconnect");
            return await disconnected();
          }
        }
        const answer = released(result);
        if (answer !== result) {
          await takeBack("a changed training recipient");
          // Fenced while the record was taken back (#5604 review F2): the purge may have begun, so no line starts.
          if (!live(flight)) return await disconnected();
        }
        // The line as it was written (#5604 item 11): an answer chosen for one of the call's reads that is withheld
        // after it, such as a pre-read its write factory did not await, records the line's correction, the same call's
        // id with its approvals as they ended. Not once the fence took the call: the purge may have emptied the store.
        let lined: Pick<
          GoogleCallAudit,
          "callId" | "tool" | "operation" | "view" | "outcome" | "code" | "reason"
        > | null = null;
        callScope.approvalWithheld = () => {
          const line = lined;
          if (!line || !live(flight)) return;
          void audited(flight, scope, () => ({
            ...line,
            corrects: "approvals",
            approvals: approvalsNow(approvalAudit),
          }));
        };
        // A write's own fields follow, its engine's call id included (#4211).
        await audited(flight, scope, () => {
          const event: GoogleCallAudit = {
            callId,
            tool,
            operation: operation(),
            view: answer.ok && "view" in answer.result ? answer.result.view : null,
            outcome: answer.ok ? "returned" : "refused",
            code: answer.ok ? null : answer.error.code,
            reason: answer.ok ? null : answer.error.reason,
            ...writeAudit,
            ...(approvalAudit.length ? { approvals: approvalsNow(approvalAudit) } : {}),
            ...(callScope.omitted ? { omitted: callScope.omitted } : {}),
            ...(!answer.ok && callScope.cause ? { cause: callScope.cause } : {}),
          };
          const { view, outcome, code, reason } = event;
          lined = {
            callId: event.callId,
            tool: event.tool,
            operation: event.operation,
            view,
            outcome,
            code,
            reason,
          };
          return event;
        });
        // Fenced while the line was written (#5573 review F5): the fence wins over every other answer, a training
        // refusal included, and no correction follows, since the purge may already have emptied the store.
        if (!live(flight)) {
          await takeBack("disconnect");
          return await disconnected();
        }
        // The line was written while the answer waited: a returned result withheld since then records the
        // line's correction, the same call's id marked `withheld`. A refusal that carries Gmail ids drops them and
        // keeps its line, which names none and still says how the call ended (#5756 review F1); one that carries
        // none can still disclose a confirmed Calendar change.
        if (!answer.ok && !confirmsCalendarChange(answer, flight) && !carriesIds(answer))
          return settled(answer, operation(), callScope);
        const final = released(answer);
        if (final !== answer) {
          await takeBack("a changed training recipient");
          // Fenced while the record was taken back (#5604 review F2): the purge may have begun, so no correction starts.
          if (!live(flight)) return await disconnected();
          if (!final.ok && (answer.ok || confirmsCalendarChange(answer, flight))) {
            const { code, reason } = final.error;
            await audited(flight, scope, () => ({
              callId: writeAudit.callId ?? callId,
              tool,
              operation: operation(),
              view: null,
              outcome: "withheld",
              code,
              reason,
            }));
          }
          // Fenced while it was taken back or its correction written: the fence's answer, and nothing more.
          if (!live(flight)) return await disconnected();
          if (confirmsCalendarChange(final, flight))
            return settled(released(final), operation(), callScope);
        }
        // A result whose label list could not be read names no labels (#6121): the host's log says so.
        const unnamed = callScope.unnamed;
        if (final.ok && unnamed)
          report(
            () =>
              `Gmail ${tool} answered without label names: the label list could not be read (${unnamed.code}/${
                unnamed.reason !== null && /^[a-z0-9_]{1,64}$/.test(unnamed.reason)
                  ? unnamed.reason
                  : "unlisted"
              })`,
          );
        // The audit can outlive the recipient. Publish display data only after the final
        // admission check, with no await between publishing and returning the answer.
        if (final.ok) callScope.publishCalendarItems?.();
        return settled(final, operation(), callScope);
      } finally {
        // Withheld results clear their rollback before undoing. Publish the
        // rest synchronously at release, retaining coverage on an unexpected
        // exception just as we do for an uncertain commit after a restart.
        flight.end();
        void takeBackNote
          ?.publish?.()
          .catch((error) =>
            report(
              () =>
                `Google note delivery could not be confirmed, coverage is uncertain: ${googleFailureClass(error)}`,
            ),
          );
      }
    },

    async messageBody(principalId, policy, messageId, sessionId = null, given) {
      const flight = enter();
      try {
        if (!(await admitted(flight))) return { ok: false, error: DISCONNECTED };
        // The route's request as the approval sees it: its signal ends with the fence (#5124).
        const request: GoogleMessageBodyRequest | undefined = given
          ? { ...given, signal: joined(given.signal, flight) }
          : undefined;
        const approvalAudit: GoogleReadApprovalAudit[] = [];
        // The route's read as the approval sees it (#5278): this chat and owner, the policy the route decided under,
        // and the request's own liveness. No `requestPermission`, so Google's approval is answered by the chat's
        // session grant or not at all. The id names this request in the answered record; it is no turn's.
        const turn: GoogleReadApprovalTurn | undefined =
          sessionId && request
            ? {
                turnId: randomUUID(),
                principalId,
                sessionId: () => sessionId,
                posture: "interactive",
                policy: () => policy,
                policyHash: () => request.policyHash,
                isCurrent: request.isCurrent,
                ...(request.signal ? { signal: request.signal } : {}),
              }
            : undefined;
        const scope: GoogleCallContext = {
          audit: approvalAudit,
          flight,
          failures: new WeakMap(),
          ...(turn ? { turn } : {}),
        };
        const read = await approvalScope.run(scope, () =>
          body(principalId, policy, messageId, approvalAudit, flight.controller.signal),
        );
        // A refusal that is the body read's own names what Google's answer showed, on the route's line only (#6073).
        const facts = read.ok ? undefined : factsOf(scope, read.error);
        const result: GoogleMessageBodyResult = facts && !read.ok ? { ...read, facts } : read;
        // Fenced while it ran: the body is withheld, and no audit line is kept.
        if (!live(flight)) return { ok: false, error: DISCONNECTED };
        await audited(
          flight,
          () => ({ turnId: null, sessionId, actor: "user" }),
          () => ({
            callId: randomUUID(),
            tool: GOOGLE_MESSAGE_BODY_ROUTE,
            operation: "gmail.message.get",
            view: result.ok ? "content" : null,
            outcome: result.ok ? "returned" : "refused",
            code: result.ok ? null : result.error.code,
            reason: result.ok ? null : result.error.reason,
            ...(approvalAudit.length ? { approvals: approvalAudit } : {}),
          }),
        );
        // Fenced while the line was written (#5573 review F5): the body is withheld.
        if (!live(flight)) return { ok: false, error: DISCONNECTED };
        return result;
      } finally {
        flight.end();
      }
    },

    async fence() {
      const raised: GoogleFence = { ready: false, home: null, closed: null };
      fence = raised;
      fenceEpoch++;
      const running = [...flights];
      for (const flight of running) flight.controller.abort();
      // The connection admission was closed for: only a connect completed after it lifts the fence.
      try {
        const home = (await options.credential.status()).home.path;
        raised.home = home;
        raised.closed = home ? readGoogleGeneration(home) : null;
      } catch {
        /* Unknown: the purged home's marker stands in for it, if it can be read. */
      }
      raised.ready = true;
      let cancel = () => {};
      const bound = new Promise<"bound">((resolve) => {
        cancel = (options.fenceClock ?? realFenceClock)(
          () => resolve("bound"),
          options.fenceDrainMs ?? GOOGLE_FENCE_DRAIN_MS,
        );
      });
      try {
        const ended = await Promise.race([
          Promise.all(running.map((flight) => flight.done)).then(() => "drained" as const),
          bound,
        ]);
        if (ended === "bound")
          report(
            () =>
              `Google disconnect went on while ${running.filter((flight) => flights.has(flight)).length} cancelled Google call(s) still ran; their results are withheld.`,
          );
      } finally {
        cancel();
      }
    },

    async admit(work) {
      const flight = enter();
      try {
        if (!(await admitted(flight))) return null;
        const answer = await work(flight.controller.signal, () => live(flight));
        // Fenced while it ran: its answer is withheld, as a call's result is.
        return live(flight) ? answer : null;
      } finally {
        flight.end();
      }
    },

    purge() {
      options.writes?.state.clearCalendarTargets();
      clients.clear();
      observeConnection(null);
      cursors.clear();
      cursorBindings.clear();
      reportedGeneration = undefined;
      purgedEpoch = fenceEpoch;
      // A fence that could not read the marker it closed takes the purged home's: any later completed connect's differs from it.
      if (fence?.ready && fence.closed === null && fence.home)
        fence.closed = readGoogleGeneration(fence.home);
      // From here the stores are emptied: a write the fence took that may have reached Google and still runs records
      // no line when it ends, which would outlive the purge, and the disconnect's answer counts it instead (#5756),
      // unless its line is already on its way (#5756 review F2).
      // A count, not a proof: such a write may still find that its request never left (#5604 item 24).
      let unrecordedWrites = 0;
      for (const flight of flights)
        if (flight.reached && flight.epoch < fenceEpoch && !flight.accounted) {
          flight.accounted = "count";
          unrecordedWrites++;
        }
      // A line already on its way cannot be recalled (#5604 item 23), and needs no wait (#5604 item 43): the audit
      // store refuses every line of a call admitted before this purge's epoch, whenever it lands (#5604 review F1).
      return { unrecordedWrites, fence: { writer: auditWriter, epoch: purgedEpoch } };
    },

    // The last purge's epoch, not the fence's (#5604 item 42): the history admission runs whatever the fence.
    auditGeneration: () => ({ writer: auditWriter, epoch: purgedEpoch }),

    ...(undo
      ? {
          undo: {
            // While Google is disconnected, or that cannot be told, no inverse is offered (#5974): the undo would
            // refuse. The home's kept disconnect says so after a restart too, the fence before it is kept. A status
            // whose home failed its check, or whose probe did, never read that record: its null proves nothing.
            list: async (sessionId: string) => {
              const flight = enter();
              try {
                let connected = false;
                try {
                  const status = await options.credential.status();
                  connected =
                    status.home.check === "ok" && !status.disconnect && (await admitted(flight));
                } catch {
                  /* Unknown is not connected. */
                }
                return undo.list(sessionId, connected && live(flight));
              } finally {
                flight.end();
              }
            },
            compensate: async (principalId, sessionId, request, owns) => {
              const flight = enter();
              const current = () =>
                live(flight) && options.principal(principalId) === "owner" && owns();
              try {
                if (!compensation || !(await admitted(flight)) || !current())
                  return { ok: false, error: { ...DISCONNECTED } };
                const audit: Partial<GoogleCallAudit> = {};
                // No card handler here. The recheck can answer Google only
                // with a separately granted event read for this chat.
                const approvalAudit: GoogleReadApprovalAudit[] = [];
                const policyHash = options.writes!.currentPolicyHash();
                const policy = options.writes!.currentPolicy();
                const result = await approvalScope.run(
                  {
                    audit: approvalAudit,
                    flight,
                    compensationCurrent: current,
                    calendar: { sessionId, current },
                    turn: {
                      turnId: randomUUID(),
                      principalId,
                      posture: "interactive",
                      sessionId: () => sessionId,
                      isCurrent: current,
                      signal: flight.controller.signal,
                      policy: () => policy,
                      policyHash: () => policyHash,
                    },
                  },
                  () =>
                    compensation(
                      principalId,
                      sessionId,
                      request,
                      current,
                      flight.controller.signal,
                      audit,
                      () => flight.epoch < purgedEpoch,
                      generationOf(flight),
                    ),
                );
                // As for a turn write, a cancelled dispatch gets either
                // one content-free line during the drain or the purge's
                // count. Claim the line before awaiting its recording.
                const answerNow = () =>
                  live(flight)
                    ? result
                    : {
                        ok: false as const,
                        error: flight.reached
                          ? googleWriteOutcomeUnknown(audit.operation ?? "", "cancelled")
                          : DISCONNECTED,
                      };
                if (
                  "approvalId" in request &&
                  (live(flight) || flight.reached) &&
                  !flight.accounted
                ) {
                  flight.accounted = "line";
                  const answer = answerNow();
                  await audited(
                    flight,
                    () => ({ turnId: null, sessionId, actor: "user" }),
                    () => ({
                      tool: CALENDAR_TOOL_NAMES.event,
                      operation: audit.operation ?? null,
                      callId: audit.callId ?? randomUUID(),
                      view: null,
                      effect: "irreversible",
                      outcome: answer.ok ? "returned" : "refused",
                      code: answer.ok ? null : answer.error.code,
                      reason: answer.ok ? null : answer.error.reason,
                      ...audit,
                      ...(approvalAudit.length ? { approvals: approvalsNow(approvalAudit) } : {}),
                    }),
                  );
                }
                // Disconnect can take this flight while the audit is being recorded.
                return answerNow();
              } finally {
                flight.end();
              }
            },
            async run(
              principalId: string,
              sessionId: string,
              inverseId: string,
            ): Promise<GoogleUndoRun> {
              // The disconnect fence holds the owner's undo as it does a model's call (#5756): counted before anything
              // is awaited, so a fence raised from here on cancels it and waits for it.
              const flight = enter();
              try {
                // A disconnected host starts no undo, and keeps nothing for it, its audit line included.
                if (!(await admitted(flight)))
                  return { ok: false, inverseId, error: { ...DISCONNECTED } };
                // No turn and no card: the owner's Undo click approves only the undo's own precondition reads, once each; any other read is declined.
                const approvalAudit: GoogleReadApprovalAudit[] = [],
                  audit: Partial<GoogleCallAudit> = {},
                  reads = googleUndoReads();
                // What each of the undo's refused HTTP answers showed (#6112), as a call's are (#6073).
                const undoScope: GoogleCallContext = {
                  audit: approvalAudit,
                  undo: reads,
                  failures: new WeakMap(),
                };
                let result: GoogleUndoRun;
                try {
                  // The fence's signal ends every read, write and wait of the undo.
                  // Once the purge began after the fence took it, the undo writes nothing more to its claim (#5604 item 20).
                  result = await approvalScope.run(undoScope, () =>
                    undo.undo(
                      principalId,
                      sessionId,
                      inverseId,
                      audit,
                      reads,
                      flight.controller.signal,
                      () => flight.epoch < purgedEpoch,
                    ),
                  );
                } catch (error) {
                  report(() => `Gmail undo failed: ${googleFailureClass(error)}`);
                  // The reads Google asked it to approve are still the owner's to see (#5774).
                  const answered = undoAnsweredReads(reads);
                  result = {
                    ok: false,
                    inverseId,
                    error: {
                      code: "unavailable",
                      reason: "state_unavailable",
                      message: "The undo could not be checked, so it did not run.",
                    },
                    ...(answered.length ? { reads: answered } : {}),
                  };
                }
                // A refusal names what its own request's answer showed (#6112), on the route's line only.
                const facts = result.ok ? undefined : factsOf(undoScope, result.error);
                const answer: GoogleUndoRun = facts && !result.ok ? { ...result, facts } : result;
                // Fenced while it ran: the owner gets the undo's own answer, and no line is written, since the purge
                // may already have emptied the store.
                if (!live(flight)) return answer;
                await audited(
                  flight,
                  () => ({ turnId: null, sessionId, actor: "user" }),
                  () => ({
                    tool: GOOGLE_UNDO_ROUTE,
                    operation: audit.operation ?? null,
                    view: null,
                    outcome: answer.ok ? "returned" : "refused",
                    code: answer.ok ? null : answer.error.code,
                    reason: answer.ok ? null : answer.error.reason,
                    // Every line carries a call id (#5573): the undo's own once it has one, else this line's.
                    callId: audit.callId ?? randomUUID(),
                    effect: audit.effect ?? "reversible",
                    target: audit.target ?? null,
                    ...(audit.confirmations ? { confirmations: audit.confirmations } : {}),
                    ...(approvalAudit.length ? { approvals: approvalAudit } : {}),
                  }),
                );
                return answer;
              } finally {
                flight.end();
              }
            },
          },
        }
      : {}),
  };

  /** `cancelled`: aborted when disconnect fences the read (#5124); the route's own signal does not end Google's answer. */
  async function body(
    principalId: string,
    policy: GooglePolicy | null | undefined,
    messageId: string,
    approvals: readonly GoogleReadApprovalAudit[],
    cancelled: AbortSignal,
  ): Promise<GoogleMessageBodyResult> {
    try {
      let principal: GooglePrincipalKind = "none";
      try {
        principal = options.principal(principalId);
      } catch {
        /* Unknown is nobody. */
      }
      const input = { target: "message", id: messageId, view: "content" };
      // Display only, for the owner: no model text goes to Google and nothing returns to a turn.
      const facts: GoogleDecisionFacts = {
        principal,
        posture: "interactive",
        tainted: false,
        routing: "allowed",
        card_available: false,
        turn_reversible_items: 0,
      };
      const gate = decideGoogleCall(
        deferringHiddenLabels(policy),
        { operation: "gmail.message.get", input },
        facts,
      );
      if (gate.outcome !== "admitted")
        return {
          ok: false,
          error:
            gate.outcome === "refused"
              ? gate.error.code === "not_found"
                ? NOT_FOUND
                : gate.error
              : {
                  code: "policy_denied",
                  reason: "needs_card",
                  message: "This read needs an approval the host cannot ask for.",
                },
        };
      const opened = await transportFor(policy!.account!);
      if (!opened.ok) return { ok: false, error: opened.error };
      const message = await opened.transport.execute(
        "gmail.message.get",
        { messageId, messageFormat: "FULL_CONTENT" },
        cancelled,
      );
      if (!message.ok) {
        // While any label is hidden, a declined approval already reads as a miss here; only a plain refusal
        // can say what the owner can do about it.
        const failure = gmailFetchFailure(policy!, message.error);
        return {
          ok: false,
          error:
            failure.code === "approval_denied" && ungranted(approvals) ? NO_SESSION_GRANT : failure,
        };
      }
      if (message.value.id !== messageId) return { ok: false, error: gmailMismatch(policy!) };
      const targets = await targetLabels(
        opened.transport,
        policy!,
        message.value.labelIds ?? [],
        message.value.threadId ?? null,
      );
      if (!Array.isArray(targets)) return { ok: false, error: targets };
      const decision = finalDecision(policy!, "gmail.message.get", input, facts, targets);
      if (decision.outcome !== "admitted")
        return {
          ok: false,
          error: {
            ...(decision.outcome === "refused"
              ? decision.error.code === "not_found"
                ? NOT_FOUND
                : decision.error
              : SHAPE),
          },
        };
      return { ok: true, body: messageBodyOf(message.value) };
    } catch (error) {
      report(() => `Gmail message body failed: ${googleFailureClass(error)}`);
      return {
        ok: false,
        error: { code: "upstream_error", reason: null, message: "The Gmail read failed." },
      };
    }
  }
}

/** The audit and log lines' `tool` for the owner's display route, which is no model tool. */
export const GOOGLE_MESSAGE_BODY_ROUTE = "gmail_message_body";
/** The audit line's `tool` for the owner's undo (#4217), which is no model tool either. */
const GOOGLE_UNDO_ROUTE = "gmail_undo";

/**
 * Google asked about the body read and nothing answered it: no grant did, and the route never has a card
 * (`no_card`, `approve` in `./read-approvals.ts`). Every other decline keeps the transport's own refusal.
 */
const ungranted = (approvals: readonly GoogleReadApprovalAudit[]): boolean =>
  approvals.some(
    (entry) =>
      entry.tool === "get_message" && entry.answeredBy === "none" && entry.reason === "no_card",
  );

/** The full text body, bounded for display. */
function messageBodyOf(record: McpMessage): GmailMessageBody {
  const body = typeof record.plaintextBody === "string" ? record.plaintextBody : null;
  const shown = body === null ? null : cut(body, GMAIL_DETAIL_LIMITS.bodyChars);
  return {
    message_id: record.id,
    body_text: shown,
    body_length: body === null ? null : body.length,
    body_truncated: body !== null && shown!.length < body.length,
  };
}
