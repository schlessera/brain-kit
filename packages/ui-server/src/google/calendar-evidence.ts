/** Calendar target identity shared by dispatch, journal reads and expiry. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { storedRecord } from "@schlessera/brain-common/internal/google-ledger";
import { parseGoogleMailbox } from "@schlessera/brain-common/internal/google-operations";

/** Match organizer mailbox semantics in the journal. Keep the provider's
 * original ID for the owner, the snapshot and every MCP request. */
export function calendarJournalKey(calendar: string) {
  // executeCalendarRead already maps the verified mailbox to "primary".
  // The folded storage identity can name a different calendar.
  if (calendar === "primary") return calendar;
  const parsed = parseGoogleMailbox(calendar);
  return parsed.ok ? parsed.mailbox.address : calendar;
}

/** Independent of the response, session handle and mutable event contents.
 * An update whose reply is lost still identifies the event it could affect. */
export function calendarTargetDigest(account: string, calendar: string, eventId: string | null) {
  return createHash("sha256")
    .update(JSON.stringify([account, calendarJournalKey(calendar), eventId]))
    .digest("hex");
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const preconditionSchema = z.strictObject({
  snapshot: digest.nullable(),
  binding: digest,
  target: digest,
  returnedTarget: digest,
});
export function calendarPreconditionMatches(
  text: string,
  account: string,
  calendar: string,
  eventId: string | null,
  returnedId: string,
  binding: unknown,
) {
  const pre = preconditionSchema.safeParse(storedRecord(text));
  return (
    pre.success &&
    pre.data.binding === binding &&
    (pre.data.snapshot === null) === (eventId === null) &&
    pre.data.target === calendarTargetDigest(account, calendar, eventId) &&
    pre.data.returnedTarget === calendarTargetDigest(account, calendar, returnedId)
  );
}

/** SQLite checks the record shape. Recompute both target digests here, using
 * the same mailbox normalization as dispatch, before trusting a settlement. */
export function calendarTargetVerified(row: {
  account_identity: string;
  inverse_json: string;
  precondition_json: string;
}) {
  const record = storedRecord(row.inverse_json);
  const returned = record?.result as { id?: unknown } | undefined;
  return (
    !!record &&
    typeof row.account_identity === "string" &&
    !!row.account_identity &&
    typeof record.calendar === "string" &&
    !!record.calendar.trim() &&
    (record.eventId === null || typeof record.eventId === "string") &&
    typeof returned?.id === "string" &&
    calendarPreconditionMatches(
      row.precondition_json,
      row.account_identity,
      record.calendar,
      record.eventId,
      returned.id,
      record.binding,
    )
  );
}
