/**
 * Rows read from SQLite are checked here, not asserted with `as`
 * (`docs/decisions/sqlite-row-reads.md`). A read names its columns once:
 *
 *     const deadlineRow = rowShape("deadline", { path: text, deadline: nullable(text) });
 *     return deadlineRow.all(db.prepare(sql).all(from, to));
 *
 * A check looks only at the named columns and returns the row it was given, so
 * a `SELECT *` may carry more. An error names the row, the column and the
 * storage type it found, never the value: stored text can be private.
 */

/** What one column may hold. Exact in `T`, so a shape cannot disagree with the row type it checks. */
export interface Column<T> {
  readonly expected: string;
  readonly accepts: (value: unknown) => boolean;
  /** Type only: makes `T` invariant, so `text` is refused where a row says `string | null`. */
  readonly exact?: (value: T) => T;
}

const column = <T>(expected: string, accepts: (value: unknown) => boolean): Column<T> => ({
  expected,
  accepts,
});

export const text: Column<string> = column("text", (value) => typeof value === "string");
/** INTEGER or REAL: SQLite stores either in a column declared as the other. */
export const number: Column<number> = column("a number", (value) => typeof value === "number");
export const blob: Column<Uint8Array> = column("a blob", (value) => value instanceof Uint8Array);
/** The column may be NULL. A column the statement did not return is still refused. */
export const nullable = <T>(inner: Column<T>): Column<T | null> =>
  column(`${inner.expected} or null`, (value) => value === null || inner.accepts(value));
/** One of a closed set of values, such as a state column with a CHECK. */
export const oneOf = <const T extends string | number>(...values: readonly T[]): Column<T> =>
  column(`one of ${values.join(", ")}`, (value) => (values as readonly unknown[]).includes(value));

/** A stored row that does not have the shape its reader expects. */
export class RowShapeError extends Error {
  readonly code = "ROW_SHAPE";
  constructor(
    readonly row: string,
    /** The first column that did not match, or null when the row itself is missing. */
    readonly column: string | null,
    expected: string,
    found: string,
  ) {
    super(
      column === null
        ? `The ${row} row is missing.`
        : `The ${row} row's column "${column}" must be ${expected}, but it is ${found}.`,
    );
    this.name = "RowShapeError";
  }
}

function storageType(value: unknown): string {
  if (value === undefined) return "missing";
  if (value === null) return "null";
  if (value instanceof Uint8Array) return "a blob";
  return typeof value === "string" ? "text" : `a ${typeof value}`;
}

export interface RowShape<T> {
  /** Every row, or a {@link RowShapeError} for the first that does not match. */
  all(rows: readonly unknown[]): T[];
  /** The row `get()` returned, or null when it found none. */
  maybe(row: unknown): T | null;
  /** The row of a statement that always returns one, such as a count. */
  one(row: unknown): T;
  /** The rows of `iterate()`, each checked as it is read. */
  each(rows: Iterable<unknown>): Generator<T, void, undefined>;
  /**
   * The rows that match, with each one that does not reported and left out.
   * For a list of independent durable records, where one damaged record must
   * not hide the rest (`docs/decisions/proportionate-containment.md`).
   */
  readable(rows: readonly unknown[], skipped: (error: RowShapeError) => void): T[];
}

/** The row type a shape checks. */
export type RowOf<S> = S extends RowShape<infer T> ? T : never;

export function rowShape<T extends object>(
  name: string,
  columns: { readonly [K in keyof T]-?: Column<T[K]> },
): RowShape<T> {
  const names = Object.keys(columns) as (keyof T & string)[];
  const checks = names.map((key) => columns[key].accepts);
  const problem = (row: unknown): RowShapeError | undefined => {
    if (typeof row !== "object" || row === null) return new RowShapeError(name, null, "", "");
    for (let i = 0; i < names.length; i++) {
      const key = names[i]!;
      const value = (row as Record<string, unknown>)[key];
      if (!checks[i]!(value))
        return new RowShapeError(name, key, columns[key].expected, storageType(value));
    }
    return undefined;
  };
  const one = (row: unknown): T => {
    const error = problem(row);
    if (error) throw error;
    return row as T;
  };
  return {
    one,
    maybe: (row) => (row === null || row === undefined ? null : one(row)),
    all(rows) {
      for (const row of rows) one(row);
      return rows as T[];
    },
    *each(rows) {
      for (const row of rows) yield one(row);
    },
    readable(rows, skipped) {
      const kept: T[] = [];
      for (const row of rows) {
        const error = problem(row);
        if (error) skipped(error);
        else kept.push(row as T);
      }
      return kept;
    },
  };
}
