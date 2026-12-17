import { lazySchema } from "../lazy-schema.js";
import { calendarRange, calendarSlotMinutes, calendarMidnight } from "./calendar-time.js";
import type { McpValue } from "./mcp/tools.js";
import { z } from "zod";
import { googleAccountsMatch } from "./address.js";
import {
  CALENDAR_LIMITS,
  CALENDAR_TOOL_NAMES,
  calendarAddress,
  calendarAttendees,
  calendarRespondChoice,
  calendarRespondComment,
  type CalendarToolName,
} from "./calendar-constants.js";
export {
  CALENDAR_LIMITS,
  CALENDAR_TOOL_NAMES,
  calendarAddress,
  calendarAttendees,
  calendarRespondChoice,
  calendarRespondComment,
  type CalendarToolName,
};
import { NOT_ONE_LINE, UNPAIRED_SURROGATE } from "./encoding.js";
import { GOOGLE_HOST_CURSOR_PATTERN, isRfc3339Timestamp } from "./ids.js";

/** Closed vocabulary for the owner's confirmation audit, never Google's data. */
export const CALENDAR_CONFIRMATION_FAILURES = [
  "envelope",
  "decision_field",
  "choices",
  "choice_labels",
  "tool_identity",
  "missing_tool",
  "display",
  "extra_fields",
  "result_metadata",
  "prompt_metadata",
] as const;
export type CalendarConfirmationFailure = (typeof CALENDAR_CONFIRMATION_FAILURES)[number];

export const CALENDAR_OPERATIONS = [
  "calendar.calendars.list",
  "calendar.events.list",
  "calendar.events.search",
  "calendar.events.get",
  "calendar.freebusy",
  "calendar.event.create",
  "calendar.event.update",
  "calendar.event.delete",
  "calendar.event.respond",
] as const;
export type CalendarOperation = (typeof CALENDAR_OPERATIONS)[number];

/** The narrow grants requested by connect, and the alternatives Google's MCP tools accept. */
export const CALENDAR_WRITE_SCOPE = "https://www.googleapis.com/auth/calendar.events";
export const CALENDAR_READ_SCOPES = {
  calendars: "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  events: "https://www.googleapis.com/auth/calendar.events.readonly",
  suggestions: "https://www.googleapis.com/auth/calendar.events.freebusy",
} as const;
export type CalendarScopeKind = keyof typeof CALENDAR_READ_SCOPES;
export function calendarScopeFor(input: CalendarReadInput): CalendarScopeKind {
  return input.target === "calendars" ? "calendars" : input.attendees ? "suggestions" : "events";
}
export function hasCalendarScope(granted: readonly string[], kind: CalendarScopeKind): boolean {
  const full = "https://www.googleapis.com/auth/calendar";
  return (
    granted.includes(CALENDAR_READ_SCOPES[kind]) ||
    granted.includes(full) ||
    granted.includes(full + ".readonly") ||
    granted.includes(full + (kind === "calendars" ? ".calendarlist" : ".events")) ||
    (kind === "suggestions" && granted.includes(full + ".freebusy"))
  );
}

export const calendarHandle = /* @__PURE__ */ lazySchema(() =>
  z.union([z.literal("primary"), z.string().regex(/^cal_[A-Za-z0-9_-]{22}$/)]),
);
export const eventHandle = /* @__PURE__ */ lazySchema(() =>
  z.string().regex(/^ev_[A-Za-z0-9_-]{22}$/),
);
export const calendarQuery = /* @__PURE__ */ lazySchema(() =>
  z
    .string()
    .min(1)
    .max(CALENDAR_LIMITS.queryBytes)
    .refine((q) => !NOT_ONE_LINE.test(q) && !UNPAIRED_SURROGATE.test(q))
    .refine(
      (q) =>
        q.trim().length > 0 && new TextEncoder().encode(q).length <= CALENDAR_LIMITS.queryBytes,
    ),
);
const timestamp = /* @__PURE__ */ lazySchema(() =>
  z.iso.datetime({ offset: true }).refine(isRfc3339Timestamp),
);
const dateOrTime = /* @__PURE__ */ lazySchema(() => z.union([z.iso.date(), timestamp]));
const scope = /* @__PURE__ */ lazySchema(() => z.enum(["instance", "following", "series"]));
const notification = /* @__PURE__ */ lazySchema(() =>
  z.enum(["none", "external_only", "all"]).optional(),
);
const range = { start: timestamp, end: timestamp };
const page = /* @__PURE__ */ lazySchema(() => ({
  cursor: z.string().regex(GOOGLE_HOST_CURSOR_PATTERN).optional(),
  limit: z.int().min(1).max(CALENDAR_LIMITS.page).optional(),
}));
const view = /* @__PURE__ */ lazySchema(() => z.enum(["structured", "content"]).optional());
const calendar = calendarHandle;
const event = eventHandle;

const readFields = /* @__PURE__ */ lazySchema(() => ({
  calendars: z.strictObject({ ...page, view }),
  events: z.strictObject({ calendar, ...range, ...page, view }),
  search: z.strictObject({ query: calendarQuery, ...page, view }),
  event: z.strictObject({ calendar, event, view }),
  freebusy: z.union([
    z.strictObject({
      ...range,
      calendars: z.array(calendar).min(1).max(CALENDAR_LIMITS.calendars),
      view: z.literal("structured").optional(),
    }),
    z.strictObject({
      ...range,
      attendees: calendarAttendees.min(1),
      duration_minutes: z.int().min(1).max(1440).optional(),
      view: z.literal("structured").optional(),
    }),
  ]),
}));

// Only diagnose the conflict when splitting the lists would yield two legal calls.
const mixedFreeBusy = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    target: z.literal("freebusy"),
    ...readFields.freebusy.options[0].shape,
    ...readFields.freebusy.options[1].shape,
  }),
);
export function isMixedCalendarFreeBusy(input: unknown): boolean {
  const parsed = mixedFreeBusy.safeParse(input);
  return parsed.success && !!calendarRange(parsed.data.start, parsed.data.end);
}

// Every tool has an object at the root for both provider backends. Validate the
// variants separately so a field accepted on one action cannot affect another.
export const CALENDAR_READ_INPUT = /* @__PURE__ */ lazySchema(() =>
  z
    .strictObject({
      target: z.enum(["calendars", "events", "search", "event", "freebusy"]),
      calendar: calendar.optional(),
      event: event.optional(),
      query: calendarQuery.optional(),
      start: timestamp.optional(),
      end: timestamp.optional(),
      view,
      ...page,
      calendars: z.array(calendar).min(1).max(CALENDAR_LIMITS.calendars).optional(),
      attendees: calendarAttendees.optional(),
      duration_minutes: z.int().min(1).max(1440).optional(),
    })
    .superRefine((input, ctx) => {
      const { target, ...args } = input;
      if (!readFields[target].safeParse(args).success)
        ctx.addIssue({
          code: "custom",
          message:
            target === "freebusy" && isMixedCalendarFreeBusy(input)
              ? "Use separate free/busy calls for calendars and attendees"
              : "Wrong fields for this Calendar read",
        });
      if (input.start && input.end && !calendarRange(input.start, input.end))
        ctx.addIssue({ code: "custom", message: "End must follow start" });
    }),
);

const changes = /* @__PURE__ */ lazySchema(() => ({
  title: z
    .string()
    .min(1)
    .max(CALENDAR_LIMITS.title)
    .refine((title) => title.trim().length > 0)
    .optional(),
  description: z.string().max(CALENDAR_LIMITS.description).optional(),
  location: z.string().max(CALENDAR_LIMITS.location).optional(),
  start: dateOrTime.optional(),
  end: dateOrTime.optional(),
  attendees: calendarAttendees.optional(),
  visibility: z.enum(["default", "public", "private"]).optional(),
}));
export const CALENDAR_EVENT_INPUT = /* @__PURE__ */ lazySchema(() =>
  z
    .strictObject({
      action: z.enum(["create", "update", "delete"]),
      calendar,
      event: event.optional(),
      scope: scope.optional(),
      notification,
      ...changes,
    })
    .superRefine((input, ctx) => {
      const invalid = (message: string) => ctx.addIssue({ code: "custom", message });
      if (input.action === "create") {
        if (input.event || input.scope || !input.title || !input.start || !input.end)
          invalid("Create needs title and times and no existing target");
      } else {
        if (!input.event || !input.scope)
          invalid("An event and explicit recurrence scope are required");
        const changed = Object.keys(changes).some(
          (key) => input[key as keyof typeof changes] !== undefined,
        );
        if ((input.action === "update") !== changed)
          invalid("Only an update takes changes and it needs at least one");
      }
      if (input.start !== undefined || input.end !== undefined) {
        if (
          !input.start ||
          !input.end ||
          (input.start.length === 10) !== (input.end.length === 10) ||
          !calendarRange(input.start, input.end)
        )
          invalid("Use an ordered pair of dates or timestamps");
      }
    }),
);
export const CALENDAR_RESPOND_INPUT = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    calendar,
    event,
    scope,
    response: calendarRespondChoice,
    comment: calendarRespondComment,
    notification,
  }),
);
export type CalendarReadInput = z.infer<typeof CALENDAR_READ_INPUT>;
export type CalendarEventInput = z.infer<typeof CALENDAR_EVENT_INPUT>;
export const calendarReadOperations = {
  calendars: "calendar.calendars.list",
  events: "calendar.events.list",
  search: "calendar.events.search",
  event: "calendar.events.get",
  freebusy: "calendar.freebusy",
} as const satisfies Record<CalendarReadInput["target"], CalendarOperation>;

// Construct structured values field by field from the codec output. The host
// supplies the handles separately, after tying them to the session and account.
type EventRecord = McpValue<"calendar.events.list">["events"][number];
type EventPoint = NonNullable<EventRecord["start"]>;
function interval(from?: EventPoint, to?: EventPoint) {
  const start = from?.date ?? from?.dateTime;
  const end = to?.date ?? to?.dateTime;
  if (
    !start ||
    !end ||
    !dateOrTime.safeParse(start).success ||
    !dateOrTime.safeParse(end).success ||
    (start.length === 10) !== (end.length === 10) ||
    !calendarRange(start, end)
  )
    return null;
  return { start, end, all_day: start.length === 10 };
}

function availability(record: EventRecord): "busy" | "free" | null {
  switch (record.availability) {
    case "AVAILABILITY_FREE":
      return "free";
    case "AVAILABILITY_BUSY":
    case "AVAILABILITY_UNSPECIFIED":
      return "busy";
    case undefined:
      if (record.transparency === "transparent") return "free";
      if (record.transparency === undefined || record.transparency === "opaque") return "busy";
  }
  return null;
}
const status = /* @__PURE__ */ lazySchema(() => z.enum(["confirmed", "tentative", "cancelled"]));
const response = /* @__PURE__ */ lazySchema(() =>
  z.enum(["accepted", "declined", "tentative", "needsAction"]),
);
export function structuredCalendar(handle: string) {
  return { calendar: calendarHandle.parse(handle) };
}
export function structuredCalendarEvent(
  record: EventRecord,
  calendar: string,
  handle: string,
  account: string,
) {
  // Google marks the holder of this calendar copy as self, including on shared calendars.
  const own = record.attendees?.find((person) => googleAccountsMatch(account, person.email));
  return {
    ...structuredCalendar(calendar),
    event: eventHandle.parse(handle),
    ...interval(record.start, record.end),
    status: status.safeParse(record.status).data ?? null,
    availability: availability(record),
    recurring: Boolean(record.recurringEventId || record.recurrence?.length),
    organizer: googleAccountsMatch(account, record.organizer?.email),
    response: response.safeParse(own?.responseStatus).data ?? null,
    attendee_count: record.attendees?.length ?? null,
  };
}

/** All-day bounds are local dates with an exclusive end. Convert each at
 * the start of its own day, since a clock change may fall between them. */
function busyInterval(record: EventRecord, zone?: string) {
  const times = interval(record.start, record.end);
  if (!times?.all_day) return times;
  if (!zone) return null;
  try {
    const start = calendarMidnight(times.start, zone);
    const end = calendarMidnight(times.end, zone);
    if (!timestamp.safeParse(start).success || !timestamp.safeParse(end).success || start >= end)
      return null;
    return { start, end, all_day: true };
  } catch {
    return null;
  }
}

const eventReaderRoles = ["reader", "writerWithoutPrivateAccess", "writer", "owner"];

/** An explicit access limit overrides any rows. Without a role, returned
 * events are evidence of a read, but an empty list cannot prove access. */
export function readableEventPage(page: McpValue<"calendar.events.list">) {
  return page.accessRole === undefined
    ? page.events.length > 0
    : eventReaderRoles.includes(page.accessRole);
}

/** A page is evidence of busy intervals. A truncated page, an unexpanded
 * recurrence or unresolved times cannot establish that the gaps are free. */
export function calendarBusyIntervals(
  page: McpValue<"calendar.events.list">,
  window?: { start: string; end: string },
) {
  let complete =
    page.nextPageToken === undefined &&
    (page.accessRole === "freeBusyReader" || eventReaderRoles.includes(page.accessRole ?? ""));
  const intervals = [];
  for (const item of page.events) {
    // EXDATE can exclude even the first occurrence (RFC 5545 §3.8.5.1).
    // Only individual instances establish conflicts, including exceptions to a free series.
    if (item.recurrence?.length) {
      complete = false;
      continue;
    }
    const times = busyInterval(item, page.timeZone);
    // Check coverage before discarding nonblocking rows. Even a free or
    // cancelled event outside the window contradicts the requested range.
    if (
      !times ||
      (window &&
        (!calendarRange(times.start, window.end) || !calendarRange(window.start, times.end)))
    ) {
      complete = false;
      continue;
    }
    if (item.status === "cancelled") continue;
    const state = availability(item);
    if (state === null || (item.status !== undefined && !status.safeParse(item.status).success)) {
      complete = false;
      continue;
    }
    if (state === "free") continue;
    intervals.push(times);
  }
  return { intervals, complete };
}

const projectedSlot = /* @__PURE__ */ lazySchema(() =>
  z
    .object({
      start: timestamp,
      end: timestamp,
      duration_minutes: z.int().positive(),
    })
    .refine(
      ({ start, end, duration_minutes }) => calendarSlotMinutes(start, end) === duration_minutes,
    ),
);

/** SQ11 did not see the documented omissions field, so absence is unknown. */
export function structuredCalendarSuggestions(result: McpValue<"calendar.freebusy">) {
  return {
    slots: result.timeSlots.map((slot) => projectedSlot.parse(slot)),
    omitted_count: result.omittedAttendees?.length ?? null,
  };
}
