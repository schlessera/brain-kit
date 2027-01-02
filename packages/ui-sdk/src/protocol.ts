export type { SafetyFuturePrepare, SafetyFutureCommit, SafetyFuturePrepared } from "./safety.js";
export {
  SESSION_SAFETY_CAPABILITY,
  SAFETY_READ_CAPABILITIES,
  SAFETY_HOST_REVIEW_MAX_INPUTS,
} from "./safety-capabilities.js";
export type {
  SafetyReviewBody,
  SafetyReviewReceipt,
  SafetyReviewResponse,
  SafetyHostReviewOffer,
  SafetyHostReviewBody,
  SafetyHostReviewReceipt,
  SafetyHostReviewResponse,
  SafetyGroupReviewBody,
  SafetyGroupReviewReceipt,
  SafetyGroupReviewResponse,
  SafetyHostFuturePrepare,
  SafetyHostFuturePrepared,
  SafetyHostFutureResult,
  SafetyHostFutureStatus,
  SafetyHostFutureScope,
  SafetyHostFutureScopeResult,
  SafetySessionKey,
  SafetyTarget,
  SafetyIdentity,
  SafetyHistoryProjection,
  SafetyRecord,
  SafetyPage,
  SafetyUpdate,
  SafetyUnavailable,
  SafetyCapabilities,
  ClientSafetyRead,
  ClientSafetySubscribe,
  ClientSafetyUnsubscribe,
  ServerSafetyHistory,
  ServerSafetyUpdate,
  ServerSafetyUnavailable,
} from "./safety.js";
import type {
  ClientSafetyRead,
  ClientSafetySubscribe,
  ClientSafetyUnsubscribe,
  ServerSafetyHistory,
  ServerSafetyUpdate,
  ServerSafetyUnavailable,
  SafetyCapabilities,
  SafetyHostReviewOffer,
} from "./safety.js";
// ============================================================
// brain-kit chat-UI wire protocol
//
// Shared between the brain-ui server and client, and implemented by every
// AgentBackend. This protocol is a COMPATIBILITY CONTRACT (see
// docs/integration-contract.md): it is not pluggable, message types are only
// ever added, and fields are only ever added optionally. It descends from
// the chat UI's original protocol, with two deliberate cleanups:
//   - ProviderInfo.provider (closed vendor union) → optional `vendor` hint
//   - agent-specific phrasing neutralized (any backend may serve these frames)
//
// Naming note: the wire field `providerId` predates the AgentBackend seam and
// is kept for client compatibility. Server-side it is the opaque `profileId`
// passed to AgentBackend.startTurn — a (backend, model, endpoint) profile from
// listProfiles().
//
// Parallel sessions (protocol rev 2, additive): server frames MAY carry a
// `sessionId` scoping them to one running session; clients demux by it. A
// frame without `sessionId` means "the only running session" (legacy
// single-session servers). `cancel` MAY carry a sessionId; without one it
// cancels the sole running session and is an error when several run.
// ============================================================

/**
 * Mixin for session-scoped server frames. All content/lifecycle frames extend
 * it; `sessionId` is optional for wire compatibility with single-session
 * servers, but multi-session servers MUST set it on every scoped frame.
 */
import type { ImportedTrack, TrackFormat, TrackSummary } from "@schlessera/brain-geo";
import type { AskUserFormSpec } from "./tool-contracts/form.js";
import type { Block } from "./tool-contracts/blocks.js";
export { stateRoomWarning, stateRoomCopy } from "./state-room.js";
export { historyDigestRow, historyDigestSession } from "./history-digest.js";
export { compactHistoryRow, type CompactHistoryMessage } from "./compact-history.js";
import type { CapabilityReport } from "./capability-report.js";
export {
  CAPABILITY_REASONS,
  CAPABILITY_REMEDIES,
  type CapabilityAvailability,
  type CapabilityEntry,
  type CapabilityGroup,
  type CapabilityId,
  type CapabilityLimit,
  type CapabilityMode,
  type CapabilityOperation,
  type CapabilityReason,
  type CapabilityRefusal,
  type CapabilityRemedy,
  type CapabilityReport,
  type EvidenceFreshness,
  type GuaranteeStrength,
} from "./capability-report.js";
export {
  LONG_CHAT_STEP_TOKENS,
  CACHE_LIFETIME_FALLBACK_MS,
  longChatStep,
  longChatIdle,
  longChatCopy,
  approximateTokens,
  longChatNotice,
} from "./long-chat.js";

/** One host observation from actual resumed-state admission, never live free space. */
export interface StateRoomObservation {
  usedBytes: number;
  allowanceBytes: number;
  /** Server wall-clock milliseconds when these bytes were measured. */
  observedAt: number;
}

/**
 * How large a conversation's provider requests have become (#5695): one host
 * observation at the end of a settled turn, never a live estimate.
 */
export interface ContextSizeObservation {
  /**
   * Prompt-side tokens (input + cache read + cache creation) of the final
   * main-thread provider request of the last settled turn. A subagent's
   * request is never the observation.
   */
  promptTokens: number;
  /** Prompt-side tokens of the session's first main-thread provider request. */
  baselineTokens: number;
  /** Server wall-clock milliseconds when that turn settled. */
  observedAt: number;
  /**
   * The provider cache lifetime last observed for this session, from the
   * provider's cache-creation split. Absent means unreported; a client then
   * uses {@link CACHE_LIFETIME_FALLBACK_MS}.
   */
  cacheLifetimeMs?: number;
  /**
   * How long before the frame was sent the observation was made, on the
   * host's clock. A client places `observedAt` on its own clock with it
   * (receipt time − `ageMs`), so a skewed device clock cannot call a warm
   * cache expired. Absent: compare `observedAt` directly.
   */
  ageMs?: number;
}

export interface SessionScoped {
  sessionId?: string;
  /**
   * Host-generated id of the turn this frame belongs to (rev 2, additive).
   * Hosts stamp it on every scoped frame. A client that declares protocol
   * revision {@link PROTOCOL_REV_CLIENT_ECHO} (3) or later in its
   * `client_hello` MUST echo it on every interactive reply (approvals,
   * ask-user, location), so round-trips correlate by `turnId + requestId`;
   * a host refuses such a reply without it. A client that declares nothing
   * is treated as revision 2 and is not required to echo.
   */
  turnId?: string;
}

/** Protocol revision spoken by this ui-sdk build. Additions never bump it; only semantics changes do. */
export const PROTOCOL_REV = 5;

/**
 * What each revision added, and what a peer declaring it promises.
 *
 * - **2** — parallel sessions, host-minted `turnId`, `server_hello`.
 * - **3** — the client half: `client_hello`, and `turnId` echoed on every
 *   interactive reply. A client declaring 3 is REQUIRED to echo, which is what
 *   lets a host reject a reply it cannot correlate instead of guessing. A
 *   client that declares nothing is treated as rev 2 and stays tolerated.
 */
export const PROTOCOL_REV_CLIENT_ECHO = 3;

/**
 * Rev 5 (#910): ask answers carry a `submissionId`, and the host acknowledges
 * each one with an `ask_answer_receipt`. Liveness probes (`ping`/`pong`) come
 * with it.
 *
 * Unlike rev 3's echo, this is NOT negotiated per connection. A host that
 * advertises {@link ASK_RECEIPTS_CAPABILITY} refuses EVERY ask answer without a
 * `submissionId`, whatever revision the client declared. The refusal is an
 * `error` frame with {@link ASK_ANSWER_UPDATE_REQUIRED}, and the tool is not
 * settled. A client must not submit an ask answer to a host that does not
 * advertise the capability; it shows an update-required state instead. This
 * break is scoped to the four ask answers: every other frame keeps its
 * tolerance (docs/integration-contract.md, "Interactive answer receipts").
 */
export const PROTOCOL_REV_ASK_RECEIPTS = 5;

/** `server_hello`/`client_hello` capability: ask answers use receipts. */
export const ASK_RECEIPTS_CAPABILITY = "askReceipts";

/** `server_hello` capability: the host answers `ping` with `pong`. */
export const LIVENESS_CAPABILITY = "liveness";

/**
 * `server_hello`/`client_hello` capability (additive, #1002): the host sends
 * `session_queue` frames, and only to connections that declared the flag.
 */
export const FOLLOW_UP_QUEUE_CAPABILITY = "followUpQueue";

/**
 * `server_hello`/`client_hello` capability (additive, #6568): the host lets
 * this client change a follow-up it has not given to the agent yet, and
 * answers a request it refuses with `follow_up_refused`. A connection that did
 * not declare the flag can change nothing. A client that declares it also
 * declares {@link FOLLOW_UP_QUEUE_CAPABILITY}, which carries the result.
 */
export const FOLLOW_UP_ACTIONS_CAPABILITY = "followUpActions";

/** The `reason` on a `session_queue.dropped` entry its owner deleted (additive, #6568). */
export const FOLLOW_UP_WITHDRAWN_REASON = "withdrawn";

/**
 * How long an open edit holds a pending follow-up after the last sign of
 * editing the host received (#6571). Past it the edit counts as forgotten, and
 * the queue goes on with the last saved text.
 */
export const FOLLOW_UP_EDIT_HOLD_MS = 120_000;

/**
 * `client_hello` capability (additive, #3108): the client parses Activity
 * spans whose origin is `compute`. A host sends a compute job's run (run id
 * `compute:<job id>`) only to connections that declared it; older clients,
 * whose span schema knows three origins, never receive one.
 */
export const ACTIVITY_COMPUTE_CAPABILITY = "activityCompute";

/** `client_hello` opt-in to budget coverage naming hosted compute, independent of Activity (#3349). */
export const BUDGET_COMPUTE_CAPABILITY = "budgetCompute";

/**
 * `server_hello` capability (additive, #4966): the host updates pending
 * Network taint approval cards in place under the same `toolUseId` with a new
 * `revision`, accepts `revision` echoes on approval replies, and emits
 * `operation_cancelled` expiry causes.
 */
export const APPROVAL_UPDATES_CAPABILITY = "approvalUpdates";

/**
 * `server_hello` capability (additive, #5599): the host answers
 * `approval_resend` ({@link ClientApprovalResend}) by announcing that one
 * pending approval request again, with its turn.
 */
export const APPROVAL_RESEND_CAPABILITY = "approvalResend";

/**
 * `server_hello` capability (additive, #3595): tainted Network approval cards
 * advertise `once`, `origin` and `session` scopes and replies may select one
 * via `networkScope`.
 */
export const NETWORK_APPROVAL_SCOPES_CAPABILITY = "networkApprovalScopes";

/**
 * `server_hello` / `client_hello` capability (additive, #3595): the host
 * serves `GET /api/sessions/:id/network-grants` and
 * `DELETE /api/sessions/:id/network-grants/:grantId`, and pushes
 * `network_grants` frames to connections declaring the flag.
 */
export const NETWORK_GRANTS_CAPABILITY = "networkGrants";

/**
 * `server_hello` / `client_hello` capability (additive, #6570): the host keeps
 * what each turn's Network requests came to and pushes `network_turns` frames
 * to connections declaring the flag.
 */
export const NETWORK_TURNS_CAPABILITY = "networkTurns";

/**
 * Both hellos (additive, #6277): `session_resume` may prove the history rows
 * a client already holds, and `session_history` then carries only what
 * follows them. Without it on both sides every replay is full.
 */
export const INCREMENTAL_HISTORY_CAPABILITY = "incrementalHistory";

/**
 * Both hellos (additive, #6280): `session_history` rows may leave out text
 * their `parts` repeat (`compactHistoryRow`). `parseServerMessage` restores it,
 * so a client that declares this must read its frames through that.
 */
export const COMPACT_HISTORY_CAPABILITY = "compactHistory";

/** Host-advertised scope choices for a tainted Network approval (#3595). */
export type NetworkApprovalScope = "once" | "origin" | "session";

/** Why a pending approval expired on the host (additive, #4966). */
export type ToolResolutionExpiryCause =
  | "safety_changed"
  | "turn_ended"
  | "grant_storage_failed"
  | "operation_cancelled";

/** Structured host offer on a tainted Network approval request (additive, #3595). */
export interface NetworkApprovalOffer {
  transport: "http" | "connect";
  scheme: "http" | "https" | "connect";
  host: string;
  port: number;
  managedReference?: boolean;
  scopes: NetworkApprovalScope[];
  /** True when a standing origin/session grant was suspended by a new untrusted-input class. */
  suspendedGrant?: boolean;
  /** Untrusted-input classes active when this card revision was built. */
  classes?: string[];
  /**
   * True when this card may also save its exact destination as a standing
   * recipient rule ("Always allow this host", additive, #5687). The choice is
   * a two-step confirm: `network_rule_prepare` returns the review, and a
   * `tool_approval` echoing it in `networkRule` publishes the rule.
   */
  recipientRule?: boolean;
}

/**
 * The reviewed request a `tool_approval` echoes to save a Network card's
 * destination as a standing recipient rule (additive, #5687): exactly the
 * identity `network_rule_review` returned for that card.
 */
export interface NetworkRuleConfirm {
  requestId: string;
  reviewId: string;
  reviewedBytesHash: string;
}

/**
 * The rule a `network_rule_prepare` reviewed (additive, #5687): the confirm's
 * own identity, the canonical (punycode, lower-case) `host:port` it allows,
 * the selector kind saved, and when the review expires.
 */
export interface NetworkRuleReview extends NetworkRuleConfirm {
  authority: string;
  selector: "tunnel_authority" | "web_origin";
  /** Present for a `web_origin` rule. */
  scheme?: "http" | "https";
  expiresAt: number;
}

/** One active network grant for a chat session (#3595). */
export interface NetworkGrantView {
  grantId: string;
  scope: "origin" | "session";
  origin?: string;
  transport?: "http" | "connect";
  scheme?: "http" | "https" | "connect";
  host?: string;
  port?: number;
  grantedClasses: string[];
  suspended: boolean;
  createdAt: number;
}

/** `GET /api/sessions/:id/network-grants` (#3595). */
export interface SessionNetworkGrantsResponse {
  sessionId: string;
  grants: NetworkGrantView[];
}

/** Server → Client (additive, #3595): active network grants for one session changed. */
export interface ServerNetworkGrants {
  type: "network_grants";
  sessionId: string;
  grants: NetworkGrantView[];
}

/** Most sites, and most exceptions with a host, one turn's tally names (#6570). */
export const NETWORK_TURN_MAX_HOSTS = 200;

/**
 * Allowed connections by what allowed them (#6570): the all-sites (`session`)
 * grant, a site (`origin`) grant, one `once` answer, a standing `rule` ("Always
 * allow this host") the answer saved or that settled a waiting card, or
 * `unscoped` when the host reported none of these. Absent means none.
 */
export interface NetworkAllowedCounts {
  session?: number;
  origin?: number;
  once?: number;
  rule?: number;
  unscoped?: number;
}

/** One contacted host, exactly as the host reported it. Ports and subdomains are not merged or shown. */
export interface NetworkTurnSite extends NetworkAllowedCounts {
  host: string;
}

/** Network requests of one turn that were not allowed, grouped by outcome and host. */
export interface NetworkTurnException {
  /** `withdrawn`: the request stopped waiting before anyone answered. The host never sends `unknown`. */
  outcome: "denied" | "expired" | "withdrawn" | "unknown";
  host?: string;
  count: number;
}

/**
 * What one turn's Network requests came to (#6570). "Allowed" is the host's
 * decision, not a request that succeeded, and nothing here says which agent or
 * tool opened a connection: the host does not know.
 */
export interface NetworkTurnTally {
  /** Empty in the one `incomplete` entry that stands for a session's stored tallies while the host cannot read them. */
  turnId: string;
  /** In order of first contact, at most {@link NETWORK_TURN_MAX_HOSTS}. */
  sites: NetworkTurnSite[];
  /** Allowed connections no entry of `sites` counts: no host was reported, or the list was full. */
  unreported?: NetworkAllowedCounts;
  exceptions: NetworkTurnException[];
  /** The counts are a lower bound: the host did not store the last of them, or cannot read them back. */
  incomplete?: true;
}

/**
 * Server → Client (additive, #6570): the network tallies of one session's
 * turns. Each entry is that turn's whole tally and replaces any earlier one,
 * so a tally read again on resume never counts a connection twice. Sent to
 * connections declaring {@link NETWORK_TURNS_CAPABILITY}: every stored turn
 * after `session_resume`, and the turn that changed while it runs.
 */
export interface ServerNetworkTurns {
  type: "network_turns";
  sessionId: string;
  turns: NetworkTurnTally[];
}

/**
 * Server → Client (additive, #5687): the answer to `network_rule_prepare`,
 * sent only to the socket that asked. `review` is what the confirm shows and
 * echoes; `refused` names why nothing can be saved. The card stays pending
 * either way.
 */
export interface ServerNetworkRuleReview {
  type: "network_rule_review";
  toolUseId: string;
  turnId?: string;
  review?: NetworkRuleReview;
  refused?: { code: string };
}

/** `error.code` for an ask answer the host refused because it carried no `submissionId`. */
export const ASK_ANSWER_UPDATE_REQUIRED = "ASK_ANSWER_UPDATE_REQUIRED";

/**
 * Composite session identity for multi-backend hosts. The wire keeps plain
 * `sessionId` strings (globally unique per host); this pairs one with the
 * backend that owns its transcript for host-side routing/persistence.
 */
export interface SessionRef {
  backendId: string;
  nativeSessionId: string;
}

// --- Client -> Server ---

export type ClientMessage =
  | ClientSafetyRead
  | ClientSafetySubscribe
  | ClientSafetyUnsubscribe
  | ClientScopeDecision
  | ClientHello
  | ClientTurnReceipt
  | ClientRetryTurn
  | ClientRetryStatus
  | ClientChatMessage
  | ClientDraftSaveAndSend
  | ClientToolApproval
  | ClientToolDenial
  | ClientCancelRequest
  | ClientFollowUpWithdraw
  | ClientFollowUpHold
  | ClientFollowUpRelease
  | ClientFollowUpReplace
  | ClientFollowUpMove
  | ClientSessionResume
  | ClientApprovalResend
  | ClientNetworkRulePrepare
  | ClientAskUserResponse
  | ClientAskUserCancel
  | ClientAskUserListResponse
  | ClientAskUserRankResponse
  | ClientAskUserFormResponse
  | ClientAskAnswerStatus
  | ClientPing
  | ClientLocationResponse
  | ClientLocationError
  | ClientMaskResponse
  | ClientMaskError
  | ClientMarkupError
  | ClientActivitySubscribe
  | ClientActivityUnsubscribe
  | ClientLocalExchange
  | ClientHandoffPrepare
  | ClientHandoffPrepareCancel
  | ClientHandoffStatus
  | ClientInboxResolve
  | ClientInboxSnooze
  | ClientInboxSubscribe
  | ClientInboxUnsubscribe
  | ClientDialogueRead
  | ClientConversationStart
  | ClientConversationAudio
  | ClientConversationEndpoint
  | ClientConversationCommit
  | ClientConversationPlayback
  | ClientConversationStop;

/** Client-monotonic frame-arrival pairs, in milliseconds; never presentation timings. */
export interface ClientTurnTiming {
  sendToFirstHostFrameMs: number;
  sendToFirstContentFrameMs?: number;
  lastContentFrameToIdleMs?: number;
  /** Absent until phase-specific status frames are supported. */
  sendToFirstPhaseStatusFrameMs?: number;
}

/** Best-effort, once after idle; cannot update the host lifecycle. */
export interface ClientTurnReceipt {
  type: "client_turn_receipt";
  turnId: string;
  timing: ClientTurnTiming;
}

/**
 * Client → Server. First frame a client sends after the socket opens (rev 3,
 * additive).
 *
 * The protocol had no client→server handshake, so a host could not tell a
 * current client from one two versions old — which meant no field could ever
 * be made mandatory without breaking the old one. Declaring a revision here is
 * what creates the deprecation window: a host applies rev-3 rules only to
 * clients that say they speak rev 3, and keeps tolerating everyone else.
 *
 * A host must not REQUIRE this frame. Its absence means "rev 2".
 */
export interface ClientHello {
  type: "client_hello";
  protocolRev: number;
  /** Coarse, additive capability flags. `toolResolution: true` asks for
   * `tool_resolution` frames; a client that omits it never receives one. */
  capabilities?: Record<string, boolean>;
  /** Requests the host answers with this hello, instead of after it (#6278). */
  bootstrap?: ClientBootstrap;
}

/**
 * `server_hello` (additive, #6278): the host runs `client_hello.bootstrap`.
 * One that does not declare this ignores the field, so a client sends its
 * requests as frames of their own once it has read the host's first frame.
 */
export const HELLO_BOOTSTRAP_CAPABILITY = "helloBootstrap";
/** Most requests one `client_hello.bootstrap` carries (#6278). */
export const MAX_BOOTSTRAP_REQUESTS = 8;
/**
 * The WebSocket upgrade's query parameter (#6278), with the value `1`: the
 * client resumes the chat it shows, so the host sends no history of its own on
 * connect. A flag only: no chat, digest or account is ever named in the URL.
 */
export const EXPLICIT_RESUME_PARAM = "explicitResume";

/** A frame `client_hello.bootstrap` may carry, exactly as it would be sent alone. */
export type BootstrapRequest =
  | ClientSessionResume
  | ClientActivitySubscribe
  | ClientInboxSubscribe
  | ClientSafetyRead
  | ClientSafetySubscribe;

export interface ClientBootstrap {
  /** The account these requests are for: the `principalKey` of an earlier
   * `server_hello`. A connection of another account runs none of them. */
  principalKey: string;
  requests: BootstrapRequest[];
}

/** Host-confirmed next-turn preference and currently resolved policy facts (#1663). */
export interface SessionWorkerProfile {
  preference: "governed" | "strict";
  policyProfile: "governed" | "strict";
  policyHash: string | null;
  /** A successful save exists for this existing unbound draft identity. */
  draftPreferenceStored?: boolean;
  /** The admitted worker, never inferred from the requested preference. */
  actualProfile?: "governed" | "strict";
  origin: "interactive" | "voice";
  limits: { name: string; value: string; onHit?: string }[];
}

export interface ClientChatMessage {
  /** Bind a retained host-only conversation to the first real backend session. */
  historyOwnerId?: string;
  /** Authenticated share intake to bind at interactive start, never an item grant. */
  shareId?: string;
  type: "chat_message";
  text: string;
  sessionId?: string;
  /**
   * Provider+model profile to run this conversation on. Only honored when
   * starting a new conversation — resumed sessions are pinned server-side
   * to the profile they started on.
   */
  providerId?: string;
  /**
   * Output speed for a NEW conversation (#4310). Like `providerId`, only
   * honored when starting one: a resumed session keeps the speed it started
   * with, and this field is ignored there. Absent means `standard`. A host
   * whose backend, profile or upstream cannot serve `fast` refuses the turn
   * with `fast_output_unavailable`; it never falls back to standard.
   */
  outputSpeed?: OutputSpeed;
  attachments?: ChatImageAttachment[];
  /** Server validates these staged file references and derives their measurements. */
  files?: ChatFileAttachment[];
  /**
   * Composer originals this message sends (additive; #3153). Each was uploaded
   * through `POST /api/drafts/:draftId/files` for the draft `draftRef` names,
   * which is required with them. Only with `capabilities.composerFiles`.
   */
  attachmentRefs?: ChatAttachmentReference[];
  /** Reasoning effort for this message only; absent uses the current profile default. */
  thinkingLevel?: ThinkingLevel;
  /** Correlates acceptance/refusal of this message, including queued follow-ups. */
  requestId?: string;
  /**
   * Client-minted correlation id for a NEW conversation (rev 2, additive).
   *
   * A client that starts a conversation has no session id yet, so it cannot
   * tell which `session_info` announces ITS turn — it previously adopted the
   * first one that arrived for an unknown session, which could belong to an
   * older background turn or another client entirely. Send an opaque id here
   * and the server echoes it on `session_info`; ignore any frame that does not
   * carry yours. Meaningless on a resumed session, and servers that do not
   * understand it simply omit the echo.
   */
  draftId?: string;
  /**
   * What the reader is holding, measured by the browser. Sent per message
   * rather than once per connection because it genuinely changes mid-session:
   * a phone rotates, a PWA gets installed, a laptop is plugged into a monitor.
   */
  client?: ClientEnvironment;
  /**
   * How the user produced this message (additive). The host keeps it beside
   * the session and returns it on the replayed message, so a dictated
   * message still reads as dictated after a reload or on another device.
   * Absent means `typed`, which is what every older client meant.
   */
  source?: MessageSource;
  /**
   * Locally answered commands the user ran in this conversation before it
   * had a session (additive). Only meaningful on a message that starts a
   * new conversation: the host records them against the session this
   * message creates and gives the agent their `context` with this prompt.
   * An existing session records them with `local_exchange` instead.
   */
  localExchanges?: LocalExchange[];
  /**
   * Start this NEW conversation as a handoff from another session (additive;
   * #61). `text` is the reviewed summary, at most `HANDOFF_MAX_CHARS`; the
   * host appends the references block (`composeHandoffText`), so the first
   * user message is exactly the reviewed text plus its references. Refused
   * on a message that names a `sessionId`.
   */
  handoff?: HandoffRequest;
  /**
   * The saved composer draft this message was sent from (additive; #979).
   * When the host accepts the message (`session_info` for its turn, or
   * `status: queued`), it deletes that draft only if `revision` is still the
   * draft's current revision and the draft belongs to this message's
   * session (or is unbound, for a new conversation). Edits saved after
   * submitting are a later revision and survive. Ignored by hosts that do
   * not advertise `capabilities.sessionDrafts`, and on a `handoff` message,
   * whose text is a reviewed summary rather than a composer draft.
   */
  draftRef?: DraftRef;
  /** Existing unbound composer draft whose confirmed preference starts this chat. */
  profileDraftId?: string;
}

/** Most characters a reviewed handoff summary may carry (#61). */
export const HANDOFF_MAX_CHARS = 4000;

/**
 * What a handoff draft ends with when its source chat still awaits the answer
 * to a deferred question (#5691): fixed words that quote nothing. The
 * question does not move with the handoff.
 */
export const HANDOFF_UNANSWERED_NOTE =
  "An earlier question in the original chat is still unanswered. It was not carried over; ask it again here if it still matters.";
/** Most brain files a handoff may reference (#61). */
export const HANDOFF_MAX_REFERENCES = 8;
/** Settled messages the deterministic fallback draft is built from (#61). */
export const HANDOFF_DRAFT_MESSAGES = 6;
/**
 * `server_hello` capability (additive; #5708): the host honors
 * `chat_message.handoff.attachmentRefs`. A host without it ignores them, so a
 * client lists and sends the source's attachments only when it is present.
 */
export const HANDOFF_ATTACHMENTS_CAPABILITY = "handoffAttachments";
/**
 * `server_hello` capability (additive; #5692): the host honors
 * `chat_message.handoff.retryOfTurnId`, retrying a retained failed request on
 * another profile. A client offers "Retry on <profile>" only when it is present.
 */
export const HANDOFF_RETRY_CAPABILITY = "handoffRetry";
/**
 * `server_hello` capability (additive; #3135): `false` when the host drafts no
 * handoff summary at all, which is local mode. A client then asks for none and
 * says so. Absent everywhere else, on older hosts too: a summary may be asked for.
 */
export const HANDOFF_SUMMARY_CAPABILITY = "handoffSummary";
/**
 * The line that follows a reviewed handoff and its references when the
 * destination's first message also carries the source's retained failed
 * request (#5692): the request's text starts after it.
 */
export const HANDOFF_RETRIED_HEADING = "The message that failed in the earlier chat, sent again:";
/**
 * The host's refusal of a one-click Retry-on whose request was not the chat's first (#5692): the one refusal after
 * which a client reviews instead. Any other refusal leaves the next click a one-click retry.
 */
export const HANDOFF_RETRY_NOT_FIRST =
  "This message wasn't the chat's first. Review the handoff to retry it on another profile.";
/** The heading that opens a handoff's references block in its first message. */
export const HANDOFF_REFERENCES_HEADING = "References:";

/**
 * A new session seeded from another one (#61). `handoffId` is minted by the
 * client once per review and is the idempotency key: a host that already
 * created the destination for it returns that session instead of a second.
 */
export interface HandoffRequest {
  handoffId: string;
  sourceSessionId: string;
  /** Brain-relative file paths the host checks and lists after the text. */
  references: string[];
  /**
   * The source chat's user attachments the destination's first message
   * carries (additive; #5708), at most `ATTACHMENT_MAX_FILES`. Each names a
   * stored original that a message of `sourceSessionId` already references
   * and that the requesting principal's account uploaded. The host attaches
   * the originals by reference, exactly as a composer attachment, and the
   * destination's turns may read them. Only with
   * `capabilities.handoffAttachments`; a host without it ignores them.
   */
  attachmentRefs?: ChatAttachmentReference[];
  /**
   * Retry on another profile (additive; #5692): the source's retained failed
   * turn, as its failure's `retryOfTurnId` names it. The destination's first
   * message carries that retained request by server-side reference (its text,
   * images, files and attachments), never resent by the client, so
   * `HANDOFF_MAX_CHARS` does not apply to it. With an empty `chat_message.text`
   * the message is the retained request alone, which the host accepts only
   * when it was the source's first user message. Otherwise `text` is the
   * reviewed handoff, and the retained request follows it and its references
   * (`composeRetriedHandoffText`). No summary runs on the source for it. It
   * consumes the retained request as `retry_turn` would, with `handoffId` as
   * its request id: once either is accepted the other is refused. A
   * destination refused before it exists releases the request again. Only
   * with `capabilities.handoffRetry`.
   */
  retryOfTurnId?: string;
}

/**
 * The first user message of a Retry-on destination that was reviewed
 * (#5692): the handoff text as `composeHandoffText` made it, then
 * `HANDOFF_RETRIED_HEADING`, then the retained request's text from `offset`.
 */
export function composeRetriedHandoffText(
  handoffText: string,
  retained: string,
): { text: string; offset: number } {
  const head = `${handoffText}\n\n${HANDOFF_RETRIED_HEADING}\n\n`;
  return { text: `${head}${retained}`, offset: head.length };
}

/**
 * The first user message of a handoff destination: the reviewed summary,
 * then one `- path` line per reference under `HANDOFF_REFERENCES_HEADING`.
 * Shared so the host that writes it and the client that draws it as a card
 * cannot disagree about its shape.
 */
export function composeHandoffText(summary: string, references: readonly string[]): string {
  if (references.length === 0) return summary;
  return `${summary}\n\n${HANDOFF_REFERENCES_HEADING}\n${references.map((path) => `- ${path}`).join("\n")}`;
}

/** Split a handoff message back into its summary and references. */
export function parseHandoffText(text: string): { summary: string; references: string[] } {
  const marker = `\n\n${HANDOFF_REFERENCES_HEADING}\n`;
  const at = text.lastIndexOf(marker);
  if (at < 0) return { summary: text, references: [] };
  const lines = text.slice(at + marker.length).split("\n");
  if (!lines.every((line) => line.startsWith("- ") && line.length > 2))
    return { summary: text, references: [] };
  return { summary: text.slice(0, at), references: lines.map((line) => line.slice(2)) };
}

/**
 * Client → Server. Draft a handoff summary with a model on the source
 * session's own backend (additive; #61). One run, attributed to the source
 * session; the host answers with `handoff_draft`.
 */
export interface ClientHandoffPrepare {
  type: "handoff_prepare";
  /** Names this run; its `handoff_draft` carries it back. Mint one per run. */
  handoffId: string;
  sourceSessionId: string;
  /**
   * The snapshot boundary, in turns: summarize the replayed history up to,
   * not including, its (turns + 1)th user message. Counted in user messages
   * because a live client and a replay may group one reply's steps into a
   * different number of assistant messages.
   */
  turns: number;
}

/** Client → Server. Stop a running `handoff_prepare` (additive; #61). */
export interface ClientHandoffPrepareCancel {
  type: "handoff_prepare_cancel";
  handoffId: string;
}

/**
 * Client → Server. Ask what became of a handoff without creating anything
 * (additive; #61). Answered with `handoff_receipt`.
 */
export interface ClientHandoffStatus {
  type: "handoff_status";
  handoffId: string;
}

/**
 * Server → Client. The outcome of `handoff_prepare` (additive; #61).
 * `ready` carries the model's summary, at most `HANDOFF_MAX_CHARS`;
 * `failed` and `cancelled` carry none, and the client falls back to its
 * deterministic draft. `costUsd` is absent when the cost is unknown.
 */
export interface ServerHandoffDraft {
  type: "handoff_draft";
  handoffId: string;
  state: "ready" | "failed" | "cancelled";
  text?: string;
  message?: string;
  /** The Activity run that drafted it, on the source session. */
  runId?: string;
  costUsd?: number;
}

/**
 * Server → Client. What the host knows about a handoff (additive; #61).
 * `created` names the destination session; `pending` means a creation is in
 * flight and has no session yet; `none` means nothing was created for it.
 */
export interface ServerHandoffReceipt {
  type: "handoff_receipt";
  handoffId: string;
  state: "created" | "pending" | "none";
  sessionId?: string;
}

/**
 * A command the client answered itself, without a turn (`/stats`), kept as
 * part of the session (additive; #582). The host stores it beside the
 * session, gives the agent `context` with the session's next prompt, and
 * replays the exchange at that position as a `prompt` user message and an
 * assistant message carrying `localAnswer`.
 */
export interface LocalExchange {
  /** Client-minted, unique within the session. Letters, digits, `-` and `_`. */
  id: string;
  /** The command that produced it, e.g. `stats`. Lowercase, digits and `-`. */
  command: string;
  /** What the transcript shows as the user's side of the exchange, e.g. `Stats`. */
  prompt: string;
  /**
   * What the client drew, as JSON the command owns. The host stores and
   * replays it without reading it; a client that does not know the command
   * ignores it.
   */
  answer: unknown;
  /**
   * The same figures as plain text, for the agent. It reaches the model, so
   * it is bounded and may not contain {@link LOCAL_ANSWER_CLOSE}.
   */
  context: string;
}

/** Client → Server. Record a locally answered command against an existing session (additive; #582). */
export interface ClientLocalExchange {
  type: "local_exchange";
  sessionId: string;
  exchange: LocalExchange;
}

/** Cap on `LocalExchange.context`, in characters. */
export const MAX_LOCAL_CONTEXT_CHARS = 4_000;
/** Cap on the serialized `LocalExchange.answer`, in characters. */
export const MAX_LOCAL_ANSWER_CHARS = 64_000;
/** Cap on `ClientChatMessage.localExchanges`. */
export const MAX_LOCAL_EXCHANGES_PER_MESSAGE = 8;
/**
 * The line that closes the block a local exchange's context travels in on
 * the prompt. The host finds and strips the block on replay by it, so a
 * context may never contain it.
 */
export const LOCAL_ANSWER_CLOSE = "</local-answer>";

/**
 * Feature-detected client capabilities, reported by the browser.
 *
 * Every field is a detection result, never a user-agent guess. This reaches
 * the agent's system prompt, so it is deliberately a CLOSED shape of enums,
 * booleans and tightly-bounded strings — a free-text field here would be a
 * prompt-injection channel from anything that can open a socket.
 */
export interface ClientEnvironment {
  formFactor: "phone" | "tablet" | "desktop";
  /** Launched from the home screen / app shell rather than a browser tab. */
  standalone?: boolean;
  /** Primary input is a coarse pointer. */
  touch?: boolean;
  /** A camera can be opened (not whether permission was granted). */
  camera?: boolean;
  /** A microphone can be opened — the precondition for voice dictation. */
  microphone?: boolean;
  /** navigator.geolocation exists in a secure context. */
  geolocation?: boolean;
  /** The OS share sheet is reachable (navigator.share). */
  share?: boolean;
  /** The share sheet accepts files, not just text/URLs. */
  shareFiles?: boolean;
  /** CSS pixels across the reading column. */
  viewportWidth?: number;
  /** BCP-47 tag, e.g. "en-GB". */
  locale?: string;
  /** IANA zone, e.g. "Europe/Berlin". */
  timeZone?: string;
}

/** Image attached to a chat message. */
export interface ChatImageAttachment {
  /** base64-encoded image data, without a `data:` URI prefix. */
  data: string;
  mediaType: (typeof ALLOWED_IMAGE_MEDIA_TYPES)[number];
  /**
   * The composer original this frame was prepared from (additive; #3153).
   * It must also be named in the message's `attachmentRefs`. The original is
   * charged once.
   */
  fileId?: string;
  /**
   * When `fileId` names a photo set (additive; #6584): the photo this frame was
   * prepared from, or the contact sheet it is. A set's frame names exactly one
   * of the two. A sheet's bytes are the stored ones.
   */
  photo?: number;
  sheet?: number;
}

// ============================================================
// Session drafts (additive; #979, design D52 §5–6)
// ============================================================

/**
 * Host draft storage bounds, advertised as `server_hello.sessionDraftLimits`
 * beside `capabilities.sessionDrafts: true`. Byte counts are UTF-8 text plus
 * decoded attachment bytes. The existing per-image bounds
 * (`ALLOWED_IMAGE_MEDIA_TYPES`, `MAX_IMAGES_PER_MESSAGE`, `MAX_IMAGE_BYTES`,
 * `MAX_TOTAL_IMAGE_BYTES`) apply to a draft's attachments as well.
 */
export interface SessionDraftLimits {
  /** Most UTF-8 bytes of draft text. */
  maxTextBytes: number;
  /** Most bytes in one draft, text and legacy inline images together. File originals are bounded separately. */
  maxDraftBytes: number;
  /** Most live (not deleted) drafts one host keeps. */
  maxDrafts: number;
  /**
   * Most bytes of draft text, legacy draft images and file originals that
   * live drafts and their outgoing snapshots reference, on one host. A subset
   * of the attachment pool, not extra room.
   */
  maxTotalBytes: number;
  /** Most attachments in one draft or message, legacy images included (additive; #3153). */
  maxDraftFiles?: number;
  /** Most original bytes of one file attachment (additive; #3153). */
  maxDraftFileBytes?: number;
  /** Most original bytes of one draft's or message's attachments together, images included (additive; #3153). */
  maxDraftFilesBytes?: number;
  /**
   * Most live outgoing snapshots one chat keeps, across its drafts, tabs and
   * devices (additive; #3588). Only a save that creates a snapshot is refused
   * at this count, with `409 DRAFT_OUTGOING_FULL`.
   */
  maxOutgoingSnapshots?: number;
}

/** The limits a host ships with (the #943 R2 ruling). */
export const SESSION_DRAFT_LIMITS: Readonly<SessionDraftLimits> = Object.freeze({
  maxTextBytes: 65_536,
  maxDraftBytes: 8_388_608,
  maxDrafts: 100,
  maxTotalBytes: 268_435_456,
  maxDraftFiles: 10,
  maxDraftFileBytes: 25_000_000,
  maxDraftFilesBytes: 50_000_000,
  maxOutgoingSnapshots: 10,
});

/** Names one saved revision of one draft. */
export interface DraftRef {
  draftId: string;
  revision: number;
}

/** One row of `GET /api/drafts`. */
export interface DraftSummary {
  draftId: string;
  /** The session the draft belongs to; null for a draft with no session yet. */
  sessionId: string | null;
  revision: number;
  /** Milliseconds since epoch of the last saved change. */
  updatedAt: number;
  /** The first non-empty line of the text, at most `DRAFT_PREVIEW_CHARS`. */
  preview: string;
  attachmentCount: number;
  /** File originals the saved revision binds (additive; #3153). */
  fileCount?: number;
}

/** Characters a `DraftSummary.preview` carries at most. */
export const DRAFT_PREVIEW_CHARS = 200;

/** One stored draft image. */
export interface DraftAttachment {
  attachmentId: string;
  mime: (typeof ALLOWED_IMAGE_MEDIA_TYPES)[number];
  /** The decoded image bytes, base64-encoded without a `data:` prefix. */
  bytes: string;
  /** The name the uploader gave, or null. */
  name: string | null;
}

/** `GET /api/drafts/:draftId`, and the `current` of a `DRAFT_CONFLICT`. */
export interface Draft {
  draftId: string;
  sessionId: string | null;
  revision: number;
  updatedAt: number;
  text: string;
  /** In the order the saved revision lists them. */
  attachments: DraftAttachment[];
  /** File originals the saved revision binds, in its order (additive; #3153). */
  files?: AttachmentFile[];
  /**
   * The newest `held` or `dispatched` snapshot of {@link Draft.snapshots}, in
   * the single-slot shape #3153 shipped (additive; #3153). Absent when no
   * snapshot is held or unconfirmed. Read `snapshots` for the whole list.
   */
  outgoing?: DraftOutgoing | null;
  /**
   * This draft's outgoing snapshots, oldest first (additive; #3588). Each is
   * a send that is held, returned unsent or not yet confirmed, and owns its
   * files. Absent when there are none.
   */
  snapshots?: DraftSnapshot[];
}

/**
 * The single-slot view of an outgoing snapshot (#3153), kept for clients that
 * read and write `Draft.outgoing`. A restored `held` snapshot never sends
 * itself.
 */
export interface DraftOutgoing {
  requestId: string;
  text: string;
  fileIds: string[];
  state: "held" | "dispatched";
}

/** Where an outgoing snapshot stands (#3588). */
export type DraftSnapshotState = "held" | "returned" | "dispatched";

/**
 * One durable outgoing snapshot (#3588): the exact text and files of one send
 * that is held, returned unsent, or dispatched and not yet confirmed. It owns
 * its files, so newer revisions cannot orphan them. A chat keeps at most
 * `SessionDraftLimits.maxOutgoingSnapshots` of them across its drafts.
 */
export interface DraftSnapshot {
  /** Client-minted; addresses the snapshot in every later save. */
  snapshotId: string;
  /** The `chat_message.requestId` this snapshot sends, or sent, as. */
  requestId: string;
  text: string;
  fileIds: string[];
  /** Stored originals in fileIds order (#3987, #6626). An omitted id is unavailable. Older hosts omit the whole field. */
  files?: AttachmentFile[];
  state: DraftSnapshotState;
  /** Host milliseconds since epoch of the save that created it. */
  createdAt: number;
}

/** A save names only ids. The host supplies the creation time and file records. */
export type DraftSnapshotWrite = Omit<DraftSnapshot, "createdAt" | "files">;

export interface DraftListResponse {
  /** Every live draft, newest change first; bounded by `maxDrafts`. */
  drafts: DraftSummary[];
  /** With include=body, the full list count and whole records at the listed revisions. */
  draftCount?: number;
  bodies?: Draft[];
  omittedDraftIds?: string[];
}

/** Body of `PUT /api/drafts/:draftId` (headers `If-Match`, `Idempotency-Key`). */
export interface DraftSaveRequest {
  sessionId: string | null;
  text: string;
  /** Attachments uploaded to this draft, in display order. */
  attachmentIds: string[];
  /**
   * File originals uploaded to this draft through `POST
   * /api/drafts/:draftId/files`, in display order (additive; #3153). Absent
   * keeps none.
   */
  fileIds?: string[];
  /**
   * The single-slot write (additive; #3153): an object creates the snapshot
   * of its `requestId`, or moves it from `held` to `dispatched`; null removes
   * the snapshot `Draft.outgoing` shows. Absent keeps every snapshot. Not
   * combined with `snapshots`.
   */
  outgoing?: DraftOutgoing | null;
  /**
   * The draft's whole snapshot list, oldest first (additive; #3588). Absent
   * keeps it. A new `snapshotId` creates a `held` or `dispatched` snapshot
   * and is refused with `409 DRAFT_OUTGOING_FULL` when its chat already holds
   * `maxOutgoingSnapshots`. A listed one may move `held` to `returned` or
   * `dispatched`, or `dispatched` to `returned`, and a `held` one may change
   * its `fileIds`; nothing else of it changes. Only a `returned` snapshot may
   * be left out, which deletes it.
   */
  snapshots?: DraftSnapshotWrite[];
}

export interface DraftSaveResponse {
  revision: number;
  updatedAt: number;
}

/** `POST /api/drafts/:draftId/attachments` (raw image bytes, `Idempotency-Key`). */
export interface DraftAttachmentResponse {
  attachmentId: string;
}

/** Body of `POST /api/drafts/:draftId/bind`. */
export interface DraftBindRequest {
  sessionId: string;
  /** The `requestId` of the accepted first message of that session. */
  requestId: string;
}

export interface DraftBindResponse {
  revision: number;
}

/** Machine codes in the `error` field of a draft route's failure body. */
export type DraftErrorCode =
  | "DRAFT_CONFLICT"
  | "DRAFT_DELETED"
  | "DRAFT_TOO_LARGE"
  | "DRAFT_CAPACITY"
  | "DRAFT_NOT_FOUND"
  | "DRAFT_INVALID"
  | "DRAFT_PRECONDITION_REQUIRED"
  | "DRAFT_KEY_REUSED"
  | "DRAFT_NOT_ACCEPTED"
  | "DRAFT_CHAT_RETIRED"
  | "DRAFT_OUTGOING_FULL"
  | "DRAFT_OUTGOING_PENDING";

/** A draft route's failure body, discriminated by `error`. */
export type DraftErrorResponse =
  /** 409: the draft changed; `current` is the host's version. */
  | { error: "DRAFT_CONFLICT"; message: string; current: Draft }
  /** 410: deleted or sent; save the local content as a new draft. */
  | { error: "DRAFT_DELETED"; message: string; tombstoneRevision: number }
  /** 413: over `limit` (`bound` names which). Nothing was stored. */
  | {
      error: "DRAFT_TOO_LARGE";
      message: string;
      limit: number;
      bound: "text" | "draft" | "image" | "images" | "imageCount" | "draftFiles" | "draftCount";
    }
  /** 507: the host holds `limit` drafts or bytes already. Nothing was stored. */
  | { error: "DRAFT_CAPACITY"; message: string; limit: number; bound: "drafts" | "total" }
  | { error: "DRAFT_NOT_FOUND"; message: string }
  | { error: "DRAFT_INVALID"; message: string }
  /** 428: `If-Match` is missing. */
  | { error: "DRAFT_PRECONDITION_REQUIRED"; message: string }
  /** 409: this `Idempotency-Key` already named a different request. */
  | { error: "DRAFT_KEY_REUSED"; message: string }
  /** 409: no accepted message of that session carried this draft and request. */
  | { error: "DRAFT_NOT_ACCEPTED"; message: string }
  /** 410 (additive, #3230): the draft's chat was deleted. Nothing was stored; save the local content as a new, unbound draft. */
  | { error: "DRAFT_CHAT_RETIRED"; message: string }
  /** 409 (additive, #3588): the chat already keeps `limit` outgoing snapshots. Nothing was stored; no send happened. */
  | { error: "DRAFT_OUTGOING_FULL"; message: string; limit: number }
  /** 409 (additive, #3588): a delete would drop a `held` or `dispatched` snapshot. Nothing was removed. */
  | { error: "DRAFT_OUTGOING_PENDING"; message: string; current: Draft };

/**
 * `server_hello` capability (additive, #6281): the host takes
 * `draft_save_and_send` and answers it with a `draft_save_receipt`.
 */
export const DRAFT_SAVE_AND_SEND_CAPABILITY = "draftSaveAndSend";

/** The message of a `draft_save_and_send`. The host adds its `draftRef`; one sent here is refused. */
export type DraftSendMessage = ClientChatMessage & { requestId: string };

/**
 * Save a draft and, once it is stored, send the message that save hands over
 * (#6281): the `PUT /api/drafts/:draftId` and the `chat_message` of a Send in
 * one frame. `save.snapshots` must hold exactly one snapshot for the message's
 * `requestId`, which this save makes `dispatched`, with the message's text,
 * files and session. The save's result and the message's acceptance stay two
 * answers: a `draft_save_receipt`, then what a `chat_message` gets.
 */
export interface ClientDraftSaveAndSend {
  type: "draft_save_and_send";
  draftId: string;
  /** `If-Match`: the revision edited, 0 to create. Without it the save is refused with 428. */
  ifMatch?: number;
  /** `Idempotency-Key` of the save. */
  idempotencyKey: string;
  save: DraftSaveRequest;
  message: DraftSendMessage;
}

/** Why a `draft_save_and_send` stored and sent nothing: the body its `PUT` would have answered. */
export interface DraftSaveFailure {
  error: string;
  [detail: string]: unknown;
}

/**
 * What the save of a `draft_save_and_send` came to (#6281), before anything
 * else about its message. Not the message's acceptance, which only its
 * `session_info` or `status: queued` says.
 */
export interface ServerDraftSaveReceipt {
  type: "draft_save_receipt";
  draftId: string;
  requestId: string;
  /** The status `PUT /api/drafts/:draftId` would have answered. */
  status: number;
  /** With status 200. */
  saved?: DraftSaveResponse;
  /** With any other status: nothing was stored and nothing sent. */
  error?: DraftSaveFailure;
  /**
   * The `current` draft of this conflict is too large for a frame. Read it
   * from `GET /api/drafts/:draftId`.
   */
  currentOmitted?: true;
  /**
   * The host took this command before, and this repeat sends nothing. Whether
   * the message was accepted then is not known here.
   */
  repeated?: true;
}

// ============================================================
// Session recovery (additive; #964, design D52 §4 and §6)
// ============================================================

/**
 * `server_hello` capability: the host answers
 * `GET /api/sessions/:id/recovery` with a {@link SessionRecovery}, and its
 * replayed history may carry a host-proven `SessionHistoryMessage.turnId`.
 * A client reads the route only when this is advertised as `true`.
 */
export const SESSION_RECOVERY_CAPABILITY = "sessionRecovery";

/** Where the latest accepted request of a session stands, as the host can prove it. */
export type SessionRecoveryState = "queued" | "running" | "terminal" | "unknown";

/** The interaction kinds a recovery envelope can list as pending. */
export type SessionRecoveryPendingKind =
  | "approval"
  | "ask_user"
  | "ask_user_list"
  | "ask_user_rank"
  | "ask_user_form";

export interface SessionRecoveryLatest {
  /** The client's `chat_message.requestId`, when it sent one. */
  requestId: string | null;
  /** The host turn that runs the request; null until a queued request is dispatched. */
  turnId: string | null;
  /**
   * `queued`: accepted, not dispatched. `running`: its turn is executing in
   * this host process. `terminal`: the Activity record holds its outcome.
   * `unknown`: the read succeeded but the host cannot prove more, for example
   * after a restart lost the queue, for imported history, or when Activity
   * holds no outcome for the turn.
   */
  state: SessionRecoveryState;
  /** The Activity outcome; non-null exactly when `state` is `terminal`. */
  outcome: ActivitySpanOutcome | null;
  /** Host clock, milliseconds since epoch, when the turn started; null while unknown. */
  startedAt: number | null;
  /** Host clock when the turn ended; non-null only when `state` is `terminal`. */
  endedAt: number | null;
}

/**
 * One interaction waiting on a person. The identities are the original
 * ones; the payload rehydrates through the existing scoped interaction
 * frames. Listing one grants nothing.
 */
export interface SessionRecoveryPending {
  kind: SessionRecoveryPendingKind;
  /** The approval's `toolUseId`, or the ask's `requestId`. */
  requestId: string;
  /** The turn that raised it, which may be older than `latest.turnId`. */
  turnId: string;
}

/** `GET /api/sessions/:id/recovery` (additive; #964). Read-only. */
export interface SessionRecovery {
  sessionId: string;
  backendId: string | null;
  /**
   * The host's persisted accepted-work ordering for this session: it grows
   * by one each time the host accepts a request. 0 means the host has no
   * acceptance on record. A lower value than one already seen is a rollback.
   */
  revision: number;
  latest: SessionRecoveryLatest;
  pending: SessionRecoveryPending[];
}

/** The `error` code of a recovery read for a session the host does not know. */
export const SESSION_NOT_FOUND = "SESSION_NOT_FOUND";

/** The `error` code of a recovery read the host could not complete. */
export const SESSION_RECOVERY_FAILED = "SESSION_RECOVERY_FAILED";

/**
 * Why a recovery read gave no envelope, as D52 §6 maps the response:
 * 401/403 → `unauthorized`; 404 `SESSION_NOT_FOUND` → `session_not_found`;
 * any other 404 → `host_too_old`; 5xx, a network failure or an unreadable
 * body → `host_unreachable`.
 */
export type SessionRecoveryUnavailable =
  | "unauthorized"
  | "session_not_found"
  | "host_too_old"
  | "host_unreachable";

export type SessionRecoveryResult =
  | { ok: true; recovery: SessionRecovery }
  | { ok: false; reason: SessionRecoveryUnavailable };

export const ALLOWED_IMAGE_MEDIA_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
] as const;

export const MAX_IMAGES_PER_MESSAGE = 4;
/**
 * Per-image cap on decoded (not base64) bytes, post-downscale.
 *
 * Mostly governs GIFs. Everything else is downscaled to DOWNSCALE_MAX_EDGE and
 * re-encoded to JPEG client-side, which lands far below this; a GIF passes
 * through untouched so its animation survives, and is only size-checked.
 */
export const MAX_IMAGE_BYTES = 4_000_000;
/**
 * Cap on summed decoded bytes across one message.
 *
 * Bounded by the frame budget rather than by taste: base64 inflates 4/3, so
 * this must stay under MAX_CLIENT_FRAME_BYTES with room for the JSON envelope.
 * 8MB decoded is ~10.7MB encoded against a 12MB frame.
 */
export const MAX_TOTAL_IMAGE_BYTES = 8_000_000;
/** Longest-edge target for client-side downscaling (vision-model optimum). */
export const DOWNSCALE_MAX_EDGE = 1568;

/**
 * How an approval decision reached the host (additive): "card" — a person on
 * an approval card (a click or its keys); "voice" — a phrase a microphone
 * heard. Absent means a client that does not say, which is every decision
 * made before the field existed. The host refuses a voice-attributed grant
 * (docs/decisions/voice-permission.md: voice may deny, never grant) and
 * records the channel on the `approval_decision` activity event.
 */
export type ApprovalChannel = "card" | "voice";

export interface ClientToolApproval {
  type: "tool_approval";
  toolUseId: string;
  updatedInput?: Record<string, unknown>;
  /**
   * Also remember this tool as auto-allowed: the host stores the tool name
   * and answers future requests for it without a card (additive; ignored for
   * kind "command" requests, which stay per-use).
   */
  always?: boolean;
  /** Google card choice; scoped to this session, never a generic tool grant. */
  forSession?: boolean;
  /** The channel the grant was made on. "voice" is refused by the host. */
  channel?: ApprovalChannel;
  /** Echo of the request's turnId (rev 2, additive) for host-side correlation. */
  turnId?: string;
  /** Echo of the card's `revision` (additive, #4966); stale revisions are not applied. */
  revision?: string;
  /** Explicit scope chosen on a tainted Network card (additive, #3595). */
  networkScope?: NetworkApprovalScope;
  /**
   * The confirm of "Always allow this host" on a Network card that offers
   * `network.recipientRule` (additive, #5687): echoes the review
   * `network_rule_review` returned. Never sent with `networkScope`.
   */
  networkRule?: NetworkRuleConfirm;
}

export interface ClientToolDenial {
  type: "tool_denial";
  toolUseId: string;
  message: string;
  /** The channel the denial was made on; any channel may deny. */
  channel?: ApprovalChannel;
  /** Echo of the request's turnId (rev 2, additive) for host-side correlation. */
  turnId?: string;
  /** Echo of the card's `revision` (additive, #4966); stale revisions are not applied. */
  revision?: string;
}

export interface ClientCancelRequest {
  type: "cancel";
  /**
   * Session to cancel. Optional for single-session compatibility: without it
   * the server cancels the sole running session, and rejects with an `error`
   * frame when more than one session is running.
   */
  sessionId?: string;
}

/**
 * Client → Server (additive, #6568). Delete one pending follow-up before the
 * agent receives it. `followUpId` is the host's {@link QueuedFollowUpView.id}.
 * The answer is a `session_queue` whose `dropped` names the entry with
 * {@link FOLLOW_UP_WITHDRAWN_REASON}, to every connection that is told about
 * the queue, or a `follow_up_refused` to this one. Only the host knows whether
 * the entry is still pending, so a client keeps showing it until one arrives.
 */
export interface ClientFollowUpWithdraw {
  type: "follow_up_withdraw";
  sessionId: string;
  followUpId: string;
}

/**
 * Client → Server (additive, #6571). This client is editing a pending
 * follow-up: until {@link FOLLOW_UP_EDIT_HOLD_MS} after the last of these, the
 * host starts neither it nor what is queued behind it. `editId` is minted by
 * the client for one edit and names it in every later frame.
 *
 * Without `textVersion` it begins the edit, and the host answers this
 * connection with the whole text (`follow_up_text`). With it, it says that the
 * reader is still typing, and only a refusal is answered: `changed` when the
 * text has moved on from that version.
 */
export interface ClientFollowUpHold {
  type: "follow_up_hold";
  sessionId: string;
  followUpId: string;
  editId: string;
  textVersion?: number;
}

/**
 * Client → Server (additive, #6571). The edit was given up: its hold ends now.
 * Nothing is answered, and an edit the host does not know is no error.
 */
export interface ClientFollowUpRelease {
  type: "follow_up_release";
  sessionId: string;
  followUpId: string;
  editId: string;
}

/**
 * Client → Server (additive, #6571). Replace a pending follow-up's text and end
 * the edit's hold. `textVersion` is the version the edit was made from; a text
 * that has changed since is refused with `changed`, never overwritten. The
 * answer is a `session_queue` whose `edited` names this edit, to every
 * connection that is told about the queue, or a `follow_up_refused` to this one.
 */
export interface ClientFollowUpReplace {
  type: "follow_up_replace";
  sessionId: string;
  followUpId: string;
  editId: string;
  textVersion: number;
  text: string;
}

/**
 * Where a pending follow-up goes in its session's queue (#6569): the next to
 * run, the last to run, or right before another one. It names no index, so a
 * move made from an older list can only land where it says, or be refused.
 */
export type FollowUpPosition = "first" | "last" | { before: string };

/**
 * Client → Server (additive, #6569). Run a pending follow-up at another place
 * in the queue. `moveId` is minted by the client: another one may move the same
 * follow-up at the same time. The answer is a `session_queue` whose `moved`
 * names both, to every connection that is told about the queue, or a
 * `follow_up_refused` to this one.
 */
export interface ClientFollowUpMove {
  type: "follow_up_move";
  sessionId: string;
  followUpId: string;
  moveId: string;
  to: FollowUpPosition;
}

/** Optional transcript windows, independent of byte chunking (#6706). */
export const HISTORY_PAGING_CAPABILITY = "historyPaging";

export interface ClientSessionResume {
  /** Opt in with a unique pageId and a size from 1 to 100. */
  limit?: number;
  pageId?: string;
  /** Exclusive absolute end of an older page and the host's proof for the loaded suffix. */
  beforeIndex?: number;
  rangeDigest?: string;
  type: "session_resume";
  sessionId: string;
  /**
   * Incremental replay (additive, #6277): how many leading history rows this
   * client holds, and the digest that proves them (`headDigest`). The host
   * sends only what follows a prefix that matches exactly; any other pair,
   * a missing one included, gets the full replay.
   */
  sinceIndex?: number;
  /** Lowercase hex SHA-256 over the session id and those rows (`historyDigestRow`). */
  headDigest?: string;
}

/**
 * Client → Server (additive, #5599): announce one pending approval request
 * again, with its turn. Sent only to a host whose `server_hello` advertises
 * {@link APPROVAL_RESEND_CAPABILITY}, when the client holds a request it
 * cannot answer for want of its turn. While the request `toolUseId` is
 * pending in session `sessionId`, the host sends its `tool_approval_request`
 * again under its own turn, as a reconnect would; otherwise it sends nothing.
 * Nothing else is replayed.
 */
export interface ClientApprovalResend {
  type: "approval_resend";
  sessionId: string;
  toolUseId: string;
}

/**
 * Client → Server (additive, #5687): ask the host to review saving a pending
 * Network card's destination as a standing recipient rule. The host answers
 * this socket alone with `network_rule_review`. It saves nothing and leaves
 * the card pending; only a `tool_approval` echoing the review publishes.
 */
export interface ClientNetworkRulePrepare {
  type: "network_rule_prepare";
  toolUseId: string;
  /** Echo of the card's turnId. */
  turnId?: string;
  /** Echo of the card's `revision`; a stale one is refused. */
  revision?: string;
}

/** Exact retry of a host-retained failed request. A repeated requestId never starts another turn. */
export interface ClientRetryTurn {
  type: "retry_turn";
  sessionId: string;
  failedTurnId: string;
  requestId: string;
}

/** Reconcile delivery without submitting another turn. */
export interface ClientRetryStatus {
  type: "retry_status";
  sessionId: string;
  requestId: string;
}

export interface ServerRetryReceipt extends SessionScoped {
  sessionId: string;
  type: "retry_receipt";
  requestId: string;
  state: "accepted" | "refused" | "unknown";
  /** Neutral refusal or reconciliation guidance; inert text. */
  message?: string;
  /** Original user text for the accepted new turn's local row. */
  text?: string;
  files?: SharedFileMeta[];
  /** Images the message carries, without the frames of a photo set (#6584). */
  attachmentCount?: number;
  source?: MessageSource;
  thinkingLevel?: ThinkingLevel;
  /**
   * With `text` (additive; #5692): the retried message is a Retry-on destination's first message, as
   * `SessionHistoryMessage.retried` replays it.
   */
  retried?: { offset: number; sentAt?: number };
}

// --- Server -> Client ---

export type ServerMessage =
  | ServerSafetyHistory
  | ServerSafetyUpdate
  | ServerSafetyUnavailable
  | ServerScopeDecisionReceipt
  | ServerHello
  | ServerRetryReceipt
  | ServerTextDelta
  | ServerThinkingDelta
  | ServerToolUseStart
  | ServerToolInputDelta
  | ServerToolUseComplete
  | ServerToolResult
  | ServerToolApprovalRequest
  | ServerGoogleCalendarAnswered
  | ServerGoogleReadAnswered
  | ServerResultMessage
  | ServerError
  | ServerStatus
  | ServerSessionInfo
  | ServerSessionHistory
  | ServerAskUserRequest
  | ServerAskUserListRequest
  | ServerAskUserRankRequest
  | ServerAskUserFormRequest
  | ServerAskAnswerReceipt
  | ServerPong
  | ServerLocationRequest
  | ServerMaskRequest
  | ServerMarkupRequest
  | ServerSecretRequest
  | ServerSecretRequestClosed
  | ServerActivitySnapshot
  | ServerActivityDelta
  | ServerMessageBlocks
  | ServerMessageLinks
  | ServerLocalExchangeResult
  | ServerHandoffDraft
  | ServerHandoffReceipt
  | InboxSnapshot
  | InboxCatchUp
  | ServerDraftSaveReceipt
  | InboxDelta
  | ServerToolResolution
  | ServerSessionQueue
  | ServerFollowUpRefused
  | ServerFollowUpText
  | ServerDialogueHistory
  | ServerConversationOpened
  | ServerLivePersona
  | ServerConversationClosed
  | ServerConversationEvent
  | ServerConversationWork
  | ServerConversationOutput
  | ServerConversationPermission
  | ServerTurnJournal
  | ServerUsage
  | ServerChatRetired
  | ServerAttachmentRead
  | ServerLiveSettings
  | ServerNetworkGrants
  | ServerNetworkTurns
  | ServerNetworkRuleReview;

/**
 * The frames `BrainUiClient` hands its consumer: every {@link ServerMessage}
 * except `pong` (#3389). The client answers its own liveness probes and
 * returns before any consumer handler runs, so a consumer never sees one and
 * needs no case for it. `pong` stays on the wire and in `ServerMessage`, the
 * union `parseServerMessage` validates.
 */
export type ConsumerServerMessage = Exclude<ServerMessage, ServerPong>;

/**
 * First frame a server sends after a socket opens (rev 2, additive). Clients
 * that don't know it ignore it; clients that do can gate behavior on
 * `protocolRev` and the coarse capability flags instead of sniffing.
 * Capabilities gate their documented opt-in features. Servers must not gate
 * existing chat flow on the client having seen this frame.
 */
export interface ServerHello {
  /** Currently running sessions of this login, if freshly verified. Missing proves nothing. */
  runningSessionIds?: string[];
  /** Read sidecar only; absent means unavailable. */
  safetyCapabilities?: SafetyCapabilities;
  /**
   * Per-host review (#5979): present only when this principal may accept one
   * host's named inputs as a single decision, with the most inputs one request
   * may name. Absent means review one input at a time. Its `groupKinds`
   * lists further groups the host accepts as one decision: `"source_turn"`
   * (#6023) is one source's inputs from one detector in one turn.
   */
  safetyHostReview?: SafetyHostReviewOffer;
  /**
   * Known destination/profile before explicit Start; no provider has opened.
   * Present only when the effective live service is non-null (#3616): it is
   * that service's profile. A multi-service host with nothing saved and no
   * host default, or with an unusable saved default, omits it, so a client
   * that reads only this field shows live conversation as unavailable.
   */
  conversationProfile?: ConversationProfile;
  /**
   * Every registered live service's profile, in registration order (#3616).
   * Present exactly when `capabilities.liveConversation` is true. Discovery
   * only: registration is not proven provider health.
   */
  conversationProfiles?: ConversationProfile[];
  /** How a new Start resolves its live service (#3616). Present with `conversationProfiles`. */
  liveDefault?: LiveDefault;
  /** Additive (#3617): the selected live persona. Present with `conversationProfile`. */
  livePersona?: LivePersonaStatus;
  type: "server_hello";
  protocolRev: number;
  /**
   * Rev 5 (#910): an opaque, stable key for the principal this connection
   * authenticated as. A client files queued ask answers under it and never
   * replays one over a connection with a different key. It identifies
   * nothing by itself.
   */
  principalKey?: string;
  /** Coarse, additive flags. `inbox: true` advertises durable Queue/Actions;
   * absent/false means unsupported. Delivery still requires `inbox_subscribe`.
   * `toolResolution: true` offers `tool_resolution` to clients that declare
   * the same flag; `liveConversation: true` means a conversation provider is
   * registered and the `conversation_*` frames are accepted. `conversationPause`
   * advertises resumable stop plus start/open/close request identity echoes.
   * `sessionDrafts: true` means the `/api/drafts` routes store drafts;
   * `sessionDraftLimits` then carries their bounds. `sessionRecovery: true`
   * means `GET /api/sessions/:id/recovery` answers (#964).
   * `clientTurnReceipts: true` accepts best-effort client frame-arrival reports. */
  capabilities?: Record<string, boolean>;
  /**
   * Draft storage bounds (additive; #979). Present exactly when
   * `capabilities.sessionDrafts` is true. A separate field because
   * `capabilities` values are booleans on every shipped client: an object
   * there would make an older client drop the whole frame.
   */
  sessionDraftLimits?: SessionDraftLimits;
  /**
   * Composer file bounds (additive; #3153). Present exactly when
   * `capabilities.composerFiles` is true.
   */
  attachmentLimits?: AttachmentLimits;
}

export interface ServerSessionHistory extends SessionScoped {
  /** Present on every frame of a negotiated page. Offsets count messages from zero. */
  pageId?: string;
  mode?: "replace" | "prepend";
  hasMore?: boolean;
  /** Absolute offset of this transport chunk within the complete transcript. */
  chunkIndex?: number;
  /** Opaque proof for [startIndex, totalMessages), never proof of a prefix. */
  rangeDigest?: string;
  type: "session_history";
  messages: SessionHistoryMessage[];
  /** Latest retained admission observation; replay is historical, not a new measurement. */
  stateRoom?: StateRoomObservation;
  /** Latest retained context-size observation (#5695); absent means unknown. */
  contextSize?: ContextSizeObservation;
  /**
   * Chunked replay: a large history is split into byte-bounded frames so one
   * oversized frame can't exceed the socket's per-message limit. The first
   * frame omits `append` (the client replaces its transcript with it);
   * continuation frames set `append: true` (the client concatenates them).
   */
  append?: boolean;
  /**
   * Incremental replay (additive, #6277), on the first frame only, and only
   * for a connection that declared `incrementalHistory`.
   * With `incremental` or `unchanged`, the transcript is the `startIndex` rows
   * the client offered, then the rows of this frame and its continuations.
   */
  incremental?: boolean;
  /** Every offered row is the whole transcript: `messages` is empty. */
  unchanged?: boolean;
  /**
   * Absolute zero-based index of the first row this reply carries: on every
   * frame of a page, and on the first frame of an incremental replay's reply.
   */
  startIndex?: number;
  /** Rows in the whole transcript, the ones not carried here included; beside `startIndex`. */
  totalMessages?: number;
  /**
   * Lowercase hex SHA-256 of the whole transcript (`historyDigestRow`), on the
   * first frame. A page has it only when it opens a chat with all of its rows.
   */
  headDigest?: string;
}

/**
 * One chronological segment of an assistant message. `tool` parts reference
 * the message's `toolCalls` array by index so tool state (output, approval)
 * lives in one place while ordering is preserved.
 *
 * `parts` is additive: backends whose transcripts carry richer structure
 * (sub-agent trees, nested tool scopes) flatten into these three kinds.
 */
export type MessagePart =
  | { kind: "thinking"; text: string }
  | { kind: "text"; text: string }
  | { kind: "tool"; toolIndex: number };

export interface SessionHistoryMessage {
  /** Validated staged-file metadata recorded by the host, without original contents. */
  files?: SharedFileMeta[];
  /** Composer originals a user message referenced, as the host recorded them (additive; #3153). */
  attachmentFiles?: AttachmentFile[];
  role: "user" | "assistant";
  content: string;
  thinking?: string;
  toolCalls: Array<{
    policyChange?: import("./tool-contracts/policy.js").PolicyChangeReview;
    id: string;
    name: string;
    input: Record<string, unknown>;
    output?: string;
    isError?: boolean;
    /**
     * Replay cut this call's output to fit the history bound (additive;
     * #4652). With `output`, that output is plain text and ends with
     * `…[N chars elided]`. Without it, the output was a JSON text and is
     * withheld, never sent cut mid-way: a typed renderer shows its cut state.
     * Absent means the output is as recorded.
     */
    outputCut?: true;
  }>;
  /** Chronological ordering of thinking/text/tool segments. */
  parts?: MessagePart[];
  /** Number of image attachments on a user message (data not replayed). */
  attachmentCount?: number;
  /**
   * Blocks the surface classified out of this message's text (rev 4,
   * additive; D42). Persisted server-side and joined back on replay, so
   * history renders as the live turn did without a second pass.
   */
  blocks?: MessageBlock[];
  /**
   * How a `user` message was produced, as its client reported it on
   * `chat_message` (additive). Absent means `typed`: the message was typed,
   * was sent by a client that did not say, or was replayed by its backend
   * as text the host cannot match to what was sent.
   */
  source?: MessageSource;
  /** Explicit effort requested for this user message. Absent means the default was used. */
  thinkingLevel?: ThinkingLevel;
  /** Runtime-confirmed effort, when the backend can report it. */
  effectiveThinkingLevel?: ThinkingLevel;
  /**
   * On an `assistant` message: the answer of a locally answered command
   * (additive; #582), replayed from what the host recorded. `content` is
   * empty; the client draws `answer`. The user message before it is the
   * exchange's `prompt`.
   */
  localAnswer?: LocalAnswer;
  /**
   * On an `assistant` message: the provider failure that ended its turn
   * (additive; #575), as the live `result` carried it where the transcript
   * keeps enough to tell. Its text is not repeated in `content`, which holds
   * whatever the turn answered before it failed.
   */
  failure?: TurnFailure;
  /**
   * On an `assistant` message: a notice the agent runtime wrote into the
   * transcript itself when a turn stopped, rather than anything the model
   * said (additive; #3356). Its text is not repeated in `content`, which
   * holds whatever the turn answered before it.
   */
  runtimeNotice?: RuntimeNotice;
  /** Host-held exact original request, present only on an eligible latest failure. */
  retryOfTurnId?: string;
  /**
   * With `retryOfTurnId` (additive; #5692): when the retained original was
   * first sent, in epoch milliseconds. Absent when unknown.
   */
  retrySentAt?: number;
  /**
   * With `retryOfTurnId` (additive; #5692): the retained request's text, only when the user message replayed before
   * this failure is not exactly it (a transcript that merged it with an earlier message). Absent otherwise.
   */
  retryText?: string;
  /**
   * On a Retry-on destination's first user message (additive; #5692): it
   * carries a request that failed in its source chat. `offset` is where that
   * request's text starts in `content`: 0 when the message is the request
   * alone, sent verbatim, else past the reviewed handoff and
   * `HANDOFF_RETRIED_HEADING`. `sentAt` is when the original was first sent,
   * in epoch milliseconds; absent when unknown, never the retry's own time.
   */
  retried?: { offset: number; sentAt?: number };
  /**
   * On an `assistant` message: the host turn whose answer ends here
   * (additive; #964). Present only when the host observed this message
   * appear as that turn's last answer and the transcript before it is
   * unchanged since; never inferred from timestamps or content.
   */
  turnId?: string;
  /** Host-retained facts for this proven turn, never inferred from backend text. */
  journal?: import("./turn-journal.js").TurnJournalSummary;
}

/**
 * A runtime-authored notice on a replayed assistant message (additive;
 * #3356). `cause` is only what the runtime's own record establishes:
 * `aborted` when it recorded an aborted request, otherwise `unspecified`.
 * Neither says who stopped the turn or whether earlier tool calls took
 * effect. `message` is the runtime's text, as written.
 */
export interface RuntimeNotice {
  cause: "aborted" | "unspecified";
  message: string;
}

/** A replayed local exchange's answer, as `SessionHistoryMessage.localAnswer` carries it. */
export interface LocalAnswer {
  exchangeId: string;
  command: string;
  answer: unknown;
}

/**
 * Whether the host recorded a local exchange (additive; #582). Sent to the
 * connection that sent `local_exchange`, and to every client once a new
 * conversation's `localExchanges` are recorded. `saved: false` means the
 * exchange is not part of the session and the agent will not see it.
 */
export interface ServerLocalExchangeResult extends SessionScoped {
  type: "local_exchange_result";
  sessionId: string;
  exchangeId: string;
  saved: boolean;
  /** Why it was not saved. */
  reason?: string;
}

/**
 * One block the surface drew in place of a span of markdown (D42). Anchored
 * to a TEXT part by its ordinal among the message's text parts and to the
 * character span inside that part's text; the client cuts the part at the
 * span and renders the block there. `block` is the same union `show_block`
 * carries, so one renderer draws both.
 */
export interface MessageBlock {
  /** Ordinal among the message's `text` parts, 0-based. */
  partIndex: number;
  /** Character offset in the part's text where the replaced span starts. */
  start: number;
  /** Character offset where it ends, exclusive. */
  end: number;
  block: Block;
  /** The classifier's confidence in the shape, 0–1. */
  confidence: number;
}

/**
 * The blocks classified out of the turn's assistant message (rev 4,
 * additive; D42). Sent AFTER the turn's `result`, never before, and only
 * when the pass yielded at least one block: an answer never waits on it, and
 * a client that does not know the frame renders the markdown it already
 * has.
 */
export interface ServerMessageBlocks extends SessionScoped {
  type: "message_blocks";
  sessionId: string;
  blocks: MessageBlock[];
}

/** One link destination the host rewrote in a turn's saved answer: `from` as the answer wrote it, `to` as it reads now. */
export interface MessageLink {
  from: string;
  to: string;
}

/**
 * Link destinations the host rewrote in the turn's saved answer once the
 * turn ended (additive, #1698): a file the answer linked in turn temp was
 * copied into scratch, and the saved answer links the copy (#1655). A
 * client holding the turn's streamed answer replaces each `from` with its
 * `to` in that turn's assistant text, wherever the text has it as a link
 * or image destination or a reference definition outside code, and so
 * shows what a reload would. Sent only when something was rewritten, any
 * time around the turn's `result`; a client that ignores it shows the
 * original link until it reloads.
 */
export interface ServerMessageLinks extends SessionScoped {
  type: "message_links";
  sessionId: string;
  links: MessageLink[];
}

export interface ServerTextDelta extends SessionScoped {
  type: "text_delta";
  text: string;
}

export interface ServerThinkingDelta extends SessionScoped {
  type: "thinking_delta";
  text: string;
}

export interface ServerToolUseStart extends SessionScoped {
  type: "tool_use_start";
  toolUseId: string;
  toolName: string;
  /**
   * Set when this tool call runs INSIDE a subagent (rev 3, additive): the
   * `toolUseId` of the Agent call that spawned the subagent. Clients render
   * such calls nested under that Agent entry rather than at the top level.
   */
  parentToolUseId?: string;
}

export interface ServerToolInputDelta extends SessionScoped {
  type: "tool_input_delta";
  toolUseId: string;
  partialJson: string;
}

export interface ServerToolUseComplete extends SessionScoped {
  type: "tool_use_complete";
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** See ServerToolUseStart.parentToolUseId (rev 3, additive). */
  parentToolUseId?: string;
}

export interface ServerToolResult extends SessionScoped {
  /** Host-owned policy receipt, independent of a later runtime tool result. */
  policyChange?: import("./tool-contracts/policy.js").PolicyChangeReview;
  type: "tool_result";
  toolUseId: string;
  output: string;
  isError: boolean;
  /**
   * Set when the host itself stopped this tool's turn before the tool
   * finished (additive; #4565). `output` is still the runtime's own text,
   * which the model received as written; for a Claude turn it reads as the
   * user refusing the tool. A client shows the host's stop instead. Absent
   * means the host did not stop the turn while the tool ran.
   */
  hostStop?: HostStopCause;
  /**
   * The host's account, in its own words, when this tool's result is a refusal by the turn's host inference relay
   * (additive; #5690): the relay's own record shows it refused a model request while the tool was in progress, and the
   * result repeats the relay's refusal. Display only: `output` is still the runtime's text (for a Claude turn,
   * "Failed to authenticate. API Error: 403 …"), which the model received as written. Never set from the result
   * text alone. Absent means no such refusal is bound to this result.
   */
  hostRefusal?: string;
}

export interface ServerToolApprovalRequest extends SessionScoped {
  type: "tool_approval_request";
  toolUseId: string;
  /** Causing tool call for a host-raised card (additive, #5288); display only. Answers still name toolUseId. */
  sourceToolUseId?: string;
  toolName: string;
  input: Record<string, unknown>;
  description?: string;
  /**
   * What is being approved (additive). "tool" (default) — running a tool
   * that is not auto-allowed; the client may offer "always allow".
   * "command" — a destructive-pattern confirmation for an otherwise
   * auto-allowed tool (bash); always per-use, never rememberable.
   */
  kind?: "tool" | "command" | "policy" | "actor" | "google";
  /**
   * Whether the host will keep an "always allow" given on this card (rev 4,
   * additive). Sent as `false` when the host will refuse to remember the
   * grant — the request is for a tool outside the turn's enforced allowlist
   * (a grant made inside that narrower posture must not widen the others),
   * or the host has no grant store at all. The call itself can still be
   * allowed; only the memory is refused, so the client must not offer
   * "always allow". Absent means `kind` alone decides,
   * as it did before this field existed. Advisory: the host enforces the
   * refusal whatever the client sends.
   */
  rememberable?: boolean;
  /**
   * Facts the host verified for the card's display only (additive, #4154).
   * They never change what is approved: `input` stays the exact content,
   * and the answer is compared with it alone. They grant no authority and
   * never reach the model. Absent, or a fact `null`, means unknown: the
   * card shows its neutral state instead and the approval works as before.
   */
  display?: ApprovalDisplay;
  /** Card revision hash for in-place Network card updates (additive, #4966). */
  revision?: string;
  /** Canonical origin grouping key (`[managed:]scheme://host:port`, additive, #4966). */
  origin?: string;
  /** Host-advertised scopes and destination tuple for a tainted Network card (additive, #3595). */
  network?: NetworkApprovalOffer;
}

/**
 * What a client keeps of a `google` approval request whose `input` parses as
 * neither the read nor the mail schema (#5478). `parseServerMessage` refuses
 * such a frame. `BrainUiClient` hands this to `onUnreadableGoogleApproval`
 * instead of dropping it, so the owner can see the raw input and refuse it.
 * It carries no other field of the frame, and nothing in it can be approved:
 * the only answer the host takes for it is a `tool_denial`.
 */
export type UnreadableGoogleApproval = Pick<
  ServerToolApprovalRequest,
  "type" | "toolUseId" | "toolName" | "input" | "sessionId" | "turnId" | "revision"
> & { kind: "google" };

/** Host-verified facts an approval card may show (#4154). Display only. */
export interface ApprovalDisplay {
  /** A GitHub comment approval: who would post it, and on what. */
  github?: GithubApprovalDisplay;
}

/**
 * What the host verified about a GitHub comment approval (#4154). `poster`
 * is the account the host's GitHub tools credential posts as, resolved for
 * that same credential; `target` is the kind of the object at the card's
 * repository and number, read from GitHub for that same repository and
 * number. Either is `null` when it could not be verified.
 */
export interface GithubApprovalDisplay {
  poster: { login: string; is_bot: boolean } | null;
  target: { kind: "issue" | "pull_request"; html_url: string | null } | null;
}

export interface ServerResultMessage {
  type: "result";
  sessionId: string;
  /**
   * The turn's terminal disposition. `result` is THE terminal frame for every
   * turn that has a session identity: exactly one per turn, after any
   * diagnostic `error` / `status: cancelled` frames. (Turns that fail before
   * a session id exists end with a bare `error` frame instead.) Optional for
   * wire compatibility; absent means legacy success/isError semantics.
   */
  outcome?: "success" | "error" | "cancelled";
  /**
   * USD cost of the turn. ABSENT when the backend cannot report cost
   * (capabilities.costReporting=false) or the turn failed before accounting —
   * 0 means "actually free", not "unknown".
   */
  costUsd?: number;
  durationMs: number;
  numTurns: number;
  isError: boolean;
  /**
   * Token usage for the turn (rev 3, additive). Absent on backends that
   * cannot report it; absent cost inside means "unknown", never zero.
   */
  usage?: TurnUsage;
  /**
   * Finer disposition under `outcome: "error"` (rev 3, additive) — e.g.
   * "timeout" for a max-turns/max-budget stop. A new VALUE here never breaks
   * an old client because the field is free-form and advisory; the precise
   * taxonomy lives in the server's activity record.
   *
   * Under `outcome: "cancelled"` (additive; #3356), `"host_timeout"` says the
   * host's hard elapsed-time turn limit ended the turn, rather than a cancel
   * someone asked for. Absent on a cancelled turn means the host does not say
   * why it was cancelled.
   */
  outcomeDetail?: string;
  /**
   * The provider failure that ended the turn (additive; #575), on
   * `outcome: "error"` only. Absent means the backend reported none — the
   * turn failed for another reason, or the backend predates the field.
   */
  failure?: TurnFailure;
  /** Host-retained original request; absent when an exact retry is unavailable. */
  retryOfTurnId?: string;
  /**
   * With `retryOfTurnId` (additive; #5692): when the retained original was
   * first sent, in epoch milliseconds. Absent when unknown.
   */
  retrySentAt?: number;
  /** This turn's actual admitted resumed-state observation; absent means unknown. */
  stateRoom?: StateRoomObservation;
  /** The session's context size as this turn left it (#5695); absent means unknown. */
  contextSize?: ContextSizeObservation;
}

/**
 * `result.outcomeDetail` on an `outcome: "cancelled"` turn that the host's
 * hard elapsed-time turn limit ended (additive; #3356).
 */
export const HOST_TIMEOUT_OUTCOME_DETAIL = "host_timeout";

/**
 * Why the host itself stopped a turn, when neither the user nor the turn's
 * time limit did (additive; #4565):
 *
 * - `safety_recording`: the host could not record the turn's safety checks.
 * - `change_journal`: the host could not record the turn's changes.
 * - `approval_record`: the host could not keep an approval's outcome.
 * - `inbox_share`: the host could not bind the chat's inbox shares.
 * - `egress_record`: the host could not record the turn's network requests.
 * - `photo_set`: the message's photo set was changed while it was being sent (0.47.0, #6581).
 *
 * A new cause is additive; a client that does not know one shows a generic
 * host stop.
 */
export const HOST_STOP_CAUSES = [
  "safety_recording",
  "change_journal",
  "approval_record",
  "inbox_share",
  "egress_record",
  "photo_set",
] as const;
export type HostStopCause = (typeof HOST_STOP_CAUSES)[number];

/** The prefix of every host-stop `result.outcomeDetail`. */
export const HOST_STOP_OUTCOME_DETAIL_PREFIX = "host_stop:";

/**
 * `result.outcomeDetail` on an `outcome: "cancelled"` turn that the host
 * stopped for `cause` (additive; #4565): `host_stop:<cause>`.
 */
export function hostStopOutcomeDetail(cause: HostStopCause): string {
  return `${HOST_STOP_OUTCOME_DETAIL_PREFIX}${cause}`;
}

/**
 * Read a host stop from `result.outcomeDetail`. `null` is a host stop whose
 * cause this client does not know; `undefined` is no host stop.
 */
export function hostStopFromOutcomeDetail(
  detail: string | undefined,
): HostStopCause | null | undefined {
  if (!detail?.startsWith(HOST_STOP_OUTCOME_DETAIL_PREFIX)) return undefined;
  const cause = detail.slice(HOST_STOP_OUTCOME_DETAIL_PREFIX.length);
  return (HOST_STOP_CAUSES as readonly string[]).includes(cause) ? (cause as HostStopCause) : null;
}

/**
 * A provider or API failure that ended a turn (additive; #575), normalised
 * across backends. It rides the turn's terminal frame — `result`, or the bare
 * `error` of a turn that failed before it had a session — and the replayed
 * assistant message the failure ended.
 */
export interface TurnFailure {
  /**
   * The failure's class, in the Claude Agent SDK's vocabulary where the
   * backend can tell (`authentication_failed`, `rate_limit`, `overloaded`,
   * `invalid_request`, `model_not_found`, `server_error`, …), plus
   * `subscription_required` for a turn refused before it was sent. Free-form:
   * a new value never breaks a client. `unknown` when the backend cannot
   * tell, which is never a guess.
   */
  errorClass: string;
  /** HTTP status the provider answered with. Absent means unknown, not "no status". */
  status?: number;
  /** Observed retries before this terminal failure; absent when none were reported. */
  attempts?: number;
  /** Observed subscription limit reset, in epoch milliseconds; absent means unknown. */
  resetsAt?: number;
  /** Host budget scope; only a conversation block offers the reviewed handoff. */
  budgetScope?: "turn" | "session" | "day";
  /** Runtime failure text, or the host's explanation of its own refusal. */
  message: string;
  /**
   * For a Claude subscription's auth failure: what the operator does about it
   * (#254). Absent on every other failure, including an auth failure on a
   * profile that bills its own API credential.
   */
  authAction?: SubscriptionAuthAction;
}

export { FIRST_PARTY_FAILURE_CLASSES, stateRoomEligible } from "./failure-classes.js";

/**
 * A model call that failed and will be retried (additive; #575), on a
 * `status: thinking` frame while the turn is still running. Every field but
 * `attempt` is present only when the runtime reported it; nothing is
 * estimated.
 */
export interface TurnRetry {
  /** Which retry this is, 1-based. */
  attempt: number;
  /** The most retries the runtime will make. */
  maxAttempts?: number;
  /** How long the runtime waits before this attempt, in milliseconds. */
  delayMs?: number;
  /** The failed call's class, as {@link TurnFailure.errorClass}. */
  errorClass?: string;
  /** The failed call's HTTP status. */
  status?: number;
}

/**
 * What an operator does about a subscription auth failure (#254): mint a new
 * token; look at the account itself, which a new token will not fix; or fix
 * the host's Claude configuration, which kept the turn off the subscription
 * before anything was sent.
 *
 * @experimental
 */
export type SubscriptionAuthAction = "relogin" | "check_account" | "check_config";

/** @experimental How to mint and install a new subscription token. */
export const SUBSCRIPTION_RELOGIN_PROCEDURE =
  "Mint a new token with `claude setup-token` on a machine with a browser, put it in the host's secret store as " +
  "CLAUDE_CODE_OAUTH_TOKEN with today's date as BRAIN_UI_CLAUDE_TOKEN_MINTED_AT, and redeploy " +
  '(docs/hosting/README.md, "Claude subscription login").';

/** @experimental The instruction an operator is given for each action. */
export const SUBSCRIPTION_AUTH_INSTRUCTIONS: Readonly<Record<SubscriptionAuthAction, string>> =
  Object.freeze({
    relogin: `The Claude subscription token was rejected. ${SUBSCRIPTION_RELOGIN_PROCEDURE}`,
    check_account:
      "The Claude account itself was refused (organisation not allowed, account on hold, or billing). " +
      "A new token will not help: check the account at claude.ai, then send a turn to confirm.",
    check_config:
      "Claude Code was not set to run on the subscription, so the turn was refused before anything was sent. " +
      "Check that CLAUDE_CODE_OAUTH_TOKEN is set, and that no Claude settings on the host select another " +
      "credential or provider (apiKeyHelper, policyHelper, a stored API key, a third-party provider). The " +
      "refusal names which.",
  });

const ACCOUNT_CLASSES: ReadonlySet<string> = new Set([
  "oauth_org_not_allowed",
  "account_on_hold",
  "billing_error",
]);

/**
 * The action for an auth failure class: the account classes need the account
 * looked at; `subscription_required` (the backend refused the turn before
 * sending it) needs the configuration fixed; anything else — a rejected
 * token — needs a new token.
 *
 * @experimental
 */
export function subscriptionAuthAction(errorClass: string): SubscriptionAuthAction {
  if (ACCOUNT_CLASSES.has(errorClass)) return "check_account";
  return errorClass === "subscription_required" ? "check_config" : "relogin";
}

/**
 * Per-model token/cost breakdown, mirroring provider accounting. Cumulative
 * for the TURN (not the session); cost only where the backend can price it.
 */
export interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd?: number;
}

/** Turn-level usage: totals plus an optional per-model breakdown (rev 3, additive). */
export interface TurnUsage extends ModelUsage {
  perModel?: Record<string, ModelUsage>;
}

/**
 * Fold a per-model breakdown into the turn-level totals. Which fields roll
 * up is part of the wire contract, so the arithmetic lives here beside the
 * types rather than once per backend. Cost is deliberately not summed into
 * the top level — `costUsd` stays whatever the backend's authoritative
 * accounting says (a per-model sum can disagree with it).
 */
export function sumModelUsage(perModel: Record<string, ModelUsage>): TurnUsage {
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };
  for (const usage of Object.values(perModel)) {
    totals.inputTokens += usage.inputTokens ?? 0;
    totals.outputTokens += usage.outputTokens ?? 0;
    totals.cacheReadTokens += usage.cacheReadTokens ?? 0;
    totals.cacheCreationTokens += usage.cacheCreationTokens ?? 0;
  }
  return { ...totals, perModel };
}

export interface ServerError extends SessionScoped {
  /** Exact retained owner for a dialogue storage failure. */
  historyOwnerId?: string;
  type: "error";
  code: string;
  message: string;
  /**
   * The provider failure behind it (additive; #575). Set when this bare
   * `error` is the terminal frame of a turn that failed before it had a
   * session, so it is the only frame that can carry it.
   */
  failure?: TurnFailure;
  /** Correlation of a refused chat message, when the client supplied it. */
  requestId?: string;
}

export interface ServerStatus extends SessionScoped {
  /** Host-only final idle after cleanup; receipt persistence may finish later. Never a backend idle. */
  hostTurnComplete?: true;
  type: "status";
  status: "thinking" | "tool_executing" | "idle" | "cancelled" | "queued";
  detail?: string;
  /**
   * On `thinking`: a failed model call the runtime is about to retry
   * (additive; #575). `detail` says the same in words for a client that does
   * not read this.
   */
  retry?: TurnRetry;
  /** @deprecated single-session era; multi-session servers set `sessionId`. */
  activeSessionId?: string;
  /** On queued: acknowledgement that this chat request was accepted. */
  requestId?: string;
  /** Explicit effort requested for the current message, when reported. */
  thinkingLevel?: ThinkingLevel;
  /** Runtime-confirmed effort; never inferred merely from the requested option. */
  effectiveThinkingLevel?: ThinkingLevel;
}

export interface ServerSessionInfo {
  type: "session_info";
  sessionId: string;
  isNew: boolean;
  /** Provider+model profile this session is pinned to. */
  providerId?: string;
  /**
   * Backend that owns this session (rev 3, additive). Lets the client scope
   * tool-call rendering per backend without deriving it from `providerId`,
   * which fails for profiles the user has since hidden from the picker.
   */
  backendId?: string;
  /**
   * Echo of the `draftId` the client sent on the `chat_message` that started
   * this conversation (rev 2, additive). Absent on a resumed session, and on
   * any turn whose client did not send one.
   */
  draftId?: string;
  /** Acknowledgement of the chat request that started this turn. */
  requestId?: string;
  thinkingLevel?: ThinkingLevel;
  effectiveThinkingLevel?: ThinkingLevel;
  workerProfile?: SessionWorkerProfile;
}

/** Safe profile metadata exposed to the client (never keys/env). */
export interface ProviderInfo {
  /** Explicit configured main-model id; absent when the runtime chooses it. */
  model?: string;
  id: string;
  label: string;
  /**
   * Optional vendor hint for client iconography/grouping (e.g. "anthropic",
   * "openrouter", "local"). Free-form — clients must not switch behavior on
   * it, only presentation.
   */
  vendor?: string;
  /**
   * Which AgentBackend serves this profile. Set by a host that aggregates
   * profiles from several backends into one picker, so the client can resolve
   * the selection's per-backend capabilities (e.g. follow-up live vs queued).
   * Absent on single-backend hosts (the sole backend's capabilities apply).
   */
  backendId?: string;
  /** Context window in tokens, when the backend knows it. Presentation only. */
  contextWindow?: number;
  /**
   * Effective profile default for models that support reasoning effort.
   * A saved unsupported level is resolved against supportedThinkingLevels.
   */
  thinkingLevel?: ThinkingLevel;
  /** Supported choices, in increasing effort order, when the backend knows them. */
  supportedThinkingLevels?: ThinkingLevel[];
  /**
   * Where the profile came from: the backend's own pinned default, a
   * host-declared profile (env/config), or provider-API discovery. Presentation
   * only — the client must not switch behavior on it.
   */
  source?: "builtin" | "declared" | "discovered";
  /**
   * Resolved billing classification for runs on this profile (additive) —
   * declared-credential and settings-override rules already applied. Absent
   * when the host cannot classify the profile.
   */
  billingMode?: BillingMode;
  /**
   * Which catalog runs on this profile are billed through (additive), when the
   * backend can say. Absent when the route is unknown — a proxy the backend
   * does not recognise, or a backend that does not classify routes. Server
   * side it selects the pricing catalog; the client must not switch behavior
   * on it, only presentation.
   */
  pricingRoute?: PricingRoute;
}

/**
 * Why a configured profile cannot run now (additive, #1044). A closed set: the
 * client owns the copy (`needs-credentials` reads `needs credentials`), so a
 * backend never sends free text and no configuration detail, such as an
 * environment key name, leaves the host. A new reason is an additive contract
 * change; a client shows a reason it does not know as a generic one.
 * `unsupported-configuration` (#3658): the backend's configuration, such as an
 * extension set managed input-safety collection cannot run, fails every turn.
 */
export const PROFILE_UNAVAILABLE_REASONS = [
  "needs-credentials",
  "unsupported-configuration",
] as const;
export type ProfileUnavailableReason = (typeof PROFILE_UNAVAILABLE_REASONS)[number];

export function isProfileUnavailableReason(value: unknown): value is ProfileUnavailableReason {
  return (
    typeof value === "string" && (PROFILE_UNAVAILABLE_REASONS as readonly string[]).includes(value)
  );
}

/**
 * A profile that is configured but cannot run now (additive, #1044). Listed
 * apart from the runnable roster (`GET /api/providers`' `unavailable`), so the
 * roster keeps meaning "runnable now"; it is never a valid `providerId`.
 */
export interface UnavailableProfileInfo {
  id: string;
  label: string;
  reason: ProfileUnavailableReason;
  /** Which AgentBackend reported it; set by the aggregating host, as on ProviderInfo. */
  backendId?: string;
}

// --- Model catalog (HTTP: /api/models) ---

/** One row of the settings-screen model catalog: a profile plus its visibility. */
export interface ModelCatalogEntry extends ProviderInfo {
  /** Hidden profiles are omitted from the picker but still resolve for pinned sessions. */
  hidden: boolean;
  /**
   * Explicit billing override stored for this profile (additive), when one is
   * set. Absent = auto — `billingMode` then reflects the derived
   * classification rather than a user choice.
   */
  billingOverride?: BillingMode;
  /**
   * Explicit reasoning-effort override stored for this profile, when one is
   * set. Absent = the profile's configured default — `thinkingLevel` then
   * reflects that default rather than a user choice.
   */
  thinkingOverride?: ThinkingLevel;
}

/** Response of GET /api/models, PUT /api/models/hidden, POST /api/models/refresh. */
export interface ModelCatalogResponse {
  /** Every known profile, hidden ones included (each tagged). */
  models: ModelCatalogEntry[];
  /** Stored default-model choice; null = auto. */
  defaultModelId?: string | null;
  /** What the default currently RESOLVES to (stored choice or the auto rule). */
  resolvedDefaultId?: string;
  /** User-managed OpenRouter model ids (Settings → Models). */
  customModels?: string[];
  /** When discovery last succeeded; null when it never has. */
  refreshedAt: number | null;
  /** The cached discovery result is older than the TTL. */
  stale: boolean;
  discovery: {
    enabled: boolean;
    /** Last discovery failure, if the current list is being served despite one. */
    error?: string;
  };
}

/** Body of PUT /api/models/hidden — the complete hidden set, not a delta. */
export interface SetHiddenModelsRequest {
  hidden: string[];
}

/**
 * Body of PUT /api/models/billing — the complete override record, not a
 * delta. A profile absent from the record is "auto" (derived classification).
 */
export interface SetBillingOverridesRequest {
  billing: Record<string, BillingMode>;
}

/**
 * A session's output speed (#4310). Chosen once when a conversation starts
 * and fixed for its whole life: a resumed session keeps the speed it started
 * with, because a different speed is a different provider request shape and
 * cache. `fast` is the provider's faster output mode, priced as real spend
 * at its own rate on every billing mode.
 */
export type OutputSpeed = "standard" | "fast";

export const OUTPUT_SPEEDS: readonly OutputSpeed[] = ["standard", "fast"];

/** THE membership check for {@link OutputSpeed} at validation boundaries. */
export function isOutputSpeed(v: unknown): v is OutputSpeed {
  return typeof v === "string" && (OUTPUT_SPEEDS as readonly string[]).includes(v);
}

/** Reasoning-effort levels (mirror of the pi SDK's ThinkingLevel union). */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** THE membership check for {@link ThinkingLevel} at validation boundaries. */
export function isThinkingLevel(v: unknown): v is ThinkingLevel {
  return typeof v === "string" && (THINKING_LEVELS as readonly string[]).includes(v);
}

/**
 * Body of PUT /api/models/thinking — the complete override record, not a
 * delta. A profile absent from the record uses its configured default.
 */
export interface SetThinkingOverridesRequest {
  thinking: Record<string, ThinkingLevel>;
}

/** Body of PUT /api/models/default — a profile id, or null for auto. */
export interface SetDefaultModelRequest {
  defaultId: string | null;
}

/** Body of PUT /api/models/custom — the complete OpenRouter list, not a delta. */
export interface SetCustomModelsRequest {
  models: string[];
}

// --- Shared Types ---

export interface ChatSession {
  id: string;
  title: string | null;
  createdAt: number;
  lastActiveAt: number;
  totalCostUsd: number;
  numTurns: number;
  /**
   * AgentBackend that owns this session's transcript. Set by multi-backend
   * hosts when aggregating each backend's sessions into one list; lets the
   * client group/label sessions and the host route history to the owner.
   */
  backendId?: string;
  /**
   * The session this one was handed off from (additive; #61). Its first
   * user message is the reviewed handoff. A source's forward links are the
   * sessions whose `handoffFrom` names it; `afterTurns` is how many user
   * messages (turns) the source had when it was handed off, absent when
   * unknown.
   */
  handoffFrom?: {
    sessionId: string;
    title: string | null;
    backendId?: string;
    afterTurns?: number;
  };
  /**
   * A few words saying what the session's latest request is about (additive,
   * #1004), written by the host's label model when a turn starts and kept
   * until the next request is labelled. Absent until then, or when the host
   * labels nothing: a working-session pill prints `title` instead. Plain text,
   * at most {@link PILL_LABEL_MAX_CHARS} characters. Not a title: it never
   * renames the session.
   */
  label?: string;
}

/** The longest pill label a host sends (#1004). */
export const PILL_LABEL_MAX_CHARS = 32;

export interface BrainSearchResult {
  path: string;
  title: string;
  type: string;
  relevance: string;
  score: number;
  snippet: string;
}

export interface BrainStats {
  documents: number;
  byType: Record<string, number>;
  byStatus: Record<string, number>;
  tags: number;
  links: number;
  brokenLinks: number;
  chunks: number;
}

export interface CronJobStatus {
  name: string;
  lastRunAt: number | null;
  lastStatus: "success" | "error" | "running" | null;
  lastDurationMs: number | null;
  lastError: string | null;
  /**
   * A job the container crontab was last emitted with, checked against its
   * runs (#5714). Absent for a job not in that record and while checking is
   * unavailable (`SystemStatus.cronScheduleCheck`).
   */
  schedule?: CronJobSchedule;
}

/** An expected job's schedule and whether it is being kept (#5714). */
export interface CronJobSchedule {
  /**
   * The five-field schedule its crontab line carries; when two lines run the
   * job on different schedules, both, separated by `; ` (and `unchecked`).
   */
  expression: string;
  /** The IANA zone cron evaluates it in. */
  timeZone: string;
  /**
   * `missed`: two or more due times at least an hour old have passed since
   * the later of its last start and the emit time, with no run started.
   * `unchecked`: its schedule or zone cannot be evaluated, or two crontab
   * lines run it on different schedules; never missed and never on schedule.
   */
  state: "on_schedule" | "missed" | "unchecked";
  /** When `missed`: the first due time with no run started. */
  firstMissedAt?: number;
  /** When `missed`: how many due times have passed since, that one included. */
  missedCount?: number;
}

/**
 * The latest real probe of the agent worker boundary for one mode (#1632):
 * when it finished, what started it (boot, a turn's own gate, or an explicit
 * check), and whether the host could establish the boundary. Unavailable
 * carries the probe's named requirement, the same text a refused turn names.
 * A passing check never admits a turn: every turn runs its own probe.
 */
export type WorkerHostCheck = {
  /** ISO time the probe finished. */
  checkedAt: string;
  trigger: "boot" | "turn" | "check";
} & (
  | { available: true; identity?: "separate_uid"; workerUid?: number }
  | { available: false; requirement: string }
);

/**
 * Whether this host can run agent workers (#1632). `ordinary` is the
 * boundary every chat, voice and handoff turn needs; `restricted` is the
 * autonomous envelope, probed at boot only while autonomous work is enabled.
 * A mode nothing has probed yet is absent.
 */
export interface WorkerHostStatus {
  ordinary?: WorkerHostCheck;
  restricted?: WorkerHostCheck;
  /**
   * Present only while the server runs as uid 0 (#1638). Its workers do too,
   * and keep what root can do without writing: read root-owned files and
   * connect to root-owned and abstract Unix sockets. `warning` says so, in
   * the words the boot log uses. The server is not refused for it.
   */
  rootServer?: { warning: string };
  /**
   * The resource limits every agent worker runs under (#1660), resolved from
   * the host's configuration when the status is read. Each limit is either
   * enforced, with its value, or absent, with why: no delegated cgroup, no
   * `prlimit`, or turned off by the host.
   */
  limits?: WorkerLimitsStatus;
  /**
   * Whether the `governed` profile can run on this server, and where the
   * server evaluates the brain's own code (#1648). Unavailable turns run
   * under `strict`; `reason` names why and `detail` says what to change.
   * `hostExecution` is `worker` while every evaluation of the brain's config,
   * the `brain` CLI and git runs in a maintenance worker, and `host` where no
   * governed turn can have changed the brain.
   */
  governed?: GovernedStatus;
  /**
   * Present while the latest maintenance attribute walk skipped directories
   * in the brain that the server's user cannot list or search (#5700). Each
   * walk replaces it, one that skips nothing removes it, and a launch that
   * walks nothing leaves it unchanged.
   */
  unreadableSubtrees?: UnreadableSubtreesStatus;
}

/**
 * Directories below the brain root the latest maintenance attribute walk
 * skipped while collecting Git attributes (#5700): the launch ran, and their
 * `.gitattributes` files applied to nothing. `paths` holds at most 20, in
 * walk order, each brain-relative with the error that hid it; `more` counts
 * the rest. In memory: after a restart the next walk reports it again.
 */
export interface UnreadableSubtreesStatus {
  /** ISO time the launch's walk finished. */
  checkedAt: string;
  paths: Array<{ path: string; code: "EACCES" | "EPERM" }>;
  more: number;
}

/**
 * A worker resource limit (#1660). The rlimits (`processes`, `data`,
 * `file_size`, `open_files`) apply per process; the cgroup limits
 * (`memory`, `pids`, `cpu`) apply to the whole worker. Byte values for
 * `data`, `file_size` and `memory`; CPUs for `cpu`.
 */
export type WorkerLimitName =
  | "processes"
  | "data"
  | "file_size"
  | "open_files"
  | "memory"
  | "pids"
  | "cpu";
export type WorkerLimitSource = "rlimit" | "cgroup";

/** Which worker limits this host enforces, and why each other one is absent (#1660). */
export interface WorkerLimitsStatus {
  enforced: Array<{ limit: WorkerLimitName; source: WorkerLimitSource; value: number }>;
  absent: Array<{ limit: WorkerLimitName; source: WorkerLimitSource; reason: string }>;
}

/** Why `governed` cannot run on a server (#1648). */
export type GovernedUnavailableReason =
  | "server_cwd_in_brain"
  | "database_in_brain"
  | "private_state_in_brain"
  | "private_state_unverified"
  | "private_state_exposed"
  | "worker_host_unavailable"
  /** A local-mode server, which has no worker boundary (additive, #3136). */
  | "local_mode";

export type GovernedStatus = {
  hostExecution: "worker" | "host";
  /** Current ordinary-turn default; a turn resolves its own protection again. */
  profile?: "governed" | "strict";
  protectedPaths?: Array<{
    path: string;
    mode: "read_only" | "mask_file" | "mask_directory" | "absent";
    reason: string;
  }>;
  profileFallback?: string;
  /** Separate identity is reported only after a real helper qualification. */
  identity?: "shared_uid" | "separate_uid";
  workerUid?: number;
  configurationView?: "live" | "startup";
  /**
   * Whether governed and strict turns run on their own turn egress proxy
   * (#1665). Only a host with managed native storage activates it; elsewhere
   * those turns keep their current network and `detail` says so.
   */
  egress?: { active: boolean; detail: string };
  /**
   * How turn admission proves host private state stays out of the brain, and
   * what launch qualification last saw (#4301). `mode: "walk"` is today's
   * alias walk on every admission; `checkedAt` is the last admission check
   * (epoch ms), `null` before the first. `lastRefusal` is the last launch this
   * process refused for private state; `ownershipOnly` lists live names that
   * were reported but released because the sandbox's UIDs cannot open them.
   * Diagnostics only: no admission or launch reads them.
   */
  stateBoundary?: {
    mode: "boundary" | "walk";
    reason?: string;
    checkedAt: number | null;
    lastRefusal?: { at: number; reason: string; path?: string };
    ownershipOnly?: string[];
  };
} & ({ available: true } | { available: false; reason: GovernedUnavailableReason; detail: string });

/** Unresolved journal reservations after startup or the latest idle recovery; charges remain reserved. */
export interface JournalRecoveryStatus {
  unresolvedRecords: number;
  /** Temporary reservations have no content identity and carry hash: "". */
  firstCause: {
    reservationId: string;
    hash: string;
    at: number;
    errorClass: string;
    message: string;
    site: string;
  } | null;
}

export interface SystemStatus {
  /** Host owner only. Jobs and orphan reservations in slow reconciliation after repeated failures. */
  computeRecovery?: {
    unresolvedJobs: number;
    firstCause: {
      jobId: string;
      at: number;
      site: "budget" | "activity" | "host" | "publication" | "observation" | "visit";
      /** The kind of failure, from a fixed set, else `unknown`. */
      errorClass: string;
      /** A system or SQLite code from a fixed set, or null. */
      errorCode?: string | null;
      message: string;
    } | null;
  };
  /** Journal I/O recovery refreshed at startup and by idle maintenance; only on authenticated status. */
  journalRecovery?: JournalRecoveryStatus;
  /** Native quarantine reported at server boot; only on authenticated status. */
  nativeRecovery?: {
    quarantinedIntents: number;
    stagingChargedBytes: number | null;
    stagingRefusal?: string;
    diagnosticsPath: string;
  };
  healthy: boolean;
  uptime: number;
  /** The configured source commit (`"dev"` by default), never a release. */
  version: string;
  /** The server's package release and the same source commit as `version`. */
  software: { release: string; sourceCommit: string };
  lastSync: CronJobStatus | null;
  cronJobs: CronJobStatus[];
  /**
   * Whether scheduled jobs are checked for missed runs (#5714): unavailable
   * until the crontab has been emitted with its record, so no job is then
   * reported missed, and nothing is implied about whether they run.
   */
  cronScheduleCheck?: { available: boolean; emittedAt: number | null };
  activeSession: boolean;
  /**
   * What the server knows about the agent runtime. Typed here only for the
   * worker host (#1632); its other members are described in the HTTP
   * reference. Absent from a server that does not report its runtime.
   */
  runtime?: { workerHost?: WorkerHostStatus };
  /**
   * What this server can do for this brain, how strongly and on what evidence
   * (#3135). Absent from a server that does not report its capabilities.
   */
  capabilityReport?: CapabilityReport;
}

/**
 * Passkey credential summary returned by the /api/auth/passkey/* management
 * routes (ui-server). HTTP surface, not a ws frame — listed here with the
 * other REST payload shapes the client consumes.
 */
export interface PasskeySummary {
  id: string;
  label: string;
  rpId: string;
  createdAt: number;
  lastUsedAt: number | null;
  backedUp: boolean;
  deviceType: string | null;
  transports: string[] | null;
  aaguid: string | null;
}

// ============================================================
// Voice (ASR / TTS)
// ============================================================

export type MessageSource =
  | "typed"
  | "voice-dictate"
  | "voice-conversation"
  | "voice-context"
  | "handoff"
  /**
   * Host-written (#5691): the late answer to a question whose turn ended
   * while it waited, sent by the host as the next turn's message. A client
   * never sends it; the host reads it as `typed` when one does.
   */
  | "ask_answer";

export type VoiceMode = "idle" | "dictate" | "conversation";

export interface Keyterm {
  term: string;
  score: number;
  source: "tag" | "title" | "link" | "bold" | "acronym";
}

export interface VoiceKeytermsResponse {
  keyterms: string[];
  generatedAt: number;
  count: number;
}

/**
 * Response of POST /voice/session — everything a client AsrClient needs to
 * open its stream. Supersedes the deepgram-only /voice/token response.
 */
export interface VoiceSessionResponse {
  providerId: string;
  /** wss endpoint the client connects to. */
  url: string;
  /** Omitted for local/browser providers that need no credential. */
  token?: string;
  params?: Record<string, string>;
  expiresAt: number;
  capabilities: SpeechCapabilities;
}

/** Read-only provider discovery; never mints a streaming credential. */
export interface VoiceCapabilitiesResponse {
  providerId: string;
  capabilities: SpeechCapabilities;
}

export type TranscriptionFailureReason =
  | "provider_error"
  | "rate_limit"
  | "provider_timeout"
  | "media"
  | "parameters"
  | "validation"
  | "authentication"
  | "outcome_unknown";
export interface TranscriptionFailure {
  reason: TranscriptionFailureReason;
  retryable: boolean;
  providerStatus?: number;
}
export interface RecordingTranscription {
  recordingId: string;
  sha256: string | null;
  providerId: string | null;
  status: "transcribing" | "done" | "failed" | "outcome_unknown" | "consumed";
  attemptId: string;
  retryCount: number;
  text?: string;
  failure?: TranscriptionFailure;
  failures: Array<TranscriptionFailure & { attemptId: string }>;
  disposition?: "accepted" | "discarded";
}
export interface TranscriptionErrorResponse {
  error: string;
  message: string;
  receipt?: RecordingTranscription;
}

/** An explicit provider is exact; omitted selection retains legacy resolution. */
export interface VoiceSessionRequest {
  providerId?: string;
  smart?: boolean;
}

export interface DictationSettings {
  defaultProvider: string | null;
  smart: boolean;
  revision: string;
}

export interface VoiceProvidersResponse {
  providers: Array<{
    id: string;
    label: string;
    destination?: string;
    capabilities: SpeechCapabilities;
  }>;
  dictation: {
    saved: string | null;
    savedUsable: boolean;
    host: string | null;
    effective: string | null;
    source: "saved" | "host" | "only" | "none" | "unavailable";
    smart: boolean;
    revision: string;
  };
}

export interface SpeechCapabilities {
  streaming: boolean;
  interimResults: boolean;
  keyterms: boolean;
  endpointing: boolean;
  /** Absent/false means saved recordings cannot be transcribed. Derived from the optional server method. */
  savedAudio?: boolean;
  /** True when the provider honours `createSession({ mode })`: "smart" cleans up fillers, self-corrections
   * and formatting, "verbatim" transcribes as spoken. Absent/false means the mode option is ignored. */
  smartTranscription?: boolean;
}

/** @deprecated superseded by VoiceSessionResponse; kept for client migration. */
export interface VoiceTokenResponse {
  token: string;
  expiresAt: number;
}

export interface PronunciationOverride {
  match: string;
  replacement: string;
}

export interface AsrPartial {
  type: "partial";
  text: string;
}

export interface AsrFinal {
  type: "final";
  text: string;
  endsTurn: boolean;
}

export type AsrEvent = AsrPartial | AsrFinal;

// ============================================================
// Live conversation (additive, #957)
//
// A separately registered conversation runs beside dictation; nothing above
// changes meaning. The host owns commit, admission, tools, permissions,
// cancellation and correlation. A provider's evidence is published as it is:
// "unproven" is never promoted to "supported" by the host or by a client.
// docs/integration-contract.md "Live conversation" is the normative text.
// ============================================================

/** What a provider can show about one capability. Missing evidence is "unproven". */
export type ConversationEvidence = "supported" | "unsupported" | "unproven";

/** The closed capability profile a live-conversation provider publishes. */
export interface ConversationCapabilities {
  /** Optional: new host tasks from bounded context, negotiated at open. */
  contextualTasks?: ConversationEvidence;
  /** Conversation continues while host work is pending. */
  nonblockingWork: ConversationEvidence;
  /** The host can mark an utterance's end itself. */
  manualEndpoint: ConversationEvidence;
  /** The provider can say an input transcript is final. */
  finalTranscript: ConversationEvidence;
  /** The provider acknowledges a remote output cancellation. */
  remoteOutputCancelAck: ConversationEvidence;
  /** Host-approved permission copy can be rendered exactly as audio. */
  exactPermissionSpeech: ConversationEvidence;
  /** Input recognition is isolated from the assistant's own playback. */
  echoIsolatedInput: ConversationEvidence;
  /** Output transcript words align with played audio samples. */
  outputWordAlignment: ConversationEvidence;
}

/** Every `ConversationCapabilities` key, in a fixed order. */
export const CONVERSATION_CAPABILITY_KEYS = [
  "nonblockingWork",
  "manualEndpoint",
  "finalTranscript",
  "remoteOutputCancelAck",
  "exactPermissionSpeech",
  "echoIsolatedInput",
  "outputWordAlignment",
] as const satisfies readonly (keyof ConversationCapabilities)[];

/**
 * Where a conversation's data goes, shown before capture starts. The host
 * relay and the agent backend are named by the host, not by the provider.
 */
export interface ConversationDisclosure {
  /** Voice service and model, e.g. "Example Voice API, example-live-1". */
  voiceService: string;
  /** Plain statements of each destination: audio, transcripts, reviewed facts. */
  destinations: string[];
}

/** Provider-free voice disclosure. Start must echo this exact effective profile. */
export interface ConversationProfile {
  providerId: string;
  capabilities: ConversationCapabilities;
  disclosure: ConversationDisclosure;
  /**
   * Additive (#3617): the voices a persona may choose for this service,
   * verified against the provider's documentation. Absent: the service has no
   * voice control. Like `defaultVoice` and `personaInstructionBytes`, it
   * describes persona support and is not part of the disclosure a Start echo
   * must match.
   */
  voices?: ConversationVoice[];
  /** The voice this service uses when a persona names none (P2). */
  defaultVoice?: string;
  /** Exact UTF-8 byte cap on persona instructions for this service. Absent: personas are unsupported. */
  personaInstructionBytes?: number;
}

/** One voice a live-conversation service offers (#3617). */
export interface ConversationVoice {
  id: string;
  label: string;
}

/**
 * The persona a Start was disclosed with (#3617). `id` and `revision` come
 * from `LivePersonaStatus.personaRef`; the host refuses the Start when they
 * no longer match. `voice: "default"` is the explicit one-time choice to use
 * the service's default voice instead of a saved voice it no longer offers.
 */
export interface ConversationPersonaRef {
  id: string;
  revision: string;
  voice?: "default";
}

/** The built-in persona: no file, no instructions, the services' default voices. */
export const STANDARD_PERSONA_ID = "standard";
/** `revision` of the built-in Standard persona. File personas use a sha-256 hex digest. */
export const STANDARD_PERSONA_REVISION = "builtin";

/** Bounds on authored personas (`_voice/personas/<id>.md`, #3617). */
export const LIVE_PERSONA_LIMITS = {
  /** Personas listed as usable; files beyond this, ordered by name, cannot be selected. */
  maxPersonas: 20,
  /** `[a-z0-9-]`, from the file name, never changed. */
  maxIdChars: 48,
  /** Characters of `name`, after trimming. */
  maxNameChars: 40,
  /** UTF-8 bytes of normalized instructions any persona may store. Per-service caps are lower or equal. */
  maxInstructionBytes: 6_000,
  /** Provider keys in `voices`. */
  maxVoices: 16,
  /** Bytes of one persona file the host reads. */
  maxFileBytes: 16_384,
} as const;

/** Why a persona file cannot be used. Fixed codes; Settings words them. */
export type LivePersonaInvalidReason =
  | "front_matter"
  | "schema"
  | "name"
  | "voices"
  | "too_long"
  | "encoding"
  | "over_count";

/** One persona as the list shows it. Instructions are returned only by the single-persona read. */
export interface LivePersonaSummary {
  id: string;
  name: string;
  /** Provider id → that provider's voice id. A missing key means the provider's default. */
  voices: Record<string, string>;
  /** UTF-8 bytes of the normalized instructions. */
  instructionBytes: number;
  revision: string;
  /** Present only on Standard. */
  builtIn?: true;
  /** Present when the persona cannot be used or selected. */
  invalid?: LivePersonaInvalidReason;
}

/** One persona with its plain-text instructions. Never render them as markup. */
export interface LivePersona extends LivePersonaSummary {
  instructions: string;
}

/** `GET /api/voice/personas`: Standard first, then personas by name. */
export interface LivePersonaListResponse {
  personas: LivePersonaSummary[];
}

/** `POST /api/voice/personas`. Without `id`, one is derived from `name`. */
export interface LivePersonaCreateRequest {
  id?: string;
  name: string;
  voices: Record<string, string>;
  instructions: string;
}

/** `PUT /api/voice/personas/:id`. `baseRevision` must match the file's current revision. */
export interface LivePersonaUpdateRequest {
  baseRevision: string;
  name: string;
  voices: Record<string, string>;
  instructions: string;
}

/** What the selected persona means for one registered live service. */
export interface LivePersonaProviderStatus {
  /** The voice a Start would use. */
  voice: string;
  /** `default`: the persona names no voice for this service (P2, disclose before Start). */
  voiceSource: "persona" | "default";
  /** A saved voice this service no longer offers. Start needs `personaRef.voice: "default"` or an edit. */
  staleVoice?: string;
  maxInstructionBytes: number;
  /** Instructions exceed this service's cap; Start is blocked, never truncated. */
  overLimit: boolean;
}

/**
 * The selected persona as a Start would resolve it (#3617). Sent in
 * `server_hello.livePersona`, the `live_persona` frame and
 * `GET /api/settings/voice`.
 */
export interface LivePersonaStatus {
  /** The saved selection: `standard` or a persona id. */
  selected: string;
  /** The selected file no longer exists; Start uses Standard and says so. */
  selectedMissing: boolean;
  /** The selected file cannot be used; Start is blocked until it is edited or Standard is chosen. */
  selectedInvalid: boolean;
  /** Standard when the selection is missing, otherwise the selected persona. */
  persona: LivePersonaSummary;
  /** What `conversation_start.personaRef` echoes for this persona. */
  personaRef: { id: string; revision: string };
  /** Per registered service. Empty when the persona is invalid. */
  providers: Record<string, LivePersonaProviderStatus>;
}

/**
 * `GET /api/settings/voice` and the body of a successful `PUT`. The top-level
 * `defaultProvider`/`revision` pair is the live-service default (#3616,
 * {@link VoiceLiveSettings}); `persona` is the live persona (#3617). Each has
 * its own revision.
 */
export interface VoiceSettingsResponse extends VoiceLiveSettings {
  /** `voice.live.persona`: the selection and its own revision. */
  persona: { value: string; revision: number };
  livePersona: LivePersonaStatus;
}

/**
 * `PUT /api/settings/voice`. Each group carries its own revision: send
 * `defaultProvider` with `revision` (#3616), `persona` (#3617), or both.
 */
export interface VoiceSettingsUpdateRequest {
  defaultProvider?: string | null;
  revision?: number;
  persona?: { value: string; revision: number };
}

/** Mono 16-bit little-endian PCM at one sample rate. */
export interface ConversationAudioFormat {
  encoding: "pcm16";
  sampleRate: number;
  channels: 1;
}

/**
 * Fixed working-memory bounds, separate from durable retention. Exceeding a review
 * bound rolls its cache and prevents incomplete reviewed commits. Other bounds
 * are never a silent drop: the
 * host refuses the commit with a `refused` work receipt, or closes the epoch
 * with reason `backpressure`, and says so.
 */
export const CONVERSATION_LIMITS = {
  /** Decoded bytes in one `conversation_audio` or provider audio chunk. */
  maxAudioChunkBytes: 65_536,
  /** Utterances whose provenance an epoch keeps; the oldest settled one is evicted first. */
  maxUtterances: 16,
  /** Input fragments kept for one utterance. */
  maxFragmentsPerUtterance: 128,
  /** Characters in one input fragment or output transcript fragment. */
  maxFragmentChars: 2_000,
  /** Characters of recognized text one utterance keeps, all fragments joined. */
  maxUtteranceChars: 16_000,
  /** Characters of generated transcript one output record keeps. */
  maxGeneratedChars: 16_000,
  /** Observations awaiting durable writes, or held as a volatile unsaved tail. Never a lifetime retention limit. */
  maxPendingDialogueObservations: 256,
  /** UTF-8 bytes awaiting durable writes (serialized evidence) or held as unsaved text. */
  maxPendingDialogueBytes: 1_048_576,
  /** Characters of reviewed text in one `conversation_commit`. */
  maxCommitChars: 8_000,
  /** Committed work held by one conversation, the running item included. */
  maxQueuedWork: 4,
  /** Advisory provider work requests not yet bound to committed work. */
  maxPendingNativeRequests: 8,
  /** Characters of host facts returned to the provider for one request. */
  maxFactChars: 4_000,
  /** Output streams whose provenance an epoch keeps. */
  maxOutputs: 32,
  /** Live conversations on one connection. */
  maxConversationsPerConnection: 1,
} as const;

/** The limits a host applies, as published on `conversation_opened`. */
type PendingDialogueLimit = "maxPendingDialogueObservations" | "maxPendingDialogueBytes";
export type ConversationLimits = {
  -readonly [K in Exclude<keyof typeof CONVERSATION_LIMITS, PendingDialogueLimit>]: number;
} & { [K in PendingDialogueLimit]?: number };

/** Milliseconds from the start of an utterance or output stream. */
export interface ConversationInterval {
  startMs: number;
  endMs: number;
}

/**
 * Normalized provider evidence the host forwards. Every value is a fact the
 * provider reported; none is authority. `input_fragment` text is recognized,
 * not submitted; `output_transcript` text is generated, not heard.
 */
export type ConversationWireEvent =
  | {
      /** Recognition with no evidence linking it to a captured utterance. */
      kind: "unassigned_input_fragment";
      sequence: number;
      text: string;
      /** Approximate milliseconds from the start of the provider session. */
      sessionInterval?: ConversationInterval;
      /** Explicit when the provider supplies no usable timeline. */
      timing?: { kind: "unavailable" };
      /** Native finish evidence, never captured-input ownership. */
      finalization?: "final" | "unknown";
    }
  | { kind: "unassigned_delegation"; handle: string; offsetMs: number }
  | {
      kind: "ready";
      /** Resolved model/API the provider reports for this epoch. */
      model?: string;
      api?: string;
      input: ConversationAudioFormat;
      output: ConversationAudioFormat;
    }
  | {
      kind: "input_fragment";
      utteranceId: string;
      sequence: number;
      /** Original recognized text, before any pronunciation mapping. */
      text: string;
      interval?: ConversationInterval;
      finalization: "interim" | "final" | "unknown";
      /** `known` only when the provider reported a calibrated `confidence`. */
      certainty: "known" | "unknown";
      confidence?: number;
      /** Whose voice the provider attributes it to. Synthetic tags prove routing, not isolation. */
      origin: "user" | "assistant" | "unknown";
    }
  | {
      kind: "output_transcript";
      outputId: string;
      sequence: number;
      text: string;
      interval?: ConversationInterval;
    }
  | {
      kind: "audio";
      outputId: string;
      sequence: number;
      format: ConversationAudioFormat;
      /** Base64 PCM. */
      pcm: string;
    }
  | {
      /** The provider reported that it stopped output. Only sent when observed. */
      kind: "interrupted";
      outputId?: string;
    };

/** Host-side state of one reviewed request or contextual task. */
export type ConversationWorkState =
  | "unknown"
  | "queued"
  | "running"
  | "completed"
  | "cancelled"
  | "error"
  | "refused";

/**
 * Whether a request's result reached the voice service. `discarded` means
 * the host kept the outcome but the epoch, conversation or native request
 * it belonged to had ended, or the work was cancelled.
 */
export type ConversationDelivery = "pending" | "returned" | "discarded" | "unknown";

/**
 * One admitted request: what was recognized, what was submitted, and
 * what the host did with it. Host authority, keyed by host identities only.
 */
export type ConversationWorkReceipt = {
  conversationId: string;
  /** The epoch the request was admitted in. */
  epoch: number;
  requestId: string;
  /** Host turn identity, once the turn started. */
  turnId?: string;
  /** Chat session, once known. */
  sessionId?: string;
  state: ConversationWorkState;
  delivery: ConversationDelivery;
  /** Original recognition evidence; contextual evidence is not a verified user quote. */
  recognized: string;
  /** What the agent received: reviewed text or the host contextual purpose/tail. */
  submitted: string;
  reason?: string;
} & (
  | { provenance?: "reviewed"; utteranceId: string; taskId?: never; nativeHandle?: never }
  | { provenance: "contextual"; taskId: string; nativeHandle: string; utteranceId?: never }
);

/** Playback evidence a client reports for one output stream. */
export type ConversationPlayback = "played" | "discarded" | "unknown";

/** One output stream: generated text and what the client says it played. */
export interface ConversationOutputRecord {
  /** The epoch the output was generated in; output ids are scoped to it. */
  epoch: number;
  outputId: string;
  /** Generated transcript, bounded; not a verbatim record of what was heard. */
  generated: string;
  playback: ConversationPlayback;
  /** Samples the client reports as audible, when it reported a range. */
  playedSamples?: { start: number; end: number };
}

/**
 * Server → Client (additive, #3617). The selected persona changed, or a Start
 * named an outdated one. Older clients ignore it.
 */
export interface ServerLivePersona {
  type: "live_persona";
  livePersona: LivePersonaStatus;
}

/** Client → Server. Open a conversation, or a new epoch of an existing one. */
export interface ClientConversationStart {
  /** Exact profile explicitly disclosed at Start; absent legacy starts refuse. */
  disclosed?: ConversationProfile;
  /**
   * The live service this Start is for (#3616): the effective one or a
   * one-time pick. It must equal `disclosed.providerId` and name a
   * registered service, or the start is refused. Absent means the effective
   * service (legacy), and a start is refused when there is none.
   */
  providerId?: string;
  /**
   * Additive (#3617): the persona disclosed with this Start. Absent: Standard,
   * exactly the behaviour before personas. A resumed conversation keeps the
   * persona frozen at its first Start while this host holds it.
   */
  personaRef?: ConversationPersonaRef;
  /** Resume retained host-only history without pretending it is a backend session. */
  historyOwnerId?: string;
  /** New clients opt into the provider capability; older clients stay reviewed. */
  contextualTasks?: boolean;
  type: "conversation_start";
  /** Client start identity, echoed for this opening attempt, including a failed open. */
  requestId?: string;
  /** Independently selected agent profile for a new chat; resumed sessions stay pinned. */
  agentProviderId?: string;
  /** Resume this conversation as a new epoch. Absent starts a new one. */
  conversationId?: string;
  /** Chat session the conversation's work runs in. Absent: the first commit creates one. */
  sessionId?: string;
}

/** Client → Server. One chunk of captured microphone audio. */
export interface ClientConversationAudio {
  type: "conversation_audio";
  conversationId: string;
  epoch: number;
  /** Client-minted utterance the chunk belongs to. */
  utteranceId: string;
  /** Strictly increasing within an epoch. */
  sequence: number;
  /** Sample rate of `pcm`; mono PCM16. */
  rate: number;
  /** Base64 PCM16, at most `CONVERSATION_LIMITS.maxAudioChunkBytes` decoded. */
  pcm: string;
}

/** Client → Server. The client marks the end of one utterance's capture. */
export interface ClientConversationEndpoint {
  type: "conversation_endpoint";
  conversationId: string;
  epoch: number;
  utteranceId: string;
}

/**
 * Client → Server. Semantic commit: the user's reviewed text for one
 * utterance becomes host work. Nothing runs before this frame.
 */
export interface ClientConversationCommit {
  type: "conversation_commit";
  conversationId: string;
  epoch: number;
  utteranceId: string;
  /** Client-minted, unique per conversation; a repeat replays its receipt. */
  requestId: string;
  text: string;
}

/** Client → Server. What the client actually played of one output stream. */
export interface ClientConversationPlayback {
  type: "conversation_playback";
  conversationId: string;
  epoch: number;
  outputId: string;
  playback: ConversationPlayback;
  playedSamples?: { start: number; end: number };
}

/** Client → Server. End the conversation. Submitted host work keeps running. */
export interface ClientConversationStop {
  type: "conversation_stop";
  conversationId: string;
  /** Close this epoch and retain a detached identity for explicit resync. Requires conversationPause. */
  resumable?: boolean;
}

/**
 * Server → Client. A conversation epoch opened. It is followed, before any
 * event of the epoch, by one `conversation_work` per retained receipt and one
 * `conversation_output` per retained output record — `resync` says how many,
 * so a client knows when it holds the whole picture. Nothing is resubmitted,
 * re-executed or re-announced. One frame per record keeps every record whole:
 * a single snapshot frame could outgrow the per-frame cap and be clipped.
 */
/**
 * Why a live service is the one a Start uses (#3616): `change` is the one-time
 * pick on the Start card, `saved` the brain-wide default, `host` the host's
 * `defaultConversationProviderId`, `only` the single registered service, and
 * `none` means a Start must name one. `change` appears only on
 * `conversation_opened`, never in `liveDefault`.
 */
export type LiveProviderSource = "change" | "saved" | "host" | "only" | "none";

/** The live-service default as a new Start resolves it (#3616). Never names a credential. */
export interface LiveDefault {
  /** The saved brain-wide default, kept even when it is no longer registered. */
  saved: string | null;
  /** Whether `saved` names a registered service; false when nothing is saved. */
  savedUsable: boolean;
  /** The service a Start without a pick uses; null means a pick is required, or none exists. */
  effective: string | null;
  source: Exclude<LiveProviderSource, "change">;
}

/**
 * Server → Client (#3616, additive). Sent to every open connection after the
 * saved live-service default changes, with the same fields `server_hello`
 * carries. It never retargets a running conversation. Older clients ignore it.
 */
export interface ServerLiveSettings {
  type: "live_settings";
  liveDefault: LiveDefault;
  conversationProfiles: ConversationProfile[];
}

/** `GET`/`PUT /api/settings/voice` (#3616): the saved live-service default and its revision. */
export interface VoiceLiveSettings {
  /** A registered live service id, or null for nothing saved. */
  defaultProvider: string | null;
  revision: number;
}

/** `PUT /api/settings/voice` body (#3616). `revision` is the one last read. */
export interface VoiceLiveSettingsUpdate {
  defaultProvider: string | null;
  revision: number;
}

export interface ServerConversationOpened {
  /**
   * Actual bounded startup text coverage; no semantic recall guarantee.
   * `includedMessages` (#3699) is how many prior chat and spoken messages the
   * startup context actually carried; completed results and gap markers are
   * not counted. Absent from older hosts.
   */
  historyCoverage?: {
    state: "complete" | "bounded" | "partial" | "unavailable";
    tailOmitted: boolean;
    includedMessages?: number;
  };
  historyGeneration?: number;
  historyOwnerId?: string;
  type: "conversation_opened";
  /** Client start identity, echoed for this opening attempt, including a failed open. */
  requestId?: string;
  /** Independently selected agent profile for a new chat; resumed sessions stay pinned. */
  agentProviderId?: string;
  conversationId: string;
  epoch: number;
  /** Chat session, once known. */
  sessionId?: string;
  providerId: string;
  /** How this conversation's live service was chosen (#3616). Absent from older hosts. */
  providerSource?: Exclude<LiveProviderSource, "none">;
  capabilities: ConversationCapabilities;
  disclosure: ConversationDisclosure;
  limits: ConversationLimits;
  resync: { work: number; outputs: number };
}

/** Server → Client. One retained output record, resent after `conversation_opened`. */
export interface ServerConversationOutput extends ConversationOutputRecord {
  type: "conversation_output";
  conversationId: string;
}

export type ConversationCloseReason =
  | "stopped"
  | "replaced"
  | "disconnected"
  | "provider_closed"
  | "provider_error"
  | "backpressure"
  | "correlation"
  | "refused";

/** Server → Client. A conversation epoch ended. Capture must restart explicitly. */
export interface ServerConversationClosed {
  type: "conversation_closed";
  /** Client start identity, echoed for this opening attempt, including a failed open. */
  requestId?: string;
  conversationId: string;
  epoch: number;
  reason: ConversationCloseReason;
  message?: string;
}

/** Server → Client. Normalized provider evidence for the current epoch. */
export interface ServerConversationEvent {
  /** Exact text observed by the host but not committed; never durable replay. */
  retention?: "unsaved";
  type: "conversation_event";
  conversationId: string;
  epoch: number;
  event: ConversationWireEvent;
}

/** Server → Client. A committed request changed state or delivery. */
export type ServerConversationWork = ConversationWorkReceipt & {
  type: "conversation_work";
};

/**
 * Server → Client. A permission request is pending in the conversation's
 * session. `announce` is true at most once per (session, turn, toolUseId) for
 * the conversation's lifetime, and only when the provider has proven exact
 * permission speech. Never a grant path: voice may refuse, never grant.
 */
export interface ServerConversationPermission {
  type: "conversation_permission";
  conversationId: string;
  epoch: number;
  sessionId: string;
  turnId: string;
  toolUseId: string;
  toolName: string;
  announce: boolean;
}

/**
 * Host outcome of one permission request (additive, #957). Sent only to
 * connections whose `client_hello` declared `capabilities.toolResolution`.
 * `expired` means the turn ended first; `unknown` means the host holds no
 * outcome the reply could have applied to. Sending a denial is not
 * confirmation of one — this frame is.
 */
export type ToolResolutionOutcome = "granted" | "denied" | "expired" | "unknown";

export interface ServerToolResolution extends SessionScoped {
  type: "tool_resolution";
  toolUseId: string;
  outcome: ToolResolutionOutcome;
  /** Channel of the decision that settled it, when one did. */
  channel?: ApprovalChannel;
  reason?: string;
  /** Host cause when `outcome === "expired"` (additive, #4966). Absent on provisional replies. */
  expiryCause?: ToolResolutionExpiryCause;
  /** Host-confirmed network scope when granted on a tainted Network card (additive, #3595). */
  networkScope?: NetworkApprovalScope;
  /** True when settled by a sibling or standing network grant (additive, #3595). */
  grantedByGrant?: boolean;
  /** The host a standing network grant let this connection reach (additive, #6570). */
  host?: string;
  /**
   * A Google read card's allowing answer never left (additive, #5604 item 9):
   * on `granted`, the request that carried it was stopped before it reached
   * Google. The host sends the request's resolution again with it once that
   * is known. `reason` is the host's reason token, never Google's text. A
   * mark is only ever added.
   */
  withheld?: { reason: string };
}

/**
 * One message the host accepted while its session was busy and has not yet
 * handed to the agent (additive, #1002). `id` is host-minted and stable while
 * the entry waits; `requestId` is the sender's `chat_message` correlation id,
 * when it sent one. Attachments are counted, never repeated.
 */
export interface QueuedFollowUpView {
  id: string;
  requestId?: string;
  text: string;
  /** `text` is the head of a longer message; history holds the whole of it. */
  textTruncated?: boolean;
  /** Images the message carries; a photo set counts as a file, not by its frames (#6584). */
  attachmentCount?: number;
  /** Shared files the message carries. */
  fileCount?: number;
  source?: MessageSource;
  /** Host clock when the entry was queued. */
  queuedAt: number;
  /**
   * A few words saying what the message is about (additive, #1004), from the
   * host's label model. Absent until it arrives, which is reported as a
   * change to the queue, or when the host labels nothing: the pill prints
   * the start of `text` instead. Plain text, at most
   * {@link PILL_LABEL_MAX_CHARS} characters.
   */
  label?: string;
  /** How often its text was replaced (additive, #6571); absent means never, version 0. */
  textVersion?: number;
  /**
   * The host takes a new text for it (additive, #6571). Absent on one whose
   * text the host wrote or tied to something else: its own work, a late answer
   * to a question, a retried request, or a live follow-up the backend gave back.
   */
  editable?: true;
}

/**
 * Server → Client (additive, #1002). The session's pending follow-ups, whole
 * and in the order they will run, so a client that reloads or reconnects
 * rebuilds them.
 * Sent only to connections whose `client_hello` declared
 * {@link FOLLOW_UP_QUEUE_CAPABILITY}: after that hello for every session with
 * a non-empty queue, after every `session_resume`, and on every change.
 *
 * `started` names the entry that just became the session's turn, with that
 * turn's id, before any of the turn's own frames. `dropped` names entries that
 * left without running (cancelled, revoked, the session ended), each with the
 * host's reason. `edited` names the entry whose text was just replaced and the
 * edit that did it (additive, #6571), and `moved` the one that was just moved
 * and the move that did it (additive, #6569). None of them repeats in a later
 * frame.
 *
 * `waiting` (additive, #6571) is present while no turn runs because the first
 * follow-up is being edited: the queue goes on once the edit ends, or
 * `remainingMs` after this frame was sent at the latest, unless the edit is
 * kept up.
 */
export interface ServerSessionQueue {
  type: "session_queue";
  sessionId: string;
  followUps: QueuedFollowUpView[];
  started?: QueuedFollowUpView & { turnId: string };
  dropped?: Array<{ id: string; requestId?: string; reason: string }>;
  edited?: { id: string; editId: string };
  moved?: { id: string; moveId: string };
  waiting?: { id: string; remainingMs: number };
}

/**
 * Why the host did not change a pending follow-up (additive, #6568):
 *
 * - `started`: its turn has started, or is being prepared for the agent.
 * - `not_pending`: the caller has no such follow-up waiting. It was dropped or
 *   deleted before, joined a running turn as a live follow-up, never existed,
 *   or waits in a session outside the caller's account, which is answered as
 *   an unknown one is.
 * - `not_editable`: its text is not the reader's to change; see
 *   {@link QueuedFollowUpView.editable} (#6571).
 * - `changed`: its text is newer than the version the request names (#6571).
 * - `empty`: the new text has no words and the message carries nothing else (#6571).
 * - `too_long`: the new text is longer than a message may be (#6571).
 * - `queue_full`: the new text would not fit in the session's queue (#6571).
 * - `anchor_gone`: the follow-up it was to go before has left the queue (#6569).
 * - `unavailable`: a local server refuses the change now; `message` says why (#3136).
 */
export type FollowUpRefusalCode =
  | "started"
  | "not_pending"
  | "not_editable"
  | "changed"
  | "empty"
  | "too_long"
  | "queue_full"
  | "anchor_gone"
  | "unavailable";

/**
 * Server → Client (additive, #6568). The host did not make the change this
 * connection asked for, and the follow-up is as the last `session_queue` said.
 * Sent only to the asking connection. `message` is the host's words for people.
 */
export interface ServerFollowUpRefused {
  type: "follow_up_refused";
  sessionId: string;
  followUpId: string;
  /** What was asked. */
  action: "withdraw" | "hold" | "replace" | "move";
  /** The edit that asked, for `hold` and `replace` (#6571). */
  editId?: string;
  /** The move that asked, for `move` (#6569). */
  moveId?: string;
  code: FollowUpRefusalCode;
  message: string;
}

/**
 * Server → Client (additive, #6571). A pending follow-up's whole text, for the
 * edit that asked for it. A `session_queue` may carry only its head
 * ({@link QueuedFollowUpView.textTruncated}); an edit always starts from this.
 */
export interface ServerFollowUpText {
  type: "follow_up_text";
  sessionId: string;
  followUpId: string;
  editId: string;
  text: string;
  textVersion: number;
}

// ============================================================
// Explicit local chat deletion (additive, #3230)
// ============================================================

/**
 * `server_hello`/`client_hello` capability (additive, #3230). A host that
 * advertises it answers `POST /api/chat-deletions`, and sends `chat_retired`
 * to the deleting owner's connections that declared the same flag. Old
 * clients are refused server-side: a retired chat is absent from every list,
 * read, resume and recovery path whether or not a client understood the frame.
 */
export const CHAT_DELETION_CAPABILITY = "chatDeletion";

/** The local stores one deletion selects. `native` exists only for a backend session. */
export type ChatDeletionStore = "native" | "dialogue" | "tasks" | "projections" | "drafts";
/**
 * One store's cleanup, or the whole operation's: `removed` only when the store
 * confirmed it; the whole operation is `removed` only when every selected store did.
 * `unknown` dominates `partial`, which dominates `pending`.
 */
export type ChatDeletionOutcome = "pending" | "partial" | "unknown" | "removed";
/** What local deletion never removes. Every receipt lists all of them. */
export type ChatDeletionRetained =
  | "independent_content"
  | "effects_and_audit"
  | "provider_copies"
  | "backups"
  | "offline_devices";
/** Why a deletion was refused before anything was retired. */
export type ChatDeletionRefusal = "unauthorized" | "unavailable" | "stale" | "unsupported" | "busy";

/** `POST /api/chat-deletions` body. */
export interface ChatDeletionRequest {
  /** Client-minted idempotency key. Repeating it returns the same operation and retries its unfinished stores. */
  operationId: string;
  /** A backend session, or a host-only history owner never bound to one. */
  target: { sessionId: string } | { historyOwnerId: string };
  /**
   * What the caller reviewed: the chat's backend (null for a host-only
   * history) and its history generation (a dialogue page's `generation`, or 1
   * for a chat with no host-retained dialogue). Any difference refuses as stale.
   */
  expected: { backendId: string | null; generation: number };
}

/**
 * `POST /api/chat-deletions` success, and `GET /api/chat-deletions/:operationId`
 * for a recorded operation: the chat is retired; `status` says how far cleanup got.
 */
export interface ChatDeletionReceipt {
  operationId: string;
  /** The retired chat's terminal history generation. */
  generation: number;
  status: ChatDeletionOutcome;
  stores: Partial<Record<ChatDeletionStore, ChatDeletionOutcome>>;
  retained: ChatDeletionRetained[];
}

/**
 * `GET /api/chat-deletions/:operationId` miss (additive, #3455), answered with
 * 404: nothing is retired under this operation for the caller at the moment of
 * the read. The same bytes answer an unknown operation, another principal's
 * and a refused attempt. A request still in transit may be admitted later, and
 * `chat_retired` then follows as usual.
 */
export interface ChatDeletionNotAdmitted {
  error: "CHAT_DELETION_NOT_ADMITTED";
  reason: "not_admitted";
  message: string;
}

/**
 * Server → Client (additive, #3230). The owner retired this chat. Clear every
 * local projection of it and stop resending, autosaving or retrying for it; a
 * later history response for it is stale. Sent only to the owner's
 * connections that declared {@link CHAT_DELETION_CAPABILITY}.
 */
export interface ServerChatRetired {
  type: "chat_retired";
  sessionId?: string;
  /** Every host history owner and alias the chat had; empty for a native-only chat. */
  historyOwnerIds: string[];
  generation: number;
}

// ============================================================
// File Manager
// ============================================================

export interface FileEntry {
  name: string;
  path: string; // repo-relative, forward-slash
  type: "dir" | "file";
  size?: number;
  mtime?: number;
}

export interface FileTreeResponse {
  path: string;
  entries: FileEntry[];
}

export type FileContentKind = "markdown" | "html" | "text" | "binary";

export interface FileContentResponse {
  path: string;
  kind: FileContentKind;
  size: number;
  mtime: number;
  mime?: string;
  content?: string; // omitted for binary
  /** SHA-256 of the original HTML bytes, before decoding text. */
  htmlSha256?: string;
}

export interface FileResolveResponse {
  path: string;
  ancestors: string[];
  exists: boolean;
  type?: "dir" | "file";
}

/** Limit for previews that load a whole file. Raw transfers have no size limit. */
export const FILE_PREVIEW_LIMIT_BYTES = 26_214_400;

/** Backward-compatible name for the whole-file preview limit. */
export const FILE_SIZE_CAP_BYTES = FILE_PREVIEW_LIMIT_BYTES;

export interface WikilinkMapResponse {
  generatedAt: number;
  count: number;
  /** Lowercase slug -> repo-relative .md path. */
  slugs: Record<string, string>;
}

// ============================================================
// Share intake (system share sheet -> staged for the agent)
// ============================================================

/**
 * Staging root for an incoming share, relative to the brain root. Dot-prefixed
 * on purpose: `.brain-ui/` is gitignored in a brain repo and the file browser's
 * walker hides dot-directories, so a staged share is neither committed by a
 * routine `git add -A` nor listed in the file tree before the agent has decided
 * where it belongs. It is not sealed off: an authenticated request that already
 * knows the id can still read the bytes back through the raw file route, which
 * serves them under a `default-src none` CSP.
 */
export const SHARE_STAGING_DIR = ".brain-ui/inbox";

/** Files accepted in a single share. */
export const SHARE_MAX_FILES = 10;

/**
 * Per-file cap. Uses its own limit because staging is a
 * one-off streamed write, not a payload the viewer has to hold in memory.
 */
export const SHARE_MAX_FILE_BYTES = 25_000_000;

/** Validated track input cap, matching the shared geo parser. */
export const TRACK_MAX_FILE_BYTES = 20 * 1024 * 1024;

/** Cap across every file in one share. */
export const SHARE_MAX_TOTAL_BYTES = 50_000_000;

/** Cap for each of the title/text/url fields, in UTF-8 bytes. */
export const SHARE_MAX_TEXT_BYTES = 200_000;

/**
 * How many staged shares may sit in the inbox at once.
 *
 * The per-file and per-share caps bound one upload; nothing bounds the sum, and
 * filling the volume the brain repo lives on breaks git, the search index and
 * the session store — a far wider blast radius than the inbox itself.
 */
export const SHARE_MAX_STAGED = 50;

/**
 * How many intakes may be staged at once. Each one holds its whole payload in
 * memory while the multipart parser runs, so unbounded concurrency multiplies
 * the per-share cap by however many clients ask at the same time.
 */
export const SHARE_MAX_CONCURRENT_INTAKE = 3;

/**
 * Shared text at or below this length is inlined into the chat prompt; longer
 * text stays in meta.json and the agent reads it from there.
 */
export const SHARE_MAX_INLINE_TEXT = 2_000;

/** How long a staged share survives on the server before it is pruned (7 days). */
export const SHARE_STAGING_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a share stashed in the BROWSER survives before it is dropped.
 *
 * Same 7 days as the server side, deliberately. A stash is normally a hand-off
 * of a few seconds, which argues for something much shorter — but a share made
 * offline waits in the stash for as long as the device stays offline, and a
 * stash that expires first turns "queued rather than lost" into a lie.
 */
export const SHARE_STASH_TTL_MS = SHARE_STAGING_TTL_MS;

/** Unit-bearing shared measurements, without the potentially large display geometry. */
export type TrackFileSummary = Omit<TrackSummary, "geometry"> & {
  waypointCount: number;
  waypointOmitted: number;
};

export interface TrackFileView extends ImportedTrack {
  file: SharedFileMeta;
}

export interface ChatFileAttachment {
  kind: "file";
  path: string;
}

// ============================================================
// Composer file attachments (additive; #3153, docs/plans/chat-attachments.md)
// ============================================================

/**
 * `server_hello` capability: the host stores composer originals through
 * `POST /api/drafts/:draftId/files` and accepts `{ kind: "attachment" }`
 * references on `chat_message.files`.
 */
export const COMPOSER_FILES_CAPABILITY = "composerFiles";

/** Brain-relative directory composer originals are kept in. */
export const ATTACHMENT_DIR = ".brain-ui/attachments";
/** Most attachments in one draft or message, images included. */
export const ATTACHMENT_MAX_FILES = 10;
/** Most original bytes of one attachment. */
export const ATTACHMENT_MAX_FILE_BYTES = 25_000_000;
/** Most original bytes of one draft's or message's attachments together. */
export const ATTACHMENT_MAX_TOTAL_BYTES = 50_000_000;
/** The host attachment pool's default size, set by `BRAIN_UI_ATTACHMENT_POOL_BYTES`. */
export const ATTACHMENT_POOL_DEFAULT_BYTES = 1_073_741_824;
/** An upload no save or message ever bound is removed this long after upload. */
export const ATTACHMENT_UNBOUND_TTL_MS = 60 * 60 * 1000;
/** A formerly referenced original is removed this long after its last reference went. */
export const ATTACHMENT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** A chat message's reference to a stored composer original. */
export interface ChatAttachmentReference {
  kind: "attachment";
  fileId: string;
}

/**
 * What detection found in the stored bytes; names and MIME types are hints only.
 * A client parses any lowercase token here and in `AttachmentReader`, so a value
 * a newer host adds reaches it unchanged (#5708); it shows one it does not know
 * as a plain file.
 */
export type AttachmentKind =
  | "pdf"
  | "text"
  | "track"
  | "image"
  /** A Word (.docx) document (#5702): a ZIP whose directory names its parts. Any other ZIP is `archive`. */
  | "document"
  | "archive"
  /** Many photos taken one after another, stored as one attachment (#6581). `photoSet` describes it. */
  | "photo-set"
  | "binary";
/** Which reader applies. `none` means the agent has the file but no reader here. `docx` since #5702. */
export type AttachmentReader = "pdf" | "text" | "track" | "image" | "docx" | "none";

/** `201` of `POST /api/drafts/:draftId/files`, and each entry of `Draft.files`. Stored is not read. */
export interface AttachmentFile {
  /** Server-minted UUID. */
  fileId: string;
  /** Stored, sanitized name. */
  name: string;
  /** Bounded display hint, as `SharedFileMeta.incomingName`. */
  incomingName?: string;
  /** Brain-relative: `.brain-ui/attachments/<fileId>/<name>`. A photo set's is its directory, without a name. */
  path: string;
  /** From detection; the client's hint only when `kind` is `text` or `binary`. */
  mediaType: string;
  /**
   * The stored size, from 1 to `ATTACHMENT_MAX_FILE_BYTES`. A photo set can be larger or empty: this field is then
   * the nearest value in that range, which clients before #6581 require, and `photoSet.bytes` is its size.
   */
  bytes: number;
  /** Digest of the stored bytes; of its photos' and sheets' numbers and digests for a photo set. */
  sha256: string;
  kind: AttachmentKind;
  reader: AttachmentReader;
  /** A name or MIME hint said track, and the bytes did not parse as one. Grants nothing. */
  trackRejected?: true;
  /** Exactly the existing track metadata, when `kind` is `track`. */
  track?: SharedFileMeta;
  /** What the set holds, when `kind` is `photo-set` (additive; #6581). */
  photoSet?: PhotoSetSummary;
}

// ============================================================
// Photo sets (additive; #6581, docs/decisions/photo-capture.md)
// ============================================================

/**
 * `server_hello` capability: the host stores a photo set through
 * `POST /api/drafts/:draftId/photo-set` and the `/api/attachments/:setId`
 * routes under it. `attachmentLimits.maxPhotoSetBytes` is then present.
 */
export const PHOTO_SETS_CAPABILITY = "photoSets";
/** Most bytes one photo set stores. Separate from `ATTACHMENT_MAX_TOTAL_BYTES`. */
export const PHOTO_SET_MAX_BYTES = 150_000_000;
/** The highest photo number a set can use. */
export const PHOTO_SET_MAX_NUMBER = 9_999;
/** A set of up to this many photos goes inline photo by photo; a larger one as contact sheets (#6584). */
export const PHOTO_SET_INLINE_PHOTOS = MAX_IMAGES_PER_MESSAGE;
/** Most bytes of one contact sheet, so as many as one message takes also fit its total. */
export const PHOTO_SHEET_MAX_BYTES = MAX_TOTAL_IMAGE_BYTES / MAX_IMAGES_PER_MESSAGE;
/** Longest side of a contact sheet in pixels. */
export const PHOTO_SHEET_MAX_EDGE = DOWNSCALE_MAX_EDGE;

/** Photos are added and deleted only while a set is `open`; only a `finished` set is sent. */
export type PhotoSetState = "open" | "finished";

/** `AttachmentFile.photoSet`: what the set holds now. */
export interface PhotoSetSummary {
  state: PhotoSetState;
  /** Photos stored now; deleted ones are not counted. */
  count: number;
  /** Bytes of those photos and of the contact sheets together. */
  bytes: number;
  /** The highest number ever used, deleted photos included; 0 before the first. */
  lastNumber: number;
  /**
   * The contact sheets stored now (additive; #6584); absent when there are none.
   * Those of a finished set are numbered from 1 and show every photo, in number
   * order, `photosPerSheet` on each but the last.
   */
  sheets?: { count: number; photosPerSheet: number };
  /**
   * Only on a set as a message sent it: the numbers up to `lastNumber` without a
   * photo, as the agent was told them ("3, 7-9"; "none").
   */
  missing?: string;
  /**
   * Only on a set as a message sent it: which of its photos and contact sheets
   * went with the message as image frames. Those frames are not pictures of
   * their own; `SessionHistoryMessage.attachmentCount` counts them.
   */
  inline?: { photos: number[]; sheets: number[] };
}

/** One stored photo of a set. */
export interface PhotoSetPhoto {
  /** Its place in capture order, chosen by the client. Never given to another photo of the set. */
  number: number;
  /** `photo-007.jpg`, inside the set's directory. */
  name: string;
  bytes: number;
  sha256: string;
  /** Pixels as displayed, read from the JPEG and its EXIF orientation. */
  width: number;
  height: number;
  /** When the client says it was taken, in milliseconds since epoch; null when it did not say. */
  capturedAt: number | null;
}

/** One contact sheet of a set (additive; #6584): a picture of many photos, each with its number. */
export interface PhotoSetSheet {
  number: number;
  /** `sheet-001.jpg`, inside the set's directory. */
  name: string;
  bytes: number;
  sha256: string;
  width: number;
  height: number;
  /** Numbers of the photos it shows, in order. */
  photos: number[];
}

/** Room for more photos, and the limit reached first. */
export interface PhotoSetSpace {
  bytes: number;
  /** `photoSet`: this set's own limit. `total`: the host's draft storage. `pool`: the host's attachment pool. */
  bound: "photoSet" | "total" | "pool";
}

/** What every photo-set route that changes a set answers. */
export interface PhotoSetResponse {
  /** The set as `Draft.files` lists it. */
  file: AttachmentFile;
  /**
   * The live draft that lists the set and its revision now. Null before the
   * first photo, and once no live draft lists it. Storing the first photo and
   * reopening each move the draft exactly one revision on; adding, deleting
   * and finishing leave the revision as it is.
   */
  draft: DraftRef | null;
  /** Null unless the set takes photos now. */
  space: PhotoSetSpace | null;
}

/** Body of `POST /api/drafts/:draftId/photo-set`. */
export interface PhotoSetCreateRequest {
  /** The session a draft the first photo creates belongs to, or null. A stored draft keeps its own. */
  sessionId: string | null;
}

/** `PUT /api/attachments/:setId/photos/:number`: 201 stored now, 200 stored before under the same key. */
export interface PhotoSetPhotoResponse extends PhotoSetResponse {
  photo: PhotoSetPhoto;
}

/** `PUT /api/attachments/:setId/sheets/:number` (#6584): 201, in place of what it replaces. */
export interface PhotoSetSheetResponse extends PhotoSetResponse {
  sheet: PhotoSetSheet;
}

/** `GET /api/attachments/:setId/photos`. */
export interface PhotoSetPhotosResponse extends PhotoSetResponse {
  /** Stored photos in number order. */
  photos: PhotoSetPhoto[];
  /** Numbers of deleted photos, in order. A number up to `lastNumber` in neither list was never stored. */
  deleted: number[];
  /** Stored contact sheets in number order (#6584). While a set is open they need not show every photo. */
  sheets: PhotoSetSheet[];
}

/** Why a set takes no change. */
export type PhotoSetClosedReason =
  /** It was finished; reopen it first. */
  | "finished"
  /** A waiting, returned or unconfirmed message holds it. */
  | "held"
  /** A message sent it. It never changes again. */
  | "sent"
  /** Its draft no longer lists it. */
  | "removed";

/** Machine codes only the photo-set routes and a draft save use. */
export type PhotoSetErrorCode =
  | "PHOTO_SET_FULL"
  | "PHOTO_SET_CLOSED"
  | "PHOTO_SET_EMPTY"
  | "PHOTO_SET_OPEN"
  | "PHOTO_NUMBER_TAKEN"
  | "PHOTO_DELETED"
  | "PHOTO_NOT_FOUND"
  | "PHOTO_SHEET_STALE"
  | "PHOTO_SHEET_NOT_FOUND";

/** A photo-set refusal. Nothing was changed. The routes also answer `AttachmentErrorResponse` and `DraftErrorResponse`. */
export type PhotoSetErrorResponse =
  /** 413: this photo would take the set over `limit`. */
  | { error: "PHOTO_SET_FULL"; message: string; limit: number; bound: "photoSet" }
  /** 409 */
  | { error: "PHOTO_SET_CLOSED"; message: string; reason: PhotoSetClosedReason }
  /** 409: a set without photos is not finished. */
  | { error: "PHOTO_SET_EMPTY"; message: string }
  /** 409, from a draft save: a snapshot takes only a finished set. */
  | { error: "PHOTO_SET_OPEN"; message: string }
  /** 409: another photo has or had this number. The next free one is `lastNumber + 1`. */
  | { error: "PHOTO_NUMBER_TAKEN"; message: string; lastNumber: number }
  /** 410: this upload was stored and then deleted. */
  | { error: "PHOTO_DELETED"; message: string; number: number }
  /** 404 */
  | { error: "PHOTO_NOT_FOUND"; message: string; number: number }
  /** 409: the contact sheet shows a photo the set doesn't have (#6584). */
  | { error: "PHOTO_SHEET_STALE"; message: string; number: number }
  /** 404 (#6584) */
  | { error: "PHOTO_SHEET_NOT_FOUND"; message: string; number: number };

/**
 * `server_hello`/`client_hello` capability (additive, #3589): the host
 * answers `GET /api/sessions/:id/attachment-reads` and sends
 * `attachment_read` frames, only to connections that declared the flag.
 * Without it a client shows no read state for a sent original.
 */
export const ATTACHMENT_READS_CAPABILITY = "attachmentReads";

/**
 * `client_hello` capability (#3975): this client opens the markup editor for a
 * `markup_request` and uploads the layer. A host asks only when a connected
 * client declares it, and refuses `request_image_markup` otherwise.
 */
export const IMAGE_MARKUP_CAPABILITY = "imageMarkup";

/**
 * `client_hello` capability (#5703): this client shows the secret capture
 * card for a `secret_request` and posts the owner's value to the host's
 * secret request route. A host asks only when a connected client of the
 * turn's principal declares it, and `request_secret` refuses otherwise.
 */
export const SECRET_CAPTURE_CAPABILITY = "secretCapture";

/**
 * One recorded `read_attachment` call of a session (#3589): what the agent
 * read of one original, never the text. UI evidence only; it never reaches a
 * provider.
 */
export interface AttachmentReadEntry {
  fileId: string;
  /** The turn whose agent made the call. */
  turnId: string;
  /** `refused` calls reached no original and are not recorded. */
  outcome: Exclude<import("./tool-contracts/attachment.js").AttachmentReadOutcome, "refused">;
  /** The pages or byte range the result covered, or null when nothing was read. */
  scope: NonNullable<import("./tool-contracts/attachment.js").AttachmentReadResult["scope"]> | null;
  /** Host milliseconds since epoch when it was recorded. */
  at: number;
}

/** `GET /api/sessions/:id/attachment-reads` (additive, #3589). */
export interface SessionAttachmentReadsResponse {
  sessionId: string;
  /** Reads of the originals this session's messages name, oldest first. */
  reads: AttachmentReadEntry[];
}

/**
 * Server → Client (additive, #3589). A turn of `sessionId` just recorded one
 * read. Sent only to connections that declared
 * {@link ATTACHMENT_READS_CAPABILITY}; never part of a transcript.
 */
export interface ServerAttachmentRead {
  type: "attachment_read";
  sessionId: string;
  read: AttachmentReadEntry;
}

/** `server_hello.attachmentLimits`. */
export interface AttachmentLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  /** The host attachment pool, in bytes. */
  poolBytes: number;
  /** Most bytes of one photo set (additive; #6581). Present exactly when `capabilities.photoSets` is true. */
  maxPhotoSetBytes?: number;
}

/** Machine codes of the composer-file routes' failures. */
export type AttachmentErrorCode =
  | "ATTACHMENT_TOO_LARGE"
  | "ATTACHMENT_CAPACITY"
  | "ATTACHMENT_INVALID"
  | "ATTACHMENT_KEY_REUSED"
  | "ATTACHMENT_NOT_FOUND"
  | "ATTACHMENT_NO_PREVIEW";

/** A composer-file route's failure body. Nothing was stored. */
export type AttachmentErrorResponse =
  | {
      error: "ATTACHMENT_TOO_LARGE";
      message: string;
      limit: number;
      bound: "file" | "draftFiles" | "draftCount";
    }
  | { error: "ATTACHMENT_CAPACITY"; message: string; limit: number; bound: "pool" | "drafts" }
  | { error: "ATTACHMENT_INVALID"; message: string }
  | { error: "ATTACHMENT_KEY_REUSED"; message: string }
  | { error: "ATTACHMENT_NOT_FOUND"; message: string }
  /** No picture can be made of this original; asking again answers the same (#3986). */
  | { error: "ATTACHMENT_NO_PREVIEW"; message: string };

export interface SharedFileMeta {
  /** Bounded, visible incoming display name; separate from the sanitized stored name. */
  incomingName?: string;
  /** SHA-256 of a validated original; exact retries refuse changed files. */
  sha256?: string;
  /** Format established from validated contents, never from a name or MIME claim. */
  detected?: TrackFormat;
  summary?: TrackFileSummary;
  /** File name as stored, after sanitizing whatever the sharing app supplied. */
  name: string;
  /** Repo-relative path, e.g. `.brain-ui/inbox/<id>/photo.jpg`. */
  path: string;
  mediaType: string;
  bytes: number;
}

/** Answer to POST /api/share: where the payload was staged. */
export interface ShareIntakeResult {
  /** Authenticated recovery of an already bound filing; open it without resending. */
  filingSessionId?: string;
  /** Server-minted. The client never supplies a path component. */
  id: string;
  /** Repo-relative staging directory. */
  dir: string;
  receivedAt: number;
  title?: string;
  text?: string;
  url?: string;
  files: SharedFileMeta[];
  /**
   * Names the server could not write (a full disk, a filesystem that refused
   * the name). Recorded rather than fatal: one unwritable file must not throw
   * away the rest of the share, and the agent should know something is missing.
   */
  skipped?: string[];
}

/** `meta.json`, written next to the staged files for the agent to read. */
export interface ShareStagingManifest extends ShareIntakeResult {
  source: "web-share-target";
}

// ============================================================
// Ask User (clarifying-question bridge)
// ============================================================

export interface AskUserOption {
  label: string;
  description: string;
  preview?: string;
}

export interface AskUserQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: AskUserOption[];
}

export interface AskUserAnnotation {
  preview?: string;
  notes?: string;
}

/**
 * Server → Client. The agent wants to ask the user 1-4 questions.
 * The client must reply with ClientAskUserResponse using the same requestId.
 */
export interface ServerAskUserRequest extends SessionScoped, AskAwaiting {
  type: "ask_user_request";
  requestId: string;
  questions: AskUserQuestion[];
}

/**
 * On a re-sent ask request (additive, #5691): the question deferred its
 * answer. Its turn ended or is ending, and the card stays answerable as
 * "awaiting your answer": an answer sent to it starts the session's next
 * turn. Absent on a question still waiting inside its turn.
 */
export interface AskAwaiting {
  awaiting?: true;
}

/**
 * Client → Server. User's answers to a previous ask_user_request.
 *
 * `answers` is keyed by the question text. For single-select, the value is
 * the selected option's `label` (or the user's free-text input when "Other"
 * was selected). For multiSelect, it's a comma-separated string of labels.
 * The shape is backend-neutral; backends translate it into whatever their
 * agent's ask-user tool expects.
 */
export interface ClientAskUserResponse extends AskAnswerBinding {
  type: "ask_user_response";
  requestId: string;
  answers: Record<string, string>;
  annotations?: Record<string, AskUserAnnotation>;
  /** Echo of the request's turnId (rev 2, additive) for host-side correlation. */
  turnId?: string;
}

/**
 * Delivery fields on all four ask answers (rev 5, #910).
 *
 * `submissionId` names ONE explicitly submitted answer. The client mints it
 * when the user submits and reuses it for every retry of that same answer, so
 * the host can settle the request at most once and repeat its receipt. A host
 * advertising `askReceipts` refuses an answer without it
 * ({@link ASK_ANSWER_UPDATE_REQUIRED}). Optional in the type only so the
 * schema can still parse an older client's frame and refuse it with that
 * error instead of a parse error.
 */
export interface AskAnswerBinding {
  /** 1–128 characters, client-minted, unique per submitted answer. */
  submissionId?: string;
  /** The session the client bound the answer to. A different session is refused. */
  sessionId?: string;
}

/** Client → Server. Where does this submitted answer stand? Settles nothing. */
export interface ClientAskAnswerStatus {
  type: "ask_answer_status";
  requestId: string;
  submissionId: string;
  sessionId?: string;
}

/**
 * Server → Client. The host's authoritative word on one submitted ask answer,
 * sent to the socket that asked: in reply to an answer frame, or to
 * `ask_answer_status`.
 *
 * - `accepted` — this `submissionId` settled the request. Repeating the same
 *   submission repeats this receipt and settles nothing again.
 * - `pending` — status replies only: the request is still waiting and has not
 *   received this submission. `sessionId`/`turnId` name its binding, so the
 *   client can send (or resend) the answer.
 * - `closed` — the request will not take this answer. `reason` says why:
 *   `ended` (the turn ended, failed, timed out or was cancelled), `cancelled`
 *   (the question was dismissed), `answered_elsewhere` (another submission
 *   settled it), `not_recognized` (the host does not know the request, or the
 *   receipt belongs to another principal), `refused` (the answer's turn,
 *   session or kind does not match the request).
 *
 * A receipt is about delivery to the host, not about what the agent does with
 * the answer. A host restart forgets receipts: afterwards every request is
 * `not_recognized`.
 */
export interface ServerAskAnswerReceipt extends SessionScoped {
  type: "ask_answer_receipt";
  requestId: string;
  submissionId: string;
  state: "accepted" | "pending" | "closed";
  reason?: "ended" | "cancelled" | "answered_elsewhere" | "not_recognized" | "refused";
}

/**
 * Client → Server. An application-level liveness probe (rev 5). Browser
 * WebSocket ping/pong frames are not exposed to scripts, so a client that
 * suspects a half-open socket asks the host directly. Only send it to a host
 * advertising `liveness`.
 */
export interface ClientPing {
  type: "ping";
  /** 1–128 characters; the `pong` echoes it. */
  probeId: string;
}

/** Server → Client. The reply to `ping`, sent immediately to the same socket. */
export interface ServerPong {
  type: "pong";
  probeId: string;
}

/**
 * Client → Server. User dismissed the ask-user prompt; the agent gets an error.
 * Cancels `ask_user_list_request`, `ask_user_rank_request` and `ask_user_form_request` too: ids are unique across all
 * kinds, so one dismissal frame serves any card.
 */
export interface ClientAskUserCancel {
  type: "ask_user_cancel";
  requestId: string;
  reason?: string;
  /** Echo of the request's turnId (rev 2, additive) for host-side correlation. */
  turnId?: string;
}

// ============================================================
// Ask User List (one scale over many items — ask_user_list bridge)
// ============================================================

/** One option of the scale every item of an `ask_user_list` is placed on. */
export interface AskUserListOption {
  label: string;
  description?: string;
}

/** One item to place on the scale. `id` is the key its answer comes back under. */
export interface AskUserListItem {
  id: string;
  label: string;
  /** A one-line gloss: a year, a size, why it is on the list. */
  detail?: string;
  /** An http(s) URL for the item. The host shown is the client's, never the agent's. */
  link?: string;
}

/** What an `ask_user_list` asks, with its defaults applied. */
export interface AskUserListSpec {
  prompt: string;
  scale: AskUserListOption[];
  items: AskUserListItem[];
  /** Submit may leave items unanswered. */
  allowSkip: boolean;
  /** Each item may carry a short free-text note. */
  notes: boolean;
}

/**
 * Server → Client. The agent wants one scale applied to a list of items,
 * answered in one card. Reply with ClientAskUserListResponse (or
 * ClientAskUserCancel to dismiss) using the same requestId.
 */
export interface ServerAskUserListRequest extends SessionScoped, AskUserListSpec, AskAwaiting {
  type: "ask_user_list_request";
  requestId: string;
}

/**
 * Client → Server. The answers to an `ask_user_list_request`.
 *
 * `answers` is keyed by item **id** and each value is a scale option's
 * `label`. A skipped item is ABSENT from `answers`, never an empty string.
 * `notes` is keyed by item id too and is separate from `answers`, so a note on
 * a skipped item still reaches the agent while the item stays skipped.
 */
export interface ClientAskUserListResponse extends AskAnswerBinding {
  type: "ask_user_list_response";
  requestId: string;
  answers: Record<string, string>;
  notes?: Record<string, string>;
  /** Echo of the request's turnId for host-side correlation. */
  turnId?: string;
}

// ============================================================
// Ask User Rank (one complete id order — ask_user_rank bridge)
// ============================================================

export type AskUserRankItem = AskUserListItem;
export interface AskUserRankSpec {
  prompt: string;
  items: AskUserRankItem[];
  /** Only the first N matter; the response still includes every id. */
  cutoff?: number;
}
/** Reply with ClientAskUserRankResponse, or dismiss with ClientAskUserCancel. */
export interface ServerAskUserRankRequest extends SessionScoped, AskUserRankSpec, AskAwaiting {
  type: "ask_user_rank_request";
  requestId: string;
}
/** A complete permutation of the request's ids; the host verifies equality. */
export interface ClientAskUserRankResponse extends AskAnswerBinding {
  type: "ask_user_rank_response";
  requestId: string;
  order: string[];
  unchanged: boolean;
  turnId?: string;
}

// ============================================================
// Geolocation (get_current_location bridge)
// ============================================================

/**
 * A browser Geolocation fix. Mirrors GeolocationCoordinates, minus the
 * non-serializable bits. Fields beyond lat/long/accuracy are often null on
 * devices without the relevant sensors.
 */
export interface GeoCoords {
  latitude: number;
  longitude: number;
  /** Accuracy of latitude/longitude in metres (68% confidence). */
  accuracy: number;
  altitude?: number | null;
  altitudeAccuracy?: number | null;
  heading?: number | null;
  speed?: number | null;
}

/** Hints forwarded to `navigator.geolocation.getCurrentPosition`. */
export interface GeoRequestOptions {
  enableHighAccuracy?: boolean;
  timeoutMs?: number;
  maximumAgeMs?: number;
}

/**
 * Server → Client. The agent requested the device location; the browser must
 * read `navigator.geolocation` and reply with a ClientLocationResponse (or a
 * ClientLocationError) carrying the same requestId.
 */
export interface ServerLocationRequest extends SessionScoped {
  type: "location_request";
  requestId: string;
  options?: GeoRequestOptions;
}

/** Client → Server. A successful geolocation fix for a location_request. */
export interface ClientLocationResponse {
  type: "location_response";
  requestId: string;
  coords: GeoCoords;
  /** Epoch millis when the fix was taken (GeolocationPosition.timestamp). */
  timestamp: number;
  /** Echo of the request's turnId (rev 2, additive) for host-side correlation. */
  turnId?: string;
}

/**
 * Client → Server. Geolocation failed. `code` mirrors GeolocationPositionError
 * (1 = permission denied, 2 = position unavailable, 3 = timeout); 0 means the
 * API is missing or some other client-side failure.
 */
export interface ClientLocationError {
  type: "location_error";
  requestId: string;
  code: number;
  message: string;
  /** Echo of the request's turnId (rev 2, additive) for host-side correlation. */
  turnId?: string;
}

/**
 * Server → Client. The agent needs a mask painted over an image before it can
 * edit part of it. The browser opens an editor on `imagePath`, and replies with
 * a ClientMaskResponse (or a ClientMaskError) carrying the same requestId.
 *
 * Same shape as the location bridge, and for the same reason: the information
 * only exists on the client. A mask is a human pointing at a region, and there
 * is no server-side substitute for that.
 */
export interface ServerMaskRequest extends SessionScoped {
  type: "mask_request";
  requestId: string;
  /** Repo-relative path of the image to paint over. */
  imagePath: string;
  /** What the agent intends to change, shown to the user as guidance. */
  instruction?: string;
}

/**
 * Client → Server. The painted mask as a base64 PNG, matching the source
 * image's dimensions, where **fully transparent pixels mark the editable
 * region** — the convention OpenAI's edit endpoint expects, so the bytes can
 * be passed through unmodified.
 */
export interface ClientMaskResponse {
  type: "mask_response";
  requestId: string;
  /** base64-encoded PNG, no data: prefix. */
  maskPng: string;
  turnId?: string;
}

/** Client → Server. The user closed the editor, or it could not run. */
export interface ClientMaskError {
  type: "mask_error";
  requestId: string;
  /** `cancelled` = the user declined; `failed` = the editor could not produce a mask. */
  code: "cancelled" | "failed";
  message: string;
  turnId?: string;
}

/**
 * Server → Client (#3975). The agent asked the user to mark up an image. The
 * browser opens the markup editor on `imagePath` at the source's displayed
 * size, which the server read from the image's own header after EXIF
 * orientation, and the layer is exported at exactly that size.
 *
 * The answer does not travel over the socket: a layer may be up to 50 MiB,
 * far beyond `MAX_CLIENT_FRAME_BYTES`. The browser uploads it to `uploadPath`
 * (`POST`, relative to the API base) with this frame's `turnId`, and declines
 * with a `ClientMarkupError` carrying the same `requestId`.
 */
export interface ServerMarkupRequest extends SessionScoped {
  type: "markup_request";
  requestId: string;
  /** Repo-relative path of the image to mark up. */
  imagePath: string;
  /** What the agent asks the user to mark, shown as "Agent asks:". */
  instruction?: string;
  /** The source's displayed size, which the layer must match. */
  width: number;
  height: number;
  /** The most layer bytes the upload accepts: 52,428,800. */
  maxBytes: number;
  /** Where the layer is uploaded, relative to the API base: `/markup/<requestId>`. */
  uploadPath: string;
  /**
   * Where the editor reads the source, relative to the API base:
   * `/markup/<requestId>/source`, with the frame's `turnId`. Served only while
   * the request is open and the source still has the hash the server bound.
   */
  sourcePath: string;
}

/**
 * Server → Client (#5703). The agent called `request_secret`: show the masked
 * capture card. Only the turn's principal's connections that declared
 * {@link SECRET_CAPTURE_CAPABILITY} receive it.
 *
 * The value never travels on the socket. The browser posts it as
 * `{ "value": "..." }` to `submitPath` (`POST`, relative to the API base, with
 * this frame's `turnId` as a query parameter) and declines with a `POST` to
 * `declinePath`. Only the host's human owner may store; the host composes the
 * tool's result itself. The host sends `secret_request_closed` once the
 * request is answered, declined or withdrawn, to every connection it sent
 * the card to.
 */
export interface ServerSecretRequest extends SessionScoped {
  type: "secret_request";
  requestId: string;
  /** The secret's name, `^[A-Z][A-Z0-9_]{0,63}$`. */
  name: string;
  /** One line from the agent: what the secret is for. Untrusted text. */
  purpose: string;
  /** The exact `https:` origins the secret will be bound to. */
  origins: string[];
  /** The header the host will place it in (`bearer`, `token`, `x-api-key`, ...). */
  placement: string;
  /**
   * The binding of a secret the host already holds under this name, which
   * storing replaces; null when there is none or the store could not say.
   * Never a value.
   */
  existing: { origins: string[]; placement: string; updatedAt: string } | null;
  /** Relative to the API base: `/secret-requests/<requestId>`. */
  submitPath: string;
  /** Relative to the API base: `/secret-requests/<requestId>/decline`. */
  declinePath: string;
}

/**
 * Server → Client (#5703). The secret request is over: the owner stored a
 * value (`stored`), declined it (`declined`), or the host withdrew it
 * because the turn ended or no client could answer (`withdrawn`). The card
 * closes; it carries no value.
 */
export interface ServerSecretRequestClosed extends SessionScoped {
  type: "secret_request_closed";
  requestId: string;
  outcome: "stored" | "declined" | "withdrawn";
}

/** Client → Server (#3975). The user closed the markup editor, or it could not run. */
export interface ClientMarkupError {
  type: "markup_error";
  requestId: string;
  /** `cancelled` = the user closed the editor; `failed` = the editor could not produce a layer. */
  code: "cancelled" | "failed";
  message: string;
  turnId?: string;
}

// ============================================================
// Graph (HTTP: /api/graph/*)
//
// REST payloads for the knowledge-graph view. The graph itself is derived from
// the wiki-link structure of the brain repo and precomputed into brain.db by
// the `brain` CLI; the server only reads it. Node ids are `documents.id`, which
// makes edges cheap (two integers) and lets clients index nodes by id.
//
// Availability is not guaranteed: a repo indexed by an older CLI has no graph
// tables, and a fresh v8 db has them but empty. Clients read GraphMetaResponse
// first and degrade per `reason`. The neighborhood endpoint is the exception —
// it runs off the raw `links` table and works against any indexed repo.
// ============================================================

/**
 * One node of a graph response. Analytical fields are present only when the
 * mode (and the precomputed tables) supply them, so a neighborhood over an
 * un-precomputed repo still yields usable nodes with degrees of 0.
 */
export interface GraphNodePayload {
  /** `documents.id`. The synthesized root of a virtual-root discovery uses 0. */
  id: number;
  path: string;
  title: string;
  type: string;
  inDegree: number;
  outDegree: number;
  /** Louvain community id; absent until the graph has been computed. */
  community?: number;
  pagerank?: number;
  /** Precomputed cluster-layout coordinates — clusters mode only. */
  x?: number;
  y?: number;
  /** Hops from the root (discovery) or the center (neighborhood). */
  distance?: number;
  /** True for the synthesized root node standing in for an unindexed entry file. */
  virtual?: boolean;
}

/** A directed wiki link between two nodes, by `documents.id`. */
export interface GraphEdgePayload {
  source: number;
  target: number;
}

/** A wiki link whose target resolved to no document — a maintenance finding. */
export interface GraphBrokenLink {
  sourcePath: string;
  /** The unresolved link text, as written in the source note. */
  target: string;
}

export interface GraphCommunityPayload {
  community: number;
  size: number;
  label: string | null;
  topTerms: string[];
}

/**
 * Response of GET /graph/meta — whether a graph is available, how fresh it is,
 * and the legend/root data every mode needs before it fetches a subgraph.
 */
export interface GraphMetaResponse {
  available: boolean;
  /**
   * Why the graph is unavailable. "schema" = the repo was indexed by a CLI
   * older than schema v8; "not_computed" = the tables exist but no index run
   * has filled them yet.
   */
  reason?: "schema" | "not_computed";
  schemaVersion: number;
  computedAt: string | null;
  /** The graph predates the newest index run — recompute to refresh it. */
  stale: boolean;
  nodeCount: number;
  edgeCount: number;
  communities: GraphCommunityPayload[];
  defaultRoot: { path: string; virtual: boolean } | null;
  /** The corpus exceeded the layout cap, so clusters carry no x/y. */
  layoutSkipped?: boolean;
}

/** Shared response of the clusters / neighborhood / discovery endpoints. */
export interface GraphSubgraphResponse {
  nodes: GraphNodePayload[];
  edges: GraphEdgePayload[];
  /** A server cap dropped the lowest-ranked nodes or edges from this response. */
  truncated: boolean;
  /**
   * Notes reachable from the root, counted over the WHOLE graph — discovery
   * only. This is deliberately not derivable from `nodes`, which holds just the
   * scene: a depth-limited or truncated response shows fewer notes than the
   * root actually reaches, and a virtual root contributes a node that is no
   * document. Both counts cover documents only, and are omitted when no root
   * was resolved (nothing to be reachable from).
   */
  reachableCount?: number;
  /** Notes the root reaches by no path at all — discovery only. */
  unreachableCount?: number;
}

export interface GraphMaintenanceResponse {
  /** Markdown notes with no links in or out. */
  orphans: GraphNodePayload[];
  /** Notes not reachable from the graph root. */
  unreachable: GraphNodePayload[];
  brokenLinks: GraphBrokenLink[];
  /** Notes untouched for longer than `staleDays`, oldest first. */
  stale: (GraphNodePayload & { updated: string })[];
  staleDays: number;
}

// ============================================================
// Render endpoint (POST /api/render)
// ============================================================

export type RenderContentType = "markdown" | "html";
export type RenderFormat = "png" | "pdf";

export interface RenderRequest {
  /** Markdown source or full HTML body. */
  content: string;
  contentType: RenderContentType;
  format: RenderFormat;
  /** Optional title — shown in PDF metadata, used for accessibility. */
  title?: string;
}

// ============================================================
// Activity stream (rev 3, additive)
// ============================================================
//
// The live face of the server's activity record: spans (turn / tool /
// subagent / cron) forming a tree per run, streamed snapshot-then-delta.
// View-scoped by subscription — a server never sends activity frames to a
// connection that has not subscribed, and `server_hello` advertises
// `capabilities.activity` so clients know whether subscribing is worthwhile.
//
// Ordering contract (AE6): a snapshot carries the run's high-water `seq`;
// every delta carries its `seq`; the client DISCARDS any delta at or below
// the snapshot's high-water for that run. Deltas are append-only increments —
// a span-state delta carries the span's current (small) row, an event delta
// carries exactly one new event — so no delta grows with run length.

/** What a subscription watches. `index` = all runs; others narrow. */
export type ActivityView = "index" | "session" | "run";

export interface ClientActivitySubscribe {
  type: "activity_subscribe";
  view: ActivityView;
  /** Required when `view` is "session". */
  sessionId?: string;
  /** Required when `view` is "run". */
  runId?: string;
  /** Session view only. Both default to true. */
  includePayloads?: boolean;
  includeLifecycleSubPhases?: boolean;
  /** Index view only. Omit live child spans and events when true. */
  rootsOnly?: boolean;
  /** Index only. Include open runs' child spans, without span events.
   *  rootsOnly takes precedence when both are true. */
  spansOnly?: boolean;
}

export interface ClientActivityUnsubscribe {
  type: "activity_unsubscribe";
  view: ActivityView;
  sessionId?: string;
  runId?: string;
}

export type ActivitySpanKind = "turn" | "tool" | "subagent" | "cron";
/**
 * `compute` (additive, #3108): one external compute job, its own root run
 * `compute:<job id>`, linked to the turn that started it by attributes. Sent
 * only to clients that declare {@link ACTIVITY_COMPUTE_CAPABILITY}.
 */
export type ActivitySpanOrigin = "session" | "cron" | "autonomous" | "compute";
export type ActivityPrincipalKind = "owner" | "agent" | "ambient" | "system";
/**
 * Terminal dispositions. `denied` is an approval declined by the user —
 * distinct from `error` by design. `interrupted` means a process died with
 * the span open (assigned only by server-side sweepers).
 */
export type ActivitySpanOutcome =
  | "success"
  | "error"
  | "timeout"
  | "cancelled"
  | "denied"
  | "interrupted";

/**
 * THE failure predicate for the outcome taxonomy — one definition, imported
 * by server aggregation and client rendering alike (it was independently
 * re-decided at seven call sites during development, with three different
 * answers). `cancelled` and `denied` are user decisions, not failures;
 * `interrupted` is a failure — the work did not finish and nobody chose that.
 */
export function isFailureOutcome(
  outcome: ActivitySpanOutcome | string | null | undefined,
): boolean {
  return outcome === "error" || outcome === "timeout" || outcome === "interrupted";
}

/**
 * The span-naming convention (OTel GenAI operation names), shared by every
 * producer and un-parser: the recorder and span-sink write these names, the
 * server stream and the client's span labels parse them back out. One
 * definition — the convention was independently restated in three files.
 */
export const SPAN_OP_EXECUTE_TOOL = "execute_tool";
export const SPAN_OP_INVOKE_AGENT = "invoke_agent";
/** A tool span's name is `execute_tool <toolName>`; slice this off to get the tool. */
export const SPAN_TOOL_NAME_PREFIX = `${SPAN_OP_EXECUTE_TOOL} `;

/** One span as it crosses the wire. Field names track the OTel GenAI shape. */
export interface ActivitySpan {
  spanId: string;
  runId: string;
  parentSpanId?: string;
  name: string;
  /**
   * The bare tool name for tool/subagent spans ("Read", "Agent"), lifted
   * out of `name` server-side so clients never parse the span-naming
   * convention.
   */
  toolName?: string;
  kind: ActivitySpanKind;
  origin: ActivitySpanOrigin;
  sessionId?: string;
  jobName?: string;
  /** Principal responsible for this span; absent means unattributed. */
  principalId?: string;
  startedAt: number;
  /** Approval-wait boundary: time before this was waiting, not executing. */
  waitUntil?: number;
  endedAt?: number;
  outcome?: ActivitySpanOutcome;
  outcomeReason?: string;
  usage?: ModelUsage & { model?: string };
  /**
   * Typed subagent enrichment for kind "subagent" spans. Promoted onto the
   * wire so clients depend on a contract, not on server-minted attr keys.
   */
  subagent?: {
    type?: string;
    description?: string;
    summary?: string;
    totalTokens?: number;
  };
  attrs?: Record<string, unknown>;
}

/** One append-only span event (transcript excerpt, progress note). */
export interface ActivitySpanEvent {
  spanId: string;
  eventIndex: number;
  ts: number;
  eventType: string;
  payload?: unknown;
  /** The stored payload was capped at persist time. */
  truncated?: boolean;
}

/**
 * Snapshot answering a subscribe. Run/session views carry the full span tree
 * and events (chunked via `append` like `session_history`); the index view
 * carries open root spans only — history comes from the REST activity API.
 */
export interface ServerActivitySnapshot {
  lifecycles?: ActivityTurnLifecycle[];
  type: "activity_snapshot";
  view: ActivityView;
  sessionId?: string;
  runId?: string;
  spans: ActivitySpan[];
  events: ActivitySpanEvent[];
  /** Per-run high-water seq at snapshot time, keyed by runId. */
  highWaterSeq: Record<string, number>;
  /** True when this frame continues the previous snapshot frame. */
  append?: boolean;
}

/** One committed change. Exactly one of `span`, `event`, `payloadSpanId`, `lifecycle` is present. */
export interface ServerActivityDelta {
  lifecycle?: ActivityTurnLifecycle;
  type: "activity_delta";
  runId: string;
  seq: number;
  span?: ActivitySpan;
  event?: ActivitySpanEvent;
  /** A slim session omitted this span's tool payload. */
  payloadSpanId?: string;
}

// ============================================================
// Activity REST contract (GET/POST /api/activity/*, /api/push/*)
// ============================================================
//
// The HTTP half of the activity contract, beside its WS half above — shared
// types live here per repo convention, never re-declared in a client.

/**
 * How a run's inference was billed: `subscription` (a seat plan — marginal
 * cost genuinely $0) or `api` (pay-as-you-go at list price). Resolved once
 * at run start from the run's inference profile; absent means unknown.
 */
export type BillingMode = "subscription" | "api";

/** THE membership check for {@link BillingMode} — one definition for every
 *  boundary that validates an untrusted value (settings rows, request bodies,
 *  span attrs). */
export function isBillingMode(v: unknown): v is BillingMode {
  return v === "subscription" || v === "api";
}

/**
 * Which catalog a run's inference was billed through: `openrouter` (routed
 * over OpenRouter, billed at its resale rate) or `direct` (the model vendor's
 * own endpoint, billed at the vendor's rate). Resolved once at run start from
 * the run's inference profile, exactly like {@link BillingMode}.
 *
 * It exists because a model id does not identify its own price: both pricing
 * catalogs carry some of the same ids at different rates, so only the route
 * says which of the two a given run was actually billed at. Absent means
 * unknown — pricing then falls back to id-alone resolution.
 */
export type PricingRoute = "openrouter" | "direct";

/** THE membership check for {@link PricingRoute} — one definition for every
 *  boundary that validates an untrusted value (span attrs, stored profiles). */
export function isPricingRoute(v: unknown): v is PricingRoute {
  return v === "openrouter" || v === "direct";
}

/**
 * One timed step inside the original governed or journal phases.
 * `name` is open vocabulary: consumers tolerate names they do not know.
 */
export interface ActivityTurnSubPhase {
  phase: "governed" | "journal";
  queueAhead?: {
    count: number;
    kinds: Array<ActivityTurnHold["cause"] | "refresh" | "worktree" | "memory">;
  };
  aliasScan?: { scans: number; entries: number };
  name: string;
  startedAt: number;
  /** Null while running; an unfinished step of a terminal record measures to its failure boundary. */
  endedAt: number | null;
  elapsedMs: number | null;
}

/** Additive phases use an open vocabulary so older SDKs can retain the frame. */
export interface ActivityTurnOpenSubPhase extends Omit<ActivityTurnSubPhase, "phase"> {
  phase: string;
  pending?: boolean;
  indexSettle?: {
    queuedPaths: number;
    updates: number;
    firstAlreadyRunning: boolean;
    updateMs: number;
    lastOutcome: "complete" | "failed" | "index_capacity" | "cancelled" | null;
  };
  /** Worker durations use an independent clock; timestamps are host receipt, not worker start/end. */
  timeBase?: "worker";
  workerElapsedMs?: number;
}

/** One observation hold as seen by this turn; other owners are counted, never identified. */
export interface ActivityTurnHold {
  holdId: string;
  cause: "begin" | "finish" | "tool" | "periodic" | "scope";
  causeTurnId: string | null;
  toolUseId?: string;
  requestedAt: number;
  stoppedAt: number | null;
  resumedAt: number | null;
  changedPaths: number | null;
  otherTurnsStopped: number;
  inferenceInFlight: boolean | null;
}

/** Host-owned envelope; never contributes inference usage or cost. */
export interface ActivityTurnLifecycle {
  /** Running server identity; absent on historical records. */
  holds?: ActivityTurnHold[];
  stoppedTime?: {
    totalMs: number;
    intervals: number;
    sharedHolds: number;
    openHolds: number;
    inferenceMs: number;
    noInferenceMs: number;
    unknownMs: number;
  };
  admissionLoad?: {
    atDequeue?: { load1?: number; cpuCount?: number };
    atBackendStart?: { load1?: number; cpuCount?: number };
    eventLoopMaxMs?: number;
    eventLoopP99Ms?: number;
  };
  packageVersion?: string;
  buildRevision?: string;
  runtimeVersion?: string;
  recorderSettledAt?: number | null;
  idleEmittedAt?: number | null;
  /** Separate owner-bound receipt joined on read; absent when unobserved or lost. */
  clientTiming?: ClientTurnTiming;
  /** The separate receipt is retained but invalid; host lifecycle remains usable. */
  clientTimingUnavailable?: "invalid_receipt";
  hostEvents: Array<{
    principalId: string;
    kind: "turn_cancelled" | "ask_user_cancelled" | "principal_revoked" | "follow_up";
    observedAt: number;
  }>;
  skippedPhases: Array<"governed" | "budget" | "journal">;
  lifecycleId: string;
  turnId: string;
  sessionId: string | null;
  backendRunId: string | null;
  acceptedAt: number;
  /** Present from enqueue, including when the follow-up never dequeues. */
  queuedAt?: number;
  dequeuedAt: number | null;
  governedStartedAt: number | null;
  governedAcquiredAt: number | null;
  budgetStartedAt: number | null;
  budgetAdmittedAt: number | null;
  journalStartedAt: number | null;
  journalBeganAt: number | null;
  backendInvokedAt: number | null;
  /** Absent on historical records, null until the first inference relay request is observed. */
  firstRelayRequestAt?: number | null;
  /** SDK stages unavailable to the host; never inferred from another mark. */
  backendMissingEvidence?: string[];
  backendMcpInit?: Array<{
    name: string;
    status: "connected" | "failed" | "needs-auth" | "pending" | "disabled" | "other";
    source:
      | "sdk"
      | "plugin"
      | "user"
      | "project"
      | "local"
      | "dynamic"
      | "managed"
      | "enterprise"
      | "claudeai"
      | "agent"
      | "other";
  }>;
  /** Backend step/diagnostic observations omitted by count or encoded-byte limits. */
  backendEvidenceOmitted?: number;
  firstFrameAt: number | null;
  failureObservedAt: number | null;
  endedAt: number | null;
  outcome: ActivitySpanOutcome | null;
  reason: string | null;
  totalElapsedMs: number | null;
  timeToFirstFrameMs: number | null;
  queueWaitMs: number | null;
  governedAdmissionMs: number | null;
  budgetAdmissionMs: number | null;
  journalBeginMs: number | null;
  backendStartupMs: number | null;
  /** Original governed/journal steps, in start order. The closed phase enum is frozen. */
  subPhases?: ActivityTurnSubPhase[];
  /** New phases, including backend startup, in start order; tolerate unknown phase names. */
  openSubPhases?: ActivityTurnOpenSubPhase[];
}

export interface ActivityRunSummary {
  lifecycle?: ActivityTurnLifecycle;
  runId: string;
  origin: ActivitySpanOrigin;
  name: string;
  sessionId: string | null;
  jobName: string | null;
  /** Root-span actor; null means unattributed. */
  principalId?: string | null;
  /** Historical snapshot retained after the principal row is pruned. */
  principalLabel?: string | null;
  /** Historical snapshot retained after the principal row is pruned. */
  principalKind?: ActivityPrincipalKind | null;
  startedAt: number;
  endedAt: number | null;
  outcome: ActivitySpanOutcome | null;
  running: boolean;
  durationMs: number | null;
  /** List-price cost as the backend reported it. NULL = unknown, never $0. */
  costUsd: number | null;
  /**
   * What the run actually cost (additive) — $0 for subscription-billed work,
   * list price for API-billed. NULL/absent = unknown, 0 = genuinely free;
   * frozen at first rollup, so later pricing-table changes never rewrite it.
   */
  effectiveCostUsd?: number | null;
  /** Billing classification behind `effectiveCostUsd`; absent = unknown. */
  billingMode?: BillingMode;
  /** True when the effective cost was computed from estimated rates. */
  pricingEstimate?: boolean;
  failureReason: string | null;
  detailPruned: boolean;
}

export interface ActivityRunRollup {
  lifecycle?: ActivityTurnLifecycle;
  origin: string;
  name: string;
  sessionId: string | null;
  jobName: string | null;
  principalId?: string | null;
  principalLabel?: string | null;
  principalKind?: ActivityPrincipalKind | null;
  startedAt: number;
  endedAt: number | null;
  outcome: ActivitySpanOutcome | null;
  durationMs: number | null;
  spanCount: number;
  /** List-price cost as the backend reported it. NULL = unknown, never $0. */
  costUsd: number | null;
  /** Effective cost (additive) — same semantics as `ActivityRunSummary`. */
  effectiveCostUsd?: number | null;
  /** Billing classification behind `effectiveCostUsd`; absent = unknown. */
  billingMode?: BillingMode;
  /** True when the effective cost was computed from estimated rates. */
  pricingEstimate?: boolean;
  failureReason: string | null;
}

/** Hashes describe backend-assembled inputs, not provider cache keys or hits. */
export interface PromptPrefixFingerprint {
  tools: string | null;
  system: string | null;
  model: string | null;
  thinking: string | null;
  gitStatusIncluded: boolean | null;
  /** CLI-owned preset, tools and project configuration can remain opaque. */
  coverage: "assembled_inputs";
}

export interface FirstRequestCacheUsage {
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  source: "claude_root_stream" | "pi_main_message";
  /** Pi may normalize absent provider fields to zero; those are not raw reported zeros. */
  coverage: "provider_reported" | "runtime_normalized";
}

export interface ActivityCacheDiagnostics {
  firstRequest: FirstRequestCacheUsage | null;
  prefix: PromptPrefixFingerprint | null;
  resumed: boolean | null;
  suspectedBreak: boolean | null;
  /** unknown includes absent/pruned prior fingerprints. Multiple components may change. */
  changed:
    | Array<"tools" | "system" | "model" | "thinking" | "gitStatusIncluded">
    | "unchanged"
    | "unknown";
}

/**
 * Why a turn's host facts were not acknowledged (#6505), so the next turn of
 * the chat resends every key: the native transcript was absent or empty, it
 * held no owned entry with the prepared text, the turn's worker failed to
 * finish before acknowledgement ran, or the host refused to read the
 * transcript (an alias, a special or oversized file, a read error), which
 * also fails the turn.
 */
export type HostContextMiss =
  | "no_transcript"
  | "text_differs"
  | "worker_finish_failed"
  | "transcript_refused";

/**
 * Which host facts one interactive turn's host-context block carried, and why
 * its acknowledgement missed (#6505). Keys and UTF-8 byte sizes only, never a
 * fact's text; owner diagnostics that never enter provider content.
 */
export interface ActivityHostContextResend {
  /** In wire order; empty when the turn carried no host-context block. */
  facts: Array<{ key: string; bytes: number }>;
  /** Null when the turn's facts were acknowledged. */
  missed: HostContextMiss | null;
}

export interface ActivityRunDetail {
  cacheDiagnostics?: ActivityCacheDiagnostics;
  /** Absent for runs recorded before #6505, autonomous runs and turns whose prompt was never released. */
  hostContext?: ActivityHostContextResend;
  lifecycleSeq?: number;
  lifecycle?: ActivityTurnLifecycle;
  runId: string;
  detailPruned: boolean;
  spans?: ActivitySpan[];
  events?: ActivitySpanEvent[];
  highWaterSeq?: number;
  rollup?: ActivityRunRollup;
}

/** Optional non-payload detail on the run list. */
export interface ActivityRunList {
  live: ActivityRunSummary[];
  history: ActivityRunSummary[];
  lifecycles?: ActivityTurnLifecycle[];
  details?: ActivityRunDetail[];
  omittedRunIds?: string[];
}

/** Fields the session history mirror consumes from a batched detail. */
export type ActivityRunSpans = Required<
  Pick<ActivityRunDetail, "runId" | "spans" | "events" | "highWaterSeq" | "detailPruned">
>;

export type BootstrapSection =
  | "sessions"
  | "voiceProviders"
  | "providers"
  | "storage"
  | "wikilinks"
  | "drafts"
  | "inbox"
  | "digest"
  | "attachments"
  | "grants"
  | "runs";

/** Each body is decoded by the caller of the corresponding individual route. */
export interface BootstrapResponse {
  sections: Partial<Record<BootstrapSection, { status: number; body: unknown }>>;
}

export interface ActivityAggregate {
  runs: number;
  failures: number;
  /**
   * Sum of KNOWN list-price costs. Unknown-cost runs simply contribute
   * nothing — no accompanying unknown count exists for this field (only
   * `effectiveCostUsd` has `unpricedRuns`), so read it as a floor.
   */
  costUsd: number;
  /**
   * Sum of KNOWN effective costs; the excluded runs are `unpricedRuns`.
   * Optional on the wire (additive — a pre-pricing server omits it); the
   * current server always emits both.
   */
  effectiveCostUsd?: number;
  /** Runs with unknown effective cost — render "≥ $X · N unpriced" when nonzero. */
  unpricedRuns?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  durationMs: number;
}

export interface ActivityRollups {
  timeZone: string;
  days: Array<ActivityAggregate & { day: string }>;
  jobs: Array<ActivityAggregate & { jobName: string }>;
  sessions: Array<ActivityAggregate & { sessionId: string }>;
}

/**
 * The runtime stats channel (`GET /api/activity/stats?days=N`): what the
 * server's own database says about sessions, runs, tokens and cost. The
 * corpus channel is `GET /api/brain/stats`; a stats surface calls both and
 * merges. Every figure is labelled with what it covers — `lifetime` from
 * the never-pruned session catalog, `window` from the run rollups — because
 * the two sources do not say the same thing. Timestamps are ms epoch;
 * an average is `null` wherever its denominator is zero or its sum is
 * incomplete, never `0`.
 */
export interface ActivityRuntimeStats {
  /** The clock every window and average was computed against. */
  generatedAt: number;
  lifetime: {
    scope: "lifetime";
    sessions: number;
    /** Sum of every session's `num_turns`. */
    turns: number;
    /**
     * Sum of every session's backend-reported `total_cost_usd`. A list-price
     * figure accumulated per turn. The catalog folds an unreported cost into
     * `0` when it writes the turn, so no unpriced counter survives to be
     * reported here: read this as a floor, and use `window` when unknown has
     * to be told apart from zero.
     */
    costUsd: number;
    /** Oldest `created_at`; null when the catalog is empty. */
    firstActivityAt: number | null;
    /** Newest `last_active_at`; null when the catalog is empty. */
    lastActivityAt: number | null;
    /**
     * Days from `firstActivityAt` to `generatedAt` (at least 1 once a session
     * exists) — the denominator of the per-day average. `0` when the catalog
     * is empty, and also when its oldest session is dated AFTER
     * `generatedAt`: a clock corrected backwards leaves such rows, and a
     * negative span must not become a one-day burn rate. The lifetime
     * totals still include those sessions; only the rate goes `null`.
     */
    elapsedDays: number;
    averages: {
      costUsdPerSession: number | null;
      turnsPerSession: number | null;
      costUsdPerDay: number | null;
      /** `costUsdPerDay` projected over a mean month (365.25 / 12 days). */
      costUsdPerMonth: number | null;
    };
  };
  window: {
    scope: "window";
    /** The requested window length. */
    days: number;
    /**
     * `[since, until]` is closed and both ends are enforced: a run dated
     * after `until` — a clock corrected backwards leaves such rows — is not
     * summed and does not move `recordedSince`. `until` is `generatedAt`.
     */
    since: number;
    until: number;
    /**
     * The oldest run in the record at or before `until`, regardless of the
     * window; null when the record holds none. Rollups outlive detail
     * pruning, so the sums are complete back to here — but no further, and a
     * window reaching past it covers fewer days than it asked for.
     */
    recordedSince: number | null;
    /**
     * Days between `max(since, recordedSince)` and `until` — what the
     * per-day averages divide by. At least 1 once the record has a run, 0
     * when it has none.
     */
    coveredDays: number;
    /**
     * Where drill-in detail (spans, events) stops: runs that ended before
     * `cutoffAt` may have had their detail pruned, and `insideWindow` says
     * whether that boundary falls inside this window. The rollup sums are
     * unaffected; `/activity/runs/:id` for such a run answers rollup-only.
     */
    detailRetention: { days: number; cutoffAt: number; insideWindow: boolean };
    /** Runs in the window whose detail is already gone. */
    detailPrunedRuns: number;
    /** Retained diagnostic details only; unknown runs are excluded from each sum. */
    cacheDiagnostics?: {
      scope: "retained_detail";
      observedRuns: number;
      runtimeNormalizedRuns: number;
      unknownRuns: number;
      inputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      suspectedBreaks: number;
      unknownBreakRuns: number;
    };
    /**
     * Retained host-context records (#6505): how many runs carry one, how
     * many missed acknowledgement by reason, and per fact key how many turns
     * resent it and their summed bytes, most bytes first.
     */
    hostContext?: {
      scope: "retained_detail";
      observedRuns: number;
      missed: Record<HostContextMiss, number>;
      facts: Array<{ key: string; turns: number; bytes: number }>;
    };
    runs: number;
    failures: number;
    /**
     * Sum of KNOWN list-price costs — a floor; the excluded runs are
     * `unpricedListCostRuns` (see `ActivityAggregate`).
     */
    costUsd: number;
    /** Sum of KNOWN effective costs; the excluded runs are `unpricedRuns`. */
    effectiveCostUsd: number;
    /**
     * Runs with unknown EFFECTIVE cost — render "≥ $X · N unpriced" when
     * nonzero, and as wholly unknown when it equals `runs`.
     */
    unpricedRuns: number;
    /**
     * Runs with unknown LIST-PRICE cost. The two counters are independent,
     * because the two columns are: a subscription-billed run with no
     * backend-reported cost has a known effective cost of $0 and an unknown
     * list price, so it is in this counter and not in `unpricedRuns`. Render
     * `costUsd` the same way — "≥ $X · N unpriced", wholly unknown when it
     * equals `runs`.
     */
    unpricedListCostRuns: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    averages: {
      runsPerDay: number | null;
      /**
       * Null while `unpricedListCostRuns > 0`: a rate over a partial sum
       * would hide the hole the sum shows.
       */
      costUsdPerDay: number | null;
      costUsdPerMonth: number | null;
      /** Null while `unpricedRuns > 0`, for the same reason. */
      effectiveCostUsdPerDay: number | null;
      effectiveCostUsdPerMonth: number | null;
    };
  };
  database: {
    /** The server database's logical size (pages × page size; WAL excluded). */
    sizeBytes: number;
  };
}

/** The while-you-were-away digest (see the ui-server digest job). */
export interface ActivityDigest {
  generatedAt: number;
  windowStart: number;
  windowEnd: number;
  runs: number;
  failures: number;
  /**
   * Sum of KNOWN list-price costs. Unknown-cost runs simply contribute
   * nothing — no accompanying unknown count exists for this field (only
   * `effectiveCostUsd` has `unpricedRuns`), so read it as a floor.
   */
  costUsd: number;
  /** Sum of KNOWN effective costs (additive — absent on digests persisted before pricing shipped). */
  effectiveCostUsd?: number;
  /** Runs with unknown effective cost in the window (additive, same vintage). */
  unpricedRuns?: number;
  inputTokens: number;
  outputTokens: number;
  notable: Array<{
    runId: string;
    name: string;
    jobName: string | null;
    sessionId: string | null;
    outcome: ActivitySpanOutcome | null;
    failureReason: string | null;
    startedAt: number;
  }>;
}

/** One decision or FYI in the Actions contribution to the in-app digest. */
export interface ActionDigestEntry {
  itemId: string;
  threadId: string;
  title: string;
}

/**
 * The Actions/FYI contribution to the in-app digest for one authenticated
 * client context, stored at its local 09:00 or 17:00 slot (#683). It lists
 * only work not yet reported to that context; unchanged decisions remain in
 * Actions without repeating here. Generation is not a delivery or read receipt.
 */
export interface ActionDigestSummary {
  generatedAt: number;
  /** The local slot this summary stands for, as a UTC instant. */
  slotAt: number;
  /** The client's validated IANA zone the slot was computed in. */
  timeZone: string;
  /** New or reawakened waiting decisions below the push cutoff. */
  waiting: Array<ActionDigestEntry & { episodeId: string }>;
  /** New FYIs. They never count as waiting decisions. */
  updates: ActionDigestEntry[];
}

/**
 * `zone_required`: no usable reported zone, so timed summaries wait for one.
 * `dismissedAt` is this client context's own dismissal, not the global
 * activity digest marker.
 */
export type ActionDigestState =
  | { status: "zone_required" }
  | {
      status: "ready";
      timeZone: string;
      latest: ActionDigestSummary | null;
      dismissedAt: number | null;
    };

/** One notification intent, as the inbox lists it. */
export interface ActivityIntent {
  id: number;
  runId: string;
  spanId: string | null;
  /**
   * `question`: a chat's question nobody answered within its grace window
   * (#6495); `runId` is the turn that asked and `sessionId` the chat.
   */
  kind: "failure" | "completion" | "stuck" | "question";
  tag: string;
  title: string;
  body: string;
  status: "pending" | "sent" | "send_failed" | "suppressed";
  acknowledged: boolean;
  createdAt: number;
  /** A scheduled job's failure item: start of the streak's first failing run. */
  firstFailedAt?: number;
  /** A scheduled job's failure item: how many of its runs failed in a row. */
  failures?: number;
  /** A scheduled job's failure item: its latest error tail, redacted and at most 500 characters. */
  lastError?: string;
  /** A scheduled job's failure item: changes each time it is raised; acknowledging names it. */
  version?: number;
  /** A scheduled job's failure item: when its latest failing run started. */
  lastFailedAt?: number;
  /** A waiting question (#6495): the chat that asked. Only that kind carries it. */
  sessionId?: string;
}

// ============================================================
// Durable Queue and Actions (additive; distinct from activity notifications)
// ============================================================

export type InboxView = "queue" | "actions";
export type InboxQueueStatus =
  | "scheduled"
  | "ready"
  | "claimed"
  | "done"
  | "blocked"
  | "failed"
  | "superseded"
  | "expired"
  | "dropped";
export type InboxActionStatus =
  | "pending"
  | "snoozed"
  | "resolved"
  | "dismissed"
  | "expired"
  | "dropped";
export type InboxDismissReason =
  | "dont_ask_again"
  | "wrong_call"
  | "need_more_info"
  | "no_longer_relevant";

/** Server-owned provenance and immutable trust; never accepted from a model. */
export interface InboxThread {
  id: string;
  trustClass: "trusted" | "untrusted";
  source: "share" | "cli";
  status: "open" | "closed";
  /** Bounded derived projection, not the append-only audit record. */
  stateMd: string;
  stakes: number;
  deadline?: number;
  createdAt: number;
  lastSeenAt: number;
}

/** A requested exact operation, NOT a capability grant or a tool allowlist. */
export interface InboxOperation {
  toolName: string;
  input: Record<string, unknown>;
  /** Canonical brain-relative path; the server must check its current envelope. */
  targetPath: string;
}

export interface InboxWorkPayload {
  instruction: string;
  operation?: InboxOperation;
}

/**
 * Model output is data, never authority. These payloads contain no trust,
 * principal, profile, tool-policy or grant fields. Creation AND application
 * must validate the requested operation against server-owned authority.
 * `hygiene` is server-built human review only, never generic model escalation.
 * `write_policy` and `open_session` describe deferred v2 data only; v1 uses
 * V1ResolutionEffect and v1ResolutionEffectSchema, which exclude both kinds.
 * Snooze has no model-selected time; the server derives it deterministically.
 */
export type HygieneInput = string | string[] | null;
export interface HygieneDiff {
  path: string;
  before: string;
  after: string;
  changes: Array<{ before: string; after: string; line: number }>;
}
export interface HygieneEffect {
  kind: "hygiene";
  /**
   * `defer` is Leave pending (#2780): host-only, skipped for the rest of this
   * review pass. The `media-*` operations (#2781) are a media finding's
   * governed effects, applied only with a current previewed plan.
   */
  operation:
    | "resolve"
    | "check"
    | "undo"
    | "dismiss"
    | "snooze"
    | "defer"
    | "media-delete"
    | "media-move"
    | "media-persist"
    | "media-keep-copy";
  findingId: string;
  fingerprint: string;
  handler?: string;
  input?: HygieneInput;
  previewToken?: string;
  undoToken?: string;
  /** A Move's or copy's destination, as previewed (#2781). */
  destination?: string;
  /** The previewed media plan's premise; apply refuses `stale` when the brain no longer matches it. */
  premiseDigest?: string;
  /**
   * The principal who previewed a broader config change (#2781, rev 3 §5.4).
   * Only that principal can confirm it; anyone else gets `stale-approval`.
   */
  approvedBy?: string;
}
/** A media finding's four effects (#2781). */
export type HygieneMediaAction = "delete" | "move" | "persist" | "keep-copy";
/** A named refusal: a result the domain expects, never an error (rev 5 §11). */
export interface HygieneMediaRefusal {
  code: string;
  path?: string;
  line?: number;
  limit?: string;
  effective?: number;
  observed?: number;
}
/** What a media effect will do, from `brain hygiene media … --dry-run` (#2781, rev 4 §9). */
export interface HygieneMediaPlan {
  action: HygieneMediaAction;
  premiseDigest: string;
  destination: string | null;
  /** Every file or directory the effect writes, in apply order; `before`/`after` are SHA-256, `directory`, or null for absent. */
  files: Array<{
    path: string;
    role: "source" | "destination" | "note" | "config" | "directory";
    before: string | null;
    after: string | null;
    bytes: number;
  }>;
  /** Bytes the journal retains before any write. */
  captureBytes: number;
  links: { state: "linked" | "unlinked" | "unknown"; conversations: number };
  references: { complete: boolean; count: number };
  rewrites: Array<{ note: string; line: number; kind: string; before: string; after: string }>;
  blockers: Array<{ note: string; line: number; kind: string; target: string }>;
  configDiff: {
    path: string;
    track: { before: string[]; after: string[] };
    ignore: { before: string[]; after: string[] };
  } | null;
  /** The config change's scope (#2781, rev 4 §7): one exact path, or a broader rule; absent or null without a config change. */
  scope?: "exact" | "pattern" | null;
  /** The `media.track` entry the change adds. */
  pattern?: string | null;
  /** A broader `media.ignore` entry the change removes so the track entry wins (M1 A). */
  ignoreAdjust?: string | null;
  /** A broader change's current matches: the added track entry's, and the removed ignore entry's. */
  matches?: { track: HygieneMediaMatches; ignore: HygieneMediaMatches | null } | null;
  /** Set for a broader change: what its approval binds (config SHA-256, diff, every match). */
  approvalDigest?: string | null;
  copy: { bytes: number; sha256: string; diskFreeAdvisory: number | null } | null;
  /**
   * The source's dimensions and duration from its first 64 KiB (#2781, rev 5
   * §9), each null when its header does not say; null when unreadable. Absent
   * from a CLI before it. Descriptive only: it is not part of the premise.
   */
  media?: HygieneMediaProbe | null;
  resultClass: "TRACK" | "ARTIFACT" | null;
  refusals: HygieneMediaRefusal[];
}
/** A media file's pixel size and duration in whole milliseconds, each null when unknown. */
export interface HygieneMediaProbe {
  width: number | null;
  height: number | null;
  durationMs: number | null;
}
/**
 * The files sync sees now that a media list pattern matches (#2781, rev 3
 * §5.2), with the class the lists give each before and after the change.
 * `anyFolder`: a pattern without `/` matches by file name everywhere, now and
 * in future.
 */
export interface HygieneMediaMatches {
  pattern: string;
  anyFolder: boolean;
  count: number;
  bytes: number;
  changed: number;
  ignoredStill: number;
  sensitive: number;
  largest: Array<{
    path: string;
    bytes: number | null;
    before: "TRACK" | "ARTIFACT" | "SENSITIVE" | null;
    after: "TRACK" | "ARTIFACT" | "SENSITIVE" | null;
  }>;
  digest: string;
}
export type HygieneMediaFileState =
  | "created"
  | "changed"
  | "removed"
  | "restored"
  | "unchanged"
  | "left-changed"
  | "conflict";
/**
 * A media effect's receipt (#2781, rev 4 §9). `compensated`: nothing remains
 * of it. `partial`: some file could not be put back and is listed as
 * `conflict` or `left-changed`. Undo availability is read when asked, from
 * the journal's retained data and the files' current bytes.
 */
export interface HygieneMediaReceipt {
  journalId: string;
  action: HygieneMediaAction;
  outcome:
    | "pending"
    | "applied"
    | "kept"
    | "compensated"
    | "partial"
    | "refused"
    | "stale"
    | "undone";
  reason?: string;
  refusals?: HygieneMediaRefusal[];
  files: Array<{ path: string; state: HygieneMediaFileState }>;
  copySha256?: string;
  undo: { available: boolean; reason?: string; path?: string };
}
export interface HygieneAction {
  findingId: string;
  fingerprint: string;
  /** Supported CLI projection, retained as display data. */
  finding: Record<string, unknown>;
  /** `kept` (#2781) is a confirmed Keep a permanent copy; `media` is a media effect's receipt. */
  outcome?: {
    version: 1;
    status:
      | "applying"
      | "fixed"
      | "stale"
      | "refused"
      | "check_failed"
      | "still_detected"
      | "not_detected"
      | "undone"
      | "dismissed"
      | "snoozed"
      | "superseded"
      | "deferred"
      | "kept";
    supersededBy?: string;
    reason?: string;
    code?: string;
    undoToken?: string;
    fieldError?: { field: string; message: string };
    media?: HygieneMediaReceipt;
  };
}
export interface HygieneReviewState {
  version: 1;
  status: "idle" | "active" | "paused" | "complete" | "blocked";
  position: number;
  fixed: number;
  dismissed: number;
  snoozed: number;
  pendingActionId?: string;
  /** Shared cap retirement pauses review without disposing its finding. */
  pauseReason?: { kind: "actions-limit"; retiredActionId: string; retirementReceiptId: string };
  /** `kept` (#2780) counts entries kept as a permanent copy; read as 0 from a row stored before it. */
  counts?: {
    eligibleRemaining: number;
    fixed: number;
    dismissed: number;
    snoozed: number;
    nextSnoozeDueAt: string | null;
    informationalNotShown: number;
    kept?: number;
  };
  blocker?: Record<string, unknown>;
  /** Media originals kept as a permanent copy during review; 0 for a row stored before it. */
  kept?: number;
  /** The review pass: a Start after a complete or idle review begins a new one. 0 for a row stored before it. */
  pass?: number;
  /**
   * Findings left pending (Leave pending, #2780) in this pass, at the
   * fingerprint they were left at. They are skipped until the pass ends or
   * their fingerprint changes, and they still count as awaiting review.
   */
  deferred?: { findingId: string; fingerprint: string }[];
  /** The media counts `brain sync` reports, from the last selection. */
  media?: { awaitingReview: number; setAside: number; kept: number };
}
export interface HygieneReviewCommand {
  operation: "start" | "pause" | "resume" | "refresh";
}
/**
 * Undo from review (#2781): undoes a confirmed media effect from its
 * resolved card, by the receipt's `journalId`, under the same preflights as
 * the CLI Undo. Undoing Keep a permanent copy also removes its kept entry.
 */
export interface HygieneReviewMediaUndoCommand {
  operation: "undo-media";
  journalId: string;
}
/** Every body `POST /hygiene/review` accepts. */
export type HygieneReviewRequest = HygieneReviewCommand | HygieneReviewMediaUndoCommand;
export interface HygienePreviewRequest {
  itemId: string;
  optionId: string;
  expectedVersion: number;
  input: HygieneInput;
  /** Additive (#2781, rev 5 §9): the client's own identity for this preview, echoed back so only the latest renders. */
  requestId?: string;
}
/**
 * `POST /hygiene/review/preview`'s 200 body: the pending Action, as before,
 * plus the route-boundary fields (additive, #2781, rev 5 §9/§11).
 */
export type HygienePreviewResponse = InboxActionItem & {
  /** The request's `requestId`, when it sent one. */
  requestId?: string;
  /**
   * Named refusals, a result rather than an error: a media plan's own, or the
   * route's when no plan was stored (`preview-busy`, `preview-superseded`,
   * `inventory-too-large` with `limit: "preview"`). Empty when nothing refused.
   */
  refusals: HygieneMediaRefusal[];
  /** The previewed media plan's `media`, when the option previewed is a media effect. */
  media?: HygieneMediaProbe | null;
};
export interface HygieneReviewRead {
  review: HygieneReviewState;
  action: InboxActionItem | null;
  /**
   * Present only when this caller may read the pending Action's private
   * managed-worktree details (#2734). The host decides it per request; it is
   * never part of the replicated Action.
   */
  privateDetailAccess?: { itemId: string };
  /**
   * The Undo's own receipt, on the response to an `undo-media` command only
   * (#2781): `undone`, `partial`, or `refused` with the reason (for example
   * `changed-since` or `rollback-evicted`) and nothing written.
   */
  mediaUndo?: HygieneMediaReceipt;
}
/**
 * The recorded facts of a private managed-worktree finding, read by the owner
 * principal only and never replicated (#2734). `owner` is null when its
 * principal was removed; `changedPaths` is null when the work is not
 * established; `sample` is the first recorded changed paths.
 */
export interface HygieneWorktreeDetails {
  owner: { label: string; kind: "agent" | "device" } | null;
  repository: string | null;
  revision: string | null;
  commit: string | null;
  changedPaths: number | null;
  sample: string[];
  unverifiedPaths: number | null;
  /** When these facts were last assessed, in epoch milliseconds. */
  assessedAt: number | null;
}
/** A finding no longer open is `gone`; recorded facts that no longer match the card are `changed`. Neither carries details. */
export type HygieneWorktreeDetailsRead =
  | { status: "details"; details: HygieneWorktreeDetails }
  | { status: "changed" }
  | { status: "gone" };

export type ResolutionEffect =
  | HygieneEffect
  | { kind: "enqueue"; payload: InboxWorkPayload }
  | { kind: "cancel_blocked" }
  | { kind: "snooze" }
  | { kind: "dismiss"; reason?: InboxDismissReason }
  | { kind: "write_policy"; policy: { slug: string; content: string } }
  | { kind: "open_session"; seed: { prompt: string } };

export type V1ResolutionEffect = Exclude<
  ResolutionEffect,
  { kind: "write_policy" | "open_session" }
>;

export interface InboxOption {
  id: string;
  label: string;
  effect: ResolutionEffect;
  /** CLI-owned input descriptor; no client-selected effect. */
  input?: {
    type: "none" | "string" | "enum" | "date" | "strings" | "path";
    values?: string[];
    example?: string;
  };
  preview?: HygieneDiff;
  /** A media effect's previewed plan (#2781); the option applies only with it. */
  media?: HygieneMediaPlan;
}

export interface InboxItemBase {
  id: string;
  threadId: string;
  dedupKey: string;
  createdAt: number;
  updatedAt: number;
  /** UTC epoch milliseconds. Every item has an explicit expiry. */
  expiresAt: number;
  waitUntil?: number;
  version: number;
  runId?: string;
}

export type InboxQueueItem = InboxItemBase & {
  queue: "queue";
  status: InboxQueueStatus;
  attempts: number;
  maxAttempts: number;
  claimedAt?: number;
  leaseUntil?: number;
  blockedByItemId?: string;
} & (
    | { type: "triage"; payload: { stagingId: string } }
    | { type: "execute"; payload: InboxWorkPayload }
    /** Server-owned compensation; never a model-submitted effect. */
    | { type: "cleanup_pending"; payload: { stagingId: string } }
  );

export type InboxActionItem = InboxItemBase & {
  queue: "actions";
  type: "approve" | "choose" | "fyi";
  status: InboxActionStatus;
  payload: { title: string; detail: string };
  /** FYIs have no options and do not count against the decision cap. */
  options: InboxOption[];
  hygiene?: HygieneAction;
};

/** Queue work acquires leases; human Actions never enter `claimed`. */
export type InboxItem = InboxQueueItem | InboxActionItem;

/** Scope survives removal: clients never derive it by joining a mutable item. */
export type InboxChange = {
  changeId: number;
  threadId: string;
  /** Per-thread order, independent of the global change cursor. */
  seq: number;
} & (
  | { kind: "upsert_thread"; thread: InboxThread }
  | { kind: "upsert_item"; itemId: string; item: InboxItem }
  | { kind: "remove_item"; itemId: string }
  | { kind: "remove_thread" }
);

/** Opt-in only after server_hello advertises inbox; no hello remains tolerated. */
export interface ClientInboxSubscribe {
  type: "inbox_subscribe";
  view: InboxView;
  /** Optional thread filter, subject to server-side principal authorization. */
  threadId?: string;
  /**
   * Both hellos declared `inboxCatchUp` (#6278): the change this client has
   * applied everything up to, and the `baseline` of the snapshot it did so on.
   */
  sinceCursor?: number;
  baseline?: string;
}

/** Both hellos (additive, #6278): an unfiltered inbox view may be caught up. */
export const INBOX_CATCH_UP_CAPABILITY = "inboxCatchUp";

export interface ClientInboxUnsubscribe {
  type: "inbox_unsubscribe";
  view: InboxView;
  threadId?: string;
}

/** Select a stored option; no client-supplied effect or authority is accepted. */
export interface ClientInboxResolve {
  type: "inbox_resolve";
  itemId: string;
  optionId: string;
  /** Feedback only, never standing authority. */
  reason?: InboxDismissReason;
  /** Must exactly match the input bound to the stored preview. */
  input?: HygieneInput;
}

/** The server computes waitUntil; clients cannot override the scheduling rule. */
export interface ClientInboxSnooze {
  type: "inbox_snooze";
  itemId: string;
}

/**
 * A transactionally consistent snapshot. Chunk continuations set append;
 * highWaterSeq is per-thread and cursor is the global change high-water mark.
 * Discard deltas at/below the thread's snapshot seq. A delta before the first
 * snapshot is ignored; reconnect starts with a fresh snapshot.
 */
export interface InboxSnapshot {
  type: "inbox_snapshot";
  view: InboxView;
  threadId?: string;
  threads: InboxThread[];
  items: InboxItem[];
  highWaterSeq: Record<string, number>;
  cursor: number;
  append?: boolean;
  /**
   * Only for a connection that declared `inboxCatchUp`, on the last chunk of an
   * unfiltered view: the snapshot is whole, and this opaque value names its
   * account, view and change log for a later `sinceCursor` (#6278).
   */
  baseline?: string;
}

/**
 * The answer to `inbox_subscribe.sinceCursor` when the host can continue from
 * it (#6278): every change to the view after `sinceCursor`, in order. Nothing
 * is applied before the frame with `complete: true`, which a view without
 * changes gets too. A host that cannot continue sends an `inbox_snapshot`.
 */
export interface InboxCatchUp {
  type: "inbox_catch_up";
  view: InboxView;
  sinceCursor: number;
  changes: InboxChange[];
  /** Sequence of every thread changed since, in this view or the other. */
  highWaterSeq: Record<string, number>;
  /** Everything up to this change is applied once the catch-up is complete. */
  cursor: number;
  /** A later chunk of the same catch-up. */
  append?: true;
  /** The last chunk. */
  complete?: true;
}

export interface InboxDelta {
  type: "inbox_delta";
  view: InboxView;
  change: InboxChange;
}

// Conditional form: flat request nodes, typed visible answers (#585).
export type {
  AskUserFormLimits,
  AskUserFormNode,
  AskUserFormInput,
  AskUserFormSpec,
  AskUserFormAnswer,
  AskUserFormAnswers,
  AskUserFormPayload,
  AskUserFormSingleAnswer,
  AskUserFormMultiAnswer,
  AskUserFormScaleAnswer,
  AskUserFormRankAnswer,
} from "./tool-contracts/form.js";
export interface ServerAskUserFormRequest extends SessionScoped, AskUserFormSpec, AskAwaiting {
  type: "ask_user_form_request";
  requestId: string;
}
export interface ClientAskUserFormResponse extends AskAnswerBinding {
  type: "ask_user_form_response";
  requestId: string;
  answers: import("./tool-contracts/form.js").AskUserFormAnswers;
  turnId?: string;
}

/** Authenticated operational intake; queueing does not file brain content. */
export interface QueueAddRequest {
  key: string;
  title?: string;
  text?: string;
  url?: string;
}
export interface QueueAddResult {
  queued: true;
  created: boolean;
  threadId: string;
  itemId: string;
  stagingId: string;
}

/** Server-owned CLI staging metadata; the share manifest's source stays unchanged. */
export interface QueueStagingManifest extends ShareIntakeResult {
  source: "cli";
}

export type {
  JournalObservationReference,
  TurnHistoryAction,
  ConflictVersionSelection,
  TurnRevertRequest,
  JournalVersion,
  TurnJournalSummary,
  TurnJournalChange,
  TurnJournalDetails,
  CodeChangeReceipt,
  TurnRevertPath,
  TurnRevertPlan,
  TurnRevertReceipt,
  JournalOutwardAction,
  JournalGoogleAction,
  ConfigurationCoverageRead,
  GoogleUndoReason,
  GoogleUndoAnsweredRead,
  GoogleUndoEntry,
  GoogleUndoUnknownChange,
  GoogleUndoListing,
  GoogleUndoResult,
} from "./turn-journal.js";

/** Durable journal progress can arrive after the terminal result without reopening the turn. */
export interface ServerTurnJournal extends SessionScoped {
  type: "turn_journal";
  sessionId: string;
  turnId: string;
  journal: import("./turn-journal.js").TurnJournalSummary;
}

/** Read-only policy facts from the admission reader and recorded worker status (#1662). */
export interface AgentPolicyRead {
  path: "context/policies/governance.md";
  hash: string | null;
  source: "policy" | "default" | "last_valid";
  errors: string[];
  warnings: string[];
  profiles: { interactive: "governed" | "strict"; voice: "governed" | "strict" };
  protectedPaths: string[];
  workerLimits: WorkerLimitsStatus | null;
}

export type {
  BudgetScope,
  BudgetObservation,
  TurnBudgetCoverage,
  TurnBudgetReceipt,
} from "./turn-budgets.js";
export type {
  ApifyProviderState,
  ApifyProviderReason,
  ApifyAccountRead,
  ApifyPolicyMode,
  ApifyGrantRead,
  ApifyLimitsRead,
  ApifyPolicyRead,
  ApifySpendScopeRead,
  ApifyUnresolvedRunRead,
  ApifySpendRead,
  ApifySettingsRead,
  ApifyPolicyChange,
  ApifyPolicyProposalRead,
} from "./apify-settings.js";
export type {
  GoogleRevocationRead,
  GoogleScopeRead,
  GoogleSettingsAccountRead,
  GoogleEndpointState,
  GoogleEndpointRead,
  GoogleEndpointCheckRead,
  GooglePolicyModeRead,
  GoogleSettingsPolicyRead,
  GoogleSettingsRead,
  GooglePolicyProposalRead,
  GoogleDisconnectPreviewRead,
  GoogleDisconnectResultRead,
} from "./google-settings.js";

/** Host-stamped cumulative completed inference. Never starts or reopens a turn. */
export interface ServerUsage extends SessionScoped {
  type: "usage";
  turnId: string;
  usage: TurnUsage;
  observedAt: number;
  budget?: import("./turn-budgets.js").TurnBudgetReceipt;
}
/** Authenticated visual action, bound to the exact paused event, turn and session. */
export interface ClientScopeDecision {
  type: "scope_decision";
  sessionId: string;
  turnId: string;
  eventId: string;
  submissionId: string;
  action: "continue" | "stop" | "readback";
}
export interface ServerScopeDecisionReceipt {
  type: "scope_decision_receipt";
  sessionId: string;
  turnId: string;
  eventId: string;
  submissionId: string;
  state:
    | "accepted"
    | "pending"
    | "answered_elsewhere"
    | "ended_before_answer"
    | "refused"
    | "failed";
  reason?: string;
}
export type { ScopeCapReceipt, ScopeDimension, TurnScopeSummary } from "./turn-journal.js";

export type {
  StorageEventKind,
  StoragePressureEvent,
  StorageRefusalEvent,
  StorageScopeEvent,
  StorageMaintenanceEvent,
  StorageEvent,
  StorageEventsResponse,
} from "./storage-events.js";
export type {
  StorageCoverage,
  StorageOwner,
  StorageBytes,
  StorageRoot,
  StorageCapacityView,
  StorageFileEntry,
  StorageSnapshot,
  StorageStatus,
  StoragePage,
  StorageFilter,
  StorageReferenceEvidence,
  StorageMaintenanceKind,
  StorageMaintenanceRequest,
  StorageMaintenanceItem,
  StorageMaintenanceObservation,
  StorageMaintenanceReceipt,
  StorageMaintenanceRow,
  StorageTreeNode,
  StorageTreeFilter,
  StorageTreePage,
} from "./storage.js";
export type {
  StorageRemovalInspection,
  StorageRemovalReviewRequest,
  StorageRemovalStartRequest,
  StorageRemovalUndoRequest,
  StorageRemovalFile,
  StorageRemovalReview,
  StorageRemovalItem,
  StorageRemovalReceipt,
  StorageRemovalCapability,
} from "./storage-removal.js";
export type {
  StorageHistoryTier,
  StorageSeverity,
  StorageEvidenceReason,
  StorageObservedRate,
  StorageScenario,
  StorageCapacityEvidence,
  StorageHistoryCapacity,
  StorageHistoryObservation,
  StorageHistoryResponse,
  StoragePressureView,
  StorageGuidanceResponse,
} from "./storage-guidance.js";
export {
  STORAGE_PRESSURE_LOW_PERCENT,
  STORAGE_PRESSURE_CRITICAL_PERCENT,
  STORAGE_PRESSURE_LOW_RECOVERY_PERCENT,
  STORAGE_PRESSURE_CRITICAL_RECOVERY_PERCENT,
  STORAGE_PRESSURE_LOW_FORECAST_DAYS,
  STORAGE_PRESSURE_CRITICAL_FORECAST_DAYS,
  STORAGE_PRESSURE_LOW_FORECAST_RECOVERY_DAYS,
  STORAGE_PRESSURE_CRITICAL_FORECAST_RECOVERY_DAYS,
  STORAGE_PRESSURE_RECOVERY_OBSERVATIONS,
  STORAGE_PRESSURE_RECOVERY_SPACING_MS,
  STORAGE_PRESSURE_EVIDENCE_WINDOW_MS,
} from "./storage-guidance.js";

/** Retained text evidence, never a provider-native transcript or replay instruction. */
export type DialogueEvidence =
  | {
      kind: "voice";
      conversationId: string;
      epoch: number;
      providerId: string;
      model?: string;
      api?: string;
      event: Extract<
        ConversationWireEvent,
        { kind: "input_fragment" | "unassigned_input_fragment" | "output_transcript" }
      >;
    }
  /**
   * The voice service reported that it stopped this output (barge-in).
   * Retained only when observed; its absence is never evidence of a
   * completed reply. `outputId` is present when the provider named one.
   */
  | {
      kind: "voice_interruption";
      conversationId: string;
      epoch: number;
      providerId: string;
      outputId?: string;
    }
  /**
   * The operator ended the live conversation. Host clock milliseconds since
   * the Unix epoch: `startedAt` is when this host first opened the
   * conversation's current run, `endedAt` when it was ended.
   */
  | {
      kind: "voice_end";
      conversationId: string;
      epoch: number;
      providerId: string;
      startedAt: number;
      endedAt: number;
    }
  | {
      kind: "tool";
      turnId: string;
      toolUseId: string;
      phase: "call" | "result";
      occurrence?: number;
    }
  | { kind: "request"; turnId: string; requestId?: string }
  | { kind: "backend"; turnId: string; start: number; end: number; digest: string; text: string };
export interface DialogueRecord {
  sequence: number;
  identity: string;
  evidence: DialogueEvidence;
}
export interface DialoguePage {
  cursor?: string;
  ownerId: string;
  sessionId?: string;
  generation: number;
  through: number;
  records: DialogueRecord[];
  before?: number;
  coverage: "complete" | "legacy" | "partial";
}
export interface ClientDialogueRead {
  cursor?: string;
  type: "dialogue_read";
  requestId: string;
  sessionId?: string;
  ownerId?: string;
  before?: number;
  through?: number;
  generation?: number;
}
export interface ServerDialogueHistory extends DialoguePage {
  type: "dialogue_history";
  requestId?: string;
}

/** Owner-only display receipt. A write answer never grants permission. */
export interface ServerGoogleCalendarAnswered extends SessionScoped {
  sessionId: string;
  turnId: string;
  type: "google_calendar_answered";
  answer: import("./tool-contracts/google.js").GoogleCalendarAnswered;
}
/** Display only; id deduplicates live delivery and session-resume replay. */
export interface ServerGoogleReadAnswered extends SessionScoped {
  type: "google_read_answered";
  answer: import("./tool-contracts/google.js").GoogleReadAnswered;
}
