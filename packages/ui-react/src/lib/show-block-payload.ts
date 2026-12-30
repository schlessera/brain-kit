import type { ToolCallView } from "@schlessera/brain-ui-sdk/client";
import {
  SHOW_BLOCK_PAYLOAD_SCHEMA,
  type ShowBlockPayload,
} from "@schlessera/brain-ui-sdk/tool-contracts";

/**
 * Parse a `show_block` tool output against `SHOW_BLOCK_PAYLOAD_SCHEMA` without
 * importing `SHOW_BLOCK_CONTRACT` (which carries the full LLM prompt
 * description and input schema).
 */
export function parseShowBlockPayload(output: string | undefined): ShowBlockPayload | null {
  if (typeof output !== "string" || output.trim() === "") return null;
  let json: unknown;
  try {
    json = JSON.parse(output);
  } catch {
    return null;
  }
  const parsed = SHOW_BLOCK_PAYLOAD_SCHEMA.safeParse(json);
  return parsed.success ? parsed.data : null;
}

interface Entry {
  output: string | undefined;
  payload: ShowBlockPayload | null;
}

const cache = new WeakMap<ToolCallView, Entry>();

/** Cached `parseShowBlockPayload` keyed by tool-call object identity and output string. */
export function cachedShowBlockPayload(tool: ToolCallView): ShowBlockPayload | null {
  const hit = cache.get(tool);
  if (hit && hit.output === tool.output) return hit.payload;
  const payload = parseShowBlockPayload(tool.output);
  cache.set(tool, { output: tool.output, payload });
  return payload;
}
