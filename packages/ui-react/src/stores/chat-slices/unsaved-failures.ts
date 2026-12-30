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
export function samePrompt(saved: Turn, drawn: Turn): boolean {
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

/** A prompt and its own answer. */
export interface Turn {
  prompt: ChatMessage;
  /** Where the prompt is, and where its answer ends. */
  at: number;
  end: number;
  rows: ChatMessage[];
  words: ReturnType<typeof shown>;
  trimmed: string;
  turn: string | undefined;
  text: string;
}

export function turnsIn(rows: ChatMessage[]): Turn[] {
  const starts = rows.flatMap((row, at) => (row.role === "user" ? [at] : []));
  return starts.map((at, n) => {
    const answer = ownRows(rows.slice(at + 1, starts[n + 1] ?? rows.length));
    return {
      prompt: rows[at]!,
      words: shown(rows[at]!.content),
      trimmed: rows[at]!.content.trim(),
      at,
      end: at + 1 + answer.length,
      rows: answer,
      turn: answer.map(turnOf).find(Boolean),
      text: answerText(answer),
    };
  });
}

/** Up to the first row of another turn, one whose message is not among the rows. */
function ownRows(answer: ChatMessage[]): ChatMessage[] {
  let turn: string | undefined;
  let failed = false;
  const other = answer.findIndex((row) => {
    const name = turnOf(row);
    if (name && name !== turn && (turn || failed)) return true;
    turn ??= name;
    failed ||= failedHere(row);
    return false;
  });
  return other < 0 ? answer : answer.slice(0, other);
}

/** Without white space: the host separates an answer's steps its own way. */
const answerText = (rows: ChatMessage[]) =>
  rows
    .map((row) => shown(row.content).head)
    .join("")
    .replace(/\s+/g, "");

export const sameTurn = (a: Turn, b: Turn) => !!a.turn && a.turn === b.turn;
/** Two names are two turns, also under the same words (#577). Without both names it is unknown. */
export const otherTurn = (a: Turn, b: Turn) => !!a.turn && !!b.turn && a.turn !== b.turn;

/** Whether both answers show the same work: their text, or a tool request. */
export function sameAnswer(saved: Turn, drawn: Turn): boolean {
  if (otherTurn(saved, drawn)) return false;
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

/** The last turn received so far, and the name of the running one when it can be that turn. */
interface Newest {
  last?: Turn;
  running?: string;
}

/** A message of this page that the host has given no receipt for yet. */
interface Unreceipted {
  text: string;
  /** What the chat had drawn when it was sent, if that is known. */
  below?: readonly ChatMessage[];
}

/** The host's running turn, when one runs, and this page's messages without a receipt. */
export interface Running {
  turn?: string;
  sent?: readonly Unreceipted[];
}

/** The turn drawn here that the host says is running. */
const ownRunning = (drawn: Turn[], running: Running) =>
  drawn.findLast(({ turn }) => !!turn && turn === running.turn) ??
  drawn.findLast(({ turn, rows }) => !turn && rows.some((row) => row.isStreaming));

/**
 * Whether this page sent the running turn, and the host does not hold its
 * message. The host can name a turn before it stores what was asked: its last
 * message is an earlier turn's then (#577). It can also be a later one, which
 * the running turn took while it worked. After a lost connection the page draws
 * a message it has no receipt for apart from the transcript.
 */
function runsUnstored(drawn: Turn[], saved: Turn[], running: Running): boolean {
  if (!running.turn || !saved.length) return false;
  const own = ownRunning(drawn, running);
  const sent = own ? [own] : sentTurns(running);
  const before = own ? drawn.slice(0, drawn.indexOf(own)) : drawn;
  return sent.length > 0 && !sent.some((one) => holds(saved, one, before));
}

/** Whether the host's `saved` turns hold the running turn's message, `own`, sent after `before`. */
function holds(saved: Turn[], own: Turn, before: Turn[]): boolean {
  const last = saved.at(-1)!;
  const has = (turns: Turn[], one: Turn) => turns.some((turn) => samePrompt(turn, one));
  if (samePrompt(last, own)) return true;
  // The last message can be one that the running turn took. When this page has
  // seen both in earlier turns, they can be those turns' messages just as well.
  return has(saved, own) && !(has(before, own) && has(before, last));
}

const sentTurns = ({ sent = [] }: Running) => turnsIn(sent.map(({ text }) => messageOf(text)));
const messageOf = (content: string) => ({ role: "user", content }) as ChatMessage;

/** What says that the host's `saved` turn is the `drawn` one, or 0. */
function evidence(saved: Turn, drawn: Turn, newest: Newest): number {
  const named = sameTurn(saved, drawn);
  const last = saved === newest.last;
  if (otherTurn(saved, drawn) || (!named && !samePrompt(saved, drawn))) return 0;
  const failed = drawn.rows.some(failedHere);
  // The host names a turn's answer once it ends. Until then only its status
  // says that the newest one is not the turn that failed here.
  const older =
    last &&
    failed &&
    newest.running &&
    !saved.turn &&
    drawn.turn &&
    drawn.turn !== newest.running &&
    !sameAnswer(saved, drawn);
  if (older && !drawn.prompt.fromHistory) return 0;
  // A message that was the running turn's only for want of its name is the
  // failed one's once that turn no longer accounts for it.
  if (drawn.prompt.unsureTurn && !named && !saved.rows.length) return 1;
  const worked = drawn.rows.some(
    (row) =>
      row.content ||
      row.thinking ||
      row.toolCalls.length ||
      (!failed && (row.isStreaming || turnOf(row) !== undefined)),
  );
  let score = WORDS + (named ? NAMED : 0);
  if (drawn.prompt.fromHistory) score += PROVEN;
  // Or the host has not stored the running turn, and this is the one before it.
  if (older) score -= 2 * WORDS;
  // Of two equal prompts, the host has the one whose turn it is known to have run.
  if (worked) score += 1;
  if (sameAnswer(saved, drawn)) score += PROVEN;
  else if (saved.text && drawn.text) score -= 3;
  if (saved.rows.length) score += failed ? 0 : 1;
  // What is below the last prompt received so far may still arrive. Such a
  // prompt is sooner of a turn that did not fail: a refused one is not stored.
  else if (last) score += failed ? 0 : 2;
  else if (!failed && drawn.text) score -= 2;
  return score;
}

/**
 * The drawn turns that can only be one of the host's: by their name, or by
 * words and an answer that neither side repeats. In a long conversation
 * nearly every turn is one, so only what is between them needs comparing.
 */
function certain(drawn: Turn[], saved: Turn[]): [number, number][] {
  /** Where each key is among the turns, or -1 when several have it. */
  const index = (turns: Turn[], key: (turn: Turn) => string | undefined) => {
    const at = new Map<string | undefined, number>();
    turns.forEach((one, i) => at.set(key(one), at.has(key(one)) ? -1 : i));
    at.delete(undefined);
    return (one: Turn) => at.get(key(one)) ?? -1;
  };
  const [names, hostNames] = [drawn, saved].map((turns) => index(turns, ({ turn }) => turn));
  const said = ({ trimmed, text }: Turn) => `${trimmed}\n${text}`;
  const [words, hostWords] = [drawn, saved].map((turns) => index(turns, said));
  const found = drawn.flatMap((one, i): [number, number][] => {
    const named = names!(one) === i ? hostNames!(one) : -1;
    if (named >= 0) return [[i, named]];
    const j = words!(one) === i ? hostWords!(one) : -1;
    return j >= 0 && one.prompt.fromHistory && sameAnswer(saved[j]!, one) ? [[i, j]] : [];
  });
  // Pairs that cross are not all right, and only the evidence tells which are.
  return found.every(([, j], n) => !n || found[n - 1]![1] < j) ? found : [];
}

/**
 * Pairs the drawn turns with the host's, in order, so that the pairs together
 * have the most evidence. A prompt that is only on this page has no pair, and
 * says nothing about the host. Equal evidence goes to the earlier prompt.
 */
export function pairTurns(drawn: Turn[], saved: Turn[], running?: Running): Map<number, Turn> {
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
  const last = saved.at(-1);
  const unstored = !!running && runsUnstored(drawn, saved, running);
  const own = unstored && ownRunning(drawn, running);
  // What was sent after it waits for it.
  if (own) drawn = drawn.slice(0, drawn.indexOf(own));
  const newest = { last, running: unstored ? undefined : running?.turn };
  let [from, after] = [0, 0];
  for (const [i, j] of [...certain(drawn, saved), [drawn.length, saved.length] as const]) {
    align(drawn.slice(from, i), saved.slice(after, j), newest, pairs);
    if (i < drawn.length) pairs.set(drawn[i]!.at, saved[j]!);
    [from, after] = [i + 1, j + 1];
  }
  return pairs;
}

/** Adds the pairs with the most evidence. */
function align(drawn: Turn[], saved: Turn[], newest: Newest, pairs: Map<number, Turn>) {
  if (!drawn.length || !saved.length) return;
  const width = saved.length + 1;
  const best = new Float64Array((drawn.length + 1) * width);
  const score = (i: number, j: number) => evidence(saved[j]!, drawn[i]!, newest);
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
    // A prompt that is only the page's takes no place from the ones after it.
    else if (most === best[(i + 1) * width + j]!) i++;
    else j++;
  }
}

/**
 * Splits the drawn `rows` into those a replay of `history` accounts for and the
 * failed turns it does not hold. Prompts both sides have, in order, say where a
 * turn belongs: a backend may store one answer as several rows. Before the
 * replay is `whole`, a turn past what has arrived stays where it is drawn.
 * `running` is the host's running turn, when it has named it.
 * `pairs` has the host's turn for each prompt, by its place in `rows`, and
 * `unsure` the host's message that can be the running turn's or a failed one's.
 */
export function withoutUnsaved(
  rows: ChatMessage[],
  history: ChatMessage[],
  whole: boolean,
  running?: Running,
): { rest: ChatMessage[]; unsaved: Unsaved[]; pairs: Map<number, Turn>; unsure?: Turn } {
  if (!rows.some(failedHere)) return { rest: rows, unsaved: [], pairs: new Map() };
  const rest: ChatMessage[] = [];
  const unsaved: Unsaved[] = [];
  const [drawn, saved] = [turnsIn(rows), turnsIn(history)];
  const pairs = pairTurns(drawn, saved, running);
  const last = saved.at(-1);
  /** Whether `one` failed here under the words of the host's `other`. */
  const alike = (one: Turn, other: Turn) => one.rows.some(failedHere) && samePrompt(other, one);
  const holder = drawn.find(({ at }) => last && pairs.get(at) === last);
  const unsure =
    last &&
    !last.turn &&
    !last.rows.length &&
    running?.turn &&
    !runsUnstored(drawn, saved, running) &&
    (!holder || holder.prompt.unsureTurn) &&
    drawn.some((one) => !pairs.has(one.at) && alike(one, last))
      ? last
      : undefined;
  /** The message at `i` was only taken for the running turn's: it is a failed one's. */
  const settled = (i: number) => {
    if (!rows[i]!.unsureTurn || pairs.has(i)) return false;
    const turn = drawn.find(({ at }) => at === i)!;
    return drawn.some((one) => pairs.has(one.at) && alike(one, turn));
  };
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
      // No prompt before it is in both. It goes above the next one that is, or
      // above one this page sent later and draws apart from the transcript.
      const next = [...pairs].find(([at]) => at > i)?.[1] ?? sentLater(rows[i]!);
      return next ? next.at : history.length;
    }
    const next = history.findIndex((row, at) => at >= reached && row.role === "user");
    return next < 0 ? history.length : next;
  };
  const sentLater = ({ id }: ChatMessage) => {
    const above = (row: ChatMessage) => row.id === id;
    const later = sentTurns({ sent: running?.sent?.filter(({ below }) => below?.some(above)) });
    return later.length
      ? saved.find((turn) => later.some((one) => samePrompt(turn, one)))
      : undefined;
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
    if (settled(i)) continue;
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
  return { rest, unsaved, pairs, unsure };
}

/**
 * The host's rows, each with the request of the page's message it stands for:
 * by it the page knows that the unsent copy of that message is drawn already.
 * One that is running can still be refused, and its copy is kept then too.
 */
export function withRequests(
  messages: ChatMessage[],
  rows: ChatMessage[],
  pairs: Map<number, Turn>,
): ChatMessage[] {
  const next = [...messages];
  for (const [i, { at }] of pairs) {
    const { requestId } = rows[i]!;
    if (requestId && next[at]!.requestId !== requestId) next[at] = { ...next[at]!, requestId };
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
  running?: Running,
): ChatMessage[] {
  if (!rows.some(failedHere)) return messages;
  const { unsaved, pairs, unsure } = withoutUnsaved(rows, history, true, running);
  const moved = new Set(unsaved.flatMap(({ rows }) => rows));
  const movedIds = new Set([...moved].map((row) => row.id));
  const kept = withRequests(messages, rows, pairs)
    .filter((row, at) => at < history.length || !movedIds.has(row.id))
    .map((row, at) => {
      const unsureTurn = at === unsure?.at ? running?.turn : undefined;
      return row.unsureTurn === unsureTurn ? row : { ...row, unsureTurn };
    });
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
