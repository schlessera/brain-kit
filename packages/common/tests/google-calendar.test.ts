import { expect, test } from "bun:test";
import { outputs } from "../src/google/mcp/codecs.js";
import {
  calendarEscalations,
  classifyGoogleCall,
  structuredCalendar,
  structuredCalendarEvent,
  calendarBusyIntervals,
  structuredCalendarSuggestions,
  GooglePolicySchema,
  parseGoogleToolCall,
  decideGoogleCall,
  resolveGooglePolicy,
} from "@schlessera/brain-common/internal/google-operations";
import { createGoogleMcpClient } from "@schlessera/brain-common/internal/google-mcp";
import { fakeMcp, type Listed } from "./support/google-mcp.js";

const start = "2026-07-12T10:00:00+03:00";
const end = "2026-07-12T11:00:00+03:00";
const guest = "telemachus@example.com";
const event = "ev_AAAAAAAAAAAAAAAAAAAAAA";
const create = { action: "create", calendar: "primary", title: "Inspect the raft", start, end };
const read = "brain_google_calendar_read";
const write = "brain_google_calendar_event";
const principal = {
  principal: "owner",
  posture: "interactive",
  card_available: true,
  routing: "allowed",
  tainted: false,
} as const;

test("calendar policy accepts the service and applies the invite list before the card", () => {
  const block = {
    enabled: true,
    account: "odysseus@example.com",
    services: ["calendar"],
    calendar: { invite: [guest] },
  };
  expect(GooglePolicySchema.safeParse(block).success).toBe(true);
  const policy = resolveGooglePolicy(GooglePolicySchema.parse(block));
  const request = { operation: "calendar.event.create", input: { ...create, attendees: [guest] } };
  expect(decideGoogleCall(policy, request, principal)).toMatchObject({
    outcome: "needs_card",
    effect: "irreversible",
    offers: { allow_always: false, allow_for_session: false },
  });
  expect(
    decideGoogleCall({ ...policy, calendar: { invite: [] } }, request, principal),
  ).toMatchObject({ outcome: "refused", cause: "invitee_not_allowed" });
});

test("calendar read accepts only opaque handles and restricts search to primary", () => {
  const search = { target: "search", query: "raft" };
  expect(parseGoogleToolCall(read, search)).toMatchObject({
    ok: true,
    call: { operation: "calendar.events.search" },
  });
  expect(parseGoogleToolCall(read, { ...search, calendar: "cal_AAAAAAAAAAAAAAAAAAAAAA" }).ok).toBe(
    false,
  );
  expect(parseGoogleToolCall(read, { target: "event", calendar: "primary", event }).ok).toBe(true);
  expect(parseGoogleToolCall(read, { target: "event", calendar: guest, event }).ok).toBe(false);
});

test("calendar MCP lists calendars without admitting Gmail calls on the Calendar server", async () => {
  const fake = fakeMcp({
    tools: [
      {
        name: "list_calendars",
        inputSchema: {
          type: "object",
          properties: { pageSize: { type: "integer" }, pageToken: { type: "string" } },
        },
      },
    ],
    steps: { list_calendars: [{ data: { calendars: [{ id: guest }] } }] },
  });
  try {
    const client = createGoogleMcpClient({
      server: "calendar",
      account: "ithaca",
      fetch: fake.fetch,
      accessToken: () => "loom",
      onInvalidToken: () => true,
    });
    expect(await client.execute("calendar.calendars.list", {})).toEqual({
      ok: true,
      value: { calendars: [{ id: guest }] },
    });
    expect(await client.execute("gmail.labels.list", {})).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    });
    expect(fake.calls).toEqual(["list_calendars"]);
  } finally {
    await fake.stop();
  }
});

test("calendar event inputs require precise targets, explicit recurrence scope and bare addresses", () => {
  const update = { action: "update", calendar: "primary", event, title: "Raft", scope: "instance" };
  for (const valid of [
    update,
    create,
    { ...create, attendees: [guest] },
    { ...create, start: "2026-07-12", end: "2026-07-13" },
  ]) {
    expect(parseGoogleToolCall(write, valid).ok).toBe(true);
  }
  for (const invalid of [
    { ...update, scope: undefined },
    { ...update, event: guest },
    { ...update, action: "delete" },
    { ...create, start: end },
    { ...create, start: "2026-07-12T10:00+03:00" },
    { ...create, attendees: [{ email: guest }] },
    { ...create, attendees: ["Telemachus <" + guest + ">"] },
    { ...create, attendees: [guest, guest] },
    { ...create, end: "2026-07-12" },
  ]) {
    expect(parseGoogleToolCall(write, invalid).ok).toBe(false);
  }
  expect(
    parseGoogleToolCall("brain_google_calendar_respond", {
      event,
      calendar: "primary",
      response: "accepted",
    }).ok,
  ).toBe(false);
  for (const invalid of [
    { target: "freebusy", start, end, calendars: ["primary"], view: "content" },
    { target: "search", query: "λ".repeat(5121) },
    { target: "events", calendar: "primary", start: end, end: start },
    { target: "event", calendar: "primary", event: "raft" },
  ]) {
    expect(parseGoogleToolCall(read, invalid).ok).toBe(false);
  }
});

const facts = {
  attendees: [],
  visibility: "default",
  eventType: "DEFAULT",
  attachments: false,
  conference: false,
  changed: false,
};
test("calendar update classifies the resulting event, always escalating even when the guest list is empty", () => {
  const update = {
    action: "update",
    event,
    calendar: "primary",
    scope: "instance",
    title: "Raft",
  } as const;
  for (const [patch, reason] of [
    [{ attendees: [guest] }, "attendees"],
    [{ visibility: "public" }, "public"],
    [{ conference: true }, "conference"],
    [{ attachments: true }, "attachments"],
    [{ eventType: "BIRTHDAY" }, "event_type"],
    [{ changed: true }, "changed"],
  ] as const) {
    const result = { ...facts, ...patch };
    expect(calendarEscalations(update, result)).toEqual(["privacy_unverified", reason]);
    expect(classifyGoogleCall("calendar.event.update", update, { calendar: result })).toBe(
      "irreversible",
    );
  }
  expect(calendarEscalations({ ...update, scope: "following" }, facts)).toEqual([
    "privacy_unverified",
    "recurrence",
  ]);
  expect(calendarEscalations({ ...update, scope: "series" }, facts)).toContain("recurrence");
  expect(
    calendarEscalations({ ...update, attendees: [] }, { ...facts, attendees: [guest] }),
  ).toEqual(["privacy_unverified", "attendees"]);
  expect(calendarEscalations(update, { ...facts, attendees: [guest], account: guest })).toEqual([
    "privacy_unverified",
  ]);
  expect(
    calendarEscalations({ ...update, visibility: "private" }, { ...facts, visibility: "public" }),
  ).toContain("public");
  const policy = resolveGooglePolicy({
    enabled: true,
    account: "odysseus@example.com",
    services: ["gmail", "calendar"],
    gmail: { hidden_labels: ["INBOX"] },
    modes: { reversible: "allow" },
  });
  const call = { operation: "calendar.event.update", input: update };
  expect(decideGoogleCall(policy, call, principal)).toMatchObject({
    outcome: "refused",
    cause: "invitee_not_allowed",
  });
  expect(
    decideGoogleCall(policy, { ...call, facts: { calendar: facts } }, principal),
  ).toMatchObject({ outcome: "needs_card" });
  expect(
    decideGoogleCall(
      policy,
      { ...call, facts: { calendar: { ...facts, attendees: [guest] } } },
      principal,
    ),
  ).toMatchObject({ outcome: "refused", cause: "invitee_not_allowed" });
  expect(
    decideGoogleCall(
      policy,
      { operation: "calendar.events.get", input: { target: "event", event, calendar: "primary" } },
      principal,
    ),
  ).toMatchObject({ outcome: "admitted" });
});

const raw = {
  id: "raft",
  summary: "Raft inspection",
  attendees: [{ email: guest, self: true, responseStatus: "tentative" }],
  start: { dateTime: start },
  end: { dateTime: end },
  status: "confirmed",
  attachments: [{ fileUrl: "https://example.com" }],
  availability: "AVAILABILITY_BUSY",
  eventType: "DEFAULT",
  guestPermissions: {},
  label: {},
  overrideReminders: [],
  taskId: "mast",
  useDefaultReminders: true,
  workingLocationProperties: {},
};
test("calendar structured projections omit raw ids, guests, titles and page tokens and preserve unknown coverage", () => {
  const record = outputs.get_event.parse(raw);
  expect(structuredCalendar("primary")).toEqual({ calendar: "primary" });
  expect(structuredCalendarEvent(record, "primary", event)).toEqual({
    calendar: "primary",
    event,
    start,
    end,
    all_day: false,
    recurring: false,
    status: "confirmed",
    availability: "busy",
    organizer: false,
    response: "tentative",
    attendee_count: 1,
  });
  expect(() => structuredCalendarEvent(record, guest, event)).toThrow();
  expect(() => structuredCalendarEvent(record, "primary", raw.id)).toThrow();
  expect(outputs.list_events.safeParse({ accessRole: "owner" }).success).toBe(false);
  expect(calendarBusyIntervals({ events: [], accessRole: "none" }).complete).toBe(false);
  expect(calendarBusyIntervals({ events: [], accessRole: "owner" })).toEqual({
    intervals: [],
    complete: true,
  });
  const page = outputs.list_events.parse({
    accessRole: "owner",
    events: [raw, { ...raw, status: "cancelled" }, { ...raw, availability: "AVAILABILITY_FREE" }],
    nextPageToken: "raw-token",
  });
  expect(calendarBusyIntervals(page)).toEqual({
    intervals: [{ start, end, all_day: false }],
    complete: false,
  });
  expect(calendarBusyIntervals({ ...page, nextPageToken: undefined }).complete).toBe(true);
  expect(calendarBusyIntervals({ events: [{ id: "sail" }] })).toEqual({
    intervals: [],
    complete: false,
  });
});

test("calendar slot projection accepts both time shapes and strips extra fields even without omittedAttendees", () => {
  for (const slot of [
    { start: { dateTime: start }, end: { dateTime: end } },
    { startTime: start, endTime: end, durationMinutes: 60 },
  ]) {
    const result = outputs.suggest_time.parse({
      timeSlots: [{ ...slot, title: "Raft", email: guest }],
    });
    expect(() =>
      structuredCalendarSuggestions({ timeSlots: [{ start: guest, end, duration_minutes: 60 }] }),
    ).toThrow();
    const extra = { ...result.timeSlots[0]!, title: "Raft", email: guest };
    expect(structuredCalendarSuggestions({ ...result, timeSlots: [extra] })).toEqual({
      slots: [{ start, end, duration_minutes: 60 }],
      omitted_count: null,
    });
    expect(structuredCalendarSuggestions({ ...result, omittedAttendees: [guest] })).toEqual({
      slots: [{ start, end, duration_minutes: 60 }],
      omitted_count: 1,
    });
  }
  for (const bad of [
    { startTime: end, endTime: start },
    { startTime: start, endTime: end, durationMinutes: 15 },
    { startTime: "tomorrow", endTime: end },
    { startTime: "2026-07-12T10:00:00.0000000000+03:00", endTime: end },
    { startTime: "2026-07-12T10:00+03:00", endTime: end },
    { start: { dateTime: start }, end: { dateTime: start } },
  ]) {
    expect(outputs.suggest_time.safeParse({ timeSlots: [bad] }).success).toBe(false);
  }
});

test("calendar MCP read tools use the Calendar server and keep a search cursor with its query", async () => {
  const string = { type: "string" },
    integer = { type: "integer" },
    page = { pageSize: integer, pageToken: string };
  const tools: Listed[] = [
    {
      name: "list_events",
      inputSchema: {
        type: "object",
        properties: {
          ...page,
          calendarId: string,
          startTime: string,
          endTime: string,
          timeZone: string,
        },
      },
    },
    {
      name: "search_events",
      inputSchema: { type: "object", properties: { ...page, query: string }, required: ["query"] },
    },
    {
      name: "get_event",
      inputSchema: {
        type: "object",
        properties: { calendarId: string, eventId: string },
        required: ["eventId"],
      },
    },
    {
      name: "suggest_time",
      inputSchema: {
        type: "object",
        properties: {
          attendeeEmails: { type: "array", items: string },
          startTime: string,
          endTime: string,
          timeZone: string,
          durationMinutes: integer,
        },
        required: ["attendeeEmails", "startTime", "endTime"],
      },
    },
  ];
  const fake = fakeMcp({
    tools,
    steps: {
      list_events: [{ data: { events: [raw] } }],
      search_events: [
        { data: { events: [raw], nextPageToken: "page2" } },
        { data: { events: [] } },
      ],
      get_event: [{ data: raw }, { data: { ...raw, id: "wrong" } }],
      suggest_time: [{ data: { timeSlots: [{ startTime: start, endTime: end }] } }],
    },
  });
  try {
    const options = {
      account: "ithaca",
      fetch: fake.fetch,
      accessToken: () => "loom",
      onInvalidToken: () => true,
    };
    const client = createGoogleMcpClient({ ...options, server: "calendar" });
    const gmail = createGoogleMcpClient({ ...options, server: "gmail" });
    expect(await gmail.execute("calendar.events.get", { eventId: "raft" })).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    });
    expect(fake.requests).toHaveLength(0);
    expect(
      await client.execute("calendar.events.search", { query: "raft", calendarId: guest } as never),
    ).toMatchObject({
      ok: false,
      error: { code: "invalid_input", reason: "arguments" },
    });
    expect(await client.execute("calendar.events.list", { calendarId: guest })).toMatchObject({
      ok: true,
      value: { events: [{ id: "raft" }] },
    });
    expect(await client.execute("calendar.events.search", { query: "raft" })).toMatchObject({
      ok: true,
      value: { nextPageToken: "page2" },
    });
    expect(
      await client.execute("calendar.events.search", { query: "raft", pageToken: "page2" }),
    ).toMatchObject({ ok: true, value: { events: [] } });
    expect(fake.requests.at(-1)?.params.arguments).toEqual({ query: "raft", pageToken: "page2" });
    expect(await client.execute("calendar.events.get", { eventId: "raft" })).toMatchObject({
      ok: true,
      value: { id: "raft" },
    });
    expect(await client.execute("calendar.events.get", { eventId: "raft" })).toMatchObject({
      ok: false,
      error: { code: "transport_incompatible", reason: "result_id" },
    });
    expect(
      await client.execute("calendar.freebusy", {
        attendeeEmails: [guest],
        startTime: start,
        endTime: end,
      }),
    ).toMatchObject({ ok: true, value: { timeSlots: [{ start, end, duration_minutes: 60 }] } });
    expect(fake.calls).toEqual([
      "list_events",
      "search_events",
      "search_events",
      "get_event",
      "get_event",
      "suggest_time",
    ]);
  } finally {
    await fake.stop();
  }
});
