/** A standalone process has no access to a chat's handle table. */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import {
  executeCalendarRead,
  type GoogleMcpClient,
} from "@schlessera/brain-common/internal/google-mcp";
import {
  CALENDAR_LIMITS,
  GMAIL_RESULT_CHARS,
  calendarDay,
  calendarRange,
  calendarBusyIntervals,
  calendarReadOperations,
  decideGoogleCall,
  effectiveGoogleMode,
  googleAccountsMatch,
  readableEventPage,
  type CalendarReadInput,
  type GoogleDecisionFacts,
  type GooglePolicy,
} from "@schlessera/brain-common/internal/google-operations";
import type { GoogleEnvelope } from "./standalone.js";

export type CliCalendarInput = CalendarReadInput & { target: "calendars" | "events" | "freebusy" };
export type CliCalendarOperation = (typeof calendarReadOperations)[CliCalendarInput["target"]];

interface Connection {
  client: GoogleMcpClient;
  account: string;
  policy: GooglePolicy;
  facts: GoogleDecisionFacts;
}

const alias = (prefix: string) => prefix + randomBytes(16).toString("base64url");

// Authenticated, expiring references travel only in command output. No calendar
// ids, page tokens or new database live in the brain or the credential home.
function references(secret: string, brain: string, connection: string) {
  const key = createHmac("sha256", secret)
    .update(JSON.stringify(["calendar-cli-v1", brain, connection]))
    .digest();
  return {
    seal(prefix: string, value: string, purpose: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(purpose));
      const body = cipher.update(JSON.stringify([Date.now() + 3600000, value]));
      return (
        prefix +
        Buffer.concat([iv, body, cipher.final(), cipher.getAuthTag()]).toString("base64url")
      );
    },
    open(prefix: string, handle: string, purpose: string): string | null {
      if (!handle.startsWith(prefix) || handle.length > GMAIL_RESULT_CHARS) return null;
      try {
        const text = handle.slice(prefix.length);
        const bytes = Buffer.from(text, "base64url");
        if (bytes.toString("base64url") !== text || bytes.length <= 28) return null;
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        decipher.setAAD(Buffer.from(purpose));
        decipher.setAuthTag(bytes.subarray(-16));
        const [expiry, value] = JSON.parse(
          Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString(),
        );
        return expiry > Date.now() && typeof value === "string" && value ? value : null;
      } catch {
        return null;
      }
    },
  };
}

export async function standaloneCalendar(
  args: CliCalendarInput,
  { client, account, policy, facts }: Connection,
  binding: { secret: string; brain: string; connection: string },
  print: (value: unknown) => string,
): Promise<GoogleEnvelope> {
  const operation = calendarReadOperations[args.target];
  const refs = references(binding.secret, binding.brain, binding.connection);
  const external = new Map<string, string>();
  const ids = new Map<string, string>();
  // The shared schema checks short, local handles. Each alias below refers to
  // exactly one authenticated CLI value. No caller-supplied host handle works.
  function resolve(handle: string) {
    if (handle === "primary") return handle;
    const id = refs.open("cc_", handle, "calendar");
    if (!id) return "";
    const local = alias("cal_");
    ids.set(local, id);
    external.set(local, handle);
    return local;
  }
  const purpose = JSON.stringify([
    "page",
    operation,
    args.calendar,
    args.start,
    args.end,
    args.view ?? "structured",
    args.limit ?? CALENDAR_LIMITS.page,
  ]);
  const pageToken = args.cursor === undefined ? undefined : refs.open("cp_", args.cursor, purpose);
  const input = {
    ...args,
    ...(args.calendar !== undefined ? { calendar: resolve(args.calendar) } : {}),
    ...(args.calendars ? { calendars: args.calendars.map(resolve) } : {}),
    ...(args.cursor !== undefined ? { cursor: pageToken ? alias("gc_") : "" } : {}),
  };
  const gate = decideGoogleCall(policy, { operation, input }, facts);
  if (gate.outcome !== "admitted")
    return {
      ok: false,
      operation,
      error:
        gate.outcome === "refused"
          ? gate.error
          : {
              code: "policy_denied",
              reason: "needs_card",
              message: "This call needs an approval surface.",
            },
    };
  const result = await executeCalendarRead(input, {
    client,
    account,
    pageToken: pageToken ?? undefined,
    chars: (data) => print({ ok: true, operation, data }).length + 1,
    calendar: (handle) => (handle === "primary" ? handle : external.get(handle)!),
    lookup(handle) {
      const calendarId = ids.get(handle);
      return calendarId ? { calendarId, eventId: null } : null;
    },
    mint(id, event) {
      if (event) return alias("ev_");
      const local = alias("cal_");
      external.set(local, refs.seal("cc_", id, "calendar"));
      return local;
    },
    refresh: () => {},
    cursor: (token) => refs.seal("cp_", token, purpose),
  });
  return "code" in result
    ? { ok: false, operation, error: result }
    : { ok: true, operation, data: result };
}

/** Only an explicit JSON briefing asks for today's primary calendar. A
 * missing zone cannot safely be replaced by the CLI machine's local zone. */
export async function calendarBriefing(
  now: number,
  { client, account, policy, facts }: Connection,
  print: (value: unknown) => string,
) {
  if (
    effectiveGoogleMode(policy, "calendar.events.list", "read").mode !== "allow" ||
    decideGoogleCall(
      policy,
      { operation: "calendar.calendars.list", input: { target: "calendars", view: "content" } },
      facts,
    ).outcome !== "admitted"
  )
    return;
  const pageSize = CALENDAR_LIMITS.page;
  let pageToken: string | undefined;
  let zone: string | undefined;
  // Bound discovery even if a server keeps returning the same continuation.
  for (let page = 0; page < 10; page++) {
    const list = await client.execute("calendar.calendars.list", {
      pageSize,
      ...(pageToken ? { pageToken } : {}),
    });
    if (!list.ok || list.value.calendars.length > pageSize) return;
    const primary = list.value.calendars.find(
      (c) => c.id === "primary" || googleAccountsMatch(account, c.id),
    );
    if (primary) {
      zone = primary.timeZone;
      break;
    }
    pageToken = list.value.nextPageToken;
    if (!pageToken) return;
  }
  if (!zone) return;
  const { date, tomorrow, start, end } = calendarDay(now, zone);
  const input = { target: "events", calendar: "primary", start, end, view: "content" };
  if (
    decideGoogleCall(policy, { operation: "calendar.events.list", input }, facts).outcome !==
    "admitted"
  )
    return;
  const read = await client.execute("calendar.events.list", {
    pageSize,
    startTime: start,
    endTime: end,
  });
  if (!read.ok || !readableEventPage(read.value) || read.value.events.length > pageSize) return;
  const page = read.value;
  if (page.timeZone !== undefined && page.timeZone !== zone) {
    // Google can return different IANA aliases for the same calendar.
    // Compare the actual day we requested, including both boundaries.
    const other = calendarDay(now, page.timeZone);
    if (other.date !== date || other.start !== start || other.end !== end) return;
  }
  let { complete } = calendarBusyIntervals({ ...page, timeZone: zone }, { start, end });
  const events = [];
  for (const item of page.events) {
    // A series start need not be an occurrence. Its coverage is already incomplete above.
    if (item.status === "cancelled" || item.recurrence?.length) continue;
    const from = item.start?.date ?? item.start?.dateTime;
    const to = item.end?.date ?? item.end?.dateTime;
    if (!from || !to) {
      complete = false;
      continue;
    }
    const all_day = !!item.start?.date;
    if (
      !calendarRange(from, all_day ? tomorrow : end) ||
      !calendarRange(all_day ? date : start, to)
    )
      continue;
    const title =
      item.summary?.slice(0, CALENDAR_LIMITS.title).replace(/[\uD800-\uDBFF]$/, "") ?? null;
    events.push({
      start: from,
      end: to,
      all_day,
      untrusted: { title, truncated: title !== null && title !== item.summary },
    });
  }
  const calendar = { date, time_zone: zone, complete, events };
  // Only the optional section counts against the Google result budget.
  // Keep the entire local text and every event, reducing titles together.
  let limit: number = CALENDAR_LIMITS.title;
  while (print({ calendar }).length + 1 > GMAIL_RESULT_CHARS) {
    if (limit === 0) return;
    limit = Math.floor(limit / 2);
    for (const { untrusted } of events) {
      if (untrusted.title === null || untrusted.title.length <= limit) continue;
      untrusted.title = untrusted.title.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
      untrusted.truncated = true;
    }
  }
  return calendar;
}
