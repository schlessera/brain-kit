import type { ToolRendererRegistry } from "@schlessera/brain-ui-sdk/client";
import { defaultToolRendererRegistry } from "@schlessera/brain-ui-sdk/internal/client";
import { brainUiToolPack } from "./brain-ui-tools.js";
import { apifyToolPack } from "./apify-tools.js";
import { githubToolPack } from "./github-tools.js";
import { gmailToolPack } from "./gmail-tools.js";
import { calendarToolPack } from "./calendar-tools.js";

/** Register the heavy external-service and rich-block renderer packs. */
export function registerHeavyRenderers(
  registry: ToolRendererRegistry = defaultToolRendererRegistry,
): void {
  registry.register(brainUiToolPack);
  registry.register(apifyToolPack);
  registry.register(githubToolPack);
  registry.register(gmailToolPack);
  registry.register(calendarToolPack);
}
