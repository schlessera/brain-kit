import { calendarRange } from "../calendar-time.js";
import { z } from "zod";
import { CALENDAR_LIMITS, calendarAddress, calendarAttendees, calendarQuery } from "../calendar.js";
import { parseGoogleMailbox } from "../address.js";
import {
  GMAIL_DRAFT_INPUT,
  GMAIL_LIMITS,
  GMAIL_SEARCH_INPUT,
  type GoogleOperation,
} from "../catalog.js";
import {
  GMAIL_DRAFT_ID_PATTERN,
  GMAIL_MESSAGE_ID_PATTERN,
  GMAIL_THREAD_ID_PATTERN,
  isGmailLabelId,
  isRfc3339Timestamp,
} from "../ids.js";
import type { outputs } from "./codecs.js";

/**
 * The write tools' arguments (#4213, #4214), from Google's public reference;
 * their live shapes are NOT-CHECKED until a disposable account exists. Plain
 * addresses only, never an `htmlBody` or `attachments`, and `create_draft` and
 * `send_message` always say `includeSignature: false`. Every list and text
 * `update_draft` takes is non-empty: it keeps a field sent empty, so no input
 * here can clear one. A subject and a body meet the tool input's own text
 * rules (one line without control characters; plain text), whoever composed
 * them: a reply's subject and a forward's quote come from Google's text, not
 * the model's input. `send_message` takes explicit fields only: never a
 * `draftId`, which sends whatever the draft holds at send time, and never a
 * `replyToMessageId`, whose effect on the sent body the reference does not
 * state; a reply joins its thread by `replyThreadId`. `trash_message` and
 * `untrash_message` (an undo's, #6003) take one message id.
 */
function writeTools() {
  const plain = z
    .string()
    .min(3)
    .max(GMAIL_LIMITS.mailboxChars)
    .refine((value) => {
      const parsed = parseGoogleMailbox(value);
      return parsed.ok && parsed.mailbox.display_name === null && parsed.mailbox.address === value;
    }, "must be one plain email address");
  const addresses = z.array(plain).min(1).max(GMAIL_LIMITS.recipientsPerField);
  // The tool cannot add or remove TRASH or SPAM.
  const labels = z
    .array(
      z
        .string()
        .max(80)
        .refine(
          (id) => isGmailLabelId(id) && id !== "TRASH" && id !== "SPAM",
          "must be a label id other than TRASH and SPAM",
        ),
    )
    .min(1)
    .max(GMAIL_LIMITS.labelChangesPerCall);
  const messageId = z.string().regex(GMAIL_MESSAGE_ID_PATTERN);
  const subject = GMAIL_DRAFT_INPUT.shape.subject.unwrap();
  const text = GMAIL_DRAFT_INPUT.shape.body.unwrap();
  const body = text.min(1);
  return {
    update_message_labels: z
      .strictObject({
        messageId,
        addLabelIds: labels.optional(),
        removeLabelIds: labels.optional(),
      })
      .refine(
        (value) => value.addLabelIds !== undefined || value.removeLabelIds !== undefined,
        "add or remove at least one label",
      ),
    create_draft: z.strictObject({
      to: addresses.optional(),
      cc: addresses.optional(),
      bcc: addresses.optional(),
      subject: subject.optional(),
      body: text,
      replyToMessageId: messageId.optional(),
      includeSignature: z.literal(false),
    }),
    update_draft: z
      .strictObject({
        draftId: z.string().regex(GMAIL_DRAFT_ID_PATTERN),
        to: addresses.optional(),
        cc: addresses.optional(),
        bcc: addresses.optional(),
        subject: subject.optional(),
        body: body.optional(),
      })
      .refine((value) => Object.keys(value).length > 1, "change at least one field"),
    // `to` is required: the reference requires it whenever no draftId is sent, and none ever is.
    send_message: z.strictObject({
      to: addresses,
      cc: addresses.optional(),
      bcc: addresses.optional(),
      subject: subject.optional(),
      body: text,
      replyThreadId: z.string().regex(GMAIL_THREAD_ID_PATTERN).optional(),
      includeSignature: z.literal(false),
    }),
    trash_message: z.strictObject({ messageId }),
    untrash_message: z.strictObject({ messageId }),
  };
}

// The subset of public tool arguments that these catalog operations send. Raw MIME is unavailable.
const format = z.enum(["METADATA_ONLY", "FULL_CONTENT", "PLAIN_TEXT", "MINIMAL"]).optional();
const gmailTools = {
  search_threads: z.strictObject({
    query: GMAIL_SEARCH_INPUT.shape.query,
    pageSize: z.int().min(1).max(GMAIL_LIMITS.searchMax).default(GMAIL_LIMITS.searchDefault),
    // The spike observed this view; it applies Google's omissions (spam, suspected prompt
    // injection and others), which the ids-only view's counts may not.
    pageToken: z.string().min(1).optional(),
    view: z.literal("THREAD_VIEW_MINIMAL").default("THREAD_VIEW_MINIMAL"),
  }),
  get_thread: z.strictObject({
    threadId: z.string().regex(GMAIL_THREAD_ID_PATTERN),
    messageFormat: format,
  }),
  get_message: z.strictObject({
    messageId: z.string().regex(GMAIL_MESSAGE_ID_PATTERN),
    messageFormat: format,
  }),
  get_draft: z.strictObject({
    draftId: z.string().regex(GMAIL_DRAFT_ID_PATTERN),
    messageFormat: format,
  }),
  list_labels: z.strictObject({}),
  ...writeTools(),
};
const page = {
  pageSize: z.int().min(1).max(250).optional(),
  pageToken: z.string().min(1).optional(),
};
const calendarId = z.string().min(1).optional();
const time = z.iso.datetime({ offset: true, local: true });
const timeZone = z.string().min(1).max(128).optional();
// Omission defaults to ALL or, for a reply, EXTERNAL_ONLY.
const eventTarget = { calendarId, notificationLevel: z.enum(["NONE", "EXTERNAL_ONLY", "ALL"]) };
const invitees = z
  .array(z.strictObject({ email: calendarAddress }))
  .min(1)
  .max(CALENDAR_LIMITS.attendees)
  .refine((rows) => calendarAttendees.safeParse(rows.map((row) => row.email)).success);
const eventFields = {
  addGoogleMeetUrl: z.literal(false),
  description: z.string().max(CALENDAR_LIMITS.description).optional(),
  location: z.string().max(CALENDAR_LIMITS.location).optional(),
  visibility: z.enum(["default", "private", "public"]).optional(),
};
const eventTitle = z
  .string()
  .min(1)
  .max(CALENDAR_LIMITS.title)
  .refine((s) => s.trim().length > 0);
const eventTime = z
  .string()
  .refine((value) => z.iso.date().safeParse(value).success || isRfc3339Timestamp(value));
function validTimes({
  startTime: start,
  endTime: end,
  allDay,
}: {
  startTime?: string;
  endTime?: string;
  allDay?: boolean;
}) {
  if (start === undefined && end === undefined) return allDay === undefined;
  return (
    !!start &&
    !!end &&
    allDay === (start.length === 10) &&
    (end.length === 10) === allDay &&
    calendarRange(start, end)
  );
}
const calendarTools = {
  create_event: z
    .strictObject({
      ...eventTarget,
      ...eventFields,
      attendees: invitees.optional(),
      summary: eventTitle,
      startTime: eventTime,
      endTime: eventTime,
      allDay: z.boolean(),
    })
    .refine(validTimes),
  update_event: z
    .strictObject({
      ...eventTarget,
      ...eventFields,
      eventId: z.string().min(1),
      addedAttendees: invitees.optional(),
      removedAttendeeEmails: calendarAttendees.min(1).optional(),
      summary: eventTitle.optional(),
      startTime: eventTime.optional(),
      endTime: eventTime.optional(),
      allDay: z.boolean().optional(),
    })
    .refine(validTimes)
    .refine((args) =>
      [
        args.summary,
        args.description,
        args.location,
        args.visibility,
        args.startTime,
        args.addedAttendees,
        args.removedAttendeeEmails,
      ].some((value) => value !== undefined),
    ),
  delete_event: z.strictObject({ ...eventTarget, eventId: z.string().min(1) }),
  respond_to_event: z.strictObject({
    ...eventTarget,
    eventId: z.string().min(1),
    responseStatus: z.enum(["accepted", "tentative", "declined"]),
    responseComment: z.string().max(CALENDAR_LIMITS.comment).optional(),
  }),
  list_calendars: z.strictObject(page),
  list_events: z
    .strictObject({
      ...page,
      calendarId,
      startTime: time.optional(),
      endTime: time.optional(),
      timeZone,
    })
    .refine(({ startTime, endTime, timeZone }) => calendarRange(startTime, endTime, timeZone)),
  search_events: z.strictObject({
    ...page,
    pageSize: z.int().min(1).max(50).optional(),
    query: calendarQuery,
  }),
  get_event: z.strictObject({ calendarId, eventId: z.string().min(1) }),
  suggest_time: z
    .strictObject({
      attendeeEmails: calendarAttendees.min(1),
      startTime: time,
      endTime: time,
      timeZone,
      durationMinutes: z.int().min(1).max(1440).optional(),
    })
    .refine(({ startTime, endTime, timeZone }) => calendarRange(startTime, endTime, timeZone)),
};
const tools = { ...gmailTools, ...calendarTools };
export const operations = {
  "calendar.calendars.list": "list_calendars",
  "calendar.events.list": "list_events",
  "calendar.events.search": "search_events",
  "calendar.events.get": "get_event",
  "calendar.freebusy": "suggest_time",
  "gmail.search": "search_threads",
  "gmail.thread.get": "get_thread",
  "gmail.message.get": "get_message",
  "gmail.draft.get": "get_draft",
  "gmail.labels.list": "list_labels",
} as const satisfies Partial<Record<GoogleOperation, keyof typeof tools>>;
export type McpReadOperation = keyof typeof operations;
type Tool = keyof typeof tools;
/** The read tools: what Google's read approval can name. */
export type McpReadTool = (typeof operations)[McpReadOperation];
export type McpInput<O extends McpReadOperation> = z.input<(typeof tools)[(typeof operations)[O]]>;
export type McpValue<O extends McpReadOperation> = z.output<
  (typeof outputs)[(typeof operations)[O]]
>;
export const inputFor = <T extends Tool>(tool: T) => tools[tool];
/** Only write tools may use the single-dispatch path. */
const MCP_WRITE_TOOLS = [
  "create_event",
  "update_event",
  "delete_event",
  "respond_to_event",
  "update_message_labels",
  "create_draft",
  "update_draft",
  "send_message",
  "trash_message",
  "untrash_message",
] as const satisfies readonly Tool[];
export type McpWriteTool = (typeof MCP_WRITE_TOOLS)[number];
export type McpWriteInput<T extends McpWriteTool> = z.input<(typeof tools)[T]>;
export type McpWriteValue<T extends McpWriteTool> = z.output<(typeof outputs)[T]>;
export const isMcpWriteTool = (value: unknown): value is McpWriteTool =>
  (MCP_WRITE_TOOLS as readonly unknown[]).includes(value);

export type HeaderParameter = { field: string; header: string };
export type Catalog = Map<Tool, HeaderParameter[]>;

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Restrictive keywords we cannot establish compatibility for make only this tool unavailable.
// Description, titles and other annotations have no bearing on the accepted arguments.
const annotations = new Set([
  "description",
  "title",
  "default",
  "examples",
  "deprecated",
  "$schema",
  "$id",
  "readOnly",
  "writeOnly",
]);
function compatibleKeys(schema: Record<string, unknown>, supported: string[]): boolean {
  return Object.keys(schema).every(
    (k) => annotations.has(k) || k.startsWith("x-") || supported.includes(k),
  );
}

/** A live scalar property accepts everything ours sends: the same type, and no narrower bound, format or pattern. */
function scalarCompatible(
  expected: Record<string, unknown>,
  live: Record<string, unknown>,
): boolean {
  if (
    !compatibleKeys(live, [
      "type",
      "enum",
      "format",
      "minimum",
      "maximum",
      "minLength",
      "maxLength",
      "pattern",
    ])
  )
    return false;
  if (expected.type !== live.type && !(expected.type === "integer" && live.type === "number"))
    return false;
  if (
    live.format !== undefined &&
    !(
      expected.type === "integer" &&
      (live.format === "int32" || live.format === "int64") &&
      typeof expected.minimum === "number" &&
      expected.minimum >= 0 &&
      typeof expected.maximum === "number" &&
      expected.maximum <= 2_147_483_647
    )
  )
    return false;
  const values = expected.enum ?? (expected.const === undefined ? undefined : [expected.const]);
  if (
    live.enum !== undefined &&
    (!Array.isArray(live.enum) ||
      !Array.isArray(values) ||
      !values.every((v) => (live.enum as unknown[]).includes(v)))
  )
    return false;
  if (live.pattern !== undefined && live.pattern !== expected.pattern) return false;
  for (const key of ["minimum", "minLength"] as const) {
    if (
      live[key] !== undefined &&
      (typeof live[key] !== "number" ||
        live[key] >
          (typeof expected[key] === "number" ? expected[key] : key === "minLength" ? 0 : -Infinity))
    )
      return false;
  }
  for (const key of ["maximum", "maxLength"] as const) {
    if (
      live[key] !== undefined &&
      (typeof live[key] !== "number" ||
        live[key] < (typeof expected[key] === "number" ? expected[key] : Infinity))
    )
      return false;
  }
  return true;
}

// Calendar sends one field per attendee. A live schema may define that
// object inline or through one local definition. Never resolve external refs.
function attendeeCompatible(live: Record<string, unknown>, defs: unknown): boolean {
  if (typeof live.$ref === "string") {
    const name = /^#\/\$defs\/([A-Za-z0-9_.-]+)$/.exec(live.$ref)?.[1];
    if (
      !name ||
      !compatibleKeys(live, ["$ref"]) ||
      live["x-mcp-header"] !== undefined ||
      !object(defs) ||
      !Object.hasOwn(defs, name)
    )
      return false;
    const target = defs[name];
    if (!object(target)) return false;
    live = target;
  }
  const required = live.required === undefined ? [] : live.required;
  return (
    live.type === "object" &&
    compatibleKeys(live, ["type", "properties", "required", "additionalProperties"]) &&
    live["x-mcp-header"] === undefined &&
    Array.isArray(required) &&
    required.length <= 1 &&
    required.every((key) => key === "email") &&
    object(live.properties) &&
    object(live.properties.email) &&
    live.properties.email["x-mcp-header"] === undefined &&
    scalarCompatible({ type: "string" }, live.properties.email)
  );
}

/** A list is never mirrored into a header. */
function listCompatible(
  expected: Record<string, unknown>,
  live: Record<string, unknown>,
  defs: unknown,
): boolean {
  if (
    !compatibleKeys(live, ["type", "items", "minItems", "maxItems"]) ||
    live.type !== "array" ||
    live["x-mcp-header"] !== undefined
  )
    return false;
  if (
    !object(expected.items) ||
    !object(live.items) ||
    !(expected.items.type === "object"
      ? attendeeCompatible(live.items, defs)
      : scalarCompatible(expected.items, live.items)) ||
    live.items["x-mcp-header"] !== undefined
  )
    return false;
  if (
    live.minItems !== undefined &&
    (typeof live.minItems !== "number" ||
      live.minItems > (typeof expected.minItems === "number" ? expected.minItems : 0))
  )
    return false;
  return (
    live.maxItems === undefined ||
    (typeof live.maxItems === "number" &&
      live.maxItems >= (typeof expected.maxItems === "number" ? expected.maxItems : Infinity))
  );
}

function headersFor(name: Tool, schema: unknown): HeaderParameter[] | undefined {
  // Only the fields we send are judged. The sole supported reference is
  // the Calendar attendee item checked by attendeeCompatible.
  if (
    !object(schema) ||
    schema.type !== "object" ||
    !compatibleKeys(schema, ["type", "properties", "required", "additionalProperties", "$defs"])
  )
    return;
  const props = schema.properties === undefined ? {} : schema.properties;
  const required = schema.required === undefined ? [] : schema.required;
  if (!object(props) || !Array.isArray(required)) return;
  const ours = z.toJSONSchema(tools[name], { io: "output", unrepresentable: "any" });
  if (!required.every((key) => typeof key === "string" && ours.required?.includes(key))) return;
  const headers: HeaderParameter[] = [];
  for (const [field, expected] of Object.entries(ours.properties ?? {})) {
    const live = props[field];
    if (!object(expected) || !object(live)) return;
    if (expected.type === "array") {
      if (!listCompatible(expected, live, schema.$defs)) return;
      continue;
    }
    if (!scalarCompatible(expected, live)) return;
    const header = live["x-mcp-header"];
    if (header !== undefined) {
      if (
        typeof header !== "string" ||
        !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(header) ||
        headers.some((p) => p.header.toLowerCase() === header.toLowerCase())
      )
        return;
      headers.push({ field, header });
    }
  }
  return headers;
}

/**
 * The tools the host may call on `server`, in allow-list order: the only tools `readCatalog` keeps, and what an
 * operator's catalog check compares Google's live list with (#5604, `checkGoogleMcpCatalog`).
 */
export function mcpAllowedTools(server: "gmail" | "calendar"): readonly Tool[] {
  if (server === "gmail") return Object.keys(gmailTools) as Tool[];
  if (server === "calendar") return Object.keys(calendarTools) as Tool[];
  return [];
}

/**
 * The allow-listed tools a server's catalog lacks (#5599 item 33), in
 * allow-list order: absent from its `tools/list`, listed twice, or listed in a
 * shape `readCatalog` drops.
 */
export function catalogMissing(server: "gmail" | "calendar", catalog: Catalog): Tool[] {
  return mcpAllowedTools(server).filter((name) => !catalog.has(name));
}

export function readCatalog(server: "gmail" | "calendar", entries: unknown[]): Catalog {
  const catalog: Catalog = new Map();
  const seen = new Set<Tool>();
  const allowed = mcpAllowedTools(server);
  for (const entry of entries) {
    if (!object(entry) || typeof entry.name !== "string" || !allowed.includes(entry.name as Tool))
      continue;
    const name = entry.name as Tool;
    const headers = headersFor(name, entry.inputSchema);
    if (!seen.has(name) && headers) catalog.set(name, headers);
    else catalog.delete(name);
    seen.add(name);
  }
  return catalog;
}
