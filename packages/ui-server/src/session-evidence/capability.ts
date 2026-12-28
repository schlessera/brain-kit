import type { SessionExportSqlite } from "@schlessera/brain-ui-sdk/protocol";
import type { SqliteCapability } from "../db/evidence-activity.js";
import type { SqliteLibraryRequest } from "../db/sqlite-bootstrap.js";

export function sqliteStatus(sqlite: SqliteCapability, checkedAt: number): SessionExportSqlite {
  const { version, sourceId, octetLength } = sqlite;
  return { version, sourceId, octetLength, checkedAt: new Date(checkedAt).toISOString() };
}

/** The startup log line. It names the library a query found, never the one that was asked for. */
export function sqliteStartupLine(sqlite: SqliteCapability): string {
  const source = sqlite.sourceId ? ` (${sqlite.sourceId})` : "";
  const library = `SQLite ${sqlite.version ?? "version unknown"}${source}`;
  const outcome = {
    supported: "octet_length supported",
    unsupported: "octet_length unsupported; session export will refuse.",
    unknown: "octet_length could not be checked; session export will refuse until it can.",
  }[sqlite.octetLength];
  return `session export: ${library} — ${outcome}`;
}

/** Bun's refusal of the requested library, or null when there was none to report. */
export function sqliteRequestLine({ path, error }: SqliteLibraryRequest): string | null {
  return path && error
    ? `session export: BRAIN_SQLITE_LIBRARY was not loaded (${error}). Import @schlessera/brain-ui-server/sqlite-bootstrap before anything opens a database.`
    : null;
}
