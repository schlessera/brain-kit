/** Reports the stored rows a list left out (`docs/decisions/sqlite-row-reads.md`). */
import type { Logger } from "@opentelemetry/api-logs";
import { RowShapeError } from "@schlessera/brain-common/internal/sqlite-rows";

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
