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
export const failedHere = (row: ChatMessage | undefined) =>
  row?.role === "assistant" && !!row.failure && row.failureReceived === true;

/** A text the host may have shortened for display: what is left, and its real length. */
function shown(text: string): { head: string; length: number; cut: boolean } {
  const elided = text.match(/\n…\[(\d+) chars elided\]$/);
  return elided
    ? { head: text.slice(0, elided.index), length: elided.index! + Number(elided[1]), cut: true }
    : { head: text, length: text.length, cut: false };
}

/** Whether both are one prompt, by its words. The host may have trimmed its own. */
function samePrompt(saved: Turn, drawn: Turn): boolean {
  const [theirs, mine] = [saved.words, drawn.words];
  if (!theirs.cut && !mine.cut) return saved.trimmed === drawn.trimmed;
  const [cut, other] = theirs.cut ? [theirs, mine] : [mine, theirs];
  return (
    (cut.length === other.length && other.head.startsWith(cut.head)) ||
    (!other.cut &&
      cut.length === (theirs.cut ? drawn : saved).trimmed.length &&
      other.head.trim().startsWith(cut.head))
  );
}

/** A prompt and the rows below it, up to the next one. */
interface Turn {
  prompt: ChatMessage;
  /** Where the prompt is, and where the next one is or the rows end. */
  at: number;
  end: number;
  rows: ChatMessage[];
  words: ReturnType<typeof shown>;
  trimmed: string;
  turns: Set<string>;
  text: string;
}

function turnsIn(rows: ChatMessage[]): Turn[] {
  const starts = rows.flatMap((row, at) => (row.role === "user" ? [at] : []));
  return starts.map((at, n) => {
    const end = starts[n + 1] ?? rows.length;
    const answer = rows.slice(at + 1, end);
    return {
      prompt: rows[at]!,
      words: shown(rows[at]!.content),
      trimmed: rows[at]!.content.trim(),
      at,
      end,
      rows: answer,
      turns: new Set(answer.flatMap((row) => turnOf(row) ?? [])),
      text: answerText(answer),
    };
  });
}

/** Without white space: the host separates an answer's steps its own way. */
const answerText = (rows: ChatMessage[]) =>
  rows
    .map((row) => shown(row.content).head)
    .join("")
    .replace(/\s+/g, "");

function sameTurn(a: Turn, b: Turn): boolean {
  for (const turn of a.turns) if (b.turns.has(turn)) return true;
  return false;
}

/** Whether both answers show the same work: their text, or a tool request. */
function sameAnswer(saved: Turn, drawn: Turn): boolean {
  if (saved.turns.size && drawn.turns.size && !sameTurn(saved, drawn)) return false;
  if (saved.text && drawn.text)
    return saved.text.startsWith(drawn.text) || drawn.text.startsWith(saved.text);
  const tools = new Set(saved.rows.flatMap((row) => row.toolCalls.map((tool) => tool.id)));
  return drawn.rows.some((row) => row.toolCalls.some((tool) => tools.has(tool.id)));
}

// How much a pair says, each step outweighing any number of the next. The turn's
// own id comes first, then a message that came from the host's history or an
// answer both show, then the number of messages both have.
const NAMED = 1e12;
const PROVEN = 1e6;
const WORDS = 10;

/** What says that the host's `saved` turn is the `drawn` one, or 0. */
function evidence(saved: Turn, drawn: Turn, last: boolean): number {
  const named = sameTurn(saved, drawn);
  if (!named && !samePrompt(saved, drawn)) return 0;
  const failed = drawn.rows.some(failedHere);
  const worked = drawn.rows.some(
    (row) =>
      row.content || row.thinking || row.toolCalls.length || (!failed && turnOf(row) !== undefined),
  );
  let score = WORDS + (named ? NAMED : 0);
  if (drawn.prompt.fromHistory) score += PROVEN;
  // Of two equal prompts, the host has the one whose turn it is known to have run.
  if (worked) score += 1;
  if (sameAnswer(saved, drawn)) score += PROVEN;
  else if (saved.text && drawn.text) score -= 3;
  if (saved.rows.length) score += failed ? 0 : 1;
  // What is below the last prompt received so far may still arrive.
  else if (!last && !failed && drawn.text) score -= 2;
  return score;
}

/**
 * Pairs the drawn turns with the host's, in order, so that the pairs together
 * have the most evidence. A prompt that is only on this page has no pair, and
 * says nothing about the host. Equal evidence goes to the earlier prompt.
 */
function pairTurns(drawn: Turn[], saved: Turn[]): Map<number, Turn> {
  const pairs = new Map<number, Turn>();
  // What an earlier replay brought and this one repeats needs no comparing.
  const repeats = (one: Turn, other: Turn | undefined) =>
    !!other &&
    !!one.prompt.fromHistory &&
    samePrompt(other, one) &&
    sameAnswer(other, one) &&
    !!pairs.set(one.at, other);
  const start = drawn.findIndex((one, i) => !repeats(one, saved[i]));
  if (start < 0) return pairs;
  drawn = drawn.slice(start);
  saved = saved.slice(start);
  const width = saved.length + 1;
  const best = new Float64Array((drawn.length + 1) * width);
  const score = (i: number, j: number) => evidence(saved[j]!, drawn[i]!, j === saved.length - 1);
  for (let i = drawn.length - 1; i >= 0; i--)
    for (let j = saved.length - 1; j >= 0; j--) {
      const own = score(i, j);
      best[i * width + j] = Math.max(
        best[(i + 1) * width + j]!,
        best[i * width + j + 1]!,
        own && own + best[(i + 1) * width + j + 1]!,
      );
    }
  for (let i = 0, j = 0; i < drawn.length && j < saved.length;) {
    const own = score(i, j);
    const most = best[i * width + j]!;
    if (own && most === own + best[(i + 1) * width + j + 1]!)
      pairs.set(drawn[i++]!.at, saved[j++]!);
    else if (most === best[i * width + j + 1]!) j++;
    else i++;
  }
  return pairs;
}

/**
 * Splits the drawn `rows` into those a replay of `history` accounts for and the
 * failed turns it does not hold. Prompts both sides have, in order, say where a
 * turn belongs: a backend may store one answer as several rows. Before the
 * replay is `whole`, a turn past what has arrived stays where it is drawn.
 * `pairs` has the host's turn for each prompt, by its place in `rows`.
 */
export function withoutUnsaved(
  rows: ChatMessage[],
  history: ChatMessage[],
  whole: boolean,
): { rest: ChatMessage[]; unsaved: Unsaved[]; pairs: Map<number, Turn> } {
  if (!rows.some(failedHere)) return { rest: rows, unsaved: [], pairs: new Map() };
  const rest: ChatMessage[] = [];
  const unsaved: Unsaved[] = [];
  const [drawn, saved] = [turnsIn(rows), turnsIn(history)];
  const pairs = pairTurns(drawn, saved);
  /** The history's rows up to the last prompt both have. */
  let reached = 0;
  /** The drawn turn the row at hand is in, by its prompt's place. */
  let asked = -1;
  const setAside = (at: number, ...missing: ChatMessage[]) => {
    if (!whole && at >= history.length && rest.length >= history.length) rest.push(...missing);
    else unsaved.push({ at, rows: missing });
  };
  const turnEnd = (i: number) => {
    if (reached === 0) {
      // No prompt before it is in both. It goes above the next one that is.
      const next = [...pairs].find(([at]) => at > i);
      return next ? next[1].at : history.length;
    }
    const next = history.findIndex((row, at) => at >= reached && row.role === "user");
    return next < 0 ? history.length : next;
  };
  /** The host had the prompt at `i`, and has fewer of its kind now. */
  const dropped = (i: number) => {
    const turn = drawn.find(({ at }) => at === i);
    if (!turn?.prompt.fromHistory) return false;
    const held = saved.filter((other) => samePrompt(other, turn));
    const had = drawn.filter((other) => other.prompt.fromHistory && samePrompt(other, turn));
    return held.length < had.length;
  };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const failed = row.role === "user" ? rows[i + 1] : row;
    const pair = pairs.get(i);
    if (row.role === "user") asked = i;
    if (!failedHere(failed)) {
      if (pair) reached = pair.at + 1;
      rest.push(row);
      continue;
    }
    const turn = turnOf(failed!);
    const named = !!turn && history.some((saved) => saved.turnId === turn);
    if (row === failed) {
      // Another client's turn, whose message this page never had. History can
      // end at that message, and may hold the text already drawn here.
      const end = turnEnd(i);
      // Or it is a later step of an answer the history does hold.
      const step = pairs.get(asked)?.text.startsWith(answerText(rows.slice(asked + 1, i + 1)));
      const seen = step || history.slice(end).some((saved) => continues(saved, row));
      if (named || (row.content && seen)) rest.push(row);
      else setAside(end === history.length - 1 ? end + 1 : end, row);
      continue;
    }
    i++;
    if (pair) {
      reached = pair.at + 1;
      rest.push(row);
      if (named || pair.rows.length) rest.push(failed!);
      else setAside(reached, failed!);
      // A prompt the host dropped takes its failure with it.
    } else if (named || dropped(asked)) rest.push(row, failed!);
    else setAside(turnEnd(i), row, failed!);
  }
  return { rest, unsaved, pairs };
}

/**
 * The host's rows, each with the request of the failed message it stands for:
 * by it the page knows that the unsent copy of that message is drawn already.
 */
export function withRequests(
  messages: ChatMessage[],
  rows: ChatMessage[],
  pairs: Map<number, Turn>,
): ChatMessage[] {
  const next = [...messages];
  for (const [i, { at }] of pairs) {
    const { requestId } = rows[i]!;
    if (requestId && failedHere(rows[i + 1])) next[at] = { ...next[at]!, requestId };
  }
  return next;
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
  if (!rows.some(failedHere)) return messages;
  const { unsaved, pairs } = withoutUnsaved(rows, history, true);
  const moved = new Set(unsaved.flatMap(({ rows }) => rows));
  const movedIds = new Set([...moved].map((row) => row.id));
  const kept = withRequests(messages, rows, pairs).filter(
    (row, at) => at < history.length || !movedIds.has(row.id),
  );
  for (const [i, failed] of rows.entries()) {
    if (!failedHere(failed) || moved.has(failed)) continue;
    const turn = turnOf(failed);
    let at = turn ? kept.findLastIndex((row) => row.turnId === turn) : -1;
    if (at < 0) {
      const asked = rows.findLastIndex((row, at) => at < i && row.role === "user");
      const pair = pairs.get(asked);
      // The last step of the turn's own answer. A turn whose message this page
      // never had can only be the newest one.
      const saved = pair && answerText(pair.rows);
      const drawn = answerText(rows.slice(asked + 1, i + 1));
      if (saved?.startsWith(drawn) || (saved && asked === i - 1 && drawn.startsWith(saved)))
        at = pair!.end - 1;
      else if (i === rows.length - 1 && asked !== i - 1) {
        const last = kept.at(-1);
        if (last && (last.id === failed.id || continues(last, failed))) at = kept.length - 1;
      }
      if (kept[at]?.turnId) at = -1;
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
  for (const { at, rows } of unsaved.toReversed())
    // The host does not have this message, whatever an earlier replay seemed to say.
    kept.splice(at, 0, ...rows.map((row) => (row.role === "user" ? pageOnly(row) : row)));
  return kept;
}

function pageOnly({ fromHistory, ...row }: ChatMessage): ChatMessage {
  return fromHistory ? row : { ...row };
}

/** The transcript a replay replaced, with what has changed in it since. */
export function replaced(chat: SessionChat): ChatMessage[] {
  const now = new Map(chat.messages.map((row) => [row.id, row]));
  return chat.replay!.base.messages.map((row) => {
    const current = now.get(row.id);
    return current && (current.failureReceived || current.isStreaming || !current.fromHistory)
      ? current
      : row;
  });
}

/**
 * What a replay that never ended leaves for the next one to reconcile. The
 * failed turns it set aside are not in its messages, and what it had received
 * does not say yet what the history lacks.
 */
export function beforeReplay(chat: SessionChat): ChatMessage[] {
  const before = replaced(chat);
  if (!before.some(failedHere)) return chat.messages;
  const known = new Set(before.map((row) => row.id));
  const opened = chat.messages.filter(
    (row) => !known.has(row.id) && (row.isStreaming || !row.fromHistory),
  );
  return [...before, ...opened];
}
