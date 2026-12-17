/**
 * Google read requests the host answered without a card, and the chat's read
 * grants (#5215; #4207's records and routes, the 2026-12-02 session-grant
 * ruling).
 *
 * While a session grant holds, or once a search has run, the host answers
 * Google's read requests with Allow once and records each answer. Google's
 * elicitation guide still wants every request shown, so each record is a line
 * in the transcript, or an entry in one, at the end of the turn it belongs
 * to. A record that names its causing call (`sourceToolUseId`, #5343) shares
 * the kit's grouped line with that call's other records ("Google asked to
 * read 3 threads: allowed with the search"); the id alone decides, so records
 * of two calls never share a line however alike they are. One call's records
 * that the kit cannot draw as one line (another tool, or another answerer)
 * are a line of their own, and a record that names no call is a line by
 * itself: this client never infers a call. The records are session-only
 * display data: they live beside the transcript's messages, never in one, so
 * nothing this client sends the host can carry Google's dialog.
 *
 * The chat's live grants are listed beside its network grants, and each
 * grant ends from its list row or from a line it answered: one press, one
 * call to the host's end route. Only the host's latest successful list is
 * shown as live; after a failed read, or an End the host may have acted on
 * although its answer was lost or was an error other than a 4xx, the rows
 * say they are unconfirmed until a read succeeds.
 */
import { useMemo } from "react";
import { GoogleField, GoogleMessage } from "@schlessera/brain-ui-kit/internal";
import { GoogleReadAnsweredLine, type GoogleReadGrantState } from "@schlessera/brain-ui-kit";
import type {
  GoogleCalendarAnswered,
  GoogleReadAnswered,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { useBrainUiRoot } from "../../root-context.js";
import { activeChat, useChatStore } from "../../stores/chat-store.js";
import { endGoogleReadGrant, GoogleReadGrantsPanel } from "./google-read-grants-panel.js";

export { GoogleReadGrantsPanel };

/**
 * Where a grant stands for its lines: an end on its way or answered from this
 * screen, live in the host's latest successful list, or not known (not
 * listed: lapsed, ended elsewhere or newer than the list; or the latest read
 * failed). Only a live grant offers an end.
 */
function useGrantState(
  sessionId: string,
  answeredBy: GoogleReadAnswered["answeredBy"],
): GoogleReadGrantState | null {
  const grantId = answeredBy.kind === "grant" ? answeredBy.id : null;
  return useChatStore((s) => {
    if (grantId === null) return null;
    const view = s.googleReadGrants[sessionId];
    if (!view) return "unknown";
    if (view.ending.includes(grantId)) return "ending";
    if (view.ended.some((row) => row.id === grantId)) return "ended";
    return view.verified && view.grants?.some((g) => g.id === grantId) ? "live" : "unknown";
  });
}

/**
 * The lines a turn's records are drawn as, in the order of each line's first
 * record. Records that name the same causing call share a line when they are
 * for the same tool and were answered by the same grant, by the search, by the
 * thread read or by the call's own write (#5517): the kit's grouped line holds one tool and one
 * answerer. Nothing but that id puts two records on one line; a record that
 * names no call is a line of its own.
 */
function answeredLines(
  answers: readonly GoogleReadAnswered[],
): { key: string; answers: GoogleReadAnswered[] }[] {
  const lines: { key: string; answers: GoogleReadAnswered[] }[] = [];
  const calls = new Map<string, GoogleReadAnswered[]>();
  for (const answer of answers) {
    if (answer.sourceToolUseId === undefined) {
      lines.push({ key: JSON.stringify(["record", answer.id]), answers: [answer] });
      continue;
    }
    const by =
      answer.answeredBy.kind === "grant"
        ? ["grant", answer.answeredBy.id]
        : [answer.answeredBy.kind];
    const key = JSON.stringify(["call", answer.sourceToolUseId, answer.tool, ...by]);
    const line = calls.get(key);
    if (line) line.push(answer);
    else {
      const next = [answer];
      calls.set(key, next);
      lines.push({ key, answers: next });
    }
  }
  return lines;
}

/** One line: a record, or a run of one call's records, oldest first. */
function AnsweredLine({ answers }: { answers: readonly GoogleReadAnswered[] }) {
  const root = useBrainUiRoot();
  const first = answers[0]!;
  const grant = useGrantState(first.sessionId, first.answeredBy);
  // A record whose answer never left carries its mark (#5576), and the line says it was withheld.
  const entries = useMemo(
    () =>
      answers.map((answer) => ({
        id: answer.id,
        request: answer.approval,
        choice: answer.choice,
        ...(answer.withheld ? { withheld: answer.withheld } : {}),
      })),
    [answers],
  );
  const grantId = first.answeredBy.kind === "grant" ? first.answeredBy.id : null;
  return (
    <div data-google-read-answered-record={answers.map((answer) => answer.id).join(" ")}>
      <GoogleReadAnsweredLine
        entries={entries}
        answeredBy={
          first.answeredBy.kind === "grant"
            ? { kind: "grant", grant: grant ?? "unknown" }
            : { kind: first.answeredBy.kind }
        }
        onEndGrant={
          grantId === null
            ? undefined
            : () => {
                void endGoogleReadGrant(root, first.sessionId, grantId);
              }
        }
      />
    </div>
  );
}

function AnsweredRecords({
  answers,
  turnId,
}: {
  answers: readonly GoogleReadAnswered[];
  turnId?: string;
}) {
  const lines = useMemo(() => answeredLines(answers), [answers]);
  if (lines.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 pt-2" data-google-read-answered-turn={turnId ?? ""}>
      {lines.map((line) => (
        <AnsweredLine key={line.key} answers={line.answers} />
      ))}
    </div>
  );
}

/** These details are Google's wording, never controls. Keep the machine
 * choice and the host's decision outside the untrusted labels. */
function CalendarAnswers({ answers }: { answers: GoogleCalendarAnswered[] }) {
  return (
    <>
      {answers.map((answer) => (
        <details
          key={answer.id}
          data-calendar-answered={answer.id}
          className="my-2 min-w-0 text-sm [overflow-wrap:anywhere]"
        >
          <summary className="cursor-pointer">
            Google Calendar · {answer.separate ? "Separate change · " : ""}Allowed once with your
            approval
          </summary>
          <div className="mt-2 grid gap-2 border-l pl-3">
            <p>
              Answered <code>{answer.tool}</code> with <code>ALLOW_ONCE</code>.
            </p>
            {answer.message && <GoogleMessage text={answer.message} />}
            {answer.question && (
              <p>
                <GoogleField text={answer.question} />
              </p>
            )}
            <ul>
              {answer.choices.map((choice, i) => (
                <li key={choice}>
                  <code>{choice}</code>
                  {choice === answer.choice ? " (sent)" : ""}
                  {answer.labels && (
                    <>
                      {" "}
                      · <GoogleField text={answer.labels[i]!} />
                    </>
                  )}
                </li>
              ))}
            </ul>
          </div>
        </details>
      ))}
    </>
  );
}

const NO_CALENDAR: GoogleCalendarAnswered[] = [];
const NO_ANSWERS: GoogleReadAnswered[] = [];

/** The open chat's records for one turn, as their lines, drawn by that turn's last message. */
export function GoogleReadAnsweredTurn({ turnId }: { turnId: string | undefined }) {
  const answers = useChatStore((s) => activeChat(s).googleReadAnswers ?? NO_ANSWERS);
  const mine = useMemo(
    () => (turnId ? answers.filter((a) => a.turnId === turnId) : NO_ANSWERS),
    [answers, turnId],
  );
  const calendar = useChatStore((s) => activeChat(s).calendarReceipts ?? NO_CALENDAR);
  return (
    <>
      <AnsweredRecords answers={mine} turnId={turnId} />
      <CalendarAnswers answers={calendar.filter((a) => a.turnId === turnId)} />
    </>
  );
}

/**
 * The open chat's records whose turn has no message in the transcript yet (a
 * read answered before the turn's first output), or never will (the display
 * route's body read under a grant, #5278, which names no turn), after the
 * transcript: every record is drawn, and once.
 */
export function GoogleReadAnsweredOrphans() {
  const answers = useChatStore((s) => activeChat(s).googleReadAnswers ?? NO_ANSWERS);
  const messages = useChatStore((s) => activeChat(s).messages);
  const calendar = useChatStore((s) => activeChat(s).calendarReceipts ?? NO_CALENDAR);
  const turns = useMemo(
    () =>
      answers.length === 0 && calendar.length === 0
        ? new Set<string>()
        : new Set(
            messages.flatMap((m) =>
              m.role === "assistant" && (m.turnId ?? m.streamTurnId)
                ? [m.turnId ?? m.streamTurnId]
                : [],
            ),
          ),
    [messages, answers.length, calendar.length],
  );
  const orphans = useMemo(() => answers.filter((a) => !turns.has(a.turnId)), [answers, turns]);
  return (
    <>
      <AnsweredRecords answers={orphans} />
      <CalendarAnswers answers={calendar.filter((a) => !turns.has(a.turnId))} />
    </>
  );
}
