/** Reports the stored rows a list left out (`docs/decisions/sqlite-row-reads.md`). */
import type { Logger } from "@opentelemetry/api-logs";
import type { RowShapeError } from "@schlessera/brain-common/internal/sqlite-rows";

/**
 * The `skipped` callback for `RowShape.readable`. A list is read again and
 * again while its damaged row stays, so each row and column is reported once.
 */
export function skippedRows(
  log?: Pick<Logger, "emit">,
): (error: RowShapeError, attributes?: Record<string, string>) => void {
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
