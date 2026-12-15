import { Placeholder } from "../states/Placeholder.js";
import {
  CalendarFrame,
  EventRow,
  type CalendarContentEvent,
  type CalendarStructuredEvent,
} from "./CalendarEvent.js";
import { plural } from "./shared.js";

type Day<T> = { label: string; events: readonly T[] };
export type CalendarAgendaProps = {
  label: string;
  zone?: string | null;
  range: "day" | "range";
  /** A host-formatted phrase, e.g. "from 12 to 14 Jul". */
  emptyRange?: string;
  today?: boolean;
  partial?: boolean;
  state?: "ready" | "loading" | "unavailable" | "policy_denied";
} & (
  | { view: "structured"; days: readonly Day<CalendarStructuredEvent>[] }
  | { view: "content"; days: readonly Day<CalendarContentEvent>[] }
);

export function CalendarAgenda(props: CalendarAgendaProps) {
  const { state, label, zone, view, range, partial } = props;
  if (state && state !== "ready")
    return (
      <div data-calendar-card="" style={{ width: "100%", minWidth: 0 }}>
        {state === "loading" ? (
          <Placeholder variant="loading" lines={3} />
        ) : (
          <Placeholder
            variant="error"
            message={
              state === "unavailable"
                ? "Calendar is unavailable."
                : "Calendar access denied by policy."
            }
          />
        )}
      </div>
    );
  const days = props.days.filter((day) => day.events.length);
  const events = days.flatMap((day) => day.events);
  const count = new Set(events.map((event) => event.key)).size;
  const heading = count
    ? `${label}${props.today ? " · today" : ""} · ${plural(count, "event")}`
    : label;
  return (
    <CalendarFrame heading={heading} zone={events.some((e) => !e.allDay) ? zone : null} view={view}>
      {days.map((day, i) => (
        <div key={i}>
          {range === "range" && <h4>{day.label}</h4>}
          <ol>
            {day.events.map((event) => (
              <li key={event.key}>
                <EventRow
                  event={event}
                  content={
                    view === "content" && "untrusted" in event
                      ? (event as CalendarContentEvent).untrusted
                      : undefined
                  }
                />
              </li>
            ))}
          </ol>
        </div>
      ))}
      {partial ? (
        <div className="bk-cal-note">Partial results · more events may exist.</div>
      ) : !count ? (
        <div className="bk-cal-note">
          — Nothing on your calendar {props.emptyRange ?? `on ${label}`}.
        </div>
      ) : null}
    </CalendarFrame>
  );
}
