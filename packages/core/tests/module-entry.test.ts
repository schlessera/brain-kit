/**
 * `@schlessera/brain/module` (#1397): a module outside this repository can
 * write a document with only the supported entries. The fixture module
 * (tests/fixtures/third-party-module) imports nothing else, and runs through
 * the real loader and CLI as a path module.
 */
import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanup, makeTempBrain, runCli } from "./cli-harness";

const FIXTURE = join(import.meta.dir, "fixtures/third-party-module");
const SUPPORTED = new Set(["@schlessera/brain", "@schlessera/brain/module", "zod"]);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) cleanup(root);
});

function brainWithLogbook(config: unknown = {}): string {
  const root = makeTempBrain({ empty: true });
  roots.push(root);
  cpSync(FIXTURE, join(root, "modules/logbook"), { recursive: true });
  writeFileSync(
    join(root, "brain.config.json"),
    JSON.stringify(
      {
        exclude: { dirs: ["modules"] },
        modules: { "./modules/logbook": config },
      },
      null,
      2,
    ) + "\n",
  );
  return root;
}

test("the fixture module imports only supported entries", () => {
  const source = readFileSync(join(FIXTURE, "module.ts"), "utf8");
  // `import x from "..."`, `export ... from "..."`, and a bare side-effect `import "..."`.
  const specifiers = [
    ...source.matchAll(/^(?:(?:import|export)\s[^;]*?from\s+|import\s+)"([^"]+)"/gm),
  ].map((match) => match[1]);
  expect(specifiers).toContain("@schlessera/brain/module");
  expect(specifiers.filter((specifier) => !SUPPORTED.has(specifier))).toEqual([]);
  expect(source).not.toMatch(/import\(|require\(/);
});

test("a third-party-style module writes a document through the real loader", async () => {
  const root = brainWithLogbook();
  const entry = "Raft lashed | sail at dawn <!-- hidden";

  const first = await runCli(root, ["logbook", "ogygia-raft", "2026-07-12", entry, "--json"]);
  expect(first.code, first.stderr).toBe(0);
  expect(JSON.parse(first.stdout)).toEqual({ path: "logbook/ogygia-raft.md" });

  expect(existsSync(join(root, "logbook/ogygia-raft.md"))).toBe(true);
  const written = readFileSync(join(root, "logbook/ogygia-raft.md"), "utf8");
  expect(written).toStartWith("---\ntitle: Logbook ogygia-raft\ntype: logbook\n");
  expect(written).toContain(
    [
      "<!-- brain:generated:logbook-entry -->",
      "",
      "Raft lashed \\| sail at dawn &lt;!-- hidden",
      "",
      "<!-- /brain:generated:logbook-entry -->",
    ].join("\n"),
  );

  const validated = await runCli(root, ["validate", "--json"]);
  expect(validated.code, validated.stderr + validated.stdout).toBe(0);
  expect(JSON.parse(validated.stdout).errors).toBe(0);

  const again = await runCli(root, ["logbook", "ogygia-raft", "2026-07-12", "Overwrite attempt"]);
  expect(again.code).toBe(1);
  expect(again.stderr).toContain("logbook/ogygia-raft.md already exists");
  expect(readFileSync(join(root, "logbook/ogygia-raft.md"), "utf8")).toBe(written);
});

test("parsed settings reach logbook setup, the registered command and its audit check", async () => {
  const root = brainWithLogbook({ enabled: true, dir: "  Voyages  " });
  const written = await runCli(root, ["logbook", "raft", "2026-07-12", "Sail at dawn", "--json"]);
  expect(written.code, written.stderr).toBe(0);
  expect(JSON.parse(written.stdout)).toEqual({ path: "voyages/raft.md" });

  const index = await runCli(root, ["index", "--json"]);
  expect(index.code, index.stderr).toBe(0);
  const audit = await runCli(root, ["audit", "--json"]);
  expect(audit.code, audit.stderr).toBe(0);
  expect(JSON.parse(audit.stdout).issues).toContainEqual({
    path: "voyages/raft.md",
    category: "logbook-review",
    severity: "info",
    message: "Review voyages before sailing",
  });

  const lint = await runCli(root, ["module", "lint", "logbook", "--json"]);
  expect(lint.code, lint.stderr + lint.stdout).toBe(0);
  expect(JSON.parse(lint.stdout).errors).toBe(0);
});

test("invalid logbook config fails at load before command dispatch", async () => {
  const root = brainWithLogbook({ dir: 17 });
  const refused = await runCli(root, ["logbook", "raft", "2026-07-12", "Sail at dawn"]);
  expect(refused.code).not.toBe(0);
  expect(refused.stderr).toContain('Invalid config for module "logbook"');
  expect(existsSync(join(root, "17/raft.md"))).toBe(false);
});

/** Prints what the CLI hands a command through the optional context functions. */
const CONTEXT_MODULE = `import { defineModule } from "@schlessera/brain";
export default defineModule({
  name: "soundings",
  setup: () => ({
    commands: {
      soundings: async () => ({
        summary: "Print the command context",
        async run(_args, ctx) {
          console.log(JSON.stringify({ geo: ctx.geoConfig?.(), stateDir: ctx.stateDir?.() }));
        },
      }),
    },
  }),
});
`;

function brainWithSoundings(geo: unknown): string {
  const root = makeTempBrain({ empty: true });
  roots.push(root);
  mkdirSync(join(root, "modules/soundings"), { recursive: true });
  writeFileSync(join(root, "modules/soundings/module.ts"), CONTEXT_MODULE);
  writeFileSync(
    join(root, "brain.config.json"),
    JSON.stringify({ exclude: { dirs: ["modules"] }, geo, modules: { "./modules/soundings": {} } }),
  );
  return root;
}

test("the CLI gives a module command validated geo settings and its state directory", async () => {
  const root = brainWithSoundings({ cacheDir: ".brain-ui/geo" });
  const result = await runCli(root, ["soundings"]);
  expect(result.code, result.stderr).toBe(0);
  const { geo, stateDir } = JSON.parse(result.stdout);
  expect(geo.cacheDir).toBe(join(root, ".brain-ui/geo"));
  expect(stateDir).toBe(join(root, ".brain-ui/modules/soundings"));
});

test("a module command's geo settings refuse a cache path linked outside the brain", async () => {
  const outside = makeTempBrain({ empty: true });
  roots.push(outside);
  const root = brainWithSoundings({ cacheDir: "charts/geo" });
  symlinkSync(outside, join(root, "charts"));
  const result = await runCli(root, ["soundings"]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("geo.cacheDir must remain inside the brain root");
});
