// Hand-authored session records. No client, clock or recorded Google data.
import {
  CALENDAR_TOOL_NAMES,
  type CalendarReadPayload,
} from "@schlessera/brain-ui-sdk/tool-contracts";

export const calendar = "cal_" + "c".repeat(22);
export const cursor = "gc_" + "p".repeat(22);
export const windowAtOgygia = {
  start: "2026-07-12T08:00:00+02:00",
  end: "2026-07-12T18:00:00+02:00",
};
export const eventsInput = { target: "events" as const, calendar, ...windowAtOgygia };
export const busyInput = {
  target: "freebusy" as const,
  calendars: ["primary", calendar],
  ...windowAtOgygia,
};
export const suggestionInput = {
  target: "freebusy" as const,
  attendees: ["calypso@ogygia.example"],
  ...windowAtOgygia,
};
export const bearing = {
  calendar,
  event: "ev_" + "b".repeat(22),
  start: "2026-07-12T11:00:00+02:00",
  end: "2026-07-12T11:30:00+02:00",
  all_day: false,
  status: "confirmed",
  availability: "busy",
  organizer: false,
  recurring: true,
  response: "needsAction",
  attendee_count: 2,
} as const;
export const untrusted = {
  title: "Set the bearing",
  location: "The beach, Ogygia",
  description: "Keep the Great Bear on the left hand.",
  organizer: { name: "Calypso", email: "calypso@ogygia.example" },
  attendees: [{ name: "Odysseus", email: "odysseus@ithaca.example" }],
  truncated: true,
};
export const agenda = {
  kind: "events",
  view: "content",
  events: [{ ...bearing, untrusted }],
  next_cursor: cursor,
} as const satisfies CalendarReadPayload;
const interval = { start: bearing.start, end: bearing.end, all_day: false };
export const busy = {
  kind: "busy",
  view: "structured",
  groups: [
    { calendar: "primary", label: "Primary calendar", complete: true, intervals: [interval] },
    { calendar, complete: false, intervals: [interval] },
  ],
} as const satisfies CalendarReadPayload;
export const suggestions = {
  kind: "suggestions",
  view: "structured",
  slots: [{ start: bearing.start, end: bearing.end, duration_minutes: 30 }],
  omitted_count: null,
  truncated: true,
} as const satisfies CalendarReadPayload;
export const output = (result: CalendarReadPayload) =>
  JSON.stringify({ ok: true, tool: CALENDAR_TOOL_NAMES.read, result });
