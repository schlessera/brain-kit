import { calendarOperation } from "../../lib/calendar-operation.js";
import { Suspense, useMemo } from "react";
import { useGoogleUndo } from "../../lib/google-undo.js";
import { lazyChunk } from "../../lib/lazy-chunk.js";
import { gmailDate } from "../../lib/gmail-date.js";

const LazyGoogleUnknownChangesView = lazyChunk(() =>
  import("./google-unknown-changes-view.js").then((m) => ({
    default: m.GoogleUnknownChangesView,
  })),
);

/** A host time, formatted in the reader's zone, as the read grants' are. */
const when = (ms: number) => gmailDate(new Date(ms).toISOString(), { time: true })!;

export function GoogleUnknownChangesInner({
  sessionId,
  writes,
}: {
  sessionId: string;
  writes: number;
}) {
  const view = useGoogleUndo(sessionId, true, writes);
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
  if (changes.length === 0) return null;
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
      {gmail.length > 0 && (
        <Suspense fallback={null}>
          <LazyGoogleUnknownChangesView changes={gmail} />
        </Suspense>
      )}
    </div>
  );
}
