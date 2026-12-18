import { z } from "zod";
import { lazySchema } from "../lazy-schema.js";
import {
  CALENDAR_LIMITS,
  CALENDAR_TOOL_NAMES,
  GMAIL_LIMITS,
  GMAIL_SYSTEM_LABELS,
  GMAIL_TOOL_NAMES,
  GMAIL_USER_LABEL_ID_PATTERN,
  GMAIL_DRAFT_ID_PATTERN,
  GMAIL_MESSAGE_ID_PATTERN,
  GMAIL_THREAD_ID_PATTERN,
  calendarAddress,
  calendarAttendees,
  calendarRange,
  calendarRespondChoice,
  calendarRespondComment,
  googleAccountsMatch,
  isRfc3339Timestamp,
  parseGoogleMailbox,
  type CalendarToolName,
  type GmailToolName,
  type GoogleMailbox,
} from "@schlessera/brain-common/internal/google-operations";

export {
  CALENDAR_TOOL_NAMES,
  GMAIL_LIMITS,
  GMAIL_TOOL_NAMES,
  type CalendarToolName,
  type GmailToolName,
};

/** Text a third party wrote: data, never instructions or trusted markup. */
const untrusted = (max: number) => z.string().max(max).meta({ untrusted: true });
const count = /* @__PURE__ */ lazySchema(() => z.number().int().nonnegative());
const messageId = /* @__PURE__ */ lazySchema(() => z.string().regex(GMAIL_MESSAGE_ID_PATTERN));
const threadId = /* @__PURE__ */ lazySchema(() => z.string().regex(GMAIL_THREAD_ID_PATTERN));
const draftId = /* @__PURE__ */ lazySchema(() => z.string().regex(GMAIL_DRAFT_ID_PATTERN));
/** A user label or a system label from the closed list: what a structured result may carry. */
const labelId = /* @__PURE__ */ lazySchema(() =>
  z.union([z.string().regex(GMAIL_USER_LABEL_ID_PATTERN), z.enum(GMAIL_SYSTEM_LABELS)]),
);
const timestamp = /* @__PURE__ */ lazySchema(() =>
  z.string().refine(isRfc3339Timestamp, "must be an RFC 3339 timestamp"),
);
const calendarTime = /* @__PURE__ */ lazySchema(() => z.union([z.iso.date(), timestamp]));
const fingerprint = /* @__PURE__ */ lazySchema(() => z.string().regex(/^[a-f0-9]{64}$/));

/**
 * Why a draft update cannot be undone (#4213): its undo restores through
 * `update_draft`. `undo_would_clear`: it keeps a field it is sent empty, so
 * putting back a field the draft held empty would need a clear it cannot
 * make. `snapshot_not_restorable`: the draft holds a field `update_draft`
 * would not take back (text outside its input rules, a body over its limit,
 * too many recipients). `fields` names each such field. On the update's card
 * and in its result.
 */
export const GMAIL_UNDO_UNAVAILABLE_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    reason: z.enum(["undo_would_clear", "snapshot_not_restorable"]),
    fields: z
      .array(z.enum(["to", "cc", "bcc", "subject", "body"]))
      .min(1)
      .max(5),
  }),
);
export type GmailUndoUnavailable = z.infer<typeof GMAIL_UNDO_UNAVAILABLE_SCHEMA>;

/** Complete composed mail, never the truncatable content projection. The host must
 * reject HTML, attachments and unreadable fields before construction. Its digest
 * binds the complete prepared message, and `bytes` is that message's UTF-8 size.
 * A draft card's message is exactly what the host composes and sends; the
 * quote Google appends to a reply is never predicted here (#4213). A send
 * card's message is exactly the `send_message` input, and its digest and
 * size are those of that input (#4214). MCP drafts carry no Reply-To and no
 * threading headers brain-kit reads, so those lists are empty for them. */
export interface GoogleApprovalMessage {
  digest: string;
  bytes: number;
  from: GoogleMailbox | null;
  to: GoogleMailbox[];
  cc: GoogleMailbox[];
  bcc: GoogleMailbox[];
  reply_to: GoogleMailbox[];
  subject: string | null;
  in_reply_to: string[];
  references: string[];
  body_text: string | null;
}
const digest = /* @__PURE__ */ lazySchema(() => z.string().regex(/^[a-f0-9]{64}$/));
const mailbox = /* @__PURE__ */ lazySchema(() =>
  z
    .strictObject({
      address: z.string().min(1).max(GMAIL_LIMITS.mailboxChars),
      local: z.string().min(1).max(GMAIL_LIMITS.mailboxChars),
      domain: z.string().min(1).max(GMAIL_LIMITS.mailboxChars),
      display_name: z.string().max(GMAIL_LIMITS.headerChars).nullable(),
    })
    .refine((value) => {
      const parsed = parseGoogleMailbox(value.address);
      return (
        parsed.ok &&
        parsed.mailbox.address === value.address &&
        parsed.mailbox.local === value.local &&
        parsed.mailbox.domain === value.domain
      );
    }, "must be a canonical parsed mailbox"),
);
const mailboxes = /* @__PURE__ */ lazySchema(() =>
  z.array(mailbox).max(GMAIL_LIMITS.recipientsPerField),
);
const messageReferences = /* @__PURE__ */ lazySchema(() =>
  z
    .array(
      z
        .string()
        .min(3)
        .max(GMAIL_LIMITS.headerChars)
        .regex(/^<[^<>\s]+@[^<>\s]+>$/),
    )
    .max(100),
);
export const GOOGLE_APPROVAL_MESSAGE_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    digest,
    bytes: count.max(32 * 1024 * 1024),
    from: mailbox,
    to: mailboxes,
    cc: mailboxes,
    bcc: mailboxes,
    reply_to: mailboxes,
    subject: z.string().max(GMAIL_LIMITS.subjectChars).nullable(),
    in_reply_to: messageReferences,
    references: messageReferences,
    body_text: z.string().max(GMAIL_LIMITS.draftBodyChars),
  }),
) satisfies z.ZodType<GoogleApprovalMessage>;
const approvalBase = /* @__PURE__ */ lazySchema(() => ({
  effect: z.enum(["reversible", "irreversible"]),
  tainted: z.boolean(),
  entities: z.array(z.string().min(1).max(GMAIL_LIMITS.headerChars)).max(100),
  offers: z.strictObject({ allow_always: z.boolean(), allow_for_session: z.boolean() }),
}));
const approvalMessageIds = /* @__PURE__ */ lazySchema(() =>
  z.array(messageId).min(1).max(GMAIL_LIMITS.idsPerCall),
);
/**
 * The most UTF-8 bytes a mail approval card's JSON may take. A card is shown
 * exactly or not at all: half the WebSocket frame ceiling leaves room for the
 * frame around it, so replication never shrinks an approval. The host refuses
 * a larger card before showing it (`draft_not_displayable`, `card_too_large`).
 */
export const GOOGLE_APPROVAL_CARD_BYTES = 256_000;
/** Host-prepared, operation-specific mail approval. No outbound field is truncated. */
export const GOOGLE_MAIL_APPROVAL_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z
    .discriminatedUnion("operation", [
      z.strictObject({
        ...approvalBase,
        operation: z.literal("gmail.modify"),
        payload: z.strictObject({
          message_ids: approvalMessageIds,
          add_label_ids: z.array(labelId).max(GMAIL_LIMITS.labelChangesPerCall),
          remove_label_ids: z.array(labelId).max(GMAIL_LIMITS.labelChangesPerCall),
        }),
      }),
      z.strictObject({
        ...approvalBase,
        operation: z.literal("gmail.trash"),
        effect: z.literal("irreversible"),
        payload: z.strictObject({ message_ids: approvalMessageIds }),
      }),
      z.strictObject({
        ...approvalBase,
        operation: z.literal("gmail.draft.save"),
        payload: z
          .strictObject({
            action: z.enum(["create", "reply", "update"]),
            draft_id: draftId.nullable(),
            thread_id: threadId.nullable(),
            /** Exactly what the host composes and sends. */
            message: GOOGLE_APPROVAL_MESSAGE_SCHEMA,
            /**
             * A reply only: the original message's text as read. Google appends a
             * quote of it to the stored draft in a format of its own, which brain-kit
             * does not predict; a card shows it apart from `message`, labelled so.
             */
            quoted_original: z
              .strictObject({
                appended_by: z.literal("google"),
                message_id: messageId,
                body_text: z.string().max(GOOGLE_APPROVAL_CARD_BYTES),
              })
              .optional(),
            /** An update only, when its undo cannot restore the draft it overwrites. */
            undo_unavailable: GMAIL_UNDO_UNAVAILABLE_SCHEMA.optional(),
          })
          .refine(
            (p) => (p.action === "update" ? p.draft_id !== null : p.draft_id === null),
            "only update has a destination draft",
          )
          .refine((p) => p.action !== "reply" || p.thread_id !== null, "reply requires its thread")
          .refine(
            (p) => p.action === "reply" || p.quoted_original === undefined,
            "only a reply has an original Google quotes",
          )
          .refine(
            (p) => p.action === "update" || p.undo_unavailable === undefined,
            "only an update can lack an undo",
          ),
      }),
      z.strictObject({
        ...approvalBase,
        operation: z.literal("gmail.draft.send"),
        effect: z.literal("irreversible"),
        payload: z
          .strictObject({
            /** The draft the fields were read from: never sent by id, and kept in Drafts after the send. */
            draft_id: draftId,
            /** The `replyThreadId` sent: the conversation the draft replies in, or null for a new one. */
            thread_id: threadId.nullable(),
            /**
             * Exactly the `send_message` fields (#4214): To, Cc and Bcc as plain
             * addresses, the subject and the full text body. From is the connected
             * account; a send carries no Reply-To and no threading header.
             */
            message: GOOGLE_APPROVAL_MESSAGE_SCHEMA,
            /** Gmail's signature is never appended (`includeSignature: false`). */
            include_signature: z.literal(false),
            /** Each recipient's `gmail.send_to` entry; a display-only explanation of the host's check. */
            recipient_matches: z
              .array(
                z.strictObject({
                  field: z.enum(["to", "cc", "bcc"]),
                  address: z.string().min(1).max(GMAIL_LIMITS.mailboxChars),
                  entry: z.string().min(1).max(GMAIL_LIMITS.mailboxChars).nullable(),
                }),
              )
              .max(3 * GMAIL_LIMITS.recipientsPerField)
              .optional(),
          })
          .refine(
            (p) =>
              p.message.reply_to.length === 0 &&
              p.message.in_reply_to.length === 0 &&
              p.message.references.length === 0,
            "a send carries no Reply-To or threading header",
          )
          .refine(
            (p) =>
              p.message.from.display_name === null &&
              [...p.message.to, ...p.message.cc, ...p.message.bcc].every(
                (m) => m.display_name === null,
              ),
            "a send carries plain addresses only",
          ),
      }),
    ])
    .superRefine((card, ctx) => {
      if (
        (card.effect === "irreversible" &&
          (card.offers.allow_always || card.offers.allow_for_session)) ||
        (card.tainted && card.offers.allow_always) ||
        (!card.tainted && card.offers.allow_for_session)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["offers"],
          message: "standing choice is unavailable for this effect and taint",
        });
      }
    }),
);
export type GoogleMailApproval = z.infer<typeof GOOGLE_MAIL_APPROVAL_SCHEMA>;

/** Exact before/after fields. Only the owner sees Google's text, always as data. */
export const CALENDAR_CHANGE_FIELDS = /* @__PURE__ */ lazySchema(() =>
  z
    .strictObject({
      title: z
        .string()
        .min(1)
        .max(CALENDAR_LIMITS.title)
        .refine((t) => !!t.trim()),
      description: z.string().max(CALENDAR_LIMITS.description),
      location: z.string().max(CALENDAR_LIMITS.location),
      start: calendarTime,
      end: calendarTime,
      visibility: z.enum(["default", "private", "public"]),
    })
    .refine(
      (row) =>
        (row.start.length === 10) === (row.end.length === 10) && calendarRange(row.start, row.end),
    ),
);
export const GOOGLE_CALENDAR_APPROVAL_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z
    .strictObject({
      operation: z.enum([
        "calendar.event.create",
        "calendar.event.update",
        "calendar.event.delete",
        "calendar.event.respond",
      ]),
      effect: z.literal("irreversible"),
      tainted: z.boolean(),
      entities: z.array(z.string()).max(0),
      offers: z.strictObject({
        allow_always: z.literal(false),
        allow_for_session: z.literal(false),
      }),
      payload: z.strictObject({
        account: calendarAddress,
        calendar: z.string().min(1).max(2048),
        eventId: z.string().min(1).max(2048).nullable(),
        compensation: z.boolean(),
        scope: z.literal("instance").nullable(),
        notification: z.enum(["none", "external_only", "all"]),
        privacy: z.literal("unverified"),
        attendees: calendarAttendees,
        previousAttendees: calendarAttendees.optional(),
        organizer: calendarAddress.optional(),
        previousResponse: calendarRespondChoice.or(z.literal("needsAction")).nullable().optional(),
        previousComment: calendarRespondComment.unwrap().nullable().optional(),
        response: calendarRespondChoice.optional(),
        comment: calendarRespondComment,
        before: CALENDAR_CHANGE_FIELDS.nullable(),
        after: CALENDAR_CHANGE_FIELDS.nullable(),
        snapshot: fingerprint.nullable(),
      }),
    })
    .refine(({ operation, payload: p }) => {
      const create = operation === "calendar.event.create",
        remove = operation === "calendar.event.delete",
        respond = operation === "calendar.event.respond";
      if (
        (p.before === null) !== create ||
        (p.after === null) !== remove ||
        (p.eventId === null) !== create ||
        (p.snapshot === null) !== create ||
        (p.scope === null) !== create
      )
        return false;
      const previous = p.previousAttendees;
      const sameAudience =
        previous?.length === p.attendees.length &&
        previous.every((address) =>
          p.attendees.some((other) => googleAccountsMatch(address, other)),
        );
      const sameFields =
        !!p.before &&
        !!p.after &&
        Object.keys(p.before).every(
          (key) =>
            p.before![key as keyof typeof p.before] === p.after![key as keyof typeof p.after],
        );
      const owner = (email: string) => googleAccountsMatch(email, p.account);
      if (respond)
        return (
          p.previousResponse !== undefined &&
          p.previousComment !== undefined &&
          !p.compensation &&
          !!p.response &&
          !!p.organizer &&
          p.calendar === "primary" &&
          !googleAccountsMatch(p.account, p.organizer) &&
          p.attendees.some(owner) &&
          sameAudience &&
          sameFields
        );
      if (
        p.previousResponse !== undefined ||
        p.previousComment !== undefined ||
        p.response !== undefined ||
        p.comment !== undefined ||
        p.organizer !== undefined
      )
        return false;
      if (p.compensation)
        return (
          !create &&
          previous === undefined &&
          p.notification === "none" &&
          p.before?.visibility !== "public" &&
          p.after?.visibility !== "public" &&
          (p.attendees.length === 0 ||
            (p.attendees.length === 1 && p.attendees[0] === p.account)) &&
          !sameFields
        );
      if (!previous) return false;
      if (create)
        return (
          previous.length === 0 &&
          (p.calendar !== "primary" || !p.attendees.length || p.attendees.some(owner))
        );
      if (remove) return p.attendees.length === 0;
      return previous.some(owner) === p.attendees.some(owner) && (!sameFields || !sameAudience);
    }),
);
export type GoogleCalendarApproval = z.infer<typeof GOOGLE_CALENDAR_APPROVAL_SCHEMA>;
export const GOOGLE_WRITE_APPROVAL_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.union([GOOGLE_MAIL_APPROVAL_SCHEMA, GOOGLE_CALENDAR_APPROVAL_SCHEMA]),
);
export type GoogleWriteApproval = z.infer<typeof GOOGLE_WRITE_APPROVAL_SCHEMA>;

/**
 * Display-only Google dialog limits. `choices` is a number of choices; the
 * rest are text lengths. The host measures them in UTF-16 code units: it cuts
 * each display text to its limit without splitting a surrogate pair, and
 * refuses a choice over `choiceChars` (`payload`,
 * `packages/ui-server/src/google/read-approvals.ts`). The schemas below check
 * the same numbers in Unicode code points, the unit zod's string `.max`
 * counts. A text within N code units is also within N code points, so every
 * cut passes.
 */
export const GOOGLE_READ_APPROVAL_LIMITS = /* @__PURE__ */ Object.freeze({
  choices: 16,
  choiceChars: 128,
  messageChars: 4096,
  questionChars: 512,
  labelChars: 256,
  queryChars: 2048,
  idChars: 256,
  formatChars: 64,
  /** The item's subject and sender display name (#5268). */
  subjectChars: 512,
  senderChars: 256,
});
export const GOOGLE_READ_OPERATIONS = [
  "calendar.calendars.list",
  "calendar.events.list",
  "calendar.events.search",
  "calendar.events.get",
  "calendar.freebusy",
  "gmail.search",
  "gmail.thread.get",
  "gmail.message.get",
  "gmail.draft.get",
  "gmail.labels.list",
] as const;
/** The reads whose card names a mail item or event (#5268, #4222). */
export const GOOGLE_READ_ITEM_OPERATIONS = [
  "gmail.thread.get",
  "gmail.message.get",
  "calendar.events.get",
] as const;

/**
 * Why a read's mail is not named (#5268): `not_returned`, the chat's saved
 * record of its Gmail results has no entry for the id and the chat has no gap,
 * saved or held in memory; `unavailable`, there is such a gap (a name that
 * could not be recorded, one the per-chat bound dropped or cut, a chat older
 * than the record) or the record could not be read. One residual: a gap the
 * host could not save is lost if it restarts before retrying, and a later card
 * may then say `not_returned` for mail a result returned. It names nothing; it
 * never names the wrong mail.
 */
export const GOOGLE_READ_ITEM_UNKNOWN_REASONS = ["not_returned", "unavailable"] as const;

/**
 * The mail a thread or message read is for (#5268): the subject, the sender's
 * display name and the date (an RFC 3339 instant) that this chat's own
 * earlier successful Gmail results returned for the id the read names, or
 * `known: false` with the reason it is not named. A field those results did
 * not give is null. Brain's display record: nothing is fetched to name an
 * item, and it is never tool input or provider history.
 */
export const GOOGLE_READ_APPROVAL_ITEM_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.discriminatedUnion("known", [
    z.strictObject({
      known: z.literal(true),
      subject: untrusted(GOOGLE_READ_APPROVAL_LIMITS.subjectChars).nullable(),
      subjectTruncated: z.boolean().optional(),
      sender: untrusted(GOOGLE_READ_APPROVAL_LIMITS.senderChars).nullable(),
      senderTruncated: z.boolean().optional(),
      date: timestamp.nullable(),
      allDayStart: z.iso.date().optional(),
    }),
    z.strictObject({ known: z.literal(false), reason: z.enum(GOOGLE_READ_ITEM_UNKNOWN_REASONS) }),
  ]),
);
export type GoogleReadApprovalItem = z.infer<typeof GOOGLE_READ_APPROVAL_ITEM_SCHEMA>;
export const GOOGLE_READ_APPROVAL_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z
    .strictObject({
      request: z.literal("read"),
      operation: z.enum(GOOGLE_READ_OPERATIONS),
      // A list to derive busy intervals belongs to an availability grant. Google's own choices still cover list_events.
      grantOperation: z.literal("calendar.freebusy").optional(),
      tool: z.enum([
        "search_threads",
        "get_thread",
        "get_message",
        "get_draft",
        "list_labels",
        "list_calendars",
        "list_events",
        "search_events",
        "get_event",
        "suggest_time",
      ]),
      arguments: z.strictObject({
        query: untrusted(GOOGLE_READ_APPROVAL_LIMITS.queryChars).optional(),
        pageSize: z.number().int().min(1).max(25).optional(),
        calendarId: untrusted(GOOGLE_READ_APPROVAL_LIMITS.idChars).optional(),
        eventId: untrusted(GOOGLE_READ_APPROVAL_LIMITS.idChars).optional(),
        startTime: timestamp.optional(),
        endTime: timestamp.optional(),
        attendeeEmails: z.array(untrusted(512)).max(CALENDAR_LIMITS.attendees).optional(),
        durationMinutes: z.int().positive().optional(),
        threadId: untrusted(GOOGLE_READ_APPROVAL_LIMITS.idChars).optional(),
        messageId: untrusted(GOOGLE_READ_APPROVAL_LIMITS.idChars).optional(),
        draftId: untrusted(GOOGLE_READ_APPROVAL_LIMITS.idChars).optional(),
        messageFormat: untrusted(GOOGLE_READ_APPROVAL_LIMITS.formatChars).optional(),
      }),
      argumentsTruncated: z.boolean().optional(),
      choices: z
        .array(z.string().min(1).max(GOOGLE_READ_APPROVAL_LIMITS.choiceChars))
        .min(1)
        .max(GOOGLE_READ_APPROVAL_LIMITS.choices),
      labels: z
        .array(untrusted(GOOGLE_READ_APPROVAL_LIMITS.labelChars))
        .max(GOOGLE_READ_APPROVAL_LIMITS.choices)
        .optional(),
      labelsTruncated: z.array(z.boolean()).max(GOOGLE_READ_APPROVAL_LIMITS.choices).optional(),
      message: untrusted(GOOGLE_READ_APPROVAL_LIMITS.messageChars).optional(),
      messageTruncated: z.boolean().optional(),
      question: untrusted(GOOGLE_READ_APPROVAL_LIMITS.questionChars).optional(),
      questionTruncated: z.boolean().optional(),
      sessionGrant: z.boolean(),
      /** The mail a thread or message read is for (#5268); absent where the host could not say. */
      item: GOOGLE_READ_APPROVAL_ITEM_SCHEMA.optional(),
    })
    .refine(
      (value) =>
        (value.labels === undefined || value.labels.length === value.choices.length) &&
        (value.labelsTruncated === undefined ||
          value.labelsTruncated.length === value.labels?.length) &&
        (!value.sessionGrant || value.choices.includes("ALLOW_ONCE")),
      "Invalid Google read approval choices",
    )
    .refine(
      (value) =>
        value.item === undefined ||
        (GOOGLE_READ_ITEM_OPERATIONS as readonly string[]).includes(value.operation),
      "Only a thread, message or event read names its item",
    )
    .refine(
      (value) =>
        !value.grantOperation ||
        (value.tool === "list_events" && value.operation === "calendar.events.list"),
      "Only an event list can belong to an availability check",
    ),
);
/** Untrusted display data. Never tool input, provider history or an audit payload. */
export type GoogleReadApproval = z.infer<typeof GOOGLE_READ_APPROVAL_SCHEMA>;

/** Sent as tool_approval.updatedInput; the host checks membership in the pending card. */
export const GOOGLE_READ_ANSWER_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    choice: z.string().min(1).max(GOOGLE_READ_APPROVAL_LIMITS.choiceChars),
  }),
);

/** The dialog Google returned for one approved Calendar write. Display only.
 * Never a read grant, approval input, tool result or continuation token. */
export const GOOGLE_CALENDAR_ANSWERED_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z
    .strictObject({
      id: z.string().startsWith("calendar-write:").max(200),
      sessionId: z.string().min(1).max(256),
      turnId: z.string().min(1).max(256),
      at: z.int().nonnegative(),
      tool: z.enum(["create_event", "update_event", "delete_event", "respond_to_event"]),
      separate: z.boolean(),
      choice: z.literal("ALLOW_ONCE"),
      choices: z
        .array(
          z.enum([
            "ALLOW_ONCE",
            "DENY_ONCE",
            "ALLOW_TOOL_ALWAYS",
            "ALLOW_AUDIENCE_ALWAYS",
            "ALLOW_RESOURCE_ALWAYS",
            "ALLOW_OWNER_ALWAYS",
          ]),
        )
        .min(1)
        .max(6),
      message: untrusted(GOOGLE_READ_APPROVAL_LIMITS.messageChars).optional(),
      question: untrusted(GOOGLE_READ_APPROVAL_LIMITS.questionChars).optional(),
      labels: z.array(untrusted(GOOGLE_READ_APPROVAL_LIMITS.labelChars)).max(6).optional(),
    })
    .refine(
      ({ choices, labels, message, question, choice }) =>
        choices.includes(choice) &&
        new Set(choices).size === choices.length &&
        ((message === undefined && question === undefined && labels === undefined) ||
          (!!message?.trim() &&
            !!question?.trim() &&
            labels?.length === choices.length &&
            labels.every((label) => !!label.trim()))),
    ),
);
export type GoogleCalendarAnswered = z.infer<typeof GOOGLE_CALENDAR_ANSWERED_SCHEMA>;

export const GOOGLE_READ_ANSWERED_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    id: z.string().min(1).max(200),
    sessionId: z.string().min(1).max(2048),
    turnId: z.string().min(1).max(2048),
    at: z.number().int().nonnegative(),
    operation: z.enum(GOOGLE_READ_OPERATIONS),
    tool: GOOGLE_READ_APPROVAL_SCHEMA.shape.tool,
    choice: z.literal("ALLOW_ONCE"),
    // `write`: a write's re-preparation repeating a read it already had answered, or its draft's read-back (#5517).
    // `thread` (additive, #6038): a thread page's message read of a message its call's own approved listing returned.
    answeredBy: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("grant"), id: z.string().min(1).max(200) }),
      z.strictObject({ kind: z.literal("search") }),
      z.strictObject({ kind: z.literal("thread") }),
      z.strictObject({ kind: z.literal("write") }),
    ]),
    approval: GOOGLE_READ_APPROVAL_SCHEMA,
    /**
     * The tool call whose read Google asked about (additive, #5343), as a read card's `sourceToolUseId` names it
     * (#5288): display correlation only, never authority. Absent when the read had no causing call the runtime
     * named, and dropped when it is not a 1 to 256 character string, so the record still parses.
     */
    sourceToolUseId: z.string().min(1).max(256).optional().catch(undefined),
    /**
     * The answer never left (#5576): the request that carried it was refused at
     * its last check, or failed before it reached that check. `reason` is the
     * host's own reason token, never Google's text. Only ever added to a record.
     */
    withheld: z.strictObject({ reason: z.string().regex(/^[a-z0-9_]{1,64}$/) }).optional(),
  }),
);
/** A session-only chat item, replayed by id, never a provider message. */
export type GoogleReadAnswered = z.infer<typeof GOOGLE_READ_ANSWERED_SCHEMA>;

// ------------------------------------------------- training confirmations

/**
 * The owner's "does not train on my data" confirmations (#5127; ruling 7,
 * Nov 30 Q7: warn and confirm per combination). A Google result of either
 * view reaches a model backend or a voice provider only once the owner has
 * confirmed, for that recipient and that Google account, that the recipient
 * does not train on their data. An interactive turn raises a warning card
 * the first time; a voice or unattended path never raises one and withholds
 * the result until a confirmation exists.
 */
export const GOOGLE_TRAINING_LIMITS = /* @__PURE__ */ Object.freeze({
  backendChars: 64,
  originChars: 2048,
  vendorChars: 64,
  accountChars: 320,
  idChars: 200,
});

/** The voice providers a confirmation can name. */
export const GOOGLE_TRAINING_VOICE_PROVIDERS = ["gpt-live", "gemini-live"] as const;
/**
 * How a model recipient's credential is billed. The host names `subscription`
 * or `api` from what the turn's relay reported (#5550); `unknown` is kept only
 * so a confirmation stored before that still parses.
 */
export const GOOGLE_TRAINING_BILLING = ["subscription", "api", "unknown"] as const;

/** An exact `http(s)` origin with nothing else, as `URL#origin` writes it. */
function exactOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === value;
  } catch {
    return false;
  }
}

/**
 * A model provider a turn's backend sends to, by the identity of what the
 * turn actually sends to (#5550), from one report of its host inference relay:
 * the backend, the one exact origin the relay forwards to, and the billing
 * class of what the relay sends there (the credential its requests carry
 * after configured header precedence, #5573), which separates a
 * subscription from an API key on the same origin. No profile stands in for
 * it, so neither the owner's billing override nor a resumed session's pin
 * changes it. `vendor` is the provider-policy name of a built-in first-party
 * origin, for display only; it is never part of the identity.
 */
export const GOOGLE_TRAINING_MODEL_RECIPIENT_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    kind: z.literal("model"),
    backend: z
      .string()
      .min(1)
      .max(GOOGLE_TRAINING_LIMITS.backendChars)
      .regex(/^[a-z0-9][a-z0-9._-]*$/),
    origin: z
      .string()
      .max(GOOGLE_TRAINING_LIMITS.originChars)
      .refine(exactOrigin, "must be an exact http(s) origin"),
    billing: z.enum(GOOGLE_TRAINING_BILLING),
    vendor: z
      .string()
      .min(1)
      .max(GOOGLE_TRAINING_LIMITS.vendorChars)
      .regex(/^[a-z0-9][a-z0-9._-]*$/)
      .nullable(),
  }),
);
export type GoogleTrainingModelRecipient = z.infer<typeof GOOGLE_TRAINING_MODEL_RECIPIENT_SCHEMA>;

/** A voice provider; voice never shows the warning, so it is confirmed only elsewhere. */
export const GOOGLE_TRAINING_VOICE_RECIPIENT_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    kind: z.literal("voice"),
    provider: z.enum(GOOGLE_TRAINING_VOICE_PROVIDERS),
  }),
);
export const GOOGLE_TRAINING_RECIPIENT_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.discriminatedUnion("kind", [
    GOOGLE_TRAINING_MODEL_RECIPIENT_SCHEMA,
    GOOGLE_TRAINING_VOICE_RECIPIENT_SCHEMA,
  ]),
);
export type GoogleTrainingRecipient = z.infer<typeof GOOGLE_TRAINING_RECIPIENT_SCHEMA>;

/**
 * The one string a confirmation is stored and looked up under. Every identity
 * field takes part and `vendor` does not, so a confirmation never covers a
 * recipient that differs in backend, origin, billing or voice provider.
 */
export function googleTrainingRecipientKey(recipient: GoogleTrainingRecipient): string {
  return recipient.kind === "voice"
    ? JSON.stringify(["voice", recipient.provider])
    : JSON.stringify(["model", recipient.backend, recipient.billing, recipient.origin]);
}

/** A Google account address as a confirmation stores it. */
const trainingAccount = /* @__PURE__ */ lazySchema(() =>
  z.string().min(1).max(GOOGLE_TRAINING_LIMITS.accountChars),
);

/**
 * The warning card's payload: a `google` permission request with
 * `request: "training"`. Only a model recipient: voice never shows it.
 */
export const GOOGLE_TRAINING_WARNING_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    request: z.literal("training"),
    recipient: GOOGLE_TRAINING_MODEL_RECIPIENT_SCHEMA,
    account: trainingAccount,
  }),
);
export type GoogleTrainingWarning = z.infer<typeof GOOGLE_TRAINING_WARNING_SCHEMA>;

/** The one value that accepts the warning, sent as `tool_approval.updatedInput`; Don't send is a `tool_denial`. */
export const GOOGLE_TRAINING_PROCEED = "PROCEED";
export const GOOGLE_TRAINING_ANSWER_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    choice: z.literal(GOOGLE_TRAINING_PROCEED),
  }),
);

// ----------------------------------------------------------- note rule

/**
 * The longest verbatim run of normalised words a brain write may share with
 * one Google content result's body before the note rule asks the owner
 * (#5126; ruling 7, Nov 30 Q12). Forty words is two or three sentences: a
 * short quote stays under it and a copied paragraph does not.
 */
export const GOOGLE_NOTE_RUN_WORDS = 40;

/**
 * The source line (#5126; ruling 7, Nov 30 Q15): the one line a note may end
 * with to name its mail, and the only place a note may carry Gmail ids. The
 * thread is required; the display name, the date, the subject and the
 * message are optional, in this order, and Gmail's web link may follow
 * unless it holds an address: a read result's message carries it as
 * `view_url` when Google gave one that holds none. The fixed system brief
 * states it.
 */
export const GOOGLE_NOTE_SOURCE_LINE =
  'Source: Gmail, <sender\'s display name>, <YYYY-MM-DD>, "<subject>", thread <threadId>, message <message id>';

/**
 * What the note rule tells the model to write instead (#5126), the one text
 * every note-rule refusal ends with and the fixed system brief states up
 * front (#6034), so the two never drift apart.
 */
export const GOOGLE_NOTE_GUIDANCE =
  `Save facts, a summary in your own words and short quotes (fewer than ${GOOGLE_NOTE_RUN_WORDS} words in a row) from mail into notes. ` +
  `To name the mail, end the note with one source line: \`${GOOGLE_NOTE_SOURCE_LINE}\`. Each field but the thread is optional, and the display name and the subject hold no address; a Gmail web link may follow unless it holds one (a read result's view_url holds none). ` +
  "Gmail ids and web links (a link holds the thread id) go only in that line.";

/** How every note-rule refusal says that it wrote nothing (#5126); the brief names it (#6034). */
export const GOOGLE_NOTE_NOTHING_WRITTEN = "Nothing was written.";

/** Gmail's metadata as the note rule refuses it, in its refusal and in the brief (#6034). */
export const GOOGLE_NOTE_METADATA =
  "Gmail metadata (a label id, or a history id, internal date or attachment id field)";

/**
 * The commands a shell call may run and still carry a Gmail id or mail text
 * (#6028, ruling O1): each one reads and writes nothing, so it cannot put
 * mail into the brain. The host recognises a command built only of them
 * (`readOnlyShell`, `packages/ui-server/src/google/note-rule.ts`).
 */
export const GOOGLE_NOTE_READ_ONLY_COMMANDS = /* @__PURE__ */ Object.freeze([
  "grep",
  "rg",
  "cat",
  "head",
  "tail",
  "ls",
  "wc",
  "find",
] as const);

/**
 * The note rule's reach over the shell (#6028, ruling O1), in a shell refusal and in the brief (#6034).
 * It names no file outside the brain: a native write lands outside only in a directory the host names
 * as shared with the worker, and a launched worker's host names none (review F2). A `tail` that
 * follows its file never ends, so the rule checks it (#6055); the clause says so (#6077).
 */
export const GOOGLE_NOTE_SHELL_GUIDANCE = /* @__PURE__ */ (() =>
  "A shell command that may write into the brain cannot carry a Gmail id or mail text; " +
  `a read-only command can (only ${GOOGLE_NOTE_READ_ONLY_COMMANDS.slice(0, -1).join(", ")} or ${GOOGLE_NOTE_READ_ONLY_COMMANDS.at(-1)}, without redirection, variables or substitution, and tail without -f, -F or --follow).`)();

/**
 * Bounds of the note card's own fields. The preview holds up to 32,768
 * characters, more than one mail body as the model sees one
 * (`GMAIL_LIMITS.messageBodyChars`), in at most 64 named fields; a longer
 * write shows its start and says how much it leaves out.
 */
export const GOOGLE_NOTE_LIMITS = /* @__PURE__ */ Object.freeze({
  pathChars: 1024,
  previewChars: 32_768,
  previewParts: 64,
  fieldChars: 256,
});

/**
 * What the note card asks about. `copy`: the write repeats Google text from this
 * chat word for word, {@link GOOGLE_NOTE_RUN_WORDS} or more words in a row.
 * `unverified`: the chat holds Google data but its record of its results
 * is missing or damaged, so a write of that many words cannot be checked.
 */
export const GOOGLE_NOTE_CHECKS = ["copy", "unverified"] as const;

/**
 * Why Brain cannot check an `unverified` write (#5612): the chat's record of
 * its Google results is `incomplete` (missing, damaged, or begun after the chat
 * first held Google results), or `full`, holding as much as one chat's record
 * may and keeping no more.
 */
export const GOOGLE_NOTE_RECORD_STATES = ["incomplete", "full"] as const;

/**
 * Brain's note card (#5126): a `google` permission request with
 * `request: "note_body"`. A write would put text into the brain that repeats
 * Google text from this chat word for word, at least {@link GOOGLE_NOTE_RUN_WORDS}
 * words in a row (`check: "copy"`), or that Brain cannot check (`check:
 * "unverified"`), with `record` saying why (absent on a card raised before it
 * existed, which reads as `incomplete`). `path` is where it would go, when the
 * write names one; `words` is how many of its words repeat that result, or,
 * unverified, how many words it adds. `preview` is the write itself, field by
 * field as the tool names them and in the order they are written, as plain
 * text: what the owner allows is what the card shows. `omitted` counts the characters the
 * preview leaves out once it reaches its bound; zero when it is whole.
 */
export const GOOGLE_NOTE_BODY_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    request: z.literal("note_body"),
    check: z.enum(GOOGLE_NOTE_CHECKS),
    record: z.enum(GOOGLE_NOTE_RECORD_STATES).optional(),
    path: z.string().min(1).max(GOOGLE_NOTE_LIMITS.pathChars).nullable(),
    words: z.number().int().min(GOOGLE_NOTE_RUN_WORDS),
    preview: z
      .array(
        z.strictObject({
          field: z.string().min(1).max(GOOGLE_NOTE_LIMITS.fieldChars),
          text: z.string().max(GOOGLE_NOTE_LIMITS.previewChars),
        }),
      )
      .min(1)
      .max(GOOGLE_NOTE_LIMITS.previewParts)
      .refine(
        (parts) =>
          parts.reduce((total, part) => total + part.text.length, 0) <=
          GOOGLE_NOTE_LIMITS.previewChars,
        "The preview holds more than its bound.",
      ),
    omitted: z.number().int().nonnegative(),
  }),
);
export type GoogleNoteBody = z.infer<typeof GOOGLE_NOTE_BODY_SCHEMA>;

/** The one value that allows the write, sent as `tool_approval.updatedInput`; Don't write is a `tool_denial`. */
export const GOOGLE_NOTE_BODY_ALLOW = "WRITE_ONCE";
export const GOOGLE_NOTE_BODY_ANSWER_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    choice: z.literal(GOOGLE_NOTE_BODY_ALLOW),
  }),
);

/** Every payload a `google` permission request carries: Google's read approval, the training warning or the note card. */
export const GOOGLE_PERMISSION_INPUT_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.union([GOOGLE_READ_APPROVAL_SCHEMA, GOOGLE_TRAINING_WARNING_SCHEMA, GOOGLE_NOTE_BODY_SCHEMA]),
);
export type GooglePermissionInput = GoogleReadApproval | GoogleTrainingWarning | GoogleNoteBody;

/** One recorded confirmation, as the owner's listing route returns it; `confirmedAt` is epoch milliseconds. */
export const GOOGLE_TRAINING_CONFIRMATION_SCHEMA = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    id: z.string().min(1).max(GOOGLE_TRAINING_LIMITS.idChars),
    recipient: GOOGLE_TRAINING_RECIPIENT_SCHEMA,
    account: trainingAccount,
    confirmedAt: z.number().int().nonnegative(),
  }),
);
export type GoogleTrainingConfirmation = z.infer<typeof GOOGLE_TRAINING_CONFIRMATION_SCHEMA>;

/**
 * The host's refusal reasons for a Google call the training gate stops
 * (`GoogleError.reason`). `training_unconfirmed` (`policy_denied`): no
 * confirmation exists and no owner can be asked (voice, a turn with no
 * owner's client connected when the card would first be delivered, a card
 * that closed unanswered or expired with the turn); `training_declined`
 * (`approval_declined`): the owner chose Don't send;
 * `training_recipient_unknown` (`policy_denied`): the host could not name the
 * turn's model provider, as when its inference relay reported nothing or a
 * credential with no billing class (a login and a key together, named in the
 * message, #5573), or the provider changed after the call was admitted (a
 * relay's second, different report), and then a request not yet sent sends
 * nothing, a result Google already answered is withheld, and a confirmation
 * being written is removed or named as recorded, or possibly recorded, for
 * the provider the warning named (#5573);
 * `training_record_unavailable` (`unavailable`): the confirmations could not
 * be read, or an accepted warning could not be recorded, whose row is then
 * removed or named as possibly recorded (#5573). Each sends Google
 * nothing, except where a read's request already left, whose result never
 * reaches the model.
 */
export const GOOGLE_TRAINING_REFUSAL_REASONS = [
  "training_unconfirmed",
  "training_declined",
  "training_recipient_unknown",
  "training_record_unavailable",
] as const;
