/**
 * The shapes and words the Google settings section shares (#4218; plan §9
 * "Settings"). Presentational only: every type here is what a container maps
 * a host read onto, and nothing here reads, writes or formats a time.
 *
 * The shapes are local to the kit on purpose. The section is drawn from
 * `GoogleAvailabilityStatus` (`packages/ui-server/src/google/credential.ts`),
 * the resolved `google` policy block (`resolveGooglePolicy`,
 * `packages/common/src/google/policy.ts`), the training confirmations of
 * #5127 and the disconnect action of #5124, but the kit depends on none of
 * those packages: ui-react maps each read onto these props, as it does for
 * every Gmail component.
 */
import type { GoogleHostTime } from "./shared.js";

/* ── Policy ─────────────────────────────────────────────────────────────── */

/** An effect class, as the policy names it. */
export type GoogleEffectClassView = "read" | "reversible" | "irreversible";

/** What a policy may say about a class or an operation. */
export type GooglePolicyModeView = "deny" | "ask" | "allow";

/**
 * The modes each class may take, least first. A read never asks (it has no
 * card), and an irreversible call never runs without one. This restates the
 * policy schema's rule (`GOOGLE_CLASS_MODES`,
 * `packages/common/src/google/policy.ts`) so that a control never offers a
 * mode the schema refuses; the host still validates every proposal.
 */
export const GOOGLE_SETTINGS_CLASS_MODES: Readonly<
  Record<GoogleEffectClassView, readonly GooglePolicyModeView[]>
> = Object.freeze({
  read: Object.freeze(["deny", "allow"] as const),
  reversible: Object.freeze(["deny", "ask", "allow"] as const),
  irreversible: Object.freeze(["deny", "ask"] as const),
});

/**
 * The modes one operation's override may take: its class's, and `allow` too
 * for `gmail.trash` (#6003), which follows its class's mode until the owner
 * sets it. This restates the schema's rule, as {@link GOOGLE_SETTINGS_CLASS_MODES} does.
 */
export const googleOperationModes = (
  operation: Pick<GoogleOperationOverrideView, "id" | "base">,
): readonly GooglePolicyModeView[] =>
  GOOGLE_SETTINGS_CLASS_MODES[operation.id === "gmail.trash" ? "reversible" : operation.base];

/** What an operation's row adds about its Allow, or null when Allow needs no more words. */
export const operationNote = (id: string): string | null =>
  id === "gmail.trash"
    ? "Allow skips the card only for mail Brain can put back. Any other trash follows its class."
    : null;

/** The policy's three class modes, as the resolved block holds them. */
export interface GooglePolicyModesView {
  read: "deny" | "allow";
  reversible: "deny" | "ask" | "allow";
  irreversible: "deny" | "ask";
}

/** One catalog operation: its id, the class whose mode it follows and its override, `null` when the policy sets none. */
export interface GoogleOperationOverrideView {
  id: string;
  base: GoogleEffectClassView;
  override: GooglePolicyModeView | null;
}

/** The part of the resolved `google` block the controls edit. */
export interface GooglePolicyView {
  modes: GooglePolicyModesView;
  /** Every catalog operation, in catalog order. */
  operations: readonly GoogleOperationOverrideView[];
  /** `gmail.send_to`, in the policy's order and spelling. */
  sendTo: readonly string[];
  /** A host without invitation editing omits this field. */
  invite?: readonly string[];
  /** `gmail.hidden_labels`, in the policy's order and spelling. */
  hiddenLabels: readonly string[];
}

/**
 * One proposed policy edit: the complete new value of the one key it
 * changes, never a delta. `modes` is the whole `google.modes` object,
 * `operations` the whole `google.operations` map (an operation with no
 * override is absent), and `send_to` and `hidden_labels` the whole
 * `google.gmail` list. `invite` replaces `google.calendar.invite`. The container hands it to the policy proposals, and
 * nothing changes until the owner approves the review.
 */
export type GooglePolicyEdit =
  | { modes: GooglePolicyModesView }
  | { operations: Record<string, GooglePolicyModeView> }
  | { invite: string[] }
  | { send_to: string[] }
  | { hidden_labels: string[] };

/** The key an edit changes. */
export type GooglePolicyField = "modes" | "operations" | "send_to" | "invite" | "hidden_labels";

export const MODE_WORDS: Record<GooglePolicyModeView, string> = {
  deny: "Deny",
  ask: "Ask",
  allow: "Allow",
};

/** Each class, as Settings names it, and what falls in it. */
export const CLASS_WORDS: Record<GoogleEffectClassView, { title: string; text: string }> = {
  read: {
    title: "Gmail and Calendar reads",
    text: "This default applies to enabled services unless you override an operation below. Google may still ask for approval.",
  },
  reversible: {
    title: "Changes Brain can reverse",
    text: "Archiving, marking, starring, labelling and saving drafts. They change only your mailbox.",
  },
  irreversible: {
    title: "Changes that can't be undone",
    text: "Sending and trashing, even where Brain can undo the trash. Each one asks on its card, or is denied.",
  },
};

/** An operation's words: the read card's short name for a read, the journal's for a write. */
const OPERATION_WORDS: Record<string, string> = {
  "calendar.calendars.list": "List calendars",
  "calendar.events.list": "List calendar events",
  "calendar.events.search": "Search the primary calendar",
  "calendar.events.get": "Read a calendar event",
  "calendar.freebusy": "Check availability",
  "gmail.search": "Mail search",
  "gmail.thread.get": "Read thread",
  "gmail.message.get": "Read email",
  "gmail.draft.get": "Read draft",
  "gmail.labels.list": "List labels",
  "gmail.modify": "Label change",
  "gmail.trash": "Trash",
  "gmail.draft.save": "Draft save",
  "gmail.draft.send": "Send",
};

/** An operation as a reader names it; an id the kit has no words for is shown as itself. */
export const operationWords = (id: string): string => OPERATION_WORDS[id] ?? id;

/* ── Account and endpoints ──────────────────────────────────────────────── */

/** One OAuth scope the connection holds or the policy needs. */
export interface GoogleScopeView {
  /** The scope as Google names it. */
  scope: string;
  granted: boolean;
  /** The policy needs it: reads need the read scope, a policy that lets Brain change mail needs the write scope. */
  needed: boolean;
}

/** The restriction a definite revocation left (#5124): its cause, when it was kept, and whether it outlives a restart. */
export interface GoogleRevocationView {
  cause: "refresh_refused" | "record_unreadable";
  at: GoogleHostTime | null;
  kept: boolean;
}

/** The connected account, as the host's availability check reports it. */
export interface GoogleAccountView {
  state: "available" | "unavailable";
  /** Why it is unavailable, as the host's reason code; null when available. */
  reason: string | null;
  /** What to do about it, in the host's words, naming the setting. Null when available. */
  detail: string | null;
  /** The connected address, or null when no token names one. */
  email: string | null;
  connectedAt: GoogleHostTime | null;
  /** Every scope granted or needed, in the host's order; null when the token could not be opened. */
  scopes: readonly GoogleScopeView[] | null;
  /** Whether the grant holds Gmail's write scope (`brain google connect --write`); null when unknown. */
  write: boolean | null;
  /** Whether the policy lets Brain change mail at all, so a grant without the write scope matters. */
  policyWrites: boolean;
  revocation: GoogleRevocationView | null;
  /** The owner's disconnect kept on this host (#5571), or null. Absent reads as null. */
  disconnect?: GoogleDisconnectRecordView | null;
}

/**
 * The owner's disconnect, kept on this host so that it outlives a restart
 * (#5571; #5599 item 36). While it is kept no Google call runs, until a
 * connect completes. `phase` is `started` (it began and did not reach its
 * end) or `ended`: its steps in the Google home ended, which says nothing of
 * the purge of the host's stores and chats that follows them. `cause` names
 * the step that did not finish, or is null. A record Brain can't read is
 * `{ phase: null, cause: "record_unreadable", at: null }`, and restricts all
 * the same. `manualStep` says how to end a grant Brain could not revoke.
 */
export interface GoogleDisconnectRecordView {
  phase: "started" | "ended" | null;
  cause: "revocation_failed" | "token_not_removed" | "record_unreadable" | null;
  at: GoogleHostTime | null;
  /** The host's words for ending a grant at Google by hand; absent or null when none is needed. */
  manualStep?: string | null;
}

/**
 * One Workspace MCP endpoint the host calls, and what its last check found:
 * it answered, it gave no usable answer, or it (or the host's credential)
 * refused the request.
 */
export interface GoogleEndpointView {
  /** `gmail` or `calendar`. */
  service: string;
  /** The endpoint's address. */
  url: string;
  state: "answering" | "not_answering" | "refused" | "unchecked";
  checkedAt?: GoogleHostTime | null;
  /**
   * For an endpoint that answered, the tools Brain uses that its catalog no
   * longer offers, as Google names them (#5599 item 33): Brain can't make the
   * calls that need them. Absent, null or empty: none.
   */
  missingTools?: readonly string[] | null;
  /**
   * For an endpoint that answered, the tools Brain uses that its catalog
   * still lists but changed, so their input no longer takes what Brain sends
   * (#5604 item 39): Brain can't make the calls that need them either. Name
   * each tool in one list only: one here is not also in `missingTools`.
   * Absent, null or empty: none.
   */
  incompatibleTools?: readonly string[] | null;
}

const SCOPE_WORDS: Record<string, string> = {
  "https://www.googleapis.com/auth/calendar": "Manage calendars and events",
  "https://www.googleapis.com/auth/calendar.readonly": "Read calendars and events",
  "https://www.googleapis.com/auth/calendar.calendarlist": "Manage your calendar list",
  "https://www.googleapis.com/auth/calendar.events": "Read and change calendar events",
  "https://www.googleapis.com/auth/calendar.freebusy": "Check availability",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly": "List your calendars",
  "https://www.googleapis.com/auth/calendar.events.readonly": "Read calendar events",
  "https://www.googleapis.com/auth/calendar.events.freebusy": "Check availability",
  "https://www.googleapis.com/auth/gmail.readonly": "Read your mail",
  "https://www.googleapis.com/auth/gmail.modify": "Change your mail",
  openid: "Sign in with Google",
  email: "See your email address",
  "https://www.googleapis.com/auth/userinfo.email": "See your email address",
};

/** A scope's words, or null when the kit has none and shows the scope itself. */
export const scopeWords = (scope: string): string | null => SCOPE_WORDS[scope] ?? null;

const SERVICE_WORDS: Record<string, string> = { gmail: "Gmail", calendar: "Calendar" };
export const serviceWords = (service: string): string => SERVICE_WORDS[service] ?? service;

/* ── Training confirmations (#5127) ─────────────────────────────────────── */

/**
 * A model provider a Google result would reach, as the host's payload names
 * it: the training warning card's recipient (`GoogleTrainingWarningCard`),
 * and the model half of a confirmation's (#5599 item 9: one type, one naming
 * table for both).
 */
export interface GoogleTrainingRecipientView {
  /** The backend that sends to it: `claude`, `pi`. */
  backend: string;
  /** The provider's policy name, for an address Brain knows that provider runs itself; null for any other. For display only. */
  vendor: string | null;
  /** The exact address (`https://host[:port]`) the backend sends to. */
  origin: string;
  /** How the account that sends is billed. */
  billing: "subscription" | "api" | "unknown";
}

/** Who a confirmation covers: a model provider, as a turn's backend names it, or a voice provider. */
export type GoogleTrainingConfirmationRecipientView =
  | ({ kind: "model" } & GoogleTrainingRecipientView)
  | { kind: "voice"; provider: string };

/** One confirmation that a recipient does not train on the owner's data, for one Google account. */
export interface GoogleTrainingConfirmation {
  id: string;
  recipient: GoogleTrainingConfirmationRecipientView;
  account: string;
  confirmedAt: GoogleHostTime;
}

const VENDORS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  groq: "Groq",
  cerebras: "Cerebras",
  fireworks: "Fireworks",
  together: "Together AI",
  moonshotai: "Moonshot AI",
  minimax: "MiniMax",
  zai: "Z.ai",
};
const BACKENDS: Record<string, string> = { claude: "Claude", pi: "Pi" };
const BILLING: Record<GoogleTrainingRecipientView["billing"], string | null> = {
  subscription: "subscription",
  api: "API key",
  unknown: null,
};
const VOICE: Record<string, string> = { "gemini-live": "Gemini Live", "gpt-live": "GPT-Live" };

/** A voice provider's name. */
export const voiceProviderName = (provider: string): string => VOICE[provider] ?? provider;

/** The host of an address, or the address itself when it does not parse. */
function hostOf(origin: string): string {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

/** A model provider as a reader names it: the provider Brain knows runs that address, or the address's host. */
export function trainingRecipientName(recipient: GoogleTrainingRecipientView): string {
  return recipient.vendor
    ? (VENDORS[recipient.vendor] ?? recipient.vendor)
    : hostOf(recipient.origin);
}

/** The recipient as the training warning names it: a model provider by `trainingRecipientName`, a voice provider by its name. */
export function trainingRecipientWords(recipient: GoogleTrainingConfirmationRecipientView): string {
  return recipient.kind === "voice"
    ? voiceProviderName(recipient.provider)
    : trainingRecipientName(recipient);
}

/** How it receives the mail: "Claude · subscription", or "Voice". */
export function trainingRouteWords(recipient: GoogleTrainingConfirmationRecipientView): string {
  if (recipient.kind === "voice") return "Voice";
  return [BACKENDS[recipient.backend] ?? recipient.backend, BILLING[recipient.billing] ?? null]
    .filter(Boolean)
    .join(" · ");
}

/* ── Disconnect (#5124) ─────────────────────────────────────────────────── */

/** One chat marked as holding Google data. */
export interface GoogleMarkedChatView {
  sessionId: string;
  title: string;
  markedAt: GoogleHostTime;
}

/** A chat an earlier disconnect retired whose cleanup has not finished (#5571); confirm continues it, with no review. */
export interface GoogleUnfinishedDeletionView {
  sessionId: string;
  /** How far its cleanup got, as the host names it: `pending`, `partial` or `unknown`. */
  cleanup: string;
}

/** What disconnect would do, as its preview lists it. */
export interface GoogleDisconnectPreview {
  /** The account it disconnects, or null when no token names one. */
  account: string | null;
  /** A definite revocation already restricts the account: nothing is sent to Google. */
  revoked: boolean;
  /**
   * A revocation record restricts the account but Brain can't read it
   * (#5124's `record_unreadable`). It proves nothing about the grant, so the
   * purge still tries to revoke it at Google; `revoked` is false then. Absent
   * reads as false.
   */
  revocationUnreadable?: boolean;
  /** Every marked chat, oldest mark first. */
  chats: readonly GoogleMarkedChatView[];
  /** The chats an earlier disconnect did not finish deleting, which confirm continues. Absent reads as none. */
  unfinished?: readonly GoogleUnfinishedDeletionView[];
  /** What confirm empties, in order. */
  purges: readonly string[];
  /** What disconnect cannot reach. */
  unreachable: readonly string[];
}

/** The owner's choice, exactly as confirm takes it: every chat the preview listed, and those of them kept. */
export interface GoogleDisconnectChoice {
  reviewed: string[];
  keep: string[];
}

/** What confirm answered. */
export interface GoogleDisconnectAnswer {
  status: "complete" | "revocation_failed" | "partial";
  revocation: {
    state: "revoked" | "already_invalid" | "already_revoked" | "no_token" | "failed";
    reason: string | null;
    manualStep: string | null;
  };
  token: "removed" | "absent" | "failed";
  /**
   * Whether the disconnect is kept in the Google home (#5571): `kept`, so
   * Google stays closed after a restart until a connect completes; `failed`,
   * a step that did not finish (the answer is then `partial`). Absent reads
   * as kept.
   */
  intent?: "kept" | "failed";
  home: { removed: readonly string[]; failed: readonly { name: string; code: string }[] };
  stores: readonly { store: string; outcome: "purged" | "failed" }[];
  /**
   * The Google writes the disconnect cancelled that may have reached Google
   * and still ran when the purge began (#5756; #5599 item 35): whether Google
   * made each is unknown, and none keeps an audit line. Absent reads as none.
   */
  unrecordedWrites?: number;
  chats: {
    deleted: readonly string[];
    kept: readonly { sessionId: string; holdsGoogleData: true }[];
    failed: readonly { sessionId: string; reason: string }[];
  };
}

/** The purge of the account's Google home: the token and its other files, which the answer reports as `token` and `home`, never as a store. */
export const HOME_PURGE = "google_home";

/**
 * The token's file in the account's Google home, as the answer's `home`
 * names it: `GOOGLE_TOKEN_FILE` (`packages/common/src/google/token/envelope.ts`),
 * which the kit does not import. A token that could not be removed is
 * reported as `token: "failed"` and also by this name in `home.failed`.
 */
export const TOKEN_FILE = "token.enc";

const PURGE_WORDS: Record<string, string> = {
  [HOME_PURGE]: "The token and the account's other Google files on this host",
  google_read_grants: "Chats' read grants",
  google_read_answers: "Google read and Calendar write confirmations",
  google_read_items: "Mail details kept to name read requests",
  google_calendar_handles: "Calendar handles and event details for approvals",
  google_read_item_gaps: "Notes of where those details are incomplete",
  google_call_events: "The record of each Google call",
  google_write_receipts: "Google write receipts in chats you delete",
  google_note_prints: "Marks that keep mail from entering notes unasked",
  google_training_confirmations: "Your confirmations about model training",
  google_inverses: "Undo records of Google changes",
  google_session_allowances: "Google changes you allowed for a chat",
  google_send_locks: "Holds on drafts waiting to be sent",
  google_remembered_approvals: "Google approvals you asked Brain to remember",
  google_sent_digests: "Marks of drafts already sent",
};

/** A store's words; one the kit has no words for is shown as itself. */
export const purgeWords = (store: string): string => PURGE_WORDS[store] ?? store;

const UNREACHABLE_WORDS: Record<string, string> = {
  provider_copies: "Copies your model and voice providers hold",
  backups: "Backups of this host",
  exports: "Exports you made",
  note_history: "Notes in your brain's git history",
  activity_records: "Other tools' calls listed in Activity",
  gmail_write_receipts: "Google write receipts in kept chats",
  turn_journals: "Turn journals",
  offline_devices: "Chats on devices that were offline",
  google_always_choices: "Always choices saved on your Google account",
};

export const unreachableWords = (place: string): string => UNREACHABLE_WORDS[place] ?? place;
