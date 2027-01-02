/**
 * The two backends' own schedule tool registrations, called the way their
 * runtimes call them: Claude's through an MCP client on its in-process server,
 * pi's through the registered tool's executor. Both answer as
 * `{ isError, body }`. The activity and inbox tools a bridge carries can be
 * called the same way.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";

import { createBrainUiMcpServer } from "../../../ui-backend-claude/src/ask-user-tool.js";
import { createPiBridgeTools } from "../../../ui-backend-pi/src/bridge-tools.js";

export interface ScheduleToolAnswer {
  isError: boolean;
  body: any;
}
export type ScheduleToolCaller = (
  bridge: BackendBridge,
  name: string,
  input: unknown,
) => Promise<ScheduleToolAnswer>;

export const SCHEDULE_TOOL_CALLERS: Readonly<Record<"claude" | "pi", ScheduleToolCaller>> = {
  async claude(bridge, name, input) {
    const server = createBrainUiMcpServer({
      schedules: bridge,
      inbox: bridge,
      queryActivity: bridge.queryActivity,
      capabilities: ["schedules"],
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "schedule-tools", version: "1" });
    await (
      server as unknown as { instance: { connect(transport: unknown): Promise<void> } }
    ).instance.connect(serverSide);
    await client.connect(clientSide);
    try {
      const result = (await client.callTool({
        name,
        arguments: input as Record<string, unknown>,
      })) as { content: { text: string }[]; isError?: boolean };
      return parsed(result.isError === true, result.content[0]!.text);
    } finally {
      await client.close();
    }
  },
  async pi(bridge, name, input) {
    const tool = createPiBridgeTools({
      brainPath: "/tmp/odysseus",
      turn: { bridge } as never,
      capabilities: { schedules: true, activity: true, inbox: true },
    }).find((candidate) => candidate.name === name)!;
    try {
      const result = await tool.execute(
        "call-ithaca",
        input as never,
        undefined,
        undefined,
        {} as never,
      );
      return parsed(false, (result.content[0] as { text: string }).text);
    } catch (error) {
      return parsed(true, (error as Error).message);
    }
  },
};

function parsed(isError: boolean, text: string): ScheduleToolAnswer {
  try {
    return { isError, body: JSON.parse(text) };
  } catch {
    // A runtime's own refusal, such as its schema check, is plain text.
    return { isError, body: text };
  }
}
