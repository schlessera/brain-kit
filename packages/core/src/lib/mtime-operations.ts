import type { Database, SQLQueryBindings } from "bun:sqlite";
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
const storedRow = rowShape("operation", { rowid: number });
const documentHashRow = rowShape("document hash", { path: text, hash: nullable(text) });
const revocationRow = rowShape("revocation", { id: text });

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
/** The same row before anything but its `rowid` is known to be what it should be. */
type StoredRow = { [K in keyof OperationRow]: K extends "rowid" ? number : SQLQueryBindings };

/** The rows as they are, damaged ones too: finding and copying those is what
 * two of the readers below are for, so only `rowid` is checked here. */
function storedRows(db: Database, path?: string): StoredRow[] {
  if (!hasOperations(db)) return []; // Read-only, before schema 18.
  return storedRow.all(
    db
      .query(
        `SELECT rowid, id, path, hash, kind, observed FROM mtime_operations
       ${path === undefined ? "" : "WHERE path = ?"} ORDER BY id`,
      )
      .all(...(path === undefined ? [] : [path])),
  ) as StoredRow[];
}

export function readOperations(db: Database): MtimeOperation[] {
  return operationRow.all(storedRows(db)).map(({ id, path, hash, kind, observed }) => ({
    id,
    path,
    hash,
    kind,
    observed: JSON.parse(observed),
  }));
}

type MalformedRow = {
  rowid: number;
  repaired?: MtimeOperation;
  /** A revocation an accept can still name: its ID is text, and it is one once repaired. */
  observable: boolean;
};

/** Text that was stored as a blob is still that text when its bytes spell it. */
export function asText(value: unknown): unknown {
  if (!(value instanceof Uint8Array)) return value;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    return value;
  }
}

/**
 * The rows in the index that are no operation at all, so nothing can use them.
 * A revocation observes nothing: with a damaged list it still counts, and a
 * rebuild repairs it rather than bring back what it withdrew. A row whose text
 * was stored as blobs is repaired too when the text they hold is a whole
 * operation. With a path, only the rows of that path.
 */
export function malformedOperations(db: Database, path?: string): MalformedRow[] {
  return storedRows(db, path).flatMap(({ rowid, ...row }) => {
    const parsed = (observed: unknown): unknown => {
      try {
        return JSON.parse(observed as string);
      } catch {
        return null;
      }
    };
    if (
      typeof row.observed === "string" &&
      operationSchema.safeParse({ ...row, observed: parsed(row.observed) }).success
    )
      return [];
    const decoded = {
      id: asText(row.id),
      path: asText(row.path),
      hash: asText(row.hash),
      kind: row.kind,
      observed: row.kind === "revoke" ? [] : parsed(asText(row.observed)),
    };
    const repaired = operationSchema.safeParse(decoded);
    const observable = repaired.success && typeof row.id === "string";
    return [{ rowid, observable, ...(repaired.success ? { repaired: repaired.data } : {}) }];
  });
}

/** Remove or repair those rows. Returns how many acknowledgements were lost. */
export function discardMalformedOperations(db: Database): number {
  const rows = malformedOperations(db);
  // A repaired row whose ID another row already has is dropped for that one.
  const repair = db.query(
    "UPDATE OR IGNORE mtime_operations SET id = ?, path = ?, hash = ?, observed = ? WHERE rowid = ?",
  );
  let lost = 0;
  for (const { rowid, repaired } of rows) {
    if (repaired) {
      const { id, path, hash, observed } = repaired;
      if (repair.run(id, path, hash, JSON.stringify(observed), rowid).changes) continue;
    }
    db.run("DELETE FROM mtime_operations WHERE rowid = ?", [rowid]);
    lost++;
  }
  return lost;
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
    for (const row of storedRows(from))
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
      const unusable = new Set(malformed.filter((op) => !op.observable).map(({ rowid }) => rowid));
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
        const revoked = kind === "accept" ? revocations.all(row.path, row.hash) : [];
        // Observing it would make this accept as unusable as it is.
        if (storedRow.all(revoked).some(({ rowid }) => unusable.has(rowid)))
          throw new Error(
            `The index holds an invalid revocation for ${row.path}. Run \`brain index --force\`, then acknowledge it again.`,
          );
        const observed = revocationRow.all(revoked).map(({ id }) => id);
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
