import { approvalSession } from "../google/calendar-card.js";
import type { Logger } from "@opentelemetry/api-logs";
import type {
  AgentBackend,
  PermissionDecision,
  PermissionRequest,
  AskUserResult,
  AskUserListResult,
  AskUserRankResult,
  AskUserFormResult,
  LocationFix,
} from "@schlessera/brain-ui-sdk/server";
import type {
  ApprovalChannel,
  AskUserListSpec,
  AskUserRankSpec,
  AskUserFormSpec,
  AskUserQuestion,
  ChatImageAttachment,
  ClientEnvironment,
  HostStopCause,
  LocalExchange,
  MessageSource,
  NetworkApprovalOffer,
  NetworkApprovalScope,
  QueuedFollowUpView,
  ThinkingLevel,
} from "@schlessera/brain-ui-sdk/protocol";
import type { SentDraftRef } from "../drafts/store.js";
import { FOLLOW_UP_EDIT_HOLD_MS, type FollowUpPosition } from "@schlessera/brain-ui-sdk/protocol";
import type { TurnRecorder } from "../activity/recorder.js";
import { pictureCount } from "../attachments/context.js";

const authorizationContextBrand: unique symbol = Symbol("AuthorizationContext");

/** Mutable admission decision shared by every asynchronous path from one socket. */
export interface AuthorizationContext {
  readonly [authorizationContextBrand]: true;
  readonly principalId: string;
  readonly expiresAt: number;
  valid: boolean;
  /** Keep this context discoverable until the returned release is called. */
  retain(): () => void;
  /** Release the reference acquired when the coordinator opened this context. */
  release(): void;
}

/** How host work ended, from the host's point of view. */
export type HostWorkOutcome = "completed" | "cancelled" | "error" | "refused";

/**
 * Lifecycle hooks for one message submitted by host orchestration rather than
 * typed by a client (a committed live-conversation utterance, #957). The
 * session machinery calls `settle` on every exit — refused, dropped from a
 * queue, cancelled before starting, or finished — and an implementation must
 * treat repeats as no-ops. Live conversations use `interactive` policy, matching
 * typed work (#3070). Explicit legacy `voice` work retains its restrictions.
 */
export interface HostWork {
  posture: "interactive" | "voice";
  started(turnId: string): void;
  /** Every frame the turn emits, after host scoping. */
  observe(frame: import("@schlessera/brain-ui-sdk/protocol").ServerMessage): void;
  settle(outcome: HostWorkOutcome, detail?: HostWorkSettlement): void;
}

/** What a turn's end tells its host work beside the outcome. */
export interface HostWorkSettlement {
  sessionId?: string | null;
  reason?: string;
  /**
   * The turn's chat holds Google data, as its recorder knows it (`TurnRecorder.holdsGoogleData`): the work keeps no
   * backend text it observed itself, such as an error frame's (#5612 item 28, review F5).
   */
  googleChat?: boolean;
}

/**
 * The late answer to a deferred question a message carries (#5691, #6497).
 * Admission is not the end of its path: it is `delivered` once its turn
 * reaches the backend, and `lost` when it leaves without reaching it (dropped
 * from the queue, or its run refused first), which gives the question back.
 * Every exit after `delivered` is a no-op.
 */
export interface LateAnswer {
  delivered(): void;
  /** `sendOrder`: when the host received the message, if it was queued. */
  lost(sendOrder?: number): void;
}

export interface QueuedFollowUp {
  /** Host-orchestrated work this entry carries; absent for client messages. */
  work?: HostWork;
  /** The late answer this message carries (#6497); absent for any other message. */
  lateAnswer?: LateAnswer;
  principalId: string;
  authorization: AuthorizationContext;
  text: string;
  attachments: ChatImageAttachment[];
  files?: import("@schlessera/brain-ui-sdk/protocol").SharedFileMeta[];
  /** Composer originals this message sends, verified at dispatch (#3153). */
  attachmentFiles?: import("../attachments/context.js").MessageAttachment[];
  /** Device snapshot taken when the message was sent, not when it runs. */
  client?: ClientEnvironment;
  /**
   * When the host received the message (#5713), never a client's claim.
   * Absent when unknown: a retry of a request retained without one.
   */
  sentAt?: number;
  /**
   * A Retry-on destination's first message (#5692): where the retained
   * request starts in `text`, and when it was first sent. Recorded with the
   * message's source so replay can say so again.
   */
  retried?: { offset: number; sentAt?: number };
  /** How the user produced the message; absent means typed. */
  source?: MessageSource;
  thinkingLevel?: ThinkingLevel;
  requestId?: string;
  /** The saved draft revision this message was sent from (#979). */
  draftRef?: SentDraftRef;
  /** Accepted-work revision the host gave this request (#964); absent if unrecorded. */
  revision?: number;
  /** Queue-owned authorization lease, transferred to the runner on dequeue. */
  releaseAuthorization: () => void;
  /**
   * Host-minted identity and acceptance time, set when the entry joins a
   * queue (#1002). Clients key their pending follow-ups by it.
   */
  followUpId?: string;
  queuedAt?: number;
  lifecycleTurnId?: string;
  lifecycle?: ReturnType<typeof import("../activity/turn-lifecycle.js").createTurnLifecycle>;
  /** Its pill label (#1004), once the host's label model has written one. */
  label?: string;
  /** How often its text was replaced (#6571); absent means never. */
  textVersion?: number;
  /** Open edits of its text, by edit id, with the host time each one's hold ends (#6571). */
  edits?: Map<string, number>;
  /**
   * Set when this message was first handed to the backend as a live
   * follow-up and refused, because the backend had no running turn for it
   * (#1063). Its source was recorded then, and the local exchanges its
   * refused prompt took are carried here, so its own turn neither records
   * it twice nor loses them.
   */
  refusedFollowUp?: { exchanges: LocalExchange[] };
  /**
   * The order the host received it in. A queue is in this order until one of
   * its entries is `moved`; a refused live follow-up that rejoins it late goes
   * by it (#1063).
   */
  sendOrder?: number;
  /** Its reader gave it its place in the queue (#6569): `sendOrder` does not say where it stands. */
  moved?: true;
}

/**
 * Serialized bytes of one follow-up's text a report carries (#1002): its
 * JSON string on the wire, escapes included, since a control character
 * costs six bytes there. A full queue (`MAX_SESSION_QUEUE`, 50) then stays
 * near 400 KB before file records. WsHost.followUpQueueFrame fits the
 * records around that list so the frame shrinker never clips the queue.
 */
const FOLLOW_UP_VIEW_TEXT_BYTES = 8_000;

const wireBytes = (text: string) => Buffer.byteLength(JSON.stringify(text), "utf8");

/** Head of `text` within `bytes` serialized bytes, with an elision note when cut. */
function boundFollowUpText(text: string, bytes: number = FOLLOW_UP_VIEW_TEXT_BYTES): string {
  if (wireBytes(text) <= bytes) return text;
  const budget = Math.max(0, bytes - 64);
  // The longest head that fits: wire size grows with length, so bisect.
  let low = 0;
  let high = Math.min(text.length, budget);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (wireBytes(text.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  let head = text.slice(0, low);
  // Never end on half of a surrogate pair.
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return `${head}\n…[${text.length - head.length} chars elided]`;
}

/** The most of a text one `follow_up_text` carries whole: under the 512 KB frame bound, which would cut it. */
const FOLLOW_UP_EDIT_TEXT_BYTES = 500_000;

/**
 * Whether its reader may replace a follow-up's text (#6571). Not one the host
 * wrote or tied to something else: host work, a late answer's receipt, a retry
 * whose original starts at an offset into the text, or a refused live
 * follow-up, whose text the chat has already recorded.
 */
export function followUpEditable(entry: QueuedFollowUp): boolean {
  return (
    !entry.work &&
    !entry.lateAnswer &&
    !entry.retried &&
    !entry.refusedFollowUp &&
    wireBytes(entry.text) <= FOLLOW_UP_EDIT_TEXT_BYTES
  );
}

/** Until when an open edit holds a follow-up (#6571); undefined when none does. */
export function heldUntil(entry: QueuedFollowUp | undefined, now: number): number | undefined {
  const until = Math.max(...(entry?.edits?.values() ?? []));
  return until > now ? until : undefined;
}

/**
 * What a client is shown of one follow-up (#1002): no attachment bytes, and no
 * edit offered on one that has left its queue for the agent.
 */
export function followUpView(entry: QueuedFollowUp, queued: boolean): QueuedFollowUpView {
  const text = boundFollowUpText(entry.text);
  const pictures = pictureCount(entry.attachments);
  return {
    id: entry.followUpId ?? "",
    ...(entry.requestId ? { requestId: entry.requestId } : {}),
    text,
    ...(text !== entry.text ? { textTruncated: true } : {}),
    ...(pictures ? { attachmentCount: pictures } : {}),
    ...((entry.files?.length ?? 0) + (entry.attachmentFiles?.length ?? 0)
      ? { fileCount: (entry.files?.length ?? 0) + (entry.attachmentFiles?.length ?? 0) }
      : {}),
    ...(entry.attachmentFiles?.length
      ? { attachmentFiles: entry.attachmentFiles.map(({ inline: _inline, ...file }) => file) }
      : {}),
    ...(entry.source ? { source: entry.source } : {}),
    queuedAt: entry.queuedAt ?? 0,
    ...(entry.label ? { label: entry.label } : {}),
    ...(entry.textVersion ? { textVersion: entry.textVersion } : {}),
    ...(queued && followUpEditable(entry) ? { editable: true as const } : {}),
  };
}

/** Why a follow-up leaves when its sender's authorization ends (#1002). */
export const REVOKED_REASON = "Its sender was signed out.";

/** How a session's pending follow-ups just changed (#1002). */
export interface FollowUpQueueChange {
  /** The entry that just became the session's turn, and that turn's id. */
  started?: { entry: QueuedFollowUp; turnId: string };
  /** Entries that left without running, and why. */
  dropped?: { entries: readonly QueuedFollowUp[]; reason: string };
  /** The entry whose text was just replaced, and the edit that did it (#6571). */
  edited?: { entry: QueuedFollowUp; editId: string };
  /** The entry that was just given another place, and the move that did it (#6569). */
  moved?: { entry: QueuedFollowUp; moveId: string };
}

/**
 * Bytes one queued entry keeps alive in this process until its turn runs.
 *
 * Attachments dominate and are still base64 here — the host never decodes a
 * follow-up's images, it hands the same strings to the backend when the turn
 * starts — so their wire length IS the retained size. (A JS string may cost
 * two bytes per character internally; this deliberately measures the payload,
 * not the engine's representation, so the number matches what the sender put
 * on the wire.) The client snapshot is a handful of short fields and is not
 * worth walking.
 */
export function queuedFollowUpBytes(
  entry: Pick<QueuedFollowUp, "text" | "attachments" | "files" | "refusedFollowUp"> &
    Partial<Pick<QueuedFollowUp, "attachmentFiles">>,
): number {
  let bytes = Buffer.byteLength(entry.text, "utf-8");
  for (const attachment of entry.attachments) {
    bytes += attachment.data.length;
  }
  // A refused follow-up holds the exchanges its prompt took until it runs.
  const exchanges = entry.refusedFollowUp?.exchanges;
  if (exchanges?.length) bytes += Buffer.byteLength(JSON.stringify(exchanges), "utf8");
  if (entry.attachmentFiles?.length)
    bytes += Buffer.byteLength(JSON.stringify(entry.attachmentFiles), "utf8");
  return bytes + (entry.files?.length ? Buffer.byteLength(JSON.stringify(entry.files), "utf8") : 0);
}

/** Total bytes currently parked in a session's follow-up queue. */
export function queuedBytes(turn: Pick<RunningTurn, "queue">): number {
  let bytes = 0;
  for (const entry of turn.queue) bytes += queuedFollowUpBytes(entry);
  return bytes;
}

/**
 * The members of a {@link RunningTurn} that belong to the turn currently
 * executing in its slot, not to the slot. What each turn boundary does to
 * every one of them is written in `session-run/turn-state.ts`; a new member
 * does not compile until the boundary that takes the next request off the
 * queue says whether it is reset or carried.
 */
export interface TurnFields {
  shareId?: string;
  /** Chat correlation for the current turn; replaced on dequeue. */
  requestId?: string;
  /** The draft revision the current turn's message was sent from; replaced on dequeue. */
  draftRef?: SentDraftRef;
  /** Composer originals the current turn's message sent; their message references are written at acceptance (#3153). */
  attachmentFiles?: import("../attachments/context.js").MessageAttachment[];
  /** Host-orchestrated work the CURRENT turn runs, if any; replaced on dequeue. */
  work?: HostWork;
  /**
   * Accepted-work revision (#964) of the request this slot currently holds,
   * from dequeue until its turn has finished; cleared in between, so a slot
   * between turns never claims one.
   */
  revision?: number;
  /** When host admission started for the CURRENT turn; cleared after it ends. */
  startedAt?: number;
  /** When the host's hard limit ends the CURRENT turn: a deferrable ask's window ends before it (#5691). */
  deadlineAt?: number;
  /**
   * The turn in which a deferrable ask opened (#5691). If it defers, that
   * turn refuses every further tool call, so from the ask on no message joins
   * it natively: one sent meanwhile runs as the next turn.
   */
  deferredTurnId?: string;
  /** True only while the backend owns this turn; preparation cannot accept live injection. */
  backendStarted?: boolean;
  /** Principal responsible for the CURRENT turn in this session slot. */
  principalId: string;
  authorization: AuthorizationContext;
  /** Exact caller input plus the effective prompt; omitted for native injection. */
  retryRequest?: import("@schlessera/brain-ui-sdk/protocol").ClientChatMessage;
  retryPrompt?: string;
  /** When `retryRequest` was first sent (#5692), kept with it if it is retained; absent when unknown. */
  retrySentAt?: number;
  isManualRetry?: boolean;
  /** Activity recorder for the CURRENT turn, once startup reaches the backend. */
  recorder?: TurnRecorder;
  /** Host-minted id of the CURRENT turn in this slot; re-minted per queued follow-up. */
  turnId: string;
  abortController: AbortController;
  timeoutHandle: ReturnType<typeof setTimeout>;
  /**
   * The entry taken off `queue` to run next, until its turn reaches the
   * backend (#1002). Routing and billing are awaited in between, and the
   * message is still pending for that whole window: a client that reconnects
   * inside it must still see the pill.
   */
  handingOver?: QueuedFollowUp;
  /**
   * The turn the host's hard elapsed-time limit ended (#3356). Set by the
   * timeout itself, never inferred from an aborted signal, so a cancel or a
   * journal/egress abort is never reported as a timeout. Keyed by turn id
   * because a queued follow-up reuses this slot.
   */
  timedOutTurnId?: string;
  /**
   * What made the host itself stop the turn `turnId` (#4565): neither a
   * cancel nor the time limit. Set by the stopping owner through
   * `stopTurnForHost`, before its abort, and only when nothing else had
   * ended the turn first. Keyed like `timedOutTurnId`.
   */
  hostStop?: { readonly turnId: string; readonly cause: HostStopCause };
  /** The turn the owner cancelled (#5690): set by the owner's cancel, never by a host-side one. Keyed like `hostStop`. */
  ownerCancelledTurnId?: string;
  /** The turn's tool calls and relay refusal, for the next turn's host note (#5690). Keyed by its own `turnId`. */
  stopLedger?: import("./stop-note.js").TurnStopLedger;
  /**
   * Terminal disposition of the CURRENT turn's `result` frame, when one has
   * streamed. Backends RESOLVE startTurn for runtime failures (the failure
   * rides the result frame as outcome "error"), so completion accounting must
   * read this — a resolved startTurn alone does not mean the turn succeeded.
   * Reset when a queued follow-up becomes the next turn.
   */
  lastResult: "success" | "error" | "cancelled" | null;
}

/**
 * One RUNNING session slot. `abortController`/`timeoutHandle` belong to the
 * turn currently executing; a queued follow-up runs as the next turn in the
 * same slot (same sessionId) after the current one resolves.
 */
export interface RunningTurn extends TurnFields {
  /**
   * Cancelling actors accepted before the recorder exists (while billing is
   * resolving). Drained into immutable activity events at recorder creation.
   */
  pendingCancellationPrincipalIds: string[];
  sessionId: string | null; // null until session_info resolves it (new session)
  providerId: string | null;
  /**
   * The session's fixed output speed (#4310): the new session's choice, or
   * the speed a resumed session started with. Null predates the choice.
   */
  outputSpeed?: import("@schlessera/brain-ui-sdk/protocol").OutputSpeed | null;
  backend: AgentBackend;
  queue: QueuedFollowUp[];
  cancelled: boolean;
  /**
   * The last request of this slot whose turn started, kept between turns:
   * recovery answers for it again when the only newer request is withdrawn
   * from the queue (#6568).
   */
  lastStarted?: { turnId: string; requestId?: string; startedAt: number };
  /**
   * Set while the slot runs nothing because an edit holds its next follow-up
   * (#6571): looks at the queue again.
   */
  recheckHold?: () => void;
  /**
   * Live follow-ups handed to the backend whose delivery has not settled. A
   * refused one rejoins the queue (#1063), so the slot lets them settle
   * before it starts the next queued turn.
   */
  deliveries?: Set<Promise<void>>;
  /**
   * Correlation id the client minted for this NEW conversation, echoed back on
   * `session_info` so the client can tell its own turn's identity from a
   * background turn's. Null on a resumed session or a client that sent none.
   */
  draftId: string | null;
}

export type ApprovalExpiryCause =
  | "safety_changed"
  | "turn_ended"
  | "grant_storage_failed"
  | "operation_cancelled";

/** Map a host expiry cause + turn state to its truthful Activity span outcome (#1763). */
export function expirySpanOutcome(
  turn: Pick<RunningTurn, "timedOutTurnId">,
  turnId: string,
  cause: ApprovalExpiryCause,
  reason: string,
): "timeout" | "cancelled" {
  return cause === "turn_ended" && (turn.timedOutTurnId === turnId || reason === "Turn timed out")
    ? "timeout"
    : "cancelled";
}

// Pending interactive requests are tagged with their turn so a per-session
// cancel/disconnect can drain only that session's pending entries, and with
// the turnId that raised them (the slot's id mutates across queued follow-ups).
export interface PendingApproval {
  turn: RunningTurn;
  turnId: string;
  /**
   * The original request, kept so the card can be RE-DELIVERED to a client
   * that connects later. On a phone the socket drops every time the screen
   * locks; an approval must survive that and reappear, not silently die.
   */
  request: PermissionRequest;
  /** When this card's revision was last updated in place (#4966 arming window). */
  revisionUpdatedAt?: number;
  /** Final synchronous revalidation, including after a grant-store wait. */
  revalidate?: () => string | null;
  /** Retain the terminal fact before resolving a safety-aware backend wait. */
  expire?: (reason: string, cause: ApprovalExpiryCause) => void;
  resolve: (
    decision: PermissionDecision,
    response?: {
      principalId: string;
      always?: boolean;
      channel?: ApprovalChannel;
      networkScope?: NetworkApprovalScope;
    },
    expired?: { cause: ApprovalExpiryCause; reason: string; outcome: "timeout" | "cancelled" },
  ) => void;
}

/**
 * The host's outcome for one permission request, kept after the request
 * leaves `pendingApprovals` so a late or repeated reply learns what actually
 * happened (#957). `expired` is a terminal turn that resolved the request
 * itself; it never needed a `tool_result`.
 */
interface ToolResolutionRecord {
  outcome: "granted" | "denied" | "expired";
  /** The principal whose turn raised the request: only that turn's audience is told (#4594). Never sent. */
  principalId: string;
  expiryCause?: ApprovalExpiryCause;
  turnId: string;
  sessionId: string | null;
  channel?: ApprovalChannel;
  reason?: string;
  networkScope?: NetworkApprovalScope;
  grantedByGrant?: boolean;
  /**
   * Present on a Network card's outcome: the host it asked for, and whether a
   * standing rule allowed it, saved by the answer or in force without one.
   * Counted for its turn (#6570), never sent.
   */
  network?: { host?: string; rule?: true };
  /** A Google read card's allowing answer never left (#5604 item 9): only on `granted`, only ever added. */
  withheld?: { reason: string };
}

/**
 * What an outcome record says about a Network card's request (#6570); nothing for any other request.
 * An outward approval (`approveOutward`) is another one, though it carries the same tool name: it has
 * a row of its own in the chat, and its connection may already count by a card or a standing grant.
 */
export function networkOutcome(
  request: PermissionRequest,
  rule = false,
): Pick<ToolResolutionRecord, "network"> {
  if (request.toolName !== "Network" || !request.networkCard) return {};
  const host = request.network?.host ?? request.input.host;
  return {
    network: { ...(typeof host === "string" ? { host } : {}), ...(rule ? { rule: true } : {}) },
  };
}

/** Provisional expiry state held while durable withdrawal writes commit (#4966). */
interface ExpiringApprovalRecord {
  turnId: string;
  /** The principal whose turn raised the request (#4594). Never sent. */
  principalId: string;
  sessionId: string | null;
  reason: string;
  expiryCause: ApprovalExpiryCause;
}

/** Settled outcomes retained for late replies; the oldest is evicted first. */
const MAX_RESOLVED_APPROVALS = 512;

interface PendingAskUser {
  turn: RunningTurn;
  turnId: string;
  /** Kept for re-delivery on reconnect, like PendingApproval.request. */
  requestId: string;
  questions: AskUserQuestion[];
  resolve: (result: AskUserResult) => void;
  reject: (err: Error) => void;
}

interface PendingAskUserList {
  turn: RunningTurn;
  turnId: string;
  /** Kept for re-delivery on reconnect, like PendingAskUser.questions. */
  requestId: string;
  request: AskUserListSpec;
  resolve: (result: AskUserListResult) => void;
  reject: (err: Error) => void;
}

interface PendingAskUserRank {
  turn: RunningTurn;
  turnId: string;
  /** Kept for re-delivery on reconnect, like PendingAskUser.questions. */
  requestId: string;
  request: AskUserRankSpec;
  resolve: (result: AskUserRankResult) => void;
  reject: (err: Error) => void;
}

interface PendingAskUserForm {
  turn: RunningTurn;
  turnId: string;
  /** Kept for re-delivery on reconnect, like PendingAskUser.questions. */
  requestId: string;
  request: AskUserFormSpec;
  resolve: (result: AskUserFormResult) => void;
  reject: (err: Error) => void;
}

/** The four ask kinds, which share one request-id space. */
export type AskKind = "ask_user" | "ask_user_list" | "ask_user_rank" | "ask_user_form";

/** One pending ask of any kind. The kinds share one id space, so they share one map. */
export type PendingAsk =
  | { kind: "ask_user"; entry: PendingAskUser }
  | { kind: "ask_user_list"; entry: PendingAskUserList }
  | { kind: "ask_user_rank"; entry: PendingAskUserRank }
  | { kind: "ask_user_form"; entry: PendingAskUserForm };

/** The entry type a pending ask of kind `K` carries. */
type PendingAskEntry<K extends AskKind> = Extract<PendingAsk, { kind: K }>["entry"];

/**
 * A question whose grace window passed unanswered (#5691). Its tool call
 * already returned the deferred result, so nothing settles in its turn; an
 * answer to it starts the session's next turn instead. It stays answerable
 * until a later ask in its chat, the end of a later turn there, a dismissal,
 * a handoff, or the answer itself.
 */
export interface AwaitingAsk {
  ask: PendingAsk;
  /** The chat the answer's turn runs in. */
  sessionId: string;
  /** The turn that asked: the binding an answer must carry. */
  turnId: string;
  /** The principal whose turn asked: only its audience may answer (#4594). */
  turnPrincipalId: string;
  at: number;
}

/** A session start reserved before asynchronous backend routing finishes. */
export interface StartingSession {
  /** The principal whose request starts the session: its queue's audience until a turn runs (#4594). */
  principalId: string;
  queue: QueuedFollowUp[];
  cancelled: boolean;
  /** The request that starts the session, and its accepted-work revision (#964). */
  requestId?: string;
  revision?: number;
}

/** A handoff creation in flight (#61); `sessionId` is set once its destination exists. */
interface PendingHandoff {
  sessionId?: string;
  /** The principal that started it: until the destination is named, its account alone may ask after the key (#5939). */
  principalId: string;
}

/**
 * A handoff destination whose link to its source, and with it what it
 * inherited, is not yet known to be recorded (#5612 item 16): the write in
 * flight, or the last one's outcome, and what a retry writes again.
 */
export interface HandoffLink {
  readonly handoffId: string;
  /** Null for a destination found again after a restart: which chat it came from is gone with the process. */
  readonly sourceSessionId: string | null;
  readonly sourceTurns: number | null;
  /** What it inherited, read when the handoff started (#5612 part A2's review F3); an unknown account when unknown. */
  readonly inherited: import("./session-catalog-writes.js").HandoffProvenance;
  /** Settles true once a write recorded the link; never rejects. */
  readonly recorded: Promise<boolean>;
  /** Called once a write recorded it. */
  readonly onRecorded?: () => void;
}

/** A running handoff preparation summary (#61). */
interface HandoffPreparation {
  abort: AbortController;
  owner: unknown;
}

/** What a coordinator reports to, fixed when it is constructed. */
interface TurnCoordinatorOptions {
  /** Where collisions are reported; absent (a bare coordinator in a test) means silence. */
  log?: Logger;
  /** Told about every settled permission request, whichever path settled it. */
  onApprovalSettled?: (toolUseId: string, record: ToolResolutionRecord) => void;
  /**
   * Told whenever a session's pending follow-ups change (#1002), with whose
   * turn or start the session runs (#4594); null when it runs neither.
   */
  onQueueChanged?: (
    sessionId: string,
    change: FollowUpQueueChange,
    principalId: string | null,
  ) => void;
}

/**
 * What became of an ask request that is no longer pending (#910). Kept so a
 * repeated or late answer, or a status query after a lost receipt, gets the
 * host's actual outcome instead of silence.
 */
interface AskOutcome {
  requestId: string;
  sessionId: string | null;
  turnId: string;
  /** The principal whose turn asked: only its audience learns the outcome (#4594). Never sent. */
  turnPrincipalId: string;
  state: "accepted" | "closed";
  /** On `closed`: the turn ended, or the question was dismissed. */
  reason?: "ended" | "cancelled";
  /** On `accepted`: the submission that settled it, and who sent it. */
  submissionId?: string;
  principalId?: string;
  at: number;
}

/**
 * How long, and how many, ask outcomes the host remembers. 24 hours is the
 * client's maximum replay age (Queue A), so any answer a client may still
 * replay finds its outcome. The count bound keeps a host that asks a great
 * deal from growing this without limit; the oldest outcome goes first, and a
 * forgotten request answers `not_recognized`, which stops replay just the same.
 */
const ASK_OUTCOME_TTL_MS = 24 * 60 * 60 * 1000;
const ASK_OUTCOME_MAX = 1024;

interface PendingLocation {
  turn: RunningTurn;
  turnId: string;
  resolve: (result: LocationFix) => void;
  reject: (err: Error) => void;
}

interface PendingMask {
  turn: RunningTurn;
  turnId: string;
  resolve: (png: Uint8Array) => void;
  reject: (err: Error) => void;
}

/** What the browser's markup upload carries (#3975): the layer and the drawing's own summary. */
export interface MarkupSubmission {
  png: Uint8Array;
  marks: { pen: number; arrow: number; ellipse: number; text: number };
  notes: string[];
}

/**
 * A markup editor open in the browser (#3975). Its answer arrives over the
 * bounded HTTP upload route, which only the turn's own principal may use.
 */
interface PendingMarkup {
  turn: RunningTurn;
  turnId: string;
  principalId: string;
  /** The bound source's bytes, for the editor; refuses once the source changed. */
  source: () => { bytes: Uint8Array; type: string };
  resolve: (submission: MarkupSubmission) => void;
  reject: (err: Error) => void;
}

/**
 * A secret capture card open in the browser (#5703). The value arrives over
 * the secret request route, which only the turn's own principal, as the
 * host's human owner, may use; the route stores it and settles the request
 * with the outcome alone.
 */
export interface PendingSecret {
  turn: RunningTurn;
  turnId: string;
  principalId: string;
  name: string;
  origins: string[];
  placement: import("@schlessera/brain-ui-sdk/server").RequestSecretPlacement;
  /** A submission is storing: a second one waits for it rather than racing it. */
  storing: boolean;
  /** The card's frame as first sent, turn scope included: re-sent to a capable client that reconnects. */
  frame: import("@schlessera/brain-ui-sdk/protocol").ServerSecretRequest;
  resolve: (outcome: { stored: true } | { stored: false; reason: "declined" }) => void;
  reject: (err: Error) => void;
}

/** The ask kinds in the order every per-kind walk visits them. */
const ASK_KINDS: readonly AskKind[] = [
  "ask_user",
  "ask_user_list",
  "ask_user_rank",
  "ask_user_form",
];

/** Follow-ups remembered as started, so a late change to one is told so (#6568): far more than a client can race. */
const STARTED_FOLLOW_UPS_KEPT = 1024;

/** Edits of one follow-up open at once (#6571): far more than one reader has windows. */
const FOLLOW_UP_EDITS_KEPT = 16;

/** Chats whose host note about a stopped turn waits for their next turn (#5690): far more than run at once. */
const STOP_NOTES_KEPT = 1024;

/**
 * Mutable turn state for one ws host: the running session slots and every
 * pending interactive round-trip. This used to be six module-level globals
 * inside a 976-line handler; as instance state it is testable and owned by an
 * explicit object with a defined lifecycle.
 *
 * Every collection is private (#2515). Other modules read it through
 * read-only views and change it only through the intent methods below, so
 * each invariant (remove before settling, record the outcome, keep the
 * starting count and the session index in step) is written once, here.
 */
export class TurnCoordinator {
  readonly #log?: Logger;
  readonly #onApprovalSettled?: (toolUseId: string, record: ToolResolutionRecord) => void;
  readonly #onQueueChanged?: (
    sessionId: string,
    change: FollowUpQueueChange,
    principalId: string | null,
  ) => void;

  readonly #running = new Set<RunningTurn>();
  readonly #bySession = new Map<string, RunningTurn>();
  #startingSessions = 0;
  readonly #startingBySession = new Map<string, StartingSession>();
  readonly #unorderedSessions = new Set<string>();
  readonly #pendingApprovals = new Map<string, PendingApproval>();
  /** A client owns the answer, but invalidation/teardown still own its lifetime. */
  readonly #claimedApprovals = new Map<string, PendingApproval>();
  readonly #expiringApprovals = new Map<string, ExpiringApprovalRecord>();
  readonly #resolvedApprovals = new Map<string, ToolResolutionRecord>();
  readonly #asks = new Map<string, PendingAsk>();
  readonly #pendingLocation = new Map<string, PendingLocation>();
  readonly #pendingMask = new Map<string, PendingMask>();
  readonly #pendingMarkup = new Map<string, PendingMarkup>();
  readonly #pendingSecrets = new Map<string, PendingSecret>();
  readonly #handoffs = new Map<string, PendingHandoff>();
  readonly #handoffPreparations = new Map<string, HandoffPreparation>();
  readonly #handoffLinks = new Map<string, HandoffLink>();
  readonly #askOutcomes = new Map<string, AskOutcome>();
  /** Questions that deferred their answer to the next turn (#5691), oldest first. */
  readonly #awaiting = new Map<string, AwaitingAsk>();
  /**
   * Awaiting questions whose late answer the chat took and has not yet handed
   * to the backend (#6497), and whether something that ends an awaiting
   * question happened meanwhile, so a lost answer cannot give it back.
   */
  readonly #answering = new Map<string, { awaiting: AwaitingAsk; ended: boolean }>();
  /** What waits for a slot to finish the requests sent before a lost late answer (#6497). */
  readonly #afterEarlier = new Map<RunningTurn, Array<{ order?: number; fn: () => void }>>();
  /** The last drain of each turn's interactive requests, by the turn id it ended (#3553). */
  readonly #drained = new WeakMap<RunningTurn, { turnId: string; reason: string }>();
  readonly #authorizationRegistry = new Map<AuthorizationContext, number>();
  /** Follow-ups whose turn started, by id, with their session (#6568), oldest first. */
  readonly #startedFollowUps = new Map<string, string>();
  /** Each chat's host note about how its last turn ended, until its next turn request takes it (#5690). */
  readonly #stopNotes = new Map<string, import("./stop-note.js").StopNote>();

  constructor(options: TurnCoordinatorOptions = {}) {
    this.#log = options.log;
    this.#onApprovalSettled = options.onApprovalSettled;
    this.#onQueueChanged = options.onQueueChanged;
  }

  /** Every running session slot. */
  get running(): ReadonlySet<RunningTurn> {
    return this.#running;
  }

  /** Running slots by the session id they have been bound to. */
  get bySession(): ReadonlyMap<string, RunningTurn> {
    return this.#bySession;
  }

  /** Session starts still resolving their backend, counted against the concurrency cap. */
  get startingSessions(): number {
    return this.#startingSessions;
  }

  /** Known sessions reserved before asynchronous backend routing. */
  get startingBySession(): ReadonlyMap<string, StartingSession> {
    return this.#startingBySession;
  }

  /**
   * Sessions whose newest acceptance could not be recorded (#964). Their
   * recovery reads `unknown` until a later acceptance is recorded, so an
   * older persisted request can never stand in for newer work.
   */
  get unorderedSessions(): ReadonlySet<string> {
    return this.#unorderedSessions;
  }

  /** Permission requests waiting for an answer, by toolUseId. */
  get pendingApprovals(): ReadonlyMap<string, PendingApproval> {
    return this.#pendingApprovals;
  }

  /** Approvals currently writing their durable expiry fact (#4966 no ghost window). */
  get expiringApprovals(): ReadonlyMap<string, ExpiringApprovalRecord> {
    return this.#expiringApprovals;
  }

  /** Settled permission outcomes by toolUseId, bounded by MAX_RESOLVED_APPROVALS. */
  get resolvedApprovals(): ReadonlyMap<string, ToolResolutionRecord> {
    return this.#resolvedApprovals;
  }

  /** Pending `ask_user` requests, in the order they were opened. */
  get pendingAskUser(): ReadonlyMap<string, PendingAskUser> {
    return this.pendingAsks("ask_user");
  }

  /** Pending `ask_user_list` requests, in the order they were opened. */
  get pendingAskUserList(): ReadonlyMap<string, PendingAskUserList> {
    return this.pendingAsks("ask_user_list");
  }

  /** Pending `ask_user_rank` requests, in the order they were opened. */
  get pendingAskUserRank(): ReadonlyMap<string, PendingAskUserRank> {
    return this.pendingAsks("ask_user_rank");
  }

  /** Pending `ask_user_form` requests, in the order they were opened. */
  get pendingAskUserForm(): ReadonlyMap<string, PendingAskUserForm> {
    return this.pendingAsks("ask_user_form");
  }

  /** Location requests waiting for the client. */
  get pendingLocation(): ReadonlyMap<string, PendingLocation> {
    return this.#pendingLocation;
  }

  /** Mask requests waiting for the client. */
  get pendingMask(): ReadonlyMap<string, PendingMask> {
    return this.#pendingMask;
  }

  /**
   * Handoff creations in flight, by client-minted key (#61). Present from
   * acceptance until the destination is recorded or the attempt ends, so a
   * repeated key answers `pending` instead of starting a second session.
   */
  get handoffs(): ReadonlyMap<string, PendingHandoff> {
    return this.#handoffs;
  }

  /** Running handoff preparation summaries, by handoff key (#61). */
  get handoffPreparations(): ReadonlyMap<string, HandoffPreparation> {
    return this.#handoffPreparations;
  }

  /**
   * Handoff destinations whose link is not yet known to be recorded, by the
   * destination's session id (#5612 item 16). Held from the destination's
   * naming until a write records it, for as long as the process lives.
   */
  get handoffLinks(): ReadonlyMap<string, HandoffLink> {
    return this.#handoffLinks;
  }

  /** Every authorization context with at least one live owner or async lease. */
  get authorizationRegistry(): ReadonlyMap<AuthorizationContext, number> {
    return this.#authorizationRegistry;
  }

  /**
   * A session's follow-ups that the agent has not received yet, in the order
   * they will run (#1002): the one being handed over, then the queue. A session
   * still routing its first message holds its queue in `startingBySession`.
   */
  pendingFollowUps(sessionId: string): QueuedFollowUp[] {
    // The same precedence as chat dispatch, which queues into a start first.
    const starting = this.#startingBySession.get(sessionId);
    if (starting) return [...starting.queue];
    const turn = this.#bySession.get(sessionId);
    return turn ? [...(turn.handingOver ? [turn.handingOver] : []), ...turn.queue] : [];
  }

  /** Every session that has at least one pending follow-up. */
  sessionsWithFollowUps(): string[] {
    const ids = new Set<string>();
    for (const [sessionId, turn] of this.#bySession) {
      if (turn.handingOver || turn.queue.length > 0) ids.add(sessionId);
    }
    for (const [sessionId, starting] of this.#startingBySession) {
      if (starting.queue.length > 0) ids.add(sessionId);
    }
    return [...ids];
  }

  /**
   * Report a change to a session's pending follow-ups; a no-op without a
   * session. `principalId` is whose turn or start it belongs to (#4594), by
   * default the one the session runs now.
   */
  queueChanged(
    sessionId: string | null,
    change: FollowUpQueueChange = {},
    principalId: string | null = sessionId ? this.sessionPrincipal(sessionId) : null,
  ): void {
    if (!sessionId) return;
    // Dropping nothing changed nothing.
    if (change.dropped?.entries.length === 0 && !change.started) return;
    const startedId = change.started?.entry.followUpId;
    if (startedId) {
      this.#startedFollowUps.set(startedId, sessionId);
      if (this.#startedFollowUps.size > STARTED_FOLLOW_UPS_KEPT)
        this.#startedFollowUps.delete(this.#startedFollowUps.keys().next().value!);
    }
    this.#onQueueChanged?.(sessionId, change, principalId);
    this.#bySession.get(sessionId)?.recheckHold?.();
  }

  /**
   * Find one follow-up in its session's queue, or say why it is not there. One
   * being handed over has left the queue: it runs.
   */
  findFollowUp(
    sessionId: string,
    followUpId: string,
  ):
    | { slot: Pick<RunningTurn, "queue">; at: number; entry: QueuedFollowUp }
    | { refused: "started" | "not_pending" } {
    const turn = this.#bySession.get(sessionId);
    for (const slot of [this.#startingBySession.get(sessionId), turn]) {
      const at = slot?.queue.findIndex((entry) => entry.followUpId === followUpId) ?? -1;
      if (slot && at !== -1) return { slot, at, entry: slot.queue[at]! };
    }
    const started =
      turn?.handingOver?.followUpId === followUpId ||
      this.#startedFollowUps.get(followUpId) === sessionId;
    return { refused: started ? "started" : "not_pending" };
  }

  /**
   * Take one follow-up off its session's queue before it runs (#6568), or say
   * why it is not there to take. The slot takes its next entry with the same
   * synchronous `shift`, so an entry leaves by exactly one of the two. One
   * being handed over has left the queue: it runs.
   *
   * The caller owns the entry from here: it releases the lease and reports the
   * change.
   */
  takeFollowUp(
    sessionId: string,
    followUpId: string,
  ): { entry: QueuedFollowUp } | { refused: "started" | "not_pending" } {
    const found = this.findFollowUp(sessionId, followUpId);
    if ("refused" in found) return found;
    found.slot.queue.splice(found.at, 1);
    return { entry: found.entry };
  }

  /**
   * Give one follow-up another place in its session's queue (#6569), or say why
   * it has none to give. One synchronous step, as {@link takeFollowUp} is, so
   * the slot takes its next entry from the old order or from the new one.
   *
   * `last` is the entry that would have run last until now. The caller reports
   * the change.
   */
  moveFollowUp(
    sessionId: string,
    followUpId: string,
    to: FollowUpPosition,
  ):
    | { entry: QueuedFollowUp; last: QueuedFollowUp; queue: readonly QueuedFollowUp[] }
    | { refused: "started" | "not_pending" | "anchor_gone" } {
    const found = this.findFollowUp(sessionId, followUpId);
    if ("refused" in found) return found;
    const { at, entry } = found;
    const { queue } = found.slot;
    const last = queue.at(-1)!;
    const rest = queue.toSpliced(at, 1);
    const place =
      to === "first"
        ? 0
        : to === "last"
          ? rest.length
          : rest.findIndex((queued) => queued.followUpId === to.before);
    if (place === -1) return { refused: "anchor_gone" };
    if (place !== at) {
      queue.splice(at, 1);
      queue.splice(place, 0, entry);
      entry.moved = true;
    }
    return { entry, last, queue };
  }

  /**
   * An open edit holds `entry` for {@link FOLLOW_UP_EDIT_HOLD_MS} from now
   * (#6571). The slot looks at the hold when it would take the entry, so a hold
   * on one that waits behind a running turn costs nothing until then.
   */
  holdFollowUp(sessionId: string, entry: QueuedFollowUp, editId: string, now = Date.now()): void {
    const edits = (entry.edits ??= new Map());
    for (const [id, until] of edits) if (until <= now || id === editId) edits.delete(id);
    if (edits.size >= FOLLOW_UP_EDITS_KEPT) edits.delete(edits.keys().next().value!);
    edits.set(editId, now + FOLLOW_UP_EDIT_HOLD_MS);
    if (this.waitingOn(sessionId)?.id === entry.followUpId) this.queueChanged(sessionId);
  }

  /** An edit ended, saved or given up: its hold ends now (#6571). */
  releaseFollowUp(sessionId: string, entry: QueuedFollowUp, editId: string): void {
    const waiting = this.waitingOn(sessionId)?.id === entry.followUpId;
    if (entry.edits?.delete(editId) && waiting) this.queueChanged(sessionId);
  }

  /** The held follow-up a session's slot waits on, and until when at most (#6571). */
  waitingOn(sessionId: string, now = Date.now()): { id: string; until: number } | undefined {
    const turn = this.#bySession.get(sessionId);
    const next = turn?.recheckHold ? turn.queue[0] : undefined;
    const until = heldUntil(next, now);
    return next?.followUpId && until !== undefined ? { id: next.followUpId, until } : undefined;
  }

  /**
   * The principal whose turn a session's slot runs, or whose start reserved
   * it (#4594); null when it has neither.
   */
  sessionPrincipal(sessionId: string): string | null {
    return (
      this.#bySession.get(sessionId)?.principalId ??
      this.#startingBySession.get(sessionId)?.principalId ??
      null
    );
  }

  /**
   * Take every pending follow-up off a turn without running it: the queue
   * and the entry being handed over. Leases are released by the caller's
   * own path (the slot's loop releases a handed-over entry itself).
   */
  private takePending(turn: RunningTurn): {
    taken: QueuedFollowUp[];
    handingOver?: QueuedFollowUp;
  } {
    const handingOver = turn.handingOver;
    turn.handingOver = undefined;
    return { taken: turn.queue.splice(0), ...(handingOver ? { handingOver } : {}) };
  }

  /** Drop a session start's queue, releasing each lease, and report it. */
  dropStartingQueue(
    sessionId: string,
    starting: Pick<StartingSession, "queue" | "principalId">,
    reason: string,
  ): void {
    const dropped = starting.queue.splice(0);
    for (const entry of dropped) entry.releaseAuthorization();
    this.queueChanged(sessionId, { dropped: { entries: dropped, reason } }, starting.principalId);
  }

  /**
   * Count a session start against the concurrency cap and, for a known
   * session, reserve it so chat dispatch queues behind it. Pair with
   * `endStarting` on every exit.
   */
  beginStarting(sessionId: string | null | undefined, starting: StartingSession): void {
    if (sessionId) this.#startingBySession.set(sessionId, starting);
    this.#startingSessions += 1;
  }

  /** End a start begun with `beginStarting`; a newer reservation for the session is kept. */
  endStarting(sessionId: string | null | undefined, starting: StartingSession): void {
    this.#startingSessions = Math.max(0, this.#startingSessions - 1);
    if (sessionId && this.#startingBySession.get(sessionId) === starting) {
      this.#startingBySession.delete(sessionId);
    }
  }

  /** Make a slot running, indexed by its session once it has one. */
  registerTurn(turn: RunningTurn): void {
    this.#running.add(turn);
    if (turn.sessionId) this.#bySession.set(turn.sessionId, turn);
  }

  /** Index a running slot under the session id its backend just named. */
  bindSession(sessionId: string, turn: RunningTurn): void {
    this.#bySession.set(sessionId, turn);
  }

  /** Remove an ended slot; a newer slot indexed under the same session is kept. */
  unregisterTurn(turn: RunningTurn): void {
    if (turn.sessionId && this.#bySession.get(turn.sessionId) === turn) {
      this.#bySession.delete(turn.sessionId);
    }
    this.#running.delete(turn);
    this.requestEnded(turn, true);
  }

  /**
   * Run `fn` once `turn`'s slot has finished the request it runs now and
   * every request it holds that the host received before `order` (#6497),
   * each one's result out; now when no slot runs. An undefined `order` waits
   * for the current request only; a held request without one counts as
   * earlier.
   */
  afterEarlierRequests(turn: RunningTurn | undefined, order: number | undefined, fn: () => void) {
    if (!turn || !this.#running.has(turn)) {
      fn();
      return;
    }
    const waiting = this.#afterEarlier.get(turn);
    if (waiting) waiting.push({ order, fn });
    else this.#afterEarlier.set(turn, [{ order, fn }]);
  }

  /**
   * `turn`'s slot finished a request: run each waiter no request sent before
   * its order is still held for, once; every waiter when the slot `closed`.
   */
  requestEnded(turn: RunningTurn, closed = false): void {
    const waiting = this.#afterEarlier.get(turn);
    if (!waiting) return;
    const held = [turn.handingOver, ...turn.queue].filter((e) => e !== undefined);
    const due = waiting.filter(
      ({ order }) =>
        closed ||
        order === undefined ||
        !held.some((entry) => entry.sendOrder === undefined || entry.sendOrder < order),
    );
    const rest = waiting.filter((w) => !due.includes(w));
    if (rest.length) this.#afterEarlier.set(turn, rest);
    else this.#afterEarlier.delete(turn);
    for (const { fn } of due) {
      try {
        fn();
      } catch {
        /* One waiter's failure never strands the others. */
      }
    }
  }

  /** Record whether a session's newest acceptance was stored, ordering its recovery (#964). */
  setSessionOrdered(sessionId: string, ordered: boolean): void {
    if (ordered) this.#unorderedSessions.delete(sessionId);
    else this.#unorderedSessions.add(sessionId);
  }

  /** Reserve a handoff key (#61) until `releaseHandoff` is called with the same entry. */
  registerHandoff(handoffId: string, entry: PendingHandoff): void {
    this.#handoffs.set(handoffId, entry);
  }

  /** Release a handoff key, unless a newer attempt holds it. */
  releaseHandoff(handoffId: string, entry: PendingHandoff): void {
    if (this.#handoffs.get(handoffId) === entry) this.#handoffs.delete(handoffId);
  }

  /** Hold a destination's link write (#5612 item 16) until `releaseHandoffLink` is called with the same link. */
  holdHandoffLink(sessionId: string, link: HandoffLink): void {
    this.#handoffLinks.set(sessionId, link);
  }

  /** Forget a destination's link once recorded, unless a newer write holds it. */
  releaseHandoffLink(sessionId: string, link: HandoffLink): void {
    if (this.#handoffLinks.get(sessionId) === link) this.#handoffLinks.delete(sessionId);
  }

  /** Track a running handoff preparation summary (#61); it counts as an active run. */
  registerHandoffPreparation(handoffId: string, preparation: HandoffPreparation): void {
    this.#handoffPreparations.set(handoffId, preparation);
  }

  /** Stop tracking a preparation, unless a newer one holds the key. */
  releaseHandoffPreparation(handoffId: string, abort: AbortController): void {
    if (this.#handoffPreparations.get(handoffId)?.abort === abort)
      this.#handoffPreparations.delete(handoffId);
  }

  /** Remember what became of an ask request, within the TTL/count bounds. */
  recordAskOutcome(outcome: AskOutcome): void {
    const cutoff = outcome.at - ASK_OUTCOME_TTL_MS;
    for (const [id, existing] of this.#askOutcomes) {
      if (existing.at > cutoff && this.#askOutcomes.size < ASK_OUTCOME_MAX) break;
      this.#askOutcomes.delete(id);
    }
    // Re-inserting moves the entry to the end, so map order stays age order.
    this.#askOutcomes.delete(outcome.requestId);
    this.#askOutcomes.set(outcome.requestId, outcome);
  }

  /** The outcome for a request id, unless it has aged out. */
  askOutcome(requestId: string, now = Date.now()): AskOutcome | undefined {
    const outcome = this.#askOutcomes.get(requestId);
    if (!outcome) return undefined;
    if (outcome.at <= now - ASK_OUTCOME_TTL_MS) {
      this.#askOutcomes.delete(requestId);
      return undefined;
    }
    return outcome;
  }

  private closeAsk(
    p: { turn: RunningTurn; turnId: string; requestId: string },
    reason: "ended" | "cancelled",
  ): void {
    this.recordAskOutcome({
      requestId: p.requestId,
      sessionId: p.turn.sessionId,
      turnId: p.turnId,
      turnPrincipalId: p.turn.principalId,
      state: "closed",
      reason,
      at: Date.now(),
    });
  }

  /** The pending ask with this id, of whichever kind. */
  pendingAsk(requestId: string): PendingAsk | undefined {
    return this.#asks.get(requestId);
  }

  /** Pending asks of one kind, in the order they were opened. */
  pendingAsks<K extends AskKind>(kind: K): ReadonlyMap<string, PendingAskEntry<K>> {
    const asks = new Map<string, PendingAskEntry<K>>();
    for (const [id, ask] of this.#asks) {
      if (ask.kind === kind) asks.set(id, ask.entry as PendingAskEntry<K>);
    }
    return asks;
  }

  /**
   * Open an ask unless its id is already pending, and say whether it opened.
   *
   * The rule differs by kind today, and is preserved here until #2773 rules
   * on one: `ask_user` and `ask_user_list` replace their own kind's entry
   * from the same turn and refuse (and log) one from another turn, while any
   * other pending id refuses every kind without a log.
   */
  openAsk<K extends AskKind>(kind: K, entry: PendingAskEntry<K>): boolean {
    const existing = this.#asks.get(entry.requestId);
    if (existing) {
      if (existing.kind !== kind || (kind !== "ask_user" && kind !== "ask_user_list")) return false;
      if (this.collides(existing.entry, entry.requestId, entry.turn)) return false;
    }
    this.#asks.set(entry.requestId, { kind, entry } as PendingAsk);
    return true;
  }

  /**
   * Settle a pending ask with an answer: remove it and record who accepted
   * it. The caller resolves the entry's promise with the answer.
   */
  acceptAsk(ask: PendingAsk, submission: { submissionId: string; principalId: string }): void {
    const { entry } = ask;
    if (this.#asks.get(entry.requestId) === ask) this.#asks.delete(entry.requestId);
    this.recordAskOutcome({
      requestId: entry.requestId,
      sessionId: entry.turn.sessionId,
      turnId: entry.turnId,
      turnPrincipalId: entry.turn.principalId,
      state: "accepted",
      submissionId: submission.submissionId,
      principalId: submission.principalId,
      at: Date.now(),
    });
  }

  /**
   * Remove a pending ask of any kind and record why. Used by dismissal; a
   * turn ending goes through drainPendingForTurn.
   */
  cancelAsk(requestId: string): void {
    const p = this.#asks.get(requestId);
    this.#asks.delete(requestId);
    if (p) this.closeAsk(p.entry, "cancelled");
  }

  /**
   * Move a pending ask to the awaiting questions (#5691): its grace window
   * passed and its tool call returns the deferred result. False when it is no
   * longer this pending entry, or its turn has no chat to answer into.
   */
  deferAsk(ask: PendingAsk, now = Date.now()): boolean {
    const { entry } = ask;
    if (this.#asks.get(entry.requestId) !== ask || entry.turn.sessionId === null) return false;
    this.#asks.delete(entry.requestId);
    // Bounded like the outcomes: the oldest awaiting question ends first.
    for (const [id, existing] of this.#awaiting) {
      if (existing.at > now - ASK_OUTCOME_TTL_MS && this.#awaiting.size < ASK_OUTCOME_MAX) break;
      this.endAwaiting(id, existing, "ended", now);
    }
    this.#awaiting.set(entry.requestId, {
      ask,
      sessionId: entry.turn.sessionId,
      turnId: entry.turnId,
      turnPrincipalId: entry.turn.principalId,
      at: now,
    });
    return true;
  }

  /** The awaiting question with this id, unless it has aged out. */
  awaitingAsk(requestId: string, now = Date.now()): AwaitingAsk | undefined {
    const awaiting = this.#awaiting.get(requestId);
    if (awaiting && awaiting.at <= now - ASK_OUTCOME_TTL_MS) {
      this.endAwaiting(requestId, awaiting, "ended", now);
      return undefined;
    }
    return awaiting;
  }

  /** Every awaiting question, oldest first. */
  awaitingAsks(): readonly AwaitingAsk[] {
    return [...this.#awaiting.values()];
  }

  /**
   * End the awaiting questions of one chat, except those its turn `keepTurnId`
   * deferred, and record them closed as ended: an answer sent to one later
   * gets `closed`/`ended`, and its card offers Send as message (#3356).
   * Returns the request ids it ended.
   *
   * A question whose late answer the chat already took is ended too, unless
   * `keepAnswered`: if that answer is then lost before its turn, the question
   * does not come back (#6497). The end of a turn passes `keepAnswered`, since
   * every turn that ends before an answer's own turn was sent before it.
   */
  endAwaitingAsks(
    sessionId: string,
    keepTurnId?: string,
    { keepAnswered = false, now = Date.now() }: { keepAnswered?: boolean; now?: number } = {},
  ): string[] {
    const ended: string[] = [];
    for (const [id, awaiting] of this.#awaiting) {
      if (awaiting.sessionId !== sessionId || awaiting.turnId === keepTurnId) continue;
      this.endAwaiting(id, awaiting, "ended", now);
      ended.push(id);
    }
    if (!keepAnswered)
      for (const answering of this.#answering.values())
        if (answering.awaiting.sessionId === sessionId && answering.awaiting.turnId !== keepTurnId)
          answering.ended = true;
    return ended;
  }

  /** Dismiss one awaiting question; false when it is not awaiting. */
  cancelAwaitingAsk(requestId: string, now = Date.now()): boolean {
    const awaiting = this.#awaiting.get(requestId);
    if (!awaiting) return false;
    this.endAwaiting(requestId, awaiting, "cancelled", now);
    return true;
  }

  /** Settle an awaiting question with its late answer, and record who sent it. */
  acceptAwaitingAsk(
    awaiting: AwaitingAsk,
    submission: { submissionId: string; principalId: string },
    now = Date.now(),
  ): void {
    const { requestId } = awaiting.ask.entry;
    if (this.#awaiting.get(requestId) === awaiting) this.#awaiting.delete(requestId);
    this.#answering.set(requestId, { awaiting, ended: false });
    this.recordAskOutcome({
      requestId,
      sessionId: awaiting.sessionId,
      turnId: awaiting.turnId,
      turnPrincipalId: awaiting.turnPrincipalId,
      state: "accepted",
      submissionId: submission.submissionId,
      principalId: submission.principalId,
      at: now,
    });
  }

  /**
   * Undo `acceptAwaitingAsk` when the chat did not take the answer's message
   * (#5691): the question awaits again, and its outcome is forgotten, so the
   * same submission may be sent again.
   */
  reinstateAwaitingAsk(awaiting: AwaitingAsk): void {
    const { requestId } = awaiting.ask.entry;
    if (this.#answering.get(requestId)?.awaiting === awaiting) this.#answering.delete(requestId);
    if (this.#awaiting.has(requestId)) return;
    this.#askOutcomes.delete(requestId);
    this.#awaiting.set(requestId, awaiting);
  }

  /** The late answer to `awaiting` reached the backend (#6497): it stays settled. */
  lateAnswerDelivered(awaiting: AwaitingAsk): void {
    const { requestId } = awaiting.ask.entry;
    if (this.#answering.get(requestId)?.awaiting === awaiting) this.#answering.delete(requestId);
  }

  /**
   * The late answer to `awaiting` left without reaching the backend (#6497):
   * the question awaits again, its outcome forgotten so the same submission
   * may be sent again, or, if something ended it meanwhile, it is recorded
   * closed as ended. Undefined when the answer is not in flight.
   */
  lateAnswerLost(awaiting: AwaitingAsk, now = Date.now()): "reinstated" | "ended" | undefined {
    const { requestId } = awaiting.ask.entry;
    const answering = this.#answering.get(requestId);
    if (answering?.awaiting !== awaiting) return undefined;
    this.#answering.delete(requestId);
    if (answering.ended) {
      this.recordAskOutcome({
        requestId,
        sessionId: awaiting.sessionId,
        turnId: awaiting.turnId,
        turnPrincipalId: awaiting.turnPrincipalId,
        state: "closed",
        reason: "ended",
        at: now,
      });
      return "ended";
    }
    this.reinstateAwaitingAsk(awaiting);
    return "reinstated";
  }

  private endAwaiting(
    requestId: string,
    awaiting: AwaitingAsk,
    reason: "ended" | "cancelled",
    now: number,
  ): void {
    this.#awaiting.delete(requestId);
    this.recordAskOutcome({
      requestId,
      sessionId: awaiting.sessionId,
      turnId: awaiting.turnId,
      turnPrincipalId: awaiting.turnPrincipalId,
      state: "closed",
      reason,
      at: now,
    });
  }

  /** Open a permission request unless another turn holds its id; says whether it opened. */
  openApproval(toolUseId: string, entry: PendingApproval): boolean {
    if (this.#claimedApprovals.has(toolUseId) || this.#expiringApprovals.has(toolUseId))
      return false;
    if (this.collides(this.#pendingApprovals.get(toolUseId), toolUseId, entry.turn)) return false;
    this.#pendingApprovals.set(toolUseId, entry);
    return true;
  }

  /**
   * Transfer a pending answer to one handler. Keep it owned through any
   * storage wait so invalidation/teardown can still expire it exactly once.
   */
  claimApproval(
    toolUseId: string,
    accepts: (p: PendingApproval) => boolean = () => true,
  ): PendingApproval | undefined {
    const p = this.#pendingApprovals.get(toolUseId);
    if (!p || !accepts(p)) return undefined;
    this.#pendingApprovals.delete(toolUseId);
    this.#claimedApprovals.set(toolUseId, p);
    return p;
  }

  /** Update a pending approval card in place under the same toolUseId (#4966). */
  updateApproval(
    toolUseId: string,
    update: { revision: string; description?: string; network?: NetworkApprovalOffer },
  ): PendingApproval | undefined {
    const p = this.#pendingApprovals.get(toolUseId);
    if (!p) return undefined;
    p.request = {
      ...p.request,
      revision: update.revision,
      ...(update.description !== undefined ? { description: update.description } : {}),
      ...(update.network !== undefined ? { network: update.network } : {}),
    };
    p.revisionUpdatedAt = Date.now();
    return p;
  }

  /** Settle a pending Network approval host-side as granted by a sibling or standing grant (#4966, #3595). */
  settleApprovalByGrant(
    toolUseId: string,
    scope: NetworkApprovalScope | undefined,
    reason: string,
    grantedClasses?: readonly string[],
    rule = false,
  ): boolean {
    const p = this.#pendingApprovals.get(toolUseId);
    if (!p) return false;
    if (p.request.networkCard?.signal?.aborted) {
      this.expireApproval(
        toolUseId,
        "The network request stopped waiting.",
        "operation_cancelled",
        (entry) => entry === p,
      );
      return false;
    }
    const refusal = p.revalidate?.();
    if (refusal) {
      this.expireApproval(toolUseId, refusal, "safety_changed", (entry) => entry === p);
      return false;
    }
    this.#pendingApprovals.delete(toolUseId);
    p.request.networkCard?.onGrantedByGrant?.(scope, grantedClasses);
    this.recordApprovalOutcome(toolUseId, {
      outcome: "granted",
      turnId: p.turnId,
      principalId: p.turn.principalId,
      sessionId: p.turn.sessionId,
      ...(scope ? { networkScope: scope } : {}),
      grantedByGrant: true,
      ...networkOutcome(p.request, rule),
      reason,
    });
    p.resolve({
      behavior: "allow",
      ...(scope ? { networkScope: scope } : {}),
      grantedByGrant: true,
    });
    return true;
  }

  /** Settle every pending non-managed Network approval in `sessionId` (or `sourceTurnId` when unbound) matching `predicate`. */
  settleSiblingNetworkApprovals(
    sessionId: string | null,
    sourceTurnId: string,
    excludeToolUseId: string,
    predicate: (req: PermissionRequest) => boolean,
    scope: NetworkApprovalScope | undefined,
    reason: string,
    grantedClasses?: readonly string[],
  ): number {
    let settled = 0;
    for (const [id, p] of [...this.#pendingApprovals]) {
      if (id === excludeToolUseId) continue;
      if (sessionId !== null ? p.turn.sessionId !== sessionId : p.turnId !== sourceTurnId) continue;
      if (p.request.toolName !== "Network" || !p.request.networkCard) continue;
      if (p.request.network?.managedReference) continue;
      if (!predicate(p.request)) continue;
      if (this.settleApprovalByGrant(id, scope, reason, grantedClasses)) settled++;
    }
    return settled;
  }

  /** Expire a waiting or claimed answer; late handlers can no longer settle it. */
  expireApproval(
    toolUseId: string,
    reason: string,
    cause: ApprovalExpiryCause,
    accepts: (p: PendingApproval) => boolean = () => true,
  ): boolean {
    const p = this.#pendingApprovals.get(toolUseId) ?? this.#claimedApprovals.get(toolUseId);
    if (!p || !accepts(p)) return false;
    this.#pendingApprovals.delete(toolUseId);
    this.#claimedApprovals.delete(toolUseId);
    this.#expiringApprovals.set(toolUseId, {
      turnId: p.turnId,
      principalId: p.turn.principalId,
      sessionId: approvalSession(p.request, p.turn),
      reason,
      expiryCause: cause,
    });
    if (p.expire) p.expire(reason, cause);
    else {
      this.recordApprovalOutcome(toolUseId, {
        outcome: "expired",
        turnId: p.turnId,
        principalId: p.turn.principalId,
        sessionId: approvalSession(p.request, p.turn),
        expiryCause: cause,
        ...networkOutcome(p.request),
        reason,
      });
      p.resolve({ behavior: "deny", message: reason }, undefined, {
        cause,
        reason,
        outcome: expirySpanOutcome(p.turn, p.turnId, cause, reason),
      });
    }
    return true;
  }

  /** Whether `claimed` is still the live claimed approval for `toolUseId`. */
  isApprovalClaimed(toolUseId: string, claimed: PendingApproval): boolean {
    return this.#claimedApprovals.get(toolUseId) === claimed;
  }

  /** Answer a claimed permission request and record its outcome. Returns true iff settled. */
  settleApproval(
    toolUseId: string,
    claimed: PendingApproval,
    decision: PermissionDecision,
    response: {
      principalId: string;
      always?: boolean;
      channel?: ApprovalChannel;
      networkScope?: NetworkApprovalScope;
      /** The answer saved a standing rule for the host (#5687). */
      networkRule?: true;
      /** What the answer did, when the default receipt would misname it (#5687). */
      reason?: string;
    },
  ): boolean {
    if (this.#claimedApprovals.get(toolUseId) !== claimed) return false;
    const refusal = decision.behavior === "allow" ? claimed.revalidate?.() : null;
    if (refusal) {
      this.expireApproval(toolUseId, refusal, "safety_changed", (p) => p === claimed);
      return false;
    }
    this.#claimedApprovals.delete(toolUseId);
    this.recordApprovalOutcome(toolUseId, {
      outcome: decision.behavior === "deny" ? "denied" : "granted",
      turnId: claimed.turnId,
      principalId: claimed.turn.principalId,
      sessionId: approvalSession(claimed.request, claimed.turn),
      ...networkOutcome(claimed.request, response.networkRule),
      ...(response.channel ? { channel: response.channel } : {}),
      ...(response.networkScope ? { networkScope: response.networkScope } : {}),
      ...(response.reason ? { reason: response.reason } : {}),
    });
    claimed.resolve(decision, response);
    return true;
  }

  /** Open a location request unless another turn holds its id; says whether it opened. */
  openLocation(requestId: string, entry: PendingLocation): boolean {
    if (this.collides(this.#pendingLocation.get(requestId), requestId, entry.turn)) return false;
    this.#pendingLocation.set(requestId, entry);
    return true;
  }

  /** Remove and return a pending location request that `accepts` matches; the caller settles it. */
  claimLocation(
    requestId: string,
    accepts: (p: PendingLocation) => boolean = () => true,
  ): PendingLocation | undefined {
    const p = this.#pendingLocation.get(requestId);
    if (!p || !accepts(p)) return undefined;
    this.#pendingLocation.delete(requestId);
    return p;
  }

  /** Open a mask request unless another turn holds its id; says whether it opened. */
  openMask(requestId: string, entry: PendingMask): boolean {
    if (this.collides(this.#pendingMask.get(requestId), requestId, entry.turn)) return false;
    this.#pendingMask.set(requestId, entry);
    return true;
  }

  /** Remove and return a pending mask request that `accepts` matches; the caller settles it. */
  claimMask(
    requestId: string,
    accepts: (p: PendingMask) => boolean = () => true,
  ): PendingMask | undefined {
    const p = this.#pendingMask.get(requestId);
    if (!p || !accepts(p)) return undefined;
    this.#pendingMask.delete(requestId);
    return p;
  }

  /** Open a markup request unless another turn holds its id; says whether it opened. */
  openMarkup(requestId: string, entry: PendingMarkup): boolean {
    if (this.collides(this.#pendingMarkup.get(requestId), requestId, entry.turn)) return false;
    this.#pendingMarkup.set(requestId, entry);
    return true;
  }

  /** A pending markup request that `accepts` matches, left open: an upload checks before it reads. */
  peekMarkup(
    requestId: string,
    accepts: (p: PendingMarkup) => boolean = () => true,
  ): PendingMarkup | undefined {
    const p = this.#pendingMarkup.get(requestId);
    return p && accepts(p) ? p : undefined;
  }

  /** Remove and return a pending markup request that `accepts` matches; the caller settles it. */
  claimMarkup(
    requestId: string,
    accepts: (p: PendingMarkup) => boolean = () => true,
  ): PendingMarkup | undefined {
    const p = this.#pendingMarkup.get(requestId);
    if (!p || !accepts(p)) return undefined;
    this.#pendingMarkup.delete(requestId);
    return p;
  }

  /** Reject and remove every pending markup request `orphaned` names. */
  drainMarkup(orphaned: (p: PendingMarkup) => boolean, reason: string): void {
    for (const [id, p] of this.#pendingMarkup) {
      if (!orphaned(p)) continue;
      this.#pendingMarkup.delete(id);
      p.reject(new Error(reason));
    }
  }

  /** Markup requests waiting for the browser. */
  get pendingMarkup(): ReadonlyMap<string, PendingMarkup> {
    return this.#pendingMarkup;
  }

  /** Open a secret request unless another turn holds its id; says whether it opened. */
  openSecret(requestId: string, entry: PendingSecret): boolean {
    if (this.collides(this.#pendingSecrets.get(requestId), requestId, entry.turn)) return false;
    this.#pendingSecrets.set(requestId, entry);
    return true;
  }

  /** A pending secret request that `accepts` matches, left open: a submission checks before it stores. */
  peekSecret(
    requestId: string,
    accepts: (p: PendingSecret) => boolean = () => true,
  ): PendingSecret | undefined {
    const p = this.#pendingSecrets.get(requestId);
    return p && accepts(p) ? p : undefined;
  }

  /** Remove and return a pending secret request that `accepts` matches; the caller settles it. */
  claimSecret(
    requestId: string,
    accepts: (p: PendingSecret) => boolean = () => true,
  ): PendingSecret | undefined {
    const p = this.#pendingSecrets.get(requestId);
    if (!p || !accepts(p)) return undefined;
    this.#pendingSecrets.delete(requestId);
    return p;
  }

  /** Reject and remove every pending secret request `orphaned` names. */
  drainSecrets(orphaned: (p: PendingSecret) => boolean, reason: string): void {
    for (const [id, p] of this.#pendingSecrets) {
      if (!orphaned(p)) continue;
      this.#pendingSecrets.delete(id);
      p.reject(new Error(reason));
    }
  }

  /** Secret requests waiting for the owner. */
  get pendingSecrets(): ReadonlyMap<string, PendingSecret> {
    return this.#pendingSecrets;
  }

  /** Unguessable: the id names the route the value is posted to. */
  nextSecretRequestId(): string {
    return `secret-${crypto.randomUUID()}`;
  }

  /** Unguessable, unlike the counters: the id names an upload route. */
  nextMarkupRequestId(): string {
    return `markup-${crypto.randomUUID()}`;
  }

  private locationCounter = 0;
  private maskCounter = 0;

  nextLocationRequestId(): string {
    return `loc-${Date.now().toString(36)}-${++this.locationCounter}`;
  }

  nextMaskRequestId(): string {
    return `mask-${Date.now().toString(36)}-${++this.maskCounter}`;
  }

  /**
   * Backend runs occupying the concurrency cap: running and starting turns,
   * and handoff preparation summaries (#61). Every admission check reads
   * this, so no kind of run can slip past the others.
   */
  activeRuns(): number {
    return this.#running.size + this.#startingSessions + this.#handoffPreparations.size;
  }

  /** True while any session has a running turn. */
  isTurnActive(): boolean {
    return this.#running.size > 0;
  }

  /** Construct and synchronously register a context with its initial reference. */
  openAuthorization(input: {
    principalId: string;
    expiresAt: number;
    valid: boolean;
  }): AuthorizationContext {
    const registry = this.#authorizationRegistry;
    let initialReleased = false;
    const releaseReference = () => {
      const count = registry.get(authorization);
      if (count === undefined) return;
      if (count === 1) registry.delete(authorization);
      else registry.set(authorization, count - 1);
    };
    const authorization: AuthorizationContext = {
      [authorizationContextBrand]: true,
      ...input,
      retain: () => {
        const count = registry.get(authorization);
        if (count === undefined) {
          throw new Error("Cannot retain a released authorization context");
        }
        registry.set(authorization, count + 1);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          releaseReference();
        };
      },
      release: () => {
        if (initialReleased) return;
        initialReleased = true;
        releaseReference();
      },
    };
    registry.set(authorization, 1);
    return authorization;
  }

  /** Add principals whose registered authorization context has expired. */
  collectExpiredPrincipalIds(now: number, ids: Set<string>): void {
    for (const authorization of this.#authorizationRegistry.keys()) {
      if (authorization.valid && authorization.expiresAt <= now) {
        ids.add(authorization.principalId);
      }
    }
  }

  /** Invalidate every registered context belonging to one of these principals. */
  invalidateAuthorizations(principalIds: ReadonlySet<string>): void {
    for (const authorization of this.#authorizationRegistry.keys()) {
      if (principalIds.has(authorization.principalId)) authorization.valid = false;
    }
  }

  /**
   * Record revocation without aborting running work. Unstarted queued work is
   * removed per sender, while a current turn merely carries the invalid marker.
   */
  revokePrincipals(principalIds: ReadonlySet<string>): RunningTurn[] {
    const affectedRunning: RunningTurn[] = [];
    this.invalidateAuthorizations(principalIds);
    for (const turn of this.#running) {
      if (principalIds.has(turn.principalId)) {
        affectedRunning.push(turn);
      }
      const dropped: QueuedFollowUp[] = [];
      turn.queue = turn.queue.filter((entry) => {
        if (!principalIds.has(entry.principalId)) return true;
        entry.releaseAuthorization();
        dropped.push(entry);
        return false;
      });
      // A handed-over entry is dropped by the slot's own authorization check
      // before it reaches the backend, which reports it there.
      this.queueChanged(turn.sessionId, { dropped: { entries: dropped, reason: REVOKED_REASON } });
    }
    return affectedRunning;
  }

  /**
   * Cancel every running turn and session start (used on shutdown), then
   * settle any pending request whose turn is no longer running, so nothing a
   * caller awaits is left unsettled. Returns whether any turn or start was
   * cancelled.
   */
  cancelAll(reason: string): boolean {
    const hadWork = this.#running.size > 0 || this.#startingBySession.size > 0;
    for (const [sessionId, starting] of this.#startingBySession) {
      starting.cancelled = true;
      // Release, never truncate: each entry's lease settles host work it carries.
      this.dropStartingQueue(sessionId, starting, reason);
    }
    for (const turn of [...this.#running]) this.cancelTurn(turn, reason);
    const orphaned = new Set<RunningTurn>();
    for (const p of this.#pendingApprovals.values()) orphaned.add(p.turn);
    for (const p of this.#claimedApprovals.values()) orphaned.add(p.turn);
    for (const p of this.#asks.values()) orphaned.add(p.entry.turn);
    for (const p of this.#pendingLocation.values()) orphaned.add(p.turn);
    for (const p of this.#pendingMask.values()) orphaned.add(p.turn);
    for (const p of this.#pendingMarkup.values()) orphaned.add(p.turn);
    for (const p of this.#pendingSecrets.values()) orphaned.add(p.turn);
    for (const turn of orphaned) this.drainPendingForTurn(turn, reason);
    return hadWork;
  }

  /** Cancel a session's current turn and drop its queued follow-ups. */
  cancelTurn(turn: RunningTurn, reason: string): void {
    turn.cancelled = true;
    // The handed-over entry's lease belongs to the slot's loop, which
    // releases it on the way out; it is reported as dropped here.
    const { taken, handingOver } = this.takePending(turn);
    for (const entry of taken) entry.releaseAuthorization();
    this.queueChanged(turn.sessionId, {
      dropped: { entries: handingOver ? [handingOver, ...taken] : taken, reason },
    });
    clearTimeout(turn.timeoutHandle);
    // Drain before abort listeners run so pending cards retain cancellation reason (#1763).
    this.drainPendingForTurn(turn, reason);
    turn.abortController.abort();
  }

  /**
   * Keep the host note about how `sessionId`'s last turn ended for its next turn requests (#5690), replacing any
   * earlier one. Bounded: the oldest chat's drops.
   */
  setStopNote(sessionId: string, note: import("./stop-note.js").StopNote): void {
    this.#stopNotes.delete(sessionId);
    this.#stopNotes.set(sessionId, note);
    if (this.#stopNotes.size > STOP_NOTES_KEPT)
      this.#stopNotes.delete(this.#stopNotes.keys().next().value!);
  }

  /**
   * The host note `sessionId`'s next turn request carries (#5690). It stays until a turn that carried it ends with its
   * backend call resolved (`settleStopNote`): a turn whose backend rejected before taking it offers it again, and the
   * backend's owned store delivers one `id` once.
   */
  peekStopNote(sessionId: string): import("./stop-note.js").StopNote | undefined {
    return this.#stopNotes.get(sessionId);
  }

  /** The backend took note `id` for `sessionId` (#5690); a later note under the chat stays. */
  settleStopNote(sessionId: string, id: string): void {
    if (this.#stopNotes.get(sessionId)?.id === id) this.#stopNotes.delete(sessionId);
  }

  /** Record now, or retain the actor across the pre-recorder startup window. */
  recordCancellation(turn: RunningTurn, principalId: string): void {
    // The owner's own Stop (#5690): its note never says the host stopped the turn.
    turn.ownerCancelledTurnId = turn.turnId;
    if (turn.recorder) turn.recorder.recordCancellation(principalId);
    else turn.pendingCancellationPrincipalIds.push(principalId);
  }

  /** The owner denied tool call `toolUseId` of turn `turnId` on its card (#5690): its refusal is the owner's. */
  ownerDenied(turnId: string, toolUseId: string): boolean {
    const record = this.#resolvedApprovals.get(toolUseId);
    return record?.turnId === turnId && record.outcome === "denied";
  }

  /** The terminal host receipt distinguishes an expired card from an owner denial (#5685). */
  networkRefusal(
    turnId: string,
    toolUseId: string,
  ): false | "superseded" | "expired" | "unconfirmed" {
    const record = this.#resolvedApprovals.get(toolUseId);
    if (record?.turnId !== turnId) return "unconfirmed";
    if (record.outcome === "denied") return false;
    if (record.outcome !== "expired" || record.expiryCause === "grant_storage_failed")
      return "unconfirmed";
    return "expired";
  }

  /**
   * A Google read card's allowing answer that never left (#5604 item 9): the
   * request that carried it was stopped before it reached Google. Its granted
   * outcome is marked with the host's reason token and told again, so every
   * connection that asked for host outcomes learns it under the card's id, and
   * a late reply's resolution carries it. Only a granted outcome of the same
   * turn is marked, once; an evicted one is left unknown. Says whether it
   * marked one.
   */
  markApprovalWithheld(toolUseId: string, turnId: string, withheld: { reason: string }): boolean {
    const record = this.#resolvedApprovals.get(toolUseId);
    if (!record || record.outcome !== "granted" || record.turnId !== turnId || record.withheld)
      return false;
    this.recordApprovalOutcome(toolUseId, { ...record, withheld: { reason: withheld.reason } });
    return true;
  }

  /** Record a settled permission outcome and tell the host. */
  recordApprovalOutcome(toolUseId: string, record: ToolResolutionRecord): void {
    this.#expiringApprovals.delete(toolUseId);
    this.#resolvedApprovals.delete(toolUseId);
    this.#resolvedApprovals.set(toolUseId, record);
    while (this.#resolvedApprovals.size > MAX_RESOLVED_APPROVALS) {
      const oldest = this.#resolvedApprovals.keys().next().value;
      if (oldest === undefined) break;
      this.#resolvedApprovals.delete(oldest);
    }
    this.#onApprovalSettled?.(toolUseId, record);
  }

  /**
   * Why this turn's interactive requests were drained, when they were for
   * this turn id. A drain runs once, so a request a backend raises after it
   * (a turn limit that ran out before the question reached the bridge) would
   * never settle and would park startTurn until restart (#3553). Openers
   * refuse with this reason instead.
   */
  drainedReason(turn: RunningTurn, turnId: string): string | undefined {
    const drained = this.#drained.get(turn);
    return drained?.turnId === turnId ? drained.reason : undefined;
  }

  /**
   * Refuse an ask raised after its turn's drain: record it closed as ended,
   * as the drain would have, and return the drain's reason. Undefined when
   * the turn's requests were not drained and the ask may open.
   */
  refuseDrainedAsk(p: {
    turn: RunningTurn;
    turnId: string;
    requestId: string;
  }): string | undefined {
    const reason = this.drainedReason(p.turn, p.turnId);
    if (reason !== undefined) this.closeAsk(p, "ended");
    return reason;
  }

  /** Resolve/reject every pending interactive request belonging to one turn. */
  drainPendingForTurn(turn: RunningTurn, reason: string, options?: { terminal?: boolean }): void {
    // Timeout and budget stops drain cards before abort listeners run, so the
    // card and any later question retain the same terminal reason.
    const ended =
      options?.terminal === true ||
      turn.timedOutTurnId === turn.turnId ||
      turn.hostStop?.turnId === turn.turnId ||
      turn.cancelled ||
      turn.abortController?.signal.aborted;
    if (ended && this.#drained.get(turn)?.turnId !== turn.turnId)
      this.#drained.set(turn, { turnId: turn.turnId, reason });
    for (const [id, p] of [...this.#pendingApprovals, ...this.#claimedApprovals]) {
      if (p.turn !== turn) continue;
      // A terminal turn settles its own cards: no tool_result is coming, and
      // a client must be able to clear the card without waiting for one.
      this.expireApproval(id, reason, "turn_ended", (entry) => entry === p);
    }
    // Kind by kind, in the order the per-kind maps were once drained.
    for (const kind of ASK_KINDS) {
      for (const [id, { kind: pendingKind, entry: p }] of this.#asks) {
        if (pendingKind !== kind || p.turn !== turn) continue;
        p.reject(new Error(reason));
        this.#asks.delete(id);
        this.closeAsk(p, "ended");
      }
    }
    this.drainClientBoundForTurn(turn, reason);
  }

  /**
   * Reject only the requests that NEED a live client at this instant —
   * location and mask, whose sibling handlers already fail fast with no
   * client attached. Approvals and ask-user cards deliberately survive a
   * disconnect: on a phone the socket drops at every screen lock, and before
   * this split a pending approval was silently denied the moment the screen
   * went dark ("Client disconnected") while one raised DURING the dark parked
   * until the turn timeout. Both now hold, bounded by the turn timeout, and
   * re-deliver on reconnect.
   */
  drainClientBoundForTurn(turn: RunningTurn, reason: string): void {
    for (const [id, p] of this.#pendingLocation) {
      if (p.turn !== turn) continue;
      p.reject(new Error(reason));
      this.#pendingLocation.delete(id);
    }
    for (const [id, p] of this.#pendingMask) {
      if (p.turn !== turn) continue;
      p.reject(new Error(reason));
      this.#pendingMask.delete(id);
    }
    for (const [id, p] of this.#pendingMarkup) {
      if (p.turn !== turn) continue;
      p.reject(new Error(reason));
      this.#pendingMarkup.delete(id);
    }
    for (const [id, p] of this.#pendingSecrets) {
      if (p.turn !== turn) continue;
      p.reject(new Error(reason));
      this.#pendingSecrets.delete(id);
    }
  }

  /**
   * Interactive-request ids (tool-approval / ask-user / location) must be
   * globally unique so an inbound response resolves the correct turn's
   * promise. The current backends mint unique ids (SDK tool-use ids,
   * crypto.randomUUID, a host counter), so a collision across live turns means
   * a future backend broke that invariant — fail the new request loudly rather
   * than silently overwriting (and thus resolving) another turn's entry.
   */
  private collides(
    existing: { turn: RunningTurn } | undefined,
    id: string,
    turn: RunningTurn,
  ): boolean {
    if (existing && existing.turn !== turn) {
      this.#log?.emit({
        severityText: "ERROR",
        body: "interactive id collision: already pending for another turn",
        attributes: { "request.id": id },
      });
      return true;
    }
    return false;
  }
}
