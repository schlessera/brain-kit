import type { ChatMessage, SessionChat } from "../chat-state.js";

/**
 * A turn that failed on this page can be missing from the host's history: one
 * refused at admission never reached the backend, and one that runs on may be
 * kept only once it ends. The message and the failure then exist only here,
 * so a replay without them says nothing about them (#577). They stay in this
 * page's buffer of that session and are never sent anywhere.
 */
interface Unsaved {
  /** Where the rows go among the history's own. */
  at: number;
  rows: ChatMessage[];
}

const turnOf = (row: ChatMessage) => row.turnId ?? row.streamTurnId;
const failedHere = (row: ChatMessage | undefined) =>
  row?.role === "assistant" && !!row.failure && row.failureReceived === true;

/** The host shortens a long prompt for display. */
function samePrompt(saved: ChatMessage, prompt: ChatMessage): boolean {
  if (saved.role !== "user") return false;
  const elided = saved.content.match(/\n…\[\d+ chars elided\]$/);
  return elided
    ? prompt.content.startsWith(saved.content.slice(0, elided.index))
    : saved.content.trim() === prompt.content.trim();
}

/**
 * Splits the drawn `rows` into those a replay of `history` accounts for and the
 * failed turns it does not hold. Prompts both sides have, in order, say where a
 * turn belongs: a backend may store one answer as several rows. Before the
 * replay is `whole`, a turn past what has arrived stays where it is drawn.
 */
export function withoutUnsaved(
  rows: ChatMessage[],
  history: ChatMessage[],
  whole: boolean,
): { rest: ChatMessage[]; unsaved: Unsaved[] } {
  if (!rows.some(failedHere)) return { rest: rows, unsaved: [] };
  const rest: ChatMessage[] = [];
  const unsaved: Unsaved[] = [];
  /** The history's rows up to the last prompt both have. */
  let reached = 0;
  const find = (prompt: ChatMessage) =>
    history.findIndex((row, at) => at >= reached && samePrompt(row, prompt));
  const setAside = (at: number, ...missing: ChatMessage[]) => {
    if (!whole && at >= history.length && rest.length >= history.length) rest.push(...missing);
    else unsaved.push({ at, rows: missing });
  };
  const turnEnd = (i: number) => {
    if (reached === 0) {
      // No prompt before it is in both. It goes above the next one that is.
      const next = rows.slice(i + 1).find((row) => row.role === "user" && find(row) >= 0);
      return next ? find(next) : history.length;
    }
    const next = history.findIndex((row, at) => at >= reached && row.role === "user");
    return next < 0 ? history.length : next;
  };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const failed = row.role === "user" ? rows[i + 1] : row;
    if (!failedHere(failed)) {
      if (row.role === "user") reached = find(row) + 1 || reached;
      rest.push(row);
      continue;
    }
    const turn = turnOf(failed!);
    const named = !!turn && history.some((saved) => saved.turnId === turn);
    if (row === failed) {
      // Another client's turn, whose message this page never had. History can
      // end at that message, and may hold the text already drawn here.
      const end = turnEnd(i);
      if (named || (row.content && history.slice(end).some((saved) => continues(saved, row))))
        rest.push(row);
      else setAside(end === history.length - 1 ? end + 1 : end, row);
      continue;
    }
    i++;
    // The same words sent again later are the later turn's.
    const held = history.slice(reached).filter((saved) => samePrompt(saved, row)).length;
    const drawn = rows
      .slice(i - 1)
      .filter((later) => later.role === "user" && samePrompt(later, row)).length;
    if (!named && held < drawn && !row.fromHistory) {
      setAside(turnEnd(i), row, failed!);
      continue;
    }
    const at = find(row);
    rest.push(row);
    // A prompt the host dropped takes its failure with it.
    if (at >= 0) reached = at + 1;
    if (named || at < 0 || history[reached]?.role === "assistant") rest.push(failed!);
    else setAside(reached, failed!);
  }
  return { rest, unsaved };
}

const continues = (saved: ChatMessage, row: ChatMessage) =>
  saved.role === "assistant" && !saved.turnId && saved.content.startsWith(row.content);

/**
 * Puts the failed turns `history` does not hold back into the `messages` it
 * became. Where it holds the turn but not the failure, the failure stays on
 * its answer, as it does on a page that was never replayed.
 */
export function keepUnsaved(
  messages: ChatMessage[],
  rows: ChatMessage[],
  history: ChatMessage[],
): ChatMessage[] {
  const { unsaved } = withoutUnsaved(rows, history, true);
  const failures = rows.filter(failedHere);
  if (!failures.length) return messages;
  const settled = new Set(messages.slice(0, history.length).map((row) => row.id));
  const moved = new Set(unsaved.flatMap(({ rows }) => rows));
  const movedIds = new Set([...moved].map((row) => row.id));
  const kept = messages.filter((row, at) => at < history.length || !movedIds.has(row.id));
  for (const { at, rows } of unsaved.toReversed())
    kept.splice(at, 0, ...rows.filter((row) => !settled.has(row.id)));
  for (const failed of failures) {
    if (moved.has(failed)) continue;
    const turn = turnOf(failed);
    let at = turn ? kept.findLastIndex((row) => row.turnId === turn) : -1;
    // Unnamed, only the newest answer can still be this turn's.
    if (at < 0 && failed === rows.at(-1)) {
      const last = kept.at(-1);
      const asked = rows.at(-2);
      const prompt = kept.findLast((row) => row.role === "user");
      // A row's id says only where it is, so the message above it must be the turn's own.
      const own = asked?.role !== "user" || (!!prompt && samePrompt(prompt, asked));
      if (own && last && !last.turnId && (last.id === failed.id || continues(last, failed)))
        at = kept.length - 1;
    }
    const answer = kept[at];
    // The host's own account of how it stopped wins.
    if (answer?.role !== "assistant" || answer.failure || answer.runtimeNotice) continue;
    const { failure, failureLive, failureReceived, retryOfTurnId, retrySentAt, retryText } = failed;
    kept[at] = {
      ...answer,
      failure,
      failureLive,
      failureReceived,
      retryOfTurnId,
      retrySentAt,
      retryText,
    };
  }
  return kept;
}

/** The transcript a replay replaced, with what has changed in it since. */
export function replaced(chat: SessionChat): ChatMessage[] {
  const now = new Map(chat.messages.map((row) => [row.id, row]));
  return chat.replay!.base.messages.map((row) => {
    const current = now.get(row.id);
    return current && (current.failureReceived || !current.fromHistory) ? current : row;
  });
}
