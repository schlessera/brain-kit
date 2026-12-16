import { ApprovalCardFrame } from "../decisions/ApprovalCard.js";
import { UntrustedTextView } from "../evidence/UntrustedText.js";
import { Callout } from "../primitives/Callout.js";
import { Icon } from "../primitives/Icon.js";
import { GOOGLE_TAINT_BANNER, googleBadge } from "./mail-approval.js";
import { Segments, spoken } from "./shared.js";
import { scanInvisibles } from "./reveal-invisibles.js";

function Field({ text }: { text: string }) {
  return (
    <bdi data-untrusted-field="" className="bk-gca-literal">
      <Segments segments={scanInvisibles(text, undefined, true)} />
    </bdi>
  );
}

export interface CalendarApprovalFields {
  title: string;
  /** Complete date and interval in the owner's zone, or the all-day dates. */
  when: string;
  location: string;
  description: string;
  visibility: "default" | "private" | "public";
}

interface Common {
  account: string;
  /** Display name of the selected calendar, supplied by the host. */
  calendar: string;
  tainted: boolean;
  notification: "none" | "all" | "external_only";
  /** The account is shown separately from the other attendees. */
  ownerListed?: boolean;
  /** Resulting guests plus removals. For deletion, everyone on the event. */
  guests: readonly { address: string; change?: "added" | "removed" }[];
  /** One preformatted line per known, differing guest zone. */
  guestTimes?: readonly string[];
  onAllow?: () => void;
  onDeny?: () => void;
}
type Existing = { scope: "instance"; before: CalendarApprovalFields };
type Response = "accepted" | "tentative" | "declined";

export type GoogleCalendarApprovalCardProps = Common &
  (
    | { operation: "calendar.event.create"; after: CalendarApprovalFields }
    | (Existing & {
        operation: "calendar.event.update";
        after: CalendarApprovalFields;
        compensation?: boolean;
      })
    | (Existing & { operation: "calendar.event.delete"; compensation?: boolean })
    | (Existing & {
        operation: "calendar.event.respond";
        organizer: string;
        response: Response;
        comment?: string;
        previousResponse: Response | "needsAction" | null;
        previousComment: string | null;
      })
  );

const labels = {
  title: "Title",
  when: "When",
  location: "Where",
  description: "Description",
  visibility: "Visibility",
};
const statuses = {
  accepted: "Accepted",
  declined: "Declined",
  tentative: "Maybe",
  needsAction: "No reply yet",
};
const actions = { accepted: "Accept", declined: "Decline", tentative: "Reply maybe" };
const email = {
  none: "No one is emailed.",
  all: "Google emails all attendees.",
  external_only: "Google emails external attendees only.",
};
const fields = Object.keys(labels) as (keyof CalendarApprovalFields)[];

function wording(p: GoogleCalendarApprovalCardProps, count: number) {
  const guests = count === 1 ? "1 guest" : count + " guests";
  const invite =
    p.notification === "none"
      ? "Add to " + count + (count === 1 ? " calendar" : " calendars")
      : "Invite " + count;
  switch (p.operation) {
    case "calendar.event.create":
      return count
        ? {
            head: "Send invitation",
            allow: invite,
            deny: "Don’t invite",
            risk: "Guests can see the event even without email.",
          }
        : {
            head: "Create event",
            allow: "Create event",
            deny: "Don’t create",
            risk: "This adds the event to the selected calendar.",
          };
    case "calendar.event.update":
      if (p.compensation)
        return {
          head: "Restore earlier details",
          allow: "Restore details",
          deny: "Keep changes",
          risk: "This is a new change. It cannot retract earlier notifications.",
        };
      if (count && p.guests.every((g) => g.change === "added"))
        return {
          head: "Send invitation",
          allow: invite,
          deny: "Don’t invite",
          risk: "This adds guests to an existing event.",
        };
      return {
        head: "Update event",
        allow: count ? "Update for " + count : "Update event",
        deny: "Don’t update",
        risk: p.guests.some((g) => g.change === "removed")
          ? "Removed guests lose the invitation. They may keep a copy."
          : count
            ? "This changes the event for " + guests + "."
            : "This changes the event on the selected calendar.",
      };
    case "calendar.event.delete":
      return p.compensation
        ? {
            head: "Remove created event",
            allow: "Remove event",
            deny: "Keep event",
            risk: "This is a new deletion. It cannot retract earlier notifications.",
          }
        : {
            head: "Delete event",
            allow: "Delete event",
            deny: "Keep event",
            risk: count
              ? "This cancels the invitation for " + guests + "."
              : "This deletes the event from the selected calendar.",
          };
    case "calendar.event.respond":
      return {
        head: "Reply to invitation",
        allow: actions[p.response],
        deny: "Don’t reply",
        risk: "Your reply is visible on the event even without email.",
      };
  }
}

function Audience({ card: p, count }: { card: GoogleCalendarApprovalCardProps; count: number }) {
  const guests = count === 1 ? "1 guest" : count + " guests";
  return (
    <section className="bk-gca-audience" aria-label="Guests and email">
      <div data-calendar-audience="">
        <strong>
          {p.operation === "calendar.event.respond" ? (
            <>
              The organizer <Field text={p.organizer} /> will see “{statuses[p.response]}” from{" "}
              <Field text={p.account} />
              {p.comment && (
                <>
                  {" "}
                  with the comment “<Field text={p.comment} />”
                </>
              )}
              {" · "}
              {guests} on the event.
            </>
          ) : p.operation === "calendar.event.delete" && count ? (
            <>{guests} will see the cancellation.</>
          ) : count ? (
            <>{guests} can see this event.</>
          ) : p.operation === "calendar.event.update" && p.guests.length ? (
            "No guests will remain."
          ) : (
            "No guests."
          )}
        </strong>{" "}
        Calendar sharing can’t be verified.
      </div>
      <div data-calendar-email="">
        <Icon icon="mail" size={14} />
        <strong>{email[p.notification]}</strong>
      </div>
      {p.guests.length > 0 && (
        <ul>
          {p.guests.map((g) => (
            <li key={g.address}>
              {g.change && (
                <strong data-change={g.change}>
                  {g.change === "added" ? "Added" : "Removed"}{" "}
                </strong>
              )}
              <Field text={g.address} />
            </li>
          ))}
        </ul>
      )}
      {p.guestTimes?.map((line) => (
        <div key={line}>
          <Field text={line} />
        </div>
      ))}
    </section>
  );
}

// Preserve the literal approved text, including Markdown punctuation and
// spacing. A link preview never replaces the exact field being approved.
function Value({
  text,
  prose = false,
  proposed = false,
}: {
  text: string | null;
  prose?: boolean;
  proposed?: boolean;
}) {
  if (text === null || text === "") return <em>{text === null ? "Not provided" : "Empty"}</em>;
  return (
    <>
      <Field text={text} />
      {prose && text.includes("](") && (
        <details className="bk-gca-links">
          <summary>Review links</summary>
          {/* Preserve line boundaries for Markdown. The literal above shows every control. */}
          <UntrustedTextView
            source="Google Calendar"
            text={text}
            reveal={spoken}
            caption={proposed ? "Brain's draft · not sent" : undefined}
            sourcePhrase={proposed ? "in this draft" : undefined}
          />
        </details>
      )}
    </>
  );
}

function Change({
  name,
  before,
  after,
  prose,
  restored = false,
}: {
  name: string;
  before: string | null;
  after: string | null;
  prose?: boolean;
  restored?: boolean;
}) {
  return (
    <div className="bk-gca-change" data-calendar-change={name}>
      <dt>{name}</dt>
      <dd>
        <span>Was</span>
        <div>
          <Value text={before} prose={prose} />
        </div>
      </dd>
      <dd>
        <span>Now</span>
        <div>
          <Value text={after} prose={prose} proposed={!restored && before !== after} />
        </div>
      </dd>
    </div>
  );
}

function EventFields({
  event,
  keys = fields,
  proposed = false,
}: {
  event: CalendarApprovalFields;
  keys?: typeof fields;
  proposed?: boolean;
}) {
  return (
    <dl>
      {keys.map((key) => (
        <div className="bk-gca-field" key={key}>
          <dt>{labels[key]}</dt>
          <dd>
            <Value text={event[key]} prose={key === "description"} proposed={proposed} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Body({ card: p }: { card: GoogleCalendarApprovalCardProps }) {
  if (p.operation === "calendar.event.update") {
    const changed = fields.filter((key) => p.before[key] !== p.after[key]);
    const unchanged = fields.filter((key) => p.before[key] === p.after[key]);
    return (
      <>
        {changed.length > 0 && (
          <dl>
            {changed.map((key) => (
              <Change
                key={key}
                name={labels[key]}
                before={p.before[key]}
                after={p.after[key]}
                restored={p.compensation}
                prose={key === "description"}
              />
            ))}
          </dl>
        )}
        {unchanged.length > 0 && (
          <details data-calendar-unchanged="">
            <summary>
              Unchanged · {unchanged.map((key) => labels[key].toLowerCase()).join(", ")}
            </summary>
            <EventFields event={p.before} keys={unchanged} />
          </details>
        )}
      </>
    );
  }
  return (
    <>
      {p.operation === "calendar.event.respond" && (
        <dl>
          <Change
            name="Response"
            before={p.previousResponse && statuses[p.previousResponse]}
            after={statuses[p.response]}
          />
          <Change name="Comment" before={p.previousComment} after={p.comment ?? null} prose />
        </dl>
      )}
      <EventFields
        event={p.operation === "calendar.event.create" ? p.after : p.before}
        proposed={p.operation === "calendar.event.create"}
      />
    </>
  );
}

/** One exact owner decision. No standing choice or approval shortcut is offered. */
export function GoogleCalendarApprovalCard(p: GoogleCalendarApprovalCardProps) {
  const count = p.guests.filter((g) => g.change !== "removed").length;
  const words = wording(p, count);
  const compensation = "compensation" in p && p.compensation;
  return (
    <div className="bk-gca" data-google-calendar-approval={p.operation}>
      <ApprovalCardFrame
        tool={words.head}
        target={<Field text={p.calendar} />}
        toolIcon="calendar"
        badge={googleBadge("irreversible", false)}
        diff=""
        risk={words.risk}
        wrapHeader
        wrapActions
        allowLabel={words.allow}
        denyLabel={words.deny}
        allowEffect="irreversible"
        onAllow={p.onAllow}
        onDeny={p.onDeny}
        top={
          p.tainted ? (
            <div role="note" data-google-taint-banner="">
              <Callout tone="purple" variant="banner" icon="fyi" text={GOOGLE_TAINT_BANNER} />
            </div>
          ) : undefined
        }
      >
        <div className="bk-gca-body">
          <Audience card={p} count={count} />
          {compensation && (
            <strong data-calendar-compensation="">
              Journal · separate approval for a compensating change
            </strong>
          )}
          <div className="bk-gca-target">
            Account <Field text={p.account} />
            {p.ownerListed ? " · Listed attendee" : ""}
          </div>
          {"scope" in p && (
            <strong data-calendar-scope="">
              This event only
              {p.operation === "calendar.event.update" && (
                <>
                  {" "}
                  · <Field text={p.before.title} />
                </>
              )}
            </strong>
          )}
          <Body card={p} />
        </div>
      </ApprovalCardFrame>
    </div>
  );
}
