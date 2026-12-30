import type { ChatMessage, MessageClaim } from "../chat-state.js";
import { samePrompt, type Turn, turnsIn } from "./unsaved-failures.js";

/** The host's turn that is this page's message, whose receipt came only after a replay, if one is. */
function claimed(rows: ChatMessage[], claim: MessageClaim): Turn | undefined {
  const [own] = turnsIn([{ role: "user", content: claim.text } as ChatMessage]);
  const turns = turnsIn(rows);
  let found = turns.filter(
    (turn) =>
      turn.prompt.fromHistory &&
      !turn.prompt.requestId &&
      // Both are this page's clock. A row drawn before the message was sent is another one's.
      turn.prompt.timestamp > claim.sentAt &&
      samePrompt(turn, own!),
  );
  const named = claim.turnId ? found.find(({ turn }) => turn === claim.turnId) : undefined;
  if (named) return named;
  // Its turn is the newest, so nothing of another turn comes after it.
  const other = turns.findLast(({ turn }) => turn && turn !== claim.turnId);
  if (other) found = found.filter(({ at }) => at > other.at);
  return found.at(-1 - (claim.later ?? 0)) ?? found[0];
}

/**
 * Gives the host's row of this page's message its request, in place of a second
 * row (#577). The turn's own frames come next, so its answer is left open for
 * them, and always for its error. Nothing when no row can be that message.
 */
export function claimPrompt(rows: ChatMessage[], claim: MessageClaim, open: () => ChatMessage) {
  const turn = claimed(rows, claim);
  if (!turn) return undefined;
  const messages = [...rows];
  messages[turn.at] = { ...turn.prompt, ...claim.shown, requestId: claim.requestId };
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
