import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "fs";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanup, makeTempBrain, runCli } from "./cli-harness";
import { loadModules } from "../src/lib/module-loader";
import { collectModuleRenderers } from "../src/lib/module-renderers";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) cleanup(root);
});
function fixture(
  declaration: unknown = {
    fences: ["diagram"],
    extensions: [".diagram.yaml"],
    client: "@odyssey/figures/ui",
    static: "@odyssey/figures/render",
  },
) {
  const root = fs.realpathSync(makeTempBrain({ empty: true }));
  roots.push(root);
  const dir = join(root, "modules/figures");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "@odyssey/figures",
      version: "1.0.0",
      type: "module",
      exports: { "./ui": "./ui.ts", "./render": "./render.ts" },
    }),
  );
  writeFileSync(
    join(dir, "module.ts"),
    `export default {name:"figures", setup:()=>({renderers:{figure:${JSON.stringify(declaration)}}})}`,
  );
  writeFileSync(join(dir, "ui.ts"), "export const component = () => null;");
  writeFileSync(join(dir, "render.ts"), "export const toStatic = async () => '<svg/>';");
  writeFileSync(
    join(root, "brain.config.json"),
    JSON.stringify({ modules: { "./modules/figures": {} } }),
  );
  return { root, dir };
}
const config = { modules: { "./modules/figures": {} } };
test("manifest loads and CLI exposes version without importing client", async () => {
  const { root, dir } = fixture();
  writeFileSync(join(dir, "ui.ts"), 'throw new Error("client must not execute at load or lint");');
  expect(collectModuleRenderers(await loadModules(config, root))).toEqual([
    {
      module: "figures",
      name: "figure",
      version: "1.0.0",
      fences: ["diagram"],
      extensions: [".diagram.yaml"],
      client: "@odyssey/figures/ui",
      static: "@odyssey/figures/render",
    },
  ]);
  const result = await runCli(root, ["module", "list", "--json"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout).enabled[0]).toMatchObject({
    version: "1.0.0",
    renderers: { figure: { client: "@odyssey/figures/ui" } },
  });
  const lint = await runCli(root, ["module", "lint", "figures", "--json"]);
  expect(JSON.parse(lint.stdout).findings).toEqual([]);
  expect(lint.code).toBe(0);
});
test("CLI lint names missing static toStatic export", async () => {
  const { root, dir } = fixture();
  writeFileSync(join(dir, "render.ts"), "export const other = 1;");
  const result = await runCli(root, ["module", "lint", "figures", "--json"]);
  expect(JSON.parse(result.stdout).findings).toContainEqual(
    expect.objectContaining({
      rule: "renderer-export",
      message: expect.stringContaining("missing named export toStatic"),
    }),
  );
  expect(result.code).toBe(1);
});
test("CLI lint names unresolved package export", async () => {
  const { root } = fixture({ client: "@odyssey/figures/missing" });
  const result = await runCli(root, ["module", "lint", "figures", "--json"]);
  expect(JSON.parse(result.stdout).findings[0].message).toContain("@odyssey/figures/missing");
  expect(result.code).toBe(1);
});
// Each refusal names its own cause: a bare rejects.toThrow() would also pass on a fixture that fails to load at all.
const ownSubpath = "must name an export subpath of its own package";
for (const [label, value, reason] of [
  [
    "unknown field",
    { client: "@odyssey/figures/ui", typo: true },
    'renderers.figure: Unrecognized key: "typo"',
  ],
  [
    "invalid fence",
    { client: "@odyssey/figures/ui", fences: ["Diagram"] },
    "renderers.figure.fences.0: Invalid string",
  ],
  [
    "invalid extension",
    { client: "@odyssey/figures/ui", extensions: ["svg"] },
    'renderers.figure.extensions.0: Invalid string: must start with "."',
  ],
  ["foreign export", { client: "@odyssey/other/ui" }, `"@odyssey/other/ui" ${ownSubpath}`],
  [
    "path traversal",
    { client: "@odyssey/figures/../ui" },
    `"@odyssey/figures/../ui" ${ownSubpath}`,
  ],
  [
    "prefix spoof",
    { client: "@odyssey/figures-other/ui" },
    `"@odyssey/figures-other/ui" ${ownSubpath}`,
  ],
] as const) {
  test(`rejects ${label}`, async () => {
    const { root } = fixture(value);
    await expect(loadModules(config, root)).rejects.toThrow(reason);
  });
}
for (const declaration of [
  { fences: ["mermaid"] },
  { fences: ["mmd"] },
  { extensions: [".mmd"] },
  { extensions: [".mermaid"] },
]) {
  test(`reserves built-in claim ${JSON.stringify(declaration)}`, async () => {
    const { root } = fixture({ client: "@odyssey/figures/ui", ...declaration });
    await expect(loadModules(config, root)).rejects.toThrow("reserved");
  });
}
for (const claim of [{ fences: ["diagram"] }, { extensions: [".diagram.yaml"] }]) {
  test(`collision names both owners; dormant owner does not collide ${JSON.stringify(claim)}`, async () => {
    const { root } = fixture({ client: "@odyssey/figures/ui", ...claim });
    const dir = join(root, "modules/other");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@odyssey/other" }));
    writeFileSync(
      join(dir, "module.ts"),
      `export default {name:"other",setup:()=>({renderers:{other:${JSON.stringify({ client: "@odyssey/other/ui", ...claim })}}})}`,
    );
    await expect(
      loadModules({ modules: { ...config.modules, "./modules/other": {} } }, root),
    ).rejects.toThrow('between "figures/figure" and "other/other"');
    expect(
      collectModuleRenderers(
        await loadModules(
          { modules: { ...config.modules, "./modules/other": { enabled: false } } },
          root,
        ),
      ).map((r) => r.module),
    ).toEqual(["figures"]);
  });
}

test("loadModules validates multi-renderer modules without reading discarded versions and collection shares one read per module (#6156)", async () => {
  const root = fs.realpathSync(makeTempBrain({ empty: true }));
  roots.push(root);
  const dir = join(root, "modules/figures");
  mkdirSync(dir, { recursive: true });
  const pkgPath = join(dir, "package.json");
  writeFileSync(
    pkgPath,
    JSON.stringify({
      name: "@odyssey/figures",
      version: "1.0.0",
      type: "module",
      exports: { "./a": "./ui.ts", "./b": "./ui.ts", "./c": "./ui.ts" },
    }),
  );
  writeFileSync(
    join(dir, "module.ts"),
    `export default {
      name: "figures",
      setup: () => ({
        renderers: {
          alpha: { fences: ["alpha"], client: "@odyssey/figures/a" },
          beta: { fences: ["beta"], client: "@odyssey/figures/b" },
          gamma: { extensions: [".gamma"], client: "@odyssey/figures/c" },
        },
      }),
    }`,
  );
  writeFileSync(join(dir, "ui.ts"), "export const component = () => null;");

  let pkgReads = 0;
  const realRead = fs.readFileSync;
  const readSpy = spyOn(fs, "readFileSync").mockImplementation(((
    ...args: Parameters<typeof fs.readFileSync>
  ) => {
    if (String(args[0]) === pkgPath) pkgReads++;
    return realRead(...args);
  }) as typeof fs.readFileSync);

  try {
    // Active module: loadModules reads package.json once (for ownership), never for discarded versions.
    pkgReads = 0;
    const active = await loadModules({ modules: { "./modules/figures": {} } }, root);
    expect(pkgReads).toBe(1);

    // Package version changed between context init and subsequent collection must be seen live,
    // and all 3 renderers share one package.json read.
    writeFileSync(
      pkgPath,
      JSON.stringify({
        name: "@odyssey/figures",
        version: "1.1.0",
        type: "module",
        exports: { "./a": "./ui.ts", "./b": "./ui.ts", "./c": "./ui.ts" },
      }),
    );
    pkgReads = 0;
    const collected = collectModuleRenderers(active);
    expect(pkgReads).toBe(1);
    expect(collected.map((r) => [r.name, r.version])).toEqual([
      ["alpha", "1.1.0"],
      ["beta", "1.1.0"],
      ["gamma", "1.1.0"],
    ]);

    // Missing version still produces version: null with one read.
    writeFileSync(
      pkgPath,
      JSON.stringify({
        name: "@odyssey/figures",
        type: "module",
        exports: { "./a": "./ui.ts", "./b": "./ui.ts", "./c": "./ui.ts" },
      }),
    );
    pkgReads = 0;
    expect(collectModuleRenderers(active).map((r) => r.version)).toEqual([null, null, null]);
    expect(pkgReads).toBe(1);

    // Dormant module: loadModules validates ownership once; collectModuleRenderers skips reading package.json.
    pkgReads = 0;
    const dormant = await loadModules(
      { modules: { "./modules/figures": { enabled: false } } },
      root,
    );
    expect(pkgReads).toBe(1);
    pkgReads = 0;
    expect(collectModuleRenderers(dormant)).toEqual([]);
    expect(pkgReads).toBe(0);

    // Invalid declaration (reserved name on a second renderer): validates ownership once and rejects without reading versions.
    const invalidDir = join(root, "modules/invalid");
    mkdirSync(invalidDir, { recursive: true });
    const invalidPkgPath = join(invalidDir, "package.json");
    writeFileSync(
      invalidPkgPath,
      JSON.stringify({
        name: "@odyssey/invalid",
        version: "1.0.0",
        type: "module",
        exports: { "./a": "./ui.ts", "./b": "./ui.ts" },
      }),
    );
    writeFileSync(
      join(invalidDir, "module.ts"),
      `export default {
        name: "invalid",
        setup: () => ({
          renderers: {
            first: { fences: ["chart"], client: "@odyssey/invalid/a" },
            second: { fences: ["mermaid"], client: "@odyssey/invalid/b" },
          },
        }),
      }`,
    );
    let invalidReads = 0;
    readSpy.mockRestore();
    const invalidSpy = spyOn(fs, "readFileSync").mockImplementation(((
      ...args: Parameters<typeof fs.readFileSync>
    ) => {
      if (String(args[0]) === invalidPkgPath) invalidReads++;
      return realRead(...args);
    }) as typeof fs.readFileSync);
    try {
      await expect(loadModules({ modules: { "./modules/invalid": {} } }, root)).rejects.toThrow(
        "reserved",
      );
      expect(invalidReads).toBe(1);

      // Earlier entry's manifest/setup error must not be preempted by a later missing package key.
      const brokenDir = join(root, "modules", "broken");
      mkdirSync(brokenDir, { recursive: true });
      writeFileSync(
        join(brokenDir, "module.ts"),
        `export default { name: "broken", setup: () => { throw new Error("earlier setup failure"); } };\n`,
      );
      await expect(
        loadModules(
          {
            modules: {
              "./modules/broken": {},
              "@odysseus/nonexistent-later-package": {},
            },
          },
          root,
        ),
      ).rejects.toThrow("earlier setup failure");
    } finally {
      invalidSpy.mockRestore();
    }
  } finally {
    readSpy.mockRestore();
  }
});
