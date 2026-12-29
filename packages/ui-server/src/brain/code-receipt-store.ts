/** Retained checkout receipts as stored rows: which can be read, and how one that cannot is set aside. */
import type { SQLQueryBindings } from "bun:sqlite";
import type { CodeChangeReceipt } from "@schlessera/brain-ui-sdk/protocol";
import type { JournalStatement } from "./journal-store.js";

const treeId = (at: string) =>
  `coalesce(length(${at}) IN (40,64) AND ${at} NOT GLOB '*[^0-9a-f]*',0)`;
/**
 * The facts `captureCodeChanges` checks before a receipt is written, as far as
 * a reader depends on them (#4430). Every reader and the quarantine share this
 * one condition. CASE prevents SQLite evaluating JSON accessors on malformed
 * historical text.
 */
export const USABLE_CODE_RECEIPT = `CASE WHEN json_valid(receipt) THEN
  json_type(receipt) IS 'object' AND json_type(receipt,'$.paths') IS 'array'
  AND json_type(receipt,'$.checkout') IS 'text'
  AND coalesce(json_extract(receipt,'$.state') IN ('recording','complete','partial'),0)
  AND ${treeId("json_extract(receipt,'$.tree_before')")}
  AND ${treeId("json_extract(receipt,'$.tree_after')")}
  AND ${treeId("json_extract(receipt,'$.head_before.commit')")}
  AND ${treeId("json_extract(receipt,'$.head_after.commit')")}
  AND NOT EXISTS (SELECT 1 FROM json_each(receipt,'$.paths') item WHERE CASE WHEN item.type='object'
    THEN json_type(item.value,'$.path') IS NOT 'text'
      OR NOT coalesce(json_extract(item.value,'$.kind') IN ('added','deleted','modified'),0)
    ELSE 1 END)
  ELSE 0 END`;

/** Two result columns for one turn's receipts: the paths of every usable one, and how many are not. */
export const CODE_RECEIPT_COUNTS = `coalesce(sum(CASE WHEN ${USABLE_CODE_RECEIPT} THEN json_array_length(receipt,'$.paths') ELSE 0 END),0) AS n,
  coalesce(sum(NOT (${USABLE_CODE_RECEIPT})),0) AS damaged`;

/** A receipt read through `USABLE_CODE_RECEIPT AS usable`, or null when it is damaged. */
export const usableReceipt = (row: { receipt: string; usable: number }): CodeChangeReceipt | null =>
  row.usable ? (JSON.parse(row.receipt) as CodeChangeReceipt) : null;

export const DAMAGED_CODE_RECEIPT = "Retained checkout receipt is unusable.";
export const DAMAGED_CODE_RECEIPT_CLASS = "code_receipt_malformed";

/**
 * The row a checkout's next capture starts from: its latest complete receipt,
 * unless a later one was damaged (`usable` 0). A damaged receipt counts both
 * while it is stored and once `quarantineReceipts` has replaced it with its
 * cause; a cause that cannot be read counts as one. Bind the checkout twice.
 */
export const LATEST_CODE_ENDPOINT = `SELECT * FROM (
    SELECT c.receipt,c.pack_hash,t.started_at,${USABLE_CODE_RECEIPT} AS usable
      FROM turn_journal_code_receipts c JOIN turn_journal_turns t USING(turn_id) WHERE checkout=?
    UNION ALL
    SELECT NULL,NULL,t.started_at,0
      FROM turn_journal_code_failures f JOIN turn_journal_turns t USING(turn_id) WHERE checkout=?
      AND CASE WHEN json_valid(cause) THEN json_extract(cause,'$.errorClass') IS '${DAMAGED_CODE_RECEIPT_CLASS}' ELSE 1 END)
  WHERE CASE WHEN usable THEN json_extract(receipt,'$.state')='complete' ELSE 1 END
  ORDER BY started_at DESC,usable LIMIT 1`;

const statement = (sql: string, ...params: SQLQueryBindings[]): JournalStatement => ({
  sql,
  params,
});
/**
 * Replaces a turn's damaged receipts with their cause, in one transaction, so
 * no later reader sees them. With `checkout`, only that one.
 */
export function quarantineReceipts(
  turnId: string,
  at: number,
  callSite: string,
  checkout: string | null = null,
): JournalStatement[] {
  const damaged = `turn_id=?1 AND (?2 IS NULL OR checkout=?2) AND NOT (${USABLE_CODE_RECEIPT})`;
  return [
    statement(
      `UPDATE turn_journal_turns SET state='partial',failure=CASE WHEN trim(failure)='' THEN '${DAMAGED_CODE_RECEIPT_CLASS}' ELSE failure END
       WHERE turn_id=?1 AND EXISTS (SELECT 1 FROM turn_journal_code_receipts WHERE ${damaged})`,
      turnId,
      checkout,
    ),
    statement(
      `INSERT INTO turn_journal_code_failures
       SELECT turn_id,checkout,json_object('checkout',checkout,'at',?3,'callSite',?4,'errorClass','${DAMAGED_CODE_RECEIPT_CLASS}','message','${DAMAGED_CODE_RECEIPT}')
       FROM turn_journal_code_receipts WHERE ${damaged}
       ON CONFLICT(turn_id,checkout) DO UPDATE SET cause=excluded.cause`,
      turnId,
      checkout,
      at,
      callSite,
    ),
    statement(`DELETE FROM turn_journal_code_receipts WHERE ${damaged}`, turnId, checkout),
  ];
}
