/** The session evidence export's client-safe types (epic #1767). */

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
  | "preparation-failed";

/** A refusal of the whole export. Carries sizes and names, never a source value. */
export interface SessionExportRefusal {
  readonly code: SessionExportRefusalCode;
  /** Whether asking again may succeed with nothing else changed. */
  readonly retry: boolean;
  readonly limitBytes?: number;
  readonly observedBytes?: number;
  readonly source?: "transcript" | "activity";
  readonly column?: string;
  /** Only for `activity-size-unenforceable`: what the SQLite check found. */
  readonly reason?: "sqlite-version" | "probe-mismatch" | "probe-error";
  readonly sqlite?: { readonly version: string | null; readonly sourceId: string | null };
  readonly required?: string;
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
