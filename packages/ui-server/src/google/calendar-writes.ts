/** Calendar's per-call preparation. The engine repeats it under the account
 * lock after the answer. The full event digest is part of the approval key. */
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  CALENDAR_LIMITS,
  calendarAddress,
  calendarAttendees,
  googleAccountsMatch,
  GooglePreparationError,
  isRfc3339Timestamp,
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
import { calendarTargetDigest } from "./calendar-evidence.js";
import { clientHooks, waiting } from "./gmail-writes.js";
import type { CalendarRecord } from "./read-grants.js";
import type { GoogleWriteFactories, PreparedGoogleWrite } from "./write-engine.js";

export interface CalendarWriteContext {
  client: GoogleMcpClient;
  binding: string;
  evidence(
    calendar: string,
    eventId: string,
    fingerprint: string,
  ): NonNullable<PreparedGoogleWrite["calendarBaseline"]> | null;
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
export function eventFingerprint(event: Event) {
  if (!event.snapshot) refuse("event_incomplete");
  return createHash("sha256").update(event.snapshot).digest("hex");
}

export function calendarAddressMatches(expected: string, actual: string | null | undefined) {
  return calendarAddress.safeParse(actual).success && googleAccountsMatch(expected, actual);
}

export function noGuestAudience(event: Event, account: string, calendar: string, count: number) {
  const people = audience(event, account, calendar);
  return (
    people.length === count &&
    people.length <= 1 &&
    people.every((email) => calendarAddressMatches(account, email))
  );
}

export function matchesNoGuestFields(
  event: Event,
  account: string,
  calendar: string,
  count: number,
  expected: Fields,
) {
  return (
    noGuestAudience(event, account, calendar, count) &&
    matchesCalendarFields(eventFields(event, calendar === "primary" ? account : calendar), expected)
  );
}

function eventFields(event: Event, copy: string, organizer = copy): Fields {
  // Google defines self against the calendar holding this copy. On a
  // secondary calendar that may be different from the connected mailbox.
  const contradictsCopy = (person: { self?: boolean; email?: string }) =>
    person.self !== undefined && person.self !== googleAccountsMatch(copy, person.email);
  if (
    !isRfc3339Timestamp(event.updated) ||
    !event.id ||
    event.id.length > 2048 ||
    !calendarAddressMatches(organizer, event.organizer?.email) ||
    (event.organizer && contradictsCopy(event.organizer)) ||
    event.attendees?.some(contradictsCopy) ||
    event.attendees?.some(
      (person) =>
        person.organizer !== undefined &&
        person.organizer !== googleAccountsMatch(organizer, person.email),
    ) ||
    event.status !== "confirmed" ||
    (event.eventType !== "DEFAULT" && event.eventType !== "EVENT_TYPE_UNSPECIFIED") ||
    // The read projection drops unknown keys. Only the original object
    // can prove that Google returned an empty conference placeholder.
    (event.conferenceData && !isDeepStrictEqual(JSON.parse(event.snapshot).conferenceData, {})) ||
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
function matchesCalendarFields(actual: Fields, expected: Fields) {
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
  return {
    ...calendarTarget(calendar),
    eventId,
    notificationLevel: "NONE",
    addGoogleMeetUrl: false,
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

// A cancellation may omit the event details. Any it still reports must
// agree with the locked event, including recurrence and unprojected fields.
// Compare supplied profile fields too, even IDs outside the read projection.
export function cancellationMatches(approved: string, cancelled: string) {
  type Profile = Record<string, unknown>;
  type Snapshot = Record<string, unknown> & { organizer?: Profile; attendees?: Profile[] };
  const prior: Snapshot = JSON.parse(approved);
  const reply: Snapshot = JSON.parse(cancelled);
  const matches = (before: Profile | undefined, after: Profile) =>
    !!before &&
    Object.entries(after).every(([key, value]) =>
      key === "email"
        ? typeof before.email === "string" &&
          typeof value === "string" &&
          calendarAddressMatches(before.email, value)
        : Object.hasOwn(before, key) && isDeepStrictEqual(before[key], value),
    );
  if (reply.organizer && (!reply.organizer.email || !matches(prior.organizer, reply.organizer)))
    return false;
  if (
    reply.attendees &&
    // The locked event already passed audience verification. Only the
    // verified primary organizer can have an absent list at this point.
    (reply.attendees.length !== (prior.attendees?.length ?? 0) ||
      !calendarAttendees.safeParse(reply.attendees.map((person) => person.email)).success ||
      reply.attendees.some(
        (person) => !prior.attendees?.some((priorPerson) => matches(priorPerson, person)),
      ))
  )
    return false;
  for (const [field, value] of Object.entries(reply)) {
    if (["status", "updated", "attendees", "attendeesOmitted", "organizer"].includes(field))
      continue;
    if (!Object.hasOwn(prior, field) || !isDeepStrictEqual(prior[field], value)) return false;
  }
  return true;
}

// Google defines both principal self flags relative to the same calendar
// copy. The read projection omits creator, so check the original evidence.
const creatorIdentity = z.object({
  email: calendarAddress.optional(),
  self: z.boolean().optional(),
});
function consistentCreator(event: Event, account: string) {
  const { creator } = JSON.parse(event.snapshot);
  if (creator === undefined) return true;
  const parsed = creatorIdentity.safeParse(creator);
  if (!parsed.success) return false;
  const { email, self } = parsed.data;
  return (
    self === undefined || (email !== undefined && self === googleAccountsMatch(account, email))
  );
}

// Google can omit an empty repeated field. Only a complete event on the
// verified organizer's primary copy supplies that evidence (#6356). Callers
// still validate the full event with eventFields and bind the raw snapshot.
function audience(event: Event, account: string, calendar: string) {
  if (event.attendeesOmitted) refuse("event_ineligible");
  const people = event.attendees;
  if (people === undefined) {
    const organizer = event.organizer;
    if (
      calendar !== "primary" ||
      organizer?.self !== true ||
      !calendarAddressMatches(account, organizer.email) ||
      !consistentCreator(event, account) ||
      organizer.organizer === false ||
      organizer.additionalGuests ||
      organizer.resource ||
      event.guestPermissions?.guestsCanSeeGuests === false
    )
      refuse("event_ineligible");
    return [];
  }
  if (people.some((person) => person.additionalGuests || person.resource))
    refuse("event_ineligible");
  const parsed = calendarAttendees.safeParse(people.map((person) => person.email));
  if (!parsed.success) refuse("event_ineligible");
  return parsed.data;
}
// An attendee can see a restricted copy even with attendeesOmitted absent.
function respondingAttendee(event: Event, account: string) {
  if (event.guestPermissions?.guestsCanSeeGuests === false) refuse("event_ineligible");
  const person = event.attendees?.find((person) => googleAccountsMatch(account, person.email));
  if (!person) refuse("event_ineligible");
  return person;
}
function difference(list: string[], other: string[]) {
  return list.filter((email) => !other.some((candidate) => googleAccountsMatch(email, candidate)));
}
const levels = { none: "NONE", all: "ALL", external_only: "EXTERNAL_ONLY" } as const;

const prepare: NonNullable<GoogleWriteFactories["calendar.event.create"]> = async (
  turn,
  call,
  identity,
  io,
) => {
  if (
    (call.tool !== "brain_google_calendar_event" &&
      call.tool !== "brain_google_calendar_respond") ||
    !io.calendar
  )
    refuse("event_unavailable");
  const { input } = call;
  const reply = "response" in input ? input : null;
  const change = "action" in input ? input : null;
  const action = change?.action ?? "respond";
  const operation = `calendar.event.${action}` as const;
  const account = turn.policy()?.account;
  if (!account || !googleAccountsMatch(account.toLowerCase(), identity)) refuse("account_mismatch");
  if (input.scope && input.scope !== "instance") refuse("event_ineligible");
  const signal = turn.write?.signal;
  if (!signal) refuse("write_unavailable");
  const ctx = await io.calendar(identity, account);
  const calendar =
    input.calendar === "primary" ? "primary" : ctx.lookup(input.calendar)?.calendarId;
  if (!calendar) refuse("calendar_handle");
  const client = waiting(ctx.client);
  const existing = input.event ? ctx.lookup(input.event) : null;
  const eventId = existing?.eventId ?? null;
  const self = (email: string) => googleAccountsMatch(account, email);
  const copy = calendar === "primary" ? account : calendar;
  let organizer = copy;
  let previousAttendees: string[] = [];
  let before: Fields | null = null;
  let snapshot: string | null = null;
  let original: Event | null = null;
  let calendarBaseline: PreparedGoogleWrite["calendarBaseline"];
  let prior: ReturnType<typeof respondingAttendee> | undefined;
  let responseComment = reply?.comment;
  if (action !== "create") {
    if (!eventId || existing?.calendarId !== calendar) refuse("event_handle");
    const read = await client.execute(
      "calendar.events.get",
      { ...calendarTarget(calendar), eventId },
      signal,
    );
    if (!read.ok) throw new GooglePreparationError(read.error);
    original = read.value;
    if (original.id !== eventId) refuse("event_handle");
    previousAttendees = audience(original, account, calendar);
    if (reply) {
      // A response acts as the connected attendee on their primary copy.
      // Never infer that identity from a self flag on a delegated calendar.
      const sender = original.organizer?.email;
      if (calendar !== "primary" || !sender || self(sender)) refuse("event_ineligible");
      prior = respondingAttendee(original, account);
      // The card describes the resulting comment. Keep the actual request
      // sparse so an omitted comment never becomes an instruction to write.
      responseComment ??= prior.comment;
      organizer = sender;
    }
    before = eventFields(original, copy, organizer);
    snapshot = eventFingerprint(original);
    // A guest may have replied since a confirmed invitation. Approve
    // today's event and bind both it and the journal to the locked read.
    const evidence = ctx.evidence(calendar, eventId, snapshot);
    if (!evidence) refuse("event_ineligible");
    calendarBaseline = evidence;
  }
  const after = reply ? before : change && action !== "delete" ? apply(change, before) : null;
  const requested = action === "delete" ? [] : (change?.attendees ?? previousAttendees);
  // Google adds the owner to primary invitations. Include that address in
  // policy and approval, but send only the requested addresses to Google.
  const primaryCreate = action === "create" && calendar === "primary";
  const automaticOwner = primaryCreate && requested.length > 0 && !requested.some(self);
  if (automaticOwner && requested.length === CALENDAR_LIMITS.attendees) refuse("event_ineligible");
  const attendees = automaticOwner ? [account, ...requested] : requested;
  const added = difference(attendees, previousAttendees);
  const removed = difference(previousAttendees, attendees);
  if (action === "update") {
    // A primary invitation requires the owner, but an edit cannot add
    // the owner to an event where they were not already attending.
    if (
      added.some(self) ||
      removed.some(self) ||
      (calendar === "primary" && added.length && !attendees.some(self))
    )
      refuse("event_ineligible");
    if (!added.length && !removed.length && isDeepStrictEqual(before, after))
      refuse("event_unchanged");
    if (original && hasNamedZone(original) && before && after && changesCalendarTime(before, after))
      refuse("event_time_zone");
  }
  const notification = input.notification ?? "none";
  const notificationLevel = levels[notification];
  const facts = {
    account,
    attendees,
    previousAttendees,
    visibility: (after ?? before)!.visibility,
    conference: false,
    attachments: false,
    eventType: "DEFAULT",
    changed: calendarBaseline?.fingerprint != null && calendarBaseline.fingerprint !== snapshot,
  };
  const card = GOOGLE_CALENDAR_APPROVAL_SCHEMA.safeParse({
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
      notification,
      privacy: "unverified",
      attendees,
      previousAttendees,
      before,
      after,
      snapshot,
      ...(reply
        ? {
            organizer,
            previousResponse: prior?.responseStatus ?? null,
            previousComment: prior?.comment ?? null,
            response: reply.response,
            ...(responseComment !== undefined ? { comment: responseComment } : {}),
          }
        : {}),
    },
  });
  if (!card.success) refuse("event_ineligible");
  const handle = input.event ?? "ev_" + randomBytes(16).toString("base64url");
  const createdAt = Date.now();
  // Only a no-guest change can be compensated. Keep other operations as
  // receipts with target evidence, without retaining guest lists or comments.
  const eligible =
    after &&
    !reply &&
    after.visibility !== "public" &&
    before?.visibility !== "public" &&
    attendees.every(self) &&
    previousAttendees.every(self) &&
    !(action === "create" && attendees.length);
  const bytes = eligible
    ? new TextEncoder().encode(
        JSON.stringify({
          before,
          after,
          selfAttendee: attendees.length === 1,
          event: handle,
          calendar: input.calendar,
        }),
      )
    : null;
  return {
    operation,
    input,
    classificationFacts: { calendar: facts },
    calendarBaseline,
    facts: { items: 1, self_addresses: [account] },
    card: card.data,
    inverse: {
      createdAt,
      expiresAt: createdAt + 604800000,
      inverse: {
        ...(bytes
          ? {
              detailsHash: createHash("sha256").update(bytes).digest("hex"),
              kind: before ? "calendar.restore" : "calendar.remove",
            }
          : { kind: "calendar.receipt", operation }),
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
      const target = { ...calendarTarget(calendar), notificationLevel };
      const answer = await (() => {
        if (reply && eventId) {
          const args = {
            ...target,
            eventId,
            responseStatus: reply.response,
            ...(reply.comment !== undefined ? { responseComment: reply.comment } : {}),
          };
          return client.write(
            "respond_to_event",
            args,
            signal,
            exactConfirmation(checked, "respond_to_event", args),
          );
        }
        if (action === "delete" && eventId) {
          const args = { ...target, eventId };
          return client.write(
            "delete_event",
            args,
            signal,
            exactConfirmation(checked, "delete_event", args),
          );
        }
        if (!change || !after) refuse("event_ineligible");
        if (before && eventId) {
          const args = {
            ...eventPatch(calendar, eventId, before, after),
            notificationLevel,
            ...(added.length ? { addedAttendees: added.map((email) => ({ email })) } : {}),
            ...(removed.length ? { removedAttendeeEmails: removed } : {}),
          };
          return client.write(
            "update_event",
            args,
            signal,
            exactConfirmation(checked, "update_event", args),
          );
        }
        const args: McpWriteInput<"create_event"> = {
          ...target,
          addGoogleMeetUrl: false,
          summary: after.title,
          ...times(after),
          ...(requested.length ? { attendees: requested.map((email) => ({ email })) } : {}),
          ...(change.description !== undefined ? { description: change.description } : {}),
          ...(change.location !== undefined ? { location: change.location } : {}),
          ...(change.visibility ? { visibility: change.visibility } : {}),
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
        if (!inverseResult || (eventId && saved.id !== eventId)) return uncertain;
        if (action === "delete") {
          if (
            !original ||
            saved.status !== "cancelled" ||
            saved.attendeesOmitted ||
            !cancellationMatches(original.snapshot, saved.snapshot)
          )
            return uncertain;
        } else {
          const actual = audience(saved, account, calendar);
          // A primary invitation always includes the owner. A no-guest
          // create can also return the owner as its only attendee.
          if (
            difference(attendees, actual).length ||
            difference(actual, attendees).some((email) => !primaryCreate || !self(email)) ||
            !after ||
            !matchesCalendarFields(eventFields(saved, copy, organizer), after)
          )
            return uncertain;
          if (reply) {
            const mine = respondingAttendee(saved, account);
            if (
              mine.responseStatus !== reply.response ||
              (mine.comment ?? "") !== (responseComment ?? "")
            )
              return uncertain;
          }
        }
        return {
          ok: true,
          result: { calendar: input.calendar, event: handle },
          inverseResult: {
            ...inverseResult,
            calendarSelfAttendee:
              saved.attendees?.some((person) => googleAccountsMatch(account, person.email)) ??
              false,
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
  "calendar.event.delete": prepare,
  "calendar.event.respond": prepare,
};
