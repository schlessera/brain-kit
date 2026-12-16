/** The host keeps raw ids and pagination tokens. Only a content view adds Google's text. */
import { randomBytes } from "node:crypto";
import {
  CALENDAR_TOOL_NAMES,
  type CalendarReadInput,
  type GoogleError,
} from "@schlessera/brain-common/internal/google-operations";
import { executeCalendarRead } from "@schlessera/brain-common/internal/google-mcp";
import type { GoogleMcpClient, McpValue } from "@schlessera/brain-common/internal/google-mcp";
import {
  CALENDAR_READ_PAYLOAD_SCHEMA,
  GOOGLE_READ_APPROVAL_LIMITS,
  type CalendarReadPayload,
  type GoogleReadApprovalItem,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { CalendarRecord } from "./read-grants.js";

type Event = McpValue<"calendar.events.list">["events"][number];
function cut(text: string, length: number) {
  return text.length <= length ? text : text.slice(0, length).replace(/[\uD800-\uDBFF]$/, "");
}
function itemOf(event: Event): GoogleReadApprovalItem {
  const subject =
    event.summary === undefined
      ? null
      : cut(event.summary, GOOGLE_READ_APPROVAL_LIMITS.subjectChars);
  return {
    known: true,
    subject,
    ...(subject !== null && subject !== event.summary ? { subjectTruncated: true } : {}),
    sender: null,
    date: event.start?.dateTime ?? null,
    ...(event.start?.date ? { allDayStart: event.start.date } : {}),
  };
}

interface CalendarReadContext {
  client: GoogleMcpClient;
  account: string;
  signal?: AbortSignal;
  lookup(handle: string): CalendarRecord | null;
  remember(record: CalendarRecord): void;
  pageToken?: string;
  cursor(token: string): string | null;
}

export async function readCalendar(
  input: CalendarReadInput,
  ctx: CalendarReadContext,
): Promise<CalendarReadPayload | GoogleError> {
  const result = await executeCalendarRead(input, {
    ...ctx,
    calendar: (handle) => handle,
    chars: (result) => JSON.stringify({ ok: true, tool: CALENDAR_TOOL_NAMES.read, result }).length,
    refresh: (handle, calendarId, event) =>
      ctx.remember({ handle, calendarId, eventId: event.id, item: itemOf(event), refresh: true }),
    mint(id, event) {
      const handle = (event ? "ev_" : "cal_") + randomBytes(16).toString("base64url");
      ctx.remember({
        handle,
        calendarId: id,
        eventId: event?.id ?? null,
        item: event ? itemOf(event) : null,
      });
      return handle;
    },
  });
  return "code" in result ? result : CALENDAR_READ_PAYLOAD_SCHEMA.parse(result);
}
