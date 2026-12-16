/** Google expects named IANA zones, never offsets or date-time strings. */
function formatter(zone: string) {
  if (!/^[A-Za-z][A-Za-z0-9_+./-]{0,127}$/.test(zone)) throw new RangeError();
  return new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" });
}

function offsetAt(zone: Intl.DateTimeFormat, at: number) {
  const name = zone.formatToParts(at).find((part) => part.type === "timeZoneName")?.value;
  if (name === "GMT") return 0;
  const match = name?.match(/^GMT([+-])(\d\d):(\d\d)(?::(\d\d))?$/);
  if (!match) throw new RangeError();
  return (
    (match[1] === "-" ? -1 : 1) *
    (Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] ?? 0)) *
    1000
  );
}

/** Find each offset either side of a possible transition, then round-trip
 * the proposed instant through the zone. Explicit local times have to be
 * unambiguous. The minimum supported Bun lacks Temporal. */
function localMillis(wall: number, zone: Intl.DateTimeFormat, startOfDay = false) {
  const day = 86400000;
  const offsets = new Set([
    offsetAt(zone, wall - day),
    offsetAt(zone, wall),
    offsetAt(zone, wall + day),
  ]);
  const valid = [...offsets].filter((offset) => offsetAt(zone, wall - offset) === offset);
  if (startOfDay) {
    // When midnight repeats, the first occurrence starts the day. When
    // clocks skip midnight, find the transition itself, even if the gap
    // started on the previous date or was less than an hour.
    if (valid.length) return wall - Math.max(...valid);
    let before = wall - day,
      after = wall + day;
    while (after - before > 1) {
      const probe = Math.floor((before + after) / 2);
      if (probe + offsetAt(zone, probe) < wall) before = probe;
      else after = probe;
    }
    return after;
  }
  if (valid.length !== 1) throw new RangeError();
  return wall - valid[0]!;
}

export function calendarMidnight(date: string, zone: string) {
  const at = localMillis(Date.parse(date + "T00:00:00Z"), formatter(zone), true);
  return new Date(at).toISOString().replace(".000Z", "Z");
}

const offset = /(?:Z|[+-]\d{2}:\d{2})$/;
/** Parse whole seconds separately so all nine fractional digits survive.
 * Without a zone or offset the caller can only compare two wall times. */
function nanos(value: string, zone?: Intl.DateTimeFormat) {
  const fraction = value.match(/\.(\d+)/)?.[1] ?? "";
  if (fraction.length > 9) throw new RangeError();
  const whole = value.replace(/\.\d+/, "");
  const absolute = offset.test(whole);
  const ms = Date.parse(absolute ? whole : whole + "Z");
  const at = absolute || !zone ? ms : localMillis(ms, zone);
  return BigInt(at) * 1000000n + BigInt(fraction.padEnd(9, "0"));
}

/** Compare validated Calendar fields. A date never denotes a timed instant. */
export function sameCalendarTime(a: string, b: string): boolean {
  if (a === b) return true;
  if (!offset.test(a) || !offset.test(b)) return false;
  try {
    return nanos(a) === nanos(b);
  } catch {
    return false;
  }
}

export function calendarRange(start?: string, end?: string, zone?: string): boolean {
  try {
    const named = zone === undefined ? undefined : formatter(zone);
    if (start?.length === 10 && end?.length === 10) return start < end;
    if (!named && start && end && offset.test(start) !== offset.test(end)) return false;
    const from = start === undefined ? undefined : nanos(start, named);
    const to = end === undefined ? undefined : nanos(end, named);
    return from === undefined || to === undefined || from < to;
  } catch {
    return false;
  }
}

/** Slot lengths are positive whole minutes. Preserve all nine fractional digits
 * when checking the deprecated endpoints against the nested ones. */
export function calendarSlotMinutes(
  start: string,
  end: string,
  flatStart?: string,
  flatEnd?: string,
): number | null {
  try {
    const from = nanos(start);
    const to = nanos(end);
    if ((flatStart && from !== nanos(flatStart)) || (flatEnd && to !== nanos(flatEnd))) return null;
    const elapsed = to - from;
    const minute = 60_000_000_000n;
    return elapsed > 0n && elapsed % minute === 0n ? Number(elapsed / minute) : null;
  } catch {
    return null;
  }
}

/** Find today's wall date from the owner's zone. Advance the date on the
 * calendar before converting either midnight, even on a 23- or 25-hour day. */
export function calendarDay(now: number, zone: string) {
  const local = new Date(now + offsetAt(formatter(zone), now));
  const date = local.toISOString().slice(0, 10);
  local.setUTCDate(local.getUTCDate() + 1);
  const tomorrow = local.toISOString().slice(0, 10);
  return {
    date,
    tomorrow,
    start: calendarMidnight(date, zone),
    end: calendarMidnight(tomorrow, zone),
  };
}
