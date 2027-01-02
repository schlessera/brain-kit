import type { ChatMessage, MessageClaim } from "../chat-state.js";
import {
  onlyCards,
  pairTurns,
  samePrompt,
  type Turn,
  turnOf,
  turnsIn,
} from "./unsaved-failures.js";

/**
 * Where the first of the `turns` is that can be a message sent below the rows
 * `below`. Undefined when none of the host's rows then is known now.
 */
function earlier(turns: Turn[], below: readonly ChatMessage[]): number | undefined {
  const before = turnsIn([...below]);
  const answered = before.filter(({ text }) => text);
  const pairs = new Set(pairTurns(answered, turns).values());
  // A row can keep its id at another turn in the same words, so both have to be above.
  const [had, has] = [below, turns.map(({ prompt }) => prompt)].map(
    (rows) => new Set(rows.map(({ id }) => id)),
  );
  let start = turns.findLastIndex((turn) => pairs.has(turn) || had!.has(turn.prompt.id)) + 1;
  // Any other without an answer says no more than its words: it is the first that has them.
  const last = before.findLastIndex(({ text, prompt }) => text || has!.has(prompt.id));
  for (const turn of before.slice(last + 1)) {
    const at = turns.findIndex((other, n) => n >= start && samePrompt(other, turn));
    if (at >= 0) start = at + 1;
  }
  if (!start && below.some((row) => row.fromHistory)) return undefined;
  return turns[start]?.at ?? Infinity;
}

/**
 * Whether the host's row has the files of the page's message. Equal words do
 * not make one of two messages with other files. Undefined when the files of
 * either are not known.
 */
function sameFiles(host: ChatMessage, own: Partial<ChatMessage> = {}): boolean | undefined {
  const originals = (row: Partial<ChatMessage>) => row.attachmentFiles?.map((f) => f.fileId);
  const tracks = (row: Partial<ChatMessage>) => row.files?.map((f) => f.path);
  const same = (theirs?: string[], mine?: string[]) => {
    if (!theirs || !mine) return undefined;
    return theirs.length === mine.length && mine.every((one) => theirs.includes(one));
  };
  const known = originals(host);
  // A picture names its original, also where the page has no record of that.
  const pictured = own.attachments?.flatMap(({ fileId }) => fileId ?? []);
  const says = [
    same(known, originals(own)),
    same(tracks(host), tracks(own)),
    known && pictured?.length ? pictured.every((id) => known.includes(id)) : undefined,
  ];
  return says.includes(false) ? false : says.find(Boolean);
}

/** The host's turn that is this page's message, whose receipt came only after a replay, if one is. */
function claimed(rows: ChatMessage[], claim: MessageClaim): Turn | undefined {
  const [own] = turnsIn([{ role: "user", content: claim.text } as ChatMessage]);
  const turns = turnsIn(rows);
  const free = turns.filter(
    (turn) =>
      turn.prompt.fromHistory &&
      !turn.prompt.requestId &&
      samePrompt(turn, own!) &&
      sameFiles(turn.prompt, claim.shown) !== false,
  );
  // An answer drawn without its message can be below a row that was there when this was sent.
  const before = new Set(claim.below?.map(({ id }) => id));
  const named = claim.turnId
    ? free.find(
        ({ turn, prompt, rows }) =>
          turn === claim.turnId &&
          (rows.some((row) => row.fromHistory && turnOf(row) === turn) || !before.has(prompt.id)),
      )
    : undefined;
  if (named) return named;
  const start = claim.below && earlier(turns, claim.below);
  // Its turn is the newest, so nothing of another turn comes after it.
  const other = turns.findLast(({ turn }) => turn && turn !== claim.turnId);
  const found = free.filter(
    (one) =>
      (!other || one.at > other.at) &&
      // Without an order, one that has an answer can just as well be an older one.
      (start === undefined ? one === turns.at(-1) && !one.rows.length : one.at >= start),
  );
  // One that has its files is sooner it than one whose files are not known.
  const sure = found.filter(({ prompt }) => sameFiles(prompt, claim.shown));
  const best = sure.length ? sure : found;
  return best.at(-1 - (claim.later ?? 0)) ?? best[0];
}

/**
 * Gives the host's row of this page's message its request, in place of a second
 * row (#577). The turn's own frames come next, so its answer is left open for
 * them, and always for its error. Nothing when no row can be that message.
 */
export function claimPrompt(rows: ChatMessage[], claim: MessageClaim, open: () => ChatMessage) {
  // A card alone, drawn at once for a turn, does not say which message it is of.
  const said = rows.filter((row) => !onlyCards(row));
  const prompt = claimed(said, claim)?.prompt;
  const turn = prompt && turnsIn(rows).find((one) => one.prompt === prompt);
  if (!turn) return undefined;
  const messages = [...rows];
  const { files, attachmentFiles } = turn.prompt;
  messages[turn.at] = {
    ...turn.prompt,
    ...claim.shown,
    // The host's own records of the files stay.
    ...(files && { files }),
    ...(attachmentFiles && { attachmentFiles }),
    requestId: claim.requestId,
  };
  // Its answer is over, or goes on below what the turn took meanwhile.
  if (!claim.failed && (turn.turn || turn.end < rows.length))
    return { messages, isStreaming: rows.some((row) => row.isStreaming) };
  const answer = turn.rows.at(-1);
  messages.splice(turn.end - (answer ? 1 : 0), answer ? 1 : 0, {
    ...(answer ?? open()),
    isStreaming: true,
    requestId: claim.requestId,
  });
  return { messages, isStreaming: true };
}
