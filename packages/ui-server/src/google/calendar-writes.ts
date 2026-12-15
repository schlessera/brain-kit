/** Calendar's per-call preparation. The engine repeats it under the account
 * lock after the answer. The full event digest is part of the approval key. */
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  calendarAddress,
  calendarEscalations,
  googleAccountsMatch,
  GooglePreparationError,
  isRfc3339Timestamp,
  parseGoogleMailbox,
  sameCalendarTime,
  type CalendarEventInput,
  type GoogleError,
} from "@schlessera/brain-common/internal/google-operations";
import {
  type GoogleMcpClient,
  type McpValue,
  type McpWriteInput,
  type McpWriteHooks,
} from "@schlessera/brain-common/internal/google-mcp";
import {
  CALENDAR_CHANGE_FIELDS,
  GOOGLE_CALENDAR_APPROVAL_SCHEMA,
  type GoogleCalendarApproval,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { clientHooks, waiting } from "./gmail-writes.js";
import type { CalendarRecord } from "./read-grants.js";
import type { GoogleWriteFactories } from "./write-engine.js";

export interface CalendarWriteContext {
  client: GoogleMcpClient;
  binding: string;
  changed(calendar: string, eventId: string, fingerprint: string): boolean;
  lookup(handle: string): CalendarRecord | null;
  save(row: CalendarRecord): Promise<void>;
}
type Event = McpValue<"calendar.events.get">;
type Fields = NonNullable<GoogleCalendarApproval["payload"]["before"]>;
function refuse(reason: string): never {
  throw new GooglePreparationError({
    code: "policy_denied",
    reason,
    message: "This Calendar change cannot be verified. Nothing was changed.",
  });
}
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
export function eventFingerprint(event: Event) {
  if (!event.snapshot) refuse("event_incomplete");
  return createHash("sha256").update(event.snapshot).digest("hex");
}

export function calendarAddressMatches(expected: string, actual: string | null | undefined) {
  return calendarAddress.safeParse(actual).success && googleAccountsMatch(expected, actual);
}

export function noGuestAudience(event: Event, account: string) {
  return (
    !!event.attendees &&
    !event.attendeesOmitted &&
    event.attendees.length <= 1 &&
    event.attendees.every(
      (person) =>
        calendarAddressMatches(account, person.email) &&
        !person.additionalGuests &&
        !person.resource,
    )
  );
}

/** Refuse missing evidence. The self flag alone can identify a different
 * calendar's copy. The organizer identifies the selected calendar. Only
 * the verified account counts as self when checking the attendee list. */
export function noGuestFields(event: Event, account: string, calendar: string): Fields {
  if (
    !isRfc3339Timestamp(event.updated) ||
    !event.id ||
    event.id.length > 2048 ||
    !calendarAddressMatches(calendar === "primary" ? account : calendar, event.organizer?.email) ||
    !noGuestAudience(event, account) ||
    event.status !== "confirmed" ||
    (event.eventType !== "DEFAULT" && event.eventType !== "EVENT_TYPE_UNSPECIFIED") ||
    event.conferenceData ||
    event.conferenceUrl ||
    event.attachments?.length ||
    event.recurrence?.length ||
    event.recurringEventId !== undefined ||
    event.originalStartTime ||
    event.workingLocationProperties ||
    event.taskId
  )
    refuse("event_ineligible");
  return fields({
    title: event.summary,
    description: event.description ?? "",
    location: event.location ?? "",
    start: event.start?.date ?? event.start?.dateTime,
    end: event.end?.date ?? event.end?.dateTime,
    visibility: event.visibility ?? "default",
  });
}
/** Google may render the exact same instant in another display zone.
 * This only verifies returned fields. Approval and locked snapshot
 * comparisons still cover the complete, unmodified response. */
export function matchesCalendarFields(actual: Fields, expected: Fields) {
  const { start, end, ...other } = actual;
  const { start: from, end: to, ...rest } = expected;
  return (
    sameCalendarTime(start, from) && sameCalendarTime(end, to) && isDeepStrictEqual(other, rest)
  );
}
function fields(raw: unknown) {
  const parsed = CALENDAR_CHANGE_FIELDS.safeParse(raw);
  if (!parsed.success) refuse("event_incomplete");
  return parsed.data;
}
function apply(input: CalendarEventInput, before: Fields | null) {
  return fields({
    title: input.title ?? before?.title,
    description: input.description ?? before?.description ?? "",
    location: input.location ?? before?.location ?? "",
    start: input.start ?? before?.start,
    end: input.end ?? before?.end,
    visibility: input.visibility ?? before?.visibility ?? "default",
  });
}
export const calendarTarget = (calendar: string) =>
  calendar === "primary" ? {} : { calendarId: calendar };
function times(values: Fields) {
  return { startTime: values.start, endTime: values.end, allDay: values.start.length === 10 };
}
export function hasNamedZone(event: Event) {
  return event.start?.timeZone !== undefined || event.end?.timeZone !== undefined;
}
export function changesCalendarTime(before: Fields, after: Fields) {
  return before.start !== after.start || before.end !== after.end;
}
export function eventPatch(
  calendar: string,
  eventId: string,
  before: Fields,
  after: Fields,
): McpWriteInput<"update_event"> {
  if (after.visibility === "public") refuse("event_ineligible");
  return {
    ...calendarTarget(calendar),
    eventId,
    notificationLevel: "NONE",
    ...(after.title !== before.title ? { summary: after.title } : {}),
    ...(after.description !== before.description ? { description: after.description } : {}),
    ...(after.location !== before.location ? { location: after.location } : {}),
    ...(after.visibility !== before.visibility ? { visibility: after.visibility } : {}),
    ...(changesCalendarTime(before, after) ? times(after) : {}),
  };
}
export function exactConfirmation(hooks: McpWriteHooks, tool: string, args: object): McpWriteHooks {
  return {
    ...hooks,
    confirm(request) {
      if (request.tool !== tool || !isDeepStrictEqual(args, request.arguments)) {
        hooks.unanswered({ tool: request.tool, choices: [], reason: "confirmation_unreadable" });
        return {
          code: "approval_denied",
          reason: "confirmation_mismatch",
          message: "Google asked about a different Calendar change.",
        };
      }
      return hooks.confirm(request);
    },
  };
}
export const uncertainEvent: GoogleError = {
  code: "outcome_unknown",
  reason: "event_unverified",
  message: "Google may have changed the event. Check Calendar before requesting another change.",
};

const prepare: NonNullable<GoogleWriteFactories["calendar.event.create"]> = async (
  turn,
  call,
  identity,
  io,
) => {
  if (call.tool !== "brain_google_calendar_event" || call.input.action === "delete" || !io.calendar)
    refuse("event_unavailable");
  const { input } = call;
  // The write store and lock use a folded identity. The credential, self
  // checks and card require the verified mailbox with its local part intact.
  const account = turn.policy()?.account;
  if (!account || !googleAccountsMatch(account.toLowerCase(), identity)) refuse("account_mismatch");
  if (
    (input.attendees?.length &&
      (input.action !== "update" ||
        input.attendees.length !== 1 ||
        !googleAccountsMatch(account, input.attendees[0]))) ||
    input.visibility === "public" ||
    (input.notification && input.notification !== "none") ||
    (input.scope && input.scope !== "instance")
  )
    refuse("event_ineligible");
  const signal = turn.write?.signal;
  if (!signal) refuse("write_unavailable");
  const ctx = await io.calendar(identity, account);
  const calendar =
    input.calendar === "primary" ? "primary" : ctx.lookup(input.calendar)?.calendarId;
  if (!calendar) refuse("calendar_handle");
  const client = waiting(ctx.client);
  const existing = input.event ? ctx.lookup(input.event) : null;
  let before: Fields | null = null;
  let snapshot: string | null = null;
  let namedZone = false;
  let attendeeCount: number | undefined;
  const eventId = existing?.eventId ?? null;
  if (input.action === "update") {
    if (!eventId || existing?.calendarId !== calendar) refuse("event_handle");
    const read = await client.execute(
      "calendar.events.get",
      { ...calendarTarget(calendar), eventId },
      signal,
    );
    if (!read.ok) throw new GooglePreparationError(read.error);
    if (read.value.id !== eventId) refuse("event_handle");
    before = noGuestFields(read.value, account, calendar);
    // Both lists contain only the connected account or nobody. An exact
    // echo is a no-op. No attendee field is sent in the patch.
    attendeeCount = read.value.attendees?.length;
    if (input.attendees && input.attendees.length !== attendeeCount) refuse("event_ineligible");
    namedZone = hasNamedZone(read.value);
    snapshot = eventFingerprint(read.value);
  }
  const after = apply(input, before);
  const visibility = after.visibility;
  if (visibility === "public") refuse("event_ineligible");
  // An offset cannot restore a named time zone. Leave the times untouched.
  if (namedZone && before && changesCalendarTime(before, after)) refuse("event_time_zone");
  if (isDeepStrictEqual(before, after)) refuse("event_unchanged");
  // An omitted patch field preserves the entire audience. Check the
  // retained account against calendar.invite even without an explicit echo.
  const attendees = attendeeCount === 1 ? [account] : [];
  const facts = {
    account,
    attendees,
    visibility: after.visibility,
    conference: false,
    attachments: false,
    eventType: "DEFAULT",
    changed: eventId && snapshot ? ctx.changed(calendar, eventId, snapshot) : false,
  };
  if (calendarEscalations(input, facts).length !== 1) refuse("event_ineligible");
  const operation = before ? "calendar.event.update" : "calendar.event.create";
  const card = GOOGLE_CALENDAR_APPROVAL_SCHEMA.parse({
    operation,
    effect: "irreversible",
    tainted: false,
    entities: [],
    offers: { allow_always: false, allow_for_session: false },
    payload: {
      account,
      calendar,
      eventId,
      compensation: false,
      scope: input.scope ?? null,
      notification: "none",
      privacy: "unverified",
      attendees,
      before,
      after,
      snapshot,
    },
  });
  const handle = input.event ?? "ev_" + randomBytes(16).toString("base64url");
  const createdAt = Date.now();
  const details = {
    before,
    after,
    selfAttendee: attendees.length === 1,
    event: handle,
    calendar: input.calendar,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(details));
  return {
    operation,
    input,
    classificationFacts: { calendar: facts },
    facts: { items: 1, self_addresses: [account] },
    card,
    inverse: {
      createdAt,
      expiresAt: createdAt + 604800000,
      inverse: {
        detailsHash: createHash("sha256").update(bytes).digest("hex"),
        kind: before ? "calendar.restore" : "calendar.remove",
        calendar,
        eventId,
        binding: ctx.binding,
      },
      precondition: {
        snapshot,
        binding: ctx.binding,
        target: calendarTargetDigest(identity, calendar, eventId),
      },
      snapshot: bytes,
    },
    async execute(admit, hooks) {
      const checked = clientHooks(admit, hooks);
      const answer = await (() => {
        if (before && eventId) {
          const args = eventPatch(calendar, eventId, before, after);
          return client.write(
            "update_event",
            args,
            signal,
            exactConfirmation(checked, "update_event", args),
          );
        }
        const args: McpWriteInput<"create_event"> = {
          ...calendarTarget(calendar),
          summary: after.title,
          ...times(after),
          notificationLevel: "NONE",
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.location !== undefined ? { location: input.location } : {}),
          ...(input.visibility ? { visibility } : {}),
        };
        return client.write(
          "create_event",
          args,
          signal,
          exactConfirmation(checked, "create_event", args),
        );
      })();
      if (!answer.ok)
        return {
          ok: false,
          error: answer.error,
          ...(answer.unverifiedEvent
            ? {
                unverifiedEvent: {
                  ...answer.unverifiedEvent,
                  returnedTarget: calendarTargetDigest(
                    identity,
                    calendar,
                    answer.unverifiedEvent.id,
                  ),
                },
              }
            : {}),
          ...(!answer.dispatched ? { notDispatched: true as const } : {}),
        };
      const saved = answer.value;
      // Even a mismatched reply can identify the event that might have
      // changed. Keep it as blocking evidence only, never as a handle.
      const inverseResult =
        saved.id && saved.id.length <= 2048 && saved.snapshot
          ? {
              id: saved.id,
              fingerprint: eventFingerprint(saved),
              returnedTarget: calendarTargetDigest(identity, calendar, saved.id),
            }
          : undefined;
      const uncertain = {
        ok: false as const,
        error: uncertainEvent,
        unverifiedEvent: inverseResult,
      };
      try {
        if (
          !inverseResult ||
          (eventId && (saved.id !== eventId || saved.attendees?.length !== attendeeCount)) ||
          !matchesCalendarFields(noGuestFields(saved, account, calendar), after)
        )
          return uncertain;
        return {
          ok: true,
          result: { calendar: input.calendar, event: handle },
          inverseResult: {
            ...inverseResult,
            calendarSelfAttendee: saved.attendees?.length === 1,
            calendarNamedZone: hasNamedZone(saved),
          },
          saveHandle: () =>
            ctx.save({
              handle,
              calendarId: calendar,
              eventId: saved.id,
              item: null,
              ...(input.event ? { refresh: true as const } : {}),
            }),
        };
      } catch {
        return uncertain;
      }
    },
  };
};
export const calendarWriteFactories: GoogleWriteFactories = {
  "calendar.event.create": prepare,
  "calendar.event.update": prepare,
};
