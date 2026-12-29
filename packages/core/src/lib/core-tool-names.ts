import { APIFY_OPERATIONS, APIFY_TOOL_NAMES } from "@schlessera/brain-apify/internal/catalog";
import { COMPUTE_TOOL_NAMES } from "./compute-schemas.js";

/** Every tool name `brain mcp` registers before any module's. */
const CORE_TOOL_NAMES: readonly string[] = [
  "brain_search",
  "brain_context",
  "brain_read",
  "brain_list",
  "brain_graph",
  "brain_read_many",
  "brain_add",
  "brain_update",
  "brain_archive",
  ...COMPUTE_TOOL_NAMES,
  ...APIFY_OPERATIONS.map((operation) => APIFY_TOOL_NAMES[operation]),
];

/** The registered names a module's tools are checked against; a null owner is core. */
export const coreToolOwners = (): Map<string, string | null> =>
  new Map(CORE_TOOL_NAMES.map((name) => [name, null]));
