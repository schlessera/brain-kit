/**
 * The host must verify publication even without the optional core peer.
 * Graph, voice and other content readers use core's supported queries.
 * The former openBrainDb reader lives only in the legacy test fixtures.
 * https://github.com/schlessera/brain-kit/blob/aaed623c9a027dbc51cd06d0c29b1819a1afb9ca/packages/ui-server/src/db/brain-db.ts
 */
import { openSqlite } from "./open.js";

/** Historical publication floor. A successful probe does not qualify an index for queries. */
export const MIN_BRAIN_SCHEMA_VERSION = 3;

/**
 * Read a content page even if a covering index could answer a lighter query.
 * An empty documents table is valid. Let SQLite errors reach the caller so
 * it can distinguish a busy database from an unreadable one.
 */
export function canReadPublishedIndex(path: string): boolean {
  const db = openSqlite(path, { readonly: true });
  try {
    const row = db
      .query<{ value: string }, []>("SELECT value FROM index_metadata WHERE key = 'schema_version'")
      .get();
    if (!(Number.parseInt(row?.value ?? "", 10) >= MIN_BRAIN_SCHEMA_VERSION)) return false;
    db.query("SELECT content FROM documents NOT INDEXED LIMIT 1").get();
    return true;
  } finally {
    try {
      db.close();
    } catch {
      /* A failed close changes nothing the probe observed. */
    }
  }
}
