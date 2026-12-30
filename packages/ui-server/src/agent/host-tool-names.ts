/**
 * How the host reads a backend's tool names (#1371). Every backend declares
 * the prefix its bridge tools carry (`AgentBackend.bridgeToolPrefix`); host
 * code that classifies a call by name (ingestion taint, Google retention and
 * withholding, write attribution, roadblocks) knows the two spellings first
 * party transcripts already hold: the bare name, and `mcp__brain-ui__` before
 * it. A name under any other declared prefix is translated to the bare one
 * where it enters the host, so no classifier learns a third spelling.
 *
 * Only what the host reads is translated. The client, the stored grants, the
 * approval cards and the provider's own history keep the backend's spelling.
 */
import { BRIDGE_MCP_PREFIX, bridgeToolNameFor } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";

/**
 * `name` as host classifiers know it. Undefined is a caller whose names are
 * already in host spelling; null is a backend without bridge tools, whose
 * names stand for themselves and are still classified by spelling.
 */
export function hostToolName(name: string, prefix: string | null | undefined): string {
  if (!prefix || prefix === BRIDGE_MCP_PREFIX) return name;
  return bridgeToolNameFor(name, prefix) ?? name;
}

/** `frame` with its tool name as host classifiers know it; the same object when nothing changes. */
export function hostToolFrame<F extends { type: string }>(
  frame: F,
  prefix: string | null | undefined,
): F {
  if (!("toolName" in frame) || typeof frame.toolName !== "string") return frame;
  const toolName = hostToolName(frame.toolName, prefix);
  return toolName === frame.toolName ? frame : { ...frame, toolName };
}

/** `messages` with each call's name as host classifiers know it; the same array when no name can change. */
export function hostToolHistory(
  messages: SessionHistoryMessage[],
  prefix: string | null | undefined,
): SessionHistoryMessage[] {
  if (!prefix || prefix === BRIDGE_MCP_PREFIX) return messages;
  return messages.map((message) =>
    message.toolCalls?.length
      ? {
          ...message,
          toolCalls: message.toolCalls.map((call) => ({
            ...call,
            name: hostToolName(call.name, prefix),
          })),
        }
      : message,
  );
}
