import {
  CalendarAgenda,
  CalendarEvent,
  Callout,
  FreeBusy,
  Surface,
  UntrustedText,
  revealInvisibles,
} from "@schlessera/brain-ui-kit";
import type { RendererPack, ToolCallView } from "@schlessera/brain-ui-sdk/client";
import {
  CALENDAR_READ_CONTRACT,
  CALENDAR_TOOL_NAMES,
  GOOGLE_RESULT_SCHEMAS,
  isMixedCalendarFreeBusy,
  type CalendarReadInput,
  type CalendarReadPayload,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { CalendarDays } from "../../icons.js";
import { boundToolNames } from "./bind.js";
import {
  calendarAgenda,
  calendarAvailability,
  calendarEvent,
  checkedAvailability,
} from "./calendar-mapping.js";
import { cachedToolPayload } from "./payload-cache.js";

const read = {
  ...CALENDAR_READ_CONTRACT,
  payload: GOOGLE_RESULT_SCHEMAS[CALENDAR_TOOL_NAMES.read],
};
const unavailable = "Cannot display this Calendar result. The record is incomplete or invalid.";

// The window and the requested view live only in the call. A retained,
// cut or mismatched pair must never expose raw JSON in the card or on copy.
function matches(input: CalendarReadInput, result: CalendarReadPayload) {
  if ((input.view ?? "structured") !== result.view) return false;
  switch (result.kind) {
    case "calendars":
      return input.target === "calendars";
    case "events":
      return input.target === "events" && result.events.every((e) => e.calendar === input.calendar);
    case "event_search":
      return input.target === "search" && result.events.every((e) => e.calendar === "primary");
    case "event":
      return (
        input.target === "event" &&
        input.event === result.event.event &&
        input.calendar === result.event.calendar
      );
    case "suggestions":
      return input.target === "freebusy" && !!input.attendees;
    case "busy":
      return (
        input.target === "freebusy" &&
        result.groups.length === input.calendars?.length &&
        result.groups.every(
          (g, i) =>
            g.calendar === input.calendars?.[i] &&
            (g.label === undefined || g.calendar === "primary"),
        )
      );
  }
}
// MCP can reject the call before the host returns its usual error envelope.
// Match the SDK's validation prefix for this tool. Never display its details.
function mcpValidationFailure(tool: ToolCallView) {
  if (!tool.isError || !tool.output) return false;
  const message = tool.output.replace(/^MCP error -32602: /, "");
  const prefix = `Input validation error: Invalid arguments for tool ${read.name}: `;
  return message.startsWith(prefix) && message.slice(prefix.length).trim().length > 0;
}

function record(tool: ToolCallView) {
  const payload = cachedToolPayload(read, tool);
  const schemaFailure =
    payload === null
      ? mcpValidationFailure(tool)
      : !payload.ok &&
        payload.tool === read.name &&
        payload.error.code === "invalid_input" &&
        payload.error.reason === "schema";
  // A malformed target cannot make either list safe to echo in a refusal.
  if (
    schemaFailure ||
    (tool.input?.calendars !== undefined && tool.input?.attendees !== undefined)
  ) {
    if (!schemaFailure || !isMixedCalendarFreeBusy(tool.input)) return null;
    return {
      ok: false as const,
      error: { message: "Use separate free/busy calls for calendars and attendees." },
    };
  }
  if (!payload || payload.tool !== read.name) return null;
  if (!payload.ok) return payload;
  const input = read.input.safeParse(tool.input);
  if (!input.success || !matches(input.data, payload.result)) return null;
  const result =
    payload.result.kind === "busy" || payload.result.kind === "suggestions"
      ? checkedAvailability(input.data, payload.result)
      : payload.result;
  return result ? { ...payload, input: input.data, result } : null;
}

function Calendars({
  page,
  previous,
}: {
  page: Extract<CalendarReadPayload, { kind: "calendars" }>;
  previous: boolean;
}) {
  return (
    <Surface>
      <h3>Calendars</h3>
      {page.calendars.map((row, i) => {
        const fields = "untrusted" in row ? row.untrusted : null;
        return (
          <div key={i}>
            <strong>{row.calendar === "primary" ? "Primary calendar" : `Calendar ${i + 1}`}</strong>
            {fields && (
              <UntrustedText
                source="Google Calendar"
                text={revealInvisibles(
                  [fields.title, fields.time_zone, fields.description].filter(Boolean).join("\n\n"),
                )}
                truncated={fields.truncated}
              />
            )}
          </div>
        );
      })}
      {previous || page.next_cursor ? (
        <p>Partial results · more calendars may exist.</p>
      ) : (
        !page.calendars.length && <p>No calendars returned.</p>
      )}
    </Surface>
  );
}

function Output({ tool }: { tool: ToolCallView }) {
  const value = record(tool);
  if (!value) return <Callout tone="amber" text={unavailable} />;
  if (!value.ok) return <Callout tone="red" text={revealInvisibles(value.error.message)} />;
  const { input, result } = value;
  switch (result.kind) {
    case "calendars":
      return <Calendars page={result} previous={!!input.cursor} />;
    case "event":
      return <CalendarEvent {...calendarEvent(result)} />;
    case "events":
    case "event_search":
      if (
        result.kind === "event_search" &&
        !result.events.length &&
        !input.cursor &&
        !result.next_cursor
      )
        return <Callout text="No matching events." />;
      return <CalendarAgenda {...calendarAgenda(result, input)} />;
    case "busy":
    case "suggestions": {
      const props = calendarAvailability(result, input);
      return props ? <FreeBusy {...props} /> : <Callout tone="amber" text={unavailable} />;
    }
  }
}

function copyText(tool: ToolCallView) {
  const value = record(tool);
  if (!value) return unavailable;
  if (!value.ok) return revealInvisibles(value.error.message);
  // Never include the request (which can hold attendee addresses), opaque
  // ids or page tokens. Keep the single-event object, only omit its handle.
  return revealInvisibles(
    JSON.stringify(value.result, (key, field) =>
      key === "next_cursor" || key === "calendar" || (key === "event" && typeof field === "string")
        ? undefined
        : field,
    ),
  );
}

export const calendarToolPack: RendererPack = {
  renderers: boundToolNames(read).map((match) => ({
    match,
    icon: CalendarDays,
    label: "Google Calendar",
    Output,
    copyText,
    summary(tool) {
      const value = record(tool);
      if (!value?.ok) return null;
      const result = value.result;
      switch (result.kind) {
        case "busy":
          return "free and busy";
        case "suggestions":
          return "suggested times";
        case "event":
          return "event";
        case "calendars":
          return "calendars";
        case "events":
        case "event_search":
          return `${result.events.length} ${result.events.length === 1 ? "event" : "events"}`;
      }
    },
    meta(tool) {
      const value = record(tool);
      return value?.ok ? `read · ${value.result.view} view` : "read";
    },
  })),
};
