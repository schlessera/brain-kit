import { z } from "zod";
import { parseGoogleAllowListEntry } from "./address.js";
import { lazySchema } from "../lazy-schema.js";

export const CALENDAR_TOOL_NAMES = /* @__PURE__ */ Object.freeze({
  read: "brain_google_calendar_read",
  event: "brain_google_calendar_event",
  respond: "brain_google_calendar_respond",
} as const);
export type CalendarToolName = (typeof CALENDAR_TOOL_NAMES)[keyof typeof CALENDAR_TOOL_NAMES];

export const CALENDAR_LIMITS = /* @__PURE__ */ Object.freeze({
  page: 25,
  calendars: 25,
  attendees: 50,
  queryBytes: 10240,
  title: 1024,
  description: 24000,
  location: 1024,
  comment: 1024,
});

function bareAddress(value: string) {
  const parsed = parseGoogleAllowListEntry(value);
  return parsed.ok && parsed.entry.kind === "address" ? parsed.entry.address : null;
}

export const calendarAddress = /* @__PURE__ */ lazySchema(() =>
  z.string().refine((value) => bareAddress(value) !== null, "Use one bare address"),
);

export const calendarAttendees = /* @__PURE__ */ lazySchema(() =>
  z
    .array(calendarAddress)
    .max(CALENDAR_LIMITS.attendees)
    .refine((list) => new Set(list.map(bareAddress)).size === list.length),
);

export const calendarRespondChoice = /* @__PURE__ */ lazySchema(() =>
  z.enum(["accepted", "declined", "tentative"]),
);

export const calendarRespondComment = /* @__PURE__ */ lazySchema(() =>
  z.string().max(CALENDAR_LIMITS.comment).optional(),
);
