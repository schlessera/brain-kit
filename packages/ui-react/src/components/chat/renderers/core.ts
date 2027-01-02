import type { ToolRendererRegistry } from "@schlessera/brain-ui-sdk/client";
import { defaultToolRendererRegistry } from "@schlessera/brain-ui-sdk/internal/client";
import { claudeToolPack } from "./claude-tools.js";
import { piToolPack } from "./pi-tools.js";
import { referenceToolPack } from "./reference-tools.js";
import { fallbackRenderer, genericToolPack, GENERIC_RENDERER } from "./generic.js";

/**
 * Register the core (non-external-service) renderer packs synchronously.
 * Covers Claude, Pi, and generic tools without pulling in Gmail, Calendar,
 * GitHub, Apify, BlockCard, or `tldts`.
 */
export function registerCoreRenderers(
  registry: ToolRendererRegistry = defaultToolRendererRegistry,
): void {
  registry.register(claudeToolPack);
  registry.register(piToolPack);
  registry.register(referenceToolPack);
  registry.register(genericToolPack);
}

export { fallbackRenderer, GENERIC_RENDERER };
