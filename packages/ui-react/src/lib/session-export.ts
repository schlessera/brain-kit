import {
  describeSessionExportRefusal,
  formatExportBytes,
  type SessionExportCopyRefusal,
  type SessionExportCoverage,
  type SessionExportGap,
  type SessionExportOmission,
  type SessionExportRefusalText,
  type SessionExportStatus,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BrainApi } from "./api-client.js";
import { clockTime } from "./format-time.js";

/** What a session export request ended in instead of an answer (#2778). */
export type SessionExportFailure =
  | { readonly kind: "refused"; readonly refusal: SessionExportCopyRefusal }
  /** The server has no export routes: it predates them. */
  | { readonly kind: "unsupported" }
  | { readonly kind: "unreachable" };

/** Reads a failed call. Anything that is not a named refusal is never dressed up as one. */
export function sessionExportFailure(error: unknown): SessionExportFailure {
  const { status, body } = (typeof error === "object" && error !== null ? error : {}) as {
    status?: number;
    body?: { refused?: SessionExportCopyRefusal; error?: string };
  };
  if (typeof body?.refused?.code === "string") return { kind: "refused", refusal: body.refused };
  if (status === 404)
    return body?.error === "No such export."
      ? { kind: "refused", refusal: { code: "unknown-export", retry: false } }
      : { kind: "unsupported" };
  return { kind: "unreachable" };
}

/** Why an export that is over has no file to fetch. An unknown state cannot be fetched either. */
export const sessionExportEnd = ({
  state,
  outcome,
}: Pick<SessionExportStatus, "state" | "outcome">): SessionExportCopyRefusal =>
  outcome ?? { code: state === "cancelled" ? "cancelled" : "expired", retry: false };

const at = (iso: string) => clockTime(Date.parse(iso));

/** The words for a failure, the same in the sheet and on the transcript card. */
export function describeSessionExportFailure(
  failure: SessionExportFailure,
  allowances?: number,
): SessionExportRefusalText {
  if (failure.kind === "refused") {
    if (failure.refusal.code === "unknown-export")
      return {
        title: "No such export",
        text: "This server no longer knows that export. Prepare a new one; it reads the records as they are now.",
      };
    return describeSessionExportRefusal(failure.refusal, {
      time: at,
      ...(allowances === undefined ? {} : { allowances }),
    });
  }
  return failure.kind === "unsupported"
    ? {
        title: "This server can't export sessions",
        text: "Its version has no session export. Nothing was read or made.",
      }
    : {
        title: "The server did not answer",
        text: "Whether anything was prepared is unknown. An export that is running keeps going on the server.",
      };
}

/**
 * Starts the browser's own download of a finished export, or answers why it
 * would not start. The server is asked first, because a navigation that is
 * refused would save the refusal as a file. That it started says nothing about
 * the file reaching the disk.
 */
export async function downloadSessionExport(
  api: BrainApi,
  sessionId: string,
  exportId: string,
): Promise<SessionExportFailure | undefined> {
  try {
    await api.checkSessionExportFile(sessionId, exportId);
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (status === undefined) return sessionExportFailure(error);
    // An answer to HEAD has no body, so the export itself says what became of it.
    try {
      const row = await api.sessionExport(sessionId, exportId);
      if (row.state === "preparing")
        return { kind: "refused", refusal: { code: "preparation-busy", retry: true } };
      if (row.state !== "ready") return { kind: "refused", refusal: sessionExportEnd(row) };
      // The file is still there: a refusal is about the downloads, anything else is not one.
      return status === 409
        ? { kind: "refused", refusal: { code: "transfer-busy", retry: true } }
        : sessionExportFailure(error);
    } catch (again) {
      return sessionExportFailure(again);
    }
  }
  const link = document.createElement("a");
  // An injected client answers through a guard that makes every method asynchronous.
  link.href = await api.sessionExportFileUrl(sessionId, exportId);
  // The server's Content-Disposition names the file.
  link.download = "";
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  return undefined;
}

const OMISSIONS: Record<SessionExportOmission, string> = {
  reasoning: "Recorded thinking",
  "credential-field": "Credential values",
  "config-path": "Contents of credential and settings files",
  "unverifiable-call": "Tool results that could not be checked",
  attachment: "Images and attachments",
  "runtime-config": "Runtime configuration",
  unsupported: "Entries this version cannot read",
  principal: "Account details",
};
const GAPS: Record<SessionExportGap, string> = {
  "record-unsupported": "Stored records that could not be read",
  "broken-parent": "Records whose parent is missing",
  "activity-pruned": "Activity runs whose detail was already removed",
};

/** The part of a coverage the sheet and the card both have. */
export interface SessionExportCoverageFacts {
  readonly retained: string;
  readonly records: number;
  readonly omissions: readonly { reason: string; count: number; bytes: number }[];
  readonly gaps: readonly { kind: string; count: number }[];
  readonly trailingPartial: boolean;
  readonly subordinateFiles: number;
}

export const coverageFacts = (coverage: SessionExportCoverage): SessionExportCoverageFacts => ({
  ...coverage,
  gaps: coverage.gaps.kinds,
});

/** One line of the coverage details: `−` was left out on purpose, `!` is missing from what is stored. */
interface SessionExportCoverageLine {
  readonly mark: "−" | "!";
  readonly kind: "left out" | "missing";
  readonly text: string;
}

const number = (n: number) => n.toLocaleString("en-US");

export function sessionExportCoverageLines(
  coverage: SessionExportCoverageFacts,
): SessionExportCoverageLine[] {
  const left = (text: string) => ({ mark: "−", kind: "left out", text }) as const;
  const missing = (text: string) => ({ mark: "!", kind: "missing", text }) as const;
  const name = (labels: Record<string, string>, key: string) =>
    Object.hasOwn(labels, key) ? labels[key]! : `Other (${key})`;
  return [
    ...coverage.omissions.map(({ reason, count, bytes }) =>
      left(
        `${name(OMISSIONS, reason)}: ${number(count)}${bytes ? ` · ${formatExportBytes(bytes)}` : ""}`,
      ),
    ),
    ...coverage.gaps.map(({ kind, count }) => missing(`${name(GAPS, kind)}: ${number(count)}`)),
    ...(coverage.subordinateFiles
      ? [missing(`Subagent transcripts not in this file: ${number(coverage.subordinateFiles)}`)]
      : []),
    ...(coverage.trailingPartial ? [missing("The last record was still being written")] : []),
  ];
}

/** "1,284 records · partial: 2 missing · 41 left out" */
export function sessionExportCoverageSummary(coverage: SessionExportCoverageFacts): string {
  const records = `${number(coverage.records)} ${coverage.records === 1 ? "record" : "records"}`;
  if (coverage.retained === "all-supported") return `${records} · everything stored that it reads`;
  const sum = (rows: readonly { count: number }[]) => rows.reduce((n, { count }) => n + count, 0);
  const missing =
    sum(coverage.gaps) + coverage.subordinateFiles + (coverage.trailingPartial ? 1 : 0);
  const left = sum(coverage.omissions);
  const parts = [
    missing ? `${number(missing)} missing` : "",
    left ? `${number(left)} left out` : "",
  ].filter(Boolean);
  return `${records} · partial${parts.length ? `: ${parts.join(" · ")}` : ""}`;
}
