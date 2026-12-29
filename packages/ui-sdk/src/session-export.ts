/** The session evidence export's client-safe types (epic #1767). */

/** The worker directory every copy an agent fetches lies in (#2778). Nothing below it is ever promoted. */
export const SESSION_EXPORT_COPY_DIR = "/tmp/brain-exports" as const;

/** Why an export was refused. Additive: treat an unknown code as a refusal. */
export type SessionExportRefusalCode =
  | "source-unsupported"
  | "source-changed"
  | "source-too-large"
  | "record-too-large"
  | "output-too-large"
  | "artifact-capacity"
  | "activity-size-unenforceable"
  | "activity-snapshot-unavailable"
  | "activity-changed"
  | "cancelled"
  | "revoked"
  | "not-permitted"
  | "interrupted"
  | "preparation-failed"
  | "preparation-busy"
  | "transfer-busy"
  | "storage-full"
  | "store-unavailable"
  | "artifact-lost"
  | "expired";

/** A refusal of the whole export. Carries sizes and names, never a source value. */
export interface SessionExportRefusal {
  readonly code: SessionExportRefusalCode;
  /** Whether asking again may succeed with nothing else changed. */
  readonly retry: boolean;
  readonly limitBytes?: number;
  readonly observedBytes?: number;
  readonly source?: "transcript" | "activity";
  readonly column?: string;
  /**
   * For `activity-size-unenforceable`: what the SQLite check found. For
   * `store-unavailable`: why the server's export store cannot be used. Additive.
   */
  readonly reason?:
    | "sqlite-version"
    | "probe-mismatch"
    | "probe-error"
    | "closing"
    | "no-database-file"
    | "unsafe-directory"
    | "busy"
    | "damaged"
    | "io";
  readonly sqlite?: { readonly version: string | null; readonly sourceId: string | null };
  readonly required?: string;
  /** For `artifact-capacity`: when the next stored export expires. */
  readonly freesAt?: string;
}

/**
 * Why a prepared export was not copied into the agent's turn temp (#2778):
 * any export refusal, or `no-worker`, `worker-capacity` (for it, `limitBytes`
 * is what the copy needs and `observedBytes` what is free), `incomplete`, or
 * `unknown-export` when the conversation has no export with that id.
 */
export interface SessionExportCopyRefusal extends Omit<SessionExportRefusal, "code"> {
  readonly code:
    | SessionExportRefusalCode
    | "no-worker"
    | "worker-capacity"
    | "incomplete"
    | "unknown-export";
}

/**
 * What the SQLite library this server loaded answered when asked to measure a
 * value without returning it. An export needs `supported`; `unknown` means the
 * question itself failed.
 */
export interface SessionExportSqlite {
  readonly version: string | null;
  readonly sourceId: string | null;
  readonly octetLength: "supported" | "unsupported" | "unknown";
  readonly checkedAt: string;
}

/** Why content is missing from an export file. Additive. */
export type SessionExportOmission =
  | "reasoning"
  | "credential-field"
  | "config-path"
  | "unverifiable-call"
  | "attachment"
  | "runtime-config"
  | "unsupported"
  | "principal";

/** A place where the retained evidence itself is incomplete. Additive. */
export type SessionExportGap = "record-unsupported" | "broken-parent" | "activity-pruned";

/** The coverage an export file ends with: counts, never a value, name or path from a source. */
export interface SessionExportCoverage {
  readonly retained: "all-supported" | "partial";
  readonly records: number;
  readonly storedBytesRead: number;
  readonly inspectedBytes: number;
  readonly cutoff: { readonly storedBytes: number };
  readonly trailingPartial: boolean;
  readonly concurrentEdits: "not-detected";
  readonly subordinateFiles: number;
  readonly omissions: readonly {
    readonly reason: SessionExportOmission;
    readonly count: number;
    readonly bytes: number;
  }[];
  readonly gaps: {
    readonly kinds: readonly { readonly kind: SessionExportGap; readonly count: number }[];
    readonly list: readonly { readonly kind: SessionExportGap; readonly seq: number }[];
    /** False when there were more gaps than `list` holds. */
    readonly listComplete: boolean;
  };
  readonly activity: {
    readonly runs: number;
    readonly prunedRuns: number;
    readonly events: number;
    readonly payloadTruncated: number;
    readonly typeAnomalies: readonly { readonly column: string; readonly count: number }[];
  };
  readonly lookup: { readonly keys: number };
}

/** The limits this server applies to a session export. */
export interface SessionExportLimits {
  readonly outputBytes: number;
  readonly sourceBytes: number;
  readonly recordBytes: number;
  /** How long a finished export can be fetched. Fetching it does not extend this. */
  readonly ttlSeconds: number;
  /** Fetches that may run at the same time. */
  readonly transfers: number;
  /** How many exports of the largest size the server's storage holds, finished and preparing together. */
  readonly effectiveMaxSizeAllowances: number;
  readonly sqlite: SessionExportSqlite;
}

/** Additive: treat an unknown state as one that cannot be fetched. */
export type SessionExportState = "preparing" | "ready" | "refused" | "cancelled" | "expired";

export interface SessionExportStatus {
  readonly id: string;
  readonly sessionId: string;
  readonly surface: "api" | "bridge";
  readonly state: SessionExportState;
  readonly createdAt: string;
  /** Only while preparing. A gauge against the source limit, not a share of the work done. */
  readonly progress?: { readonly inspectedBytes: number; readonly limitBytes: number };
  /** Once ready, and still there after it expired. */
  readonly artifact?: {
    readonly bytes: number;
    readonly sha256: string;
    readonly filename: string;
    readonly readyAt: string;
    readonly expiresAt: string;
    readonly coverage: SessionExportCoverage;
  };
  /** Why it is `refused` or `cancelled`. */
  readonly outcome?: SessionExportRefusal;
  /**
   * The latest fetch. `sent` means the server handed over every byte. It does
   * not show that the other side saved them.
   */
  readonly transfer?: {
    /** Who fetched it: a browser or API client, or the agent into its turn temp. */
    readonly surface: "api" | "bridge";
    readonly state: "active" | "sent" | "incomplete";
    readonly bytesSent: number;
    readonly startedAt: string;
    readonly endedAt?: string;
  };
}

/** A session's exports, newest first, with the limits a new one would get. */
export interface SessionExportList {
  readonly limits: SessionExportLimits;
  readonly exports: readonly SessionExportStatus[];
}
