/** The active modules' MCP tool rows, read inside the turn's sandbox (#4381). */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { inheritedEnv } from "./config/env.js";

/**
 * The `tools/list` rows of `names`, asked of the project's own `brain mcp`
 * server: the entry the bridge stands in for, so each row is the one the
 * runtime would have received. It throws rather than return some without the rest.
 */
export async function moduleToolRows(names: readonly string[]): Promise<unknown[]> {
  const client = new Client({ name: "brain-bridge-inventory", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["node_modules/.bin/brain", "mcp"],
      env: inheritedEnv(),
      stderr: "inherit",
    }),
  );
  try {
    // The rows as received: the SDK's own result schema would rebuild each one.
    const { tools } = await client.request(
      { method: "tools/list" },
      z.object({ tools: z.array(z.custom<{ name: string }>()) }),
    );
    const rows = tools.filter((tool) => names.includes(tool.name));
    if (rows.length !== names.length)
      throw new Error(`brain mcp lists ${rows.length} of ${names.length} module tools`);
    return rows;
  } finally {
    await client.close();
  }
}
