/** Lazy entrypoint for `session-resources.ts` so managed workers do not eagerly load `permission-gate.ts` (#6300). */
export { createPermissionGate } from "./permission-gate.js";
