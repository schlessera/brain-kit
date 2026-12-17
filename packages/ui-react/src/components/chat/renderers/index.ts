// Build-time registration of tool-renderer packs. A contributor adds one
// import line + registerToolRenderers call here (React.lazy for heavy packs).
// Runtime plugin loading into the compiled PWA is deliberately not supported.

import { type ToolRendererRegistry } from "@schlessera/brain-ui-sdk/client";
import { defaultToolRendererRegistry } from "@schlessera/brain-ui-sdk/internal/client";
import { GENERIC_RENDERER, registerCoreRenderers } from "./core.js";
import { registerHeavyRenderers } from "./heavy.js";

/**
 * Register all built-in packs synchronously (idempotent).
 *
 * Idempotence belongs to the REGISTRY, which dedupes by pack identity, not to
 * a module-level `registered` latch here: a latch survives
 * `resetToolRenderers()`, so the first reset anywhere — one story, one test —
 * permanently un-registered the builtins for everything that ran after it.
 */
export function registerBuiltinRenderers(
  registry: ToolRendererRegistry = defaultToolRendererRegistry,
): void {
  registerHeavyRenderers(registry);
  registerCoreRenderers(registry);
}

export { GENERIC_RENDERER };
