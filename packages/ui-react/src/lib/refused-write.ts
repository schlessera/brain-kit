import type { ChatMessage, ToolCall } from "../stores/chat-store.js";

/** The host's own rule for a read-only failure (`workspaceWriteRefusal`, `packages/host-runtime/src/server/workspace-refusal.ts`). */
const READ_ONLY = /\bEROFS\b|read[- ]only/iu;

/**
 * What the host adds to a failed result of a turn that started with
 * repositories read only (`WORKSPACES_WRITE_REFUSAL`, `packages/common/src/worker-areas.ts`).
 * A chat's history keeps it, so it outlives this page.
 */
export const HOST_SAYS_READ_ONLY =
  "If this write was under workspaces/, the checkout is read-only in this turn: switch on code changes for this session (applies from the next message) or use a managed worktree.";

/** Whether the host's own words on this failure say that its turn could only read repositories. */
export function saysReadOnlyTurn(tool: ToolCall): boolean {
  return tool.isError === true && (tool.output?.includes(HOST_SAYS_READ_ONLY) ?? false);
}

/**
 * The first tool of the latest turn that failed because something was
 * read-only (#4296), so one notice stands for the whole turn. What the tool
 * tried to change is not known.
 */
export function latestRefusedWrite(messages: readonly ChatMessage[]): ToolCall | undefined {
  let found: ToolCall | undefined;
  let turn: string | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "assistant") {
      // A question sent since has no answer yet: the notice goes with its turn.
      break;
    }
    const id = message.turnId ?? message.streamTurnId;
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
