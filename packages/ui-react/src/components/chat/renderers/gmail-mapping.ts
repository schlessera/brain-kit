// Maps the host Gmail tools' payloads (#4207) onto the ui-kit Gmail
// components' props (#4209). Pure: no React, no fetch (#4210).
//
// The mapping is honest, as GitHub's is (#3795):
// - A `null` field maps to the component's absent state, never to zero or
//   `false`.
// - Every untrusted string stays under `untrusted`, exactly where the payload
//   puts it, and is passed on as written: the kit reveals and isolates it.
// - A structured item gets no `untrusted` at all, so no structured row can
//   show anything a sender wrote.
// - Times are the payload's RFC 3339 instants, formatted here in the reader's
//   time zone, because the kit never computes a time.

import type {
  GmailAccountLabel,
  GmailContentMessage,
  GmailContentThread,
  GmailDate,
  GmailDetailFailure,
  GmailDetailState,
  GmailDraft,
  GmailRefusedMessage,
  GmailStructuredMessage,
  GmailStructuredThread,
} from "@schlessera/brain-ui-kit";
import type {
  GMAIL_TOOL_NAMES,
  GmailContentMessagePayload,
  GmailMessageBody,
  GmailReadPayload,
  GmailSearchPayload,
  GmailStructuredMessagePayload,
  GoogleErrorCode,
  GoogleToolResult,
} from "@schlessera/brain-ui-sdk/tool-contracts";

/**
 * A Gmail search or read call's parsed result: its success or a refusal.
 * `GoogleToolResult` also carries the write tools' successes, which have no
 * view and never reach these renderers.
 */
export type GmailReadResult =
  | Extract<
      GoogleToolResult,
      { ok: true; tool: typeof GMAIL_TOOL_NAMES.search | typeof GMAIL_TOOL_NAMES.read }
    >
  | Extract<GoogleToolResult, { ok: false }>;

type StructuredHit = Extract<GmailSearchPayload, { view: "structured" }>["threads"][number];
type ContentHit = Extract<GmailSearchPayload, { view: "content" }>["threads"][number];
type LabelEntry = Extract<GmailReadPayload, { kind: "labels" }>["labels"][number];
type ThreadPage = Extract<GmailReadPayload, { kind: "thread" }>;

interface DateOptions {
  /** A search row shows the day only; a message shows the time too. */
  time: boolean;
  /** Defaults to the reader's own. */
  timeZone?: string;
  /** The reader's now, for whether the short form needs the year. Defaults to the clock. */
  now?: number;
}

/**
 * A Gmail timestamp as the reader reads it: "Sat 11 Jul 18:02" and
 * "Saturday 11 July 2026, 18:02", in the reader's time zone. The short form
 * names the year only when it is not the reader's current year, so old mail
 * never passes for this year's. `null` when the payload gave no time.
 */
export function gmailDate(iso: string | null, options: DateOptions): GmailDate | null {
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

export type DateFor = (iso: string | null) => GmailDate | null;

/** A search hit's structured facts, in the kit's terms. It copies no `untrusted` field, whatever the hit's view. */
export function structuredThread(
  hit: StructuredHit | ContentHit,
  dateFor: DateFor,
): GmailStructuredThread {
  return {
    threadId: hit.thread_id,
    date: dateFor(hit.latest_internal_date),
    messageCount: hit.message_count,
    labels: hit.labels,
    sizeBucket: hit.size_bucket,
    unread: hit.unread,
    starred: hit.starred,
    hasAttachment: hit.has_attachment,
  };
}

/**
 * A content search hit: the structured facts and, under `untrusted`, what
 * the thread's newest message's sender wrote. A hit carries no attachment
 * names, only whether there is one (the kit's flag).
 */
export function contentThread(hit: ContentHit, dateFor: DateFor): GmailContentThread {
  const u = hit.untrusted;
  return {
    ...structuredThread(hit, dateFor),
    untrusted: { from: u.from, to: u.to, cc: u.cc, subject: u.subject, snippet: u.snippet },
  };
}

/** One message's structured facts. It copies no `untrusted` field, whatever the message's view. */
export function structuredMessage(
  message: GmailStructuredMessagePayload | GmailContentMessagePayload,
  dateFor: DateFor,
): GmailStructuredMessage {
  return {
    messageId: message.message_id,
    date: dateFor(message.internal_date),
    labels: message.labels,
    sizeBucket: message.size_bucket,
    unread: message.unread,
    starred: message.starred,
    hasAttachment: message.has_attachment,
    attachmentCount: message.attachment_count,
  };
}

/**
 * One message with its untrusted text. `body_length` counts characters as
 * JavaScript does (UTF-16 code units), which is how the host counts and cuts
 * it, so the kit's "Brain read the first n of m characters" holds.
 *
 * A body slice (#6040): a body the result says goes on (`next_body_offset`)
 * is cut, whatever `body_truncated` says, and a slice that starts past the
 * body's start (`body_offset`) tells the kit where, so its line names the
 * characters Brain read. A body read from its start carries no offset.
 */
export function contentMessage(
  message: GmailContentMessagePayload,
  dateFor: DateFor,
): GmailContentMessage {
  const u = message.untrusted;
  const offset = u.body_offset ?? 0;
  return {
    ...structuredMessage(message, dateFor),
    untrusted: {
      from: u.from,
      to: u.to,
      cc: u.cc,
      bcc: u.bcc,
      subject: u.subject,
      snippet: u.snippet,
      body: u.body_text,
      bodyTruncated: u.body_truncated || typeof u.next_body_offset === "number",
      bodyLength: u.body_length,
      ...(offset > 0 ? { bodyOffset: offset } : {}),
      attachments: u.attachments.map((a) => ({
        filename: a.filename,
        mimeType: a.mime_type,
        size: a.size,
      })),
    },
  };
}

/**
 * What a thread page says about the rest of its thread (#6040), in the kit's
 * terms: how many messages the thread lists (`messages_listed`), and each
 * message of the page too large to read (`message_refusals`), in the
 * result's order, with its From header as the listing gives it in the
 * content view. A result recorded before pages lists none (`listed: null`):
 * its page is the whole thread. A message the thread only lists is counted,
 * never drawn: the display route serves only messages a result carried.
 */
export function threadPaging(page: ThreadPage): {
  listed: number | null;
  refused: GmailRefusedMessage[];
} {
  // The structured listing carries ids only; the content one adds each sender.
  const listed: readonly { message_id: string; untrusted?: { from: string | null } }[] | null =
    page.messages_listed ?? null;
  const fromOf = (id: string): string | null =>
    listed?.find((item) => item.message_id === id)?.untrusted?.from ?? null;
  const refused = (page.message_refusals ?? []).map((item): GmailRefusedMessage => {
    // A message refused only for want of room in this read may still be read alone.
    const cause = item.error?.reason === "result_budget" ? "no_room" : "too_large";
    return page.view === "content"
      ? { messageId: item.message_id, from: fromOf(item.message_id), cause }
      : { messageId: item.message_id, cause };
  });
  return { listed: listed === null ? null : listed.length, refused };
}

/**
 * A draft's own id, which the kit draws a draft by (#4653). The draft's
 * message, when Gmail returned one, maps as any message does; the kit drops
 * Gmail's own `DRAFT` label and its unread state.
 */
export const gmailDraft = (read: { draft_id: string }): GmailDraft => ({ draftId: read.draft_id });

/**
 * The account's label list in the kit's terms (#4653). Every entry, in the
 * payload's order: the kit groups and sorts them, words the system labels,
 * and draws a `null` count as "—", never as 0.
 */
export function accountLabels(labels: readonly LabelEntry[]): GmailAccountLabel[] {
  return labels.map((label) => ({
    id: label.id,
    name: label.name,
    type: label.type,
    messagesTotal: label.messages_total,
    messagesUnread: label.messages_unread,
    threadsTotal: label.threads_total,
    threadsUnread: label.threads_unread,
  }));
}

/**
 * The part of a full body after what Brain read, or `null` when the full body
 * does not hold exactly what the tool result carried where it carried it: at
 * its start, or at `offset` for a slice that starts past it (`body_offset`,
 * #6057), whose rest is what follows the slice. Nothing is ever spliced: a
 * body that changed, came back shorter, or no longer has the text Brain saw
 * in that place shows no rest at all.
 */
export function restOfBody(
  shown: string | null,
  body: GmailMessageBody,
  offset = 0,
): { rest: string; truncated: boolean } | null {
  const seen = shown ?? "";
  const full = body.body_text;
  const end = offset + seen.length;
  if (full === null || full.length <= end || full.slice(offset, end) !== seen) return null;
  return { rest: full.slice(end), truncated: body.body_truncated };
}

/**
 * Whether a full body still holds exactly what Brain read where Brain read
 * it: at its start, or at `offset` for a slice (#6057). One that does not
 * shows no rest because the message in Gmail changed (`changed`, #4653),
 * never because Gmail is unavailable. A body with no text holds only
 * nothing. A display body the route cut before the end of what Brain read
 * is changed only where the part it holds differs; otherwise it cannot tell.
 */
export function beginsWithRead(shown: string | null, body: GmailMessageBody, offset = 0): boolean {
  const seen = shown ?? "";
  const full = body.body_text ?? "";
  const end = offset + seen.length;
  // A display body the route cut short is compared only as far as it goes: a
  // difference there is a change; agreement there cannot tell.
  if (body.body_truncated && full.length < end) return seen.startsWith(full.slice(offset));
  return full.slice(offset, end) === seen;
}

/**
 * The kit's detail state for a refused or failed detail request, from its
 * code and reason. The route's `approval_denied` with reason
 * `no_session_grant` is Google asking to approve the read while this chat
 * holds no session grant for reading emails (#5278): Gmail answered, so it
 * waits on the grant (`needs-grant`, #5542) rather than reading as an error.
 * Every other `approval_denied` stays an error.
 */
export function detailErrorState(
  code: GoogleErrorCode,
  reason: string | null,
): Extract<GmailDetailState, "gone" | "unavailable" | "rate-limited" | "error" | "needs-grant"> {
  switch (code) {
    case "not_found":
      return "gone";
    case "unavailable":
    case "transport_incompatible":
    case "policy_denied":
      return "unavailable";
    case "rate_limited":
      return "rate-limited";
    case "approval_denied":
      return reason === "no_session_grant" ? "needs-grant" : "error";
    default:
      return "error";
  }
}

/**
 * The host's `unavailable` reasons the kit has words for, under the kit's
 * names (#4653's copy table). The host never sends `not_connected`: its
 * `disconnected` (the owner's disconnect, `DISCONNECTED` in
 * `packages/ui-server/src/google/host.ts`) and `token_missing` (no token file,
 * `GOOGLE_UNAVAILABLE_REASONS` in `packages/ui-server/src/google/credential.ts`)
 * both mean no account is connected now. Any other reason keeps the kit's
 * generic words.
 */
const UNAVAILABLE_REASONS = new Map<string, "not_connected" | "restricted" | "revoked">([
  ["not_connected", "not_connected"],
  ["disconnected", "not_connected"],
  ["token_missing", "not_connected"],
  ["restricted", "restricted"],
  ["revoked", "revoked"],
]);

/** The status the host answered with no typed error, as `fetchGmailMessageBody` (`lib/gmail-details.ts`) records it. */
const HOST_STATUS = /^host_http_(\d+)$/;

/**
 * Who answered a failed load of the rest, and how, for the kit's copy table
 * (#4653: design brief of 2026-12-04 §3, rulings Q3 and Q4). `undefined`
 * where the state's words need nobody: `gone`, `rate-limited`, `needs-grant`,
 * and an `unavailable` whose reason the kit has no words for.
 *
 * - `"none"`: nothing answered (`host_no_answer`).
 * - `"gmail"`: Gmail's answer, passed on by the host: `upstream_error`,
 *   Gmail's own 403 (`forbidden` with `http_403`, from the Workspace
 *   transport), and a message larger than Gmail's MCP server can return
 *   through the host (`too_large`, #6012). The transport keeps none of
 *   Gmail's statuses, so none is said.
 * - `"host"`: what Brain's server said itself: a status with no typed error
 *   (`host_http_<status>`), an answer that is not this message's body
 *   (`host_malformed`), and its own typed refusals.
 *
 * `status` is only what a line says: the host's HTTP status, or `forbidden`
 * and `invalid_input`, which a retry would get again, so the kit offers no
 * Try again. Only `unavailable` gets a reason, and the kit never prints it.
 */
export function detailFailure(
  code: GoogleErrorCode,
  reason: string | null,
): GmailDetailFailure | undefined {
  const state = detailErrorState(code, reason);
  if (state === "unavailable") {
    const known = code === "unavailable" && reason !== null && UNAVAILABLE_REASONS.get(reason);
    return known ? { by: "host", reason: known } : undefined;
  }
  if (state !== "error") return undefined;
  switch (code) {
    case "upstream_error": {
      if (reason === "host_no_answer") return { by: "none" };
      if (reason === "host_malformed") return { by: "host" };
      const status = reason === null ? null : HOST_STATUS.exec(reason);
      return status ? { by: "host", status: Number(status[1]) } : { by: "gmail" };
    }
    case "forbidden":
      return { by: reason === "http_403" ? "gmail" : "host", status: "forbidden" };
    case "too_large":
      return { by: "gmail" };
    case "invalid_input":
      return { by: "host", status: "invalid_input" };
    default:
      return { by: "host" };
  }
}

/**
 * The tool row's meta: the call's effect class, then the view its result
 * carries. Search and read are read-only by catalog (no escalation applies to
 * them), so their class is `read` before any result. A call that returned
 * nothing has no view; the label list is always structured. A call refused
 * as `invalid_input` was never classified (an input the host cannot read has
 * no class), so its row claims none.
 */
export function gmailRowMeta(result: GmailReadResult | null): string {
  if (result === null) return "read";
  if (!result.ok) return result.error.code === "invalid_input" ? "no result" : "read · no result";
  return `read · ${result.result.view} view`;
}
