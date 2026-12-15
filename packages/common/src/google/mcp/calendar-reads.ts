/** Shared Calendar reads. Each surface owns its handles, cursors and serialized result budget. */
import {
  CALENDAR_LIMITS,
  GMAIL_RESULT_CHARS,
  calendarBusyIntervals,
  calendarRange,
  googleAccountsMatch,
  readableEventPage,
  structuredCalendar,
  structuredCalendarEvent,
  structuredCalendarSuggestions,
  type CalendarReadInput,
  type GoogleError,
} from "../index.js";
import type { GoogleMcpClient } from "./client.js";
import type { McpValue } from "./tools.js";
type Event = McpValue<"calendar.events.list">["events"][number];
type Calendar = McpValue<"calendar.calendars.list">["calendars"][number];
const missing: GoogleError = {
  code: "not_found",
  reason: null,
  message: "Calendar item not found.",
};
const large: GoogleError = {
  code: "too_large",
  reason: "result_too_large",
  message: "This Calendar result is too large. Request a smaller page or shorter range.",
};

function cut(text: string, length: number) {
  return text.length <= length ? text : text.slice(0, length).replace(/[\uD800-\uDBFF]$/, "");
}
// Scale back text only, never drop an event to make a page fit. The final bound includes JSON escaping.
function content(record: Calendar | Event, scale: number) {
  let truncated = false;
  const text = (value: string | undefined, limit: number) => {
    if (value === undefined) return null;
    const shown = cut(value, Math.floor(limit / scale));
    if (shown !== value) truncated = true;
    return shown;
  };
  const title = text(record.summary, CALENDAR_LIMITS.title);
  const description = text(record.description, CALENDAR_LIMITS.description);
  return {
    calendar: () => ({
      title,
      description,
      time_zone: text((record as Calendar).timeZone, 128),
      truncated,
    }),
    event: () => {
      const event = record as Event;
      const person = (value: NonNullable<Event["organizer"]>) => ({
        name: text(value.displayName, 512),
        email: text(value.email, 512),
      });
      const attendees = (event.attendees ?? []).slice(
        0,
        Math.floor(CALENDAR_LIMITS.attendees / scale),
      );
      return {
        title,
        description,
        location: text(event.location, CALENDAR_LIMITS.location),
        organizer: event.organizer ? person(event.organizer) : null,
        attendees: attendees.map(person),
        truncated: truncated || attendees.length !== (event.attendees?.length ?? 0),
      };
    },
  };
}

interface CalendarReadContext {
  client: GoogleMcpClient;
  account: string;
  signal?: AbortSignal;
  lookup(handle: string): { calendarId: string; eventId: string | null } | null;
  mint(id: string, event?: Event): string;
  refresh(handle: string, calendarId: string, event: Event): void;
  calendar(handle: string): string;
  chars(result: unknown): number;
  pageToken?: string;
  cursor(token: string): string | null;
}

export async function executeCalendarRead(input: CalendarReadInput, ctx: CalendarReadContext) {
  const { client, signal, account } = ctx;
  const view = input.view ?? "structured";
  const pageSize = input.limit ?? CALENDAR_LIMITS.page;
  const page = { pageSize, ...(ctx.pageToken ? { pageToken: ctx.pageToken } : {}) };
  const range = { startTime: input.start!, endTime: input.end! };
  const calendarId = (handle: string) =>
    handle === "primary" ? "primary" : ctx.lookup(handle)?.calendarId;
  // Primary is the documented default. Secondary calendar ids come only from this surface's handle lookup.
  const target = (id: string) => (id === "primary" ? {} : { calendarId: id });
  function fit<T extends { kind: string; view: string }>(
    build: (scale: number) => T,
  ): T | GoogleError {
    for (let scale = 1; scale <= 32768; scale *= 2) {
      const result = build(scale);
      if (ctx.chars(result) <= GMAIL_RESULT_CHARS) return result;
      if (result.view !== "content") break;
    }
    return large;
  }
  if (input.target === "freebusy") {
    if (input.attendees) {
      const response = await client.execute(
        "calendar.freebusy",
        {
          ...range,
          attendeeEmails: input.attendees,
          ...(input.duration_minutes ? { durationMinutes: input.duration_minutes } : {}),
        },
        signal,
      );
      if (!response.ok) return response.error;
      const { slots, omitted_count } = structuredCalendarSuggestions(response.value);
      // The codec checks the slot itself. Only this call knows the requested
      // bounds and minimum. Check every slot before truncating the result.
      if (
        slots.some(
          (slot) =>
            calendarRange(slot.start, range.startTime) ||
            calendarRange(range.endTime, slot.end) ||
            slot.duration_minutes < (input.duration_minutes ?? 30),
        )
      )
        return {
          code: "transport_incompatible",
          reason: "unexpected_shape",
          message:
            "Google returned a suggestion outside the requested window or below the minimum duration.",
        } satisfies GoogleError;
      return fit(() => ({
        kind: "suggestions",
        view: "structured",
        slots: slots.slice(0, CALENDAR_LIMITS.page),
        omitted_count,
        truncated: slots.length > CALENDAR_LIMITS.page,
      }));
    }
    const calendars = input.calendars!.map((calendar) => ({ calendar, id: calendarId(calendar) }));
    if (calendars.some(({ id }) => !id)) return missing;
    const groups: (ReturnType<typeof calendarBusyIntervals> & {
      calendar: string;
      label?: "Primary calendar";
    })[] = [];
    for (const { calendar, id } of calendars) {
      // A list used for availability belongs to the free/busy grant, never a grant to read event content.
      const response = await client.execute(
        "calendar.events.list",
        { ...target(id!), ...range, pageSize },
        signal,
        undefined,
        undefined,
        "calendar.freebusy",
      );
      if (!response.ok) return response.error;
      const { intervals, complete } = calendarBusyIntervals(response.value, {
        start: range.startTime,
        end: range.endTime,
      });
      const maximum = Math.floor(250 / calendars.length);
      groups.push({
        calendar: ctx.calendar(calendar),
        ...(calendar === "primary" ? { label: "Primary calendar" as const } : {}),
        intervals: intervals.slice(0, maximum),
        complete: complete && intervals.length <= maximum,
      });
    }
    return fit(() => ({ kind: "busy", view: "structured", groups }));
  }
  if (input.target === "calendars") {
    const response = await client.execute("calendar.calendars.list", page, signal);
    if (!response.ok) return response.error;
    const { calendars, nextPageToken } = response.value;
    if (calendars.length > pageSize) return large;
    const next_cursor = nextPageToken ? ctx.cursor(nextPageToken) : null;
    if (nextPageToken && !next_cursor) return large;
    const rows = calendars.map((c) => {
      const row = structuredCalendar(
        googleAccountsMatch(account, c.id) || c.id === "primary" ? "primary" : ctx.mint(c.id),
      );
      return { calendar: ctx.calendar(row.calendar) };
    });
    return fit((scale) =>
      view === "structured"
        ? { kind: "calendars", view, calendars: rows, next_cursor }
        : {
            kind: "calendars",
            view,
            next_cursor,
            calendars: rows.map((row, i) => ({
              ...row,
              untrusted: content(calendars[i]!, scale).calendar(),
            })),
          },
    );
  }
  const calendar = input.calendar ?? "primary";
  const id = calendarId(calendar);
  if (!id) return missing;
  if (input.target === "event") {
    const record = ctx.lookup(input.event!);
    if (!record?.eventId || record.calendarId !== id) return missing;
    const response = await client.execute(
      "calendar.events.get",
      { ...target(id), eventId: record.eventId },
      signal,
    );
    if (!response.ok) return response.error;
    if (response.value.id !== record.eventId) return missing;
    // A later card uses this successful read, even if the listing had no display item.
    ctx.refresh(input.event!, id, response.value);
    const event = structuredCalendarEvent(response.value, calendar, input.event!, account);
    return fit((scale) =>
      view === "structured"
        ? { kind: "event", view, event }
        : {
            kind: "event",
            view,
            event: { ...event, untrusted: content(response.value, scale).event() },
          },
    );
  }
  const kind = input.target === "search" ? "event_search" : "events";
  const response =
    kind === "event_search"
      ? await client.execute("calendar.events.search", { ...page, query: input.query! }, signal)
      : await client.execute("calendar.events.list", { ...page, ...range, ...target(id) }, signal);
  if (!response.ok) return response.error;
  // Search has no accessRole field. Check list access before minting any handles.
  if (kind === "events" && !readableEventPage(response.value))
    return {
      code: "unavailable",
      reason: null,
      message: "Calendar event access could not be verified. Check calendar sharing and try again.",
    } satisfies GoogleError;
  const { events, nextPageToken } = response.value;
  if (events.length > pageSize) return large;
  const next_cursor = nextPageToken ? ctx.cursor(nextPageToken) : null;
  if (nextPageToken && !next_cursor) return large;
  const rows = events.map((event) => ({
    ...structuredCalendarEvent(event, calendar, ctx.mint(id, event), account),
    calendar: ctx.calendar(calendar),
  }));
  return fit((scale) =>
    view === "structured"
      ? { kind, view, events: rows, next_cursor }
      : {
          kind,
          view,
          next_cursor,
          events: rows.map((row, i) => ({ ...row, untrusted: content(events[i]!, scale).event() })),
        },
  );
}
