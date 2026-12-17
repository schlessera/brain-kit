import { expect, test } from "bun:test";

import { catalogMissing, inputFor, readCatalog } from "../src/google/mcp/tools.js";
import { outputs } from "../src/google/mcp/codecs.js";
import {
  calendarEscalations,
  calendarDay,
  calendarRange,
  sameCalendarTime,
  readableEventPage,
  classifyGoogleCall,
  structuredCalendar,
  structuredCalendarEvent,
  calendarBusyIntervals,
  structuredCalendarSuggestions,
  GooglePolicySchema,
  parseGoogleToolCall,
  decideGoogleCall,
  decideGoogleCallBeforePreReads,
  resolveGooglePolicy,
} from "@schlessera/brain-common/internal/google-operations";
import {
  createGoogleMcpClient,
  executeCalendarRead,
} from "@schlessera/brain-common/internal/google-mcp";
import { calendarCatalog, fakeMcp, prompt, type Listed } from "./support/google-mcp.js";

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
    calendar: { invite: [guest, "odysseus@example.com"] },
  };
  expect(GooglePolicySchema.safeParse(block).success).toBe(true);
  const policy = resolveGooglePolicy(GooglePolicySchema.parse(block));
  const request = { operation: "calendar.event.create", input: { ...create, attendees: [guest] } };
  expect(
    decideGoogleCall({ ...policy, calendar: { invite: [guest] } }, request, principal),
    "CALENDAR_INVITATION_POLICY_OWNER",
  ).toMatchObject({ outcome: "refused", cause: "invitee_not_allowed" });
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
    { ...create, attendees: [{ email: guest, resource: true }] },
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

test("Calendar validation requires separate free/busy calls without echoing inputs", () => {
  for (const view of [{}, { view: "structured" }]) {
    const range = { target: "freebusy", start, end, ...view };
    const calendars = ["primary"];
    const attendees = [guest];
    const result = parseGoogleToolCall(read, { ...range, calendars, attendees });
    expect(result, "CALENDAR_SEPARATE_CALLS").toMatchObject({
      ok: false,
      error: { code: "invalid_input", reason: "schema" },
      issues: ["input: Use separate free/busy calls for calendars and attendees"],
    });
    expect(JSON.stringify(result)).not.toContain(guest);
    expect(parseGoogleToolCall(read, { ...range, calendars }).ok).toBe(true);
    expect(parseGoogleToolCall(read, { ...range, attendees }).ok).toBe(true);
  }
});

const facts = {
  attendees: [],
  previousAttendees: [],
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
    [{ previousAttendees: [guest] }, "attendees"],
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
    decideGoogleCall(
      policy,
      { ...call, facts: { calendar: { ...facts, previousAttendees: undefined } as never } },
      principal,
    ),
    "CALENDAR_PRIOR_REQUIRED",
  ).toMatchObject({ outcome: "refused", cause: "invitee_not_allowed" });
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
  expect(structuredCalendarEvent(record, "primary", event, guest)).toEqual({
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
  expect(() => structuredCalendarEvent(record, guest, event, guest)).toThrow();
  expect(() => structuredCalendarEvent(record, "primary", raw.id, guest)).toThrow();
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
  expect(() =>
    structuredCalendarSuggestions({ timeSlots: [{ start: guest, end, duration_minutes: 60 }] }),
  ).toThrow();
  for (const slot of [
    { start: { dateTime: start }, end: { dateTime: end } },
    { startTime: start, endTime: end, durationMinutes: 60 },
  ]) {
    const result = outputs.suggest_time.parse({
      timeSlots: [{ ...slot, title: "Raft", email: guest }],
    });
    expect(result.timeSlots).toEqual([{ start, end, duration_minutes: 60 }]);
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

test("calendar event codecs retain conference links only inside the host", () => {
  const uri = "https://example.com/raft";
  const conferenceData = { videoEntryPoint: { uri } };
  const input = { ...raw, conferenceData };
  for (const record of [
    outputs.get_event.parse(input),
    outputs.list_events.parse({ events: [input] }).events[0]!,
  ]) {
    expect(record.conferenceData).toEqual(conferenceData);
    expect(JSON.stringify(structuredCalendarEvent(record, "primary", event, guest))).not.toContain(
      uri,
    );
  }
});

test("calendar RSVP and organizer refer to the connected account on a shared calendar", () => {
  const account = "odysseus@example.com";
  const calendar = "cal_AAAAAAAAAAAAAAAAAAAAAA";
  const shared = outputs.get_event.parse({
    ...raw,
    organizer: { email: guest, self: true },
    attendees: [...raw.attendees, { email: account, responseStatus: "accepted" }],
  });
  expect(structuredCalendarEvent(shared, calendar, event, account)).toMatchObject({
    organizer: false,
    response: "accepted",
  });
  expect(structuredCalendarEvent(shared, calendar, event, guest)).toMatchObject({
    organizer: true,
    response: "tentative",
  });
  expect(structuredCalendarEvent(shared, calendar, event, "penelope@example.com")).toMatchObject({
    organizer: false,
    response: null,
  });
});

test("calendar all-day busy times use each calendar's zone and exclusive end", () => {
  const page = outputs.list_events.parse({
    accessRole: "owner",
    events: [{ ...raw, start: { date: "2026-07-12" }, end: { date: "2026-07-13" } }],
  });
  expect(calendarBusyIntervals({ ...page, timeZone: "Europe/Athens" })).toEqual({
    complete: true,
    intervals: [{ start: "2026-07-11T21:00:00Z", end: "2026-07-12T21:00:00Z", all_day: true }],
  });
  expect(calendarBusyIntervals({ ...page, timeZone: "UTC" }).intervals[0]?.start).toBe(
    "2026-07-12T00:00:00Z",
  );
  for (const timeZone of [undefined, guest]) {
    expect(calendarBusyIntervals({ ...page, timeZone })).toEqual({
      complete: false,
      intervals: [],
    });
  }
});

test("calendar explicitly denied invitations stop before a pre-read", () => {
  const policy = resolveGooglePolicy({
    enabled: true,
    account: "odysseus@example.com",
    services: ["calendar"],
  });
  const update = { action: "update", calendar: "primary", event, scope: "instance", title: "Raft" };
  for (const input of [update, create]) {
    const call = {
      operation: "calendar.event." + input.action,
      input: { ...input, attendees: [guest] },
    };
    expect(decideGoogleCallBeforePreReads(policy, call, principal)?.cause).toBe(
      "invitee_not_allowed",
    );
    expect(
      decideGoogleCallBeforePreReads(
        { ...policy, calendar: { invite: [guest, "self"] } },
        call,
        principal,
      ),
    ).toBeNull();
    if (input.action === "create")
      expect(
        decideGoogleCallBeforePreReads(
          { ...policy, calendar: { invite: [guest] } },
          call,
          principal,
        )?.cause,
        "CALENDAR_AUTOMATIC_POLICY",
      ).toBe("invitee_not_allowed");
    expect(
      decideGoogleCallBeforePreReads({ ...policy, calendar: { invite: ["self"] } }, call, principal)
        ?.cause,
    ).toBe("invitee_not_allowed");
    expect(
      decideGoogleCallBeforePreReads(
        { ...policy, calendar: { invite: ["self"] } },
        { ...call, input: { ...input, attendees: [policy.account] } },
        principal,
      ),
    ).toBeNull();
  }
  expect(
    decideGoogleCallBeforePreReads(
      policy,
      { operation: "calendar.event.update", input: update },
      principal,
    ),
  ).toBeNull();
});

test("calendar search is a single line at both boundaries", () => {
  for (const query of ["raft\ninspection", "raft\u2028inspection", "raft\u0000", "raft\ud800"]) {
    expect(parseGoogleToolCall(read, { target: "search", query }).ok).toBe(false);
    expect(inputFor("search_events").safeParse({ query }).success).toBe(false);
  }
});

test("calendar accepts bare mixed-case domains and detects duplicate mailboxes", () => {
  const attendees = ["telemachus@EXAMPLE.COM"];
  expect(parseGoogleToolCall(write, { ...create, attendees }).ok).toBe(true);
  expect(parseGoogleToolCall(read, { target: "freebusy", attendees, start, end }).ok).toBe(true);
  expect(
    inputFor("suggest_time").safeParse({
      attendeeEmails: attendees,
      startTime: start,
      endTime: end,
    }).success,
  ).toBe(true);
  for (const rejected of [
    [...attendees, guest],
    ["<" + guest + ">"],
    [" " + guest],
    ["self"],
    ["*@example.com"],
  ]) {
    expect(parseGoogleToolCall(write, { ...create, attendees: rejected }).ok).toBe(false);
  }
});

test("calendar wire ranges use the request zone, never the machine's local offset", () => {
  for (const [tool, fields] of [
    ["list_events", {}],
    ["suggest_time", { attendeeEmails: [guest] }],
  ] as const) {
    const valid = (startTime: string, endTime: string, timeZone?: string) =>
      inputFor(tool).safeParse({ ...fields, startTime, endTime, timeZone }).success;
    expect(valid("2026-03-29T02:30:00", "2026-03-29T03:00:00", "UTC")).toBe(true);
    expect(valid("2026-03-29T03:00:00", "2026-03-29T02:30:00", "UTC")).toBe(false);
    expect(valid("2026-03-29T02:30:00", "2026-03-29T04:30:00", "Europe/Berlin")).toBe(false);
    expect(valid("2026-07-12T10:00:00", "2026-07-12T07:30:00Z", "Europe/Athens")).toBe(true);
    expect(valid("2026-07-12T10:00:00", "2026-07-12T07:30:00Z")).toBe(false);
    expect(valid("2026-07-12T10:00:00", "2026-07-12T11:00:00")).toBe(true);
  }
});

test("calendar slot duration and duplicate endpoints agree to the nanosecond", () => {
  const precise = "2026-07-12T10:00:00.000999999Z";
  const finish = "2026-07-12T11:00:00.000999999Z";
  const rounded = "2026-07-12T11:00:00.000000000Z";
  const slot = { startTime: precise, endTime: finish, durationMinutes: 60 };
  expect(outputs.suggest_time.safeParse({ timeSlots: [slot] }).success).toBe(true);
  for (const mismatch of [
    { ...slot, endTime: rounded },
    { ...slot, start: { dateTime: precise }, end: { dateTime: rounded } },
  ]) {
    expect(outputs.suggest_time.safeParse({ timeSlots: [mismatch] }).success).toBe(false);
  }
  expect(
    outputs.suggest_time.safeParse({
      timeSlots: [
        { ...slot, start: { dateTime: precise }, end: { dateTime: finish }, endTime: rounded },
      ],
    }).success,
  ).toBe(false);
  expect(() =>
    structuredCalendarSuggestions({
      timeSlots: [{ start: precise, end: rounded, duration_minutes: 60 }],
    }),
  ).toThrow();
  expect(
    parseGoogleToolCall(read, {
      target: "events",
      calendar: "primary",
      start: rounded,
      end: finish,
    }).ok,
  ).toBe(true);
});

test("calendar unspecified event type follows Google's default", () => {
  expect(
    calendarEscalations(
      { ...create, action: "create" },
      { ...facts, eventType: "EVENT_TYPE_UNSPECIFIED" },
    ),
  ).toEqual(["privacy_unverified"]);
});

test("calendar size refusal names the endpoint that answered", async () => {
  const fake = fakeMcp({
    tools: [
      {
        name: "get_event",
        inputSchema: {
          type: "object",
          properties: { eventId: { type: "string" }, calendarId: { type: "string" } },
          required: ["eventId"],
        },
      },
    ],
    steps: { get_event: [{ data: { ...raw, summary: "raft".repeat(2000) } }] },
  });
  try {
    const client = createGoogleMcpClient({
      server: "calendar",
      account: "ithaca",
      fetch: fake.fetch,
      accessToken: () => "loom",
      onInvalidToken: () => true,
      maxResponseBytes: 4000,
    });
    expect(await client.execute("calendar.events.get", { eventId: "raft" })).toMatchObject({
      ok: false,
      error: {
        code: "too_large",
        reason: "output_too_large",
        message: expect.stringContaining("Calendar"),
      },
    });
    expect(fake.calls).toEqual(["get_event"]);
  } finally {
    await fake.stop();
  }
});

test("calendar one-sided bounds validate the supplied local time independently", () => {
  const list = inputFor("list_events");
  for (const bound of ["startTime", "endTime"]) {
    for (const local of ["2026-03-29T02:30:00", "2026-10-25T02:30:00"]) {
      expect(list.safeParse({ [bound]: local, timeZone: "Europe/Berlin" }).success).toBe(false);
      expect(list.safeParse({ [bound]: local, timeZone: "UTC" }).success).toBe(true);
    }
    expect(list.safeParse({ [bound]: start }).success).toBe(true);
  }
  expect(list.safeParse({}).success).toBe(true);
});

test("calendar zones must be named zones on both wire input and all-day output", () => {
  const events = [{ id: "raft", start: { date: "2026-07-12" }, end: { date: "2026-07-13" } }];
  for (const timeZone of ["2026-07-12T10:00-17:00", "-17:00", "Ithaca/Raft", "", guest]) {
    expect(calendarBusyIntervals({ events, timeZone, accessRole: "owner" })).toEqual({
      complete: false,
      intervals: [],
    });
    expect(inputFor("list_events").safeParse({ timeZone }).success).toBe(false);
    expect(
      inputFor("suggest_time").safeParse({
        attendeeEmails: [guest],
        startTime: start,
        endTime: end,
        timeZone,
      }).success,
    ).toBe(false);
  }
});

test("calendar unknown availability or status proves neither a conflict nor a free gap", () => {
  for (const change of [
    { availability: "unknown" },
    { availability: undefined, transparency: "unknown" },
    { status: "unknown" },
  ]) {
    const page = outputs.list_events.parse({
      events: [raw, { ...raw, ...change }],
      accessRole: "owner",
    });
    expect(calendarBusyIntervals(page)).toEqual({
      complete: false,
      intervals: [{ start, end, all_day: false }],
    });
  }
});

test("calendar coverage checks nonblocking rows against the requested window", () => {
  for (const change of [
    { availability: "AVAILABILITY_FREE" },
    { availability: undefined, transparency: "transparent" },
    { status: "cancelled" },
  ]) {
    const event = { ...raw, ...change };
    const busy = (row: unknown) =>
      calendarBusyIntervals(outputs.list_events.parse({ accessRole: "owner", events: [row] }), {
        start,
        end,
      });
    expect(busy(event)).toEqual({ complete: true, intervals: [] });
    expect(
      busy({ ...event, start: { dateTime: end }, end: { dateTime: "2026-07-12T12:00:00+03:00" } }),
      `CALENDAR_DISJOINT_${change.status ?? change.availability ?? change.transparency}`,
    ).toEqual({ complete: false, intervals: [] });
    expect(busy({ ...event, start: undefined })).toEqual({ complete: false, intervals: [] });
  }
});

test("calendar busy intervals require an occurrence, even at the series start", () => {
  const series = { ...raw, recurrence: ["RRULE:FREQ=DAILY", "EXDATE:20260712T070000Z"] };
  const occurrence = { ...raw, id: "loom", recurringEventId: "weaving" };
  const busy = (events: unknown[]) =>
    calendarBusyIntervals(outputs.list_events.parse({ accessRole: "owner", events }));
  const intervals = [{ start, end, all_day: false }];
  expect(busy([series])).toEqual({ complete: false, intervals: [] });
  expect(busy([occurrence])).toEqual({ complete: true, intervals });
  expect(busy([series, occurrence])).toEqual({ complete: false, intervals });
});

test("calendar free series cannot establish availability without the occurrences", () => {
  const page = outputs.list_events.parse({
    accessRole: "owner",
    events: [{ ...raw, availability: "AVAILABILITY_FREE", recurrence: ["RRULE:FREQ=DAILY"] }],
  });
  expect(calendarBusyIntervals(page)).toEqual({ complete: false, intervals: [] });
});

test("calendar resulting guests must be bare, unique and within the tool limit", () => {
  const policy = resolveGooglePolicy({
    enabled: true,
    account: "odysseus@example.com",
    services: ["calendar"],
    calendar: { invite: ["*@example.com"] },
  });
  const input = { action: "update", calendar: "primary", event, scope: "instance", title: "Raft" };
  for (const attendees of [
    ["Telemachus <" + guest + ">"],
    ["<" + guest + ">"],
    [guest, "telemachus@EXAMPLE.COM"],
    Array.from({ length: 51 }, (_, index) => "crew" + index + "@example.com"),
  ]) {
    expect(
      decideGoogleCall(
        policy,
        { operation: "calendar.event.update", input, facts: { calendar: { ...facts, attendees } } },
        principal,
      ),
    ).toMatchObject({ outcome: "refused", cause: "invitee_not_allowed" });
  }
});

test("calendar conference evidence includes all documented entry points without access codes", () => {
  for (const conferenceData of [
    { sipEntryPoint: { uri: "sip:raft@example.com" } },
    { phoneEntryPoints: [{ phoneNumber: "raft" }] },
    { moreDetailsEntryPoint: { uri: "https://example.com/raft" } },
  ]) {
    const record = outputs.get_event.parse({ ...raw, conferenceData });
    expect(record.conferenceData).toEqual(conferenceData);
    expect(structuredCalendarEvent(record, "primary", event, guest)).not.toHaveProperty(
      "conferenceData",
    );
  }
  expect(
    outputs.get_event.parse({
      ...raw,
      conferenceData: {
        sipEntryPoint: { uri: "sip:raft@example.com", codes: [{ value: "raft" }] },
      },
    }).conferenceData,
  ).toEqual({ sipEntryPoint: { uri: "sip:raft@example.com" } });
});

const emptyListPage = {
  accessRole: "owner",
  timeZone: "Europe/Athens",
  updated: "2026-07-12T07:00:00Z",
  summary: "Ithaca",
  defaultReminders: [{ method: "popup", minutes: 10 }],
};

test("only a terminal, readable Calendar list page can omit its events", () => {
  const { accessRole, timeZone, updated } = emptyListPage;
  expect(outputs.list_events.safeParse(emptyListPage).success, "CALENDAR_EMPTY_LIST").toBe(true);
  expect(outputs.search_events.safeParse(emptyListPage).success).toBe(false);
  for (const page of [
    { timeZone, updated },
    { accessRole, updated },
    { accessRole, timeZone },
    { ...emptyListPage, timeZone: "No/Such_Zone" },
    { ...emptyListPage, updated: "yesterday" },
    { ...emptyListPage, accessRole: "unknown" },
    { ...emptyListPage, accessRole: "none" },
    { ...emptyListPage, nextPageToken: "more" },
    { ...emptyListPage, events: null },
    { ...emptyListPage, events: [null] },
    { ...emptyListPage, items: [raw] },
  ])
    expect(outputs.list_events.safeParse(page).success, "CALENDAR_AMBIGUOUS_PAGE").toBe(false);
  expect(outputs.list_events.parse({ events: [], nextPageToken: "more" })).toEqual({
    events: [],
    nextPageToken: "more",
  });
});

test("shared Calendar reads return an empty agenda and complete busy coverage without calendar text", async () => {
  const empty = { data: emptyListPage };
  const fake = fakeMcp({
    tools: calendarCatalog(),
    steps: { list_events: [empty, empty, { data: { ...emptyListPage, events: [raw] } }] },
  });
  try {
    const client = createGoogleMcpClient({
      account: "ithaca",
      server: "calendar",
      fetch: fake.fetch,
      accessToken: () => "loom",
      onInvalidToken: () => true,
    });
    const ctx = {
      client,
      account: guest,
      lookup: () => null,
      mint: () => event,
      refresh: () => {},
      calendar: (handle: string) => handle,
      chars: (value: unknown) => JSON.stringify(value).length,
      cursor: () => null,
    };
    const agenda = () => executeCalendarRead({ target: "events", start, end }, ctx);
    expect(await agenda(), "CALENDAR_EMPTY_AGENDA").toEqual({
      kind: "events",
      view: "structured",
      events: [],
      next_cursor: null,
    });
    expect(
      await executeCalendarRead({ target: "freebusy", calendars: ["primary"], start, end }, ctx),
    ).toEqual({
      kind: "busy",
      view: "structured",
      groups: [{ calendar: "primary", label: "Primary calendar", intervals: [], complete: true }],
    });
    expect(await agenda()).toMatchObject({ kind: "events", events: [{ event }] });
    expect(fake.calls).toEqual(["list_events", "list_events", "list_events"]);
  } finally {
    await fake.stop();
  }
});

test("calendar read codecs reject inconsistent event intervals on every path", () => {
  for (const [from, to] of [
    [raw.end, raw.start],
    [raw.start, raw.start],
    [raw.start, { date: "2026-07-13" }],
    [{ date: "2026-07-12" }, raw.end],
    [{ date: "2026-07-13" }, { date: "2026-07-12" }],
  ]) {
    const invalid = { ...raw, start: from, end: to };
    expect(outputs.get_event.safeParse(invalid).success).toBe(false);
    for (const codec of [outputs.list_events, outputs.search_events]) {
      expect(codec.safeParse({ events: [invalid] }).success).toBe(false);
    }
  }
  expect(outputs.get_event.safeParse({ id: "raft", status: "cancelled" }).success).toBe(true);
});

test("calendar reads refuse malformed resolved invitation policy", () => {
  const block = resolveGooglePolicy({
    enabled: true,
    account: "odysseus@example.com",
    services: ["calendar"],
  });
  const call = {
    operation: "calendar.events.list",
    input: { target: "events", calendar: "primary", start, end },
  };
  expect(decideGoogleCall(block, call, principal).outcome).toBe("admitted");
  for (const calendar of [
    undefined,
    null,
    {},
    { invite: 3 },
    { invite: [false] },
    { invite: ["*"] },
  ]) {
    expect(decideGoogleCall({ ...block, calendar } as never, call, principal)).toMatchObject({
      outcome: "refused",
      cause: "policy_invalid",
    });
  }
});

test("Calendar write confirmations discard only recognized result metadata", async () => {
  const request = prompt(["ALLOW_ONCE", "DENY_ONCE"], ["Once", "Decline"]);
  const params = request.inputRequests.approval_choice.params;
  params.requestedSchema.properties.approval_choice.title = "Allow create_event?";
  const server = "io.modelcontextprotocol/serverInfo";
  const info = { name: "Ithaca", version: "1" };
  const hints = {
    title: "Loom metadata",
    isConfirmation: true,
    icons: [{ src: "https://example.com/loom.png", sizes: ["48x48"] }],
    [server]: info,
  };
  const unsupported = [
    null,
    [],
    { isConfirmation: false },
    { title: "Loom", arguments: { summary: "Sail" } },
    { "google.com/error": { code: 400 } },
    { [server]: { ...info, instructions: "Sail" } },
    { icons: [{ src: "loom", arguments: {} }] },
  ];
  const refused = [
    ...unsupported.map((_meta) => ({ ...request, _meta })),
    { ...request, _meta: hints, arguments: { summary: "Sail" } },
    {
      ...request,
      _meta: hints,
      inputRequests: {
        approval_choice: { method: "elicitation/create", params: { ...params, _meta: hints } },
      },
    },
  ];
  const confirmed = [{}, hints];
  const fake = fakeMcp({
    tools: calendarCatalog(),
    steps: {
      create_event: [
        ...refused.map((result) => ({ result })),
        ...confirmed.flatMap((_meta) => [
          { result: { ...request, _meta } },
          { data: { id: "raft" } },
        ]),
      ],
      get_event: [{ result: { ...request, _meta: hints } }],
    },
  });
  try {
    const client = createGoogleMcpClient({
      account: "ithaca",
      server: "calendar",
      fetch: fake.fetch,
      accessToken: () => "loom",
      onInvalidToken: () => true,
      approve: async () => "ALLOW_ONCE",
    });
    const createEvent = () =>
      client.write(
        "create_event",
        {
          summary: create.title,
          startTime: start,
          endTime: end,
          allDay: false,
          addGoogleMeetUrl: false,
          notificationLevel: "NONE",
        },
        new AbortController().signal,
        {
          admit: () => null,
          confirm: () => null,
          answer: () => null,
          unsent: () => {},
          unanswered: () => {},
        },
      );
    for (const result of refused)
      expect(await createEvent(), JSON.stringify(result._meta)).toMatchObject({
        ok: false,
        dispatched: false,
        error: { reason: "confirmation_unreadable" },
      });
    expect(fake.requests.filter((r) => r.params.name === "create_event")).toHaveLength(
      refused.length,
    );
    for (const _meta of confirmed)
      expect(
        await createEvent(),
        "CALENDAR_RESULT_METADATA " + JSON.stringify(_meta),
      ).toMatchObject({ ok: true });
    const calls = fake.requests
      .filter((r) => r.params.name === "create_event")
      .slice(refused.length);
    expect(calls).toHaveLength(4);
    for (const index of [0, 2]) {
      expect(calls[index + 1]!.params).toEqual({
        ...calls[index]!.params,
        requestState: request.requestState,
        inputResponses: {
          approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
        },
      });
    }
    expect(await client.execute("calendar.events.get", { eventId: "raft" })).toMatchObject({
      ok: false,
      error: { code: "approval_denied" },
    });
    expect(fake.requests.filter((r) => r.params.name === "get_event")).toHaveLength(1);
  } finally {
    await fake.stop();
  }
});

test("calendar MCP writes pin the service, explicit notification level, complete snapshot and single dispatch", async () => {
  const raw = { id: "raft", organizer: { email: guest, id: "one" }, summary: "Inspect the raft" };
  const fake = fakeMcp({
    tools: calendarCatalog(),
    steps: {
      create_event: [
        { data: raw },
        {
          rawStructuredContent: String.raw`{"id":"raft","organizer":{"id":"other","\u0069d":"one"}}`,
        },
        { result: { ...prompt(), isError: true } },
        { result: { ...prompt(), content: [{ type: "text", text: "Saved" }] } },
      ],
      get_event: [{ data: { ...raw, organizer: { email: guest, id: "two" } } }],
      update_event: [{ data: {} }],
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
    const args = {
      summary: raw.summary,
      startTime: start,
      endTime: end,
      allDay: false,
      addGoogleMeetUrl: false,
      notificationLevel: "NONE",
    } as const;
    const signal = new AbortController().signal;
    const hooks = {
      admit: () => null,
      confirm: () => null,
      answer: () => null,
      unsent: () => {},
      unanswered: () => {},
    };
    expect(await gmail.write("create_event", args, signal, hooks)).toMatchObject({
      ok: false,
      dispatched: false,
    });
    expect(
      await client.write(
        "create_event",
        { ...args, notificationLevel: undefined } as never,
        signal,
        hooks,
      ),
    ).toMatchObject({ ok: false, dispatched: false });
    expect(
      await client.write(
        "update_event",
        { ...args, eventId: "raft", addedAttendees: [{}] } as never,
        signal,
        hooks,
      ),
    ).toMatchObject({ ok: false, dispatched: false });
    expect(fake.requests).toHaveLength(0);
    const answer = await client.write("create_event", args, signal, hooks);
    expect(answer.ok, "CALENDAR_WRITE_CODEC").toBe(true);
    const reread = await client.execute("calendar.events.get", { eventId: "raft" });
    if (!answer.ok || !reread.ok) throw Error("missing snapshot");
    expect(answer.value.snapshot).not.toEqual(reread.value.snapshot);
    expect(
      await client.write(
        "update_event",
        { summary: "Repair", eventId: "raft", addGoogleMeetUrl: false, notificationLevel: "NONE" },
        signal,
        hooks,
      ),
    ).toMatchObject({ ok: false, dispatched: true, error: { code: "outcome_unknown" } });
    expect(
      await client.write("create_event", args, signal, hooks),
      "CALENDAR_AMBIGUOUS_REPLY",
    ).toMatchObject({
      ok: false,
      dispatched: true,
      error: { code: "outcome_unknown", reason: "invalid_json" },
    });
    for (const field of ["isError", "content"])
      expect(
        await client.write("create_event", args, signal, hooks),
        "CALENDAR_MIXED_CONFIRMATION " + field,
      ).toMatchObject({
        ok: false,
        dispatched: true,
        error: { code: "outcome_unknown", reason: "confirmation_unreadable" },
      });
    expect(fake.calls).toEqual([
      "create_event",
      "get_event",
      "update_event",
      "create_event",
      "create_event",
      "create_event",
    ]);
  } finally {
    await fake.stop();
  }
});

test("calendar never admits an irreversible create from standing or session approval", () => {
  const operation = "calendar.event.create";
  const policy = resolveGooglePolicy({
    enabled: true,
    account: "odysseus@example.com",
    services: ["calendar"],
    operations: { [operation]: "allow" },
  });
  const approval = { operation, entity: "action" } as const;
  for (const tainted of [false, true])
    for (const extra of [
      { remembered_approvals: [approval] },
      { session_allowances: [{ ...approval, remaining_items: 10 }] },
    ]) {
      const facts = { ...principal, ...extra, tainted, items: 1 };
      expect(decideGoogleCall(policy, { operation, input: create }, facts)).toMatchObject({
        outcome: "needs_card",
        effect: "irreversible",
      });
      expect(
        decideGoogleCall(policy, { operation, input: create }, { ...facts, card_available: false })
          .outcome,
      ).toBe("refused");
    }
});
test("calendar write codecs require matching inclusive start and exclusive end shapes", () => {
  const args = {
    summary: create.title,
    addGoogleMeetUrl: false,
    notificationLevel: "NONE",
    allDay: true,
    startTime: "2026-07-12",
    endTime: "2026-07-13",
  };
  const codec = inputFor("create_event");
  expect(codec.safeParse(args).success).toBe(true);
  for (const patch of [
    { allDay: false },
    { endTime: args.startTime },
    { endTime: end },
    { startTime: "2026-07-12T08:00Z", endTime: end, allDay: false },
    { notificationLevel: "NOTIFICATION_LEVEL_UNSPECIFIED" },
    { attendees: [{ email: guest, optionalAttendee: true }] },
    { attendeeEmails: [guest] },
  ]) {
    expect(codec.safeParse({ ...args, ...patch }).success).toBe(false);
  }
});

test("calendar event snapshots preserve every top-level key through the MCP envelope", async () => {
  const fake = fakeMcp({
    tools: calendarCatalog(),
    steps: {
      get_event: [
        { rawStructuredContent: '{"id":"raft","__proto__":{"revision":"one"}}' },
        { rawStructuredContent: '{"id":"raft","__proto__":{"revision":"two"}}' },
      ],
    },
  });
  try {
    const client = createGoogleMcpClient({
      account: "ithaca",
      server: "calendar",
      fetch: fake.fetch,
      accessToken: () => "loom",
      onInvalidToken: () => true,
    });
    const read = async () => {
      const result = await client.execute("calendar.events.get", { eventId: "raft" });
      if (!result.ok) throw Error(result.error.code);
      return result.value.snapshot;
    };
    expect(await read(), "CALENDAR_ALL_KEYS").not.toEqual(await read());
  } finally {
    await fake.stop();
  }
});
test("calendar event snapshots refuse numbers that lose precision", async () => {
  const numbers = ["9007199254740993", "9007199254740992", "1.0000000000000001", "1e-500", "1e500"];
  const fake = fakeMcp({
    tools: calendarCatalog(),
    steps: {
      get_event: [
        ...numbers.map((n) => ({
          rawStructuredContent: '{"id":"raft","extra":[{"revision":' + n + "}]}",
        })),
        {
          rawStructuredContent:
            '{"id":"raft","revision":123,"literal":"9007199254740993","values":[0.2500,5e-1]}',
        },
      ],
    },
  });
  try {
    const client = createGoogleMcpClient({
      account: "ithaca",
      server: "calendar",
      fetch: fake.fetch,
      accessToken: () => "loom",
      onInvalidToken: () => true,
    });
    const read = () => client.execute("calendar.events.get", { eventId: "raft" });
    for (const n of numbers)
      expect(await read(), "CALENDAR_EXACT_NUMBER " + n).toMatchObject({
        ok: false,
        error: { reason: "invalid_json" },
      });
    expect(await read()).toMatchObject({ ok: true });
  } finally {
    await fake.stop();
  }
});

test("calendar creates and edits require explicit Meet suppression and compatible catalog support", () => {
  for (const name of ["create_event", "update_event"] as const) {
    const input =
      name === "create_event"
        ? { startTime: "2026-07-12", endTime: "2026-07-13", allDay: true }
        : { eventId: "raft" };
    const args = { ...input, summary: create.title, notificationLevel: "NONE" };
    const codec = inputFor(name);
    expect(codec.safeParse(args).success, "CALENDAR_MEET_MISSING").toBe(false);
    expect(codec.safeParse({ ...args, addGoogleMeetUrl: true }).success).toBe(false);
    expect(codec.safeParse({ ...args, addGoogleMeetUrl: false }).success).toBe(true);
    expect(
      codec.safeParse({ ...args, addGoogleMeetUrl: false, googleMeetUrl: "https://example.com" })
        .success,
    ).toBe(false);

    for (const field of [undefined, { type: "string" }, { type: "boolean", enum: [true] }]) {
      const tools = calendarCatalog();
      const schema = tools.find((t) => t.name === name)!.inputSchema;
      const properties = { ...schema.properties, addGoogleMeetUrl: field };
      const catalog = readCatalog(
        "calendar",
        tools.map((t) => (t.name === name ? { name, inputSchema: { ...schema, properties } } : t)),
      );
      expect(catalogMissing("calendar", catalog), "CALENDAR_MEET_CATALOG").toEqual([name]);
    }
  }
});

test("calendar invitation catalog accepts only a compatible email object inline or in a local definition", () => {
  const valid = { type: "object", properties: { email: { type: "string" } }, required: ["email"] };
  const ref = { $ref: "#/$defs/Attendee" };
  for (const name of ["create_event", "update_event"] as const) {
    const schema = calendarCatalog().find((t) => t.name === name)!.inputSchema;
    const field = name === "create_event" ? "attendees" : "addedAttendees";
    function supports(items: unknown, definition: unknown = valid) {
      const properties = { ...schema.properties, [field]: { type: "array", items } };
      return readCatalog("calendar", [
        { name, inputSchema: { ...schema, properties, $defs: { Attendee: definition } } },
      ]).has(name);
    }
    expect(supports(valid)).toBe(true);
    expect(supports(ref)).toBe(true);
    for (const invalid of [
      { ...valid, required: null },
      { ...valid, required: ["email", "resource"] },
      { ...valid, properties: { email: { type: "number" } } },
      { ...valid, properties: { email: { type: "string", "x-mcp-header": "Guest" } } },
      { ...valid, "x-mcp-header": "Guest" },
      { ...valid, oneOf: [] },
      { $ref: "https://example.com/Attendee" },
      { $ref: "#/$defs/Missing" },
      { ...ref, required: ["guest"] },
    ]) {
      expect(supports(invalid), "CALENDAR_INVITEE_SCHEMA").toBe(false);
      expect(supports(ref, invalid), "CALENDAR_INVITEE_DEFINITION").toBe(false);
    }
    expect(supports(ref, ref)).toBe(false);
  }
});

test("Calendar reads keep target-specific arguments and enforce page, query and free/busy limits", () => {
  const page = { limit: 25, cursor: "gc_AAAAAAAAAAAAAAAAAAAAAA", view: "content" } as const;
  const calendar = "cal_AAAAAAAAAAAAAAAAAAAAAA";
  const range = { target: "freebusy", start, end, view: "structured" } as const;
  const attendees = Array.from({ length: 50 }, (_, i) => `crew${i}@example.com`);
  const calendars = Array.from(
    { length: 25 },
    (_, i) => `cal_AAAAAAAAAAAAAAAAAAAA${String(i).padStart(2, "0")}`,
  );
  const query = "λ".repeat(5120);
  for (const [operation, input] of [
    ["calendar.calendars.list", { target: "calendars", ...page }],
    ["calendar.events.list", { target: "events", calendar, start, end, ...page, limit: 1 }],
    ["calendar.events.search", { target: "search", query, ...page }],
    ["calendar.events.get", { target: "event", calendar, event, view: "content" }],
    ["calendar.freebusy", { ...range, calendars }],
    ["calendar.freebusy", { ...range, attendees, duration_minutes: 1440 }],
    ["calendar.freebusy", { ...range, attendees: attendees.slice(0, 1), duration_minutes: 1 }],
  ] as const) {
    expect(parseGoogleToolCall(read, structuredClone(input)), operation).toEqual({
      ok: true,
      call: { tool: read, operation, input },
    });
  }
  for (const input of [
    { target: "calendars", limit: 0 },
    { target: "calendars", limit: 26 },
    { target: "calendars", limit: 1.5 },
    { target: "calendars", cursor: "raw" },
    { target: "calendars", calendar },
    { target: "events", calendar, start },
    { target: "events", start, end },
    { target: "search", query: " " },
    { target: "search", query: query + "a" },
    { target: "event", calendar, event, limit: 1 },
    { ...range, calendars: [] },
    { ...range, calendars: [...calendars, "primary"] },
    { ...range, calendars, duration_minutes: 1 },
    { ...range, attendees: [] },
    { ...range, attendees: [...attendees, guest] },
    { ...range, attendees: [guest], duration_minutes: 0 },
    { ...range, attendees: [guest], duration_minutes: 1441 },
  ]) {
    expect(parseGoogleToolCall(read, input)).toMatchObject({
      ok: false,
      error: { code: "invalid_input", reason: "schema" },
    });
  }
});

test("Calendar writes preserve explicit changes, recurrence and notification choices at their limits", () => {
  const existing = { calendar: "primary", event, scope: "series" } as const;
  const noGuests: string[] = [];
  const update = { ...existing, action: "update", notification: "none" } as const;
  const reply = {
    ...existing,
    response: "tentative",
    notification: "external_only",
    comment: "a".repeat(1024),
  } as const;
  const respond = "brain_google_calendar_respond";
  const full = {
    ...create,
    title: "a".repeat(1024),
    description: "a".repeat(24000),
    location: "b".repeat(1024),
    visibility: "private",
    notification: "all",
    action: "create",
  } as const;
  for (const [operation, input] of [
    ["calendar.event.create", full],
    ["calendar.event.update", { ...update, attendees: noGuests }],
    ["calendar.event.update", { ...update, description: "" }],
    ["calendar.event.update", { ...update, location: "" }],
    ["calendar.event.update", { ...update, visibility: "default" }],
    ["calendar.event.update", { ...update, start, end }],
    ["calendar.event.delete", { ...existing, scope: "following", action: "delete" }],
  ] as const) {
    expect(parseGoogleToolCall(write, structuredClone(input)), operation).toEqual({
      ok: true,
      call: { tool: write, operation, input },
    });
  }
  expect(parseGoogleToolCall(respond, structuredClone(reply))).toEqual({
    ok: true,
    call: { tool: respond, operation: "calendar.event.respond", input: reply },
  });
  for (const input of [
    { ...full, title: full.title + "a" },
    { ...full, description: full.description + "a" },
    { ...full, location: full.location + "a" },
    { ...create, title: " " },
    { ...create, title: undefined },
    { ...create, event },
    { ...create, scope: "instance" },
    { ...create, notification: "default" },
    { ...create, visibility: "friends" },
    update,
    { ...update, start },
    { ...update, end },
    { ...update, title: "Raft", event: undefined },
  ])
    expect(parseGoogleToolCall(write, input)).toMatchObject({
      ok: false,
      error: { reason: "schema" },
    });
  for (const input of [
    { ...reply, comment: reply.comment + "a" },
    { ...reply, response: "needsAction" },
    { ...reply, event: undefined },
  ])
    expect(parseGoogleToolCall(respond, input)).toMatchObject({
      ok: false,
      error: { reason: "schema" },
    });
});

test("Calendar day boundaries follow local midnight across offset changes and year rollover", () => {
  for (const [now, zone, date, tomorrow, from, to] of [
    [
      "2026-03-29T12:00:00Z",
      "Europe/Athens",
      "2026-03-29",
      "2026-03-30",
      "2026-03-28T22:00:00Z",
      "2026-03-29T21:00:00Z",
    ],
    [
      "2026-10-25T12:00:00Z",
      "Europe/Athens",
      "2026-10-25",
      "2026-10-26",
      "2026-10-24T21:00:00Z",
      "2026-10-25T22:00:00Z",
    ],
    [
      "2026-12-31T18:15:00Z",
      "Asia/Kathmandu",
      "2027-01-01",
      "2027-01-02",
      "2026-12-31T18:15:00Z",
      "2027-01-01T18:15:00Z",
    ],
    [
      "2026-07-12T02:00:00Z",
      "America/St_Johns",
      "2026-07-11",
      "2026-07-12",
      "2026-07-11T02:30:00Z",
      "2026-07-12T02:30:00Z",
    ],
    // In Santiago the clock jumps from 23:59 to 01:00, skipping midnight.
    [
      "2024-09-08T12:00:00Z",
      "America/Santiago",
      "2024-09-08",
      "2024-09-09",
      "2024-09-08T04:00:00Z",
      "2024-09-09T03:00:00Z",
    ],
  ] as const)
    expect(calendarDay(Date.parse(now), zone), zone).toEqual({
      date,
      tomorrow,
      start: from,
      end: to,
    });
});

test("Calendar comparisons preserve nanoseconds and distinguish dates from instants", () => {
  const instant = "2026-07-12T07:00:00.1Z";
  const same = "2026-07-12T10:00:00.100000000+03:00";
  const later = "2026-07-12T10:00:00.100000001+03:00";
  expect(sameCalendarTime(instant, same)).toBe(true);
  expect(sameCalendarTime(instant, later)).toBe(false);
  expect(sameCalendarTime("2026-07-12", "2026-07-12")).toBe(true);
  expect(sameCalendarTime("2026-07-12", "2026-07-12T00:00:00Z")).toBe(false);
  expect(sameCalendarTime("2026-07-12T00:00:00Z", "2026-07-12")).toBe(false);
  expect(sameCalendarTime(start, "2026-07-12T07:00:00.0000000000Z")).toBe(false);
  expect(calendarRange(instant, later)).toBe(true);
  expect(calendarRange(instant, same)).toBe(false);
  expect(calendarRange(later, instant)).toBe(false);
});

test("Calendar busy coverage distinguishes read access, availability and touching intervals", () => {
  const row = outputs.get_event.parse(raw);
  const intervals = [{ start, end, all_day: false }];
  for (const accessRole of [
    "reader",
    "writerWithoutPrivateAccess",
    "writer",
    "owner",
    "freeBusyReader",
    "none",
    undefined,
  ]) {
    const page = { events: [row], accessRole };
    expect(calendarBusyIntervals(page), accessRole).toEqual({
      intervals,
      complete: accessRole !== undefined && accessRole !== "none",
    });
    expect(readableEventPage(page)).toBe(accessRole !== "freeBusyReader" && accessRole !== "none");
  }
  expect(readableEventPage({ events: [] })).toBe(false);
  for (const [availability, transparency] of [
    ["AVAILABILITY_UNSPECIFIED", "transparent"],
    ["AVAILABILITY_BUSY", "transparent"],
    [undefined, "opaque"],
    [undefined, undefined],
  ] as const) {
    expect(
      calendarBusyIntervals({
        events: [{ ...row, availability, transparency }],
        accessRole: "reader",
      }),
    ).toEqual({ intervals, complete: true });
  }
  const boundary = "2026-07-12T07:00:00Z";
  const before = "2026-07-12T06:00:00Z";
  const page = { events: [row], accessRole: "owner" };
  expect(calendarBusyIntervals(page, { start: before, end: boundary })).toEqual({
    intervals: [],
    complete: false,
  });
  expect(calendarBusyIntervals(page, { start: end, end: "2026-07-12T09:00:00Z" })).toEqual({
    intervals: [],
    complete: false,
  });
  expect(
    calendarBusyIntervals(page, { start: before, end: "2026-07-12T07:00:00.000000001Z" }),
  ).toEqual({ intervals, complete: true });
});

test("Calendar event projection distinguishes missing fields, empty guests and recurring copies", () => {
  const minimal = {
    calendar: "primary",
    event,
    status: null,
    availability: "busy",
    organizer: false,
    response: null,
    attendee_count: null,
    recurring: false,
  } as const;
  const project = (fields: Record<string, unknown>) =>
    structuredCalendarEvent(
      outputs.get_event.parse({ id: "raft", ...fields }),
      "primary",
      event,
      guest,
    );
  expect(project({})).toEqual(minimal);
  expect(project({ availability: "AVAILABILITY_FREE", transparency: "opaque" })).toEqual({
    ...minimal,
    availability: "free",
  });
  expect(
    project({
      status: "unknown",
      availability: "unknown",
      attendees: [],
      recurringEventId: "series",
    }),
  ).toEqual({
    ...minimal,
    availability: null,
    attendee_count: 0,
    recurring: true,
  });
  expect(
    project({
      start: { date: "2026-07-12" },
      end: { date: "2026-07-13" },
      status: "tentative",
      transparency: "transparent",
      recurrence: ["RRULE:FREQ=DAILY"],
      organizer: { email: guest },
      attendees: [
        { email: "odysseus@example.com", self: true, responseStatus: "declined" },
        { email: guest, responseStatus: "needsAction" },
      ],
    }),
  ).toEqual({
    ...minimal,
    start: "2026-07-12",
    end: "2026-07-13",
    all_day: true,
    recurring: true,
    status: "tentative",
    availability: "free",
    organizer: true,
    response: "needsAction",
    attendee_count: 2,
  });
});

const secondary = "cal_BBBBBBBBBBBBBBBBBBBBBB";
const cursor = "gc_CCCCCCCCCCCCCCCCCCCCCC";
const sharedId = "ithaca@example.com";
// These cases test the read projection. Feed the real client JSON-RPC
// responses in memory. The transport tests above own loopback coverage.
function calendarReader(tool: string, pages: unknown[]) {
  const requests: unknown[] = [];
  const refreshed: string[][] = [];
  const ctx: Parameters<typeof executeCalendarRead>[1] = {
    client: createGoogleMcpClient({
      account: guest,
      server: "calendar",
      fetch: async (_url, init) => {
        const { id, method, params } = JSON.parse(String(init.body));
        if (method === "tools/list")
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: { tools: calendarCatalog().filter((entry) => entry.name === tool) },
          });
        requests.push([params.name, params.arguments]);
        if (method !== "tools/call" || params.name !== tool || !pages.length)
          throw Error("Unexpected Calendar request");
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { structuredContent: pages.shift(), content: [] },
        });
      },
      accessToken: () => "loom",
      onInvalidToken: () => true,
    }),
    account: guest,
    lookup: (handle) =>
      handle === secondary
        ? { calendarId: sharedId, eventId: null }
        : handle === event
          ? { calendarId: sharedId, eventId: "raft" }
          : null,
    mint: (id, row) => {
      if (row) {
        expect([id, row.id]).toEqual(["primary", "raft"]);
        return event;
      }
      expect(id).toBe(sharedId);
      return secondary;
    },
    refresh: (handle, id, row) => {
      refreshed.push([handle, id, row.id]);
    },
    calendar: (handle) => handle,
    chars: (value) => JSON.stringify(value).length,
    cursor: (token) => (token === "more" ? cursor : null),
  };
  return { ctx, refreshed, requests };
}

test("Calendar list translates primary and shared IDs and fits text without splitting a surrogate pair", async () => {
  const text = "a".repeat(1023);
  const description = "b".repeat(24000);
  const calendar = {
    id: sharedId,
    summary: text + "\u{1f6a2}",
    description,
    timeZone: "Europe/Athens",
  };
  const calendars = [{ id: guest }, calendar];
  const ids = [{ id: guest }, { id: sharedId }];
  const reader = calendarReader("list_calendars", [
    { calendars, nextPageToken: "more" },
    { calendars: [calendar, { ...calendar, id: "primary" }] },
    { calendars: ids, nextPageToken: "unknown" },
    { calendars: ids },
  ]);
  const input = { target: "calendars", view: "content", limit: 2 } as const;
  expect(await executeCalendarRead(input, { ...reader.ctx, pageToken: "previous" })).toEqual({
    kind: "calendars",
    view: "content",
    next_cursor: cursor,
    calendars: [
      {
        calendar: "primary",
        untrusted: { title: null, description: null, time_zone: null, truncated: false },
      },
      {
        calendar: secondary,
        untrusted: { title: text, description, time_zone: "Europe/Athens", truncated: true },
      },
    ],
  });
  expect(reader.requests).toEqual([["list_calendars", { pageSize: 2, pageToken: "previous" }]]);
  const untrusted = {
    title: "a".repeat(512),
    description: "b".repeat(12000),
    time_zone: "Europe/Athens",
    truncated: true,
  };
  expect(await executeCalendarRead(input, reader.ctx)).toEqual({
    kind: "calendars",
    view: "content",
    next_cursor: null,
    calendars: [
      { calendar: secondary, untrusted },
      { calendar: "primary", untrusted },
    ],
  });
  for (const limit of [2, 1])
    expect(await executeCalendarRead({ target: "calendars", limit }, reader.ctx)).toMatchObject({
      code: "too_large",
      reason: "result_too_large",
    });
});

test("Calendar search keeps the query and cursor, and maps event content to the matching handle", async () => {
  const organizer = { displayName: "Penelope", email: "penelope@example.com" };
  const item = { ...raw, description: "Check the sails", location: "Ithaca", organizer };
  const page = { events: [item], nextPageToken: "more" };
  const reader = calendarReader("search_events", [page, page, { events: [item, item] }]);
  const input = { target: "search", query: "raft", limit: 1 } as const;
  expect(
    await executeCalendarRead(
      { ...input, view: "content" },
      { ...reader.ctx, pageToken: "previous" },
    ),
  ).toEqual({
    kind: "event_search",
    view: "content",
    next_cursor: cursor,
    events: [
      {
        calendar: "primary",
        event,
        start,
        end,
        all_day: false,
        recurring: false,
        availability: "busy",
        organizer: false,
        status: "confirmed",
        response: "tentative",
        attendee_count: 1,
        untrusted: {
          title: "Raft inspection",
          description: "Check the sails",
          location: "Ithaca",
          organizer: { name: "Penelope", email: organizer.email },
          attendees: [{ email: guest, name: null }],
          truncated: false,
        },
      },
    ],
  });
  expect(reader.requests).toEqual([
    ["search_events", { query: "raft", pageToken: "previous", pageSize: 1 }],
  ]);
  for (const ctx of [{ ...reader.ctx, cursor: () => null }, reader.ctx])
    expect(await executeCalendarRead(input, ctx)).toMatchObject({
      code: "too_large",
      reason: "result_too_large",
    });
});

test("Calendar get binds the event to its calendar and refreshes only the matching snapshot", async () => {
  const reader = calendarReader("get_event", [{ ...raw, id: "mast" }, raw]);
  const input = { target: "event", calendar: secondary, event } as const;
  for (const fields of [
    { calendar: "primary" },
    { event: secondary },
    { calendar: "cal_CCCCCCCCCCCCCCCCCCCCCC" },
  ]) {
    expect(await executeCalendarRead({ ...input, ...fields }, reader.ctx)).toMatchObject({
      code: "not_found",
      reason: null,
    });
  }
  expect(await executeCalendarRead(input, reader.ctx)).toMatchObject({
    code: "transport_incompatible",
    reason: "result_id",
  });
  const request = ["get_event", { calendarId: sharedId, eventId: "raft" }];
  expect(reader.requests).toEqual([request]);
  expect(reader.refreshed).toEqual([]);
  expect(await executeCalendarRead(input, reader.ctx)).toEqual({
    kind: "event",
    view: "structured",
    event: {
      calendar: secondary,
      event,
      start,
      end,
      all_day: false,
      recurring: false,
      availability: "busy",
      organizer: false,
      status: "confirmed",
      response: "tentative",
      attendee_count: 1,
    },
  });
  expect(reader.requests).toEqual([request, request]);
  expect(reader.refreshed).toEqual([[event, sharedId, "raft"]]);
});

test("Calendar suggestions validate even the hidden tail before limiting the page", async () => {
  const slot = { startTime: start, endTime: end };
  const full = Array.from({ length: 25 }, () => slot);
  const reader = calendarReader("suggest_time", [
    { timeSlots: full, omittedAttendees: [] },
    { timeSlots: [...full, slot], omittedAttendees: [guest] },
    ...[
      { startTime: "2026-07-12T09:00:00+03:00", endTime: start },
      { startTime: end, endTime: "2026-07-12T12:00:00+03:00" },
      { startTime: start, endTime: "2026-07-12T10:59:00+03:00" },
    ].map((last) => ({ timeSlots: [...full, last] })),
  ]);
  const input = {
    target: "freebusy" as const,
    attendees: [guest],
    start,
    end,
    duration_minutes: 60,
  };
  const run = () => executeCalendarRead(input, reader.ctx);
  const slots = full.map(() => ({ start, end, duration_minutes: 60 }));
  for (const truncated of [false, true])
    expect(await run()).toEqual({
      kind: "suggestions",
      view: "structured",
      slots,
      omitted_count: truncated ? 1 : 0,
      truncated,
    });
  const request = [
    "suggest_time",
    { attendeeEmails: [guest], startTime: start, endTime: end, durationMinutes: 60 },
  ];
  expect(reader.requests).toEqual([request, request]);
  for (let i = 0; i < 3; i++)
    expect(await run()).toMatchObject({
      code: "transport_incompatible",
      reason: "unexpected_shape",
    });
});
