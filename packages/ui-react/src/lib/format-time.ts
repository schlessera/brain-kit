/**
 * A clock time, `HH:MM` on a 24-hour clock in the reader's time zone (#4736):
 * the design's form ("ended 09:41"). Built by padding the hour and the minute,
 * never with the locale's time formatter, whose separator and digits still
 * follow the device locale.
 */
export function clockTime(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * When a far reset happens, in the reader's locale and time zone (#5712):
 * `Thu 09:00` within six days, and the date instead of the weekday beyond
 * that (`12 Jul 09:00`), where a bare weekday would name the wrong week.
 */
export function resetMoment(ms: number, now: number): string {
  const date = new Date(ms);
  const day =
    ms - now > 6 * 86_400_000
      ? date.toLocaleDateString(undefined, { day: "numeric", month: "short" })
      : date.toLocaleDateString(undefined, { weekday: "short" });
  return `${day} ${clockTime(ms)}`;
}

let cachedDateFormatCtor: typeof Intl.DateTimeFormat | null = null;
let cachedDateFormat: Intl.DateTimeFormat | null = null;

function formatLocaleDate(ms: number): string {
  if (cachedDateFormatCtor !== Intl.DateTimeFormat || !cachedDateFormat) {
    cachedDateFormatCtor = Intl.DateTimeFormat;
    cachedDateFormat = new Intl.DateTimeFormat();
  }
  return cachedDateFormat.format(ms);
}

/** Relative timestamp for list rows ("3m ago"); dates beyond a week. */
export function formatRelativeTime(ms: number): string {
  const diff = Date.now() - ms;
  const future = diff < 0;
  const distance = Math.abs(diff);
  if (distance < 60_000) return future ? "in less than a minute" : "just now";
  const minutes = future ? Math.ceil(distance / 60_000) : Math.floor(distance / 60_000);
  if (minutes < 60) return future ? `in ${minutes}m` : `${minutes}m ago`;
  const hours = future ? Math.ceil(distance / 3_600_000) : Math.floor(distance / 3_600_000);
  if (hours < 24) return future ? `in ${hours}h` : `${hours}h ago`;
  const days = future ? Math.ceil(distance / 86_400_000) : Math.floor(distance / 86_400_000);
  if (days < 7) return future ? `in ${days}d` : `${days}d ago`;
  return formatLocaleDate(ms);
}
