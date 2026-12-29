import type { Database } from "bun:sqlite";

export interface LoadedLibrary {
  readonly version: string;
  readonly sourceId: string;
  readonly octetLength: boolean;
}

/**
 * Asks a connection which library it runs on. On purpose this is not the
 * server's own probe, whose answer the proof compares with this one.
 */
export function askConnection(db: Database): LoadedLibrary {
  const { version, sourceId } = db
    .query("SELECT sqlite_version() AS version, sqlite_source_id() AS sourceId")
    .get() as { version: string; sourceId: string };
  let octetLength = false;
  try {
    const row = db.query("SELECT octet_length('é') AS bytes").get() as { bytes: number | bigint };
    octetLength = Number(row.bytes) === 2;
  } catch (error) {
    if (!String(error).includes("no such function: octet_length")) throw error;
  }
  return { version, sourceId, octetLength };
}
