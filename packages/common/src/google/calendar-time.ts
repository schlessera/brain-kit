/** Temporal also accepts offsets or a full date-time as a zone. Calendar
 * specifies IANA names, including UTC and names such as Etc/GMT+3. */
export function calendarZone(zone: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+./-]{0,127}$/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Offset timestamps are instants. Local MCP arguments without a zone are
 * wall times in Google's account zone, never in the host machine's zone. */
const offset = /(?:Z|[+-]\d{2}:\d{2})$/;
export function calendarRange(start?: string, end?: string, zone?: string): boolean {
  try {
    if (zone !== undefined && !calendarZone(zone)) return false;
    if (start?.length === 10 && end?.length === 10)
      return Temporal.PlainDate.compare(start, end) < 0;
    function bound(value: string) {
      if (offset.test(value)) return Temporal.Instant.from(value);
      const local = Temporal.PlainDateTime.from(value);
      return zone ? local.toZonedDateTime(zone, { disambiguation: "reject" }).toInstant() : local;
    }
    const from = start === undefined ? undefined : bound(start);
    const to = end === undefined ? undefined : bound(end);
    if (!from || !to) return true;
    if (from instanceof Temporal.PlainDateTime && to instanceof Temporal.PlainDateTime)
      return Temporal.PlainDateTime.compare(from, to) < 0;
    return (
      from instanceof Temporal.Instant &&
      to instanceof Temporal.Instant &&
      Temporal.Instant.compare(from, to) < 0
    );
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
    const from = Temporal.Instant.from(start);
    const to = Temporal.Instant.from(end);
    if ((flatStart && !from.equals(flatStart)) || (flatEnd && !to.equals(flatEnd))) return null;
    const nanos = to.epochNanoseconds - from.epochNanoseconds;
    const minute = 60_000_000_000n;
    return nanos > 0n && nanos % minute === 0n ? Number(nanos / minute) : null;
  } catch {
    return null;
  }
}
