/** A brain's module MCP tools as the hosted bridge lists them (#4381). Definitions are data here: no module code runs on the host. */
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/** The `tools/list` row `brain mcp` reports for one module tool. */
export interface ModuleToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
}

/**
 * What a new session's bridge may list. `module-tools` and `module-writes` name
 * why a brain with module tools keeps its stdio entry: no complete inventory,
 * or a tool that writes, which the read-only forwarder cannot serve.
 * `otherServers` marks a brain whose project can start another MCP server.
 * Its tools can arrive after the first request, and with tool search on the
 * runtime then adds an always-loaded one without a search and moves every
 * loaded one on each later turn, so the session keeps search off (#4415).
 */
export type BrainBridgeInventory =
  | "core-only"
  | "module-tools"
  | "module-writes"
  | "unavailable"
  | {
      readonly moduleTools?: readonly ModuleToolDefinition[];
      readonly otherServers?: true;
    };

/** Core's rule for a composed name (`packages/core/src/lib/module-tool-names.ts`). */
const MODULE_TOOL_NAME = /^(?!brain_)[a-z][a-z0-9-]{0,30}_[a-z][a-z0-9_]{0,31}$/;
const jsonObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** One listed row, or undefined for anything the bridge could not list unchanged. */
function definition(value: unknown): ModuleToolDefinition | undefined {
  if (!jsonObject(value)) return undefined;
  const { name, title, description, inputSchema, outputSchema, annotations } = value;
  if (
    typeof name !== "string" ||
    !MODULE_TOOL_NAME.test(name) ||
    (title !== undefined && typeof title !== "string") ||
    typeof description !== "string" ||
    !description.trim() ||
    !jsonObject(inputSchema) ||
    inputSchema.type !== "object" ||
    !jsonObject(outputSchema) ||
    outputSchema.type !== "object" ||
    !jsonObject(annotations)
  )
    return undefined;
  return {
    name,
    ...(title === undefined ? {} : { title }),
    description,
    inputSchema,
    outputSchema,
    annotations,
  };
}

/** The complete definitions, or undefined when a row is unusable or repeated. */
export function moduleToolDefinitions(value: unknown): ModuleToolDefinition[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const rows = value.map(definition);
  if (!rows.every((row) => row !== undefined)) return undefined;
  return new Set(rows.map((row) => row.name)).size === rows.length ? rows : undefined;
}

/** The inventory for a brain whose active modules declare `names`, from the helper's rows. */
export function moduleToolInventory(
  names: readonly string[],
  value: unknown,
): BrainBridgeInventory {
  const moduleTools = moduleToolDefinitions(value);
  if (
    !moduleTools ||
    moduleTools.length !== names.length ||
    !moduleTools.every((tool, index) => tool.name === names[index])
  )
    return "module-tools";
  return moduleTools.every((tool) => tool.annotations.readOnlyHint === true)
    ? { moduleTools }
    : "module-writes";
}

/**
 * A schema that lists as `json` and accepts every argument: the brain's own
 * server validates the call and names the field, as it does over stdio.
 */
export function listedSchema(json: Record<string, unknown>): z.ZodObject {
  const schema = z.looseObject({});
  schema._zod.toJSONSchema = () => structuredClone(json);
  return schema;
}
