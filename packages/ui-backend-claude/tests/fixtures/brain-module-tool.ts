/** Config-selected module tools in the fictional example world; `passage` lists every schema form a module may use. */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
export function installIthacaModuleTool(brain: string, { writes = false, broken = false } = {}): void {
  const dir = join(brain, "modules/ithaca");
  mkdirSync(dir, { recursive: true });
  const core = JSON.stringify(resolve("packages/core/src/index.ts"));
  const zod = JSON.stringify(Bun.resolveSync("zod", import.meta.dir));
  writeFileSync(join(dir, "module.ts"), `import { defineModule } from ${core}; import { z } from ${zod};
const leg = z.strictObject({ harbour: z.string().min(1), get next() { return leg.optional(); } });
export default defineModule({ name: "ithaca", configSchema: z.object({}), setup: () => ({ tools: {
  route: async () => ({ description: "Check the route to Ithaca.", inputSchema: z.strictObject({}),
    outputSchema: z.strictObject({ route: z.string() }), annotations: { readOnlyHint: true, openWorldHint: false },
    async run() { return { route: "Odysseus sails to Ithaca." }; } }),
  passage: async () => ({ title: "Plan a passage", description: "Plan a passage home.\\nOne leg per harbour.",
    inputSchema: z.strictObject({
      crew: z.enum(["Odysseus", "Eurylochus"]).describe("Who steers."),
      days: z.number().int().min(1).max(10).default(3),
      legs: z.array(leg).optional(),
    }),
    outputSchema: z.${broken ? "looseObject" : "strictObject"}({ steers: z.string(), days: z.number(), note: z.string().nullable() }),
    annotations: { readOnlyHint: ${!writes}, ${writes ? "destructiveHint: false, idempotentHint: true, " : ""}openWorldHint: false },
    async run(input) { return { steers: input.crew, days: input.days, note: null }; } }),
} }) });`);
  rmSync(join(brain, "brain.config.ts"), { force: true });
  writeFileSync(join(brain, "brain.config.json"), JSON.stringify({ modules: { "./modules/ithaca": {} } }));
}
