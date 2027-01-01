/** Reports the stored rows a list left out (`docs/decisions/sqlite-row-reads.md`). */
import type { Database } from "bun:sqlite";
import type { Logger } from "@opentelemetry/api-logs";
import { RowShapeError, type RowShape } from "@schlessera/brain-common/internal/sqlite-rows";

import { readSnapshot } from "./write-worker.js";

/** Where a reader sends each damaged row it goes on without. */
export type SkippedRow = (error: RowShapeError, attributes?: Record<string, string>) => void;

/**
 * The `skipped` callback for `RowShape.readable`. A list is read again and
 * again while its damaged row stays, so each row and column is reported once.
 */
export function skippedRows(log?: Pick<Logger, "emit">): SkippedRow {
  const reported = new Set<string>();
  return (error, attributes = {}) => {
    const key = JSON.stringify([error.message, attributes]);
    if (reported.has(key)) return;
    reported.add(key);
    log?.emit({
      severityText: "WARN",
      body: "damaged stored row left out",
      attributes: { ...attributes, error: error.message, "error.type": error.code },
    });
  };
}

/**
 * For the `catch` around one record's step in a pass over many: reports a
 * damaged row, so the pass goes on to its next record, and rethrows anything
 * else. A step that writes runs in its own transaction, so none of it stays.
 */
export function leaveOut(
  error: unknown,
  skipped: SkippedRow,
  attributes?: Record<string, string>,
): void {
  // An error from the write worker keeps its name and fields, not its class.
  const code = (error as { code?: unknown } | null)?.code;
  if (!(error instanceof RowShapeError) && code !== "ROW_SHAPE") throw error;
  skipped(error as RowShapeError, attributes);
}

/** The most rows a list reads at once on its way past those it does not show. */
const PAGE_ROWS = 500;

/**
 * The first `limit` rows a list shows: the readable ones `keep` admits, in the
 * statement's order. A damaged or hidden row takes no place. It stays where it
 * is on every read, so a limit that counted it would hold back the same good
 * rows for good. `page` binds the last two parameters of a statement that ends
 * in `LIMIT ? OFFSET ?` and orders its rows completely, ties included. Pages
 * grow from `limit` up to `PAGE_ROWS` and are read from one snapshot.
 */
export function readablePage<T>(
  db: Database,
  shape: RowShape<T>,
  limit: number,
  skipped: SkippedRow,
  page: (limit: number, offset: number) => unknown[],
  keep: (row: T) => boolean = () => true,
): T[] {
  if (limit < 1) return [];
  return readSnapshot(db, () => {
    const kept: T[] = [];
    let offset = 0;
    let size = limit;
    for (;;) {
      const rows = page(size, offset);
      for (const row of shape.readable(rows, skipped)) {
        if (!keep(row)) continue;
        kept.push(row);
        if (kept.length === limit) return kept;
      }
      if (rows.length < size) return kept;
      offset += rows.length;
      size = Math.max(limit, Math.min(size * 2, PAGE_ROWS));
    }
  });
}
