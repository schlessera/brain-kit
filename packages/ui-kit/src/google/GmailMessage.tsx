import { useId, useLayoutEffect, useRef, useState } from "react";
import { DetailSection } from "../evidence/DetailSection.js";
import { UntrustedText } from "../evidence/UntrustedText.js";
import { Icon } from "../primitives/Icon.js";
import { Surface } from "../primitives/Surface.js";
import { color, font } from "../var-tokens.js";
import { GmailLabels } from "./GmailLabels.js";
import { StructuredRow } from "./GmailResultList.js";
import { GRANT_WORDS } from "./GoogleReadAnsweredLine.js";
import { mailboxLabels, readMailbox, splitMailboxes, splitQuotedTail } from "./mail-text.js";
import {
  CONTENT_LINE,
  Field,
  Flags,
  MAIL_SOURCE,
  META,
  PROVENANCE,
  STRUCTURED_LINE_ONE,
  UnreadDot,
  When,
  accessibleName,
  count,
  fileSize,
  plural,
  spoken,
  type GmailDate,
  type GmailFlags,
  type GmailLabel,
  type GmailSizeBucket,
} from "./shared.js";

/**
 * `GmailMessage` — one Gmail message (#4209; design brief §3, §4 and §6;
 * ruling G3), and the message body `GmailThread` draws for each message.
 *
 * The body is what the model saw, behind a provenance rule, clamped to six
 * lines (four below 480px) with an in-place control that only un-clamps
 * text already on screen.
 *
 * - **Quoted history** (G3): quote blocks at the very end of the body, with
 *   the "On … wrote:" line before them, fold behind "Show quoted text". A
 *   quote with the sender's own words after it stays where it is. The
 *   payload is unchanged; this is the kit's reading of it.
 * - **Truncation**: when the payload cut the body, one line says how much
 *   Brain read — "Brain read the first 32,768 of 49,152 characters." — and
 *   never changes. The payload's `bodyTruncated` decides: a body it cut is
 *   cut even when its length is missing or no longer than what arrived, and
 *   then the line names no total ("Brain read the first 32,768 characters
 *   of this message."). Under it, the rest loads on demand from the
 *   display-only route through the shared detail section (G2), which says
 *   the rest stays out of Brain's reading. A cut body never folds its
 *   quote: what looks like its end is not the message's end. When Google
 *   asks to approve that read and the chat holds no session grant to answer
 *   with (`needs-grant`, #5542), the section says how to give one, in the
 *   read card's own words, and never that Gmail failed or didn't answer.
 * - **A slice** (#6040): a long body goes on in later message reads, each
 *   from where the last one said it continues (#6012). A slice that does not
 *   start at the body's start (`bodyOffset`) names the characters Brain
 *   read — "Brain read characters 22,001 to 46,000 of 49,152." — whether
 *   the body goes on after it or not, and its rest counts from where it
 *   ends (#6057): "Show the rest" offers what follows the slice, and a
 *   message in Gmail that no longer has what Brain read in the same place
 *   reads as `changed` in those words.
 * - **Focus**: a control that removes itself — "Show whole message", the
 *   rest's "Show the rest", "Try again" — would drop focus to the page. It
 *   moves to the message body instead (a labelled group, `tabIndex -1`), so
 *   the reader carries on from where the text is. The shared detail section
 *   is unchanged: GitHub's keeps its own behaviour.
 * - **Links** in the body keep the full-address interstitial. It names no
 *   author: a From header is a claim anyone can write.
 *
 * **A draft** (`draft`, #4653; design brief of 2026-12-04, rulings Q1 and
 * Q3–Q5 of 2026-12-06) is the owner's own unsent message, so it never reads
 * as one received:
 *
 * - A neutral "Draft" chip leads the label row, and Gmail's own `DRAFT`
 *   label is dropped from it, which would say the same thing twice. Every
 *   other label stays.
 * - No sender line: the owner's account is always the From. The head line
 *   names the recipients ("To Telemachus · cc Eumaeus", or "— no recipients
 *   yet"), and the date reads "saved Sat 11 Jul 18:02": the last save.
 * - No unread dot and no "Unread," for a screen reader.
 * - The content view's line is "Content view · draft text · not checked"
 *   (Q1): the owner, Brain or a quoted sender may have written it. The
 *   structured view says "1 draft" and that Brain didn't read this draft.
 * - The body, its quoted history, the truncation line, the rest on demand
 *   and the attachments are a message's, unchanged.
 * - A draft Gmail returned without its message (`message: null`) says so,
 *   with the draft's id under it in mono, in either view: no view line,
 *   because nothing was read, and no action, because reading again is the
 *   agent's call.
 *
 * The rest on demand also says when it can't be shown because the message
 * in Gmail no longer starts with what Brain read (`changed`), and who
 * answered a load that failed (`failure`), in the shared detail section's
 * words (#4653).
 */
export interface GmailAttachment {
  filename: string | null;
  mimeType: string | null;
  /** Bytes. */
  size: number | null;
}

export interface GmailStructuredMessage extends GmailFlags {
  messageId: string;
  date?: GmailDate | null;
  labels: readonly GmailLabel[];
  sizeBucket?: GmailSizeBucket | null;
  attachmentCount?: number | null;
}

/**
 * The on-demand rest of a body the payload cut, as the host's detail route
 * answered. `needs-grant`: Google asked to approve the read and this chat
 * holds no session grant for reading emails to answer with (#5542).
 */
export type GmailDetailState =
  | "idle"
  | "loading"
  | "loaded"
  | "error"
  | "rate-limited"
  | "unavailable"
  | "gone"
  | "needs-grant"
  | "changed";

/**
 * Who answered a load of the rest that failed (#4653). `by`: `"gmail"` for
 * Google's answer through the host (`upstream_error`, or `forbidden` from
 * Google), `"host"` for Brain's server's own refusal or proxy answer,
 * `"none"` for no answer at all. `status`: an HTTP status, or the refusal
 * code `"forbidden"` or `"invalid_input"`, neither of which offers Try
 * again. `reason`: the host's closed reason token, which the section never
 * prints; in `unavailable`, `not_connected`, `restricted` and `revoked` say
 * why the rest can't load.
 */
export interface GmailDetailFailure {
  by: "gmail" | "host" | "none";
  status?: number | string;
  reason?: string | null;
}

export interface GmailBodyDetail {
  state: GmailDetailState;
  /** Once loaded: the text after what Brain read. */
  rest?: string | null;
  /** The display route cut the body at its own bound. */
  restTruncated?: boolean;
  /** `error`: what Gmail answered, e.g. 502. */
  errorStatus?: number | string;
  /** `error`: who answered, and how; `unavailable`: the reason. Replaces `errorStatus` when set. */
  failure?: GmailDetailFailure;
  /** `rate-limited`: when the limit resets, and how long until then. */
  resetAt?: string;
  resetIn?: string;
  onLoad?: () => void;
  onRetry?: () => void;
}

export interface GmailContentMessage extends GmailStructuredMessage {
  /** Everything a third party wrote about the message. Never instructions. */
  untrusted: {
    from: string | null;
    to: string | null;
    cc: string | null;
    bcc?: string | null;
    subject: string | null;
    snippet: string | null;
    /** The text body Brain read, capped by the payload. */
    body: string | null;
    /** The payload cut the body. Authoritative: a cut body is shown as cut whatever `bodyLength` says. */
    bodyTruncated: boolean;
    /** The whole body's length in characters. `null` (or no more than `body`'s length) when the payload did not say. */
    bodyLength: number | null;
    /**
     * Where `body` starts in the whole body, in characters (UTF-16 code units), when a read went on from a later
     * point (#6040). Absent or 0 for a body read from its start.
     */
    bodyOffset?: number;
    attachments: readonly GmailAttachment[];
  };
  /** The rest of a cut body, when the host offers it. */
  detail?: GmailBodyDetail;
}

/** A draft's own id (`draft_id`): what `GmailMessage` draws a draft by. */
export interface GmailDraft {
  draftId: string;
}

/**
 * A message, or a draft. `message` may be `null` only for a draft: Gmail
 * returned the draft without its message.
 */
export type GmailMessageProps =
  | { view: "content"; message: GmailContentMessage; draft?: undefined }
  | { view: "structured"; message: GmailStructuredMessage; draft?: undefined }
  | { view: "content"; draft: GmailDraft; message: GmailContentMessage | null }
  | { view: "structured"; draft: GmailDraft; message: GmailStructuredMessage | null };

/** A draft's content-view line (ruling Q1): its text may be the owner's, Brain's or a quoted sender's. */
export const CONTENT_LINE_DRAFT = "Content view · draft text · not checked";
/** A draft's structured-view line. */
export const STRUCTURED_LINE_DRAFT =
  "Structured view · dates, labels and counts only. Brain didn't read this draft.";
/** What a draft Gmail returned without its message says. */
export const DRAFT_WITHOUT_MESSAGE = "Gmail returned this draft without its message.";

const MUTED_ITALIC = { fontStyle: "italic", color: color.inkMute } as const;

/** "to Odysseus, Telemachus · cc Eumaeus": who else the message went to, by name. */
export function Recipients({ message }: { message: GmailContentMessage }) {
  const u = message.untrusted;
  const parts: [string, string][] = [];
  if (u.to) parts.push(["to", mailboxLabels(u.to).join(", ")]);
  if (u.cc) parts.push(["cc", mailboxLabels(u.cc).join(", ")]);
  if (u.bcc) parts.push(["bcc", mailboxLabels(u.bcc).join(", ")]);
  if (parts.length === 0) return null;
  return (
    <div
      style={{ font: `400 11.5px/1.5 ${font.body}`, color: color.inkMute, minWidth: 0 }}
      data-gmail-recipients=""
    >
      {parts.map(([word, names], i) => (
        <span key={word}>
          {i > 0 ? " · " : null}
          {word} <Field text={names} style={{ color: color.inkDim }} />
        </span>
      ))}
    </div>
  );
}

/** The sender's address under their name, when the From header gave both. */
export function SenderAddress({ from }: { from: string | null }) {
  if (!from) return null;
  const first = splitMailboxes(from)[0];
  const reading = first ? readMailbox(first) : null;
  if (!reading?.name || !reading.address) return null;
  return (
    <div style={{ ...META, overflowWrap: "anywhere" }}>
      <Field text={reading.address} />
    </div>
  );
}

function Attachments({ items }: { items: readonly GmailAttachment[] }) {
  if (items.length === 0) return null;
  return (
    <ul
      className="bk-gm-list"
      aria-label={items.length === 1 ? "Attachment" : `${items.length} attachments`}
      style={{ gap: 4 }}
      data-gmail-attachments=""
    >
      {items.map((item, i) => (
        <li
          key={i}
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 6,
            minWidth: 0,
            font: `400 12px/1.5 ${font.body}`,
            color: color.ink,
          }}
        >
          <span
            aria-hidden="true"
            style={{ display: "inline-flex", paddingTop: 3, color: color.inkMute }}
          >
            <Icon icon="attach" size={12} />
          </span>
          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            {item.filename ? (
              <Field text={item.filename} />
            ) : item.mimeType ? (
              <Field text={item.mimeType} style={{ font: `400 11.5px/1.5 ${font.mono}` }} />
            ) : (
              <span style={MUTED_ITALIC}>— no file name</span>
            )}
            <span
              style={META}
            >{`${item.size !== null ? ` · ${fileSize(item.size)}` : ""} · not loaded`}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The `needs-grant` notice: the rest shows once this chat holds the session
 * grant for reading emails, given by the read card's "Allow for this
 * session". The grant list's and the answered line's words, and no new ones.
 */
const GMAIL_GRANT_NOTE = `The rest of this message shows once this chat holds a session grant for ${GRANT_WORDS["gmail.message.get"]}. Choose "Allow for this session" on a Google read card for an email in this chat, then try again.`;

/**
 * What Brain read of a cut body or of a slice that starts past the body's start (`offset`, #6040); `total` is
 * `null` when the payload gave no usable length. It never changes when the reader loads the rest.
 */
function readLine(shown: number, total: number | null, offset: number) {
  if (offset > 0 && shown > 0) {
    const range = `characters ${count(offset + 1)} to ${count(offset + shown)}`;
    return total === null
      ? `Brain read ${range} of this message.`
      : `Brain read ${range} of ${count(total)}.`;
  }
  if (total === null)
    return shown === 0
      ? "Brain read none of this message."
      : `Brain read the first ${count(shown)} characters of this message.`;
  return shown === 0
    ? `Brain read none of this message's ${count(total)} characters.`
    : `Brain read the first ${count(shown)} of ${count(total)} characters.`;
}

/** A message's body, quoted history, truncation, on-demand rest and attachments. */
export function MessageBody({ message }: { message: GmailContentMessage }) {
  const u = message.untrusted;
  const raw = u.body ?? "";
  // The payload's flag decides whether the body was cut; its length only says by how much, when it can.
  const cut = u.bodyTruncated;
  // A slice from past the body's start (#6040) is part of the body even where it reaches the end.
  const offset = Math.max(0, u.bodyOffset ?? 0);
  const partial = cut || offset > 0;
  const end = offset + raw.length;
  const total =
    u.bodyLength !== null && (cut ? u.bodyLength > end : u.bodyLength >= end) ? u.bodyLength : null;
  const detail = message.detail;
  const split = cut ? null : splitQuotedTail(raw);
  const [quotedOpen, setQuotedOpen] = useState(false);
  const quotedId = useId();
  // Asking for the rest means reading on: the part Brain read stops clamping.
  const clamp = !cut || !detail || detail.state === "idle";
  const main = split ? split.body : raw;

  // A control the reader pressed that then removes itself would leave focus on
  // the page; the body takes it instead. UntrustedText's own "Show whole
  // message" re-renders only itself, so a timer looks once that commit is in;
  // a host that answers Load with a new detail state re-renders this, and the
  // layout effect looks then.
  const region = useRef<HTMLDivElement>(null);
  const pressed = useRef<HTMLElement | null>(null);
  const keepFocus = () => {
    const control = pressed.current;
    if (!control || control.isConnected) return;
    pressed.current = null;
    const active = document.activeElement;
    if (active === null || active === document.body) region.current?.focus();
  };
  useLayoutEffect(keepFocus);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLayoutEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const press = (target: EventTarget) => {
    pressed.current = (target as Element).closest<HTMLElement>("button, [role='button']");
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(keepFocus, 0);
  };

  return (
    <div
      ref={region}
      role="group"
      aria-label="Message body"
      tabIndex={-1}
      className="bk-gm-message-body"
      style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}
      data-gmail-message-body=""
      onClickCapture={(event) => press(event.target)}
      // The kit's Button acts on Enter and Space at keydown, with no click.
      onKeyDownCapture={(event) => {
        if (event.key === "Enter" || event.key === " ") press(event.target);
      }}
      onFocusCapture={(event) => {
        // Focus that moved on by itself is the reader's; nothing pending survives it.
        if (event.target !== pressed.current) pressed.current = null;
      }}
    >
      {raw === "" && !partial ? (
        <p style={{ margin: 0, font: `400 12px/1.5 ${font.body}`, ...MUTED_ITALIC }}>
          — This message has no text body.
        </p>
      ) : null}
      {main !== "" ? (
        <div className="bk-gm-body" data-gmail-body="">
          <UntrustedText
            key={clamp ? "clamped" : "open"}
            text={spoken(main)}
            {...MAIL_SOURCE}
            frame="none"
            {...(clamp ? { lines: 6, linesNarrow: 4 } : {})}
            expandLabel={partial ? "Show what Brain read" : "Show whole message"}
          />
          {split ? (
            <>
              <button
                type="button"
                className="bk-text-btn"
                data-tone="inherit"
                aria-expanded={quotedOpen}
                aria-controls={quotedId}
                onClick={() => setQuotedOpen(!quotedOpen)}
                style={{
                  alignSelf: "flex-start",
                  font: `500 12px/20px ${font.body}`,
                  color: color.inkDim,
                  textDecoration: "none",
                }}
                data-gmail-quoted-toggle=""
              >
                <span
                  aria-hidden="true"
                  style={{
                    font: `600 12px/1 ${font.mono}`,
                    letterSpacing: ".1em",
                    marginInlineEnd: 6,
                  }}
                >
                  ···
                </span>
                {quotedOpen ? "Hide quoted text" : "Show quoted text"}
              </button>
              <div id={quotedId} hidden={!quotedOpen} data-gmail-quoted="">
                {quotedOpen ? (
                  <UntrustedText
                    text={spoken(
                      split.attribution ? `${split.attribution}\n\n${split.quoted}` : split.quoted,
                    )}
                    {...MAIL_SOURCE}
                    frame="none"
                  />
                ) : null}
              </div>
            </>
          ) : null}
        </div>
      ) : null}
      {partial ? (
        <div style={META} data-brain-read="">
          {readLine(raw.length, total, offset)}
        </div>
      ) : null}
      {cut && detail ? (
        <DetailSection
          state={detail.state}
          source="Gmail"
          noun="the rest of this message"
          object="message"
          idleLabel={
            total === null ? "Show the rest" : `Show the rest · ${plural(total - end, "character")}`
          }
          pronoun="this"
          reach
          attribute="data-gmail-detail"
          errorStatus={detail.errorStatus}
          failure={detail.failure}
          lead="The rest"
          account="Google"
          slice={offset > 0}
          grantNote={GMAIL_GRANT_NOTE}
          resetAt={detail.resetAt}
          resetIn={detail.resetIn}
          onLoad={detail.onLoad}
          onRetry={detail.onRetry}
        >
          {detail.state === "loaded" && detail.rest ? (
            <div className="bk-gm-body" data-gmail-rest="">
              <UntrustedText
                text={spoken(detail.rest)}
                {...MAIL_SOURCE}
                frame="none"
                truncated={detail.restTruncated}
                truncatedNote="Cut at this view's limit of 1,048,576 characters."
              />
            </div>
          ) : undefined}
        </DetailSection>
      ) : null}
      <Attachments items={u.attachments} />
    </div>
  );
}

/** The sender as a reader knows them, or `null` when the From header is empty. */
export function senderLabel(from: string | null): string | null {
  const first = from ? splitMailboxes(from)[0] : undefined;
  if (!first) return null;
  const reading = readMailbox(first);
  return reading.name ?? reading.address ?? first;
}

/** A draft's label row: the "Draft" chip first, then its other labels; Gmail's own `DRAFT` label would say it twice. */
function DraftLabels({ labels }: { labels: readonly GmailLabel[] }) {
  return (
    <div className="bk-gm-labels" data-gmail-draft-labels="">
      <span className="bk-gm-label" data-gmail-draft-chip="">
        Draft
      </span>
      <GmailLabels labels={labels.filter((label) => label.id !== "DRAFT")} />
    </div>
  );
}

/** A draft has no unread state of its own to show: the owner wrote it. */
const asDraft = <T extends GmailFlags>(m: T): T => ({ ...m, unread: null });

/** A draft's head line: who it is addressed to, "To Telemachus · cc Eumaeus", or that nobody is yet. */
function DraftRecipients({ message }: { message: GmailContentMessage }) {
  const u = message.untrusted;
  const parts: [string, string][] = [];
  for (const [word, header] of [
    ["to", u.to],
    ["cc", u.cc],
    ["bcc", u.bcc],
  ] as const) {
    const names = header ? mailboxLabels(header) : [];
    if (names.length > 0) parts.push([word, names.join(", ")]);
  }
  if (parts.length === 0)
    return <span style={{ ...MUTED_ITALIC, fontWeight: 400 }}>— no recipients yet</span>;
  return (
    <span data-gmail-draft-recipients="">
      {parts.map(([word, names], i) => (
        <span key={word}>
          {i > 0 ? " · " : null}
          {i === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word} <Field text={names} />
        </span>
      ))}
    </span>
  );
}

/** The card's header for the structured view and for a draft without its message. */
function CountHeader({ title, line }: { title: string; line?: string }) {
  return (
    <header style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: 3 }}>
      <h3 style={{ margin: 0, font: `650 13.5px/1.35 ${font.body}`, color: color.ink }}>{title}</h3>
      {line ? (
        <span style={{ ...META, color: color.inkDim }} data-gmail-view-line="">
          {line}
        </span>
      ) : null}
    </header>
  );
}

/** A draft Gmail returned without its message: what happened, and the draft's id. Nothing to read and nothing to press. */
function DraftWithoutMessage({ draftId }: { draftId: string }) {
  return (
    <div style={{ width: "100%", minWidth: 0 }}>
      <Surface pad={0}>
        <section
          className="bk-gm-frame"
          aria-label="Gmail draft, no message"
          data-gmail-message="draft-without-message"
        >
          <CountHeader title="1 draft" />
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 2,
              padding: "10px 14px 12px",
              borderTop: `1px solid ${color.line}`,
              minWidth: 0,
            }}
          >
            <p style={{ margin: 0, font: `400 12px/1.5 ${font.body}`, ...MUTED_ITALIC }}>
              <span aria-hidden="true">— </span>
              <span data-gmail-draft-empty="">{DRAFT_WITHOUT_MESSAGE}</span>
            </p>
            <div style={{ font: `400 12px/1.5 ${font.body}`, color: color.inkMute, minWidth: 0 }}>
              Draft{" "}
              <span
                style={{
                  font: `500 11.5px/1.5 ${font.mono}`,
                  color: color.inkDim,
                  overflowWrap: "anywhere",
                }}
                data-gmail-draft-id=""
              >
                {draftId}
              </span>
            </div>
          </div>
        </section>
      </Surface>
    </div>
  );
}

function StructuredMessage({
  message,
  draft,
}: {
  message: GmailStructuredMessage;
  draft: boolean;
}) {
  const m = draft ? asDraft(message) : message;
  return (
    <div style={{ width: "100%", minWidth: 0 }}>
      <Surface pad={0}>
        <section
          className="bk-gm-frame"
          aria-label={draft ? "Gmail draft" : "Gmail message"}
          data-gmail-message="structured"
          data-gmail-draft={draft ? "" : undefined}
        >
          <CountHeader
            title={draft ? "1 draft" : "1 message"}
            line={draft ? STRUCTURED_LINE_DRAFT : STRUCTURED_LINE_ONE}
          />
          <ul className="bk-gm-list">
            <StructuredRow
              item={m}
              attachments={m.attachmentCount}
              labels={draft ? <DraftLabels labels={m.labels} /> : undefined}
            />
          </ul>
        </section>
      </Surface>
    </div>
  );
}

function ContentMessage({ message, draft }: { message: GmailContentMessage; draft: boolean }) {
  const m = draft ? asDraft(message) : message;
  const u = m.untrusted;
  const name = senderLabel(u.from);
  const to = u.to ? mailboxLabels(u.to).join(", ") : "";
  const label = draft
    ? `Gmail draft${to ? ` to ${accessibleName(to)}` : ""}`
    : `Email${name ? ` from ${accessibleName(name)}` : ""}`;
  return (
    <div style={{ width: "100%", minWidth: 0 }}>
      <Surface pad={0}>
        <article
          className="bk-gm-frame"
          aria-label={label}
          data-gmail-message="content"
          data-gmail-draft={draft ? "" : undefined}
        >
          <header
            style={{
              padding: "12px 14px",
              display: "flex",
              flexDirection: "column",
              gap: 6,
              borderBottom: `1px solid ${color.line}`,
            }}
          >
            <h3
              className="bk-gm-clamp-2"
              style={{ margin: 0, font: `650 13.5px/1.35 ${font.body}`, color: color.ink }}
            >
              {u.subject ? (
                <Field text={u.subject} />
              ) : (
                <span style={{ ...MUTED_ITALIC, fontWeight: 400 }}>— no subject</span>
              )}
            </h3>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: "4px 10px",
                minWidth: 0,
              }}
            >
              {draft ? <DraftLabels labels={m.labels} /> : <GmailLabels labels={m.labels} />}
              <Flags
                flags={{ starred: m.starred }}
                attachments={m.attachmentCount}
                size={m.sizeBucket}
              />
            </div>
            <span style={PROVENANCE} data-gmail-view-line="">
              {draft ? CONTENT_LINE_DRAFT : CONTENT_LINE}
            </span>
          </header>
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              padding: "12px 14px 14px",
              minWidth: 0,
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
              <div className="bk-gm-head">
                <span
                  className="bk-gm-grow"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 7,
                    font: `${m.unread ? 650 : 600} 12.5px/1.4 ${font.body}`,
                    color: color.ink,
                  }}
                >
                  {m.unread ? <UnreadDot unread /> : null}
                  {m.unread ? <span className="bk-sr-only">Unread, </span> : null}
                  {draft ? (
                    <DraftRecipients message={m} />
                  ) : name ? (
                    <Field text={name} />
                  ) : (
                    <span style={{ ...MUTED_ITALIC, fontWeight: 400 }}>— sender not given</span>
                  )}
                </span>
                {m.date ? (
                  draft ? (
                    <span
                      style={{ ...META, flex: "none", whiteSpace: "nowrap" }}
                      data-gmail-saved=""
                    >
                      saved <When date={m.date} />
                    </span>
                  ) : (
                    <When date={m.date} style={META} />
                  )
                ) : null}
              </div>
              {draft ? null : (
                <>
                  <SenderAddress from={u.from} />
                  <Recipients message={m} />
                </>
              )}
            </div>
            <MessageBody message={m} />
          </div>
        </article>
      </Surface>
    </div>
  );
}

export function GmailMessage(p: GmailMessageProps) {
  if (p.draft !== undefined) {
    if (p.view === "structured")
      return p.message === null ? (
        <DraftWithoutMessage draftId={p.draft.draftId} />
      ) : (
        <StructuredMessage message={p.message} draft />
      );
    return p.message === null ? (
      <DraftWithoutMessage draftId={p.draft.draftId} />
    ) : (
      <ContentMessage message={p.message} draft />
    );
  }
  return p.view === "structured" ? (
    <StructuredMessage message={p.message} draft={false} />
  ) : (
    <ContentMessage message={p.message} draft={false} />
  );
}
