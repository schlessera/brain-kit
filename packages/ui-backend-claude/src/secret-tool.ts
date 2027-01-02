import type { z } from "zod";
import type { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { handleRequestSecret, type BackendBridge } from "@schlessera/brain-ui-sdk/server";
import { REQUEST_SECRET_CONTRACT } from "@schlessera/brain-ui-sdk/tool-contracts";

/**
 * The secret capture card (#5703), forwarded to the host, which shows the
 * masked card, stores what the owner enters and composes the result: the name
 * and whether it was stored, never the value. Registered as a full strict
 * object (the SDK's raw-shape helper strips extra keys) and always loaded
 * (D44). A missing host handler, store or client is an executable refusal,
 * never a schema removal, so a new session's roster stays fixed whatever the
 * host holds.
 */
export function registerSecretTool(
  server: ReturnType<typeof createSdkMcpServer>["instance"],
  bridge: Pick<BackendBridge, "requestSecret">,
  observe?: (name: string, description: string, schema: z.ZodObject) => void,
) {
  const contract = REQUEST_SECRET_CONTRACT;
  // One definition feeds both the observed roster and the registration.
  const definition = {
    description: contract.description,
    inputSchema: contract.input as z.ZodObject,
    _meta: { "anthropic/alwaysLoad": true },
  };
  observe?.(contract.name, definition.description, definition.inputSchema);
  server.registerTool(contract.name, definition, async (input: unknown) => {
    const result = await handleRequestSecret(input, bridge);
    return {
      ...(result.isError ? { isError: true } : {}),
      content: [{ type: "text" as const, text: result.text }],
    };
  });
}
