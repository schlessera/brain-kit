import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { writeGoogleDisconnectIntent } from "@schlessera/brain-common/internal/google-token";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  calendarCatalog,
  fakeMcp,
  prompt,
  type Scenario,
} from "../../common/tests/support/google-mcp.ts";
import { googleCommandDeps } from "../src/cli/commands/google.ts";
import { googleReadScopes } from "../src/lib/google/oauth.ts";
import { cleanup, makeTempBrain } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";
import { indexFixture } from "./index-fixture";
import {
  fakeTokenFetch,
  googleFixture,
  googlePolicy,
  GOOGLE_TEST_RECORD,
} from "./support/google.ts";

const original = googleCommandDeps.create;
const scopes = googleReadScopes(["gmail", "calendar"]).filter((scope) => !scope.includes("gmail"));
const secondary = "penelope@example.com";
const primary = { id: GOOGLE_TEST_RECORD.account.email, timeZone: "Europe/Athens" };
const calendars = [primary, { id: secondary, summary: "The loom" }];
const start = "2026-07-12T08:00:00Z",
  end = "2026-07-12T09:00:00Z";
const range = ["--start", start, "--end", end];
const event = {
  id: "loom-private",
  summary: "Weave\u001b[31m",
  description: "The shroud",
  start: { dateTime: start },
  end: { dateTime: end },
};
let f: ReturnType<typeof googleFixture>, fake: ReturnType<typeof fakeMcp>, brain: string;
let approvals: string[], refreshes: number;
function install(scenario: Scenario, answer: string | null = null) {
  fake = fakeMcp({ tools: calendarCatalog(), ...scenario });
  googleCommandDeps.create = (root) =>
    f.service({
      root,
      fetch: fake.fetch,
      tokenFetch: async () => {
        refreshes++;
        return fakeTokenFetch();
      },
      terminal:
        answer === null
          ? null
          : {
              choose: async (req) => {
                approvals.push(req.tool);
                return answer;
              },
              answered: () => {
                throw new Error("unexpected auto-approval");
              },
            },
    });
}
beforeEach(async () => {
  approvals = [];
  refreshes = 0;
  brain = makeTempBrain();
  f = googleFixture();
  googlePolicy(brain, "", undefined, ["calendar"]);
  await f.token({ scopes });
});
afterEach(async () => {
  setSystemTime();
  googleCommandDeps.create = original;
  await fake?.stop();
  cleanup(brain);
  f.dispose();
});
async function cli(args: string[], code = 0) {
  const run = await runCliInProcess(brain, args);
  expect(run.code, run.stderr + run.stdout).toBe(code);
  return run.stdout;
}
async function calendar(args: string[], code = 0) {
  const raw = await cli(["google", "calendar", ...args, "--json"], code);
  expect(raw).not.toContain("loom-private");
  expect(raw).not.toContain(secondary);
  expect(raw).not.toContain("secret-page");
  expect(raw).not.toContain("Penelope waits");
  return JSON.parse(raw);
}
test("Calendar reads resolve secondary handles and cursors in new invocations, with no raw ids or structured text", async () => {
  install({
    steps: {
      list_calendars: [{ data: { calendars } }, { data: { calendars } }],
      list_events: [
        { data: { events: [event], nextPageToken: "secret-page" } },
        { data: { events: [], accessRole: "reader" } },
        { data: { events: [event] } },
      ],
    },
  });
  const list = await calendar(["calendars"]);
  expect(structuredClone(list)).toMatchObject({
    ok: true,
    operation: "calendar.calendars.list",
    data: {
      view: "structured",
      calendars: [{ calendar: "primary" }, { calendar: expect.any(String) }],
    },
  });
  expect(JSON.stringify(list)).not.toContain("loom");
  const handle = list.data.calendars[1].calendar;
  expect(handle).not.toMatch(/^cal_/);
  expect(
    (await calendar(["calendars", "--view", "content"])).data.calendars[1].untrusted.title,
  ).toBe("The loom");
  const args = ["events", "--calendar", handle, ...range];
  const page = await calendar(args);
  expect(structuredClone(page.data.events[0])).toMatchObject({
    calendar: handle,
    start,
    end,
    all_day: false,
    event: expect.any(String),
  });
  expect(JSON.stringify(page)).not.toMatch(/Weave|shroud/);
  const cursor = page.data.next_cursor;
  expect(cursor).toBeTruthy();
  expect((await calendar([...args, "--cursor", cursor])).data.events).toEqual([]);
  expect(fake.requests.at(-1)?.params.arguments).toMatchObject({
    calendarId: secondary,
    pageToken: "secret-page",
    startTime: start,
    endTime: end,
  });
  const content = await calendar([...args, "--view", "content"]);
  expect(content.data.events[0].untrusted).toMatchObject({
    title: event.summary,
    description: event.description,
  });
  const calls = fake.requests.length;
  for (const flags of [
    ["--calendar", "cal_0123456789012345678901"],
    ["--calendar", handle + "x"],
    ["--calendar", secondary],
    ["--cursor", cursor],
    ["--calendar", handle, "--cursor", cursor, "--view", "content"],
  ])
    expect((await calendar(["events", ...range, ...flags], 1)).ok).toBe(false);
  await f.token({ scopes, connectedAt: "2026-07-12T10:00:00Z" });
  expect((await calendar(args, 1)).ok).toBe(false);
  expect(fake.requests).toHaveLength(calls);
});

test("Calendar events refuse inaccessible pages instead of reporting an empty agenda", async () => {
  const denied = [
    { events: [], accessRole: "none" },
    { events: [], accessRole: "freeBusyReader" },
    { events: [], accessRole: "unknown" },
    { events: [] },
    { events: [event], accessRole: "none" },
  ];
  install({
    steps: {
      list_events: [
        ...denied.map((data) => ({ data })),
        { data: { events: [], accessRole: "reader" } },
      ],
    },
  });
  const args = ["events", ...range];
  for (const page of denied) {
    const view = page.events.length ? "content" : "structured";
    const result = await calendar([...args, "--view", view], 1);
    expect(result).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(result).not.toHaveProperty("data");
  }
  expect((await calendar(args)).data).toMatchObject({ events: [], next_cursor: null });
});

test("Calendar briefing keeps local text when Google reports no event access", async () => {
  install({
    steps: {
      list_calendars: [{ data: { calendars } }],
      list_events: [{ data: { events: [], accessRole: "none" } }],
    },
  });
  await indexFixture(brain);
  expect(await briefing()).toEqual({ text: (await cli(["briefing"])).slice(0, -1) });
  expect(fake.calls).toEqual(["list_calendars", "list_events"]);
});

test("Calendar suggestions must fit the requested window and minimum before release", async () => {
  const full = { startTime: start, endTime: end };
  const invalid = [
    { startTime: start, endTime: "2026-07-12T08:15:00Z" },
    { startTime: "2026-07-12T07:59:59.999999999Z", endTime: "2026-07-12T08:29:59.999999999Z" },
    { startTime: "2026-07-12T08:30:00.000000001Z", endTime: "2026-07-12T09:00:00.000000001Z" },
  ];
  install({
    steps: {
      suggest_time: [
        ...invalid.map((slot) => ({ data: { timeSlots: [full, slot] } })),
        { data: { timeSlots: [full] } },
      ],
    },
  });
  const args = ["freebusy", ...range, "--attendees", secondary, "--duration-minutes", "30"];
  for (let i = 0; i < invalid.length; i++) {
    const result = await calendar(args, 1);
    expect(result.error).toMatchObject({
      code: "transport_incompatible",
      reason: "unexpected_shape",
    });
    expect(result).not.toHaveProperty("data");
  }
  expect((await calendar(args)).data.slots).toEqual([{ start, end, duration_minutes: 60 }]);
});

test("Calendar busy groups retain overlapping evidence but reject disjoint coverage", async () => {
  const before = "2026-07-12T07:00:00Z";
  const after = "2026-07-12T10:00:00Z";
  const overlap = { ...event, start: { dateTime: before }, end: { dateTime: after } };
  const disjoint = [
    { ...event, start: { dateTime: before }, end: { dateTime: start } },
    { ...event, start: { dateTime: end }, end: { dateTime: after } },
  ];
  install({
    steps: {
      list_events: disjoint.map((item) => ({
        data: { events: [overlap, item], accessRole: "owner" },
      })),
    },
  });
  for (let i = 0; i < disjoint.length; i++) {
    const group = (await calendar(["freebusy", ...range])).data.groups[0];
    expect(group.complete).toBe(false);
    expect(group.intervals).toEqual([{ start: before, end: after, all_day: false }]);
  }
});

test("Calendar freebusy cannot certify the window from a disjoint free event", async () => {
  const free = { ...event, availability: "AVAILABILITY_FREE" };
  const later = {
    ...free,
    start: { dateTime: "2026-07-12T12:00:00Z" },
    end: { dateTime: "2026-07-12T13:00:00Z" },
  };
  install({
    steps: {
      list_events: [later, free].map((row) => ({ data: { events: [row], accessRole: "owner" } })),
    },
  });
  for (const complete of [false, true]) {
    const group = (await calendar(["freebusy", ...range])).data.groups[0];
    expect(group).toMatchObject({ complete, intervals: [] });
  }
});

test("Calendar freebusy never turns partial pages or omitted attendees into free time", async () => {
  install({
    steps: {
      list_events: [
        { data: { events: [event], accessRole: "owner", nextPageToken: "secret-page" } },
      ],
      suggest_time: [{ data: { timeSlots: [] } }],
    },
  });
  expect((await calendar(["freebusy", ...range])).data).toEqual({
    kind: "busy",
    view: "structured",
    groups: [
      {
        calendar: "primary",
        label: "Primary calendar",
        intervals: [{ start, end, all_day: false }],
        complete: false,
      },
    ],
  });
  expect(
    (await calendar(["freebusy", ...range, "--attendees", secondary, "--duration-minutes", "30"]))
      .data,
  ).toEqual({
    kind: "suggestions",
    view: "structured",
    slots: [],
    omitted_count: null,
    truncated: false,
  });
  expect(fake.requests.at(-1)?.params.arguments).toMatchObject({
    attendeeEmails: [secondary],
    durationMinutes: 30,
  });
  expect((await calendar(["freebusy", ...range, "--view", "content"], 1)).ok).toBe(false);
  expect(fake.calls).toEqual(["list_events", "suggest_time"]);
});

async function briefing() {
  const raw = await cli(["briefing", "--json"]);
  expect(raw.startsWith("{"), "BRIEFING_EXPLICIT_JSON").toBe(true);
  return JSON.parse(raw);
}
test("Calendar briefing is opt-in even on a pipe, with no dependency on Google for local text", async () => {
  install({});
  await indexFixture(brain);
  const local = await cli(["briefing"]);
  expect(local).toContain("## ");
  const tty = await runCliInProcess(brain, ["briefing"], {}, true);
  expect(tty.code, tty.stderr).toBe(0);
  expect(tty.stdout).toBe(local);
  for (const flags of [["--human"], ["--", "--json"]])
    expect(await cli(["briefing", ...flags])).toBe(local);
  expect(fake.requests).toHaveLength(0);
  googlePolicy(brain);
  expect(await briefing()).toEqual({ text: local.slice(0, -1) });
  googlePolicy(brain, "  modes: {read: deny}\n", undefined, ["calendar"]);
  expect(await briefing()).toEqual({ text: local.slice(0, -1) });
  googlePolicy(brain, "", undefined, ["calendar"]);
  await f.token({ scopes: scopes.filter((s) => !s.includes("events.readonly")) });
  expect((await calendar(["freebusy", ...range], 1)).error.reason).toBe("scopes_missing");
  expect(await briefing()).toEqual({ text: local.slice(0, -1) });
  unlinkSync(join(f.home, "token.enc"));
  expect(await briefing()).toEqual({ text: local.slice(0, -1) });
  await f.token({ scopes });
  writeGoogleDisconnectIntent(
    f.home,
    {
      connection: null,
      phase: "started",
      cause: null,
      account: null,
      purges: { cli: "unfinished" },
    },
    new Date(),
  );
  expect(await briefing()).toEqual({ text: local.slice(0, -1) });
  expect([fake.requests.length, refreshes]).toEqual([0, 0]);
});
for (const answer of [null, "DENY_ONCE"])
  test(`Calendar briefing keeps local text when Google asks and the terminal answers ${answer}`, async () => {
    install(
      { steps: { list_calendars: [{ result: prompt() }, { result: { isError: true } }] } },
      answer,
    );
    await indexFixture(brain);
    expect(await briefing()).toEqual({ text: (await cli(["briefing"])).slice(0, -1) });
    expect(approvals).toEqual(answer ? ["list_calendars"] : []);
    expect(fake.calls[0]).toBe("list_calendars");
    expect(JSON.stringify(fake.requests)).not.toContain("ALLOW_ONCE");
    expect(fake.calls).not.toContain("list_events");
  });

for (const [date, from, to] of [
  ["2026-03-29", "2026-03-28T22:00:00Z", "2026-03-29T21:00:00Z"],
  ["2026-10-25", "2026-10-24T21:00:00Z", "2026-10-25T22:00:00Z"],
] as const)
  test(`Calendar briefing uses the owner's midnight and exclusive all-day ends on ${date}`, async () => {
    const tomorrow = new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10);
    const yesterday = from.slice(0, 10);
    const events = [
      { ...event, summary: "The voyage", start: { date }, end: { date: tomorrow } },
      { ...event, summary: "Finished", start: { date: yesterday }, end: { date } },
      { ...event, summary: "Midnight", start: { dateTime: from }, end: { dateTime: to } },
      {
        ...event,
        summary: "Tomorrow",
        start: { dateTime: to },
        end: { dateTime: tomorrow + "T06:00:00Z" },
      },
    ];
    install(
      {
        steps: {
          list_calendars: [{ result: prompt() }, { data: { calendars } }],
          list_events: [
            { result: prompt() },
            {
              data: {
                events,
                accessRole: "owner",
                timeZone: primary.timeZone,
                nextPageToken: "secret-page",
              },
            },
          ],
        },
      },
      "ALLOW_ONCE",
    );
    await indexFixture(brain);
    setSystemTime(new Date(from));
    const local = await cli(["briefing"]);
    const out = await briefing();
    expect(out.text + "\n").toBe(local);
    expect(out.calendar).toMatchObject({
      date,
      time_zone: primary.timeZone,
      complete: false,
      events: [
        { start: date, end: tomorrow, all_day: true, untrusted: { title: "The voyage" } },
        { start: from, end: to, all_day: false, untrusted: { title: "Midnight" } },
      ],
    });
    expect(JSON.stringify(out.calendar)).not.toMatch(
      /loom-private|secret-page|shroud|Finished|Tomorrow/,
    );
    expect(approvals).toEqual(["list_calendars", "list_events"]);
    expect(fake.requests.at(-1)?.params.arguments).toMatchObject({ startTime: from, endTime: to });
  });

test("Calendar references are bound to a brain and expire without a request", async () => {
  install({
    steps: {
      list_calendars: [{ data: { calendars } }],
      list_events: [{ data: { accessRole: "reader", events: [event] } }],
    },
  });
  const handle = (await calendar(["calendars"])).data.calendars[1].calendar;
  const args = ["freebusy", ...range, "--calendar", handle];
  expect((await calendar(args)).data.groups[0]).toMatchObject({ calendar: handle, complete: true });
  expect(fake.requests.at(-1)?.params.arguments?.calendarId).toBe(secondary);
  googlePolicy(f.root, "", undefined, ["calendar"]);
  const elsewhere = await runCliInProcess(f.root, ["google", "calendar", ...args, "--json"]);
  expect(elsewhere.code, elsewhere.stderr).toBe(1);
  expect(JSON.parse(elsewhere.stdout).error.code).toBe("invalid_input");
  setSystemTime(new Date(Date.now() + 3601000));
  expect((await calendar(args, 1)).error.code).toBe("invalid_input");
  expect(fake.calls).toEqual(["list_calendars", "list_events"]);
});

test("Calendar content fits the escaped JSON budget and does not drop events", async () => {
  const large = { ...event, description: "\u2028".repeat(22000) };
  install({ steps: { list_events: [{ data: { events: [large, large] } }] } });
  const raw = await cli(["google", "calendar", "events", ...range, "--view", "content", "--json"]);
  expect(raw.length).toBeLessThanOrEqual(40000);
  expect(raw).not.toContain("\u2028");
  expect(
    JSON.parse(raw).data.events.map(
      (e: { untrusted: { truncated: boolean } }) => e.untrusted.truncated,
    ),
  ).toEqual([true, true]);
});

for (const service of ["calendar", "gmail"])
  test(`Calendar and Gmail stop before an approval retry when the policy drops ${service}`, async () => {
    const services = ["gmail", "calendar"];
    googlePolicy(brain, "", undefined, services);
    await f.token({ scopes: googleReadScopes(services) });
    const tool = service === "calendar" ? "list_events" : "list_labels";
    install(
      {
        tools: service === "calendar" ? calendarCatalog() : undefined,
        steps: { [tool]: [{ result: prompt() }] },
        onCall: (name) => {
          if (name === tool)
            googlePolicy(
              brain,
              "",
              undefined,
              services.filter((s) => s !== service),
            );
        },
      },
      "ALLOW_ONCE",
    );
    const result =
      service === "calendar"
        ? await calendar(["events", ...range], 1)
        : JSON.parse(await cli(["google", "gmail", "labels", "--json"], 1));
    expect(result.error.reason).toBe("connection_changed");
    expect(approvals).toEqual([tool]);
    expect(fake.calls).toEqual([tool]);
  });

test("Calendar briefing skips unresolvable time zones and denied event reads", async () => {
  install({
    steps: {
      list_calendars: [{ data: { calendars: [{ ...primary, timeZone: "Ithaca/Unknown" }] } }],
    },
  });
  await indexFixture(brain);
  const local = await cli(["briefing"]);
  expect(await briefing()).toEqual({ text: local.slice(0, -1) });
  googlePolicy(brain, "  operations: {calendar.events.list: deny}\n", undefined, ["calendar"]);
  expect(await briefing()).toEqual({ text: local.slice(0, -1) });
  expect(fake.calls).toEqual(["list_calendars"]);
});

test("Calendar briefing and busy intervals omit unexpanded series but keep returned occurrences", async () => {
  const series = { ...event, recurrence: ["RRULE:FREQ=DAILY", "EXDATE:20260712T080000Z"] };
  const occurrence = { ...event, id: "assembly", recurringEventId: "council", summary: "Assembly" };
  const page = { data: { events: [series, occurrence], accessRole: "owner" } };
  install({ steps: { list_calendars: [{ data: { calendars } }], list_events: [page, page] } });
  await indexFixture(brain);
  setSystemTime(new Date(start));
  expect((await briefing()).calendar).toMatchObject({
    complete: false,
    events: [{ start, end, all_day: false, untrusted: { title: "Assembly", truncated: false } }],
  });
  const group = (await calendar(["freebusy", ...range])).data.groups[0];
  expect(group.complete).toBe(false);
  expect(group.intervals).toEqual([{ start, end, all_day: false }]);
});

test("Calendar briefing follows a calendar page, keeps untrusted titles separate and checks event approval", async () => {
  install(
    {
      steps: {
        list_calendars: [
          { data: { calendars: [], nextPageToken: "secret-page" } },
          { data: { calendars } },
        ],
        list_events: [{ result: prompt() }, { data: { events: [event], accessRole: "owner" } }],
      },
    },
    "ALLOW_ONCE",
  );
  await indexFixture(brain);
  setSystemTime(new Date(start));
  const result = await briefing();
  expect(result.calendar).toEqual({
    date: "2026-07-12",
    time_zone: "Europe/Athens",
    complete: true,
    events: [{ start, end, all_day: false, untrusted: { title: event.summary, truncated: false } }],
  });
  expect(result.text).not.toContain("Weave");
  expect(fake.calls).toEqual(["list_calendars", "list_calendars", "list_events", "list_events"]);
  expect(
    fake.requests.filter((r) => r.params.name === "list_calendars")[1]!.params.arguments?.pageToken,
  ).toBe("secret-page");
  expect(approvals).toEqual(["list_events"]);
});

test("Calendar-only catalog discovery checks just Calendar and cannot admit a Gmail read", async () => {
  install({});
  const result = JSON.parse(await cli(["google", "status", "--catalog", "--json"]));
  expect(result.data.catalog).toEqual({
    calendar: { state: "listed", reason: null, missing: [], incompatible: [], unlisted: [] },
  });
  const gmail = JSON.parse(await cli(["google", "gmail", "labels", "--json"], 1));
  expect(gmail.error.reason).toBe("service_not_enabled");
  expect(fake.requests.map((r) => r.method)).toEqual(["tools/list"]);
});

// Havana moves its clocks at midnight. The first instant may be 01:00,
// or the earlier of two occurrences of 00:00.
for (const [date, from, to] of [
  ["2026-03-07", "2026-03-07T05:00:00Z", "2026-03-08T05:00:00Z"],
  ["2026-03-08", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z"],
  ["2026-10-31", "2026-10-31T04:00:00Z", "2026-11-01T04:00:00Z"],
  ["2026-11-01", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z"],
] as const)
  test(`Calendar briefing and busy intervals include the first instant around a midnight change on ${date}`, async () => {
    const timeZone = "America/Havana";
    const page = {
      events: [{ ...event, start: { date }, end: { date: to.slice(0, 10) } }],
      timeZone,
      accessRole: "owner",
    };
    install({
      steps: {
        list_calendars: [{ data: { calendars: [{ ...primary, timeZone }] } }],
        list_events: [{ data: page }, { data: page }],
      },
    });
    await indexFixture(brain);
    setSystemTime(new Date(from));
    const result = await briefing();
    expect(result.calendar).toMatchObject({
      date,
      complete: true,
      events: [{ start: date, all_day: true }],
    });
    expect(fake.requests.at(-1)?.params.arguments).toMatchObject({ startTime: from, endTime: to });
    const busy = await calendar(["freebusy", "--start", from, "--end", to]);
    expect(busy.data.groups[0]).toMatchObject({
      complete: true,
      intervals: [{ start: from, end: to, all_day: true }],
    });
  });

test("Calendar-only flags cannot consume a sync verb or be ignored by briefing", async () => {
  for (const name of ["start", "end", "calendar", "attendees", "duration-minutes"]) {
    for (const args of [
      ["sync", "--" + name, "assess"],
      ["briefing", "--" + name, "assess"],
    ]) {
      const run = await runCliInProcess(brain, args);
      expect(run.code, run.stdout).toBe(1);
      expect(run.stderr).toContain("Unknown flag: --" + name);
      expect(run.stdout).toBe("");
    }
  }
});

test("Calendar briefing accepts zone aliases for the same day and omits conflicting bounds", async () => {
  const listing = { data: { calendars: [{ ...primary, timeZone: "America/New_York" }] } };
  install({
    steps: {
      list_calendars: [listing, listing],
      list_events: ["US/Eastern", "Europe/Athens"].map((timeZone) => ({
        data: { events: [event], accessRole: "owner", timeZone },
      })),
    },
  });
  await indexFixture(brain);
  setSystemTime(new Date(start));
  expect((await briefing()).calendar).toMatchObject({
    date: "2026-07-12",
    time_zone: "America/New_York",
    complete: true,
    events: [{ start, end }],
  });
  expect((await briefing()).calendar).toBeUndefined();
  expect(fake.calls).toEqual(["list_calendars", "list_events", "list_calendars", "list_events"]);
});

test("Calendar briefing fits the escaped section without dropping events or shortening local text", async () => {
  const events = Array.from({ length: 25 }, (_, i) => ({
    ...event,
    id: "raft" + i,
    summary: "\u2028".repeat(1024),
  }));
  install({
    steps: {
      list_calendars: [{ data: { calendars } }],
      list_events: [{ data: { events, accessRole: "owner" } }],
    },
  });
  await indexFixture(brain);
  setSystemTime(new Date(start));
  const local = await cli(["briefing"]);
  const raw = await cli(["briefing", "--json"]);
  const out = JSON.parse(raw);
  expect(out.text + "\n").toBe(local);
  expect(out.calendar.events).toHaveLength(25);
  expect(raw.length - JSON.stringify({ text: out.text }, null, 2).length).toBeLessThanOrEqual(
    40000,
  );
  expect(raw).not.toContain("\u2028");
  for (const row of out.calendar.events) {
    expect(row.untrusted.truncated).toBe(true);
    expect(row.untrusted.title.length).toBeGreaterThan(0);
  }
});
