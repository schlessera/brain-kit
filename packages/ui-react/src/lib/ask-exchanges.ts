import type { AskUserExchange, MessagePart, SessionChat, ToolCall } from "../stores/chat-state.js";
import { isAskExchangeTool } from "./tool-names.js";

export function sameAskKind(a: AskUserExchange, b: AskUserExchange): boolean {
  return !!a.list === !!b.list && !!a.rank === !!b.rank && !!a.form === !!b.form;
}

/** Read the same occurrence for the card, its reply and its receipt. A page
 * can contain a previous use of the tool id in another turn. */
export function currentAsk(chat: SessionChat, requestId: string) {
  const slot = chat.askUser?.requestId === requestId ? chat.askUser : null;
  for (let at = chat.messages.length - 1; at >= 0; at--) {
    const row = chat.messages[at]!;
    const exchange = row.askUserExchanges?.findLast(
      (e) =>
        e.requestId === requestId &&
        (!slot || (sameAskKind(slot, e) && (!slot.turnId || slot.turnId === e.turnId))),
    );
    if (exchange) return { at, exchange };
  }
  return { at: -1, exchange: slot };
}

/**
 * Pair each ask tool part with its exchange. By request id first: the
 * exchange's id IS the tool call's id on both backends (#910), and matching by
 * position put a live card under the wrong call whenever the order differed.
 * By position only for an exchange whose id names no tool call here (an
 * older host's minted id), so nothing that has a call is taken out of turn.
 * Whatever is left renders trailing, so a prompt is never lost.
 */
export function matchAskExchanges(
  parts: MessagePart[],
  toolCalls: ToolCall[],
  askUserExchanges: AskUserExchange[] | undefined,
): { byPart: Map<number, AskUserExchange>; unmatched: AskUserExchange[] } {
  const exchanges = askUserExchanges ?? [];
  const byPart = new Map<number, AskUserExchange>();
  const askParts: Array<{ index: number; id: string }> = [];
  parts.forEach((part, index) => {
    if (part.kind !== "tool") return;
    const tool = toolCalls[part.toolIndex];
    if (tool && isAskExchangeTool(tool.name)) askParts.push({ index, id: tool.id });
  });
  const callIds = new Set(askParts.map((p) => p.id));
  const used = new Set<AskUserExchange>();
  for (const { index, id } of askParts) {
    const exchange = exchanges.find((e) => !used.has(e) && e.requestId === id);
    if (exchange) {
      used.add(exchange);
      byPart.set(index, exchange);
    }
  }
  for (const { index } of askParts) {
    if (byPart.has(index)) continue;
    const exchange = exchanges.find((e) => !used.has(e) && !callIds.has(e.requestId));
    if (!exchange) continue;
    used.add(exchange);
    byPart.set(index, exchange);
  }
  return { byPart, unmatched: exchanges.filter((e) => !used.has(e)) };
}
