/**
 * The withheld marks of a chat's Google read cards, read back from its `google_call` audit lines (#5604 item 67).
 *
 * An allowing answer chosen on a read card that never left is recorded in its call's audit line as withheld, and
 * since #5604 item 67 the entry names the card it marked (`toolUseId`, `GoogleReadApprovalAudit` in
 * `packages/ui-server/src/google/read-approvals.ts`). The host keeps a card's mark in memory only among its last
 * settled outcomes (`TurnCoordinator.resolvedApprovals`), so a restart or an eviction loses it there; a
 * `session_resume` replays it from these lines instead (`resendWithheldResolutions`, `packages/ui-server/src/ws/resend.ts`).
 * Only the resumed chat's lines are read: every line of a call is filed under the chat the call started in, the one its
 * cards were shown in, even when its turn's chat changes while a card waits (#5604 item 75, `createGoogleToolsHost` in
 * `packages/ui-server/src/google/host.ts`), so a card's mark is read back with its own chat and no other. A line
 * recorded before #5604 item 67 names no card and replays nothing.
 */
import type { Database } from "bun:sqlite";
import { nullable, rowShape, text } from "@schlessera/brain-common/internal/sqlite-rows";

const googleCallLine = rowShape("Google call line", { turn_id: nullable(text), payload: text });

/** One read card whose allowing answer never left, as its call's audit line names it. */
interface GoogleWithheldCardMark {
  /** The card's id, as its `tool_resolution` names it. */
  toolUseId: string;
  /** The turn whose call recorded the line; null for a line that names none. */
  turnId: string | null;
  /** The withholding's reason token, the one the card's live mark carried. */
  reason: string;
}

/** What one chat's lines say of its cards' withheld marks. */
export interface GoogleWithheldCardMarks {
  /** One per card, in the order their lines were recorded: the first line that names a card is its mark. */
  marks: GoogleWithheldCardMark[];
  /** Lines that name a card and could not be read, and withheld card answers whose card or reason could not be. */
  unreadable: number;
}

/** At most this many of a chat's newest lines that name a card are read per resume. */
export const GOOGLE_WITHHELD_MARK_LINES = 512;

/** A mark's reason as the wire's `tool_resolution.withheld.reason` accepts it. */
const REASON = /^[a-z0-9_]{1,64}$/;

/**
 * The withheld card marks `sessionId`'s `google_call` lines record. A line or entry that cannot be read is counted in
 * `unreadable` and skipped, so one bad line hides no other card's mark. Throws only when the lines cannot be read at
 * all.
 */
export function googleWithheldCardMarks(db: Database, sessionId: string): GoogleWithheldCardMarks {
  let unreadable = 0;
  const rows = googleCallLine.readable(
    db
      .query(
        `SELECT turn_id, payload FROM governance_events
       WHERE session_id = ? AND kind = 'google_call' AND instr(payload, '"toolUseId"') > 0
       ORDER BY id DESC LIMIT ?`,
      )
      .all(sessionId, GOOGLE_WITHHELD_MARK_LINES),
    () => unreadable++,
  );
  const marks = new Map<string, GoogleWithheldCardMark>();
  for (const row of rows.reverse()) {
    let approvals: unknown;
    try {
      approvals = (JSON.parse(row.payload) as { approvals?: unknown }).approvals;
    } catch {
      unreadable++;
      continue;
    }
    if (!Array.isArray(approvals)) {
      unreadable++;
      continue;
    }
    for (const entry of approvals as unknown[]) {
      if (typeof entry !== "object" || entry === null || !("toolUseId" in entry)) continue;
      const { toolUseId, answeredBy, withheld, reason } = entry as Record<string, unknown>;
      // Only a card's answer that never left marks its card.
      if (answeredBy !== "card" || withheld !== true) continue;
      if (
        typeof toolUseId !== "string" ||
        toolUseId.length === 0 ||
        toolUseId.length > 200 ||
        typeof reason !== "string" ||
        !REASON.test(reason)
      ) {
        unreadable++;
        continue;
      }
      if (!marks.has(toolUseId)) marks.set(toolUseId, { toolUseId, turnId: row.turn_id, reason });
    }
  }
  return { marks: [...marks.values()], unreadable };
}
