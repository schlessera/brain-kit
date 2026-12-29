import type { z } from "zod";
import type { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import {
  SESSION_EXPORT_TOOL_CONTRACTS,
  handleSessionExport,
  type BackendBridge,
  type TurnTempAccess,
} from "@schlessera/brain-ui-sdk/server";

export interface SessionExportHandlers {
  bridge: Pick<BackendBridge, "exportSession" | "fetchSessionExport">;
  /** The running worker's turn temp, where a fetched copy goes. */
  turnTemp: TurnTempAccess;
}

/**
 * The session export tools (#2778), forwarded to the host, which binds the
 * session. Registered as full strict objects, so a call that names a session
 * is refused instead of having the name dropped, and always loaded (D44). A
 * host without exports is an executable refusal, never a schema removal.
 */
export function registerSessionExportTools(
  server: ReturnType<typeof createSdkMcpServer>["instance"],
  { bridge, turnTemp }: SessionExportHandlers,
  observe?: (name: string, description: string, schema: z.ZodObject) => void,
) {
  for (const contract of SESSION_EXPORT_TOOL_CONTRACTS) {
    const definition = {
      description: contract.description,
      inputSchema: contract.input as z.ZodObject,
      _meta: { "anthropic/alwaysLoad": true },
    };
    observe?.(contract.name, definition.description, definition.inputSchema);
    server.registerTool(contract.name, definition, async (input: unknown) => {
      const { text, isError } = await handleSessionExport(contract.name, input, bridge, turnTemp);
      return { ...(isError ? { isError } : {}), content: [{ type: "text" as const, text }] };
    });
  }
}
