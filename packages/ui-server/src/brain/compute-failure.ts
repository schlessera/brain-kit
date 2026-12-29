/**
 * What a hosted compute failure is, for Activity, owner status, the log and
 * the ledger's receipts (#3347). Exception text from a database, an embedder
 * or a vendor can carry a path or a credential, so none of it is kept: only
 * the failed step, a class and a code, each from a fixed set.
 */

const messages = {
  publication: "Could not publish the job after its reservation settled",
  observation: "Could not commit or verify the observed job state",
  visit: "Could not complete the hosted job visit",
  budget: "Could not commit or verify the compute reservation",
  activity: "Could not commit or verify the Activity run and rollup",
  host: "Could not commit or verify the hosted job settlement",
};
export type SettlementSite = keyof typeof messages;
export const settlementMessage = (site: SettlementSite): string => messages[site];

/** Failures the host established itself, with no exception behind them. */
type HostFailure =
  | "AdmissionMissing"
  | "AdmissionUnreadable"
  | "CleanupUnverified"
  | "CoreUnavailable"
  | "JobRecordMissing"
  | "JobRefused"
  | "ProviderBlocked"
  | "ReleaseFailed";

/** A write that reported success but whose stored result is missing or different. */
export class ComputeVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComputeVerificationError";
  }
}

/** The host's credential lookup threw. Its own error can quote the value. */
export class ComputeCredentialError extends Error {
  constructor() {
    super("The compute credential could not be read");
    this.name = "ComputeCredentialError";
  }
}

const CLASSES = new Set([
  "AbortError",
  "AggregateError",
  "ComputeCredentialError",
  "ComputeVerificationError",
  "Error",
  "RangeError",
  "SQLiteError",
  "SqliteWriterClosed",
  "SyntaxError",
  "TimeoutError",
  "TypeError",
]);
const CODES = new Set([
  "EACCES",
  "EAGAIN",
  "EBUSY",
  "EDQUOT",
  "EEXIST",
  "EINVAL",
  "EIO",
  "EISDIR",
  "ELOOP",
  "EMFILE",
  "ENFILE",
  "ENOENT",
  "ENOSPC",
  "ENOTDIR",
  "EPERM",
  "EROFS",
  "ESTALE",
  "ETIMEDOUT",
  "SQLITE_BUSY",
  "SQLITE_CANTOPEN",
  "SQLITE_CONSTRAINT",
  "SQLITE_CORRUPT",
  "SQLITE_ERROR",
  "SQLITE_FULL",
  "SQLITE_IOERR",
  "SQLITE_LOCKED",
  "SQLITE_MISUSE",
  "SQLITE_NOMEM",
  "SQLITE_NOTADB",
  "SQLITE_PERM",
  "SQLITE_PROTOCOL",
  "SQLITE_READONLY",
  "SQLITE_SCHEMA",
]);

/** The class and code of any thrown value. Reading either never throws. */
export function computeFailureKind(error: unknown): {
  errorClass: string;
  errorCode: string | null;
} {
  const property = (key: "name" | "code"): unknown => {
    try {
      return error !== null && (typeof error === "object" || typeof error === "function")
        ? Reflect.get(error, key)
        : undefined;
    } catch {
      return undefined;
    }
  };
  if (error instanceof ComputeSettlementError)
    return { errorClass: error.errorClass, errorCode: error.errorCode };
  const name = property("name");
  const code = property("code");
  // An extended SQLite code (SQLITE_BUSY_SNAPSHOT) reads as its primary one.
  const known =
    typeof code === "string" ? (/^SQLITE_[A-Z]+(?=_)/.exec(code)?.[0] ?? code) : undefined;
  return {
    errorClass: typeof name === "string" && CLASSES.has(name) ? name : "unknown",
    errorCode: known !== undefined && CODES.has(known) ? known : null,
  };
}

/** One failed step of a job's visit. It holds no reference to the error behind it. */
export class ComputeSettlementError extends Error {
  readonly errorClass: string;
  readonly errorCode: string | null;
  constructor(
    readonly site: SettlementSite,
    reason: HostFailure | { error: unknown },
  ) {
    super(messages[site]);
    this.name = "ComputeSettlementError";
    const kind =
      typeof reason === "string"
        ? { errorClass: reason, errorCode: null }
        : computeFailureKind(reason.error);
    this.errorClass = kind.errorClass;
    this.errorCode = kind.errorCode;
  }
}
