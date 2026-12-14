import type { McpValue } from "./mcp/tools.js";
import { z } from "zod";
import { parseGoogleMailbox } from "./address.js";
import { GOOGLE_HOST_CURSOR_PATTERN, isRfc3339Timestamp } from "./ids.js";

export const CALENDAR_TOOL_NAMES = Object.freeze({
  read: "brain_google_calendar_read",
  event: "brain_google_calendar_event",
  respond: "brain_google_calendar_respond",
} as const);
export type CalendarToolName = (typeof CALENDAR_TOOL_NAMES)[keyof typeof CALENDAR_TOOL_NAMES];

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

export const CALENDAR_LIMITS = Object.freeze({
  page: 25,
  calendars: 25,
  attendees: 50,
  queryBytes: 10240,
  title: 1024,
  description: 24000,
  location: 1024,
  comment: 1024,
});
export const calendarHandle = z.union([
  z.literal("primary"),
  z.string().regex(/^cal_[A-Za-z0-9_-]{22}$/),
]);
export const eventHandle = z.string().regex(/^ev_[A-Za-z0-9_-]{22}$/);
export const calendarAddress = z.string().refine((value) => {
  const parsed = parseGoogleMailbox(value);
  return parsed.ok && parsed.mailbox.display_name === null && parsed.mailbox.address === value;
}, "Use one bare address");
export const calendarQuery = z
  .string()
  .min(1)
  .max(CALENDAR_LIMITS.queryBytes)
  .refine(
    (q) => q.trim().length > 0 && new TextEncoder().encode(q).length <= CALENDAR_LIMITS.queryBytes,
  );
const attendees = z
  .array(calendarAddress)
  .max(CALENDAR_LIMITS.attendees)
  .refine((list) => new Set(list).size === list.length);
const timestamp = z.iso.datetime({ offset: true }).refine(isRfc3339Timestamp);
const dateOrTime = z.union([z.iso.date(), timestamp]);
const scope = z.enum(["instance", "following", "series"]);
const notification = z.enum(["none", "external_only", "all"]).optional();
const range = { start: timestamp, end: timestamp };
const page = {
  cursor: z.string().regex(GOOGLE_HOST_CURSOR_PATTERN).optional(),
  limit: z.int().min(1).max(CALENDAR_LIMITS.page).optional(),
};
const view = z.enum(["structured", "content"]).optional();
const calendar = calendarHandle;
const event = eventHandle;

const readFields = {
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
      attendees: z.array(calendarAddress).min(1).max(CALENDAR_LIMITS.attendees),
      duration_minutes: z.int().min(1).max(1440).optional(),
      view: z.literal("structured").optional(),
    }),
  ]),
};

// Every tool has an object at the root for both provider backends. Validate the
// variants separately so a field accepted on one action cannot affect another.
export const CALENDAR_READ_INPUT = z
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
    attendees: attendees.optional(),
    duration_minutes: z.int().min(1).max(1440).optional(),
  })
  .superRefine((input, ctx) => {
    const { target, ...args } = input;
    if (!readFields[target].safeParse(args).success)
      ctx.addIssue({ code: "custom", message: "Wrong fields for this Calendar read" });
    if (input.start && input.end && !(Date.parse(input.start) < Date.parse(input.end)))
      ctx.addIssue({ code: "custom", message: "End must follow start" });
  });

const changes = {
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
  attendees: attendees.optional(),
  visibility: z.enum(["default", "public", "private"]).optional(),
};
export const CALENDAR_EVENT_INPUT = z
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
        !(Date.parse(input.start) < Date.parse(input.end))
      )
        invalid("Use an ordered pair of dates or timestamps");
    }
  });
export const CALENDAR_RESPOND_INPUT = z.strictObject({
  calendar,
  event,
  scope,
  response: z.enum(["accepted", "declined", "tentative"]),
  comment: z.string().max(CALENDAR_LIMITS.comment).optional(),
  notification,
});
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
type EventRecord = McpValue<"calendar.events.get">;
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
    !(Date.parse(start) < Date.parse(end))
  )
    return null;
  return { start, end, all_day: start.length === 10 };
}

function availability(record: EventRecord) {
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
const status = z.enum(["confirmed", "tentative", "cancelled"]);
const response = z.enum(["accepted", "declined", "tentative", "needsAction"]);
export function structuredCalendar(handle: string) {
  return { calendar: calendarHandle.parse(handle) };
}
export function structuredCalendarEvent(record: EventRecord, calendar: string, handle: string) {
  const own = record.attendees?.find((person) => person.self === true);
  return {
    ...structuredCalendar(calendar),
    event: eventHandle.parse(handle),
    ...interval(record.start, record.end),
    status: status.safeParse(record.status).data ?? null,
    availability: availability(record),
    recurring: Boolean(record.recurringEventId || record.recurrence?.length),
    organizer: record.organizer?.self === true,
    response: response.safeParse(own?.responseStatus).data ?? null,
    attendee_count: record.attendees?.length ?? null,
  };
}

/** A page is evidence of busy intervals. A truncated page, an unexpanded
 * recurrence or unresolved times cannot establish that the gaps are free. */
export function calendarBusyIntervals(page: McpValue<"calendar.events.list">) {
  let complete =
    page.nextPageToken === undefined &&
    ["freeBusyReader", "reader", "writerWithoutPrivateAccess", "writer", "owner"].includes(
      page.accessRole ?? "",
    );
  const intervals = [];
  for (const item of page.events) {
    if (item.status === "cancelled" || availability(item) === "free") continue;
    const times = interval(item.start, item.end);
    if (
      !times ||
      (item.recurrence?.length && !item.recurringEventId) ||
      availability(item) === null ||
      (item.status !== undefined && !status.safeParse(item.status).success)
    )
      complete = false;
    if (times) intervals.push(times);
  }
  return { intervals, complete };
}

const projectedSlot = z
  .object({
    start: timestamp,
    end: timestamp,
    duration_minutes: z.int().positive(),
  })
  .refine(
    ({ start, end, duration_minutes }) =>
      Date.parse(end) - Date.parse(start) === duration_minutes * 60000,
  );

/** SQ11 did not see the documented omissions field, so absence is unknown. */
export function structuredCalendarSuggestions(result: McpValue<"calendar.freebusy">) {
  return {
    slots: result.timeSlots.map((slot) => projectedSlot.parse(slot)),
    omitted_count: result.omittedAttendees?.length ?? null,
  };
}
