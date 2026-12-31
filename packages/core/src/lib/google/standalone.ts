/**
 * Standalone glue over the same token session, MCP reads and writes,
 * decisions and projections as the host. A disconnect kept in the home
 * (#5571), the host's or this command's own, closes Google for every later
 * command until a connect completes: status reports it, and no read or write
 * reaches Google. So does a connect that started replacing the token and has
 * not published its connection (`connect_incomplete`, #5594), whichever grant
 * the file holds, or one whose token another connect's marker does not name
 * (#5612), and a connection marker that cannot be read
 * (`connection_marker_unreadable`, #5612).
 */
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import {
  CALENDAR_WRITE_SCOPE,
  calendarReadOperations,
  decideGoogleCall,
  googleAccountsMatch,
  googleOperationOf,
  isGoogleAccountAddress,
  parseGoogleToolCall,
  GMAIL_TOOL_NAMES,
  GooglePreparationError,
  type GoogleError,
  type GooglePolicy,
  type GoogleDecisionFacts,
} from "@schlessera/brain-common/internal/google-operations";
import {
  createGmailReads,
  GMAIL_SEARCH_TOO_LARGE,
  createGoogleMcpClient,
  gmailHiddenLabels,
  GMAIL_CONFIRMATION_NOT_SHOWN,
  prepareGmailDraft,
  prepareGmailModify,
  type GmailModifyPartial,
  type McpFetch,
} from "@schlessera/brain-common/internal/google-mcp";
import {
  googleBrainId,
  googleLedgerPath,
  openGoogleLedger,
  unknownGmailMessagesInverse,
} from "@schlessera/brain-common/internal/google-ledger";
import { acquireLock } from "../compute/lock.js";
import {
  createGoogleTokenReader,
  createGoogleTokenSession,
  googleConnectionProblem,
  GOOGLE_GMAIL_WRITE_SCOPE,
  googleGrantDigest,
  googleHomePurgeNames,
  GOOGLE_MANUAL_REVOKE_URL,
  GOOGLE_TOKEN_FILE,
  completeGoogleDisconnectPurge,
  googleDisconnectPurge,
  googleTokenKeyProblem,
  purgeGoogleHome,
  readGoogleDisconnectIntent,
  readGoogleGeneration,
  readGoogleRevocation,
  readGoogleTokenFile,
  reviseGoogleDisconnectIntent,
  revokeGoogleGrant,
  startedGoogleDisconnect,
  writeGoogleDisconnectIntent,
  writeGoogleRevocation,
  type GoogleDisconnectIntentRead,
  type GoogleDisconnectPurge,
  type GoogleTokenFetch,
  type GoogleTokenReader,
  type GoogleTokenRecord,
  type GoogleTokenSessionOptions,
} from "@schlessera/brain-common/internal/google-token";
import { resolveEnv } from "../../config/env.js";
import { checkGovernancePolicy, type GovernancePolicyCheck } from "../governance-policy.js";
import { checkGoogleHome, selectGoogleHome, type GoogleHomeSelection } from "./home.js";
import {
  connectGoogleOAuth,
  GoogleConnectError,
  googleConnectScopes,
  googleConfirmDisconnectAgain,
  googleLedgerRun,
  googleReadScopes,
  googleScopeDifference,
  type GoogleOAuthDeps,
} from "./oauth.js";
import {
  googleApproval,
  googleDisconnectConfirm,
  googleTerminal,
  googleThreadListing,
  inert,
  type GoogleDisconnectConfirm,
  type GoogleDisconnectPlan,
  type GoogleTerminal,
} from "./approval.js";

import {
  calendarBriefing,
  standaloneCalendar,
  type CliCalendarInput,
  type CliCalendarOperation,
} from "./calendar.js";

export type GoogleReadCommand =
  | "gmail.search"
  | "gmail.thread.get"
  | "gmail.message.get"
  | "gmail.draft.get"
  | "gmail.labels.list";
type GoogleWriteCommand = "gmail.modify" | "gmail.draft.save" | "gmail.draft.send" | "gmail.trash";
type GoogleCliOperation =
  | "status"
  | "connect"
  | "disconnect"
  | "approvals"
  | "revoke"
  | "writes"
  | GoogleReadCommand
  | CliCalendarOperation
  | GoogleWriteCommand;
export type GoogleEnvelope =
  | { ok: true; operation: GoogleCliOperation; data: unknown }
  | {
      ok: false;
      operation: GoogleCliOperation;
      error: GoogleError;
      partial?: GmailModifyPartial;
      /**
       * A draft write whose outcome is unknown after Google answered with this draft id, never verified (#4213),
       * or one Google confirmed whose undo record could not be kept (#5577).
       */
      draft_id?: string;
    };

/**
 * What `brain google` prints for a value (#6039): pretty JSON, with the terminal controls JSON leaves raw (C1
 * controls, format characters, line and paragraph separators) spelled as JSON escapes, so a consumer that parses it
 * gets the original values. A read's result is fitted to the budget as this prints its envelope.
 */
export const printedGoogleJson = (value: unknown): string =>
  JSON.stringify(value, null, 2).replace(/[\u0080-\u009f\p{Cf}\u2028\u2029]/gu, inert);

interface GoogleStatus {
  state: "available" | "unavailable";
  reason: string | null;
  boundary: "standalone" | "host";
  statement: string | null;
  home: {
    path: string;
    source: GoogleHomeSelection["source"];
    exists: boolean;
    ok: boolean;
    reason: string | null;
    hostCheck: "not_checked" | null;
  };
  token: { path: string; present: boolean; opens: boolean; reason: string | null };
  account: { email: string; subject?: string } | null;
  /**
   * `missing` is against the reads' `required` set; `broader` against what
   * either connect asks for. `write`: whether the grant holds Gmail's write
   * scope (`connect --write`, #5518); null when the record did not open.
   */
  scopes: {
    granted: string[] | null;
    required: string[];
    missing: string[];
    broader: string[];
    write: boolean | null;
    calendarWrite: boolean | null;
    warning: string | null;
  };
  connectedAt: string | null;
  /**
   * Why the account is restricted after Google refused its refresh as revoked
   * (#5124), or null. `record_unreadable`: a kept record is there but cannot
   * be read, which restricts too. Connect clears it.
   */
  revocation: {
    cause: "refresh_refused" | "record_unreadable";
    at: string | null;
    kept: boolean;
  } | null;
  /**
   * The owner's disconnect kept in the home (#5571), or null. While it is
   * there, readable or not, the reason is `disconnected` and no command
   * reaches Google; connect clears it. `cause` names a step the disconnect
   * did not finish, or `record_unreadable`. `purge` says whether its purge
   * finished and where to confirm it again when it did not, or when that is
   * unknown (#5974); `message` says so in words, null once complete.
   */
  disconnect: {
    phase: "started" | "ended" | null;
    cause: "revocation_failed" | "token_not_removed" | "record_unreadable" | null;
    at: string | null;
    purge: GoogleDisconnectPurge & { message: string | null };
  } | null;
  policy: {
    status: GovernancePolicyCheck["status"];
    enabled: boolean;
    account: string | null;
    services: string[];
    read: GooglePolicy["modes"]["read"];
    standalone_reversible: GooglePolicy["standalone"]["reversible"];
  };
}
const GOOGLE_STANDALONE_STATEMENT =
  "A local agent with shell access runs as you and is inside this boundary: it can read your token store. " +
  "brain google enforces policy only for calls made through brain google.";

export interface StandaloneGoogleOptions {
  root: string;
  env?: Readonly<Record<string, string | undefined>>;
  oauth?: GoogleOAuthDeps;
  fetch?: McpFetch;
  tokenFetch?: GoogleTokenFetch;
  terminal?: GoogleTerminal | null;
  /** Disconnect's confirmation; null answers that nobody can be asked. Default the controlling terminal. */
  confirm?: GoogleDisconnectConfirm | null;
  stderr?: (line: string) => void;
  /** @internal Test-only: the token file reader, so a test can see disconnect drop its decrypted record (#5571). Production creates its own. */
  tokenReader?: GoogleTokenReader;
}
export interface GoogleConnectInput {
  address?: string;
  write: boolean;
  remote: boolean;
  authUrl?: string;
  credentials?: string;
}
/**
 * What `brain google disconnect` cannot reach, in a stable order, each named as the host's disconnect names it where
 * it has one (`GOOGLE_DISCONNECT_UNREACHABLE`, `packages/ui-server/src/google/disconnect.ts`): copies a local agent's
 * model provider holds of what it read, backups, exports, notes' git history, what `brain google` printed or the
 * owner saved, and, additively since #5604, an Always choice saved on the Google account, which applies to a local
 * agent's writes as to the host's.
 */
const GOOGLE_STANDALONE_UNREACHABLE = [
  "provider_copies",
  "backups",
  "exports",
  "note_history",
  "command_output",
  "google_always_choices",
] as const;
/** `brain google disconnect`'s data (#5124). */
export interface GoogleDisconnectData {
  /**
   * `complete`, `revocation_failed` (the home is empty, but the grant may stand at Google), or `partial` (a file stayed, or the
   * disconnect could not be kept in the home: `intent: "failed"`, #5571).
   */
  status: "complete" | "revocation_failed" | "partial";
  account: string | null;
  home: string;
  revocation: {
    state: "revoked" | "already_invalid" | "already_revoked" | "no_token" | "failed";
    reason: string | null;
    manualStep: string | null;
  };
  token: "removed" | "absent" | "failed";
  /**
   * Whether the disconnect is kept in the home (#5571), so every later
   * command refuses until a connect completes: `kept`, `failed` when it could
   * not be written (the disconnect is then `partial`), or null when there is
   * no home to keep it in.
   */
  intent: "kept" | "failed" | null;
  removed: string[];
  failed: { name: string; code: string }[];
  /**
   * The ledger stores it empties for the account (#5128): `google_standalone_inverses`, the inverses this
   * command's writes keep in `BRAIN_GOOGLE_LEDGER`, an `unknown` one included; none without that ledger.
   * `failed` makes the disconnect `partial`.
   */
  stores: { store: "google_standalone_inverses"; outcome: "purged" | "failed" }[];
  /**
   * The ledger the kept disconnect's purge still waits for (#5775), when every store this run lists was emptied but
   * the purge is for a ledger this run did not empty: its resolved `path` (null when the record names none, so the
   * one the writes used), and a `message` naming the run that finishes it. The disconnect is then `partial`, and
   * connect refuses. Null otherwise.
   */
  pendingLedger: { path: string | null; message: string } | null;
  unreachable: string[];
}
/**
 * @internal What `brain google status --catalog` reuses (#5604): status's answer, and tokens for the connection that
 * answer judged available and no other (its grant, account and connection time). Each token comes from a token
 * session over the inspection status runs, which reads the token file first and then the kept revocation, the
 * disconnect and the connection marker, so a restriction raised while the token is read stops it before any refresh.
 */
export interface GoogleInspection {
  status: GoogleEnvelope;
  /** The MCP transport this command was built with: a test's loopback server; production calls Google's endpoints. */
  fetch?: McpFetch;
  accessToken(signal?: AbortSignal): Promise<string>;
  onInvalidToken(signal?: AbortSignal): Promise<boolean>;
}
export interface StandaloneGoogle {
  calendar(input: CliCalendarInput): Promise<GoogleEnvelope>;
  briefing(now: number): ReturnType<typeof calendarBriefing>;
  write(operation: GoogleWriteCommand, input: unknown): Promise<GoogleEnvelope>;
  status(): Promise<GoogleEnvelope>;
  /** @internal Status's answer, and token access bound to the connection it judged (#5604). */
  inspection(): Promise<GoogleInspection>;
  connect(input: GoogleConnectInput): Promise<GoogleEnvelope>;
  /** Revokes the grant, then empties the standalone home, after the owner confirms or with `yes`. Refuses a host home. */
  disconnect(input: { yes: boolean }): Promise<GoogleEnvelope>;
  read(operation: GoogleReadCommand, input: unknown): Promise<GoogleEnvelope>;
}
/** The tool each standalone write command validates its input with. */
const WRITE_TOOLS = {
  "gmail.modify": GMAIL_TOOL_NAMES.modify,
  "gmail.draft.save": GMAIL_TOOL_NAMES.draft,
  "gmail.draft.send": GMAIL_TOOL_NAMES.send,
  "gmail.trash": GMAIL_TOOL_NAMES.trash,
} as const satisfies Record<GoogleWriteCommand, string>;
const FACTS: GoogleDecisionFacts = {
  principal: "owner",
  posture: "standalone",
  tainted: false,
  routing: "allowed",
  card_available: false,
  turn_reversible_items: 0,
};
const refusal = (
  operation: GoogleCliOperation,
  reason: string,
  message: string,
): GoogleEnvelope => ({ ok: false, operation, error: { code: "unavailable", reason, message } });
const refused = (operation: GoogleCliOperation, error: GoogleError): GoogleEnvelope => ({
  ok: false,
  operation,
  error,
});
const failure = (code: GoogleError["code"], reason: string, message: string): GoogleError => ({
  code,
  reason,
  message,
});
/** How long a standalone inverse is kept: seven days (plan §7). */
const INVERSE_LIFETIME_MS = 604_800_000;
/** A dispatched write the ledger could not settle: Google made the change, and its undo record is missing. */
const UNRECORDED_CHANGE =
  "Gmail made this change, but its undo record could not be kept in the ledger. Do not repeat it.";
const UNRECORDED_PART =
  "Gmail made part of this change, but its undo record could not be kept in the ledger. The partial result lists what changed.";
/** A write the ledger could not settle that confirmed no change (#5577): only the missing record is stated. */
const UNRECORDED_STOP = "Its record could not be kept in the ledger, so it has no undo.";
const UNRECORDED_NOOP =
  "No message needed this change, so nothing was sent, but its record could not be kept in the ledger.";
/**
 * A settlement that reported a failure whose read-back failed too (#5604 item 60): its commit may have landed, so the
 * record's state is unknown, never claimed lost. A partial write's fallback that kept its record unknown says the same
 * (#5604 item 74).
 */
const UNREAD_CHANGE =
  "Gmail made this change, but the state of its undo record is unknown: the ledger may hold it. Do not repeat it.";
const UNREAD_STOP = "The state of its record is unknown: the ledger may hold it.";
const UNREAD_PART =
  "Gmail made part of this change, but the state of its undo record is unknown: the ledger may hold it. The partial result lists what changed.";
const UNREAD_NOOP =
  "No message needed this change, so nothing was sent, but the state of its record is unknown: the ledger may hold it.";

/**
 * A stopped write whose settlement failed (#5577). A confirmed change whose
 * next call then failed definitely is answered as the change whose undo
 * record is missing. Otherwise the write keeps its own answer, its
 * uncertainty included, and adds that the record is missing; a change is
 * claimed only where one was confirmed. When the record could not be read
 * back, or a fallback kept it unknown (`unread`), its state is unknown rather
 * than missing (#5604 items 60 and 74).
 */
function unsettled(error: GoogleError, changed: number, unread = false): GoogleError {
  const part = unread ? UNREAD_PART : UNRECORDED_PART;
  if (changed > 0 && error.code !== "outcome_unknown")
    return failure("unavailable", "recording_unavailable", part);
  return {
    ...error,
    message: `${error.message} ${changed > 0 ? part : unread ? UNREAD_STOP : UNRECORDED_STOP}`,
  };
}

/**
 * A connection's identity, as the token session keys it (`connectionOf`,
 * `packages/common/src/google/token/session.ts`): its grant's digest, its account and when it was connected. A
 * reconnect is another connection, even of the same account.
 */
const connectionOf = (record: GoogleTokenRecord) =>
  JSON.stringify([
    googleGrantDigest(record),
    record.account.email,
    record.account.subject ?? null,
    record.connectedAt,
  ]);
/** The kept disconnect's purge as `status` reports it, with where to confirm it again in words (#5974). */
function purgeStatus(
  kept: Exclude<GoogleDisconnectIntentRead, { state: "none" }>,
): NonNullable<GoogleStatus["disconnect"]>["purge"] {
  const purge = googleDisconnectPurge(kept),
    where = googleConfirmDisconnectAgain(kept);
  const message =
    where === null
      ? null
      : purge.state === "unfinished"
        ? `The disconnect's purge did not finish, so some of what Google gave may still be stored. Confirm the disconnect again ${where}.`
        : `Whether the disconnect's purge finished is unknown. Confirm the disconnect again ${where}.`;
  return { ...purge, message };
}

/**
 * Disconnect's purge of the account's standalone inverses (#5128), every one when the account is unknown, under
 * the write mutex, so a write that holds it finishes before its row goes. The mutex comes first: the ledger's first
 * write may hold it before it has created the ledger, so only one still missing under the mutex holds none. A
 * write that takes the mutex after the disconnect was kept refuses before it opens the ledger. `failed` when the
 * ledger or its mutex is refused or busy, or a row it selects remains. A purge that committed before the ledger
 * failed to close keeps its own outcome, and `report` is told of the close (#5604 item 34).
 * `path` is the ledger as disconnect resolved it, the one its record names: it is never resolved from the setting
 * again, and one that now leads elsewhere through a link is `failed` (#5989).
 */
async function purgeStandaloneInverses(
  path: string,
  root: string,
  account: string | null,
  report: (message: string) => void,
): Promise<"purged" | "failed"> {
  try {
    const lock = await writeLock(`${path}.write-lock.sqlite`);
    if (!lock) return "failed";
    try {
      if (googleLedgerPath(path, root) !== path) return "failed";
      if (!existsSync(path)) return "purged";
      const ledger = openGoogleLedger(path, report);
      try {
        return ledger.purge("standalone_inverses", account) === 0 ? "purged" : "failed";
      } finally {
        ledger.close();
      }
    } finally {
      lock.release();
    }
  } catch {
    return "failed";
  }
}

/**
 * The standalone write mutex beside the ledger. Its inode must not be
 * replaceable by another local user, and a corrupt one is never unlinked:
 * another process may hold it, and replacing it would make two writers.
 */
async function writeLock(path: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const uid = process.getuid?.() ?? 0,
    directory = lstatSync(dirname(path));
  const unsafe = () =>
    new GooglePreparationError(
      failure(
        "unavailable",
        "write_lock_unsafe",
        "The Google ledger lock requires a host-owned directory not writable by others and a private, singly linked regular file.",
      ),
    );
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o022) !== 0)
    throw unsafe();
  try {
    closeSync(
      openSync(
        path,
        constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW,
        0o600,
      ),
    );
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
  }
  const file = lstatSync(path);
  if (!file.isFile() || file.uid !== uid || file.nlink !== 1 || (file.mode & 0o077) !== 0)
    throw unsafe();
  try {
    return await acquireLock(path, 30_000);
  } catch (cause) {
    if (["SQLITE_NOTADB", "SQLITE_CORRUPT"].includes((cause as { code?: string }).code ?? ""))
      throw new GooglePreparationError(
        failure(
          "unavailable",
          "write_lock_corrupt",
          "The Google write mutex is corrupt. Stop all writers using this ledger, then remove only its .write-lock.sqlite file and retry. Replacing a possibly held lock automatically would allow concurrent writes.",
        ),
      );
    throw cause;
  }
}

export function createStandaloneGoogle(options: StandaloneGoogleOptions): StandaloneGoogle {
  const env = options.env ? resolveEnv(options.env as NodeJS.ProcessEnv) : resolveEnv();
  const selection = selectGoogleHome(env.google),
    reader = options.tokenReader ?? createGoogleTokenReader();
  const key = selection.kind === "host" ? env.google.hostTokenKey : env.google.tokenKey;
  const keyName =
    selection.kind === "host" ? "BRAIN_UI_GOOGLE_TOKEN_KEY" : "BRAIN_GOOGLE_TOKEN_KEY";
  const stderr = options.stderr ?? console.error;
  const homeCheck = () =>
    checkGoogleHome(selection.path, options.root, { rootUid: env.google.rootUid });
  function usableHome() {
    const check = homeCheck();
    if (!check.ok) throw new GoogleConnectError(check.reason, check.detail);
    if (selection.kind === "host" && !check.exists)
      throw new GoogleConnectError(
        "home_missing",
        "BRAIN_UI_GOOGLE_HOME must exist before the server boots. Create it with the server's required placement and permissions before starting the server.",
      );
    const problem = googleTokenKeyProblem(key);
    if (problem)
      throw new GoogleConnectError(
        problem,
        `${keyName} is ${problem === "token_key_unset" ? "not set" : "shorter than 32 characters"}. ${selection.kind === "host" ? "Run connect with the same BRAIN_UI_GOOGLE_TOKEN_KEY the server runs with. A different key makes the server report token_key_mismatch." : "Generate one with `openssl rand -base64 32`, set it, and connect the account."}`,
      );
    return check;
  }
  async function inspect() {
    const check = checkGovernancePolicy(options.root),
      policy = check.effective.google;
    const home = homeCheck(),
      problem = googleTokenKeyProblem(key);
    const loaded = home.ok && !problem ? await reader.read(home.path, key!) : null;
    const record = loaded?.ok ? loaded.record : null;
    // A refusal kept beside the token restricts after a restart too; one that cannot be read restricts as well (#5124).
    const kept = record && home.ok ? readGoogleRevocation(home.path, record) : null;
    const revocation: GoogleStatus["revocation"] =
      kept?.state === "revoked"
        ? { cause: "refresh_refused", at: kept.revocation.at, kept: true }
        : kept?.state === "unknown"
          ? { cause: "record_unreadable", at: null, kept: true }
          : record && session.revoked(record)
            ? { cause: "refresh_refused", at: null, kept: false }
            : null;
    // The owner's disconnect, kept in the home: it closes Google whatever the token file holds (#5571).
    const intent = home.ok ? readGoogleDisconnectIntent(home.path) : null;
    const disconnect: GoogleStatus["disconnect"] =
      intent === null || intent.state === "none"
        ? null
        : {
            ...(intent.state === "kept"
              ? { phase: intent.intent.phase, cause: intent.intent.cause, at: intent.intent.at }
              : { phase: null, cause: "record_unreadable" as const, at: null }),
            purge: purgeStatus(intent),
          };
    // A connect that has not published its connection (#5594), or not for this token (#5612): its token, or the one
    // before it, is not used yet. Neither is any token while the marker that would say so cannot be read (#5612).
    const connection = home.ok ? googleConnectionProblem(home.path, record ?? undefined) : null;
    const required = googleReadScopes(policy.services),
      granted = record?.scopes ?? [];
    const { missing } = googleScopeDifference(granted, required),
      { broader } = googleScopeDifference(granted, googleConnectScopes(policy.services, true));
    const reason = !check.ok
      ? "policy_invalid"
      : !policy.enabled
        ? "not_enabled"
        : policy.account === null
          ? "no_account"
          : !policy.services.length
            ? "service_not_enabled"
            : !home.ok
              ? home.reason
              : disconnect
                ? "disconnected"
                : (problem ??
                  (loaded && !loaded.ok ? loaded.reason : null) ??
                  (record && !googleAccountsMatch(policy.account, record.account.email)
                    ? "account_mismatch"
                    : null) ??
                  (revocation ? "revoked" : null) ??
                  (missing.length ? "scopes_missing" : null) ??
                  connection);
    const data: GoogleStatus = {
      state: reason ? "unavailable" : "available",
      reason,
      boundary: selection.kind,
      statement:
        selection.kind === "standalone"
          ? GOOGLE_STANDALONE_STATEMENT
          : "This CLI checks home placement and permissions only. It does not check the host's worker masks, mounts or boot-time home identity: the server fixes those at boot and checks the home's placement on every use.",
      home: {
        path: selection.path,
        source: selection.source,
        exists: existsSync(selection.path),
        ok: home.ok,
        reason: home.ok ? null : home.reason,
        hostCheck: selection.kind === "host" ? "not_checked" : null,
      },
      token: {
        path: join(selection.path, GOOGLE_TOKEN_FILE),
        present: home.ok && existsSync(join(selection.path, GOOGLE_TOKEN_FILE)),
        opens: record !== null,
        reason: !home.ok ? home.reason : (problem ?? (loaded && !loaded.ok ? loaded.reason : null)),
      },
      account: record?.account ?? null,
      scopes: {
        granted: record?.scopes ?? null,
        required,
        missing,
        broader,
        calendarWrite: record ? granted.includes(CALENDAR_WRITE_SCOPE) : null,
        write: record ? granted.includes(GOOGLE_GMAIL_WRITE_SCOPE) : null,
        warning: broader.length
          ? "The token grants scopes beyond the ones brain google connect asks for. Connect the account again."
          : null,
      },
      connectedAt: record?.connectedAt ?? null,
      revocation,
      disconnect,
      policy: {
        status: check.status,
        enabled: policy.enabled,
        account: policy.account,
        services: [...policy.services],
        read: policy.modes.read,
        standalone_reversible: policy.standalone.reversible,
      },
    };
    return { data, record, policy };
  }
  /**
   * The token `inspect` judges available, read again on every load: the token file first, then every record that
   * restricts it. With `connection`, only that connection's (#5604): a reconnect since is `connection_changed`.
   */
  const available = async (connection?: string, services?: string[]) => {
    const { data, record } = await inspect();
    if (data.state !== "available" || !record)
      return { ok: false as const, reason: data.reason ?? "token_missing" };
    if (services?.some((service) => !data.policy.services.includes(service)))
      return { ok: false as const, reason: "service_not_enabled" };
    if (connection !== undefined && connectionOf(record) !== connection)
      return { ok: false as const, reason: "connection_changed" };
    return { ok: true as const, record };
  };
  const tokenSession = (load: GoogleTokenSessionOptions["load"]) =>
    createGoogleTokenSession({
      load,
      ...(options.tokenFetch ? { fetch: options.tokenFetch } : {}),
      // Google refused the grant: kept beside the token, so the next command makes no Google call either.
      persistRevocation: (record) => {
        const check = homeCheck();
        if (!check.ok) throw new Error(check.reason);
        writeGoogleRevocation(check.path, record, new Date());
      },
      report: (event) => {
        if (event.kind === "revoked")
          try {
            stderr(
              "Google refused to refresh the connected account's access: it was revoked. Run brain google disconnect, or connect again.",
            );
          } catch {
            /* Diagnostic only. */
          }
      },
    });
  const session = tokenSession(() => available());
  /**
   * Every token session an inspection opened in this process (#5604): a disconnect forgets them with the service's own
   * session, so none keeps a token or a refresh in flight after it. No `brain google` command holds both today (status
   * `--catalog` and disconnect are separate processes); a caller that keeps one service for both, as a test does, does.
   * Held weakly, so an inspection its caller dropped is collected with its tokens instead of staying here.
   */
  const inspections = new Set<WeakRef<ReturnType<typeof tokenSession>>>();
  // A grant can cover both services even after the policy drops one. Bind
  // each read request, including an approval retry, to the admission policy and
  // connection. A reconnect of the same account is a new connection too.
  function admittedRead(connection: string, policy: GooglePolicy) {
    return (next: GoogleTokenRecord) => {
      const check = checkGovernancePolicy(options.root);
      return (
        connectionOf(next) === connection &&
        check.ok &&
        JSON.stringify(check.effective.google) === JSON.stringify(policy)
      );
    };
  }
  function calendarConnection(record: GoogleTokenRecord, policy: GooglePolicy) {
    const bound = admittedRead(connectionOf(record), policy);
    const client = createGoogleMcpClient({
      account: policy.account!,
      server: "calendar",
      fetch: options.fetch,
      accessToken: (signal) => session.accessToken(signal, undefined, undefined, bound),
      onInvalidToken: (signal) => session.onInvalidToken(signal, undefined, bound),
      approve: googleApproval(options.terminal === undefined ? googleTerminal : options.terminal),
    });
    return { client, account: policy.account!, policy, facts: FACTS };
  }
  return {
    async calendar(input) {
      const { data, record, policy } = await inspect();
      if (data.state !== "available" || !record)
        return refusal(
          calendarReadOperations[input.target],
          data.reason ?? "token_missing",
          "The Google credential is unavailable. Run brain google status for the reason.",
        );
      return standaloneCalendar(
        input,
        calendarConnection(record, policy),
        { secret: key!, brain: googleBrainId(options.root), connection: connectionOf(record) },
        printedGoogleJson,
      );
    },
    async briefing(now) {
      const check = checkGovernancePolicy(options.root);
      if (
        !check.ok ||
        !check.effective.google.enabled ||
        !check.effective.google.services.includes("calendar")
      )
        return;
      const { data, record, policy } = await inspect();
      if (data.state !== "available" || !record || !policy.services.includes("calendar")) return;
      return calendarBriefing(now, calendarConnection(record, policy), printedGoogleJson);
    },
    /**
     * The reversible writes (#4213): `gmail.modify` and a draft create, card-less
     * under `google.standalone.reversible: allow`, with the inverse committed in
     * the private ledger before Google is called, and each message a modify
     * changed recorded before its next call (#5520). A terminal shows no card, so a
     * draft update, which escalates without the host's snapshot store, refuses
     * (plan §10), and Google's confirmation of a write is always declined. A
     * send is irreversible, and so is a trash here, where nothing proves its
     * undo (#6003), so the decision refuses them
     * (`policy_denied/standalone_irreversible`) before any credential, ledger
     * or request (#4214). The server's home refuses `host_home`, as
     * disconnect does, before the credential, the ledger or any request: an
     * undo record kept through it would be out of both disconnects' reach
     * (#5128). Under the write lock the connection is read again before
     * anything is sent or the ledger opened: a disconnect kept since refuses
     * `disconnected`, another connection `connection_changed` (#5128).
     */
    async write(operation, input) {
      const call = parseGoogleToolCall(WRITE_TOOLS[operation], input);
      if (!call.ok) return refused(operation, call.error);
      if (call.call.operation !== operation)
        return refused(
          operation,
          failure(
            "invalid_input",
            "operation_mismatch",
            "The input names a different operation than the call.",
          ),
        );
      if (call.call.tool === GMAIL_TOOL_NAMES.draft && call.call.input.action === "reply")
        return refused(
          operation,
          failure(
            "policy_denied",
            "standalone_reply_unsupported",
            "brain google does not compose replies; reply from a hosted conversation.",
          ),
        );
      const load = () => {
        const check = checkGovernancePolicy(options.root);
        return { check, policy: check.effective.google };
      };
      const { check, policy } = load();
      if (!check.ok)
        return refusal(operation, "policy_invalid", "The governance policy could not be read.");
      // Every step but the targets' labels, before any credential, ledger or request.
      const gate = decideGoogleCall(
        { ...policy, gmail: { ...policy.gmail, hidden_labels: [] } },
        { operation, input: call.call.input },
        FACTS,
      );
      if (gate.outcome !== "admitted")
        return refused(
          operation,
          gate.outcome === "refused"
            ? gate.error
            : failure("policy_denied", "needs_card", "brain google cannot ask for approval."),
        );
      // The decision never admits an irreversible call here; nothing but a modify or a draft save runs past it.
      if (call.call.tool !== GMAIL_TOOL_NAMES.modify && call.call.tool !== GMAIL_TOOL_NAMES.draft)
        throw new Error("brain google admitted an irreversible write");
      // The server's disconnect never purges this command's undo records, and brain google disconnect refuses the server's home (#5128).
      if (selection.kind === "host")
        return refusal(
          operation,
          "host_home",
          "BRAIN_UI_GOOGLE_HOME is the server's home: an undo record this command keeps for a write through it would be out of reach of both the server's disconnect and brain google disconnect. " +
            "Make the change in a hosted conversation, or write through a standalone home connected with brain google connect --write. Nothing was sent.",
        );
      if (!env.googleLedger)
        return refusal(
          operation,
          "ledger_unset",
          "Set BRAIN_GOOGLE_LEDGER outside the brain to record the inverse before a write.",
        );
      const inspected = await inspect(),
        { data } = inspected;
      if (data.state !== "available" || !data.account || !inspected.record)
        return refusal(
          operation,
          data.reason ?? "token_missing",
          "The Google credential is unavailable. Run brain google status for the reason.",
        );
      const connection = connectionOf(inspected.record);
      // A read-only connection: refused before the ledger, its lock or any request (#5518).
      if (data.scopes.write !== true)
        return refusal(
          operation,
          "write_scope_missing",
          "This Google account was connected without Gmail write access; nothing was sent. Run brain google connect --write to grant it.",
        );
      const account = data.account.email.toLowerCase();
      // The check under the lock below covers the wait for the lock; this covers every token after it (#5340).
      // Writes already recheck the full policy at dispatch and report
      // policy_changed with any partial progress. Keep the token guard here
      // limited to the original connection and continued Gmail access.
      const admitted = (next: GoogleTokenRecord) => {
        const current = load();
        return (
          connectionOf(next) === connection &&
          current.check.ok &&
          current.policy.services.includes("gmail")
        );
      };
      const client = createGoogleMcpClient({
        account: policy.account!,
        server: "gmail",
        fetch: options.fetch,
        accessToken: (signal) => session.accessToken(signal, undefined, undefined, admitted),
        onInvalidToken: (signal) => session.onInvalidToken(signal, undefined, admitted),
        approve: googleApproval(options.terminal === undefined ? googleTerminal : options.terminal),
      });
      let release: (() => void) | undefined,
        ledger: ReturnType<typeof openGoogleLedger> | undefined;
      let id: string | undefined,
        dispatched = false,
        settled = false;
      try {
        const path = googleLedgerPath(env.googleLedger, options.root);
        const lock = await writeLock(`${path}.write-lock.sqlite`);
        if (!lock)
          return refusal(
            operation,
            "write_busy",
            "Another standalone Google write is running; try again when it finishes.",
          );
        release = () => lock.release();
        // Disconnect purges under this lock (#5128): the connection is read again before any request, settlement or
        // record, so a write that waited for the lock never acts after a disconnect kept since, or on another connection.
        const locked = await inspect();
        if (locked.data.state !== "available" || !locked.record)
          return refusal(
            operation,
            locked.data.reason ?? "token_missing",
            "The Google credential is unavailable. Run brain google status for the reason.",
          );
        if (connectionOf(locked.record) !== connection)
          return refusal(
            operation,
            "connection_changed",
            "The Google connection changed while this write waited for the write lock. Nothing was sent; run it again.",
          );
        // A failure to close the ledger after an operation is told on stderr; the operation's own outcome stands (#5604 item 34).
        ledger = openGoogleLedger(path, stderr);
        // Under the lock no other standalone write runs, and this one has no row yet: every prepared row died before it settled (#5520, #5577).
        const interrupted = ledger.settleInterruptedStandalone();
        if (interrupted.settled > 0) {
          try {
            stderr(
              `Google writes: settled ${interrupted.settled} interrupted Gmail ${interrupted.settled === 1 ? "write" : "writes"} as unknown.`,
            );
          } catch {
            /* An owner diagnostic cannot change the write. */
          }
        }
        // One unreadable record stops nothing: it is kept as stored and named once (#5592), and why and when it was set
        // aside stay beside it in the ledger (#5604).
        for (const unreadable of interrupted.unreadable) {
          try {
            stderr(
              `Google writes: interrupted Gmail write ${unreadable} has an unreadable record; it was settled unknown with its record kept as stored.`,
            );
          } catch {
            /* An owner diagnostic cannot change the write. */
          }
        }
        const ctx = {
          client,
          account,
          hiddenLabels: gmailHiddenLabels(policy),
          // A modify's thread target stops being read at the lower per-call limit (#6053).
          itemsPerCall: policy.limits.items_per_call,
          signal: new AbortController().signal,
        };
        const prepared =
          call.call.tool === GMAIL_TOOL_NAMES.modify
            ? await prepareGmailModify(ctx, call.call.input)
            : await prepareGmailDraft(
                ctx,
                call.call.input as Parameters<typeof prepareGmailDraft>[1],
                { createdByBrainKit: false, fingerprint: null },
              );
        /** The full decision with the pre-read facts, under the policy as it reads now. */
        const decide = (): GoogleError | null => {
          const current = load();
          // The pre-reads went to Google, so this says only what holds either way (#5563).
          if (!current.check.ok || JSON.stringify(current.policy) !== JSON.stringify(policy))
            return failure(
              "policy_denied",
              "policy_changed",
              "The policy changed before dispatch; nothing was changed.",
            );
          const decision = decideGoogleCall(
            current.policy,
            { operation, input: call.call.input, facts: prepared.classificationFacts },
            { ...FACTS, ...prepared.facts },
          );
          return decision.outcome === "admitted"
            ? null
            : decision.outcome === "refused"
              ? decision.error
              : failure("policy_denied", "needs_card", "brain google cannot ask for approval.");
        };
        const refusal_ = decide();
        if (refusal_) return refused(operation, refusal_);
        id = randomUUID();
        const at = Date.now();
        ledger.prepareStandalone({
          id,
          brain_id: googleBrainId(options.root),
          account_identity: account,
          operation: operation as "gmail.modify" | "gmail.draft.save",
          inverse: prepared.inverse.inverse,
          precondition: prepared.inverse.precondition,
          created_at: at,
          expires_at: at + INVERSE_LIFETIME_MS,
        });
        let dispatches = 0,
          checked = false;
        const result = await prepared.execute({
          admit: () => {
            if (settled || dispatches >= prepared.dispatches)
              return failure(
                "policy_denied",
                "admission_closed",
                "This write's admission is closed.",
              );
            const failed = decide();
            if (failed) return failed;
            dispatches++;
            dispatched = true;
            return null;
          },
          // A write that needs no request still passes the same decision once.
          check: () => {
            if (settled || checked || prepared.dispatches !== 0)
              return failure(
                "policy_denied",
                "admission_closed",
                "This write's admission is closed.",
              );
            const failed = decide();
            if (failed) return failed;
            checked = true;
            return null;
          },
          // Each changed message is recorded before the next call (#5520).
          changed: async (messageId) => {
            if (settled || !dispatched || !id)
              throw new Error("No prepared modify inverse records this change");
            ledger!.recordStandaloneChange(id, messageId);
          },
          // A terminal shows no card, so Google's confirmation is declined (#4211 scope 6).
          confirm: () => GMAIL_CONFIRMATION_NOT_SHOWN,
          answer: () => GMAIL_CONFIRMATION_NOT_SHOWN,
          unanswered: () => {},
          unsent: () => {},
        });
        settled = true;
        if (!result.ok && result.notDispatched) dispatched = false;
        const row = id;
        /**
         * Whether a settlement that failed did commit (#5604 B item 2). A failure to close the ledger no longer fails a
         * settlement that committed (#5604 item 34); this still reads back one whose own failure may have followed
         * its commit. The record is read back as the host reads its own (`inverseState`); a read that fails finds
         * nothing, and is `null`: whether the commit landed is then unknown (#5604 item 60).
         */
        const committed = (
          state: "confirmed" | "unknown",
          own?: { id: string; fingerprint: string },
        ): boolean | null => {
          try {
            return ledger!.standaloneState(row, own) === state;
          } catch {
            return null;
          }
        };
        /** A dispatched call's ambiguous failure may have changed Gmail: unknown, as the host answers it. */
        const outcome = (error: GoogleError) =>
          dispatched && (error.code === "upstream_error" || error.code === "outcome_unknown")
            ? failure(
                "outcome_unknown",
                error.reason ?? "write_unconfirmed",
                "The write may have happened; check before trying again.",
              )
            : error;
        // A settle that fails after Google made a change never answers as if its undo were recorded;
        // one after a stopped write keeps the write's own answer, its partial and its draft id (#5577).
        if (!result.ok && result.partial) {
          const error = outcome(result.error),
            partial = result.partial.result;
          // A failed call that may have run leaves its message unknown: the inverse is not resolved, so it is kept unknown (#5577).
          const narrowed = partial.unknown_message_ids.length > 0 ? "unknown" : "confirmed";
          try {
            ledger.settleStandalone(id, narrowed, undefined, result.partial.inverse);
          } catch {
            const kept = committed(narrowed);
            if (!kept) {
              // Not confirmed, so unknown, but with exactly what the modify earned and its own unknown set: the record
              // of every change Google confirmed survives, and no message never sent reads unknown (#5604 B item 3).
              // Kept so, its state is unknown, which the answer says, never that it could not be kept (#5604 item 74).
              let keptUnknown = false;
              if (result.partial.inverse)
                try {
                  ledger.settleStandalone(id, "unknown", undefined, result.partial.inverse);
                  keptUnknown = true;
                } catch {
                  /* Left prepared: the next run settles it, never executable. */
                }
              // A row still there, prepared or unknown, is never claimed lost: only a missing row is (#5604 item 74).
              let present = false;
              try {
                present = ledger.standaloneState(id) !== null;
              } catch {
                present = true;
              }
              return {
                ...refused(
                  operation,
                  unsettled(
                    error,
                    partial.changed_message_ids.length,
                    kept === null || keptUnknown || present,
                  ),
                ),
                partial,
              } as GoogleEnvelope;
            }
          }
          return { ...refused(operation, error), partial } as GoogleEnvelope;
        }
        if (!result.ok) {
          // A draft Google answered with but could not be verified stays a known target, never executable.
          const known = dispatched ? result.unverified : undefined,
            error = outcome(result.error);
          const answer = (failed: GoogleError): GoogleEnvelope =>
            known
              ? { ok: false, operation, error: failed, draft_id: known.id }
              : refused(operation, failed);
          try {
            ledger.settleStandalone(
              id,
              dispatched ? "unknown" : "withdrawn",
              known ? { id: known.id, verified: false } : undefined,
            );
          } catch (cause) {
            if (!dispatched) throw cause;
            // Kept unknown after all, the ledger failing only to close: the answer is the write's own (#5604 B item 2).
            const kept = committed("unknown");
            if (kept === null)
              return answer({ ...error, message: `${error.message} ${UNREAD_STOP}` });
            return answer(kept ? error : unsettled(error, 0));
          }
          return answer(error);
        }
        try {
          ledger.settleStandalone(id, "confirmed", result.inverseResult);
        } catch {
          // The confirmation committed and the ledger failed only to close (#5604 B item 2): a record read back
          // confirmed with this write's own result is the success it is. The record is lost only when the read-back
          // cannot find it; any other state takes the fallback below, and a read-back that fails too leaves the
          // record's state unknown, which the answer says (#5604 item 60).
          const kept = committed("confirmed", result.inverseResult);
          if (kept) return { ok: true, operation, data: result.result };
          // A modify whose messages already held the change sent nothing: there is no change to claim.
          if (!dispatched)
            return refusal(
              operation,
              "recording_unavailable",
              kept === null ? UNREAD_NOOP : UNRECORDED_NOOP,
            );
          // Google confirmed the change: its record stays unknown where it still can, never executable, with what Google
          // confirmed, and the answer keeps the draft's id (#5577). A modify keeps every message Google confirmed changed,
          // the last one's included when its own record failed too (#5592).
          const draftId = result.inverseResult?.id;
          const earned =
            "message_ids" in result.result
              ? (unknownGmailMessagesInverse(prepared.inverse.inverse, result.result.message_ids) ??
                undefined)
              : undefined;
          try {
            ledger.settleStandalone(
              id,
              "unknown",
              draftId ? { id: draftId, verified: false } : undefined,
              earned,
            );
          } catch {
            /* No row is left to keep it: the answer still says what became of the undo record. */
          }
          // A row the read-back found in another state is still there, kept unknown or as its own commit left it: its
          // state is unknown, never claimed lost; only a missing row is (#5604 item 74).
          let present = false;
          try {
            present = ledger.standaloneState(id) !== null;
          } catch {
            present = true;
          }
          const unrecorded = failure(
            "unavailable",
            "recording_unavailable",
            kept === null || present ? UNREAD_CHANGE : UNRECORDED_CHANGE,
          );
          return draftId
            ? { ok: false, operation, error: unrecorded, draft_id: draftId }
            : refused(operation, unrecorded);
        }
        return { ok: true, operation, data: result.result };
      } catch (cause) {
        if (id && ledger) {
          try {
            ledger.settleStandalone(id, dispatched ? "unknown" : "withdrawn");
          } catch {
            /* A retained prepared inverse is never executable. */
          }
        }
        return refused(
          operation,
          dispatched
            ? failure(
                "outcome_unknown",
                "write_unconfirmed",
                "The write may have happened; check before trying again.",
              )
            : cause instanceof GooglePreparationError
              ? cause.error
              : failure(
                  "unavailable",
                  "recording_unavailable",
                  "The write could not be prepared or recorded; nothing was changed.",
                ),
        );
      } finally {
        settled = true;
        ledger?.close();
        release?.();
      }
    },
    async status() {
      return { ok: true, operation: "status", data: (await inspect()).data };
    },
    /**
     * Status's answer, and a token session for the connection that answer judged available (#5604): every token is
     * loaded through `inspect` again, and a reconnect since is `connection_changed`. An unavailable answer hands out
     * no token. A disconnect through this service forgets the session, as it forgets its own.
     */
    async inspection() {
      const { data, record } = await inspect();
      const judged = data.state === "available" && record ? connectionOf(record) : null;
      const tokens = tokenSession(async () =>
        judged === null
          ? { ok: false, reason: data.reason ?? "token_missing" }
          : available(judged, data.policy.services),
      );
      for (const held of inspections) if (held.deref() === undefined) inspections.delete(held);
      inspections.add(new WeakRef(tokens));
      return {
        status: { ok: true, operation: "status", data },
        ...(options.fetch ? { fetch: options.fetch } : {}),
        accessToken: (signal) => tokens.accessToken(signal),
        onInvalidToken: (signal) => tokens.onInvalidToken(signal),
      };
    },
    async connect(input) {
      try {
        const check = checkGovernancePolicy(options.root),
          policy = check.effective.google;
        if (!check.ok)
          return refusal("connect", "policy_invalid", "The governance policy could not be read.");
        const address = input.address ?? policy.account;
        if (!address)
          return refusal(
            "connect",
            "no_account",
            "Give an address or set google.account in the governance policy.",
          );
        if (!isGoogleAccountAddress(address))
          return {
            ok: false,
            operation: "connect",
            error: {
              code: "invalid_input",
              reason: "account_invalid",
              message: "The Google account must be one plain address.",
            },
          };
        const home = usableHome();
        if (!home.exists) {
          mkdirSync(home.path, { recursive: true, mode: 0o700 });
          chmodSync(home.path, 0o700);
        }
        usableHome();
        const existing = await reader.read(home.path, key!);
        const data = await connectGoogleOAuth(input, {
          home: home.path,
          key: key!,
          address,
          scopes: googleConnectScopes(policy.services, input.write),
          ...(existing.ok ? { existing: existing.record } : {}),
          deps: { ...options.oauth, stderr },
          checkHome: () => {
            usableHome();
          },
        });
        return { ok: true, operation: "connect", data };
      } catch (error) {
        return error instanceof GoogleConnectError
          ? refusal("connect", error.reason, error.message)
          : refusal(
              "connect",
              "connect_failed",
              "Google connect could not finish. Check the home and client file, then start again.",
            );
      }
    },
    async disconnect({ yes }) {
      if (selection.kind === "host")
        return refusal(
          "disconnect",
          "host_home",
          "BRAIN_UI_GOOGLE_HOME is the server's home: its chats and stores are out of this command's reach. " +
            "Disconnect through the server's disconnect action (POST /api/google/disconnect), which revokes the grant, removes the token and purges the server's Google data.",
        );
      const check = homeCheck();
      if (!check.ok)
        return refusal(
          "disconnect",
          check.reason,
          `${check.detail} Fix the home's placement or permissions, then disconnect again.`,
        );
      // The ledger this command's writes keep their inverses in, resolved once (#5989): the one its record names is
      // the one it purges, wherever the setting leads later. Null without one. One that cannot be resolved is refused
      // here, before a record is kept whose purge no run without the setting could finish.
      let ledger: string | null = null;
      if (env.googleLedger)
        try {
          ledger = googleLedgerPath(env.googleLedger, options.root);
        } catch {
          return refusal(
            "disconnect",
            "ledger_unavailable",
            "BRAIN_GOOGLE_LEDGER does not name a ledger disconnect can empty: it must be an absolute path outside the brain that can be resolved. Correct it, then disconnect again. Nothing was changed.",
          );
        }
      const problem = googleTokenKeyProblem(key);
      // No token file means nothing to revoke, whatever the key: only a file that does not open is a failure.
      const stored = check.exists && existsSync(join(check.path, GOOGLE_TOKEN_FILE));
      const read = stored && !problem ? await readGoogleTokenFile(check.path, key!) : null;
      const record = read?.ok ? read.record : null;
      // Only a definite revocation of this grant sends nothing. A record that cannot be read still restricts reads, but it proves
      // nothing about the grant at Google, so the grant is revoked as any other is.
      const kept = record ? readGoogleRevocation(check.path, record) : null;
      const already = !!record && (kept?.state === "revoked" || session.revoked(record));
      const files = check.exists ? googleHomePurgeNames(check.path) : [];
      const revoke: GoogleDisconnectPlan["revoke"] =
        record && !already
          ? { will: true }
          : {
              will: false,
              why: already
                ? "Google already refused this grant"
                : !stored || (read?.ok === false && read.reason === "token_missing")
                  ? "no token is stored"
                  : `the token cannot be opened: ${problem ?? (read && !read.ok ? read.reason : "unknown")}`,
            };
      const plan: GoogleDisconnectPlan = {
        account: record?.account.email ?? null,
        home: check.path,
        files,
        revoke,
        // The ledger's store for the account goes too (#5128).
        stores: ledger ? ["google_standalone_inverses"] : [],
        unreachable: [...GOOGLE_STANDALONE_UNREACHABLE],
      };
      if (!yes) {
        const confirm = options.confirm === undefined ? googleDisconnectConfirm : options.confirm;
        let answer: boolean | null = null;
        try {
          answer = confirm ? await confirm(plan) : null;
        } catch {
          answer = null;
        }
        if (answer === null)
          return {
            ok: false,
            operation: "disconnect",
            error: {
              code: "invalid_input",
              reason: "confirmation_required",
              message:
                "Disconnect deletes the stored token and revokes its access. Confirm it on a terminal, or pass --yes. Nothing was changed.",
            },
          };
        if (!answer)
          return {
            ok: false,
            operation: "disconnect",
            error: {
              code: "approval_declined",
              reason: "declined",
              message: "Disconnect was not confirmed. Nothing was changed.",
            },
          };
      }
      // Kept before anything is revoked or removed (#5571): every later command refuses until a connect completes.
      const generation = check.exists ? readGoogleGeneration(check.path) : null;
      const connection =
        generation !== null && /^[a-f0-9]{32}$/.test(generation) ? generation : null;
      // The account the purge is for (#5775): the one an earlier disconnect kept in the home recorded, never the token
      // this one reads; the token's, taken before the token is removed, only when none was kept. The ledger: the one an
      // unfinished purge kept there waits for, else this run's.
      const disconnect = startedGoogleDisconnect(
        check.exists ? readGoogleDisconnectIntent(check.path) : { state: "none" },
        "cli",
        connection,
        record?.account.email ?? null,
        ledger,
      );
      let intent: GoogleDisconnectData["intent"] = null;
      if (check.exists) {
        try {
          writeGoogleDisconnectIntent(check.path, disconnect, new Date());
          intent = "kept";
        } catch {
          intent = "failed";
        }
      }
      let revocation: GoogleDisconnectData["revocation"];
      if (already) revocation = { state: "already_revoked", reason: null, manualStep: null };
      else if (!record) {
        const missing = !stored || (read?.ok === false && read.reason === "token_missing");
        revocation = missing
          ? { state: "no_token", reason: null, manualStep: null }
          : {
              state: "failed",
              reason: problem ?? (read && !read.ok ? read.reason : "token_unreadable"),
              manualStep: `Remove brain-kit's access by hand at ${GOOGLE_MANUAL_REVOKE_URL}.`,
            };
      } else {
        const revoked = await revokeGoogleGrant(
          record,
          options.oauth?.fetch ? { fetch: options.oauth.fetch } : {},
        );
        revocation = revoked.ok
          ? { state: revoked.state, reason: null, manualStep: null }
          : {
              state: "failed",
              reason: revoked.reason,
              manualStep: `Remove brain-kit's access by hand at ${GOOGLE_MANUAL_REVOKE_URL}.`,
            };
      }
      // Awaited work happened: the home is checked again before anything in it is removed.
      const still = homeCheck();
      const purged = still.ok
        ? still.exists
          ? purgeGoogleHome(still.path)
          : { token: "absent" as const, removed: [], failed: [] }
        : { token: "failed" as const, removed: [], failed: [{ name: ".", code: still.reason }] };
      // The kept disconnect says how its home step ended; a failure to say so leaves `started`, which restricts all the same.
      // Written over the record as it is now, never the copy taken before the revocation: the server's disconnect that
      // recorded its purge meanwhile keeps it (#5775).
      if (intent === "kept" && still.ok) {
        const cause =
          purged.token === "failed"
            ? ("token_not_removed" as const)
            : revocation.state === "failed"
              ? ("revocation_failed" as const)
              : null;
        try {
          reviseGoogleDisconnectIntent(
            still.path,
            "cli",
            { ...disconnect, phase: "ended", cause },
            "ended",
            new Date(),
          );
        } catch {
          /* `started` stays, and restricts. */
        }
      }
      // The recorded account's standalone inverses, as its writes keyed them; every one when it is unknown (#5128, #5775).
      const stores: GoogleDisconnectData["stores"] = ledger
        ? [
            {
              store: "google_standalone_inverses",
              outcome: await purgeStandaloneInverses(
                ledger,
                options.root,
                disconnect.account?.toLowerCase() ?? null,
                stderr,
              ),
            },
          ]
        : [];
      // Its last store step read back empty: this command's purge is complete, and only then may a connect end the
      // disconnect (#5775). A record that cannot say so leaves the purge unfinished, and the disconnect partial. So does
      // a purge kept for a ledger this run did not empty: only a run with that ledger set finishes it.
      let recorded = intent !== "kept",
        pendingLedger: GoogleDisconnectData["pendingLedger"] = null;
      if (intent === "kept" && still.ok && stores.every((store) => store.outcome === "purged"))
        try {
          const pending = completeGoogleDisconnectPurge(still.path, "cli", new Date(), ledger);
          recorded = pending === null;
          if (pending)
            pendingLedger = {
              path: pending.path,
              message:
                `The disconnect's purge is unfinished for ${pending.path === null ? "a ledger its record does not name" : `the ledger at ${pending.path}`}, which this run did not empty. ` +
                `Run ${googleLedgerRun(pending.path)} to finish it; until then, brain google connect refuses.`,
            };
        } catch {
          recorded = false;
        }
      // Nothing the account gave stays in this process: the session's tokens, every inspection's (#5604), and the
      // reader's decrypted record.
      session.forget();
      for (const held of inspections) held.deref()?.forget();
      reader.forget();
      // A disconnect that could not be kept in the home is not done: a later command would not know of it.
      const local =
        purged.token !== "failed" &&
        purged.failed.length === 0 &&
        intent !== "failed" &&
        stores.every((store) => store.outcome === "purged") &&
        recorded;
      const data: GoogleDisconnectData = {
        status: !local
          ? "partial"
          : revocation.state === "failed"
            ? "revocation_failed"
            : "complete",
        account: record?.account.email ?? null,
        home: check.path,
        revocation,
        token: purged.token,
        intent,
        removed: purged.removed,
        failed: purged.failed,
        stores,
        pendingLedger,
        unreachable: [...GOOGLE_STANDALONE_UNREACHABLE],
      };
      return { ok: true, operation: "disconnect", data };
    },
    async read(operation, input) {
      const check = checkGovernancePolicy(options.root),
        policy = check.effective.google;
      if (!check.ok)
        return refusal(operation, "policy_invalid", "The governance policy could not be read.");
      const tool =
        operation === "gmail.search" ? "brain_google_gmail_search" : "brain_google_gmail_read";
      const parsed = parseGoogleToolCall(tool, input);
      if (!parsed.ok) return { ok: false, operation, error: parsed.error };
      const derived = googleOperationOf(parsed.call.tool, parsed.call.input);
      if (derived !== operation)
        return {
          ok: false,
          operation,
          error: {
            code: "invalid_input",
            reason: "operation_mismatch",
            message: "The input names a different operation than the call.",
          },
        };
      const gate = decideGoogleCall(
        { ...policy, gmail: { ...policy.gmail, hidden_labels: [] } },
        { operation: derived, input: parsed.call.input },
        FACTS,
      );
      if (gate.outcome !== "admitted")
        return {
          ok: false,
          operation,
          error:
            gate.outcome === "refused"
              ? gate.error
              : {
                  code: "policy_denied",
                  reason: "needs_card",
                  message: "This call needs an approval surface.",
                },
        };
      const { data, record } = await inspect();
      if (data.state !== "available" || !record)
        return refusal(
          operation,
          data.reason ?? "token_missing",
          "The Google credential is unavailable. Run brain google status for the reason.",
        );
      // Every request runs with a token of the connection this read was admitted under, a search's hit reads
      // included: a reconnect since refuses the read `connection_changed`, before any request to Google (#5340).
      const admitted = admittedRead(connectionOf(record), policy);
      // This read's own thread listing answers its page's message reads of the messages it returned (#6038).
      const listed = new Set<string>();
      const transport = googleThreadListing(
        createGoogleMcpClient({
          account: policy.account!,
          server: "gmail",
          fetch: options.fetch,
          accessToken: (signal) => session.accessToken(signal, undefined, undefined, admitted),
          onInvalidToken: (signal) => session.onInvalidToken(signal, undefined, admitted),
          approve: googleApproval(
            options.terminal === undefined ? googleTerminal : options.terminal,
            listed,
          ),
        }),
        listed,
      );
      // Each result is held to the budget as the CLI prints it, its line's end included (#6039): pretty, with its
      // escapes, in its envelope. A body is then cut shorter, and continues from where the printed one stopped.
      const reads = createGmailReads(
        undefined,
        undefined,
        (_tool, result) => printedGoogleJson({ ok: true, operation, data: result }).length + 1,
      );
      const names =
        decideGoogleCall(
          policy,
          { operation: "gmail.labels.list", input: { target: "labels" } },
          FACTS,
        ).outcome === "admitted";
      if (parsed.call.tool === "brain_google_gmail_search") {
        const search = parsed.call.input;
        if (search.cursor !== undefined)
          return {
            ok: false,
            operation,
            error: {
              code: "invalid_input",
              reason: "cursor",
              message:
                "Standalone searches have no persistent cursor. Search again without --cursor.",
            },
          };
        const [page, labels] = await Promise.all([
          transport.execute(
            "gmail.search",
            {
              query: search.query,
              ...(search.limit !== undefined ? { pageSize: search.limit } : {}),
            },
            undefined,
            gmailHiddenLabels(policy),
          ),
          reads.labelsOf(transport, names),
        ]);
        if (!page.ok)
          return {
            ok: false,
            operation,
            error: page.error.code === "too_large" ? { ...GMAIL_SEARCH_TOO_LARGE } : page.error,
          };
        if (page.omitted?.length) {
          const causes = page.omitted
            .map(({ code, reason }) => (reason ? `${code}/${reason}` : code))
            .join(", ");
          try {
            stderr(
              `Gmail search omitted ${page.omitted.length} unreadable hit${page.omitted.length === 1 ? "" : "s"}: ${causes}.`,
            );
          } catch {
            /* An owner diagnostic cannot change the search answer. */
          }
        }
        // A page holds as many hits as fit one result (#6012); standalone keeps no cursor for the rest.
        const data = reads.searchResult(policy, search, page.value, labels, (left) => {
          if (left.length)
            try {
              stderr(
                `Gmail search left out ${left.length} hit${left.length === 1 ? "" : "s"} that did not fit one result; narrow the query or lower --limit.`,
              );
            } catch {
              /* An owner diagnostic cannot change the search answer. */
            }
          return null;
        });
        return "kind" in data
          ? { ok: true, operation, data }
          : { ok: false, operation, error: data };
      }
      if (parsed.call.tool !== "brain_google_gmail_read")
        return refusal(operation, "unlisted_operation", "This is not a Gmail read.");
      // A thread comes in pages (#6012); standalone keeps no cursor, as it keeps none for search.
      if (parsed.call.input.cursor !== undefined)
        return {
          ok: false,
          operation,
          error: {
            code: "invalid_input",
            reason: "cursor",
            message:
              "Standalone thread reads have no persistent cursor. Read the thread's other messages with read message, by the ids in messages_listed.",
          },
        };
      const result = await reads.read(transport, policy, parsed.call.input, FACTS, derived, names);
      return "kind" in result
        ? { ok: true, operation, data: result }
        : { ok: false, operation, error: result };
    },
  };
}
