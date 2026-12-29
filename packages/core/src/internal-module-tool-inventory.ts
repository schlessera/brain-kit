/**
 * The active modules' MCP tool definitions, for the hosted Claude bridge's
 * inventory check (#4381). It loads the brain's configuration and module code,
 * so it runs only inside a turn's sandbox, never in the host. First-party and
 * lockstep like ./internal: no compatibility guarantee
 * (docs/decisions/public-export-boundary.md).
 */
export { moduleToolInventory } from "./lib/module-tool-inventory.js";
