import { BRIDGE_MCP_PREFIX } from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  BRAIN_APPLICATION_TOOLS,
  type BrainApplicationOperation,
} from "@schlessera/brain-ui-sdk/server";

/** The project's own brain MCP server, which had these tools before the host did. */
const LEGACY_MCP_PREFIX = "mcp__brain__";

/** Claude Code's own writers, which grant the same operation as the host's. */
const NATIVE_WRITERS: Partial<Record<BrainApplicationOperation, string>> = {
  write: "Write",
  edit: "Edit",
};

/** Every application operation and the names Claude knows it by (#2491). */
const APPLICATION_TOOLS = (
  Object.entries(BRAIN_APPLICATION_TOOLS) as [BrainApplicationOperation, string][]
).map(([operation, name]) => ({
  operation,
  hosted: `${BRIDGE_MCP_PREFIX}${name}`,
  // The brain MCP server names its writers `brain_*`; it never had the file tools.
  legacy: name.startsWith("brain_") ? `${LEGACY_MCP_PREFIX}${name}` : undefined,
  native: NATIVE_WRITERS[operation],
}));

/** The names Claude sees the host's application tools under, in the table's order. */
export const HOSTED_APPLICATION_TOOL_NAMES: readonly string[] = APPLICATION_TOOLS.map(
  (tool) => tool.hosted,
);

/** The project MCP server's writers, which a hosted turn turns off. */
export const LEGACY_APPLICATION_TOOL_NAMES: readonly string[] = APPLICATION_TOOLS.flatMap(
  (tool) => tool.legacy ?? [],
);

const HOSTED_NAME = new Map(
  APPLICATION_TOOLS.flatMap((tool) =>
    [tool.legacy, tool.native].flatMap((name) => (name ? [[name, tool.hosted] as const] : [])),
  ),
);

/** The host's tool behind an older name; any other name is unchanged. */
export const hostedApplicationToolName = (name: string): string => HOSTED_NAME.get(name) ?? name;

/** The allowlist names that grant an application operation under Claude. */
export function applicationGrantNames(operation: BrainApplicationOperation): readonly string[] {
  return APPLICATION_TOOLS.filter((tool) => tool.operation === operation).flatMap((tool) =>
    [tool.hosted, tool.legacy, tool.native].flatMap((name) => name ?? []),
  );
}
