import type { ChatMessage, SessionChat } from "../chat-state.js";
import {
  includesDrawnText,
  type PublishedSteps,
  splitAnswer,
  withPublishedSteps,
} from "./published-steps.js";
import { isEmptyReply } from "./turn-reply.js";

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

export const turnOf = (row: ChatMessage) => row.turnId ?? row.streamTurnId;
export const failedHere = (row: ChatMessage | undefined) =>
  row?.role === "assistant" && !!row.failure && row.failureReceived === true;
/**
 * The turn of a row that shows something of it. An ended one that shows nothing
 * says only that the turn began, and no answer of another turn is apart for it.
 */
const shownTurnOf = (row: ChatMessage) =>
  row.isStreaming || row.fromHistory || !isEmptyReply(row) ? turnOf(row) : undefined;
/** A row that only holds an approval or a question, drawn before its turn said anything here. */
export const onlyCards = (row: ChatMessage) => !!row.turnShell && !row.failure;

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

/** Whether `text` can be what a turn was asked. The host can have joined it with others. */
const asks = (prompt: ChatMessage, text: string) => {
  const [mine] = turnsIn([messageOf(text)]);
  const [theirs] = turnsIn([prompt]);
  return samePrompt(theirs!, mine!) || theirs!.trimmed.includes(mine!.trimmed);
};

/** Whether `own`, sent from this page, and the host's row right above it can be one message. */
function isCopy(host: ChatMessage | undefined, own: ChatMessage | undefined): boolean {
  if (own?.role !== "user" || own.fromHistory || own.sentBelow === undefined) return false;
  if (host?.role !== "user" || !host.fromHistory) return false;
  // History has the number of the pictures, and the ids of the files.
  if ((host.attachmentCount ?? 0) !== (own.attachmentCount ?? 0)) return false;
  const [theirs, mine] = [host.attachmentFiles, own.attachmentFiles];
  if (theirs && mine && mine.some(({ fileId }, n) => fileId !== theirs[n]?.fileId)) return false;
  const [saved, sent] = turnsIn([host, own]);
  return samePrompt(saved!, sent!);
}

/** How many messages in `rows` can be one with these words. One that is drawn twice counts once. */
export function timesAsked(rows: ChatMessage[], text: string): number {
  let times = 0;
  for (const [at, row] of rows.entries()) {
    if (row.role !== "user" || !asks(row, text)) continue;
    if (!isCopy(rows[at - 1], row) || times <= row.sentBelow!) times++;
  }
  return times;
}

/**
 * Whether a replay took this page's `asked` message away: the host has no more
 * of its kind than before. Its request alone can be on another message, whose
 * answer took this turn's words.
 */
const isGone = (rows: ChatMessage[], asked: ChatMessage) =>
  !rows.some(
    (row) => row.role === "user" && row.requestId === asked.requestId && asks(row, asked.content),
  ) && timesAsked(rows, asked.content) <= (asked.sentBelow ?? 0);

/** The message that a receipt gave `turn`, when a replay took it away. */
export const lostPrompt = (chat: SessionChat | null | undefined, turn: string | undefined) =>
  !!turn && chat?.asked?.turn === turn && isGone(chat.messages, chat.asked.prompt);

/**
 * The transcript with the message of the turn that failed at `index` once above
 * it. Until a turn fails, a replay can take its message away, or draw the
 * host's copy above the page's own. After it, both would stay so for good.
 */
export function withItsPrompt(
  rows: ChatMessage[],
  index: number,
  asked: ChatMessage | undefined,
): ChatMessage[] {
  const first = index - cardsOf(rows[index - 1], rows[index]).length;
  if (asked && isGone(rows, asked)) return rows.toSpliced(first, 0, pageOnly(asked));
  const [host, own] = [rows[first - 2], rows[first - 1]];
  if (!isCopy(host, own)) return rows;
  const { requestId, sentBelow, attachments } = own!;
  if (timesAsked(rows.slice(0, first - 1), own!.content) <= sentBelow!) return rows;
  // History never has the pictures themselves.
  const pictures = attachments && { attachments };
  return rows.toSpliced(first - 2, 2, { ...host!, requestId, sentBelow, ...pictures });
}

/**
 * Whether the row at `index` is an earlier turn's answer that took the words of
 * `turn`: while a replay lacks the turn's own message, they go to the host's
 * last answer (#6852). It is when the turn was `asked` something else, or the
 * host has gone on to a later message that no other turn answered.
 */
export function answersAbove(
  rows: ChatMessage[],
  index: number,
  turn: string,
  asked?: ChatMessage,
): boolean {
  if (!rows[index]?.fromHistory) return false;
  const above = rows.findLastIndex((row, at) => at < index && row.role === "user");
  const below = rows.findLastIndex((row) => row.role === "user");
  if (above < 0) return false;
  if (asked && isGone(rows, asked)) return true;
  if (asked && !asks(rows[above]!, asked.content)) return true;
  if (below < index || !rows[below]!.fromHistory) return false;
  const answer = rows.slice(below + 1);
  if (!answer.length) return !!asked && asks(rows[below]!, asked.content);
  return answer.every((row) => row.fromHistory && [undefined, turn].includes(turnOf(row)));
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
  /** The ids of the tools it asked for. */
  tools: string[];
  /** This page waits for its receipt, and draws it apart from the transcript. More for a later one. */
  waits?: number;
}

/** The turns in `rows`. The host's `saved` ones can tell a live answer from the one above it. */
export function turnsIn(rows: ChatMessage[], saved: Turn[] = []): Turn[] {
  const starts = rows.flatMap((row, at) => (row.role === "user" ? [at] : []));
  return starts.map((at, n) => {
    const below = ownRows(rows.slice(at + 1, starts[n + 1] ?? rows.length));
    const answer = saved.length ? storedAlone(rows[at]!, below, saved) : below;
    return {
      prompt: rows[at]!,
      words: shown(rows[at]!.content),
      trimmed: rows[at]!.content.trim(),
      at,
      end: at + 1 + answer.length,
      rows: answer,
      turn: answer.map(shownTurnOf).find(Boolean),
      text: answerText(ownText(answer)),
      tools: toolsOf(answer),
    };
  });
}

/**
 * The live answers of turns whose message is not among the rows: another
 * client's, or this page's own while it waits for a receipt. Each is a turn at
 * the place of its first row, and has no words.
 */
function answersAlone(rows: ChatMessage[], turns: Turn[]): Turn[] {
  const found: Turn[] = [];
  for (const [n, { end }] of [{ end: 0 }, ...turns].entries()) {
    const next = turns[n]?.at ?? rows.length;
    for (let at = end; at < next;) {
      const answer = ownRows(rows.slice(at, next));
      const turn = answer.map(shownTurnOf).find(Boolean);
      if (turn)
        found.push({
          prompt: rows[at]!,
          at,
          end: at + answer.length,
          rows: answer,
          words: shown(""),
          trimmed: "",
          turn,
          text: answerText(answer),
          tools: toolsOf(answer),
        });
      at += answer.length;
    }
  }
  return found;
}

/** Where the answer of `turn` starts, when it is drawn before its message. */
export function answerAlone(rows: ChatMessage[], turn: string | undefined): number | undefined {
  const at = rows.findIndex((row) => turn && row.role === "assistant" && turnOf(row) === turn);
  return at < 0 ? undefined : at;
}

/** Up to the first row of another turn, one whose message is not among the rows. */
function ownRows(answer: ChatMessage[]): ChatMessage[] {
  let turn: string | undefined;
  let failed = false;
  const other = answer.findIndex((row) => {
    const name = shownTurnOf(row);
    if (name && name !== turn && (turn || failed)) return true;
    turn ??= name;
    failed ||= failedHere(row);
    return false;
  });
  return other < 0 ? answer : answer.slice(0, other);
}

/**
 * The stored rows of `answer`, when what came live below them is not more of
 * them. A turn that goes on after a reconnect is drawn below its own stored
 * steps, and another turn's answer is drawn just so until its message comes.
 */
function storedAlone(prompt: ChatMessage, answer: ChatMessage[], saved: Turn[]): ChatMessage[] {
  const live = answer.findIndex((row) => shownTurnOf(row));
  const above = answerText(answer.slice(0, Math.max(live, 0)));
  // The host's own rows are below their message.
  if (!above || answer[live]!.fromHistory) return answer;
  const below = answer.slice(live);
  const text = answerText(below);
  const [asked] = turnsIn([prompt]);
  const stored = saved.find((one) => one.text === above && samePrompt(one, asked!));
  if (!stored) return answer;
  // The host names the turn, and its answer has more than the lowest row.
  const together = saved.find((one) => !!one.turn && one.turn === turnOf(below[0]!));
  if (together && !startsAlike(together.text, text)) return answer;
  // A failed one that says what an unnamed answer does can still be neither's.
  const whole = !!text && !below.some(failedHere);
  const other = saved.some(
    (one) =>
      one !== stored && (one.turn ? one.turn === turnOf(below[0]!) : whole && one.text === text),
  );
  return other ? answer.slice(0, live) : answer;
}

/** Whether one of the two texts goes on where the other ends. */
const startsAlike = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/** The host's count of the calls it left out of a long answer. The page can know more of them. */
const CUT_NOTICE = /\n…\[\d+ tool calls elided\](?:\n…\[\d+ questions among them\])?/g;

/** Without white space: the host separates an answer's steps its own way. */
const answerText = (rows: ChatMessage[]) =>
  rows
    .map((row) => shown(row.content.replace(CUT_NOTICE, "")).head)
    .join("")
    .replace(/\s+/g, "");

/** A failed answer that is kept below the host's shorter one repeats it, and does not continue it. */
const ownText = (answer: ChatMessage[]) =>
  answer.slice(
    Math.max(
      answer.findIndex(({ belowHost }) => belowHost),
      0,
    ),
  );

const toolsOf = (rows: ChatMessage[]) =>
  rows.flatMap(({ toolCalls }) => toolCalls.map(({ id }) => id));

export const sameTurn = (a: Turn, b: Turn) => !!a.turn && a.turn === b.turn;
/** Two names are two turns, also under the same words (#577). Without both names it is unknown. */
export const otherTurn = (a: Turn, b: Turn) => !!a.turn && !!b.turn && a.turn !== b.turn;

/** Whether both answers show the same work: their text, or a tool request. */
export function sameAnswer(saved: Turn, drawn: Turn): boolean {
  if (otherTurn(saved, drawn)) return false;
  if (saved.text && drawn.text) return startsAlike(saved.text, drawn.text);
  return sameTools(saved, drawn);
}

const sameTools = (saved: Turn, drawn: Turn) => drawn.tools.some((id) => saved.tools.includes(id));

/**
 * Whether the drawn answer is all that the host has. One that only starts alike
 * can be any turn's that began so, as when a failed message is sent again.
 * Two that asked for other tools are two answers, though they say the same.
 */
const wholeAnswer = (saved: Turn, drawn: Turn) =>
  !!saved.text &&
  saved.text === drawn.text &&
  (!saved.tools.length || !drawn.tools.length || sameTools(saved, drawn));

/** Whether the drawn answer goes on where the host's ends, and the host has not shortened its own. */
const outgrows = (drawn: Turn, saved: Turn) =>
  !!saved.text &&
  drawn.text.length > saved.text.length &&
  drawn.text.startsWith(saved.text) &&
  !saved.rows.some(({ content }) => shown(content).cut);

/** Whether the host names a turn that answered, and the drawn one has neither a name nor words. */
const silent = (saved: Turn, drawn: Turn) =>
  !!saved.turn && !drawn.turn && !drawn.text && !sameTools(saved, drawn);

// How much a pair says, each step outweighing any number of the next. The turn's
// own id comes first, then a message that came from the host's history or an
// answer both show, then the number of messages both have, then whether that
// answer is the same to its end.
const NAMED = 1e12;
const PROVEN = 1e6;
const WORDS = 10;
const WHOLE = 5;

/** What the two answers say. */
const likeness = (saved: Turn, drawn: Turn) =>
  sameAnswer(saved, drawn) ? PROVEN + (wholeAnswer(saved, drawn) ? WHOLE : 0) : 0;

/**
 * Whether the drawn answer is the host's only so far, as it is still being
 * written. It takes none from an earlier turn that ended with the same.
 */
const sameSoFar = (saved: Turn, drawn: Turn) =>
  wholeAnswer(saved, drawn) && drawn.rows.some((row) => row.isStreaming);

/** The last turn received so far, and the name of the running one when it can be that turn. */
interface Newest {
  last?: Turn;
  running?: string;
  sent?: readonly Unreceipted[];
  drawn: Turn[];
  /** Those of `drawn` that have no message. */
  alone: Turn[];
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

/**
 * Whether the host's answer is not what the running turn, `own`, says here. This
 * page can have missed any part of that, but it does not show another thing.
 */
const saysOther = (saved: Turn, own: Turn) =>
  !own.prompt.fromHistory &&
  !sameTurn(saved, own) &&
  !sameTools(saved, own) &&
  !includesDrawnText(saved.text, own.text) &&
  !includesDrawnText(own.text, saved.text);

/** Whether the host's `saved` turns hold the running turn's message, `own`, sent after `before`. */
function holds(saved: Turn[], own: Turn, before: Turn[]): boolean {
  const last = saved.at(-1)!;
  saved = saved.filter((turn) => !saysOther(turn, own));
  const has = (turns: Turn[], one: Turn) => turns.some((turn) => samePrompt(turn, one));
  if (samePrompt(last, own) && !saysOther(last, own)) return true;
  // The last message can be one that the running turn took. When this page has
  // seen both in earlier turns, they can be those turns' messages just as well.
  return has(saved, own) && !(has(before, own) && has(before, last));
}

const sentTurns = ({ sent = [] }: Running) => turnsIn(sent.map(({ text }) => messageOf(text)));
const messageOf = (content: string) => ({ role: "user", content }) as ChatMessage;

/** Whether the page waits for the receipt of a message in the words of `saved`, sent before `answer`. */
const unreceipted = (saved: Turn, sent: readonly Unreceipted[] = [], answer?: ChatMessage) =>
  sentTurns({ sent: sent.filter(({ below }) => !below?.some(({ id }) => id === answer?.id)) }).some(
    (one) => samePrompt(saved, one),
  );

/**
 * What says that the host's `saved` turn is the one of an answer drawn without
 * its message: the same answer, or words this page has sent. `certain` has the names.
 */
function evidenceAlone(saved: Turn, drawn: Turn, newest: Newest): number {
  const answered = likeness(saved, drawn);
  if (otherTurn(saved, drawn) || (saved.text && drawn.text && !answered)) return 0;
  // The running turn is sooner that of the host's last message than of one above it.
  const latest = saved === newest.last && drawn.turn === newest.running;
  if (!unreceipted(saved, newest.sent, drawn.prompt)) return answered || (latest ? WORDS / 2 : 0);
  // More than a turn in the same words that failed before it, and less than one
  // that was sent after it.
  const after = newest.drawn.some(
    (one) => one.at > drawn.at && one.prompt.role === "user" && samePrompt(saved, one),
  );
  return answered + WORDS + (after ? -1 : 3) + (latest ? 1 : 0);
}

/**
 * Whether a message that could be a failed one's or the running turn's is the
 * latter's: this page had sent these words, and that turn answered or failed.
 */
const ranHere = ({ prompt, turn }: Turn) => !!prompt.unsureSent && turn === prompt.unsureTurn;

/** Whether the answer of the host's `saved` turn is one of those drawn `alone`, sooner than that of `drawn`. */
const answersOther = (saved: Turn, drawn: Turn, alone: Turn[]) =>
  alone.some((one) => likeness(saved, one) > likeness(saved, drawn));

/** What says that the host's `saved` turn is the `drawn` one, or 0. */
function evidence(saved: Turn, drawn: Turn, newest: Newest): number {
  // An answer that no failed turn shows is sooner that of a message sent later.
  if (drawn.waits)
    return samePrompt(saved, drawn) ? WORDS + (saved.rows.length ? 2 : -1) + drawn.waits : 0;
  if (drawn.prompt.role !== "user") return evidenceAlone(saved, drawn, newest);
  const named = sameTurn(saved, drawn);
  const last = saved === newest.last;
  if (otherTurn(saved, drawn) || (!named && !samePrompt(saved, drawn))) return 0;
  if (answersOther(saved, drawn, newest.alone)) return 0;
  const failed = drawn.rows.some(failedHere);
  // The host has the whole of an answer that ended well. A shorter one is that
  // of a failed turn which began the same. Without one, this page missed the end.
  if (
    !named &&
    !failed &&
    outgrows(drawn, saved) &&
    !drawn.rows.some((row) => row.isStreaming) &&
    newest.drawn.some(
      (one) => one.rows.some(failedHere) && samePrompt(saved, one) && sameAnswer(saved, one),
    )
  )
    return 0;
  // A failure with no name and no words has nothing of the turn that the host names.
  if (failed && silent(saved, drawn) && !drawn.prompt.fromHistory) return 0;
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
  if (drawn.prompt.unsureTurn && !named && !saved.rows.length && !ranHere(drawn)) return 1;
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
  const alike = likeness(saved, drawn);
  if (alike) score += alike;
  else if (saved.text && drawn.text) score -= 3;
  if (saved.rows.length) score += failed || sameSoFar(saved, drawn) ? 0 : 1;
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
    // One that failed here can have said what a later one did.
    const known = one.prompt.fromHistory && !one.rows.some(failedHere);
    return j >= 0 && known && sameAnswer(saved[j]!, one) ? [[i, j]] : [];
  });
  // Pairs that cross are not all right, and only the evidence tells which are.
  return found.every(([, j], n) => !n || found[n - 1]![1] < j) ? found : [];
}

/**
 * Pairs the drawn turns with the host's, in order, so that the pairs together
 * have the most evidence. A prompt that is only on this page has no pair, and
 * says nothing about the host. Equal evidence goes to the earlier prompt.
 */
export function pairTurns(
  drawn: Turn[],
  saved: Turn[],
  running?: Running,
  alone: Turn[] = [],
): Map<number, Turn> {
  const pairs = new Map<number, Turn>();
  // What an earlier replay brought and this one repeats needs no comparing.
  const repeats = (one: Turn, other: Turn | undefined) =>
    !!other &&
    !!one.prompt.fromHistory &&
    // The host can have the turn of a failed answer kept below another one by now.
    !one.rows.some(({ belowHost }) => belowHost) &&
    samePrompt(other, one) &&
    sameAnswer(other, one) &&
    // The answer of one that failed here can only start as the host's does. Below
    // a turn's whole answer there can be that of one without its message.
    (!one.rows.some(failedHere) ||
      one.rows.some((_, n) => answerText(one.rows.slice(0, n + 1)) === other.text)) &&
    !!pairs.set(one.at, other);
  const start = drawn.findIndex((one, i) => !repeats(one, saved[i]));
  if (start < 0 && !alone.length) return pairs;
  const compared = start < 0 ? drawn.length : start;
  // The pairs are in order: what is above one of these has none after it.
  const above = drawn[compared - 1]?.at ?? -1;
  alone = alone.filter(({ at }) => at > above);
  drawn = drawn.slice(compared);
  saved = saved.slice(compared);
  const last = saved.at(-1);
  const unstored = !!running && runsUnstored(drawn, saved, running);
  const own = unstored && ownRunning(drawn, running);
  // What was sent after it waits for it.
  if (own) drawn = drawn.slice(0, drawn.indexOf(own));
  drawn = [...drawn, ...alone].toSorted((a, b) => a.at - b.at);
  const newest = {
    last,
    running: unstored ? undefined : running?.turn,
    sent: running?.sent,
    drawn,
    alone: alone.filter(({ prompt }) => prompt.role !== "user"),
  };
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

/** This page's messages without a receipt, each between the rows it was sent after and before. */
function waitingTurns(rows: ChatMessage[], sent: readonly Unreceipted[] = []): Turn[] {
  return turnsIn(sent.map(({ text }) => messageOf(text))).map((one, n) => {
    const below = sent[n]!.below && new Set(sent[n]!.below.map(({ id }) => id));
    const next = rows.findIndex((row) => below && !row.fromHistory && !below.has(row.id));
    const at = (next < 0 ? rows.length + 1 : next) - 1 + (n + 1) / (sent.length + 1);
    return { ...one, at, waits: (n + 1) / (sent.length + 1) };
  });
}

/**
 * Splits the drawn `rows` into those a replay of `history` accounts for and the
 * failed turns it does not hold. Prompts both sides have, in order, say where a
 * turn belongs: a backend may store one answer as several rows. Before the
 * replay is `whole`, a turn past what has arrived stays where it is drawn.
 * `rest` is compared with the history row by row: each turn both have starts at
 * the same place in the two, whatever the answers above it are.
 * `running` is the host's running turn, when it has named it.
 * `pairs` has the host's turn for each prompt, by its place in `rows`, and
 * `unsure` the host's message that can be the running turn's or a failed one's.
 * `alone` has where an answer drawn without its message starts, and `published`
 * what a row of `rest` lacks of the drawn one: the host has it in rows above.
 */
export function withoutUnsaved(
  rows: ChatMessage[],
  history: ChatMessage[],
  whole: boolean,
  running?: Running,
): {
  rest: ChatMessage[];
  unsaved: Unsaved[];
  pairs: Map<number, Turn>;
  unsure?: Turn;
  alone?: Set<number>;
  published?: Map<string, PublishedSteps>;
} {
  if (!rows.some(failedHere)) return { rest: rows, unsaved: [], pairs: new Map() };
  const rest: ChatMessage[] = [];
  const unsaved: Unsaved[] = [];
  const published = new Map<string, PublishedSteps>();
  const saved = turnsIn(history);
  const drawn = turnsIn(rows, saved);
  const alone = answersAlone(rows, drawn);
  // An answer drawn without its message can be of what was sent.
  const waiting = !alone.length ? waitingTurns(rows, running?.sent) : [];
  const pairs = pairTurns(drawn, saved, running, [...alone, ...waiting]);
  const starts = new Set(alone.map(({ at }) => at));
  const last = saved.at(-1);
  /** Whether `one` failed here under the words of the host's `other`. */
  const alike = (one: Turn, other: Turn) => one.rows.some(failedHere) && samePrompt(other, one);
  const holder = drawn.find(({ at }) => last && pairs.get(at) === last);
  const unstored = !!running && runsUnstored(drawn, saved, running);
  const own = unstored ? ownRunning(drawn, running) : undefined;
  /** The message of the running turn, when it is below all that the host has. */
  const newest = own?.prompt.fromHistory ? undefined : own?.at;
  const unsure =
    last &&
    !last.turn &&
    !last.rows.length &&
    running?.turn &&
    !unstored &&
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
  /** The history's rows up to the last prompt both have, and to the end of its answer. */
  let reached = 0;
  let through = 0;
  /** Adds the history's own rows that `rest` lacks before `at`. */
  const lineUp = (at: number) => rest.push(...history.slice(rest.length, at));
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
  /**
   * The host's last message is not one of a failure without its message: it is
   * drawn here with another answer, or this page waits for a receipt for it.
   */
  const owned =
    !!last && (drawn.some(({ at }) => pairs.get(at) === last) || unreceipted(last, running?.sent));
  /** The host had the prompt at `i`, and has fewer of its kind now. */
  const dropped = (i: number) => {
    const turn = drawn.find(({ at }) => at === i);
    if (!turn?.prompt.fromHistory) return false;
    const held = saved.filter((other) => samePrompt(other, turn));
    const had = drawn.filter((other) => other.prompt.fromHistory && samePrompt(other, turn));
    return held.length < had.length;
  };
  /** The host has the prompt at `i` with an answer that is not the failed one's. */
  const others = (i: number) => {
    const turn = drawn.find(({ at }) => at === i)!;
    return saved.some((one) => samePrompt(one, turn) && answersOther(one, turn, alone));
  };
  /** The host's row is of a turn that is drawn already. */
  const taken = (row: ChatMessage) => [...pairs.values()].some((turn) => turn.rows.includes(row));
  /**
   * The host has had the message at `i` in the place of its `pair` all along.
   * That proves nothing for an `answer` it had no part of when the page has
   * another message in the same words that the host lacks: it can have taken
   * either for the other.
   */
  const inPlace = (i: number, answer: ChatMessage, pair: Turn) => {
    const one = drawn.find(({ at }) => at === i);
    if (!one) return false;
    const stored = drawn.filter(({ at, prompt }) => at <= i && prompt.fromHistory);
    if (saved.indexOf(pair) !== stored.length - 1) return false;
    if (answer.fromHistory) return true;
    // Only the number of its kind made this page's own message the host's.
    if (one.prompt.sentBelow !== undefined) return false;
    return ![...drawn, ...alone].some(
      (other) =>
        other !== one &&
        !pairs.has(other.at) &&
        (samePrompt(other, one) ||
          (starts.has(other.at) && unreceipted(pair, running?.sent, other.prompt))),
    );
  };
  /**
   * The host's `pair` for the message at `i` does not have all that its failed
   * answer says, and nothing proves that they are one turn: the host's can be
   * one in the same words that this page never saw. A message that the host has
   * had in this place all along is the turn's own, and so is an answer to it
   * that only ends sooner.
   */
  const saysMore = (i: number, answer: ChatMessage, pair: Turn) => {
    const one = drawn.find(({ at }) => at === i)!;
    if (silent(pair, one)) return true;
    const text = answerText([answer]);
    if (!text || pair.text.startsWith(text)) return false;
    if (sameTurn(pair, one) || sameTools(pair, one)) return false;
    // The page can have missed how the host's answer began.
    const ends = pair.text.endsWith(text);
    if (!ends && !text.startsWith(pair.text)) return true;
    return (ends || outgrows(one, pair)) && !inPlace(i, answer, pair);
  };
  /**
   * The answer's lowest row at `i`, which the host can have as several: its
   * steps go above the last one, and this row has only what is below them.
   */
  const inSteps = (i: number): ChatMessage => {
    const row = rows[i]!;
    const pair = pairs.get(asked);
    const own = [...drawn, ...alone].find(({ at }) => at === asked);
    if (!pair || pair.rows.length < 2 || i !== own!.end - 1 || rest.length <= pair.at) return row;
    const above = rest.slice(pair.at + 1);
    const split = splitAnswer(row, above, pair.rows.slice(0, -1), pair.rows.at(-1)!);
    if (!split) return row;
    published.set(row.id, split.published);
    lineUp(pair.end - 1);
    return split.row;
  };
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    // Cards drawn for a turn before its first word are a row above that word.
    const cards = row.role === "user" ? cardsOf(rows[i + 1], rows[i + 2]) : [];
    const failed = row.role === "user" ? rows[i + 1 + cards.length] : row;
    const pair = pairs.get(i);
    if (row.role === "user" || starts.has(i)) asked = i;
    for (const { at } of waiting) {
      const held = at < i ? pairs.get(at) : undefined;
      if (!held) continue;
      reached = Math.max(reached, held.at + 1);
      through = Math.max(through, held.end);
    }
    if (settled(i)) continue;
    // The host has no answer where this page has one.
    const extra = pair && row.role === "user" ? rest.slice(pair.at) : [];
    if (extra.every((one) => one.role === "assistant")) rest.length -= extra.length;
    if (row.role === "user") lineUp(pair?.at ?? (i === newest ? history.length : through));
    else if (starts.has(i)) {
      // The running turn's words go below the message that the host has for them.
      const below = row.content && turnOf(row) === running?.turn ? 1 : 0;
      lineUp(pair ? pair.at + below : through);
    }
    if (pair) through = pair.end;
    if (!failedHere(failed)) {
      if (pair) reached = pair.at + 1;
      // The cards go where the failed answer right below them goes.
      if (!cardsOf(row, rows[i + 1]).length) rest.push(row.role === "user" ? row : inSteps(i));
      continue;
    }
    const turn = turnOf(failed!);
    const named = !!turn && history.some((saved) => saved.turnId === turn);
    if (row === failed) {
      // Another client's turn, whose message this page never had. History can
      // end at that message, and may hold the text already drawn here.
      if (pair) reached = pair.at + 1;
      const end = turnEnd(i);
      // Or it is a later step of an answer the history does hold.
      const own = pairs.get(asked);
      const said = answerText(answerRows(rows, asked, i));
      const step = own?.text.startsWith(said);
      // `keepUnsaved` finds the lowest row's place, and none above it.
      const lowest = i === rows.length - 1;
      const seen = step || (lowest && history.some((one) => continues(one, row) && !taken(one)));
      const answer = [...cardsOf(rows[i - 1], row), row];
      // The host's own rows say all that it says.
      const whole = repeatsAll(own, rows, i) ? own : lowest && saysLast(last, row, pairs);
      if (whole) lineUp(whole.end);
      else if (named || (row.content && seen)) rest.push(...answer.slice(0, -1), inSteps(i));
      else {
        // It went on where the host's steps, drawn above it, end. With none
        // above it, those can be another answer's, and it stays whole.
        const steps = answerRows(rows, asked, i - 1);
        const split = own && answerText(steps) && splitAnswer(row, steps, own.rows);
        if (split) answer[answer.length - 1] = split.row;
        setAside(end === history.length - 1 && !row.belowHost && !owned ? end + 1 : end, ...answer);
      }
      continue;
    }
    i += 1 + cards.length;
    const answer = [...cards, failed!];
    if (pair) {
      reached = pair.at + 1;
      rest.push(row);
      if (saysMore(asked, failed!, pair)) {
        setAside(pair.end, ...cards, { ...failed!, belowHost: true });
        // The host has it as several rows: they are drawn as its own.
      } else if (pair.rows.length > 1) lineUp(pair.end);
      else if (named || pair.rows.length) rest.push(...answer);
      else setAside(reached, ...answer);
    } else if (row.fromHistory && !row.requestId && others(asked)) {
      rest.push(row);
      setAside(turnEnd(i), ...answer);
      // A prompt the host dropped takes its failure with it.
    } else if (named || dropped(asked)) rest.push(row, ...answer);
    else setAside(turnEnd(i), row, ...answer);
  }
  return { rest, unsaved, pairs, unsure, alone: starts, published };
}

/**
 * Whether the host's answer has all of the failed row at `i` by itself, though a
 * replay put a part of that answer above the row. That part has the row's turn,
 * or the host gives that turn to the whole answer. A row that only holds the
 * failed turn's cards is no part of it.
 */
const repeatsAll = (pair: Turn | undefined, rows: ChatMessage[], i: number) => {
  const row = rows[i]!;
  const above = rows.slice(0, i).findLast((one) => !onlyCards(one));
  return (
    !!above &&
    !!turnOf(row) &&
    [turnOf(above), pair?.turn].includes(turnOf(row)) &&
    !!pair?.text.startsWith(answerText([row])) &&
    toolsOf([row]).every((id) => pair.tools.includes(id))
  );
};

/**
 * Whether the host's `last` turn, which is none of those drawn, has the failed
 * `row` as its whole answer.
 */
const saysLast = (last: Turn | undefined, row: ChatMessage, pairs: Map<number, Turn>) =>
  !!last?.text &&
  !last.turn &&
  last.text === answerText([row]) &&
  ![...pairs.values()].includes(last) &&
  last;

/** The answer up to `i` of the drawn turn at `asked`, which is its prompt or its first row. */
const answerRows = (rows: ChatMessage[], asked: number, i: number) =>
  ownText(rows.slice(rows[asked]?.role === "user" ? asked + 1 : Math.max(asked, 0), i + 1)).filter(
    (row) => !onlyCards(row),
  );

/** The row, when it only holds cards of the turn that failed right below it. */
export const cardsOf = (
  row: ChatMessage | undefined,
  below: ChatMessage | undefined,
): ChatMessage[] =>
  row && onlyCards(row) && failedHere(below) && turnOf(row) === turnOf(below!) ? [row] : [];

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
    const requestId = rows[i]?.requestId;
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
  const { unsaved, pairs, unsure, alone } = withoutUnsaved(rows, history, true, running);
  const moved = new Set(unsaved.flatMap(({ rows }) => rows));
  const movedIds = new Set([...moved].map((row) => row.id));
  const requests = new Set([...moved].map((row) => row.role === "user" && row.requestId));
  // An earlier part of the replay can have taken a host's row for one that goes back.
  const free = messages.map((row) => {
    if (!row.requestId || !requests.has(row.requestId)) return row;
    const { requestId: _other, ...known } = row;
    return known;
  });
  const kept = withRequests(free, rows, pairs)
    .filter((row, at) => at < history.length || !movedIds.has(row.id))
    .map((row, at) => {
      const { unsureTurn: before, unsureSent: _sent, ...known } = row;
      if (at !== unsure?.at) return before ? known : row;
      const mine = unreceipted(unsure, running?.sent);
      return {
        ...known,
        unsureTurn: running?.turn,
        ...(mine ? { unsureSent: true as const } : {}),
      };
    });
  for (const [i, failed] of rows.entries()) {
    if (!failedHere(failed) || movedIds.has(failed.id)) continue;
    const turn = turnOf(failed);
    let at = turn ? kept.findLastIndex((row) => row.turnId === turn) : -1;
    if (at < 0) {
      const asked = rows.findLastIndex(
        (row, at) => at <= i && (row.role === "user" || !!alone?.has(at)),
      );
      const pair = pairs.get(asked);
      // The last step of the turn's own answer. A turn whose message this page
      // never had can only be the newest one.
      const saved = pair && answerText(pair.rows);
      const answer = answerRows(rows, asked, i);
      const drawn = answerText(answer);
      if (
        saved?.startsWith(drawn) ||
        repeatsAll(pair, rows, i) ||
        (drawn && saved?.endsWith(drawn)) ||
        (saved && answer.length === 1 && drawn.startsWith(saved))
      )
        at = pair!.end - 1;
      else if (i === rows.length - 1 && answer.length > 1) {
        const last = kept.at(-1);
        const whole = saysLast(turnsIn(history).at(-1), failed, pairs);
        if (whole) at = whole.end - 1;
        else if (last && (last.id === failed.id || continues(last, failed))) at = kept.length - 1;
      }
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
  const { published } = chat.replay!;
  const now = new Map(
    chat.messages.map((row) => [row.id, withPublishedSteps(row, published?.get(row.id))]),
  );
  return chat.replay!.base.messages.map((row) => {
    const current = now.get(row.id);
    // What stands below the host's copy lacks what that copy has.
    if (current?.readAgain?.apart) return row;
    return current && (current.failureReceived || current.isStreaming || !current.fromHistory)
      ? current
      : row;
  });
}

const isCancelled = (row: ChatMessage) => !!row.readAgain?.cancelled;

/** Whether what the page drew of a cancelled turn still waits for the host's copy. */
export const holdsCancelled = ({ messages, replay }: SessionChat): boolean =>
  messages.some(isCancelled) || !!replay?.base.messages.some(isCancelled);

/**
 * What a replay that never ended leaves for the next one to reconcile. The
 * failed turns it set aside are not in its messages, and what it had received
 * does not say yet what the history lacks. Nor does it say what the host has
 * of a turn that it cancelled: the next one is compared with what was drawn.
 */
export function beforeReplay(chat: SessionChat): ChatMessage[] {
  if (!chat.replay) return chat.messages;
  // Once its history is settled, they are back in their places. What was drawn of a
  // cancelled turn is not, if the host had not named that turn yet.
  if (chat.replay.requests && !chat.replay.base.messages.some(isCancelled)) return chat.messages;
  const before = replaced(chat);
  if (!before.some((row) => failedHere(row) || isCancelled(row))) return chat.messages;
  const known = new Set(before.map((row) => row.id));
  const opened = chat.messages.filter(
    (row) => !known.has(row.id) && (row.isStreaming || !row.fromHistory),
  );
  return [...before, ...opened];
}
