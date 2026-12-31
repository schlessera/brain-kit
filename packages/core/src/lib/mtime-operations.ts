import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  nullable,
  number,
  oneOf,
  rowShape,
  text,
} from "@schlessera/brain-common/internal/sqlite-rows";

const operationRow = rowShape<OperationRow>("operation", {
  path: text,
  id: text,
  hash: text,
  kind: oneOf("accept", "revoke"),
  observed: text,
  rowid: number,
});
const documentHashRow = rowShape("document hash", { path: text, hash: nullable(text) });
const revocationRow = rowShape("revocation", { id: text, rowid: number });

/** Immutable. Only revocations need to be observed: an accept must cover
 * every tombstone for its exact identity, including those learned later. */
export interface MtimeOperation {
  id: string;
  path: string;
  hash: string;
  kind: "accept" | "revoke";
  observed: string[];
}

/** What a checkpoint and the index may hold; anything else is no operation. */
export const operationSchema = z
  .object({
    id: z.string().uuid(),
    path: z
      .string()
      .refine(
        (path) =>
          !path.includes("\0") &&
          !/[\ud800-\udfff]/u.test(path) &&
          path.split("/").every((part) => part && part !== "." && part !== ".."),
      ),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    kind: z.enum(["accept", "revoke"]),
    observed: z.array(z.string().uuid()),
  })
  .strict()
  .refine(({ kind, id, observed }) =>
    kind === "revoke"
      ? observed.length === 0
      : observed.every((value, i) => value !== id && (!i || observed[i - 1]! < value)),
  );

function hasOperations(db: Database): boolean {
  return !!db
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mtime_operations'")
    .get();
}

/** As stored, so `observed` is JSON text. */
type OperationRow = Omit<MtimeOperation, "observed"> & { observed: string; rowid: number };

function operationRows(db: Database, path?: string): OperationRow[] {
  if (!hasOperations(db)) return []; // Read-only, before schema 18.
  return operationRow.all(
    db
      .query(
        `SELECT rowid, id, path, hash, kind, observed FROM mtime_operations
       ${path === undefined ? "" : "WHERE path = ?"} ORDER BY id`,
      )
      .all(...(path === undefined ? [] : [path])),
  );
}

export function readOperations(db: Database): MtimeOperation[] {
  return operationRows(db).map(({ id, path, hash, kind, observed }) => ({
    id,
    path,
    hash,
    kind,
    observed: JSON.parse(observed),
  }));
}

type MalformedRow = Pick<OperationRow, "id" | "rowid"> & { repaired?: MtimeOperation };

/**
 * The rows in the index that are no operation at all, so nothing can use them.
 * A revocation observes nothing: with a damaged list it still counts, and a
 * rebuild repairs it rather than bring back what it withdrew. With a path,
 * only the rows of that path.
 */
export function malformedOperations(db: Database, path?: string): MalformedRow[] {
  return operationRows(db, path).flatMap(({ rowid, ...row }) => {
    let observed: unknown;
    try {
      observed = JSON.parse(row.observed);
    } catch {
      observed = null;
    }
    if (operationSchema.safeParse({ ...row, observed }).success) return [];
    const revoke = row.kind === "revoke" && operationSchema.safeParse({ ...row, observed: [] });
    return [{ rowid, id: row.id, ...(revoke && revoke.success ? { repaired: revoke.data } : {}) }];
  });
}

/** Remove or repair those rows. Returns how many acknowledgements were lost. */
export function discardMalformedOperations(db: Database): number {
  const rows = malformedOperations(db);
  for (const { id, repaired } of rows)
    if (repaired) db.run("UPDATE mtime_operations SET observed = '[]' WHERE id = ?", [id]);
    else db.run("DELETE FROM mtime_operations WHERE id = ?", [id]);
  return rows.filter((row) => !row.repaired).length;
}

/** Not a row that is no operation: its list says nothing for certain, and
 * `json_each` fails on it or reads a value that is not a list. */
const usable = (malformed: MalformedRow[], row: string) =>
  `${row}.rowid NOT IN (${malformed.map(({ rowid }) => rowid).join()})`;

/** Give an empty table every row of another one as it is, damaged ones too, so
 * both answer alike. */
export function copyOperations(from: Database, to: Database): void {
  const insert = to.query(
    "INSERT INTO mtime_operations (id,path,hash,kind,observed) VALUES (?,?,?,?,?)",
  );
  to.transaction(() => {
    for (const row of operationRows(from))
      insert.run(row.id, row.path, row.hash, row.kind, row.observed);
  })();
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
        `SELECT 1 FROM (SELECT * FROM mtime_operations m WHERE ${usable(malformedOperations(db), "m")}) a,
         json_each(a.observed) seen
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

/** An accept of the identity that observed every revocation of it known here.
 * A damaged revocation still counts, a damaged accept does not. */
const accepted = (malformed: MalformedRow[], path: string, hash: string) => `EXISTS (
    SELECT 1 FROM mtime_operations a
    WHERE a.path=${path} AND a.hash=${hash} AND a.kind='accept' AND ${usable(malformed, "a")}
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
      const rows = documentHashRow.all(
        db
          .query(
            "SELECT path, content_hash AS hash FROM documents WHERE file_mtime IS NOT NULL" +
              (path === undefined ? "" : " AND path = ?"),
          )
          .all(...(path === undefined ? [] : [path])),
      );
      const revocations = db.query(
        "SELECT rowid, id FROM mtime_operations WHERE path=? AND hash=? AND kind='revoke' ORDER BY id",
      );
      const malformed = malformedOperations(db, path);
      const unusable = new Set(malformed.filter((op) => !op.repaired).map(({ rowid }) => rowid));
      // Never leave a second date-only acknowledgement behind for an
      // explicit operation. A different hash must not inherit its effect.
      const clearLegacy = db.query(
        "UPDATE documents SET accepted_mtime = NULL WHERE path = ? AND accepted_mtime IS NOT NULL",
      );
      const repeated = db.query(`SELECT 1 WHERE ${accepted(malformed, "?", "?")}`);
      const operations: MtimeOperation[] = [];
      let covered = 0;
      for (const row of rows) {
        if (expectedHash !== undefined && expectedHash !== row.hash) continue;
        if (!row.hash || !/^[0-9a-f]{64}$/.test(row.hash))
          throw new Error("Run brain index before acknowledging edits without an indexed hash.");
        clearLegacy.run(row.path);
        covered++;
        if (kind === "accept" && repeated.get(row.path, row.hash)) continue;
        const revoked =
          kind === "accept" ? revocationRow.all(revocations.all(row.path, row.hash)) : [];
        // Observing it would make this accept as unusable as it is.
        if (revoked.some(({ rowid }) => unusable.has(rowid)))
          throw new Error(
            `The index holds an invalid revocation for ${row.path}. Run \`brain index --force\`, then acknowledge it again.`,
          );
        const observed = revoked.map(({ id }) => id);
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
  ) THEN NOT ${accepted(malformedOperations(db), "documents.path", "documents.content_hash")} ELSE ${legacy} END`;
}
