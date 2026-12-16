/** An answered Calendar dialog is owner display data, never admission evidence. */
import { randomUUID } from "node:crypto";
import type { McpWriteHooks } from "@schlessera/brain-common/internal/google-mcp";
import {
  GOOGLE_CALENDAR_ANSWERED_SCHEMA,
  type GoogleCalendarAnswered,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { GoogleReadApprovalStorage } from "./read-approvals.js";

/** Record the dialog before the continuation. Only the synchronous final
 * admission can make it visible, even if Google subsequently loses the reply.
 * Staging an unsent answer leaves no replayable record. */
export function calendarAnswerReceipt(
  storage: GoogleReadApprovalStorage | undefined,
  sessionId: string | null | undefined,
  turnId: string | undefined,
  separate: boolean,
  current: () => boolean,
  now: () => number,
  report: (message: string) => void,
) {
  let pending: GoogleCalendarAnswered | undefined;
  let publishing: Promise<void> | undefined;
  async function publish(answer: GoogleCalendarAnswered) {
    try {
      await storage!.store.selectAnswer(answer.sessionId, answer.id);
    } catch {
      // The write already left. Keep the live receipt even if replay storage failed.
      report("Calendar confirmation receipt could not be marked for replay");
    } finally {
      // The write passed final admission even if the select's reply was lost.
      storage!.store.serveAnswer(answer.id);
    }
    if (current()) storage!.calendarAnswered!(answer);
  }
  return {
    wrap(hooks: McpWriteHooks): McpWriteHooks {
      return {
        ...hooks,
        async prepareCalendarAnswer(dialog) {
          if (!storage?.calendarAnswered || !sessionId || !turnId || !current()) return false;
          const parsed = GOOGLE_CALENDAR_ANSWERED_SCHEMA.safeParse({
            ...dialog,
            id: "calendar-write:" + randomUUID(),
            sessionId,
            turnId,
            at: now(),
            separate,
            choice: "ALLOW_ONCE",
          });
          if (!parsed.success) return false;
          pending = parsed.data;
          await storage.store.recordCalendarAnswer(pending);
          return true;
        },
        answer() {
          const refusal = hooks.answer();
          if (!refusal && pending)
            publishing = publish(pending).catch(() =>
              report("Calendar confirmation receipt delivery failed"),
            );
          return refusal;
        },
      };
    },
    async finish() {
      if (publishing) await publishing;
      else if (pending)
        await storage!.store
          .discardAnswer(pending.sessionId, pending.id)
          .catch(() => report("Unsent Calendar confirmation receipt cleanup failed"));
    },
  };
}
