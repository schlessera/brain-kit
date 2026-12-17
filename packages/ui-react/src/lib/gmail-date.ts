import type { GmailDate } from "@schlessera/brain-ui-kit";

interface GmailDateOptions {
  /** Include the 24-hour clock after the date (a message's own date, not a search row's). */
  time?: boolean;
  /** Override the browser's zone, for deterministic tests. */
  timeZone?: string;
  /** Override "now" for the current-year check, for deterministic tests. */
  now?: number;
}

/**
 * A Gmail timestamp as the reader reads it: "Sat 11 Jul 18:02" and
 * "Saturday 11 July 2026, 18:02", in the reader's time zone. The short form
 * names the year only when it is not the reader's current year, so old mail
 * never passes for this year's. `null` when the payload gave no time.
 */
export function gmailDate(iso: string | null, options: GmailDateOptions): GmailDate | null {
  if (iso === null) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const parts = (ms: number) => {
    const format = new Intl.DateTimeFormat("en-GB", {
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const read = Object.fromEntries(format.formatToParts(ms).map((p) => [p.type, p.value]));
    return {
      weekday: read.weekday ?? "",
      day: read.day ?? "",
      month: read.month ?? "",
      year: read.year ?? "",
      clock: `${read.hour ?? ""}:${read.minute ?? ""}`,
    };
  };
  const p = parts(at);
  const thisYear = parts(options.now ?? Date.now()).year;
  // Three letters of the long names: "Sep" stays "Sep", never a locale's "Sept".
  const short = `${p.weekday.slice(0, 3)} ${p.day} ${p.month.slice(0, 3)}${p.year === thisYear ? "" : ` ${p.year}`}${options.time ? ` ${p.clock}` : ""}`;
  return { short, full: `${p.weekday} ${p.day} ${p.month} ${p.year}, ${p.clock}`, iso };
}
