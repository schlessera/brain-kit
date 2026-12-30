/**
 * First-party sharing: the keyterm builder the packed-package probe
 * (scripts/checks/check-ui-server-query-package.ts) runs, and the session catalog `WsHost` is wired with (#1053). Not a supported
 * API: no compatibility guarantee, and consumers must use the same lockstep
 * version. See docs/decisions/public-export-boundary.md.
 */
export { buildKeyterms } from "./voice/keyterm-builder.js";
export { createSessionCatalog, type SessionCatalog } from "./ws/session-catalog.js";
