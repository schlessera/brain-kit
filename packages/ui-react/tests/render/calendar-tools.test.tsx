import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { visibleToolName, type ToolCallView } from "@schlessera/brain-ui-sdk/client";
import { createToolRendererRegistry } from "@schlessera/brain-ui-sdk/internal/client";
import { CALENDAR_TOOL_NAMES } from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  GENERIC_RENDERER,
  registerBuiltinRenderers,
} from "../../src/components/chat/renderers/index.js";
import {
  agenda,
  bearing,
  busy,
  busyInput,
  calendar,
  cursor,
  eventsInput,
  output,
  suggestionInput,
  suggestions,
  untrusted,
} from "../calendar-fixtures.js";

import {
  calendarAgenda,
  calendarAvailability,
} from "../../src/components/chat/renderers/calendar-mapping.js";

const registry = createToolRendererRegistry();
registerBuiltinRenderers(registry);
const read = CALENDAR_TOOL_NAMES.read;
function draw(
  input: ToolCallView["input"],
  record: string,
  backend: "pi" | "claude" = "pi",
  isError = false,
) {
  const tool = {
    id: "read",
    name: visibleToolName(read, backend === "claude" ? "mcp__brain-ui__" : ""),
    input,
    output: record,
    isError,
  };
  const renderer = registry.resolve(tool, backend)!;
  expect(renderer.label).toBe("Google Calendar");
  const Output = renderer.Output!;
  const html = renderToStaticMarkup(<Output tool={tool} />);
  const row = [renderer.summary?.(tool), renderer.meta?.(tool)].join(" ");
  const copy = renderer.copyText!(tool);
  for (const secret of [calendar, bearing.event, cursor])
    expect(html + row + copy).not.toContain(secret);
  return { html, row, copy };
}
test("a structured agenda on either backend shows only event facts and page coverage", () => {
  for (const backend of ["pi", "claude"] as const) {
    const { html, row, copy } = draw(
      eventsInput,
      output({ kind: "events", view: "structured", events: [bearing], next_cursor: cursor }),
      backend,
    );
    expect(html).toContain("needs your reply");
    expect(html).toContain("2 guests");
    expect(html).toContain("repeats");
    expect(html).toContain("Partial results");
    expect(row).toContain("structured");
    expect(html + row + copy).not.toMatch(/Set the bearing|Calypso|Ogygia|Great Bear/);
  }
});
test("a content agenda and the open event keep third-party fields in the card", () => {
  const { html, row } = draw({ ...eventsInput, view: "content" }, output(agenda));
  expect(html).toContain(untrusted.title);
  expect(html).toContain(untrusted.location);
  expect(row).not.toContain(untrusted.title);
  const event = draw(
    { target: "event", calendar, event: bearing.event, view: "content" },
    output({ kind: "event", view: "content", event: agenda.events[0] }),
  );
  expect(event.html).toContain(untrusted.description);
  expect(event.html).toContain("odysseus@ithaca.example");
  expect(event.html).toContain("only part of this event");
});
test("free gaps belong only to complete busy groups", () => {
  const { html } = draw(busyInput, output(busy));
  expect(html).toContain("Primary calendar");
  expect(html).toContain("Calendar 2");
  expect(html).toContain("Incomplete coverage");
  expect(html.match(/data-kind="busy"/g)).toHaveLength(2);
  expect(html.match(/data-kind="free"/g)).toHaveLength(2);
  expect(html.match(/data-calendar-bar/g)).toHaveLength(1);
  expect(html).toContain("left:30%;width:5%");
});
test("suggestions never establish free gaps and preserve unknown, omitted and full coverage", () => {
  for (const omitted_count of [null, 1, 0]) {
    const { html, copy } = draw(suggestionInput, output({ ...suggestions, omitted_count }));
    expect(html).toContain('data-kind="suggested"');
    expect(html).not.toMatch(/data-kind="free"|data-calendar-bar/);
    expect(html).toContain("more suggestions");
    expect(html.includes("joint availability unknown")).toBe(omitted_count !== 0);
    expect(html.includes("1 attendee omitted")).toBe(omitted_count === 1);
    expect(html + copy).not.toContain("calypso@ogygia.example");
  }
});
test("failed mixed queries show separate free/busy guidance in the card and copy", () => {
  const mixed = { ...busyInput, ...suggestionInput };
  const error =
    "Input validation error: Invalid arguments for tool " +
    read +
    ": " +
    suggestionInput.attendees[0];
  const guidance = "Use separate free/busy calls for calendars and attendees.";
  for (const backend of ["claude", "pi"] as const) {
    const refusal = JSON.stringify({
      ok: false,
      tool: read,
      error: { code: "invalid_input", reason: "schema", message: error },
    });
    const mcp = "MCP error -32602: " + error;
    expect(draw(mixed, mcp, backend, true).copy).toBe(guidance);
    for (const unrelated of [
      refusal.replace('"schema"', '"cursor"'),
      output(busy).slice(0, -1),
      "Connection failed",
      mcp.replace(read, CALENDAR_TOOL_NAMES.event),
      "Input validation error:",
      "Input validation error: Invalid arguments for tool " + read + ": ",
      refusal.replace(read, CALENDAR_TOOL_NAMES.event),
    ]) {
      const { html, copy } = draw(mixed, unrelated, backend, true);
      expect(html, "CALENDAR_UNRELATED_FAILURE").toContain("Cannot display");
      expect(copy).toContain("Cannot display");
    }
    for (const input of [mixed, { ...mixed, view: "structured", duration_minutes: 30 }]) {
      const structured = draw(input, refusal, backend);
      expect(structured.copy).toBe(guidance);
      expect(structured.html).toContain(guidance);
      expect(structured.html).not.toContain(suggestionInput.attendees[0]!);
      const { html, copy, row } = draw(input, error, backend, true);
      expect(html, "CALENDAR_MIXED_CARD").toContain(guidance);
      expect(copy, "CALENDAR_MIXED_COPY").toBe(guidance);
      expect(html + copy + row).not.toContain(suggestionInput.attendees[0]!);
    }
    for (const input of [
      busyInput,
      suggestionInput,
      { ...mixed, target: undefined },
      { ...mixed, target: "events" },
      { calendars: mixed.calendars, attendees: mixed.attendees },
      { ...mixed, start: "invalid" },
      { ...mixed, end: mixed.start },
      { ...mixed, attendees: [] },
      { ...mixed, attendees: ["invalid"] },
      { ...mixed, duration_minutes: 0 },
      { ...mixed, calendars: ["invalid"] },
      { ...mixed, view: "content" },
      { ...mixed, cursor },
    ]) {
      const structured = draw(input, refusal, backend, true);
      expect(structured.html + structured.copy, "CALENDAR_AMBIGUOUS_FAILURE").not.toContain(
        suggestionInput.attendees[0]!,
      );
      expect(structured.copy).toContain("Cannot display");
      const { html, copy } = draw(input, error, backend, true);
      expect(html).toContain("Cannot display");
      expect(copy).toContain("Cannot display");
    }
    expect(draw(mixed, error, backend).copy).toContain("Cannot display");
    expect(draw(mixed, output(busy), backend, true).copy).toContain("Cannot display");
    expect(draw(mixed, output(busy), backend).html).toContain("Cannot display");
  }
});
test("cut, malformed and mismatched records cannot expose event text or raw identifiers", () => {
  for (const record of [
    output(agenda),
    output(agenda).slice(0, -1),
    JSON.stringify({ ok: true, tool: read, result: { ...agenda, view: "structured" } }),
    "calypso@ogygia.example",
  ]) {
    const { html, row, copy } = draw(eventsInput, record);
    expect(html).toContain("Cannot display");
    expect(html + row + copy).not.toMatch(/bearing|Calypso|ogygia.example/);
  }
  expect(draw({ ...busyInput, end: undefined }, output(busy)).html).toContain("Cannot display");
});
test("refusals show the host reason, and other tools keep their fallback", () => {
  const result = {
    ok: false,
    tool: read,
    error: { code: "not_found", reason: null, message: "Calendar item not found." },
  };
  expect(draw({}, JSON.stringify(result)).html).toContain(result.error.message);
  expect(
    registry.resolve({ id: "other", name: "other_tool", input: {}, output: output(agenda) }, "pi"),
  ).toBe(GENERIC_RENDERER);
});

test("structured detail preserves a cancellation without times", () => {
  const { start: _start, end: _end, all_day: _allDay, ...event } = bearing;
  const { html } = draw(
    { target: "event", calendar, event: event.event },
    output({ kind: "event", view: "structured", event: { ...event, status: "cancelled" } }),
  );
  expect(html).toContain("Cancelled");
  expect(html).toContain("Time unavailable");
  expect(html).not.toContain("Set the bearing");
});
test("calendar lists isolate display text and search distinguishes no matches from a partial page", () => {
  const details = {
    title: "Ogygia\u202e",
    description: "Launch the raft",
    time_zone: null,
    truncated: true,
  };
  const cards = draw(
    { target: "calendars", view: "content" },
    output({
      kind: "calendars",
      view: "content",
      calendars: [{ calendar, untrusted: details }],
      next_cursor: cursor,
    }),
  );
  expect(cards.html).toContain("Launch the raft");
  expect(cards.html).toContain("more calendars");
  expect(cards.html + cards.copy).not.toContain("\u202e");
  const list = draw(
    { target: "calendars" },
    output({
      kind: "calendars",
      view: "structured",
      calendars: [{ calendar: "primary" }, { calendar }],
      next_cursor: null,
    }),
  );
  expect(list.html).toContain("Primary calendar");
  expect(list.html).toContain("Calendar 2");
  const search = { target: "search", query: "Set the bearing" };
  const none = output({ kind: "event_search", view: "structured", events: [], next_cursor: null });
  expect(draw(search, none).html).toContain("No matching events");
  expect(draw({ ...search, cursor }, none).html).toContain("Partial results");
  const match = draw(
    search,
    output({
      kind: "event_search",
      view: "structured",
      events: [{ ...bearing, calendar: "primary" }],
      next_cursor: null,
    }),
  );
  expect(match.html).toContain("Search results");
  expect(match.html + match.row + match.copy).not.toContain(search.query);
});
test("only all-day rows repeat, an overnight event stays on its local start day", () => {
  const page = calendarAgenda(
    {
      kind: "events",
      view: "structured",
      next_cursor: null,
      events: [
        { ...bearing, all_day: true, start: "2026-07-12", end: "2026-07-14" },
        {
          ...bearing,
          event: "ev_" + "z".repeat(22),
          start: "2026-07-13T04:30:00Z",
          end: "2026-07-13T05:30:00Z",
        },
      ],
    },
    { ...eventsInput, start: "2026-07-12T00:00:00-05:00", end: "2026-07-15T00:00:00-05:00" },
    "Etc/GMT+5",
  );
  expect(page.days.map((d) => d.label)).toEqual(["Sun, 12 Jul 2026", "Mon, 13 Jul 2026"]);
  const [first, second] = page.days;
  expect(first!.events[0]).toMatchObject({ allDay: true, continuation: false });
  expect(second!.events[0]).toMatchObject({
    key: first!.events[0]!.key,
    continuation: true,
    duration: "day 2 of 2",
  });
  expect(second!.events).toHaveLength(1);
  expect(first!.events[1]).toMatchObject({ start: "23:30", end: "00:30 +1d" });
  expect(first!.events[0]!.duration).toContain("(2 days)");
});
test("availability clips and merges busy intervals and dates each slot in a multi-day window", () => {
  const period = {
    ...busyInput,
    calendars: ["primary"],
    start: "2026-07-12T07:00:00Z",
    end: "2026-07-13T18:00:00Z",
  };
  const intervals = [
    { start: "2026-07-13T17:00:00Z", end: "2026-07-13T20:00:00Z", all_day: false },
    { start: "2026-07-12T08:00:00Z", end: "2026-07-12T09:00:00.000000001Z", all_day: false },
    { start: "2026-07-12T06:00:00Z", end: "2026-07-12T08:00:00Z", all_day: false },
  ];
  const props = calendarAvailability(
    { ...busy, groups: [{ ...busy.groups[0], intervals }] },
    period,
    "UTC",
  );
  if (props?.kind !== "busy") throw Error("missing busy result");
  const rows = props.groups[0]!.intervals;
  expect(rows.map((r) => r.kind)).toEqual(["busy", "free", "busy"]);
  expect(rows[0]!.time).toContain("12 Jul");
  expect(rows[0]!.time).toContain("07:00–09:00:00.000000001");
  expect(rows[2]!.time).toContain("13 Jul");
  expect(rows[2]!.time).toContain("17:00–18:00");
  const suggested = calendarAvailability(
    suggestions,
    { ...suggestionInput, end: period.end },
    "UTC",
  );
  if (suggested?.kind !== "suggestions") throw Error("missing suggestions");
  expect(suggested.slots[0]!.time).toContain("12 Jul");
});
test("a complete empty window only establishes that window, an invalid busy interval proves nothing", () => {
  const groups = [{ ...busy.groups[0], intervals: [] }];
  const input = { ...busyInput, calendars: ["primary"] };
  const { html } = draw(input, output({ ...busy, groups }));
  expect(html).toContain('data-kind="free"');
  expect(html).not.toContain("Free all day");
  const invalid = { start: bearing.end, end: bearing.start, all_day: false };
  expect(
    draw(input, output({ ...busy, groups: [{ ...busy.groups[0], intervals: [invalid] }] })).html,
  ).toContain("Cannot display");
});

test("suggestions can exceed the requested minimum on display and copy", () => {
  const longer = { start: bearing.start, end: "2026-07-12T12:00:00+02:00", duration_minutes: 60 };
  const { html, row, copy } = draw(
    { ...suggestionInput, duration_minutes: 30 },
    output({ ...suggestions, slots: [...suggestions.slots, longer] }),
  );
  expect(row).toContain("suggested times");
  expect(html.match(/data-kind="suggested"/g)).toHaveLength(2);
  expect(html).toContain("60 min");
  expect(JSON.parse(copy).slots).toEqual([...suggestions.slots, longer]);
});

test("suggestions default to a 30-minute minimum unless the request overrides it", () => {
  const slot = { start: bearing.start, end: "2026-07-12T11:15:00+02:00", duration_minutes: 15 };
  const record = output({ ...suggestions, slots: [slot] });
  expect(draw(suggestionInput, record).copy).toContain("Cannot display");
  const explicit = draw({ ...suggestionInput, duration_minutes: 15 }, record);
  expect(explicit.html).toContain("15 min");
  expect(JSON.parse(explicit.copy).slots).toEqual([slot]);
});

test("suggestions must fit the window and minimum duration on display and copy", () => {
  const request = {
    ...suggestionInput,
    start: bearing.start,
    end: bearing.end,
    duration_minutes: 30,
  };
  expect(draw(request, output(suggestions)).html).toContain('data-kind="suggested"');
  for (const change of [
    { start: "2026-07-12T09:00:00.000000001Z" },
    { end: "2026-07-12T09:29:59.999999999Z" },
    { duration_minutes: 60 },
  ]) {
    const { html, copy, row } = draw({ ...request, ...change }, output(suggestions));
    expect(html).toContain("Cannot display");
    expect(copy).toContain("Cannot display");
    expect(row).not.toContain("suggested");
  }
});

test("a secondary busy group cannot claim primary coverage in a retained result", () => {
  const input = { ...busyInput, calendars: [calendar] };
  const group = { calendar, intervals: [], complete: true };
  const valid = draw(input, output({ ...busy, groups: [group] }));
  expect(valid.html).toContain("Calendar 1");
  expect(valid.html).toContain('data-kind="free"');
  const stale = draw(input, output({ ...busy, groups: [{ ...group, label: "Primary calendar" }] }));
  expect(stale.html + stale.copy).not.toContain("Primary calendar");
  expect(stale.html).not.toContain('data-kind="free"');
  expect(stale.copy).toContain("Cannot display");
});

test("a disjoint interval invalidates only its group's free gaps, including on copy", () => {
  for (const disjoint of [
    { start: "2026-07-12T05:30:00Z", end: busyInput.start, all_day: false },
    { start: busyInput.end, end: "2026-07-12T16:30:00Z", all_day: false },
  ]) {
    const groups = [
      busy.groups[0],
      { ...busy.groups[1], complete: true, intervals: [disjoint, ...busy.groups[1].intervals] },
    ];
    const { html, copy } = draw(busyInput, output({ ...busy, groups }));
    expect(html).toContain("Incomplete coverage");
    expect(html.match(/data-kind="free"/g)).toHaveLength(2);
    expect(html.match(/data-kind="busy"/g)).toHaveLength(2);
    expect(JSON.parse(copy).groups.map((g: { complete: boolean }) => g.complete)).toEqual([
      true,
      false,
    ]);
    const stale = draw(
      { ...busyInput, calendars: [calendar] },
      output({ ...busy, groups: [{ calendar, complete: true, intervals: [disjoint] }] }),
    );
    expect(stale.html).toContain("free time unknown");
    expect(stale.html).not.toContain('data-kind="free"');
  }
});
test("an empty events result identifies the exact window, a partial page never says the calendar is empty", () => {
  const empty = output({ kind: "events", view: "structured", events: [], next_cursor: null });
  const { html } = draw(eventsInput, empty);
  expect(html).toContain("Nothing on your calendar");
  expect(html).toContain("Jul 2026");
  expect(html).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone);
  const partial = draw({ ...eventsInput, cursor }, empty);
  expect(partial.html).toContain("Partial results");
  expect(partial.html).not.toContain("Nothing on your calendar");
});
