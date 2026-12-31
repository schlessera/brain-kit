import { CALENDAR_TOOL_NAMES } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { ChatMessage } from "../stores/chat-state.js";
import { bridgeToolOf } from "./tool-names.js";

/**
 * The Gmail write tools that spend or grant a chat allowance: the ones a
 * standing choice covers, `modify` and `draft` (`GMAIL_TOOL_NAMES`,
 * `packages/common/src/google/catalog.ts`). Trash and send
 * have none. Restated, as the limit is, because this
 * package does not depend on common; a unit test holds them to the source.
 */
export const GOOGLE_ALLOWANCE_WRITE_TOOLS: readonly string[] = [
  "brain_google_gmail_modify",
  "brain_google_gmail_draft",
];

/**
 * How many of those calls in a chat's transcript have their result: the
 * signal that an allowance may have been spent or granted. A call's result is
 * its `output` (`setToolResult`); `status: "complete"` alone also marks a call
 * whose input only finished streaming. The name may carry an MCP prefix.
 */
export function completedAllowanceWrites(messages: readonly ChatMessage[] | undefined): number {
  return completedWrites(messages, GOOGLE_ALLOWANCE_WRITE_TOOLS);
}

// The journal also tracks a trash's undo (#6003) and Calendar receipts. These never spend a Gmail allowance.
const journalWrites = [
  ...GOOGLE_ALLOWANCE_WRITE_TOOLS,
  "brain_google_gmail_trash",
  CALENDAR_TOOL_NAMES.event,
  CALENDAR_TOOL_NAMES.respond,
];

/** A Calendar card has its own id, separate from the call. Nested results
 * have no flat row, and some backends only report the parent or turn ending.
 * For a turn with a Calendar card, use those signals to ask the host for
 * outcomes. Neither a result frame nor an approval proves a write ran. */
export function googleJournalTrigger(messages: readonly ChatMessage[] | undefined): number {
  let count = completedWrites(messages, journalWrites);
  const turns = new Set<string>();
  for (const message of messages ?? []) {
    const turn = message.turnId ?? message.streamTurnId;
    if (turn && message.toolCalls.some(calendarCard)) turns.add(turn);
  }
  for (const message of messages ?? []) {
    if (message.role !== "assistant") continue;
    const turn = message.turnId ?? message.streamTurnId;
    if (!(turn ? turns.has(turn) : message.toolCalls.some(calendarCard))) continue;
    count += message.nestedResults ?? 0;
    if (!message.isStreaming) count++;
    for (const tool of message.toolCalls)
      if (tool.output !== undefined && (tool.name === "Agent" || tool.name === "subagent")) count++;
  }
  return count;
}

function calendarCard(tool: ChatMessage["toolCalls"][number]) {
  if (tool.approvalKind !== "google") return false;
  const name = bridgeToolOf(tool);
  return name === CALENDAR_TOOL_NAMES.event || name === CALENDAR_TOOL_NAMES.respond;
}

function completedWrites(
  messages: readonly ChatMessage[] | undefined,
  names: readonly string[],
): number {
  let count = 0;
  for (const message of messages ?? []) {
    for (const tool of message.toolCalls) {
      const name = bridgeToolOf(tool);
      if (tool.output !== undefined && name !== null && names.includes(name)) count++;
    }
  }
  return count;
}
