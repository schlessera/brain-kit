/**
 * Chooses the SQLite library this process loads (#2776). It must run before
 * anything opens a database: SQLite loads once per process, and Bun refuses
 * another library afterwards. A host therefore imports
 * `@schlessera/brain-ui-server/sqlite-bootstrap` as the first import of its
 * entry, or names it in Bun's `preload`; `app.ts` imports it first as well.
 * Only macOS uses it, because Bun carries its own SQLite everywhere else.
 *
 * It imports nothing but `bun:sqlite`, so it reads its own variable rather
 * than loading `src/config/env.ts`; `check-env-access.ts` allows that one name
 * here. The variable is described in `ENV_VARS` like every other.
 */
import { Database } from "bun:sqlite";

/**
 * What was asked for, and Bun's refusal if there was one. Not evidence of the
 * library in use: only a query on an open connection shows that
 * (`probeSqlite`).
 */
export interface SqliteLibraryRequest {
  readonly path: string | null;
  readonly error: string | null;
}

export const sqliteLibraryRequest: SqliteLibraryRequest = requestLibrary();

function requestLibrary(): SqliteLibraryRequest {
  const path = process.env.BRAIN_SQLITE_LIBRARY || null;
  if (!path) return { path, error: null };
  try {
    Database.setCustomSQLite(path);
    return { path, error: null };
  } catch (error) {
    return { path, error: error instanceof Error ? error.message : String(error) };
  }
}
