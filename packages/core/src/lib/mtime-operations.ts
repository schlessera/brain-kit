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

export function readOperations(db: Database): MtimeOperation[] {
  if (!hasOperations(db)) return []; // Read-only, before schema 18.
  const rows = db
    .query("SELECT id, path, hash, kind, observed FROM mtime_operations ORDER BY id")
    .all() as (Omit<MtimeOperation, "observed"> & { observed: string })[];
  return rows.map((row) => ({ ...row, observed: JSON.parse(row.observed) }));
}

export function mergeOperations(db: Database, operations: MtimeOperation[]): void {
  if (!operations.length) return;
  db.transaction(() => {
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
  }).immediate();
}

/** One write transaction binds the indexed hash, observed tombstones and
 * operation. Tag maintenance also supplies the hash it actually wrote. */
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
      const baseline = db.query(
        "UPDATE documents SET accepted_mtime = CASE WHEN ? = 'accept' THEN file_mtime END WHERE path = ?",
      );
      const operations: MtimeOperation[] = [];
      let count = 0;
      for (const row of rows) {
        if (expectedHash !== undefined && expectedHash !== row.hash) continue;
        // Indexes awaiting reindex after an old migration can lack hashes.
        // Keep that local baseline local; never infer a portable identity.
        if (row.hash === null && kind === "revoke")
          throw new Error("Run brain index before revoking edits without an indexed hash.");
        baseline.run(kind, row.path);
        count++;
        if (row.hash === null) continue;
        const observed =
          kind === "accept"
            ? (revocations.all(row.path, row.hash) as { id: string }[]).map((r) => r.id)
            : [];
        operations.push({ id: randomUUID(), path: row.path, hash: row.hash, kind, observed });
      }
      mergeOperations(db, operations);
      return count;
    })
    .immediate();
}

/** Predicate for a documents row. An older local baseline remains usable
 * until its bytes change or an operation explicitly supersedes it. */
export function unacknowledged(db: Database): string {
  const legacy = "(accepted_mtime IS NULL OR file_mtime > accepted_mtime)";
  if (!hasOperations(db)) return legacy;
  return `CASE WHEN EXISTS (
    SELECT 1 FROM mtime_operations op WHERE op.path=documents.path
  ) THEN NOT EXISTS (
    SELECT 1 FROM mtime_operations a
    WHERE a.path=documents.path AND a.hash=documents.content_hash AND a.kind='accept'
      AND NOT EXISTS (
        SELECT 1 FROM mtime_operations r
        WHERE r.path=a.path AND r.hash=a.hash AND r.kind='revoke'
          AND r.id NOT IN (SELECT value FROM json_each(a.observed))
      )
  ) ELSE ${legacy} END`;
}
