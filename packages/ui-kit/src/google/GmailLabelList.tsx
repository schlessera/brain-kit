import { useId, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../primitives/Button.js";
import { Surface } from "../primitives/Surface.js";
import { color, font } from "../var-tokens.js";
import { CAPS, META, SYSTEM_WORDS, count, plural } from "./shared.js";

/**
 * `GmailLabelList` — an account's labels, as `list_labels` answered (#4653;
 * design brief of 2026-12-04 §2, ruling Q2 of 2026-12-06). The inventory of
 * the account, not a thread's chip row: `GmailLabels` stays that.
 *
 * - **Two labelled lists.** "System labels" in Gmail's fixed order (Inbox,
 *   Starred, Important, Sent, Draft, Spam, Trash, Chat, Unread, Primary,
 *   Social, Promotions, Updates, Forums, then the superstars), then "Your
 *   labels", sorted alphabetically (Q2).
 * - **Every system label is a word**, the superstars too ("Yellow star",
 *   "Red bang"). The chip row's flag filter does not apply: an inventory of
 *   UNREAD and STARRED lists both. A system label the kit has no word for
 *   is listed by its id, in mono, after the superstars, never dropped.
 * - **The owner's label names** arrive escaped by the host (ruling 5 of
 *   #4207): shown as written, isolated in `<bdi>`, never clamped and
 *   wrapping anywhere. Gmail's nesting slash stays: "Ithaca/House". A name
 *   the host withheld shows the label's id, in mono, as `GmailLabels` does;
 *   those come after the named ones.
 * - **Counts**, threads first, then messages: "12 unread · 340 threads",
 *   "18 unread · 512 messages". A zero unread count is not drawn ("340
 *   threads"), but a screen reader still hears it. A count the payload did
 *   not give is "—", heard as "count not given", and never shown as 0.
 * - **Long inventories**: every system label, then the first 12 of the
 *   owner's (`limit`), then "Show all N labels", which expands in place and
 *   moves focus to the first row it revealed.
 * - **Empty**: "Gmail returned no labels for this account."
 *
 * The header says what the list is: "Labels · N", that the view holds label
 * names and counts and Brain read no message, and that it includes labels
 * hidden in Gmail's sidebar (the projection carries no visibility). Rows are
 * not controls: the only target is "Show all", a reaching `Button`.
 * Presentational, props and callbacks only; the counts arrive as numbers and
 * the kit formats them.
 */
export interface GmailAccountLabel {
  id: string;
  /** A user label's name as the host escaped it, or `null` when the host withheld it. */
  name: string | null;
  type: "system" | "user";
  messagesTotal: number | null;
  messagesUnread: number | null;
  threadsTotal: number | null;
  threadsUnread: number | null;
}

export interface GmailLabelListProps {
  labels: readonly GmailAccountLabel[];
  /** The owner's labels shown before "Show all N labels". Defaults to 12. */
  limit?: number;
}

/** The view line: what the list holds. */
export const LABELS_LINE =
  "Structured view · label names and counts. Brain didn't read any messages.";
/** What the projection cannot tell apart. */
export const LABELS_META = "Includes labels hidden in Gmail's sidebar.";

/** Gmail's system labels in its own order; the words are the chip row's, with the two it says as flags. */
const SYSTEM_ORDER = [
  "INBOX",
  "STARRED",
  "IMPORTANT",
  "SENT",
  "DRAFT",
  "SPAM",
  "TRASH",
  "CHAT",
  "UNREAD",
  "CATEGORY_PERSONAL",
  "CATEGORY_SOCIAL",
  "CATEGORY_PROMOTIONS",
  "CATEGORY_UPDATES",
  "CATEGORY_FORUMS",
] as const;
const FLAG_WORDS: Readonly<Record<string, string>> = { STARRED: "Starred", UNREAD: "Unread" };

/** The superstars' colours and shapes, in the chip row's order (`AS_FLAGS`). */
const COLOURS = ["YELLOW", "ORANGE", "RED", "PURPLE", "BLUE", "GREEN"];
const SHAPES = ["STAR", "BANG", "GUILLEMET", "CHECK", "INFO", "QUESTION", "CIRCLE"];
const SUPERSTAR = new RegExp(`^(${COLOURS.join("|")})_(${SHAPES.join("|")})$`);

/** A label as a row shows it. */
interface Row {
  label: GmailAccountLabel;
  /** "Inbox", "Yellow star", or the owner's name. */
  text: string;
  /** Drawn as the id, in mono: a withheld name, or a system label the kit has no word for. */
  idOnly: boolean;
  /** Where it sorts among the system labels. */
  rank: number;
}

const word = (id: string) => id.charAt(0) + id.slice(1).toLowerCase();

function systemRow(label: GmailAccountLabel): Row {
  const known = SYSTEM_ORDER.indexOf(label.id as (typeof SYSTEM_ORDER)[number]);
  if (known >= 0)
    return {
      label,
      text: SYSTEM_WORDS[label.id] ?? FLAG_WORDS[label.id]!,
      idOnly: false,
      rank: known,
    };
  const star = SUPERSTAR.exec(label.id);
  if (star) {
    const rank =
      SYSTEM_ORDER.length + SHAPES.indexOf(star[2]!) * COLOURS.length + COLOURS.indexOf(star[1]!);
    return { label, text: `${word(star[1]!)} ${star[2]!.toLowerCase()}`, idOnly: false, rank };
  }
  return { label, text: label.id, idOnly: true, rank: Number.POSITIVE_INFINITY };
}

const byText = (a: Row, b: Row) =>
  a.text.localeCompare(b.text, "en", { sensitivity: "base", numeric: true }) ||
  (a.label.id < b.label.id ? -1 : a.label.id > b.label.id ? 1 : 0);

/** The two groups, each in its order. */
function accountLabelRows(labels: readonly GmailAccountLabel[]): {
  system: Row[];
  user: Row[];
} {
  const system = labels
    .filter((l) => l.type === "system")
    .map(systemRow)
    .sort((a, b) => a.rank - b.rank || byText(a, b));
  const named: Row[] = [];
  const withheld: Row[] = [];
  for (const label of labels) {
    if (label.type !== "user") continue;
    if (label.name === null) withheld.push({ label, text: label.id, idOnly: true, rank: 0 });
    else named.push({ label, text: label.name, idOnly: false, rank: 0 });
  }
  return { system, user: [...named.sort(byText), ...withheld.sort(byText)] };
}

/** An unread figure is drawn unless it is a zero: a missing one is drawn as "—", never left out. */
const drawsUnread = (unread: number | null) => unread === null || unread > 0;

/** One kind of count as drawn: "12 unread · 340 threads", "340 threads", "— unread · — threads". */
function drawnCounts(unread: number | null, total: number | null, noun: string): string {
  const parts: string[] = [];
  if (drawsUnread(unread)) parts.push(`${unread === null ? "—" : count(unread)} unread`);
  parts.push(total === null ? `— ${noun}s` : plural(total, noun));
  return parts.join(" · ");
}

/** The same counts as a screen reader hears them; a zero is said, a missing count is never a 0. */
function spokenCounts(unread: number | null, total: number | null, noun: string): string {
  const nouns = (n: number) => (n === 1 ? noun : `${noun}s`);
  if (unread !== null && total !== null)
    return `${count(unread)} of ${count(total)} ${nouns(total)} unread`;
  if (total !== null) return `${plural(total, noun)}, unread count not given`;
  if (unread !== null) return `${count(unread)} ${nouns(unread)} unread, total count not given`;
  return `${noun}s: count not given`;
}

function LabelRow({ row, rowRef }: { row: Row; rowRef?: (el: HTMLLIElement | null) => void }) {
  const l = row.label;
  const threads = drawnCounts(l.threadsUnread, l.threadsTotal, "thread");
  const messages = drawnCounts(l.messagesUnread, l.messagesTotal, "message");
  // Each kind gets its own line whenever an unread figure is drawn, so no unread count reads as the other's.
  const split = drawsUnread(l.threadsUnread) || drawsUnread(l.messagesUnread);
  const spoken = `${spokenCounts(l.threadsUnread, l.threadsTotal, "thread")}, ${spokenCounts(l.messagesUnread, l.messagesTotal, "message")}`;
  return (
    <li
      ref={rowRef}
      className="bk-gm-lrow"
      aria-label={`${row.text}: ${spoken}`}
      data-gmail-account-label={l.id}
      data-id-only={row.idOnly ? "" : undefined}
    >
      <span
        className="bk-gm-lname"
        style={{
          font: row.idOnly ? `500 11.5px/1.45 ${font.mono}` : `500 12.5px/1.4 ${font.body}`,
          color: color.ink,
          overflowWrap: "anywhere",
          minWidth: 0,
        }}
      >
        <bdi>{row.text}</bdi>
      </span>
      <span
        aria-hidden="true"
        className="bk-gm-lcounts"
        style={{ ...META, display: "flex", flexDirection: "column", minWidth: 0 }}
        data-gmail-label-counts=""
      >
        {split ? (
          <>
            <span>{threads}</span>
            <span>{messages}</span>
          </>
        ) : (
          <span>{`${threads} · ${messages}`}</span>
        )}
      </span>
      <span className="bk-sr-only">{`: ${spoken}`}</span>
    </li>
  );
}

/** A group's heading: mono caps over its rows, a hairline above. */
const GROUP_HEADING = {
  ...CAPS,
  margin: 0,
  padding: "10px 14px 6px",
  borderTop: `1px solid ${color.line}`,
} as const;

const FOOT = {
  display: "flex",
  flexDirection: "column",
  gap: 6,
  padding: "10px 14px 12px",
  borderTop: `1px solid ${color.line}`,
} as const;

export function GmailLabelList(p: GmailLabelListProps) {
  const limit = p.limit ?? 12;
  const { system, user } = accountLabelRows(p.labels);
  const [all, setAll] = useState(false);
  const focusNext = useRef(false);
  const firstRevealed = useRef<HTMLLIElement | null>(null);
  const systemId = useId();
  const userId = useId();

  useLayoutEffect(() => {
    if (!all || !focusNext.current) return;
    focusNext.current = false;
    const el = firstRevealed.current;
    if (!el) return;
    el.tabIndex = -1;
    el.focus();
  }, [all]);

  const shown = all || user.length <= limit ? user : user.slice(0, limit);
  const hidden = user.length - shown.length;

  return (
    // The card fills its column: in a start-aligned flex parent a Surface alone would shrink to its content.
    <div style={{ width: "100%", minWidth: 0 }}>
      <Surface pad={0}>
        <section className="bk-gm-frame" aria-label="Gmail labels" data-gmail-label-list="">
          <header
            style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: 3 }}
          >
            <h3 style={{ margin: 0, font: `650 13.5px/1.35 ${font.body}`, color: color.ink }}>
              {`Labels · ${count(p.labels.length)}`}
            </h3>
            <span style={{ ...META, color: color.inkDim }} data-gmail-view-line="">
              {LABELS_LINE}
            </span>
            <span style={META} data-gmail-labels-meta="">
              {LABELS_META}
            </span>
          </header>
          {p.labels.length === 0 ? (
            <p
              style={{
                margin: 0,
                padding: "10px 14px 14px",
                borderTop: `1px solid ${color.line}`,
                font: `400 12px/1.5 ${font.body}`,
                color: color.inkMute,
              }}
              data-gmail-labels-empty=""
            >
              <span aria-hidden="true">— </span>
              <span>Gmail returned no labels for this account.</span>
            </p>
          ) : null}
          {system.length > 0 ? (
            <>
              <h4 id={systemId} style={GROUP_HEADING}>
                System labels
              </h4>
              <ul className="bk-gm-list" aria-labelledby={systemId} data-gmail-label-group="system">
                {system.map((row) => (
                  <LabelRow key={row.label.id} row={row} />
                ))}
              </ul>
            </>
          ) : null}
          {user.length > 0 ? (
            <>
              <h4 id={userId} style={GROUP_HEADING}>
                Your labels
              </h4>
              <ul className="bk-gm-list" aria-labelledby={userId} data-gmail-label-group="user">
                {shown.map((row, i) => (
                  <LabelRow
                    key={row.label.id}
                    row={row}
                    rowRef={i === limit ? (el) => void (firstRevealed.current = el) : undefined}
                  />
                ))}
              </ul>
            </>
          ) : null}
          {hidden > 0 ? (
            <div style={FOOT}>
              <Button
                label={`Show all ${plural(user.length, "label")}`}
                tone="ghost"
                size="md"
                reach
                onClick={() => {
                  focusNext.current = true;
                  setAll(true);
                }}
              />
            </div>
          ) : null}
        </section>
      </Surface>
    </div>
  );
}
