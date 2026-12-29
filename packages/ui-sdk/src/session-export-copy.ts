import type { SessionExportCopyRefusal, SessionExportRefusal } from "./session-export.js";

export interface SessionExportRefusalText {
  /** The outcome in a few words. */
  readonly title: string;
  /** What was and was not prepared, and what to do. */
  readonly text: string;
}

const MIB = 1024 * 1024;

/** "12.4 MB", "820 KB", "12 bytes". Binary units under their everyday names. */
export function formatExportBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  const [value, unit] = bytes < MIB ? [bytes / 1024, "KB"] : [bytes / MIB, "MB"];
  return `${value >= 100 || Number.isInteger(value) ? Math.round(value) : value.toFixed(1)} ${unit}`;
}

/**
 * The words for one refused export or copy, the same on every surface: the
 * sheet, the transcript card and the agent's tool result (#2778). `time`
 * renders an ISO time for the reader; without it the time stays ISO.
 */
export function describeSessionExportRefusal(
  refusal: SessionExportRefusal | SessionExportCopyRefusal,
  options: { time?: (iso: string) => string; allowances?: number } = {},
): SessionExportRefusalText {
  const { time = (iso: string) => iso, allowances } = options;
  const { limitBytes, observedBytes } = refusal;
  const limit = limitBytes === undefined ? "" : ` The limit is ${formatExportBytes(limitBytes)}.`;
  switch (refusal.code) {
    case "source-unsupported":
      return {
        title: "No stored record to export",
        text: "This session has no stored transcript this server can read. No file was made.",
      };
    case "source-changed":
      return {
        title: "The session changed",
        text: "This session's records changed while they were being read. No file was made. Try again in a moment.",
      };
    case "activity-changed":
      return {
        title: "Activity changed",
        text: "This session's Activity changed while it was being read. No file was made. Try again in a moment.",
      };
    case "source-too-large":
      return {
        title: "Too large to export",
        text: `This session's stored records are larger than the export reads.${limit} No file was made, and nothing was cut short.`,
      };
    case "record-too-large":
      return {
        title: "Too large to export",
        text: `One stored record is larger than the export reads.${limit} No file was made, and nothing was cut short.`,
      };
    case "output-too-large":
      return {
        title: "Too large to export",
        text: `The file would be larger than an export may be.${limit} No file was kept, and nothing was cut short.`,
      };
    case "artifact-capacity":
      // Only an admission knows how much is stored; a preparation that ran out does not.
      if (observedBytes === undefined)
        return {
          title: "Export storage is full",
          text: "Export storage filled while the file was being prepared. No file was made.",
        };
      return {
        title: "Export storage is full",
        text: `Export storage is full${
          allowances === undefined
            ? ""
            : `: it holds up to ${allowances} full-size ${allowances === 1 ? "export" : "exports"} at a time`
        }. Nothing was read. Space frees when an earlier export expires${
          refusal.freesAt ? ` (next ${time(refusal.freesAt)})` : ""
        }.`,
      };
    case "activity-size-unenforceable": {
      const { version } = refusal.sqlite ?? {};
      const found = refusal.reason === "sqlite-version" && version ? ` It has ${version}` : "";
      const needed = refusal.required
        ? `${found ? "; it needs" : " It needs"} ${refusal.required}`
        : "";
      return {
        title: "This server can't export safely",
        text: `This server can't read Activity safely for export, because of its SQLite library.${
          found || needed ? `${found}${needed}.` : ""
        } Nothing was made. The library has to be updated on the server.`,
      };
    }
    case "activity-snapshot-unavailable":
      return {
        title: "Activity can't be read",
        text: "This server could not take one consistent view of the session's Activity. No file was made.",
      };
    case "cancelled":
      return { title: "Cancelled", text: "The export was cancelled. No file was kept." };
    case "revoked":
      return {
        title: "Access ended",
        text: "Access to this session ended while the export was running. It was stopped, and no file was handed over.",
      };
    case "not-permitted":
      return {
        title: "Not allowed",
        text: "Exporting this session is not allowed here. Nothing was read.",
      };
    case "interrupted":
      return {
        title: "Interrupted",
        text: "The server stopped while the file was being prepared. No file was kept.",
      };
    case "preparation-failed":
      return {
        title: "The export failed",
        text: "The server could not finish the file. No file was kept. Its log says why.",
      };
    case "preparation-busy":
      return {
        title: "Another export is being prepared",
        text: "This server prepares one export at a time. Nothing was read for this one. Try again in a moment.",
      };
    case "transfer-busy":
      return {
        title: "Downloads are busy",
        text: "As many exports as this server sends at a time are already being sent. The file is still ready. Try again when one finishes.",
      };
    case "storage-full":
      return {
        title: "The server's disk is full",
        text: "The server has no disk space left for this. No file was made.",
      };
    case "store-unavailable":
      return {
        title: "Export storage is unavailable",
        text: `${
          (
            {
              closing: "The server is shutting down.",
              "no-database-file":
                "This server keeps no database file, so it has nowhere to keep exports.",
              "unsafe-directory":
                "The server's export folder has an owner or permissions it does not trust.",
              busy: "The server's export records are in use.",
              damaged: "The server's export records are damaged.",
            } as Record<string, string>
          )[refusal.reason ?? ""] ?? "The server could not use its export folder."
        } No file was made or handed over.`,
      };
    case "artifact-lost":
      return {
        title: "The file is gone",
        text: "The prepared file is missing or was changed on the server, so it is not sent. Prepare it again.",
      };
    case "expired":
      return {
        title: "Expired",
        text: "This export has expired and its file was removed. Prepare a new one; it reads the records as they are now.",
      };
    case "unknown-export":
      return {
        title: "No such export",
        text: "This conversation has no export with that id. Nothing was copied.",
      };
    case "no-worker":
      return {
        title: "No copy was made",
        text: "This turn has no temporary files to hold it, so no copy was made. The prepared file is unchanged.",
      };
    case "worker-capacity":
      return {
        title: "Not enough space in turn temp",
        text: `The export does not fit in this turn's temporary files${
          observedBytes === undefined || limitBytes === undefined
            ? ""
            : `: it needs ${formatExportBytes(limitBytes)}, and ${formatExportBytes(observedBytes)} is free`
        }. No copy was kept. The prepared file is unchanged.`,
      };
    case "incomplete":
      return {
        title: "The copy was not finished",
        text: "The export could not be copied and verified, so no copy is offered. The prepared file is unchanged.",
      };
    default:
      return { title: "Not exported", text: "The export was refused. No file was made." };
  }
}
