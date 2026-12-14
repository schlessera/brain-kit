/** Offset timestamps are instants. Local MCP arguments without a zone are
 * wall times in Google's account zone, never in the host machine's zone. */
const offset = /(?:Z|[+-]\d{2}:\d{2})$/;
export function calendarRange(start: string, end: string, zone?: string): boolean {
  try {
    if (start.length === 10 && end.length === 10) return Temporal.PlainDate.compare(start, end) < 0;
    if (!zone && (!offset.test(start) || !offset.test(end))) {
      return (
        !offset.test(start) && !offset.test(end) && Temporal.PlainDateTime.compare(start, end) < 0
      );
    }
    const instant = (value: string) =>
      offset.test(value)
        ? Temporal.Instant.from(value)
        : Temporal.PlainDateTime.from(value)
            .toZonedDateTime(zone!, { disambiguation: "reject" })
            .toInstant();
    return Temporal.Instant.compare(instant(start), instant(end)) < 0;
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
