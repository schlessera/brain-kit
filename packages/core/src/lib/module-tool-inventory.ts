import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { initContext } from "./context.js";
import { coreToolOwners } from "./core-tool-names.js";
import { registerModuleTools } from "./module-mcp-tools.js";

/**
 * The `tools/list` rows `brain mcp` would report for the active modules' tools
 * of the brain in the working directory (#4381). It registers them with the
 * same function on the same SDK server and asks that server, so the rows are
 * byte-identical, but it opens no database and registers no core tool. It
 * throws rather than return some modules' tools without another's.
 */
export async function moduleToolInventory(): Promise<unknown[]> {
  const brain = await initContext();
  const server = new McpServer({ name: "brain", version: "0" });
  const owners = coreToolOwners(),
    core = owners.size;
  const warnings = await registerModuleTools(
    server,
    brain.modules,
    brain.root,
    brain.taxonomy,
    owners,
  );
  if (warnings.length > 0) throw new Error(warnings.join("; "));
  if (owners.size === core) return [];
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const answer = new Promise<JSONRPCMessage>((resolve) => {
    client.onmessage = resolve;
  });
  await server.connect(transport);
  try {
    await client.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const message = await answer;
    const tools = "result" in message ? message.result.tools : undefined;
    if (!Array.isArray(tools)) throw new Error("The module tools could not be listed.");
    return tools;
  } finally {
    await server.close();
  }
}
