import type { z } from "zod";
import type { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { handleScheduleTool, type BackendBridge } from "@schlessera/brain-ui-sdk/server";
import { SCHEDULE_TOOL_CONTRACTS } from "@schlessera/brain-ui-sdk/tool-contracts";

/**
 * The schedule tools (#916), forwarded to the host, which takes the creator
 * and time zone from the turn, asks the operator on its own card and answers
 * from the one schedule store. Registered as full strict objects (the SDK's
 * raw-shape helper strips extra keys, and an `approvalId` or `actor` must
 * refuse), all three in the contract's fixed order. A missing host handler or
 * grant surface is an executable refusal, never a schema removal.
 */
export function registerScheduleTools(
  server: ReturnType<typeof createSdkMcpServer>["instance"],
  bridge: Pick<BackendBridge, "schedules">,
  observe?: (name: string, description: string, schema: z.ZodObject) => void,
) {
  for (const contract of SCHEDULE_TOOL_CONTRACTS) {
    // One definition feeds both the observed roster and the registration.
    const definition = {
      description: contract.description,
      inputSchema: contract.input as z.ZodObject,
      _meta: { "anthropic/alwaysLoad": true },
    };
    observe?.(contract.name, definition.description, definition.inputSchema);
    server.registerTool(contract.name, definition, async (input: unknown) => {
      const result = await handleScheduleTool(contract.name, input, bridge);
      return {
        ...(result.isError ? { isError: true } : {}),
        content: [{ type: "text" as const, text: result.text }],
      };
    });
  }
}
