/**
 * When a user message was sent, told to the model only when that is news
 * (#5713, docs/decisions/send-time-host-fact.md). The host stamps the time it
 * received the message; a client never supplies it.
 */

/**
 * The host's receipt time of one turn's user message.
 *
 * @experimental Backend toolkit (#5713); may change before 1.0.
 */
export interface TurnSendTime {
  /**
   * Epoch milliseconds when the host received the message. Absent when it is
   * unknown, such as a retained request saved without one: the turn then
   * carries no send time, and none is invented.
   */
  at?: number;
  /**
   * Set when the message reaches the model later than it was sent: a retry of
   * a failed turn, or a follow-up that waited in the session queue.
   * `deliveredAt` is when the host handed it to the backend.
   */
  delayed?: { reason: "retry" | "queued"; deliveredAt: number };
}

/** The last send time a chat delivered, kept beside its prompt context. */
export interface SendTimeMark {
  at: number;
  /** The local date it fell on, `YYYY-MM-DD`, in the zone it was rendered in. */
  date: string;
}

/** The host-context key the line rides under. */
export const SEND_TIME_FACT = "sent";
/** A gap at least this long since the chat's previous user message is news. */
export const SEND_TIME_GAP_MS = 60 * 60 * 1000;

const DELAY_NOTES: Record<NonNullable<TurnSendTime["delayed"]>["reason"], string> = {
  retry: "after a retry",
  queued: "after it waited for the turn before it",
};

function zoneOrUtc(timeZone: string | undefined): string {
  if (!timeZone) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return "UTC";
  }
}

/**
 * `YYYY-MM-DD HH:MM ±HH:MM` in `timeZone`, or in UTC with `+00:00` when the
 * zone is unknown. Never guesses another zone.
 */
export function formatSendTime(
  at: number,
  timeZone: string | undefined,
): { stamp: string; date: string; clock: string; offset: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zoneOrUtc(timeZone),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  ) as Record<string, string>;
  // ICU names a zero offset "GMT" in some builds and "GMT+00:00" in others.
  const offset = (parts.timeZoneName ?? "GMT").replace(/^GMT/, "") || "+00:00";
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const clock = `${parts.hour}:${parts.minute}`;
  return { stamp: `${date} ${clock} ${offset}`, date, clock, offset };
}

/**
 * The send-time line this turn carries, if it is news, and the mark the chat
 * keeps once the turn is delivered. News is the chat's first user message, a
 * local date other than the last delivered one, a gap of at least
 * `SEND_TIME_GAP_MS`, or any delayed delivery, which names when it was
 * delivered. An unknown send time is never news and leaves the mark alone.
 *
 * @experimental Backend toolkit (#5713); may change before 1.0.
 */
export function sendTimeNews(
  sent: TurnSendTime | undefined,
  timeZone: string | undefined,
  last: SendTimeMark | undefined,
): { fact?: string; mark?: SendTimeMark } {
  if (sent?.at === undefined || !Number.isFinite(sent.at)) return {};
  const { stamp, date, offset } = formatSendTime(sent.at, timeZone);
  const mark = { at: sent.at, date };
  if (sent.delayed) {
    const delivered = formatSendTime(sent.delayed.deliveredAt, timeZone);
    // A changed offset (daylight saving) is named, so delivery never reads as before receipt.
    const when =
      delivered.offset !== offset
        ? delivered.stamp
        : delivered.date === date
          ? delivered.clock
          : `${delivered.date} ${delivered.clock}`;
    return {
      fact: `${stamp} (delivered ${when} ${DELAY_NOTES[sent.delayed.reason]})`,
      mark,
    };
  }
  const news = !last || last.date !== date || sent.at - last.at >= SEND_TIME_GAP_MS;
  return news ? { fact: stamp, mark } : { mark };
}
