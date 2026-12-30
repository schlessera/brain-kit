/**
 * The static definitions of the brain's MCP read tools, for a host that
 * registers them without starting a brain. A separate entry, so that a
 * consumer loads no database and no Bun-only module: it works under Node.
 *
 * @experimental May change before 1.0 (#6814).
 */
export { brainReadDefinitions, BRAIN_READ_DEFINITION_VERSION } from "./mcp-read-definitions.js";
