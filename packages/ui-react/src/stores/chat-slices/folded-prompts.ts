import type { ChatMessage } from "../chat-state.js";
import {
  failedHere,
  sameAnswer,
  otherTurn,
  samePrompt,
  sameTurn,
  type Turn,
  turnsIn,
} from "./unsaved-failures.js";

/** What a backend puts between messages it keeps as one. */
const JOINT = "\n\n";

/** One message inside a host row, and the drawn turn that says so, if any. */
interface Piece {
  turn?: Turn;
  /** Where it starts and ends in the row's full text. */
  from: number;
  to: number;
}

/** Whether the host can have kept this turn without an answer. */
const unanswered = ({ rows }: Turn) =>
  rows.some(failedHere) ||
  rows.every((row) => !row.content && !row.thinking && !row.toolCalls.length);

/** Where the drawn prompt ends in the host's row when it starts at `from`, or -1. */
function endsAt({ words }: Turn, from: number, prompt: Turn): number {
  for (const { head, length } of [
    prompt.words,
    { head: prompt.trimmed, length: prompt.words.cut ? -1 : prompt.trimmed.length },
  ]) {
    if (length <= 0 || from + length > words.length) continue;
    const seen = Math.min(length, head.length, Math.max(0, words.head.length - from));
    if (!seen && !words.cut) continue;
    if (words.head.slice(from, from + seen) !== head.slice(0, seen)) continue;
    const to = from + length;
    if (to === words.length || JOINT.startsWith(words.head.slice(to, to + JOINT.length))) return to;
  }
  return -1;
}

/**
 * A backend can keep messages that follow each other without an answer as one
 * row: a failed turn's message and the next one (#577). The page drew them
 * apart, with the failure between them. This gives such a row back as the
 * messages it was made of, so that each is compared with its own.
 *
 * The words alone do not say it, because one message can hold both texts. A row
 * is taken apart only when it is, to its end, the messages this page drew or
 * `sent` one after the other, or when the host had the failed message as a row
 * of its own before and has not now. `before` is what this replay brought
 * already.
 */
export function unfoldPrompts(
  history: ChatMessage[],
  drawn: ChatMessage[],
  { before = [], sent = [] }: Known = {},
): ChatMessage[] {
  if (!drawn.some(failedHere)) return history;
  const mine = turnsIn(drawn);
  const open = mine.filter(unanswered);
  const starts = new Set(open.map(({ trimmed }) => trimmed));
  const long = open.filter(({ words }) => words.cut);
  /** A row that begins with a message the host can have kept without an answer. */
  const suspect = (host: Turn) => {
    const { head, cut } = host.words;
    if (cut || long.length)
      return open.some((turn) => endsAt(host, 0, turn) > 0 && !samePrompt(host, turn));
    for (let at = head.indexOf(JOINT); at >= 0; at = head.indexOf(JOINT, at + 1))
      if (starts.has(head.slice(0, at).trim())) return true;
    return false;
  };
  const rows = [...before, ...history];
  const hosts = turnsIn(rows);
  if (!hosts.some((host) => host.at >= before.length && suspect(host))) return history;

  const all = [...mine, ...turnsIn(sent.map((content) => ({ role: "user", content }) as never))];
  const byWords = new Map<string, number[]>();
  for (const [i, { trimmed }] of all.entries()) {
    if (!byWords.has(trimmed)) byWords.set(trimmed, []);
    byWords.get(trimmed)!.push(i);
  }
  const count = (turns: Turn[], one: Turn) => turns.filter((t) => samePrompt(t, one)).length;
  const kept = mine.filter(({ prompt }) => prompt.fromHistory);
  /** The messages found in this replay so far inside a row with others. */
  const found: Turn[] = [];
  let lost = new Map<string, boolean>();
  /** The host had a message in these words as a row of its own, and has not now. */
  const absorbed = ({ turn }: Piece) => {
    if (!turn) return false;
    if (!lost.has(turn.trimmed))
      lost.set(turn.trimmed, count(hosts, turn) + count(found, turn) < count(kept, turn));
    return lost.get(turn.trimmed)!;
  };
  const next: ChatMessage[] = [];
  let copied = before.length;
  /** The drawn turns up to here are the host's earlier rows. */
  let cursor = -1;
  for (const host of hosts) {
    const single = drawnAs(host, cursor);
    const pieces =
      host.at >= before.length && suspect(host) && piecesOf(host, all, cursor, absorbed);
    if (!pieces || (single >= 0 && !outweighs(pieces, host, single))) {
      if (single >= 0) cursor = single;
      continue;
    }
    for (const { turn } of pieces) {
      if (!turn) continue;
      cursor = all.indexOf(turn, cursor + 1);
      found.push(turn);
    }
    lost = new Map();
    next.push(...rows.slice(copied, host.at), ...split(host, pieces));
    copied = host.at + 1;
  }
  return [...next, ...rows.slice(copied)];

  /** The turn drawn after the one at `from` with all the row's words, by its own answer if one has it. */
  function drawnAs(host: Turn, from: number): number {
    let single = -1;
    let most = 0;
    const same = host.words.cut || long.length ? all.keys() : (byWords.get(host.trimmed) ?? []);
    for (const i of same) {
      if (i <= from || !samePrompt(host, all[i]!)) continue;
      const own = agreement(host, all[i]!);
      if (single < 0 || own > most) [single, most] = [i, own];
      // Nothing after it can say more.
      if (most === (host.turn ? 2 : 1)) break;
    }
    return single;
  }

  /** Whether the row is sooner those messages than the one drawn with all its words. */
  function outweighs(pieces: Piece[], host: Turn, single: number): boolean {
    const [apart, one] = [pieces.at(-1)!.turn, all[single]!].map((turn) =>
      turn ? agreement(host, turn) : 0,
    );
    if (apart !== one) return apart! > one!;
    // The host had the first of them on its own, and never the one with all the words.
    return pieces.some(absorbed) && !all[single]!.prompt.fromHistory;
  }
}

interface Known {
  before?: ChatMessage[];
  sent?: readonly string[];
}

const agreement = (host: Turn, turn: Turn) =>
  sameTurn(host, turn) ? 2 : sameAnswer(host, turn) ? 1 : otherTurn(host, turn) ? -1 : 0;

/** The messages the host's row is made of, by the turns drawn after `cursor`. */
function piecesOf(
  host: Turn,
  drawn: Turn[],
  cursor: number,
  absorbed: (piece: Piece) => boolean,
): Piece[] | undefined {
  const { length, head } = host.words;
  let best: Piece[] | undefined;
  const lost = (pieces: Piece[]) =>
    pieces.filter((piece) => piece.turn!.prompt.fromHistory && absorbed(piece)).length;
  /** The turn that answered says most, then what the host had apart before. */
  const better = (one: Piece[], other: Piece[]) => {
    const [a, b] = [one, other].map((pieces) => agreement(host, pieces.at(-1)!.turn!));
    return a === b ? lost(one) > lost(other) : a! > b!;
  };
  /** The messages found so far, by where the next one starts. */
  const paths = new Map<number, Piece[]>();
  let known: Piece[] | undefined;
  for (const turn of drawn.slice(cursor + 1)) {
    const more = new Map<number, Piece[]>();
    for (const [from, path] of [...paths, [0, []] as const]) {
      const to = endsAt(host, from, turn);
      if (to < 0) continue;
      const pieces = [...path, { turn, from, to }];
      if (to === length) {
        if (path.length && agreement(host, turn) >= 0 && (!best || better(pieces, best)))
          best = pieces;
      } else {
        const next = to + JOINT.length;
        const other = more.get(next) ?? paths.get(next);
        if (!other || lost(pieces) >= lost(other)) more.set(next, pieces);
        const past = known?.at(-1)!.to ?? 0;
        if (to > past && to < head.length && pieces.every(absorbed)) known = pieces;
      }
    }
    // Nothing says more than the turn's own name, so the rest is not searched.
    if (best && sameTurn(host, best.at(-1)!.turn!)) return best;
    // A failed one may also be missing: the host never kept it.
    for (const [next, path] of more) paths.set(next, path);
  }
  if (best || !known) return best;
  return [...known, { from: known.at(-1)!.to + JOINT.length, to: length }];
}

function split(host: Turn, pieces: Piece[]): ChatMessage[] {
  const { head, length } = host.words;
  const { attachmentCount = 0, retried, ...row } = host.prompt;
  let images = attachmentCount;
  return pieces.map(({ turn, from, to }, n) => {
    const last = n === pieces.length - 1;
    const missing = to - Math.max(from, Math.min(to, head.length));
    const content =
      length > head.length && missing > 0
        ? `${head.slice(from, to)}\n…[${missing} chars elided]`
        : head.slice(from, to);
    const mine = turn?.prompt;
    const count = last ? images : Math.min(images, mine?.attachmentCount ?? 0);
    images -= count;
    return {
      ...(last ? row : { ...row, id: `${row.id}/${n}` }),
      content,
      parts: [{ kind: "text", text: content }],
      // The host knows what came with a message by its words, and these it kept as others.
      ...(mine?.source ? { source: mine.source } : {}),
      ...(mine?.files ? { files: mine.files } : {}),
      ...(mine?.attachmentFiles ? { attachmentFiles: mine.attachmentFiles } : {}),
      ...(mine?.thinkingLevel !== undefined ? { thinkingLevel: mine.thinkingLevel } : {}),
      ...(count > 0 ? { attachmentCount: count } : {}),
      ...(retried && n === 0 ? { retried } : {}),
    };
  });
}
