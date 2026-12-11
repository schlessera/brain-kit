import { isWithin } from "../safe-path.js";
/** Private Google approvals, outside the index and worker mounts. No session or mail content. */
import { Database } from "bun:sqlite";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  readlinkSync,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { GOOGLE_OPERATIONS, type GoogleOperation } from "./catalog.js";
import { PRE_REQUEST_FAILURES } from "./pre-request.js";

// Only the causes proven pre-request release a reservation (PRE_REQUEST_FAILURES,
// with its sources): the MCP transport's proof that nothing was dispatched
// (#4657). Every other cause stays pending, an `outcome_unknown/<reason>` a send
// records when its request may have reached Google included.
const retryableSendCauses = PRE_REQUEST_FAILURES;
const key = z.string().min(1).max(2048);
const scopeSchema = z.strictObject({ principal_id: key, brain_id: key, account_identity: key });
export interface GoogleApprovalScope {
  principal_id: string;
  brain_id: string;
  account_identity: string;
}
export interface GoogleApproval extends GoogleApprovalScope {
  id: string;
  operation: GoogleOperation;
  entity: string;
  approved_at: number;
}
/**
 * A standalone write's inverse. None executes once `expires_at` has passed,
 * whatever its state; undo (#4217) refuses it. An `unknown` one is kept past
 * its expiry as the record of what may have changed (#5577), until the
 * account's Google data is purged.
 */
export interface GoogleStandaloneInverse {
  id: string;
  brain_id: string;
  account_identity: string;
  operation: "gmail.modify" | "gmail.draft.save";
  inverse: Record<string, unknown>;
  precondition: Record<string, unknown>;
  created_at: number;
  expires_at: number;
}

/**
 * A prepared modify inverse's record of the messages its calls changed, in
 * call order (#5520): each is added once Google confirms its call and before
 * the next call goes, so a process that dies between calls leaves that prefix
 * durable. Only a prepared inverse carries it.
 */
const RECORDED_CHANGES = "changed_message_ids";
const modifyChange = z.looseObject({ message_id: z.string().min(1).max(2048) });
const preparedModify = z.looseObject({
  kind: z.literal("gmail.modify"),
  changes: z.array(modifyChange).max(25),
  [RECORDED_CHANGES]: z.array(z.string()).max(25).optional(),
});

/**
 * The prepared modify inverse with one more message recorded as changed
 * (#5520). The calls run in the inverse's order, so only the next planned
 * message can be recorded; anything else throws and records nothing.
 */
export function recordGmailModifyChange(
  inverse: unknown,
  messageId: string,
): Record<string, unknown> {
  const parsed = preparedModify.parse(inverse);
  const recorded = parsed[RECORDED_CHANGES] ?? [];
  if (parsed.changes[recorded.length]?.message_id !== messageId)
    throw new Error("A modify records only its next planned message as changed");
  return { ...parsed, [RECORDED_CHANGES]: [...recorded, messageId] };
}

/**
 * The inverse of a modify whose outcome became unknown before it settled
 * (#5520): the opposite delta on exactly the messages its calls recorded as
 * changed, and every other planned message reported unknown. `confirmed`
 * adds the messages the caller knows Google confirmed changed whose record
 * may be missing, as after a write Google confirmed whose own record then
 * failed (#5592). Null when the inverse is not a prepared modify's, which
 * then stays as it is.
 */
export function unknownGmailModifyInverse(
  inverse: unknown,
  confirmed: readonly string[] = [],
): { kind: "gmail.modify"; changes: unknown[]; unknown_message_ids: string[] } | null {
  const parsed = preparedModify.safeParse(inverse);
  if (!parsed.success) return null;
  const recorded = new Set([...(parsed.data[RECORDED_CHANGES] ?? []), ...confirmed]);
  return {
    kind: "gmail.modify",
    changes: parsed.data.changes.filter((change) => recorded.has(change.message_id)),
    unknown_message_ids: parsed.data.changes
      .map((change) => change.message_id)
      .filter((id) => !recorded.has(id)),
  };
}

/**
 * Whether a record names one key twice in an object, at any depth (#5599).
 * `JSON.parse` keeps the last of them and SQLite's JSON functions the first,
 * so such a record reads two ways and nothing may act on either reading: host
 * start's settlement and the CLI's (`settledGmailInverse`) keep it as stored,
 * and the undo refuses it (`packages/ui-server/src/google/undo.ts`).
 * `text` is a record `JSON.parse` already read. Private to `storedRecord`, the one
 * reading every reader uses (#5599 item 58).
 */
function namesAKeyTwice(text: string): boolean {
  // One entry per open container: an object's keys so far, or null for an array.
  const open: (Set<string> | null)[] = [];
  let atKey = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (char === '"') {
      let end = at + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (atKey) {
        const keys = open.at(-1)!;
        const key = JSON.parse(text.slice(at, end + 1)) as string;
        if (keys.has(key)) return true;
        keys.add(key);
        atKey = false;
      }
      at = end;
    } else if (char === "{") {
      open.push(new Set());
      atKey = true;
    } else if (char === "[") open.push(null);
    else if (char === "}" || char === "]") {
      open.pop();
      atKey = false;
    } else if (char === ",") atKey = open.at(-1) instanceof Set;
  }
  return false;
}

/**
 * A stored inverse record's one reading (#5599 items 47 and 53): the object
 * `JSON.parse` reads, or null when it is not JSON, not an object, or names a
 * key twice (`namesAKeyTwice`), which reads two ways. Every reader that acts on
 * a stored record reads it so: the CLI's ledger here, the host's state
 * procedures (`packages/ui-server/src/google/state-writes.ts`) and its undo
 * (`packages/ui-server/src/google/undo.ts`).
 */
export function storedRecord(text: string): Record<string, unknown> | null {
  let stored: unknown;
  try {
    stored = JSON.parse(text);
  } catch {
    return null;
  }
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return null;
  return namesAKeyTwice(text) ? null : (stored as Record<string, unknown>);
}

/**
 * An orphaned row's settlement (#5520, #5577, #5592): the modify inverse it
 * settles to, or null for a row kept exactly as stored. `unreadable` when its
 * `inverse_json` has no one reading (`storedRecord`: it does not parse, is not
 * an object, or names a key twice, #5599 items 39 and 54), a draft's included,
 * or a modify's fails the prepared shape: that row is kept as stored too, and
 * stops no other row's settlement.
 */
export function settledGmailInverse(
  operation: string,
  json: string,
): { inverse: Record<string, unknown> | null; unreadable: boolean } {
  const stored = storedRecord(json);
  if (stored === null) return { inverse: null, unreadable: true };
  if (operation !== "gmail.modify") return { inverse: null, unreadable: false };
  const inverse = unknownGmailModifyInverse(stored);
  return { inverse, unreadable: inverse === null };
}

const STANDALONE_OPERATIONS = ["gmail.modify", "gmail.draft.save"] as const;
const STANDALONE_STATES = ["prepared", "confirmed", "unknown"] as const;
const SET_ASIDE_REASONS = ["write_record_unreadable"] as const;
/**
 * One standalone write as `brain google writes` lists it (#5604 item 51): the write, its state, and why and when the
 * next write's settlement set it aside (`settleInterruptedStandalone`), its record unreadable and kept as stored.
 * `readable` is false when its record does not read one way (`storedRecord`), or it stores an operation, state, cause
 * or time this ledger never writes, or an id or account no write stores (`key`: text of 1 to 2048 characters, #5599
 * item 56); each such value is null. Ids, the account and times only: nothing of the record itself.
 */
export interface GoogleStandaloneWrite {
  id: string | null;
  operation: (typeof STANDALONE_OPERATIONS)[number] | null;
  account_identity: string | null;
  state: (typeof STANDALONE_STATES)[number] | null;
  created_at: number | null;
  expires_at: number | null;
  set_aside: { reason: (typeof SET_ASIDE_REASONS)[number]; at: number } | null;
  readable: boolean;
}

/** A stored row as the listing reads it, never refusing one (#5604 item 51). */
function listedWrite(row: Record<string, unknown>): GoogleStandaloneWrite {
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  // An id or account as `prepareStandalone` takes one (`key`): an empty one is no write's.
  const keyed = (value: unknown) => (key.safeParse(value).success ? (value as string) : null);
  const time = (value: unknown) => (Number.isSafeInteger(value) ? (value as number) : null);
  const oneOf = <T extends string>(values: readonly T[], value: unknown): T | null =>
    (values as readonly unknown[]).includes(value) ? (value as T) : null;
  const reason = oneOf(SET_ASIDE_REASONS, row.set_aside_reason),
    at = time(row.set_aside_at);
  // A store made before the cause has no such columns: nothing was set aside there.
  const unmarked = (row.set_aside_reason ?? null) === null && (row.set_aside_at ?? null) === null;
  const write = {
    id: keyed(row.id),
    operation: oneOf(STANDALONE_OPERATIONS, row.operation),
    account_identity: keyed(row.account_identity),
    state: oneOf(STANDALONE_STATES, row.state),
    created_at: time(row.created_at),
    expires_at: time(row.expires_at),
    set_aside: reason !== null && at !== null ? { reason, at } : null,
  };
  const record = text(row.inverse_json);
  return {
    ...write,
    readable:
      Object.entries(write).every(([field, value]) => field === "set_aside" || value !== null) &&
      (unmarked || write.set_aside !== null) &&
      record !== null &&
      storedRecord(record) !== null,
  };
}

export interface GoogleLedger {
  /**
   * Account-wide replay protection. Pending means the send may have happened. Opened read-only, as every plain read
   * is (#5599 item 58): the reservation (`reserveSentDigest`) is the send's own write.
   */
  sentDigest(account: string, digest: string): "pending" | "sent" | null;
  reserveSentDigest(account: string, digest: string, at: number): boolean;
  confirmSentDigest(account: string, digest: string): void;
  /** Retain the transport cause; only proven failures allow a new reservation. */
  failSentDigest(account: string, digest: string, cause: string): void;
  prepareStandalone(inverse: GoogleStandaloneInverse): void;
  /**
   * A modify that stopped at a failed call keeps only the inverse it earned (`inverse` replaces the prepared one),
   * confirmed, or unknown when that call may have run and its message is in `unknown_message_ids` (#5577);
   * one whose outcome is unknown keeps only the inverse of the calls it recorded (#5520).
   * A confirmed draft write keeps the id and fingerprint Google stored; an unknown one may keep the id Google
   * answered with, unverified (`verified: false`), as a known target that never executes (#4213).
   * Settling a dispatched write (`confirmed`, `unknown`) throws when the ledger or its row is missing, so its
   * caller never answers as if the undo were recorded; withdrawing one that never dispatched needs neither.
   * Every settlement that keeps, derives from or replaces the stored record, one with a supplied `inverse`
   * included, throws too when that record reads two ways (it names a key twice, `namesAKeyTwice`) or none
   * (`storedRecord`, #5599 items 47 and 50): it is left prepared, as stored, never executable, until the next run's
   * `settleInterruptedStandalone` sets it aside.
   */
  settleStandalone(
    id: string,
    state: "confirmed" | "unknown" | "withdrawn",
    result?: { id: string; fingerprint: string } | { id: string; verified: false },
    inverse?: Record<string, unknown>,
  ): void;
  /**
   * The state a standalone inverse has now, read back after its settlement failed (#5604): a failure to close the
   * ledger no longer fails a settlement that committed (#5604 item 34), so it checks a settlement whose own failure
   * may still have committed. Null when there is no such row or no ledger. A confirmed record is
   * this write's only when it keeps this write's own `result`, a draft's id and fingerprint, or none for a modify:
   * any other reads `unknown`, never `confirmed`, as the host's read-back does (`inverseState`,
   * `packages/ui-server/src/google/state-writes.ts`), and so does a confirmed record that reads two ways (it names
   * a key twice, `namesAKeyTwice`) or none, whatever result it keeps (#5599 item 47). Opened read-only, as every
   * plain read is (#5599 item 58).
   */
  standaloneState(
    id: string,
    result?: { id: string; fingerprint: string },
  ): "prepared" | "confirmed" | "unknown" | null;
  /**
   * A prepared modify's call Google confirmed: recorded before the next call goes (#5520). A record that reads two
   * ways (it names a key twice, `namesAKeyTwice`) or none records nothing, stays as stored, and throws (#5599 item 47).
   */
  recordStandaloneChange(id: string, messageId: string): void;
  /**
   * Under the write lock and before the write that holds it prepares its own
   * row, every prepared row belongs to a write that died before it settled
   * (#5520), and becomes unknown. A modify's inverse is limited to the
   * recorded messages, every other planned message reported unknown, one with
   * no recorded call included, whose first call may have run. A draft create
   * keeps what it recorded and gains no draft id Google may have answered
   * with (#5577). Nothing is run again. An expired one is settled too, before
   * `prepareStandalone` removes the expired inverses, which keeps it (#5577).
   * A row whose record is unreadable, one that names a key twice included
   * (it reads two ways, #5599), becomes unknown with its record kept as
   * stored, and stops no other row (#5592); why and when it was set aside stay
   * beside it (`set_aside_reason` `write_record_unreadable`, `set_aside_at`
   * `now`, #5604), and a later settlement, which skips it, keeps both.
   * Returns how many settled, and the ids of the unreadable ones.
   */
  settleInterruptedStandalone(now?: number): { settled: number; unreadable: string[] };
  /**
   * A brain's standalone writes (#5604 item 51), oldest first: each one this ledger keeps, an unreadable row listed
   * as unreadable, never skipped (`GoogleStandaloneWrite`). Empty when there is no ledger or no store; never creates
   * the ledger, never changes a row. Opened read-only (#5599 item 55): a store made before the set-aside cause is
   * listed as it is, its columns never added, and a log a stopped writer left is read, never copied into the ledger.
   */
  standaloneWrites(brainId: string): GoogleStandaloneWrite[];
  /** A brain's remembered approvals, a principal's only when one is named: opened read-only, as `standaloneWrites`. */
  list(brainId: string, principalId?: string): GoogleApproval[];
  /** One scope's remembered approvals, for a decision: opened read-only, as every plain read is (#5599 item 58). */
  approvals(scope: GoogleApprovalScope): GoogleApproval[];
  remember(
    scope: GoogleApprovalScope,
    operation: GoogleOperation,
    entities: readonly string[],
    at: number,
  ): void;
  revoke(brainId: string, id: string, principalId?: string): boolean;
  /**
   * A disconnect's purge of one store (#5128): every row of the account, or every row when the account is unknown
   * (null), whatever its brain, state or expiry, an `unknown` inverse included. The host's disconnect empties the
   * stores it writes (`remembered_approvals`, `sent_digests`), `brain google disconnect` the one it writes
   * (`standalone_inverses`). Answers how many rows it selects remain, read back in the same transaction; 0 when
   * the ledger or the store does not exist. Never creates the ledger.
   */
  purge(
    store: "remembered_approvals" | "sent_digests" | "standalone_inverses",
    account: string | null,
  ): number;
  close(): void;
}

/** The same opaque identity for server and CLI, including symlinked brain paths. */
export function googleBrainId(root: string): string {
  let canonical = root;
  try {
    canonical = realpathSync(root);
  } catch {
    /* Match the missing-root convention of apifyBrainId. */
  }
  return createHash("sha256").update(`brain:${canonical}`).digest("hex").slice(0, 32);
}

/** Resolve links before "..", including a not-yet-created ledger tail. */
function canonicalPath(path: string, links = 0): string {
  if (links > 40) throw new Error("Google ledger path has too many links");
  let current = "/";
  const parts = path.split("/");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (!part || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = current === "/" ? `/${part}` : `${current}/${part}`;
    const info = lstatSync(next, { throwIfNoEntry: false });
    if (info?.isSymbolicLink()) {
      const link = readlinkSync(next);
      return canonicalPath(
        `${isAbsolute(link) ? link : current + "/" + link}/${parts.slice(i + 1).join("/")}`,
        links + 1,
      );
    }
    current = next;
  }
  return current;
}
/** Callers keep this host-only path out of worker environments and mounts. */
export function googleLedgerPath(path: string, brainRoot: string): string {
  if (!isAbsolute(path)) throw new Error("Google ledger requires an absolute path");
  const canonical = canonicalPath(path),
    brain = realpathSync(brainRoot);
  if (isWithin(brain, canonical, { trailingSeparator: "boundary" }))
    throw new Error("Google ledger must be outside the brain");
  return canonical;
}

/**
 * Adds the set-aside columns (#5604) to a standalone store made before them: `CREATE TABLE IF NOT EXISTS` keeps
 * an older table as it is. Such a table holds no set-aside row, so it needs no paired check.
 */
function withSetAsideColumns(db: Database): void {
  const columns = new Set(
    db
      .query<{ name: string }, []>("SELECT name FROM pragma_table_info('standalone_inverses')")
      .all()
      .map((column) => column.name),
  );
  if (!columns.size) return;
  if (!columns.has("set_aside_reason"))
    db.exec("ALTER TABLE standalone_inverses ADD COLUMN set_aside_reason TEXT");
  if (!columns.has("set_aside_at"))
    db.exec("ALTER TABLE standalone_inverses ADD COLUMN set_aside_at INTEGER");
}

/** Reopen per operation: deletion/replacement must never retain an unlinked approval database.
 * Reads of a missing file are empty and do not create state. Only a grant creates it.
 * Each operation opens the ledger one of three ways: `create` makes and migrates it (a grant, a send's reservation or
 * a prepared write), `write` opens an existing one read-write, and `read`, for every operation that only reads (the
 * listings, #5599 item 55, and the sent digest, a standalone write's state and a scope's approvals, item 58), opens
 * it read-only: no file, migration, set-aside column or write lock of its own, and nothing SQLite would recover by
 * writing. SQLite reads a log a stopped writer left without copying it into the ledger, and may leave an empty one
 * beside it. An operation whose read decides its own write in the same transaction opens it to write.
 * `report` is told when the ledger fails to close after an operation (#5604 item 34): an operation whose work
 * finished, its transaction committed, answers its own result all the same, and one whose work failed throws its own
 * failure. A report that throws is dropped. Default: a warning on stderr. */
export function openGoogleLedger(
  path: string,
  report: (message: string) => void = (message) => console.warn(message),
): GoogleLedger {
  let closed = false;
  /** Closes `db` after its work; a failure to close is reported, never thrown (#5604 item 34). */
  const release = (db: Database) => {
    try {
      db.close();
    } catch (cause) {
      try {
        report(
          `The Google ledger could not be closed after its operation (${cause instanceof Error ? cause.name : typeof cause}); the operation's own outcome stands.`,
        );
      } catch {
        /* Dropped: the outcome stands either way. */
      }
    }
  };
  function use<T>(access: "create" | "write" | "read", absent: T, work: (db: Database) => T): T {
    const create = access === "create";
    if (closed) throw new Error("Google ledger is closed");
    if (!create && !lstatSync(path, { throwIfNoEntry: false })) return absent;
    if (create) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const uid = process.getuid?.() ?? 0,
      directory = lstatSync(dirname(path));
    if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o022) !== 0)
      throw new Error(
        "Google ledger directory must be owned by the host and not writable by others",
      );
    if (create) {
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
    }
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || file.uid !== uid || (file.mode & 0o077) !== 0)
      throw new Error("Google ledger must be a private regular file");
    const db = new Database(
      path,
      access === "read" ? { strict: true, readonly: true } : { strict: true, create: false },
    );
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const hasMeta = db
        .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'")
        .get();
      const version = hasMeta
        ? db.query<{ value: string }, []>("SELECT value FROM meta WHERE key='schema_version'").get()
        : null;
      if (version && version.value !== "1")
        throw new Error("Google ledger schema version is incompatible");
      if (!version && !create) throw new Error("Google ledger schema version is absent");
      if (create)
        db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT OR IGNORE INTO meta VALUES('schema_version','1');
        CREATE TABLE IF NOT EXISTS remembered_approvals (
          id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, brain_id TEXT NOT NULL, account_identity TEXT NOT NULL,
          operation TEXT NOT NULL, entity TEXT NOT NULL, approved_at INTEGER NOT NULL,
          UNIQUE(principal_id,brain_id,account_identity,operation,entity));
        CREATE TABLE IF NOT EXISTS sent_digests (
          account_identity TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','sent')),
          created_at INTEGER NOT NULL, cause TEXT, PRIMARY KEY(account_identity,digest));
        CREATE TABLE IF NOT EXISTS standalone_inverses (
          id TEXT PRIMARY KEY, brain_id TEXT NOT NULL, account_identity TEXT NOT NULL, operation TEXT NOT NULL,
          state TEXT NOT NULL, inverse_json TEXT NOT NULL, precondition_json TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
          set_aside_reason TEXT, set_aside_at INTEGER, CHECK ((set_aside_reason IS NULL) = (set_aside_at IS NULL)));`);
      if (create) withSetAsideColumns(db);
      // Work that returned has committed (its transaction, or each statement on its own): closing cannot undo it,
      // so a failure to close never replaces its result (#5604 item 34).
      return work(db);
    } finally {
      release(db);
    }
  }
  const digestKey = (account: string, digest: string) => {
    key.parse(account);
    z.string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(digest);
  };
  return {
    sentDigest: (account, digest) => {
      digestKey(account, digest);
      return use("read", null, (db) => {
        // Schema-v1 ledgers predate sends. No table means no earlier send support.
        if (
          !db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sent_digests'").get()
        )
          return null;
        const row = db
          .query<{ state: string; cause: string | null }, [string, string]>(
            "SELECT * FROM sent_digests WHERE account_identity=? AND digest=?",
          )
          .get(account, digest);
        if (!row) return null;
        if (row.state !== "pending" && row.state !== "sent")
          throw new Error("Unreadable Google send digest");
        if (row.state === "pending" && retryableSendCauses.includes(row.cause ?? "")) return null;
        return row.state;
      });
    },
    reserveSentDigest: (account, digest, at) =>
      use("create", false, (db) => {
        digestKey(account, digest);
        z.number().int().nonnegative().parse(at);
        return (
          db
            .query(`INSERT INTO sent_digests (account_identity,digest,state,created_at,cause) VALUES(?,?,'pending',?,NULL)
        ON CONFLICT(account_identity,digest) DO UPDATE SET created_at=excluded.created_at,cause=NULL
        WHERE sent_digests.state='pending' AND sent_digests.cause IN (${retryableSendCauses.map(() => "?").join(",")})`)
            .run(account, digest, at, ...retryableSendCauses).changes === 1
        );
      }),
    confirmSentDigest: (account, digest) => {
      const confirmed = use("write", false, (db) => {
        digestKey(account, digest);
        if (
          db
            .query(
              "UPDATE sent_digests SET state='sent' WHERE account_identity=? AND digest=? AND state='pending'",
            )
            .run(account, digest).changes !== 1
        )
          throw new Error("Google send digest is not pending");
        return true;
      });
      if (!confirmed) throw new Error("Google send digest store is missing");
    },
    failSentDigest: (account, digest, cause) => {
      const recorded = use("write", false, (db) => {
        digestKey(account, digest);
        key.parse(cause);
        if (
          db
            .query(
              "UPDATE sent_digests SET cause=? WHERE account_identity=? AND digest=? AND state='pending'",
            )
            .run(cause, account, digest).changes !== 1
        )
          throw new Error("Google send digest is not pending");
        return true;
      });
      if (!recorded) throw new Error("Google send digest store is missing");
    },
    prepareStandalone: (inverse) =>
      use("create", undefined, (db) =>
        db
          .transaction(() => {
            key.parse(inverse.id);
            key.parse(inverse.brain_id);
            key.parse(inverse.account_identity);
            z.enum(["gmail.modify", "gmail.draft.save"]).parse(inverse.operation);
            if (
              !Number.isSafeInteger(inverse.created_at) ||
              inverse.expires_at <= inverse.created_at ||
              inverse.expires_at > inverse.created_at + 604_800_000
            )
              throw new Error("Invalid standalone inverse lifetime");
            // An unknown inverse is the record that a change may have happened: expiry ends only its undo (#5577).
            db.query(
              "DELETE FROM standalone_inverses WHERE expires_at<=? AND state<>'unknown'",
            ).run(inverse.created_at);
            db.query(`INSERT INTO standalone_inverses (id,brain_id,account_identity,operation,state,inverse_json,
              precondition_json,created_at,expires_at) VALUES(?,?,?,?,'prepared',?,?,?,?)`).run(
              inverse.id,
              inverse.brain_id,
              inverse.account_identity,
              inverse.operation,
              JSON.stringify(inverse.inverse),
              JSON.stringify(inverse.precondition),
              inverse.created_at,
              inverse.expires_at,
            );
          })
          .immediate(),
      ),
    settleStandalone: (id, state, result, inverse) => {
      const settled = use("write", false, (db) =>
        db
          .transaction(() => {
            key.parse(id);
            if (state === "withdrawn") {
              db.query("DELETE FROM standalone_inverses WHERE id=? AND state='prepared'").run(id);
              return true;
            }
            if (result) {
              key.parse(result.id);
              if ("fingerprint" in result)
                z.string()
                  .regex(/^[a-f0-9]{64}$/)
                  .parse(result.fingerprint);
              if (
                (state === "confirmed") !== "fingerprint" in result ||
                ("verified" in result && result.verified !== false)
              )
                throw new Error(
                  "A confirmed draft keeps its fingerprint; an unknown one only its unverified id",
                );
            }
            if (inverse !== undefined) {
              z.record(z.string(), z.unknown()).parse(inverse);
              if (result) throw new Error("A narrowed modify inverse carries no draft result");
              const row = db
                .query<{ operation: string }, [string]>(
                  "SELECT operation FROM standalone_inverses WHERE id=? AND state='prepared'",
                )
                .get(id);
              if (row?.operation !== "gmail.modify")
                throw new Error("Only a modify narrows its inverse");
            }
            // Every settlement reads the stored record one way first, one that replaces it with a supplied `inverse`
            // included (#5599 items 47 and 50): one that reads two ways, or none, is neither settled from, edited nor
            // replaced. It stays prepared, as stored, never executable, and the next run's settlement sets it aside
            // (`settleInterruptedStandalone`).
            const prepared = db
              .query<{ operation: string; inverse_json: string }, [string]>(
                "SELECT operation,inverse_json FROM standalone_inverses WHERE id=? AND state='prepared'",
              )
              .get(id);
            const record = prepared ? storedRecord(prepared.inverse_json) : null;
            if (prepared && record === null)
              throw new Error("Standalone inverse record is unreadable");
            // A modify whose outcome is unknown keeps the inverse of only the calls it recorded (#5520).
            const unknown =
              state === "unknown" && !result && prepared?.operation === "gmail.modify" && record
                ? unknownGmailModifyInverse(record)
                : null;
            const replacement = inverse ?? unknown ?? undefined;
            // A confirmed modify drops its record of the calls; a whole or narrowed inverse is what it keeps.
            const changed = db
              .query(`UPDATE standalone_inverses SET state=?, inverse_json=CASE WHEN ? IS NOT NULL THEN ? WHEN ? IS NULL THEN json_remove(inverse_json,'$.${RECORDED_CHANGES}')
          ELSE json_set(inverse_json,'$.result',json(?)) END WHERE id=? AND state='prepared'`)
              .run(
                state,
                replacement === undefined ? null : 1,
                replacement === undefined ? null : JSON.stringify(replacement),
                result ? JSON.stringify(result) : null,
                JSON.stringify(result ?? null),
                id,
              );
            if (changed.changes !== 1) throw new Error("Standalone inverse is not prepared");
            return true;
          })
          .immediate(),
      );
      // A dispatched write whose store is gone has no undo record: never a silent success.
      if (!settled && state !== "withdrawn") throw new Error("Standalone inverse store is missing");
    },
    standaloneState: (id, result) =>
      use("read", null, (db) => {
        key.parse(id);
        const expected =
          result === undefined
            ? null
            : z
                .strictObject({ id: key, fingerprint: z.string().regex(/^[a-f0-9]{64}$/) })
                .parse(result);
        if (
          !db
            .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='standalone_inverses'")
            .get()
        )
          return null;
        const row = db
          .query<{ state: string; inverse_json: string }, [string]>(
            "SELECT state,inverse_json FROM standalone_inverses WHERE id=?",
          )
          .get(id);
        if (!row) return null;
        if (row.state !== "confirmed") return row.state === "prepared" ? "prepared" : "unknown";
        // The whole record, read one way (#5599 item 47): one that reads two ways, or none, is no match.
        const record = storedRecord(row.inverse_json);
        if (record === null) return "unknown";
        const stored = record.result ?? null;
        if (expected === null) return stored === null ? "confirmed" : "unknown";
        return typeof stored === "object" &&
          stored !== null &&
          (stored as { id?: unknown }).id === expected.id &&
          (stored as { fingerprint?: unknown }).fingerprint === expected.fingerprint
          ? "confirmed"
          : "unknown";
      }),
    recordStandaloneChange: (id, messageId) => {
      const recorded = use("write", false, (db) =>
        db
          .transaction(() => {
            key.parse(id);
            key.parse(messageId);
            const row = db
              .query<{ inverse_json: string }, [string, number]>(
                "SELECT inverse_json FROM standalone_inverses WHERE id=? AND state='prepared' AND operation='gmail.modify' AND expires_at>?",
              )
              .get(id, Date.now());
            if (!row) throw new Error("Only a prepared, live modify inverse records a change");
            // A record that reads two ways, or none, records nothing and stays as stored (#5599 item 47).
            const record = storedRecord(row.inverse_json);
            if (record === null) throw new Error("Standalone inverse record is unreadable");
            db.query(
              "UPDATE standalone_inverses SET inverse_json=? WHERE id=? AND state='prepared'",
            ).run(JSON.stringify(recordGmailModifyChange(record, messageId)), id);
            return true;
          })
          .immediate(),
      );
      if (!recorded) throw new Error("Standalone inverse store is missing");
    },
    settleInterruptedStandalone: (now = Date.now()) =>
      use("write", { settled: 0, unreadable: [] }, (db) =>
        db
          .transaction(() => {
            z.number().int().nonnegative().parse(now);
            // A ledger that never held a standalone write has nothing to settle.
            if (
              !db
                .query(
                  "SELECT 1 FROM sqlite_master WHERE type='table' AND name='standalone_inverses'",
                )
                .get()
            )
              return { settled: 0, unreadable: [] };
            const rows = db
              .query<{ id: string; operation: string; inverse_json: string }, []>(
                "SELECT id,operation,inverse_json FROM standalone_inverses WHERE state='prepared'",
              )
              .all();
            const unreadable: string[] = [];
            for (const row of rows) {
              // Each row on its own: an unreadable one still becomes unknown, as stored, and never executes as prepared (#5592).
              const { inverse, unreadable: unread } = settledGmailInverse(
                row.operation,
                row.inverse_json,
              );
              if (unread) {
                unreadable.push(row.id);
                withSetAsideColumns(db);
                db.query(
                  "UPDATE standalone_inverses SET state='unknown', set_aside_reason='write_record_unreadable', set_aside_at=? WHERE id=? AND state='prepared'",
                ).run(now, row.id);
              } else if (inverse)
                db.query(
                  "UPDATE standalone_inverses SET state='unknown', inverse_json=? WHERE id=? AND state='prepared'",
                ).run(JSON.stringify(inverse), row.id);
              else
                db.query(
                  "UPDATE standalone_inverses SET state='unknown' WHERE id=? AND state='prepared'",
                ).run(row.id);
            }
            return { settled: rows.length, unreadable };
          })
          .immediate(),
      ),
    standaloneWrites: (brainId) => {
      key.parse(brainId);
      return use("read", [], (db) => {
        // A ledger that never held a standalone write lists none.
        if (
          !db
            .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='standalone_inverses'")
            .get()
        )
          return [];
        return db
          .query<Record<string, unknown>, [string]>(
            "SELECT * FROM standalone_inverses WHERE brain_id=? ORDER BY created_at,id",
          )
          .all(brainId)
          .map(listedWrite);
      });
    },
    list: (brainId, principalId) => {
      key.parse(brainId);
      if (principalId !== undefined) key.parse(principalId);
      return use("read", [], (db) =>
        db
          .query<
            GoogleApproval,
            [string, string | null, string | null]
          >(`SELECT * FROM remembered_approvals
        WHERE brain_id=? AND (? IS NULL OR principal_id=?) ORDER BY approved_at,id`)
          .all(brainId, principalId ?? null, principalId ?? null),
      );
    },
    approvals: (raw) => {
      const s = scopeSchema.parse(raw);
      return use("read", [], (db) =>
        db
          .query<GoogleApproval, [string, string, string]>(`SELECT * FROM remembered_approvals
        WHERE principal_id=? AND brain_id=? AND account_identity=?`)
          .all(s.principal_id, s.brain_id, s.account_identity),
      );
    },
    remember: (raw, operation, entities, at) =>
      use("create", undefined, (db) =>
        db
          .transaction(() => {
            const s = scopeSchema.parse(raw);
            z.enum(GOOGLE_OPERATIONS).parse(operation);
            z.array(key).min(1).max(100).parse(entities);
            z.number().int().nonnegative().parse(at);
            for (const entity of new Set(entities))
              db.query(`INSERT INTO remembered_approvals VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(principal_id,brain_id,account_identity,operation,entity) DO NOTHING`).run(
                randomUUID(),
                s.principal_id,
                s.brain_id,
                s.account_identity,
                operation,
                entity,
                at,
              );
          })
          .immediate(),
      ),
    revoke: (brainId, id, principalId) => {
      key.parse(brainId);
      key.parse(id);
      if (principalId !== undefined) key.parse(principalId);
      return use(
        "write",
        false,
        (db) =>
          db
            .query(
              "DELETE FROM remembered_approvals WHERE brain_id=? AND id=? AND (? IS NULL OR principal_id=?)",
            )
            .run(brainId, id, principalId ?? null, principalId ?? null).changes > 0,
      );
    },
    purge: (store, account) => {
      z.enum(["remembered_approvals", "sent_digests", "standalone_inverses"]).parse(store);
      key.nullable().parse(account);
      return use("write", 0, (db) =>
        db
          .transaction(() => {
            // A ledger that predates the store holds none of its rows.
            if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(store))
              return 0;
            const clause = account === null ? "1=1" : "account_identity=?";
            const args = account === null ? [] : [account];
            db.query(`DELETE FROM ${store} WHERE ${clause}`).run(...args);
            return db
              .query<{ n: number }, string[]>(`SELECT COUNT(*) AS n FROM ${store} WHERE ${clause}`)
              .get(...args)!.n;
          })
          .immediate(),
      );
    },
    close: () => {
      closed = true;
    },
  };
}
