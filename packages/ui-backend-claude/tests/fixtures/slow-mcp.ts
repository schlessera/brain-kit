/**
 * A second project MCP server (#4415). It answers `initialize` once `ready`
 * exists and records in `listed` that the runtime has its tool list: one
 * always-loaded tool and one ordinary tool.
 */
import { appendFileSync, existsSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const [ready, listed] = process.argv.slice(2) as [string, string];
const server = new McpServer(
  { name: "harbor", version: "1.0.0" },
  { capabilities: { tools: {} } },
);
const inputSchema = { type: "object" as const, properties: {} };
server.server.setRequestHandler(ListToolsRequestSchema, () => {
  setTimeout(() => appendFileSync(listed, "listed\n"), 0);
  return {
    tools: [
      {
        name: "harbor_log",
        description: "Lists the ships in Ithaca's harbour.",
        inputSchema,
        _meta: { "anthropic/alwaysLoad": true },
      },
      { name: "harbor_tide", description: "Reads the tide at Ithaca.", inputSchema },
    ],
  };
});
while (!existsSync(ready)) await Bun.sleep(10);
await server.connect(new StdioServerTransport());
