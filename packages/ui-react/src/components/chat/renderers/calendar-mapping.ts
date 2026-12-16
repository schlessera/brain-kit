import type {
  CalendarAgendaProps,
  CalendarContentEvent,
  CalendarEventProps,
  CalendarInterval,
  CalendarStructuredEvent,
  FreeBusyProps,
} from "@schlessera/brain-ui-kit";
import type {
  CalendarReadInput,
  CalendarReadPayload,
} from "@schlessera/brain-ui-sdk/tool-contracts";

type Detail = Extract<CalendarReadPayload, { kind: "event" }>;
type Page = Extract<CalendarReadPayload, { events: unknown }>;
type Event = Detail["event"];
type Availability = Extract<CalendarReadPayload, { kind: "busy" | "suggestions" }>;

// Calendar accepts nine fractional digits. Truncating the end of a busy
// interval to milliseconds can invent a gap or lose the whole interval.
const second = 1_000_000_000n;
const minute = 60n * second;
const day = 86_400_000;
function instant(value: string) {
  const fraction = value.match(/\.(\d+)/)?.[1] ?? "";
  return (
    BigInt(Date.parse(value.replace(/\.\d+/, ""))) * 1_000_000n + BigInt(fraction.padEnd(9, "0"))
  );
}
function wholeSeconds(value: bigint) {
  const remainder = ((value % second) + second) % second;
  return { at: Number((value - remainder) / second) * 1000, remainder };
}
function duration(elapsed: bigint) {
  if (elapsed % minute) return undefined;
  const minutes = Number(elapsed / minute);
  return minutes % 60 ? `${minutes} min` : `${minutes / 60} h`;
}

// As for mail, instants are shown in the reader's zone. A date is a civil
// day, kept as a UTC day number for arithmetic only, even across a DST change.
function dates(timeZone?: string) {
  const options: Intl.DateTimeFormatOptions = {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    year: "numeric",
    weekday: "short",
  };
  const date = new Intl.DateTimeFormat("en-GB", options);
  const dateFor = (at: number) =>
    new Date(at).getUTCFullYear() < 1
      ? new Intl.DateTimeFormat("en-GB", { ...options, era: "short" })
      : date;
  const label = (at: number) => dateFor(at).format(at);
  const local = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    era: "short",
    month: "2-digit",
    day: "2-digit",
  });
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "shortOffset",
  });
  const dateOf = (value: bigint) => {
    const parts = local.formatToParts(wholeSeconds(value).at);
    const field = (name: string) => parts.find((p) => p.type === name)!.value;
    // An offset can move a four-digit input outside years 1–9999.
    // Avoid parsing a five-digit year in the machine's zone and Date.UTC's
    // implicit 1900 offset for years 0–99.
    const year = Number(field("year"));
    return new Date(0).setUTCFullYear(
      field("era") === "BC" ? 1 - year : year,
      Number(field("month")) - 1,
      Number(field("day")),
    );
  };
  function time(value: bigint) {
    const { at, remainder } = wholeSeconds(value);
    const [hms, offset] = clock.format(at).split(" ");
    const fraction = remainder
      ? "." + remainder.toString().padStart(9, "0").replace(/0+$/, "")
      : "";
    const shown = fraction ? hms + fraction : hms!.replace(/:00$/, "");
    // Disambiguate repeated wall times on the day the clock changes.
    const transition =
      clock.format(at - day).split(" ")[1] !== clock.format(at + day).split(" ")[1];
    return transition ? `${shown} ${offset}` : shown;
  }
  const span = (start: number, end: number) =>
    start === end ? label(start) : dateFor(start).formatRange(start, end);
  function range(start: bigint, end: bigint, showDate = false) {
    const first = dateOf(start),
      last = dateOf(end);
    if (first !== last) return `${label(first)} ${time(start)} – ${label(last)} ${time(end)}`;
    const times = `${time(start)}–${time(end)}`;
    return showDate ? `${label(first)} ${times}` : times;
  }
  return { zone: local.resolvedOptions().timeZone, dateOf, label, time, span, range };
}
type Dates = ReturnType<typeof dates>;

function eventRow(event: Event, fmt: Dates) {
  const { start, end, all_day } = event;
  const facts: CalendarStructuredEvent = {
    key: event.event,
    response: event.response,
    status: event.status,
    organizer: event.organizer,
    recurring: event.recurring,
    availability: event.availability,
    attendeeCount: event.attendee_count,
  };
  if (!start || !end || (start.length === 10) !== all_day || (end.length === 10) !== all_day)
    return { facts };
  if (all_day) {
    const first = Date.parse(start),
      last = Date.parse(end) - day;
    if (last < first) return { facts };
    return {
      first,
      last,
      facts: {
        ...facts,
        allDay: true,
        duration:
          first === last
            ? undefined
            : `${fmt.span(first, last)} (${1 + (last - first) / day} days)`,
      },
    };
  }
  const from = instant(start),
    to = instant(end);
  if (from >= to) return { facts };
  const first = fmt.dateOf(from);
  const overnight = (fmt.dateOf(to) - first) / day;
  return {
    first,
    from,
    facts: {
      ...facts,
      start: fmt.time(from),
      end: overnight ? `${fmt.time(to)} +${overnight}d` : fmt.time(to),
      duration: duration(to - from),
    },
  };
}

export function calendarEvent(result: Detail, timeZone?: string): CalendarEventProps {
  const fmt = dates(timeZone);
  const { facts, first } = eventRow(result.event, fmt);
  const label = first === undefined ? "Event" : fmt.label(first);
  const base = { label, zone: fmt.zone };
  return result.view === "content"
    ? { ...base, view: result.view, event: { ...facts, untrusted: result.event.untrusted } }
    : { ...base, view: result.view, event: facts };
}

export function calendarAgenda(
  result: Page,
  input: CalendarReadInput,
  timeZone?: string,
): CalendarAgendaProps {
  const fmt = dates(timeZone);
  const start = input.start ? fmt.dateOf(instant(input.start)) : undefined;
  const end = input.end ? fmt.dateOf(instant(input.end) - 1n) : undefined;
  const base = {
    label: start !== undefined && end !== undefined ? fmt.span(start, end) : "Search results",
    zone: fmt.zone,
    partial: Boolean(input.cursor || result.next_cursor),
    emptyRange:
      !result.events.length && input.start && input.end
        ? `during ${fmt.range(instant(input.start), instant(input.end), true)} (${fmt.zone})`
        : undefined,
  };
  function groups<T extends CalendarStructuredEvent>(
    events: readonly Event[],
    decorate: (facts: CalendarStructuredEvent, i: number) => T,
  ) {
    const days = new Map<number, T[]>();
    const rows = events.map((event, i) => ({ ...eventRow(event, fmt), i }));
    rows.sort((a, b) => {
      if (a.from === b.from) return 0;
      if (a.from === undefined) return -1;
      if (b.from === undefined) return 1;
      return a.from < b.from ? -1 : 1;
    });
    for (const { first, last, facts, i } of rows) {
      const add = (date: number, row: CalendarStructuredEvent) => {
        const list = days.get(date) ?? [];
        list.push(decorate(row, i));
        days.set(date, list);
      };
      // Only all-day events repeat. A timed event keeps one row on
      // its start day, with the local day difference on its end time.
      if (first === undefined || last === undefined) {
        add(first ?? Infinity, facts);
        continue;
      }
      // Preserve the returned event even if the calendar's civil dates
      // fall outside the reader's local dates. Bound expansion for long
      // spans (a search has no window). The row states the full range.
      const left = Math.max(first, start ?? first),
        right = Math.min(last, end ?? last);
      if (right < left || right - left >= 31 * day) {
        add(first, facts);
        continue;
      }
      for (let d = left; d <= right; d += day) {
        const continuation = d !== first;
        add(d, {
          ...facts,
          continuation,
          duration: continuation
            ? `day ${1 + (d - first) / day} of ${1 + (last - first) / day}`
            : facts.duration,
        });
      }
    }
    const grouped = [...days]
      .sort(([a], [b]) => a - b)
      .map(([date, events]) => ({
        label: date === Infinity ? "Date unavailable" : fmt.label(date),
        events,
      }));
    const range =
      grouped.length === 1 && grouped[0]!.label === base.label
        ? ("day" as const)
        : ("range" as const);
    return { days: grouped, range };
  }
  if (result.view === "content") {
    const content = groups<CalendarContentEvent>(result.events, (facts, i) => ({
      ...facts,
      untrusted: result.events[i]!.untrusted,
    }));
    return { ...base, view: result.view, ...content };
  }
  return { ...base, view: result.view, ...groups(result.events, (facts) => facts) };
}

// Validate the pair before any display, including the collapsed row and
// Copy output. Event listings may overlap the window. A suggested meeting
// must fit entirely inside it and meet any requested minimum duration.
export function checkedAvailability(
  input: CalendarReadInput,
  result: Availability,
): Availability | null {
  if (!input.start || !input.end) return null;
  const start = instant(input.start),
    end = instant(input.end);
  if (result.kind === "suggestions") {
    for (const slot of result.slots) {
      const from = instant(slot.start),
        to = instant(slot.end);
      if (
        from < start ||
        to > end ||
        to - from !== BigInt(slot.duration_minutes) * minute ||
        slot.duration_minutes < (input.duration_minutes ?? 30)
      )
        return null;
    }
    return result;
  }

  const groups = [];
  for (const group of result.groups) {
    // A wholly disjoint event contradicts coverage of this window. Keep
    // other evidence, but do not infer free time for this calendar.
    const intervals = [];
    for (const item of group.intervals) {
      const from = instant(item.start),
        to = instant(item.end);
      if (from >= to) return null;
      if (from < end && to > start) intervals.push(item);
    }
    groups.push({
      ...group,
      intervals,
      complete: group.complete && intervals.length === group.intervals.length,
    });
  }
  return { ...result, groups };
}

export function calendarAvailability(
  result: Availability,
  input: CalendarReadInput,
  timeZone?: string,
): FreeBusyProps | null {
  if (!input.start || !input.end) return null;
  const fmt = dates(timeZone);
  const start = instant(input.start),
    end = instant(input.end);
  const first = fmt.dateOf(start),
    last = fmt.dateOf(end - 1n);
  const base = {
    zone: fmt.zone,
    label: fmt.span(first, last),
    range: fmt.range(start, end),
  };
  if (result.kind === "suggestions") {
    const slots = result.slots.map((slot) => ({
      time: fmt.range(instant(slot.start), instant(slot.end), first !== last),
      duration: `${slot.duration_minutes} min`,
    }));
    return {
      ...base,
      kind: result.kind,
      slots,
      omittedCount: result.omitted_count,
      truncated: result.truncated,
    };
  }
  const groups = [];
  for (const group of result.groups) {
    const intervals: CalendarInterval[] = [];
    const percent = (n: bigint) => (100 * Number(n)) / Number(end - start);
    function add(kind: "free" | "busy", from: bigint, to: bigint) {
      intervals.push({
        kind,
        time: fmt.range(from, to, first !== last),
        duration: duration(to - from),
        offset: percent(from - start),
        width: percent(to - from),
      });
    }
    const spans = group.intervals
      .map((item) => ({ from: instant(item.start), to: instant(item.end) }))
      .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
    // Union overlaps in the requested half-open window before deriving gaps.
    let cursor = start;
    let busyStart = start;
    for (const { from, to } of spans) {
      if (to <= cursor || from >= end) continue;
      if (from > cursor) {
        if (cursor > busyStart) add("busy", busyStart, cursor);
        if (group.complete) add("free", cursor, from);
        busyStart = from;
      }
      cursor = to > end ? end : to;
    }
    if (cursor > busyStart) add("busy", busyStart, cursor);
    if (group.complete && cursor < end) add("free", cursor, end);
    groups.push({ complete: group.complete, label: group.label, intervals });
  }
  return { ...base, kind: "busy", groups };
}

/** Google uses an exclusive end for civil dates. Keep the exact wire
 * instants too, so different offsets cannot collapse into an unchanged field. */
export function calendarApprovalTime(start: string, end: string, timeZone?: string) {
  const fmt = dates(timeZone);
  if (start.length === 10) return fmt.span(Date.parse(start), Date.parse(end) - day) + " · All day";
  return (
    fmt.range(instant(start), instant(end), true) + " (" + fmt.zone + ") · " + start + " – " + end
  );
}
