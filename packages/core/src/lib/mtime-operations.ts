import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

/** Immutable. Only revocations need to be observed: an accept must cover
 * every tombstone for its exact identity, including those learned later. */
export interface MtimeOperation {
  id: string;
  path: string;
  hash: string;
  kind: "accept" | "revoke";
  observed: string[];
}

function hasOperations(db: Database): boolean {
  return !!db
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mtime_operations'")
    .get();
}

/** As stored, so `observed` is JSON text. */
type OperationRow = Omit<MtimeOperation, "observed"> & { observed: string };

export function operationRows(db: Database): OperationRow[] {
  if (!hasOperations(db)) return []; // Read-only, before schema 18.
  return db
    .query("SELECT id, path, hash, kind, observed FROM mtime_operations ORDER BY id")
    .all() as OperationRow[];
}

export function readOperations(db: Database): MtimeOperation[] {
  return operationRows(db).map((row) => ({ ...row, observed: JSON.parse(row.observed) }));
}

/** Add operations from outside this database. All or none: a reused ID, or an
 * observation that names anything but a revoke of the same path and hash once
 * the two sets are combined, leaves the database as it was. */
export function mergeOperations(db: Database, operations: MtimeOperation[]): void {
  if (!operations.length) return;
  db.transaction(() => {
    insertOperations(db, operations);
    // Either side of a bad pair can be the one just added.
    const invalid = db
      .query(
        `SELECT 1 FROM mtime_operations a, json_each(a.observed) seen
         JOIN mtime_operations r ON r.id = seen.value
         WHERE r.kind <> 'revoke' OR r.path <> a.path OR r.hash <> a.hash LIMIT 1`,
      )
      .get();
    if (invalid) throw new Error("Invalid observation in mechanical-edit operations");
  }).immediate();
}

function insertOperations(db: Database, operations: MtimeOperation[]): void {
  if (!operations.length) return;
  const insert = db.query(
    "INSERT INTO mtime_operations (id,path,hash,kind,observed) VALUES (?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
  );
  const same = db.query(
    "SELECT 1 FROM mtime_operations WHERE id=? AND path=? AND hash=? AND kind=? AND observed=?",
  );
  for (const op of operations) {
    const row = [op.id, op.path, op.hash, op.kind, JSON.stringify(op.observed)];
    if (!insert.run(...row).changes && !same.get(...row))
      throw new Error("Conflicting mechanical-edit operation ID");
  }
}

/** An accept of the identity that observed every revocation of it known here. */
const accepted = (path: string, hash: string) => `EXISTS (
    SELECT 1 FROM mtime_operations a
    WHERE a.path=${path} AND a.hash=${hash} AND a.kind='accept'
      AND NOT EXISTS (
        SELECT 1 FROM mtime_operations r
        WHERE r.path=a.path AND r.hash=a.hash AND r.kind='revoke'
          AND r.id NOT IN (SELECT value FROM json_each(a.observed))
      )
  )`;

/** One write transaction binds the indexed hash, observed tombstones and
 * operation. Tag maintenance also supplies the hash it actually wrote.
 *
 * Returns how many documents the acknowledgement covers. An accept that would
 * observe nothing new is not recorded again, since operations are kept
 * forever. A revoke always is: it must also beat an accept that observed the
 * earlier ones and has not arrived yet. */
export function recordMtimes(
  db: Database,
  kind: MtimeOperation["kind"],
  path?: string,
  expectedHash?: string,
): number {
  return db
    .transaction(() => {
      const rows = db
        .query(
          "SELECT path, content_hash AS hash FROM documents WHERE file_mtime IS NOT NULL" +
            (path === undefined ? "" : " AND path = ?"),
        )
        .all(...(path === undefined ? [] : [path])) as { path: string; hash: string | null }[];
      const revocations = db.query(
        "SELECT id FROM mtime_operations WHERE path=? AND hash=? AND kind='revoke' ORDER BY id",
      );
      // Never leave a second date-only acknowledgement behind for an
      // explicit operation. A different hash must not inherit its effect.
      const clearLegacy = db.query(
        "UPDATE documents SET accepted_mtime = NULL WHERE path = ? AND accepted_mtime IS NOT NULL",
      );
      const repeated = db.query(`SELECT 1 WHERE ${accepted("?", "?")}`);
      const operations: MtimeOperation[] = [];
      let covered = 0;
      for (const row of rows) {
        if (expectedHash !== undefined && expectedHash !== row.hash) continue;
        if (!row.hash || !/^[0-9a-f]{64}$/.test(row.hash))
          throw new Error("Run brain index before acknowledging edits without an indexed hash.");
        clearLegacy.run(row.path);
        covered++;
        if (kind === "accept" && repeated.get(row.path, row.hash)) continue;
        const observed =
          kind === "accept"
            ? (revocations.all(row.path, row.hash) as { id: string }[]).map((r) => r.id)
            : [];
        operations.push({ id: randomUUID(), path: row.path, hash: row.hash, kind, observed });
      }
      insertOperations(db, operations);
      return covered;
    })
    .immediate();
}

/** Predicate for a documents row. An older local baseline remains usable
 * until its bytes change or an operation explicitly supersedes it. */
export function unacknowledged(db: Database): string {
  const legacy = "(accepted_mtime IS NULL OR file_mtime > accepted_mtime)";
  if (!hasOperations(db)) return legacy;
  return `CASE WHEN EXISTS (
    SELECT 1 FROM mtime_operations op WHERE op.path=documents.path AND op.hash=documents.content_hash
  ) THEN NOT ${accepted("documents.path", "documents.content_hash")} ELSE ${legacy} END`;
}
