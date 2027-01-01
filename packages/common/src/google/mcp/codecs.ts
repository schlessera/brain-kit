import { readableEventPage } from "../calendar.js";
import { calendarRange, calendarSlotMinutes } from "../calendar-time.js";
import { z } from "zod";
import { isRfc3339Timestamp } from "../ids.js";

// The public Gmail MCP read shapes. Object schemas strip undocumented fields at every level.
// Fields populated only for some views, labels or messages must still have their declared type.
// Google answers zero matching items with an empty object, so a list may be absent.
// Enumerations nothing here reads stay strings, so a value Google adds fails no read.
const text = z.string();
const strings = z.array(text);
const integer = z.int();
const attachment = z.object({
  id: text,
  mimeType: text.optional(),
  filename: text.optional(),
  partId: text.optional(),
});
const addresses = z.object({ emailAddress: text, displayName: text.optional() });
const mail = {
  id: text.min(1),
  subject: text.optional(),
  threadId: text.optional(),
  sender: text.optional(),
  toRecipients: strings.optional(),
  ccRecipients: strings.optional(),
  bccRecipients: strings.optional(),
  date: text.optional(),
  snippet: text.optional(),
  plaintextBody: text.optional(),
  htmlBody: text.optional(),
  labelIds: strings.optional(),
  raw: text.optional(),
  viewUrl: text.optional(),
};
const message = z.object({
  ...mail,
  historyId: text.optional(),
  internalDate: text.optional(),
  sizeEstimate: integer.optional(),
  attachmentIds: strings.optional(),
  attachments: z.array(attachment).optional(),
  addressDisplayNames: z.array(addresses).optional(),
  originalMessageId: text.optional(),
});
const searchThread = z.object({
  id: text.min(1),
  messages: z.array(message).optional(),
  viewUrl: text.optional(),
  messageCount: integer.optional(),
});
const thread = searchThread.extend({ messages: z.array(message) });
const draft = z.object({ ...mail, messageId: text.optional() });
const omission = z.object({ reason: text, omittedCount: integer });
const search = z.object({
  threads: z.array(searchThread).default([]),
  nextPageToken: text.optional(),
  resultCountEstimate: text.regex(/^\d+$/).optional(),
  omittedContent: z.object({ omittedReasonCounts: z.array(omission) }).optional(),
});
const label = z.object({
  labelId: text.min(1),
  name: text,
  color: z.object({ textColor: text.optional(), backgroundColor: text.optional() }).optional(),
  threadsTotal: integer.optional(),
  threadsUnread: integer.optional(),
  messagesTotal: integer.optional(),
  messagesUnread: integer.optional(),
  colorPreset: text.optional(),
  labelType: text.optional(),
  messageListVisibility: text.optional(),
  labelListVisibility: text.optional(),
});
// The write results (#4213, #4214), from the public reference: a label update echoes its message and the
// labels it now has, a draft write answers the Draft, a send answers the Message it sent, and a trash
// or an untrash answers an empty response. Live shapes are NOT-CHECKED.
const labelUpdate = z.object({ messageId: text.min(1), labelIds: strings.optional() });
// Calendar MCP uses structuredContent. Only the host sees the original ids,
// addresses, page tokens and text. Approval snapshots require the full event
// in C2, never a reconstruction from a structured projection.
const stamp = z.iso.datetime({ offset: true }).refine(isRfc3339Timestamp);
const point = z
  .object({
    date: z.iso.date().optional(),
    dateTime: stamp.optional(),
    timeZone: text.optional(),
  })
  .refine((p) => (p.date === undefined) !== (p.dateTime === undefined));
const person = z.object({
  email: text.optional(),
  displayName: text.optional(),
  self: z.boolean().optional(),
  organizer: z.boolean().optional(),
  additionalGuests: z.int().nonnegative().optional(),
  resource: z.boolean().optional(),
  responseStatus: text.optional(),
  comment: text.optional(),
});
const conferenceEntry = z.object({ uri: text.optional() });
const event = z
  .object({
    id: text.min(1),
    status: text.optional(),
    summary: text.optional(),
    description: text.optional(),
    location: text.optional(),
    start: point.optional(),
    end: point.optional(),
    organizer: person.optional(),
    attendees: z.array(person).optional(),
    attendeesOmitted: z.boolean().optional(),
    guestPermissions: z.object({ guestsCanSeeGuests: z.boolean().optional() }).optional(),
    workingLocationProperties: z.object({}).optional(),
    taskId: text.optional(),
    recurrence: strings.optional(),
    recurringEventId: text.optional(),
    originalStartTime: point.optional(),
    updated: text.optional(),
    transparency: text.optional(),
    availability: text.optional(),
    visibility: text.optional(),
    eventType: text.optional(),
    conferenceUrl: text.optional(),
    conferenceData: z
      .object({
        videoEntryPoint: conferenceEntry.optional(),
        sipEntryPoint: conferenceEntry.optional(),
        moreDetailsEntryPoint: conferenceEntry.optional(),
        phoneEntryPoints: z.array(z.object({ phoneNumber: text.optional() })).optional(),
      })
      .optional(),
    attachments: z.array(z.object({})).optional(),
  })
  .refine(({ start, end }) => {
    // A cancelled or redacted event can lack times. A supplied pair must
    // describe one interval in the same representation.
    if (!start || !end) return true;
    if (start.date && end.date) return calendarRange(start.date, end.date);
    return Boolean(start.dateTime && end.dateTime && calendarRange(start.dateTime, end.dateTime));
  }, "Invalid Calendar event interval");
/** Sorted-key JSON: the one serialization used for write fingerprints and exact comparisons. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : item,
  );
}

export async function sha256(text: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  );
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Keep the full input for locked comparisons, even fields the read projection
// does not understand. Never take a snapshot supplied by a tool as evidence.
const capturedEvent = z.unknown().transform((raw, ctx) => {
  const parsed = event.safeParse(raw);
  if (!parsed.success) {
    ctx.addIssue({ code: "custom", message: "Invalid Calendar event" });
    return z.NEVER;
  }
  const snapshot = canonicalJson(raw);
  return { ...parsed.data, snapshot };
});
const eventPage = z.object({
  events: z.array(event),
  nextPageToken: text.min(1).optional(),
  timeZone: text.optional(),
  accessRole: text.optional(),
});
// Calendar omits the repeated events field for an empty range (#6340).
// Only recognize a terminal list response with calendar metadata. Search
// has a different response and a role alone cannot establish an empty page.
const emptyEventPage = z
  .strictObject({
    accessRole: text,
    timeZone: text.refine((zone) => calendarRange(undefined, undefined, zone)),
    updated: stamp,
    summary: text.optional(),
    description: text.optional(),
    defaultReminders: z.array(z.object({})).optional(),
  })
  .transform(({ accessRole, timeZone }) => ({ accessRole, timeZone, events: [] }))
  .refine((page) => readableEventPage(page));
const listEvents: z.ZodType<z.output<typeof eventPage>> = z.union([eventPage, emptyEventPage]);
const calendarList = z.object({
  calendars: z
    .array(
      z.object({
        id: text.min(1),
        summary: text.optional(),
        description: text.optional(),
        timeZone: text.optional(),
      }),
    )
    .default([]),
  nextPageToken: text.min(1).optional(),
});
const slot = z
  .object({
    start: point.optional(),
    end: point.optional(),
    startTime: stamp.optional(),
    endTime: stamp.optional(),
    durationMinutes: z.int().positive().optional(),
  })
  .transform((s, ctx) => {
    const start = s.start ? s.start.dateTime : s.startTime;
    const end = s.end ? s.end.dateTime : s.endTime;
    const minutes = start && end ? calendarSlotMinutes(start, end, s.startTime, s.endTime) : null;
    if (
      !start ||
      !end ||
      minutes === null ||
      Boolean(s.start) !== Boolean(s.end) ||
      (s.durationMinutes !== undefined && s.durationMinutes !== minutes)
    ) {
      ctx.addIssue({ code: "custom", message: "Invalid Calendar slot" });
      return z.NEVER;
    }
    return { start, end, duration_minutes: minutes };
  });
export const outputs = {
  list_calendars: calendarList,
  list_events: listEvents,
  search_events: eventPage,
  get_event: capturedEvent,
  create_event: capturedEvent,
  update_event: capturedEvent,
  delete_event: capturedEvent,
  respond_to_event: capturedEvent,
  suggest_time: z.object({
    timeSlots: z.array(slot).default([]),
    omittedAttendees: strings.optional(),
  }),
  search_threads: search,
  get_thread: thread,
  get_message: message,
  get_draft: draft,
  list_labels: z.object({ labels: z.array(label).default([]) }),
  update_message_labels: labelUpdate,
  create_draft: draft,
  update_draft: draft,
  send_message: message,
  trash_message: z.object({}),
  untrash_message: z.object({}),
};
export type McpMessage = z.infer<typeof message>;
export type McpThread = z.infer<typeof thread>;
export type McpSearchPage = z.infer<typeof search>;
export type McpDraft = z.infer<typeof draft>;
export type McpLabel = z.infer<typeof label>;
