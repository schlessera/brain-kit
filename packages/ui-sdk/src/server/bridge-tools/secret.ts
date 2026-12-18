import {
  REQUEST_SECRET_DEFAULT_PLACEMENT,
  REQUEST_SECRET_INPUT_SCHEMA,
  REQUEST_SECRET_TOOL_NAME,
  type RequestSecretPayload,
} from "../../tool-contracts/secret.js";
import type { BackendBridge } from "../backend.js";

/** Refusal messages stay bounded, whatever the input was. */
function bounded(text: string): string {
  return text.length <= 500 ? text : `${text.slice(0, 497)}...`;
}

/**
 * `request_secret` (#5703): validate the input and hand it to the host, which
 * shows the masked card, stores the value the owner enters and answers. The
 * text the model reads is rebuilt here from the host's answer's name and
 * outcome alone, so nothing else the host returned can reach the model. Input
 * that does not parse, a host without the handler and every host refusal are
 * tool errors.
 *
 * @experimental Backend toolkit; may change before 1.0.
 */
export async function handleRequestSecret(
  input: unknown,
  bridge: Pick<BackendBridge, "requestSecret">,
): Promise<{ text: string; isError: boolean }> {
  const parsed = REQUEST_SECRET_INPUT_SCHEMA.safeParse(input);
  if (!parsed.success)
    return {
      isError: true,
      text: bounded(
        `${REQUEST_SECRET_TOOL_NAME} refused its input: ${parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
          .join("; ")}`,
      ),
    };
  if (!bridge.requestSecret)
    return {
      isError: true,
      text: `Host secrets are not available in this conversation, so ${REQUEST_SECRET_TOOL_NAME} cannot be used.`,
    };
  let result: RequestSecretPayload;
  try {
    result = await bridge.requestSecret({
      name: parsed.data.name,
      purpose: parsed.data.purpose,
      origins: [...new Set(parsed.data.origins)],
      placement: parsed.data.placement ?? REQUEST_SECRET_DEFAULT_PLACEMENT,
    });
  } catch (error) {
    return {
      isError: true,
      text: bounded(error instanceof Error ? error.message : `${REQUEST_SECRET_TOOL_NAME} failed.`),
    };
  }
  const payload: RequestSecretPayload = result.stored
    ? { name: parsed.data.name, stored: true }
    : { name: parsed.data.name, stored: false, reason: "declined" };
  return { isError: false, text: JSON.stringify(payload) };
}
