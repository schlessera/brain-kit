import {
  SCHEDULE_ERROR_SCHEMA,
  SCHEDULE_TOOL_CONTRACTS,
  type ScheduleToolCall,
  type ScheduleToolErrorCode,
  type ScheduleToolName,
} from "../../tool-contracts/schedule.js";
import type { BackendBridge } from "../backend.js";

/** The contract's bound on a refusal's message. */
const MAX_MESSAGE = 1024;

function refusal(code: ScheduleToolErrorCode, message: string): { text: string; isError: true } {
  const text = message.length <= MAX_MESSAGE ? message : `${message.slice(0, MAX_MESSAGE - 3)}...`;
  return { isError: true, text: JSON.stringify({ ok: false, error: { code, message: text } }) };
}

/**
 * Validate a schedule tool's input and run it on the host (#916). Only the
 * tool and its parsed input cross: the host binds the creator, the device's
 * time zone, the execution policy and the operator's decision. Input that does
 * not parse, an extra key such as `approvalId` or `actor` included, refuses
 * `invalid_request` before the host sees it. A host answer that is not the
 * tool's own result reaches no model: it refuses `server_unavailable`.
 *
 * @experimental Backend toolkit; may change before 1.0.
 */
export async function handleScheduleTool(
  name: ScheduleToolName,
  input: unknown,
  bridge: Pick<BackendBridge, "schedules">,
): Promise<{ text: string; isError: boolean }> {
  const contract = SCHEDULE_TOOL_CONTRACTS.find((candidate) => candidate.name === name)!;
  const parsed = contract.input.safeParse(input);
  if (!parsed.success)
    return refusal(
      "invalid_request",
      parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
        .join("; "),
    );
  if (!bridge.schedules)
    return refusal(
      "unsupported_capability",
      "Scheduled tasks are not available in this conversation.",
    );
  let answer: unknown;
  try {
    answer = await bridge.schedules({ tool: name, input: parsed.data } as ScheduleToolCall);
  } catch (error) {
    return refusal(
      "server_unavailable",
      error instanceof Error ? error.message : `${name} failed; retry with the same key.`,
    );
  }
  const refused = SCHEDULE_ERROR_SCHEMA.safeParse(answer);
  if (refused.success) return { isError: true, text: JSON.stringify(refused.data) };
  const result = contract.payload.safeParse(answer);
  if (!result.success)
    return refusal(
      "server_unavailable",
      `The host's answer to ${name} was not readable; retry with the same key.`,
    );
  return { isError: false, text: JSON.stringify(result.data) };
}
