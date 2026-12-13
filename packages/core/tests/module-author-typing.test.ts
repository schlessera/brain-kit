/**
 * The module contract from the AUTHOR's seat (G7, closing RC5).
 *
 * `ModuleManifest<C>` validates the user's config block to `C`, and for years
 * `CommandContext.config` / `HygieneContext.config` threw that away as
 * `unknown`, so every module re-parsed or cast a value the loader had already
 * validated. This test pins the fix at the type level: a fixture module with a
 * real zod configSchema asserts — with no cast and no re-parse — that
 * `ctx.config` is the parsed type inside both a command's run() and a hygiene
 * check. If the generic is ever dropped again, `tsc --noEmit` fails here
 * (`unknown` is not assignable to the parsed type).
 *
 * The runtime half round-trips a config block through the real loader and the
 * command registry and auditor. The stdio client in module-mcp-tools.test.ts
 * covers the tool context.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { tempDirs } from "../../../tests/helpers/temp";
import { buildRegistry } from "../src/cli/registry";
import { auditWithModules } from "../src/lib/auditor";
import { initContext } from "../src/lib/context";
import { openDatabase } from "../src/lib/db";
import { defineModule, defineModuleTool } from "../src/index";
import type { CommandModule, HygieneContext, ModuleContribution, ToolContext } from "../src/index";
import type { AuditIssue } from "../src/lib/types";
import type { QueryCode } from "../src/queries/index";

/**
 * Compile-time identity assertion: passing a value forces the argument type to
 * be assignable to T. Pre-fix, `ctx.config` was `unknown`, which is assignable
 * to nothing — so every call below was a compile error.
 */
function expectType<T>(value: T): T {
  return value;
}

const configSchema = z
  .object({
    dir: z.string().default("fixtures"),
    limit: z.number().int().default(5),
  })
  .strict();

type FixtureConfig = z.infer<typeof configSchema>;

const fixtureTool = defineModuleTool({
  description: "Echo the fixture's parsed config and input.",
  inputSchema: z.strictObject({ message: z.string(), count: z.number().default(1) }),
  outputSchema: z.strictObject({ message: z.string(), count: z.number() }),
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(input, ctx: ToolContext<FixtureConfig>) {
    expectType<string>(input.message);
    expectType<number>(input.count);
    // These compile errors must remain errors: input is inferred, not any.
    // @ts-expect-error A strict input has no undeclared field.
    expectType<unknown>(input.missing);
    // @ts-expect-error message is a string.
    expectType<number>(input.message);
    expectType<FixtureConfig>(ctx.config);
    expectType<string>(ctx.config.dir);
    expectType<number>(ctx.config.limit);
    expectType<AbortSignal>(ctx.signal);
    return { message: input.message, count: input.count };
  },
});

const fixtureCommand: CommandModule<FixtureConfig> = {
  summary: "fixture",
  async run(_args, ctx) {
    // The point of G7: no cast, no re-parse — the generic delivers the type.
    expectType<FixtureConfig>(ctx.config);
    expectType<string>(ctx.config.dir);
    expectType<number>(ctx.config.limit);
    return 0;
  },
};

function fixtureHygiene(ctx: HygieneContext<FixtureConfig>): AuditIssue[] {
  expectType<FixtureConfig>(ctx.config);
  expectType<string>(ctx.config.dir);
  // The index is reached through root-bound query results, not a database.
  const found = ctx.queries.findIndexDocuments({ type: "opportunity", excludeStatus: "archived" });
  if (found.ok) expectType<{ path: string; updated: string | null }[]>(found.value);
  else expectType<QueryCode>(found.error.code);
  // @ts-expect-error the raw content-index handle was removed (#699)
  void ctx.db;
  // @ts-expect-error core binds the root: callers cannot pass brainPath
  void ctx.queries.listIndexDocuments({ brainPath: "/elsewhere" });
  return [];
}

// C is inferred from configSchema — no explicit type argument.
const manifest = defineModule({
  name: "fixture",
  configSchema,
  setup: (config) => {
    // setup() already had the type; the fix extends it to the contexts.
    expectType<FixtureConfig>(config);
    return {
      commands: { fixture: async () => fixtureCommand },
      tools: { echo: async () => fixtureTool },
      hygieneChecks: [
        fixtureHygiene,
        // Fully inferred: no annotation anywhere, ctx.config must still be
        // the parsed type. Pre-fix this line was the raw symptom —
        // "'unknown' is not assignable to parameter of type 'FixtureConfig'".
        (ctx) => {
          expectType<FixtureConfig>(ctx.config);
          return [];
        },
      ],
    };
  },
});

// A typed contribution still belongs in the heterogeneous loader's list.
expectType<(config: FixtureConfig) => ModuleContribution>(manifest.setup);

const tempDir = tempDirs();

async function loadFixture() {
  const root = tempDir("module-typing-");
  mkdirSync(join(root, "fixture"));
  writeFileSync(
    join(root, "brain.config.json"),
    JSON.stringify({ modules: { "./fixture": { dir: "notes" } } }),
  );
  writeFileSync(
    join(root, "fixture/module.ts"),
    `import { writeFileSync } from "node:fs";
import { join } from "node:path";
export default {
  name: "fixture",
  configSchema: {
    parse({ dir = "fixtures", limit = 5 }) { return { dir, limit }; },
  },
  setup: () => ({
    commands: {
      fixture: async () => ({
        summary: "Record the voyage settings",
        async run(_args, ctx) {
          writeFileSync(join(ctx.root, "voyage.json"), JSON.stringify(ctx.config));
          return 0;
        },
      }),
    },
    hygieneChecks: [({ config }) => [{
      category: "voyage", severity: "info", path: config.dir, message: "Limit " + config.limit,
    }]],
  }),
};`,
  );
  return initContext({ root });
}

describe("module author typing (G7)", () => {
  test("a registered command receives the user's directory and the schema default", async () => {
    const brain = await loadFixture();
    expect(brain.modules.map((mod) => mod.config)).toEqual([{ dir: "notes", limit: 5 }]);
    const registry = buildRegistry(brain);
    expect(registry.errors).toEqual([]);
    const command = registry.commands.get("fixture")!;
    expect(await command.run([], { brain, json: false })).toBe(0);
    expect(JSON.parse(readFileSync(join(brain.root, "voyage.json"), "utf8"))).toEqual({
      dir: "notes",
      limit: 5,
    });
  });

  test("the auditor passes the parsed config to the module's hygiene check", async () => {
    const brain = await loadFixture();
    const db = openDatabase(":memory:");
    try {
      const issues = await auditWithModules(db, brain, { now: new Date("2026-07-12T12:00:00Z") });
      expect(issues.filter((issue) => issue.category === "voyage")).toEqual([
        { category: "voyage", severity: "info", path: "notes", message: "Limit 5" },
      ]);
    } finally {
      db.close();
    }
  });
});
