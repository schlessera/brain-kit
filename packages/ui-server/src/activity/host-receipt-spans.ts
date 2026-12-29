/**
 * Spans the host writes about its own maintenance for a turn (#4350): owner
 * diagnostics in the HTTP and stream records. They never stand for a run, and
 * no model-facing Activity result carries one.
 */
export const HOST_RECEIPT_ATTRS = { hostMaintenanceReceipt: true } as const;

export function isHostMaintenanceReceipt(span: { attrs: Record<string, unknown> }): boolean {
  return span.attrs.hostMaintenanceReceipt === true;
}
