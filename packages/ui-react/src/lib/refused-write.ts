import { closingReply } from "../stores/chat-slices/turn-reply.js";
import type { ChatMessage, ToolCall } from "../stores/chat-store.js";

/** The host's own rule for a read-only failure (`workspaceWriteRefusal`, `packages/host-runtime/src/server/workspace-refusal.ts`). */
const READ_ONLY = /\bEROFS\b|read[- ]only/iu;

/**
 * The first tool of the latest turn that failed because something was
 * read-only (#4296), so one notice stands for the whole turn. What the tool
 * tried to change is not known, and neither is the turn's access: a tool can
 * print any sentence, the host's own guidance included, so its output never
 * proves what the turn was allowed (`ReadOnlyOffer` asks for that proof).
 */
export function latestRefusedWrite(messages: readonly ChatMessage[]): ToolCall | undefined {
  let found: ToolCall | undefined;
  let turn: string | undefined;
  // A question sent since has no answer yet: the notice goes with its turn.
  const last = closingReply(messages);
  if (!last) return undefined;
  for (let i = messages.lastIndexOf(last); i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "assistant") break;
    const id = message.turnId ?? message.streamTurnId;
    // Another turn's request can stand in a row of its own between these.
    if (message.turnShell && turn !== undefined && id !== turn) continue;
    if (turn !== undefined && id !== turn) break;
    turn ??= id;
    found =
      message.toolCalls.find(
        (tool) => tool.isError && tool.output !== undefined && READ_ONLY.test(tool.output),
      ) ?? found;
    if (id === undefined) break;
  }
  return found;
}
