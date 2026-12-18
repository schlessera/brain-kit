import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { moduleCommand } from "../src/cli/commands/module.js";
import { moduleCatalogue } from "../src/lib/module-catalogue.js";
import { initContext } from "../src/lib/context.js";
import { cleanup, keylessEnv, makeTempBrain, runCli } from "./cli-harness.js";

function skill(dir: string, name: string, description: string, manual = false): string {
  const folder = join(dir, "skills", name);
  fs.mkdirSync(folder, { recursive: true });
  const path = join(folder, "SKILL.md");
  fs.writeFileSync(
    path,
    `---\nname: ${name}\ndescription: ${description}\ndisable-model-invocation: ${manual}\n---\n`,
  );
  return path;
}

function inventory(root: string, states: Record<string, boolean>) {
  const modules: Record<string, { enabled: boolean }> = {};
  for (const [name, enabled] of Object.entries(states)) {
    const key = `./modules/${name}`;
    modules[key] = { enabled };
    const dir = join(root, key);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ description: name, version: "1" }),
    );
    fs.writeFileSync(
      join(dir, "module.ts"),
      `export default { name: "${name}", setup: () => ({skills: "skills", instructions: {text: "Sail."}}) };`,
    );
  }
  fs.writeFileSync(join(root, "brain.config.json"), JSON.stringify({ modules }));
}

test("module list reads each active skill and package once and sees edits on the next list", async () => {
  const root = makeTempBrain({ empty: true });
  try {
    inventory(root, { ithaca: true, ogygia: true, aeaea: false, samos: false });
    const first = join(root, "modules/ithaca");
    const path = skill(first, "sail", "Raft");
    const local = skill(join(root, ".agents"), "chart", "Map");
    const dormant = skill(join(root, "modules/aeaea"), "row", "Oars");
    const brain = await initContext({ root });
    const reads = spyOn(fs, "readFileSync");
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      for (const [description, tokens] of [
        ["Raft", 3],
        ["Rig the sail.", 6],
      ] as const) {
        skill(first, "sail", description);
        reads.mockClear();
        await moduleCommand.run(["list", "--json"], { brain, json: true });
        const row = JSON.parse(log.mock.calls.at(-1)![0]).enabled[0];
        expect(row).toMatchObject({
          description: "ithaca",
          version: "1",
          contextTokens: tokens,
        });
        const count = (file: string) => reads.mock.calls.filter(([p]) => p === file).length;
        expect(
          [count(path), count(local), count(dormant), count(join(first, "package.json"))],
          "ONE_ACTIVE_INVENTORY",
        ).toEqual([1, 1, 1, 1]);
      }
    } finally {
      reads.mockRestore();
      log.mockRestore();
    }
  } finally {
    cleanup(root);
  }
});

test("recovery reads each package and local skill once but counts neighbors independently", async () => {
  const root = fs.mkdtempSync(join(tmpdir(), "brain-inventory-"));
  try {
    const brain = await initContext({ root });
    const keys = ["ithaca", "ogygia"].map((name) => {
      const key = `@schlessera/brain-module-${name}`;
      const dir = join(root, "node_modules", key);
      skill(dir, "sail", "Raft");
      skill(dir, "chart", "Map");
      fs.writeFileSync(join(dir, "package.json"), JSON.stringify({ name: key, version: "1" }));
      fs.writeFileSync(
        join(dir, "module.ts"),
        `export default { name: "${name}", setup: () => ({skills: "skills"}) };`,
      );
      return key;
    });
    const local = skill(join(root, ".agents"), "chart", "Odysseus");
    fs.writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ dependencies: Object.fromEntries(keys.map((key) => [key, "1"])) }),
    );
    fs.writeFileSync(
      join(root, "brain.config.json"),
      JSON.stringify({ modules: { [keys[0]]: {}, "./missing": {}, [keys[1]]: {} } }),
    );
    const reads = spyOn(fs, "readFileSync");
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await moduleCommand.run(["list", "--json"], {
        brain,
        json: true,
        configError: "missing module",
      });
      // Both neighbors keep sail when recovered separately. The local chart wins in both.
      expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({
        enabled: [
          { name: "ithaca", state: "active", contextTokens: 1 },
          { name: "missing", state: "unavailable" },
          { name: "ogygia", state: "active", contextTokens: 1 },
        ],
        available: [],
        catalogue: moduleCatalogue([]),
      });
      const files = [...keys.map((key) => join(root, "node_modules", key, "package.json")), local];
      expect(
        files.map((file) => reads.mock.calls.filter(([p]) => p === file).length),
        "ONE_RECOVERY_INVENTORY",
      ).toEqual([1, 1, 1]);
    } finally {
      reads.mockRestore();
      log.mockRestore();
    }
  } finally {
    cleanup(root);
  }
});

test("each dormant module is counted as if activated alone, preserving skill precedence", async () => {
  const root = makeTempBrain({ empty: true });
  try {
    inventory(root, { ogygia: false, ithaca: true, aeaea: false, samos: true });
    // Ogygia would take sail from Ithaca. Aeaea would still lose it to Ithaca.
    for (const name of ["ogygia", "ithaca", "aeaea", "samos"])
      skill(join(root, "modules", name), "sail", "Raft");
    // Both dormant modules would win row when reactivated separately.
    skill(join(root, "modules/ogygia"), "row", "Oars");
    skill(join(root, "modules/aeaea"), "row", "Oars");
    skill(join(root, "modules/ithaca"), "chart", "Map");
    skill(join(root, ".agents"), "chart", "Odysseus");
    skill(join(root, "modules/samos"), "watch", "Athena", true);
    const result = await runCli(root, ["module", "list", "--json"]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).enabled).toMatchObject([
      { name: "ogygia", state: "dormant", contextTokens: 4 },
      { name: "ithaca", state: "active", contextTokens: 3 },
      { name: "aeaea", state: "dormant", contextTokens: 3 },
      { name: "samos", state: "active", contextTokens: 2 },
    ]);
  } finally {
    cleanup(root);
  }
});

test("a fresh module inventory with a TypeScript config loads no Markdown parser or search engine", () => {
  const root = makeTempBrain();
  try {
    const entry = resolve(import.meta.dir, "../src/cli/main.ts");
    const probe = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `const {runBrainCli} = await import(${JSON.stringify(entry)});
         process.exitCode = await runBrainCli(["module", "list", "--json"]);
         console.log(JSON.stringify(Object.keys(require.cache)));`,
      ],
      { cwd: root, env: keylessEnv(root), stdout: "pipe", stderr: "pipe" },
    );
    expect(probe.exitCode, probe.stderr.toString()).toBe(0);
    const lines = probe.stdout.toString().trimEnd().split("\n");
    const loaded: string[] = JSON.parse(lines.pop()!);
    expect(JSON.parse(lines.join("\n"))).toEqual({
      enabled: [],
      available: [],
      catalogue: moduleCatalogue([]),
    });
    expect(loaded.some((path) => path.endsWith("/cli/commands/module.ts"))).toBe(true);
    expect(
      loaded.filter(
        (path) => path.includes("/remark-parse/") || path.endsWith("/lib/search-engine.ts"),
      ),
      "INVENTORY_AVOIDS_MARKDOWN_AND_SEARCH",
    ).toEqual([]);
  } finally {
    cleanup(root);
  }
});
