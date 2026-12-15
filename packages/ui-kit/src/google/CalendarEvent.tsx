import { useId, useState, type ReactNode } from "react";
import { UntrustedText } from "../evidence/UntrustedText.js";
import { Surface } from "../primitives/Surface.js";
import { Icon } from "../primitives/Icon.js";
import { CAPS, CONTENT_LINE, Field, META, PROVENANCE, plural, spoken } from "./shared.js";

/** Times and dates arrive formatted in the owner's zone. A key is used only
 * for reconciliation and counting a multi-day event once across groups. */
export interface CalendarStructuredEvent {
  key: string;
  start?: string;
  end?: string;
  duration?: string;
  allDay?: boolean;
  continuation?: boolean;
  otherZone?: { short: string; full: string };
  organizer?: boolean;
  response?: "accepted" | "declined" | "tentative" | "needsAction" | null;
  status?: "confirmed" | "tentative" | "cancelled" | null;
  availability?: "busy" | "free" | null;
  recurring?: boolean;
  attendeeCount?: number | null;
}

type Person = { name: string | null; email: string | null };
export interface CalendarContentEvent extends CalendarStructuredEvent {
  untrusted: {
    title: string | null;
    location?: string | null;
    description?: string | null;
    organizer?: Person | null;
    attendees: readonly Person[];
    truncated: boolean;
    /** Only when the producer knows that the description itself was cut. */
    descriptionTotal?: number;
  };
}

export type CalendarEventProps = { label: string; zone?: string | null } & (
  | { view: "structured"; event: CalendarStructuredEvent }
  | { view: "content"; event: CalendarContentEvent }
);

export function CalendarFrame({
  heading,
  zone,
  view,
  children,
}: {
  heading: string;
  zone?: string | null;
  view?: "structured" | "content";
  children: ReactNode;
}) {
  return (
    <div data-calendar-card="" style={{ width: "100%", minWidth: 0 }}>
      <Surface pad={0}>
        <div data-calendar="" className="bk-cal">
          <header className="bk-cal-head">
            <h3>
              <Icon icon="calendar" size={16} />
              {heading}
            </h3>
            {zone && <div style={META}>Times in {zone}</div>}
            {view && (
              <div style={view === "content" ? PROVENANCE : META}>
                {view === "content"
                  ? CONTENT_LINE
                  : "Structured view · times and responses only. Brain didn't read these events."}
              </div>
            )}
          </header>
          {children}
        </div>
      </Surface>
    </div>
  );
}

const replies = {
  accepted: "you accepted",
  declined: "you declined",
  tentative: "you replied maybe",
  needsAction: "needs your reply",
};
function Glyph({ children }: { children: string }) {
  return <span aria-hidden="true">{children} </span>;
}

function Details({ data }: { data: CalendarContentEvent["untrusted"] }) {
  const { attendees, description, truncated, descriptionTotal } = data;
  const cut = truncated && description && descriptionTotal && descriptionTotal > description.length;
  return (
    <div className="bk-cal-details">
      {attendees.length > 0 && (
        <div>
          <div style={CAPS}>Guests</div>
          {attendees.map(({ email, name }, i) => (
            <div key={i}>
              {email && <Field text={email} />}
              {email && name && " · "}
              {name && <Field text={name} />}
            </div>
          ))}
        </div>
      )}
      {description && (
        <UntrustedText
          text={spoken(description)}
          source="Google Calendar"
          sourcePhrase="in this event"
          frame="rule"
          lines={4}
          expandLabel={truncated ? "Show what Brain read" : "Show whole description"}
        />
      )}
      {truncated && (
        <div style={META}>
          {cut
            ? `Brain read the first ${description!.length} of ${descriptionTotal} characters.`
            : "Brain read only part of this event."}
        </div>
      )}
    </div>
  );
}

export function EventRow({
  event,
  content,
  single = false,
}: {
  event: CalendarStructuredEvent;
  content?: CalendarContentEvent["untrusted"];
  single?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const cancelled = event.status === "cancelled";
  const muted = cancelled || event.continuation || event.response === "declined";
  const { start, end, allDay, otherZone, attendeeCount } = event;
  const time = allDay ? (
    "all day"
  ) : start ? (
    <>
      {start}
      {end && (
        <>
          <span className="bk-cal-to"> to </span>
          <span>{end}</span>
        </>
      )}
    </>
  ) : (
    "Time unavailable"
  );
  const organizer = content?.organizer?.name || content?.organizer?.email;
  const facts: ReactNode[] = [];
  if (!event.organizer && organizer)
    facts.push(
      <>
        <Field text={organizer} /> organises
      </>,
    );
  if (attendeeCount) facts.push(plural(attendeeCount, "guest"));
  if (event.recurring)
    facts.push(
      <>
        <Glyph>↻</Glyph>repeats
      </>,
    );
  if (event.availability === "free") facts.push("shows as free");
  const lead: ReactNode[] = [];
  if (cancelled)
    lead.push(
      <>
        <Glyph>✕</Glyph>Cancelled
      </>,
    );
  else if (event.status === "tentative")
    lead.push(
      <>
        <Glyph>?</Glyph>tentative
      </>,
    );
  if (event.duration && (!cancelled || allDay)) lead.push(event.duration);
  if (event.organizer) lead.push("you organise");
  if (event.response && (!event.organizer || cancelled)) lead.push(replies[event.response]);
  function line(words: ReactNode[]) {
    return words.map((word, i) => (
      <span key={i}>
        {i > 0 && " · "}
        {word}
      </span>
    ));
  }
  const expanded = single || open;
  const toggle = content && !single;
  const body = (
    <>
      <span className="bk-cal-time">
        {cancelled ? <s>{time}</s> : <span>{time}</span>}
        {!allDay && otherZone && (
          <span style={META} role="group" aria-label={otherZone.full}>
            {otherZone.short}
          </span>
        )}
      </span>
      <span className="bk-cal-copy">
        {content?.title && (
          <Field
            className={expanded ? undefined : "bk-gm-clamp-2"}
            text={content.title}
            style={{ fontWeight: 650 }}
          />
        )}
        {lead.length > 0 && <span>{line(lead)}</span>}
        {content?.location && (
          <span className={expanded ? undefined : "bk-gm-clamp-1"}>
            <Glyph>◷</Glyph>
            <Field text={content.location} />
          </span>
        )}
        {facts.length > 0 && <span className="bk-cal-muted">{line(facts)}</span>}
      </span>
      {toggle && (
        <span aria-hidden="true" className="bk-cal-chevron">
          {open ? "−" : "+"}
        </span>
      )}
    </>
  );
  return (
    <div className="bk-cal-item" data-muted={muted || undefined}>
      {toggle ? (
        <button
          type="button"
          className="bk-cal-row bk-row"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => setOpen(!open)}
        >
          {body}
        </button>
      ) : (
        <div className="bk-cal-row">{body}</div>
      )}
      {content && expanded && (
        <div id={id}>
          <Details data={content} />
        </div>
      )}
    </div>
  );
}

export function CalendarEvent(props: CalendarEventProps) {
  return (
    <CalendarFrame
      heading={props.label}
      view={props.view}
      zone={props.event.allDay ? null : props.zone}
    >
      <EventRow
        event={props.event}
        content={props.view === "content" ? props.event.untrusted : undefined}
        single
      />
    </CalendarFrame>
  );
}
