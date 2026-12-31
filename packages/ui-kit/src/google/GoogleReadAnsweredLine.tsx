import { useEffect, useId, useRef, useState, type CSSProperties } from "react";

import { Button } from "../primitives/Button.js";
import { Icon } from "../primitives/Icon.js";
import { accent, color, font } from "../var-tokens.js";
import {
  box,
  choiceLabel,
  firstLine,
  GoogleMessage,
  knownChoiceLabel,
  note,
  OPERATION,
  WITHHELD_NOTE,
  type GoogleReadOperation,
  type GoogleReadRequest,
} from "./GoogleReadApprovalCard.js";
import { CAPS, Field, META } from "./shared.js";

/**
 * Google's read requests that Brain answered without a card (#5215; the
 * 2026-12-02 session-grant amendment of ruling 8): the read card's quieter
 * sibling.
 *
 * Google asks before every mail read. While the owner's "Allow for this
 * session" grant holds, the host answers Google's requests for that
 * operation with Allow once, and once a search has run it answers that
 * search's own thread reads the same way. A thread read's listing answers
 * its page's reads of the emails it listed (#6038). A change does too, for the reads it
 * repeats after its card and for its draft's read-back (#5517). Google's elicitation guide still
 * wants every request shown, so each one the host answered is a line here.
 * Presentational only: no store, no fetch, no grouping.
 *
 * - **One line per request, or one for a run of them** from one call
 *   ("Google asked to read 3 threads: allowed for this session"). The line
 *   says what answered: the session grant, or the search, thread read or
 *   change the reads belong to.
 *   Pass a run only when the records name the same call; a consumer that
 *   cannot tell passes one entry per line.
 * - **Its details are Google's dialog as the payload carries it**, inert as
 *   on the card: each request's message (bold and line breaks only, a link
 *   or an image stays text, every hidden character drawn as its marker,
 *   three lines then "Show all"), its question, the choices it offered and
 *   the one Brain sent.
 * - **A grant's line ends that grant**: one press, one call. A search's, a
 *   thread read's or a change's own reads have no grant to end, so their line
 *   has no control.
 * - **An answer that never left is withheld** (#5576): Brain chose Allow
 *   once, then the request that carried it was stopped before it reached
 *   Google. The line says "withheld" where it would say what answered, in red,
 *   and its details say Google never received it, with the host's cause.
 * - **The outcome always shows** (#5604 item 12): on a narrow line, "Google
 *   asked to …" is cut first, and Google's own first line takes only the room
 *   left, so what answered, or "withheld", is never what the ellipsis hides.
 *   Where the line is too narrow for the ask to say anything (a phone, beside
 *   End grant), the ask is clipped from view and the outcome stands alone
 *   (`bk-google-answered`, components.css); the ask stays in the toggle's
 *   accessible name and in the details. An outcome wider than the whole line
 *   (a grant's run partly withheld, beside End grant at 320px) wraps onto a
 *   second line instead of being cut, breaking before its count ("1
 *   withheld"), never inside it.
 * - **The owner's Undo answers too** (#5774): its own precondition reads are a
 *   change's reads, allowed with the change, and a read it does not own is
 *   declined, drawn "not allowed" as the read card draws Don't allow, its
 *   details giving the host's cause. The undo keeps none of Google's dialog,
 *   so a request with no choices draws no Choices row, only what Brain sent
 *   and the id the read named.
 */

/** One request the host answered without a card. Every string in `request` but `operation`, `tool` and `choices` is untrusted. */
export interface GoogleReadAnsweredEntry {
  /** The answered record's id. */
  id: string;
  request: GoogleReadRequest;
  /** Google's value Brain chose: Allow once. */
  choice: string;
  /**
   * The answer never left (#5576): the request that carried it was stopped
   * before it reached Google. `reason` is the host's own reason token, drawn as written.
   */
  withheld?: { reason: string };
  /**
   * Brain answered nothing (#5774): the owner's Undo declined a read it did
   * not own, so Google ran none, and `choice` is not drawn. `reason` is the
   * host's own reason token, drawn as written. A declined entry is a line of its own.
   */
  declined?: { reason: string };
}

/**
 * Where a grant stands, as the consumer knows it: still live (it can be
 * ended), being ended, ended (by the owner, or because it lapsed), or not
 * known (the list has not answered).
 */
export type GoogleReadGrantState = "live" | "ending" | "ended" | "unknown";

/**
 * What answered the requests: the session's grant for the operation, or the search, thread read (#6038) or change
 * they belong to.
 */
export type GoogleReadAnsweredBy =
  | { kind: "grant"; grant: GoogleReadGrantState }
  | { kind: "search" }
  | { kind: "thread" }
  | { kind: "write" };

export interface GoogleReadAnsweredLineProps {
  /** The answered requests, oldest first: one, or a run that names one call, all for one tool. */
  entries: readonly GoogleReadAnsweredEntry[];
  answeredBy: GoogleReadAnsweredBy;
  /**
   * Ends the grant that answered. Offered only for a live grant; a search's, a thread read's or a change's reads have
   * none.
   */
  onEndGrant?: () => void;
}

/**
 * Google's tool to the operation it reads. A search's own thread reads carry `get_thread` and the operation
 * `gmail.thread.get`, with the search as their owner (`gmail.search`, #6039), so they read as thread reads.
 */
const BY_TOOL: Record<string, GoogleReadOperation> = {
  list_calendars: "calendar.calendars.list",
  list_events: "calendar.events.list",
  search_events: "calendar.events.search",
  get_event: "calendar.events.get",
  suggest_time: "calendar.freebusy",
  search_threads: "gmail.search",
  get_thread: "gmail.thread.get",
  get_message: "gmail.message.get",
  get_draft: "gmail.draft.get",
  list_labels: "gmail.labels.list",
};

/** What the request reads, by its tool where the kit knows it. */
const readOperation = (request: GoogleReadRequest): GoogleReadOperation =>
  BY_TOOL[request.tool] ?? request.operation;

/** "read a thread", "read 3 threads", "search your mail 2 times". */
function askWords(operation: GoogleReadOperation, n: number): string {
  const times = n === 1 ? "" : ` ${n} times`;
  switch (operation) {
    case "calendar.calendars.list":
      return `list your calendars${times}`;
    case "calendar.events.list":
      return `list calendar events${times}`;
    case "calendar.events.search":
      return `search your primary calendar${times}`;
    case "calendar.events.get":
      return `read an event${times}`;
    case "calendar.freebusy":
      return `check availability${times}`;
    case "gmail.search":
      return `search your mail${times}`;
    case "gmail.thread.get":
      return n === 1 ? "read a thread" : `read ${n} threads`;
    case "gmail.message.get":
      return n === 1 ? "read an email" : `read ${n} emails`;
    case "gmail.draft.get":
      return n === 1 ? "read a draft" : `read ${n} drafts`;
    case "gmail.labels.list":
      return `list your labels${times}`;
  }
}

/** What the grant covers, in the words the grant list uses. */
export const GRANT_WORDS: Record<GoogleReadOperation, string> = {
  "calendar.calendars.list": "listing your calendars",
  "calendar.events.list": "listing calendar events",
  "calendar.events.search": "searching your primary calendar",
  "calendar.events.get": "reading events",
  "calendar.freebusy": "checking availability",
  "gmail.search": "searching your mail",
  "gmail.thread.get": "reading threads",
  "gmail.message.get": "reading emails",
  "gmail.draft.get": "reading drafts",
  "gmail.labels.list": "listing your labels",
};

const ANSWERED_BY = {
  grant: "allowed for this session",
  search: "allowed with the search",
  thread: "allowed with the thread read",
  write: "allowed with the change",
} as const;

/** Why Brain answered, or only chose an answer that never left (#5576), by what answered. */
function why(answeredBy: GoogleReadAnsweredBy, verb: "answered" | "chose", words: string): string {
  switch (answeredBy.kind) {
    case "grant":
      return `Brain ${verb} Allow once for you: this chat holds a session grant for ${words}.`;
    case "search":
      return `Brain ${verb} Allow once for you: these reads belong to a search you allowed.`;
    case "thread":
      return `Brain ${verb} Allow once for you: these reads belong to a thread read you allowed.`;
    case "write":
      return `Brain ${verb} Allow once for you: these reads belong to a change you allowed.`;
  }
}

const ICON = { grant: "repeat", search: "search", thread: "thread", write: "edit" } as const;

/** What the details say when answers never left (#5576): one, all of several, or some of them. */
function withheldNote(held: number, count: number): string {
  if (count === 1) return WITHHELD_NOTE;
  if (held === count)
    return "Google never received these answers: each was stopped before it left.";
  return held === 1
    ? "Google never received one of these answers: it was stopped before it left."
    : `Google never received ${held} of these answers: each was stopped before it left.`;
}

const row: CSSProperties = { display: "flex", alignItems: "center", gap: 8, minWidth: 0 };
/**
 * The closed line's three parts, side by side: the ask, cut first; the
 * outcome, never cut, which wraps only when it alone is wider than the line;
 * Google's first line, which takes only what is left. `pre` keeps the space
 * each part ends or starts with, which a flex item would otherwise drop.
 */
const ask: CSSProperties = {
  flex: "0 1 auto",
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "pre",
};
const rest: CSSProperties = {
  flex: "1 1 0",
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};
const dd: CSSProperties = {
  margin: 0,
  minWidth: 0,
  font: `400 11px/1.5 ${font.mono}`,
  color: color.inkDim,
};

/** Google's dialog for one request, inert: its message, its question, the choices offered and the one sent. */
function Dialog({ entry }: { entry: GoogleReadAnsweredEntry }) {
  const { request } = entry;
  const sent = request.choices.indexOf(entry.choice);
  // A request whose choices were not kept (an owner's undo, #5774) still names a choice Brain knows in its own words.
  const known = sent === -1 ? knownChoiceLabel(request.operation, entry.choice) : null;
  const sentLabel =
    sent !== -1
      ? choiceLabel(request, sent)
      : known !== null
        ? { text: known, known: true }
        : { text: entry.choice, known: false };
  const withheld = entry.withheld;
  const declined = entry.declined;
  // What the host gave as its cause: why the answer never left, or why Brain answered nothing.
  const cause = declined?.reason ?? withheld?.reason;
  const ids: [string, string | undefined][] = [
    ["Calendar id", request.arguments.calendarId],
    ["Event id", request.arguments.eventId],
    ["From", request.arguments.startTime],
    ["Until", request.arguments.endTime],
    ["Attendees", request.arguments.attendeeEmails?.join(", ")],
    ["Duration", request.arguments.durationMinutes?.toString()],
    ["Thread id", request.arguments.threadId],
    ["Message id", request.arguments.messageId],
    ["Draft id", request.arguments.draftId],
  ];
  return (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}
      data-google-answered-dialog={entry.id}
    >
      {request.message !== undefined && request.message !== "" ? (
        <GoogleMessage text={request.message} truncated={request.messageTruncated} />
      ) : null}
      <dl
        style={{
          margin: 0,
          display: "grid",
          gridTemplateColumns: "auto minmax(0, 1fr)",
          columnGap: 10,
          rowGap: 6,
          alignItems: "baseline",
        }}
      >
        {request.question !== undefined ? (
          <>
            <dt style={CAPS}>Question</dt>
            <dd
              style={{ ...dd, font: `400 12px/1.5 ${font.body}`, color: color.ink }}
              data-google-answered-question=""
            >
              <Field text={request.question} />
              {request.questionTruncated ? (
                <span style={{ ...META, display: "block" }}>Cut to fit</span>
              ) : null}
            </dd>
          </>
        ) : null}
        {request.arguments.query !== undefined ? (
          <>
            <dt style={CAPS}>Query</dt>
            <dd style={{ ...dd, color: color.ink }}>
              <Field text={request.arguments.query} />
            </dd>
          </>
        ) : null}
        {request.choices.length > 0 ? (
          <>
            <dt style={CAPS}>Choices</dt>
            <dd style={dd}>
              <ul
                style={{
                  margin: 0,
                  padding: 0,
                  listStyle: "none",
                  display: "flex",
                  flexDirection: "column",
                  gap: 2,
                }}
                data-google-answered-choices=""
              >
                {request.choices.map((value, i) => {
                  const label = request.labels?.[i];
                  return (
                    <li
                      key={`${i}-${value}`}
                      style={{ overflowWrap: "anywhere" }}
                      data-sent={i === sent ? "" : undefined}
                    >
                      <span style={{ color: color.ink }}>
                        <Field text={value} />
                      </span>
                      {" · "}
                      {label !== undefined && label !== "" ? (
                        <span style={{ fontFamily: font.body }}>
                          <Field text={label} />
                          {request.labelsTruncated?.[i] ? " (cut)" : ""}
                        </span>
                      ) : (
                        <span style={{ fontStyle: "italic" }}>no label</span>
                      )}
                      {i === sent ? (
                        <span
                          style={{
                            color: withheld ? accent.red.ink : accent.teal.ink,
                            fontWeight: 600,
                          }}
                        >
                          {withheld ? " · withheld" : " · sent"}
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </dd>
          </>
        ) : null}
        {declined ? null : (
          <>
            <dt style={CAPS}>{withheld ? "Withheld" : "Sent"}</dt>
            <dd
              style={{ ...dd, font: `500 12px/1.5 ${font.body}`, color: color.ink }}
              data-google-answered-sent=""
            >
              {sentLabel.known ? sentLabel.text : <Field text={sentLabel.text} />}
            </dd>
          </>
        )}
        {cause ? (
          <>
            <dt style={CAPS}>Cause</dt>
            <dd
              style={{ ...dd, color: color.ink, overflowWrap: "anywhere" }}
              data-google-answered-withheld={withheld ? "" : undefined}
              data-google-answered-declined={declined ? "" : undefined}
            >
              {cause}
            </dd>
          </>
        ) : null}
        {ids.map(([name, value]) =>
          value !== undefined ? (
            <div key={name} style={{ display: "contents" }}>
              <dt style={CAPS}>{name}</dt>
              <dd style={dd}>
                <Field text={value} />
              </dd>
            </div>
          ) : null,
        )}
      </dl>
    </div>
  );
}

export function GoogleReadAnsweredLine(p: GoogleReadAnsweredLineProps) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const grant = p.answeredBy.kind === "grant" ? p.answeredBy.grant : null;
  const ending = grant === "ending";
  const endRef = useRef<HTMLButtonElement | null>(null);
  const pendingFocus = useRef(false);
  const sawEnding = useRef(ending);
  useEffect(() => {
    const disarm = (event: Event) => {
      if (!pendingFocus.current) return;
      const target = endRef.current;
      if (
        event.target instanceof Node &&
        (!target || (event.target !== target && !target.contains(event.target)))
      ) {
        pendingFocus.current = false;
      }
    };
    document.addEventListener("focusin", disarm, true);
    document.addEventListener("pointerdown", disarm, true);
    return () => {
      document.removeEventListener("focusin", disarm, true);
      document.removeEventListener("pointerdown", disarm, true);
    };
  }, []);
  useEffect(() => {
    if (ending) {
      sawEnding.current = true;
      return;
    }
    const wasEnding = sawEnding.current;
    sawEnding.current = false;
    if (!wasEnding || !pendingFocus.current) return;
    pendingFocus.current = false;
    const button = endRef.current;
    const active = document.activeElement;
    if (
      button &&
      button.isConnected &&
      !button.disabled &&
      (!active || active === document.body || active === document.documentElement)
    ) {
      button.focus({ preventScroll: true });
    }
  }, [ending]);
  const first = p.entries[0];
  if (!first) return null;
  const operation = readOperation(first.request);
  const count = p.entries.length;
  const summary = count === 1 ? firstLine(first.request.message) : null;
  const words = GRANT_WORDS[first.request.grantOperation ?? operation];
  const endable = grant === "live" || grant === "ending";
  const held = p.entries.filter((entry) => entry.withheld).length;
  const allHeld = held === count;
  // Brain answered nothing (#5774): drawn as the read card draws Don't allow, with no why but the host's cause.
  const declined = p.entries.filter((entry) => entry.declined).length;
  const refused = declined === count;
  // A run partly withheld keeps its count with its word, so where the outcome wraps it breaks before "1 withheld", never inside it.
  const outcome = refused ? (
    "not allowed"
  ) : held === 0 ? (
    ANSWERED_BY[p.answeredBy.kind]
  ) : allHeld ? (
    "withheld"
  ) : (
    <>
      {`${ANSWERED_BY[p.answeredBy.kind]}, `}
      <span style={{ whiteSpace: "nowrap" }} data-google-answered-held="">
        {`${held} withheld`}
      </span>
    </>
  );
  // Brain chose Allow once for each request, and answered Google only where that answer left: a line none of whose answers left says "chose".
  const verb = held > 0 && allHeld ? "chose" : "answered";
  return (
    <div
      style={{ ...box, gap: 8, padding: open ? "0 12px 12px" : "0 12px", borderWidth: 1 }}
      data-google-read-answered=""
      data-answered-by={p.answeredBy.kind}
      data-entries={count}
      data-withheld={held > 0 ? held : undefined}
      data-declined={declined > 0 ? declined : undefined}
    >
      <div style={row}>
        <button
          type="button"
          className="bk-row"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={() => setOpen(!open)}
          style={{
            ...row,
            flex: 1,
            gap: 7,
            minHeight: 44,
            textAlign: "start",
            font: `500 12px/1.4 ${font.body}`,
            color: color.ink,
            background: "transparent",
            border: 0,
            padding: 0,
            cursor: "pointer",
          }}
          data-google-answered-toggle=""
        >
          <Icon
            icon={refused ? "deny" : held > 0 ? "withdrawn" : ICON[p.answeredBy.kind]}
            size={13}
            color={refused || held > 0 ? accent.red.ink : accent.teal.ink}
          />
          <span
            className="bk-google-answered-summary"
            style={{
              flex: 1,
              minWidth: 0,
              display: "flex",
              overflow: "hidden",
              containerType: "inline-size",
              containerName: "bk-google-answered",
            }}
            data-google-answered-summary=""
          >
            <span className="bk-google-answered-ask" style={ask} data-google-answered-ask="">
              {`Google asked to ${askWords(operation, count)}: `}
            </span>
            <span
              className="bk-google-answered-outcome"
              style={{
                flex: "none",
                maxWidth: "100%",
                whiteSpace: "normal",
                fontWeight: 600,
                color: refused || held > 0 ? accent.red.ink : undefined,
              }}
              data-google-answered-outcome=""
            >
              {outcome}
            </span>
            {summary ? (
              <span style={rest}>
                <span style={{ whiteSpace: "pre" }}>{" · "}</span>
                <Field text={summary} />
              </span>
            ) : null}
          </span>
          <span
            aria-hidden="true"
            style={{
              flex: "none",
              display: "inline-flex",
              transform: open ? "rotate(90deg)" : undefined,
            }}
          >
            <Icon icon="next" size={11} color={color.inkMute} />
          </span>
        </button>
        {endable && p.onEndGrant ? (
          <Button
            label="End grant"
            ariaLabel={`End this chat's grant for ${words}`}
            tone="ghost"
            size="sm"
            block={false}
            reach
            disabled={ending}
            buttonRef={endRef}
            onClick={() => {
              if (endRef.current && document.activeElement === endRef.current) {
                pendingFocus.current = true;
              }
              p.onEndGrant?.();
            }}
            style={{ flex: "none" }}
          />
        ) : grant === "ended" ? (
          <span style={{ ...META, flex: "none" }} data-google-grant-ended="">
            Grant ended
          </span>
        ) : null}
      </div>
      <div
        id={detailsId}
        hidden={!open}
        style={{
          display: open ? "flex" : undefined,
          flexDirection: "column",
          gap: 12,
          minWidth: 0,
        }}
      >
        {open ? (
          <>
            {refused ? null : (
              <p style={{ ...note, color: color.inkDim }} data-google-answered-why="">
                {why(p.answeredBy, verb, words)}
              </p>
            )}
            {held > 0 ? (
              <p style={{ ...note, color: accent.red.ink }} data-google-answered-withheld-note="">
                {withheldNote(held, count)}
              </p>
            ) : null}
            {count === 1 ? (
              <Dialog entry={first} />
            ) : (
              <ol
                style={{
                  margin: 0,
                  padding: 0,
                  listStyle: "none",
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                }}
                data-google-answered-entries=""
              >
                {p.entries.map((entry, i) => (
                  <li
                    key={entry.id}
                    style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}
                    data-google-answered-entry={entry.id}
                  >
                    <span
                      style={CAPS}
                    >{`${OPERATION[readOperation(entry.request)].short} ${i + 1} of ${count}`}</span>
                    <Dialog entry={entry} />
                  </li>
                ))}
              </ol>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}
