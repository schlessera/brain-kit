import { calendarOperation } from "./calendar-receipt.js";
import { GoogleUnknownChanges } from "@schlessera/brain-ui-kit";
import { useMemo } from "react";
import { googleJournalTrigger } from "../../lib/google-standing.js";
import { useGoogleOwner } from "../../lib/google-owner.js";
import { useGoogleUndo } from "../../lib/google-undo.js";
import { useChatStore } from "../../stores/chat-store.js";
import { gmailDate } from "./renderers/gmail-mapping.js";

/** A host time, formatted in the reader's zone, as the read grants' are. */
const when = (ms: number) => gmailDate(new Date(ms).toISOString(), { time: true })!;

/**
 * The open chat's Google changes that may have happened (#4217, #5599): every
 * write, or undo of one, whose outcome is unknown, with what it may have
 * touched and, for a change host start set aside, why and when (#5604),
 * drawn once per chat beside its read grants. It is the chat's
 * record, kept past its seven days until the chat is deleted or the account
 * disconnected, so it never depends on a turn journal being open or still
 * kept. It reads the chat's listing of recorded inverses through the record
 * its journals share (`useGoogleUndo`): when the chat opens, after every
 * undo, and afresh when a Google write in the chat has its result, since its
 * outcome may be the unknown one (#5599). Every chat the Google owner opens
 * is read: a Gmail write a subagent ran under policy leaves no row and no card
 * in the chat, so nothing the client holds can tell a chat without one apart.
 * Only the owner's are: a viewer this client does not know to be the Google
 * owner (`useGoogleOwner`), not yet or not at all, reads nothing (#5599 item
 * 24). That answer is read again on every new socket, keeping the list drawn
 * meanwhile: a viewer who became the owner then reads the listing, and one
 * who no longer is reads and draws nothing more. A read of it that fails is
 * tried again on a backoff while a chat is open, so the list comes once the
 * host answers. Drawn only when there is a change: a chat with none, a host
 * that offers no undo here, or one whose listing was never read shows
 * nothing. A read that fails later keeps the list it last read.
 */
export function GoogleUnknownChangesPanel() {
  const sessionId = useChatStore((s) => s.activeSessionId);
  const writes = useChatStore((s) =>
    s.activeSessionId ? googleJournalTrigger(s.buffers[s.activeSessionId]?.messages) : 0,
  );
  // Asked again at once on a new chat while it is not known; the hook reads it again on a new socket itself.
  const owner = useGoogleOwner(sessionId !== null, sessionId);
  const view = useGoogleUndo(sessionId, sessionId !== null && owner === true, writes);
  const changes = useMemo(
    () =>
      (view.listing?.unknown.changes ?? []).map((change, index) => ({
        id: change.inverseId || `unreadable-${index}`,
        operation: change.operation,
        cause: change.cause,
        expired: change.expired,
        messageIds: change.messageIds,
        draftIds: change.draftIds,
        unnamedDraft: change.unnamedDraft,
        // Why and when host start set it aside (#5604), in the reader's time: the kit never computes one.
        ...(change.setAside
          ? { setAside: { reason: change.setAside.reason, at: when(change.setAside.at) } }
          : {}),
      })),
    [view.listing],
  );
  if (!sessionId || changes.length === 0) return null;
  const gmail = changes.filter((change) => change.operation.startsWith("gmail."));
  const calendar = changes.filter((change) => change.operation.startsWith("calendar."));
  // A damaged record can lose the service itself. Each such row represents
  // one uncertain change even though the host cannot name any messages.
  const other = changes.filter(
    (change) => !change.operation.startsWith("gmail.") && !change.operation.startsWith("calendar."),
  );
  return (
    <div className="py-2" data-google-unknown-changes-panel="">
      {calendar.length > 0 && (
        <section data-calendar-unknown="">
          <h3 className="font-medium">Calendar changes that may have happened</h3>
          <p>Check Calendar before requesting another change.</p>
          <ul>
            {calendar.map((change) => (
              <li key={change.id}>
                {change.cause === "undo"
                  ? "Separate Calendar change"
                  : calendarOperation(change.operation)}{" "}
                · Outcome unknown{change.setAside && " · Record unreadable"}
              </li>
            ))}
          </ul>
        </section>
      )}
      {other.length > 0 && (
        <section>
          <h3 className="font-medium">
            {other.length} Google {other.length === 1 ? "change" : "changes"} may have happened
          </h3>
          <p>
            Brain could not identify the service. Check your Google account before trying again.
          </p>
          <ul>
            {other.map(({ id, cause, setAside }) => (
              <li key={id}>
                {cause === "undo" ? "Separate change" : "Original change"} · Outcome unknown
                {setAside && (
                  <>
                    {" · "}
                    {setAside.reason === "undo_record_unreadable"
                      ? "Unreadable undo record"
                      : "Unreadable change record"}{" "}
                    set aside on <time dateTime={setAside.at.iso}>{setAside.at.full}</time>
                  </>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      <GoogleUnknownChanges changes={gmail} />
    </div>
  );
}
