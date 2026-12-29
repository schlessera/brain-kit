import {
  SESSION_EXPORT_FETCH_CONTRACT,
  SESSION_EXPORT_FETCH_TOOL_NAME,
  SESSION_EXPORT_CONTRACT,
  type SESSION_EXPORT_TOOL_NAME,
} from "../../tool-contracts/session-export.js";
import type { BackendBridge } from "../backend.js";
import type { TurnTempAccess } from "../turn-temp-access.js";

const bounded = (text: string): string => (text.length <= 500 ? text : `${text.slice(0, 497)}...`);

/**
 * `session_export` and `session_export_fetch` (#2778): validate the input and
 * hand it to the host, which binds the session, prepares or copies the file
 * and answers. A named refusal is an answer, not a tool error, so the model
 * and the card read the same outcome. The answer is parsed by the tool's own
 * payload schema, so only its fields reach the model.
 *
 * @experimental Backend toolkit; may change before 1.0.
 */
export async function handleSessionExport(
  name: typeof SESSION_EXPORT_TOOL_NAME | typeof SESSION_EXPORT_FETCH_TOOL_NAME,
  input: unknown,
  bridge: Pick<BackendBridge, "exportSession" | "fetchSessionExport">,
  turnTemp: TurnTempAccess | undefined,
): Promise<{ text: string; isError: boolean }> {
  const failed = (text: string) => ({ isError: true, text: bounded(text) });
  const contract =
    name === SESSION_EXPORT_FETCH_TOOL_NAME
      ? SESSION_EXPORT_FETCH_CONTRACT
      : SESSION_EXPORT_CONTRACT;
  const parsed = contract.input.safeParse(input);
  if (!parsed.success)
    return failed(
      `${name} refused its input: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
        .join("; ")}`,
    );
  if (!bridge.exportSession || !bridge.fetchSessionExport)
    return failed(
      `Session exports are not available in this conversation, so ${name} cannot be used.`,
    );
  try {
    const answer =
      "exportId" in parsed.data
        ? await bridge.fetchSessionExport(parsed.data.exportId, turnTemp)
        : await bridge.exportSession();
    return { isError: false, text: JSON.stringify(contract.payload.parse(answer)) };
  } catch (error) {
    return failed(error instanceof Error ? error.message : `${name} failed.`);
  }
}
