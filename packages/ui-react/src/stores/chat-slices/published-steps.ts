import type { ChatMessage, MessagePart } from "../chat-state.js";

/** The text as it is drawn, block by block. */
export function drawnText(message: ChatMessage): string {
  return (
    message.parts
      .filter((part) => part.kind === "text")
      .map((part) => part.text)
      .join("") || message.content
  );
}

/** Without white space: the host separates an answer's steps its own way. */
const bare = (rows: ChatMessage[]) => rows.map(drawnText).join("").replace(/\s+/g, "");

/** What a drawn row has lost to the steps of its answer that the host keeps above it. */
export type PublishedSteps = Pick<ChatMessage, "parts" | "toolCalls" | "askUserExchanges">;

/** Some backends publish an answer in steps, with the turn ID only on
 * the last one. Remove the already published steps from the single live
 * row before merging its still-growing tail. */
export const afterPublishedSteps = (live: ChatMessage, steps: ChatMessage[]): ChatMessage =>
  splitSteps(live, steps).row;

/** `skipText` is how much of the row's text the steps hold, when they do not start it word for word. */
function splitSteps(
  live: ChatMessage,
  steps: ChatMessage[],
  skipText?: number,
): { row: ChatMessage; published: PublishedSteps } {
  const published: PublishedSteps = { parts: [], toolCalls: [] };
  if (!steps.length) return { row: live, published };
  const text = steps.map(drawnText).join("");
  const thinking = steps.map((m) => m.thinking ?? "").join("");
  const skip = {
    text: skipText ?? (drawnText(live).startsWith(text) ? text.length : 0),
    thinking: live.thinking?.startsWith(thinking) ? thinking.length : 0,
  };
  const ids = new Set(steps.flatMap((m) => m.toolCalls.map((t) => t.id)));
  const toolCalls = live.toolCalls.filter((t) => !ids.has(t.id));
  published.toolCalls = live.toolCalls.filter((t) => ids.has(t.id));
  published.askUserExchanges = live.askUserExchanges?.filter((e) => ids.has(e.requestId));
  const parts: MessagePart[] = [];
  for (const part of live.parts) {
    if (part.kind === "tool") {
      const tool = live.toolCalls[part.toolIndex]!;
      const index = toolCalls.indexOf(tool);
      if (index >= 0) parts.push({ kind: "tool", toolIndex: index });
      else published.parts.push({ kind: "tool", toolIndex: published.toolCalls.indexOf(tool) });
    } else {
      const remaining = part.text.slice(skip[part.kind]);
      const held = part.text.length - remaining.length;
      skip[part.kind] -= held;
      if (held) published.parts.push({ ...part, text: part.text.slice(0, held) });
      if (remaining) parts.push({ ...part, text: remaining });
    }
  }
  const row = {
    ...live,
    parts,
    content: parts.flatMap((p) => (p.kind === "text" ? [p.text] : [])).join(""),
    thinking: parts.flatMap((p) => (p.kind === "thinking" ? [p.text] : [])).join(""),
    toolCalls,
    askUserExchanges: live.askUserExchanges?.filter((e) => !ids.has(e.requestId)),
  };
  return { row, published };
}

/**
 * What a running turn said on another turn's answer, `row`, apart from what the
 * host has there. Its own part lacks what the host has of it by now, `answer`.
 */
export function takeBack(
  row: ChatMessage,
  answer: ChatMessage[],
): { restored: ChatMessage; own: ChatMessage } | undefined {
  const { hostRow, ...drawn } = row;
  if (!hostRow || !drawnText(row).startsWith(drawnText(hostRow))) return undefined;
  const own = splitSteps(drawn, [hostRow]).row;
  const rest = bare(answer).startsWith(bare([own]))
    ? splitSteps(own, answer, drawnText(own).length).row
    : (splitAnswer(own, [], answer)?.row ?? own);
  return {
    restored: { ...hostRow, id: row.id, timestamp: row.timestamp, isStreaming: false },
    own: rest,
  };
}

/** The whole row again, with what it has got since `published` was taken from it. */
export function withPublishedSteps(row: ChatMessage, published?: PublishedSteps): ChatMessage {
  if (!published) return row;
  const known = published.toolCalls.length;
  const parts = [
    ...published.parts,
    ...row.parts.map((p) => (p.kind === "tool" ? { ...p, toolIndex: p.toolIndex + known } : p)),
  ];
  const textOf = (kind: "text" | "thinking") =>
    parts.flatMap((p) => (p.kind === kind ? [p.text] : [])).join("");
  return {
    ...row,
    parts,
    content: textOf("text"),
    thinking: textOf("thinking") || undefined,
    toolCalls: [...published.toolCalls, ...row.toolCalls],
    askUserExchanges:
      published.askUserExchanges || row.askUserExchanges
        ? [...(published.askUserExchanges ?? []), ...(row.askUserExchanges ?? [])]
        : undefined,
  };
}

/** Lost deltas leave holes; subsequent deltas retain their order. */
export function includesDrawnText(text: string, drawn: string): boolean {
  let at = 0;
  for (let i = 0; i < text.length && at < drawn.length; i++) if (text[i] === drawn[at]) at++;
  return at === drawn.length;
}

/** Where `text` goes on after its first `count` characters that are not white space. */
function placeAfter(text: string, count: number): number {
  let at = 0;
  for (; count > 0 && at < text.length; at++) if (/\S/.test(text[at]!)) count--;
  return at;
}

/**
 * Splits the lowest drawn `row` of an answer, which goes on below its rows
 * `above`, at the end of the `steps` that the host keeps above its `last` one.
 * The page can have missed any part of the answer, and can be ahead of the
 * host, which separates the steps its own way. Nothing when the drawn answer
 * does not say what the host's says, or, without a `last` one, all of it.
 */
export function splitAnswer(
  row: ChatMessage,
  above: ChatMessage[],
  steps: ChatMessage[],
  last?: ChatMessage,
): { row: ChatMessage; published: PublishedSteps } | undefined {
  const before = bare(above).length;
  const text = bare([...above, row]);
  const theirs = bare(steps);
  const end = bare(last ? [last] : []);
  let held = text.startsWith(theirs) ? theirs.length : -1;
  if (held < 0 && last && includesDrawnText(theirs + end, text)) held = text.length;
  if (held < 0 && end) {
    held = text.indexOf(end);
    if (!includesDrawnText(theirs, text.slice(0, Math.max(held, 0)))) held = -1;
  }
  // What a row above says and the steps do not stays where it is.
  if (held < before) return undefined;
  const drawn = drawnText(row);
  let skip = placeAfter(drawn, held - before);
  // White space between two steps is the host's to keep.
  if (skip && !(last && /^\s/.test(drawnText(last)))) skip += drawn.slice(skip).search(/\S|$/);
  return splitSteps(row, steps, skip);
}
