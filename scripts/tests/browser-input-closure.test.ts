import ts from "typescript";
import { afterEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  closureSelects,
  configSetupFiles,
  discoverInputClosure,
  discoverBrowserClosures,
  listBrowserSpecs,
  startBrowserSpecListing,
  type ContentView,
  type InputDeclaration,
} from "../browser-input-closure";
import { watchdogMs } from "../test-deadlines";
import { discoverBrowserSpecsStatic } from "../diagram-export-producer.mjs";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "odysseus-proof-"));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}
test("static imports, reexports and literal dynamic imports retain transitive fixture source", () => {
  const root = fixture({
    "spec.ts": 'import "./config.js"; export * from "./scene.js";',
    "config.ts": 'await import("./command.js");',
    "command.ts": 'import "./fixture.js";',
    "fixture.ts": 'import "./route.js";',
    "route.ts": "export const route = 1;",
    "scene.ts": "export {};",
    "unrelated.ts": "export {};",
  });
  const closure = discoverInputClosure(root, ["spec.ts"]);
  expect(closure.unresolved).toEqual([]);
  for (const file of ["config.ts", "command.ts", "fixture.ts", "route.ts", "scene.ts"])
    expect(closureSelects([file], closure, true)).toBe(true);
  expect(closureSelects(["unrelated.ts"], closure, true)).toBe(false);
});
test("unknown computed imports fail closed until exact declared targets and their imports are resolved", () => {
  const root = fixture({
    "spec.ts": "const name = process.argv[2]; await import(name);",
    "child.ts": 'import "./route.js";',
    "route.ts": "export {};",
  });
  const unresolved = discoverInputClosure(root, ["spec.ts"]);
  expect(unresolved.unresolved).toContain("Computed import spec.ts: import(name)");
  expect(closureSelects(["unrelated.ts"], unresolved, true)).toBe(true);
  const closed = discoverInputClosure(
    root,
    ["spec.ts"],
    [{ owner: "spec.ts", inputs: [{ expression: "import(name)", targets: ["child.ts"] }] }],
  );
  expect(closed.unresolved).toEqual([]);
  expect(closureSelects(["route.ts"], closed, true)).toBe(true);
});
test("spawn, generated entrypoint and data declaration follows every target transitively", () => {
  const expression = 'spawn("bun", [generated])';
  const root = fixture({
    "command.ts": `import {spawn} from "node:child_process"; const generated="shim"; ${expression};`,
    "shim.ts": 'import "./route.js";',
    "route.ts": "export {};",
    "corpus/note.md": "# Ithaca",
  });
  const declaration: InputDeclaration = {
    owner: "command.ts",
    inputs: [{ expression, targets: ["shim.ts", "corpus"] }],
  };
  expect(closureSelects(["unrelated.ts"], discoverInputClosure(root, ["command.ts"]), true)).toBe(
    true,
  );
  const closed = discoverInputClosure(root, ["command.ts"], [declaration]);
  expect(closed.unresolved).toEqual([]);
  for (const file of ["route.ts", "corpus/note.md", "corpus/new-note.md"])
    expect(closureSelects([file], closed, true)).toBe(true);
  expect(closureSelects(["unrelated.ts"], closed, true)).toBe(false);
});
test("missing, invalid, stale and unused declarations cannot silently narrow source ownership", () => {
  const root = fixture({
    "command.ts": 'import {readFileSync as load} from "node:fs"; load(target);',
    "data.md": "# Ithaca",
    "unused.ts": "export {};",
  });
  const cases: InputDeclaration[][] = [
    [],
    [{ owner: "command.ts", inputs: [{ expression: "load(target)", targets: ["command.ts"] }] }],
    [{ owner: "command.ts", inputs: [{ expression: "load(target)", targets: [] }] }],
    [{ owner: "command.ts", inputs: [{ expression: "load(target)", targets: ["missing.md"] }] }],
    [{ owner: "command.ts", inputs: [{ expression: 'load("old")', targets: ["data.md"] }] }],
    [{ owner: "unused.ts", inputs: [] }],
  ];
  for (const declarations of cases) {
    const closure = discoverInputClosure(root, ["command.ts"], declarations);
    expect(closure.unresolved.length).toBeGreaterThan(0);
    expect(closureSelects(["unrelated.ts"], closure, true)).toBe(true);
  }
});
test("capture ownership remains independent of browser inputs and rejects missing assets", () => {
  const root = fixture({
    "capture.ts": 'import "./capture-source.js";',
    "capture-source.ts": 'import "./capture-asset.svg";',
    "capture-asset.svg": "<svg/>",
    "browser.ts": "export {};",
  });
  const closure = discoverInputClosure(root, ["capture.ts"]);
  expect(closure.unresolved).toEqual([]);
  for (const file of ["capture.ts", "capture-source.ts", "capture-asset.svg"])
    expect(closureSelects([file], closure, true)).toBe(true);
  expect(closureSelects(["browser.ts"], closure, true)).toBe(false);
  rmSync(join(root, "capture-asset.svg"));
  expect(closureSelects(["unrelated.ts"], discoverInputClosure(root, ["capture.ts"]), true)).toBe(
    true,
  );
});

test("unsupported computed call and CSS/build input forms retain broad selection", () => {
  const root = fixture({
    "spec.ts": 'import * as fs from "node:fs"; fs[method](target); import "./style.css";',
    "style.css": '@source inline("unknown");',
  });
  const closure = discoverInputClosure(root, ["spec.ts"]);
  expect(closure.unresolved).toContain("Undeclared input spec.ts: fs[method](target)");
  expect(closure.unresolved).toContain("Unsupported CSS/build inputs: style.css");
  expect(closureSelects(["unrelated.ts"], closure, true)).toBe(true);
});
test("the real config command declarations include every app route and corpus inputs", () => {
  const root = resolve(import.meta.dir, "../..");
  const declarations =
    require("../../packages/ui-kit/tests/proof-inputs.json") as InputDeclaration[];
  const closure = discoverInputClosure(root, ["packages/ui-kit/vitest.config.ts"], declarations);
  // Checks discovery itself; broad fallback cannot make an omitted route pass.
  for (const route of new Bun.Glob("packages/ui-server/src/routes/*.ts").scanSync({ cwd: root }))
    expect(closure.files).toContain(route);
  expect(closure.files).toContain("packages/core/fixtures/corpus/notes/quick-note-water.md");
  expect(closure.files).toContain("packages/ui-react/tests/fixtures/hygiene-loop-cli.ts");
  expect(closure.files).toContain("packages/ui-react/tests/browser/hygiene-reload-scene.tsx");
  expect(
    closure.unresolved.some((edge) =>
      edge.startsWith("Computed import packages/core/src/lib/config.ts:"),
    ),
  ).toBe(true);
});

test("workspace conditional exports use the installed TypeScript Bun resolution", () => {
  const root = fixture({
    "spec.ts": 'import "@schlessera/brain-fixture";',
    "packages/lib/package.json": JSON.stringify({
      name: "@schlessera/brain-fixture",
      exports: { ".": { bun: "./src/index.ts", default: "./dist/index.js" } },
    }),
    "packages/lib/src/index.ts": 'import "./source.js";',
    "packages/lib/src/source.ts": "export {};",
    "packages/lib/dist/index.js": "export {};",
  });
  mkdirSync(join(root, "node_modules/@schlessera"), { recursive: true });
  symlinkSync(join(root, "packages/lib"), join(root, "node_modules/@schlessera/brain-fixture"));
  const closure = discoverInputClosure(root, ["spec.ts"]);
  expect(closure.unresolved).toEqual([]);
  expect(closure.files).toContain("packages/lib/src/source.ts");
  expect(closure.files).not.toContain("packages/lib/dist/index.js");
});
test("otherwise valid declarations reject extra stale and unused ownership", () => {
  const root = fixture({
    "spec.ts": 'import {readFileSync} from "node:fs"; readFileSync(target);',
    "data.md": "# Ithaca",
    "unused.ts": "export {};",
  });
  const valid: InputDeclaration = {
    owner: "spec.ts",
    inputs: [{ expression: "readFileSync(target)", targets: ["data.md"] }],
  };
  expect(discoverInputClosure(root, ["spec.ts"], [valid]).unresolved).toEqual([]);
  const stale = discoverInputClosure(
    root,
    ["spec.ts"],
    [
      {
        ...valid,
        inputs: [...valid.inputs, { expression: 'readFileSync("old")', targets: ["data.md"] }],
      },
    ],
  );
  expect(stale.unresolved).toEqual(['Stale declaration spec.ts: readFileSync("old")']);
  expect(closureSelects(["unrelated.ts"], stale, true)).toBe(true);
  const unused = discoverInputClosure(
    root,
    ["spec.ts"],
    [valid, { owner: "unused.ts", inputs: [] }],
  );
  expect(unused.unresolved).toEqual(["Unused declaration owner: unused.ts"]);
});

test("a file-reader alias passed through an unsupported binding cannot disappear", () => {
  const root = fixture({
    "spec.ts": 'import {readFileSync} from "node:fs"; const load = readFileSync; load(target);',
  });
  const closure = discoverInputClosure(root, ["spec.ts"]);
  expect(closure.unresolved).toContain("Unsupported input alias spec.ts: readFileSync");
  expect(closureSelects(["unrelated.ts"], closure, true)).toBe(true);
});

test("actual category discovery preserves closed capture inputs when Vitest is unavailable", () => {
  const root = fixture({
    "scripts/capture.ts": 'import "./captures/client.js";',
    "scripts/captures/client.ts": 'import "./asset.svg";',
    "scripts/captures/asset.svg": "<svg/>",
    "scripts/captures/proof-inputs.json": "[]",
    "scripts/css-proof-inputs.json": "[]",
    "packages/ui-kit/src/styles.css": "",
    "packages/ui-react/src/styles.css": "",
    "docs/process/feature-captures.md": "# Capture",
  });
  const closures = discoverBrowserClosures(root);
  expect(closures.browser.unresolved.length).toBeGreaterThan(0);
  expect(closures.captures.unresolved).toEqual([]);
  expect(closureSelects(["scripts/captures/asset.svg"], closures.captures, true)).toBe(true);
  expect(closureSelects(["packages/ui-server/src/unrelated.ts"], closures.captures, true)).toBe(
    false,
  );
  writeFileSync(join(root, "scripts/css-proof-inputs.json"), "malformed");
  expect(discoverBrowserClosures(root).captures.unresolved).toContain(
    "Cannot establish capture input ownership",
  );
});

test("one declaration cannot silently cover two identical calls with different runtime bindings", () => {
  const root = fixture({
    "spec.ts":
      'import {readFileSync} from "node:fs"; function a(target:string){readFileSync(target)} function b(target:string){readFileSync(target)}',
    "data.md": "# Ithaca",
  });
  const closure = discoverInputClosure(
    root,
    ["spec.ts"],
    [{ owner: "spec.ts", inputs: [{ expression: "readFileSync(target)", targets: ["data.md"] }] }],
  );
  expect(closure.unresolved).toContain("Ambiguous declaration site spec.ts: readFileSync(target)");
  expect(closureSelects(["unrelated.ts"], closure, true)).toBe(true);
});

test("CSS discovery follows local imports, raw scan roots and assets without executing scanned source", () => {
  const root = fixture({
    "entry.ts": 'import "./styles/main.css";',
    "styles/main.css":
      '@import "./theme.css"; @source "./scan"; .boat { background: url("./boat.svg"); }',
    "styles/theme.css": '@import "./tokens.css";',
    "styles/tokens.css": ":root { --ink: black; }",
    "styles/boat.svg": "<svg/>",
    "styles/scan/note.tsx": "require(unknown);",
    "styles/scan/nested/note.md": "# Ithaca",
  });
  const closure = discoverInputClosure(root, ["entry.ts"]);
  expect(closure.unresolved).toEqual([]);
  for (const file of [
    "styles/theme.css",
    "styles/tokens.css",
    "styles/boat.svg",
    "styles/scan/note.tsx",
    "styles/scan/nested/note.md",
    "styles/scan/new.tsx",
    "styles/scan/nested/renamed.md",
  ])
    expect(closureSelects([file], closure, true)).toBe(true);
  expect(closureSelects(["other.ts"], closure, true)).toBe(false);
  rmSync(join(root, "styles/boat.svg"));
  expect(discoverInputClosure(root, ["entry.ts"]).unresolved).toContain(
    "Missing input: styles/boat.svg",
  );
});

test("CSS exact declarations resolve owned package imports and reject stale or ambiguous ownership", () => {
  const expression = '@import "tailwindcss" source(none);';
  const root = fixture({
    "entry.ts": 'import "./styles.css";',
    "styles.css": expression + '\n@source "./scan";',
    "scan/boat.tsx": "export {};",
    "bun.lock": "locked",
    "package.json": "{}",
  });
  const declaration = {
    owner: "styles.css",
    inputs: [{ expression, targets: ["bun.lock", "package.json"] }],
  };
  expect(discoverInputClosure(root, ["entry.ts"], [declaration]).unresolved).toEqual([]);
  writeFileSync(join(root, "styles.css"), '@import "tailwindcss";');
  const implicitScan = discoverInputClosure(root, ["entry.ts"], [declaration]);
  expect(implicitScan.unresolved).toContain("Stale declaration styles.css: " + expression);
  expect(implicitScan.unresolved).toContain(
    'Undeclared CSS input styles.css: @import "tailwindcss";',
  );
  expect(closureSelects(["unrelated.ts"], implicitScan, true)).toBe(true);
  writeFileSync(join(root, "styles.css"), '@import "other" source(none);');
  const stale = discoverInputClosure(root, ["entry.ts"], [declaration]);
  expect(stale.unresolved).toContain("Stale declaration styles.css: " + expression);
  expect(closureSelects(["unrelated.ts"], stale, true)).toBe(true);
  writeFileSync(join(root, "styles.css"), expression + expression);
  expect(discoverInputClosure(root, ["entry.ts"], [declaration]).unresolved).toContain(
    "Ambiguous declaration site styles.css: " + expression,
  );
});

test("CSS unsupported syntax, escapes, absent scans and symlinks remain unresolved", () => {
  const root = fixture({
    "entry.ts": 'import "./styles/main.css";',
    "styles/main.css": "",
    "styles/asset.svg": "<svg/>",
  });
  for (const text of [
    '@source inline("boat");',
    '@source "./missing";',
    '@import "https://example.invalid/theme.css";',
    '@import "./asset.svg" screen;',
    ".x {background: url(var(--asset));}",
    '@source "../../outside";',
    '@plugin "./plugin.js";',
    '@use "./other.scss";',
    '.x { background: u/**/rl("./missing.svg"); }',
    '@source "./sc\\61n";',
  ]) {
    writeFileSync(join(root, "styles/main.css"), text);
    const closure = discoverInputClosure(root, ["entry.ts"]);
    expect(closure.unresolved.length).toBeGreaterThan(0);
    expect(closureSelects(["unrelated.ts"], closure, true)).toBe(true);
  }
  symlinkSync(join(root, "styles/asset.svg"), join(root, "styles/link.svg"));
  writeFileSync(join(root, "styles/main.css"), '.x {background: url("./link.svg");}');
  expect(discoverInputClosure(root, ["entry.ts"]).unresolved).toContain(
    "Unsupported symbolic input: styles/link.svg",
  );
});

test("CSS scan directory ownership survives additions, deletion, renames and source import ordering", () => {
  const root = fixture({
    "entry.ts": 'import "./styles.css"; import "./scan/app.js";',
    "styles.css": '@source "./scan";',
    "scan/app.ts": 'import "../owned.js";',
    "owned.ts": "export {};",
    "scan/old.md": "Ithaca",
  });
  const before = discoverInputClosure(root, ["entry.ts"]);
  expect(before.unresolved).toEqual([]);
  expect(before.files).toContain("owned.ts");
  writeFileSync(join(root, "scan/new.md"), "Boat");
  renameSync(join(root, "scan/old.md"), join(root, "scan/renamed.md"));
  const after = discoverInputClosure(root, ["entry.ts"]);
  expect(after.files).toContain("scan/new.md");
  expect(after.files).toContain("scan/renamed.md");
  expect(after.files).not.toContain("scan/old.md");
  for (const closure of [before, after])
    for (const path of ["scan/old.md", "scan/new.md", "scan/renamed.md"])
      expect(closureSelects([path], closure, false)).toBe(true);
  rmSync(join(root, "scan"), { recursive: true });
  expect(discoverInputClosure(root, ["styles.css"]).unresolved).toContain(
    "Missing CSS scan directory styles.css: ./scan",
  );
});

test("CSS lexical discovery ignores strings/comments and handles case without hiding unsupported directives", () => {
  const root = fixture({
    "entry.css": `/* @import "missing.css"; */ .x { content: '@source "missing";'; } @IMPORT "./theme.css";`,
    "theme.css": ":root{}",
  });
  expect(discoverInputClosure(root, ["entry.css"]).unresolved).toEqual([]);
  expect(discoverInputClosure(root, ["entry.css"]).files).toContain("theme.css");
  for (const text of [
    '@PLUGIN "./missing.js";',
    '@import "./theme.css"',
    "/* unfinished",
    '.x { background: url("./missing.svg"); }',
  ]) {
    writeFileSync(join(root, "entry.css"), text);
    expect(discoverInputClosure(root, ["entry.css"]).unresolved.length).toBeGreaterThan(0);
  }
});

test("CSS root scan reproduction resolves and declarations cannot waive unsupported or local missing inputs", () => {
  const root = fixture({
    "entry.ts": 'import "./styles.css";',
    "styles.css": '@source "./";',
    "note.md": "Ithaca",
  });
  const closure = discoverInputClosure(root, ["entry.ts"]);
  expect(closure.unresolved).toEqual([]);
  expect(closure.files).toContain("note.md");
  expect(closureSelects(["new-note.md"], closure, false)).toBe(true);
  for (const expression of [
    '@import "https://example.invalid/style.css";',
    '@source inline("boat");',
    '@source "./missing";',
    '@import "./missing.css";',
  ]) {
    writeFileSync(join(root, "styles.css"), expression);
    const invalid = discoverInputClosure(
      root,
      ["entry.ts"],
      [{ owner: "styles.css", inputs: [{ expression, targets: ["note.md"] }] }],
    );
    expect(invalid.unresolved.length).toBeGreaterThan(0);
    expect(closureSelects(["unrelated.ts"], invalid, true)).toBe(true);
  }
});

test("a declared file read can retain exact result transformation calls without stale ownership", () => {
  const inner = `readFileSync(target, "utf8")`,
    outer = inner + `.replace("boat", "raft")`;
  const root = fixture({
    "spec.ts": `import {readFileSync} from "node:fs"; ${outer};`,
    "data.md": "boat",
  });
  const closure = discoverInputClosure(
    root,
    ["spec.ts"],
    [
      {
        owner: "spec.ts",
        inputs: [
          { expression: inner, targets: ["data.md"] },
          { expression: outer, targets: ["data.md"] },
        ],
      },
    ],
  );
  expect(closure.unresolved).toEqual([]);
  expect(closure.files).toContain("data.md");
});

test("type-only imported files are hashed without executing their unrelated runtime inputs", () => {
  const root = fixture({
    "spec.ts": `import type { Shape } from "./types.js"; export type { Shape } from "./types.js";`,
    "types.ts": `import {readFileSync} from "node:fs"; export type Shape = string; readFileSync(unknown);`,
  });
  const closure = discoverInputClosure(root, ["spec.ts"]);
  expect(closure.files).toContain("types.ts");
  expect(closure.unresolved).toEqual([]);
  writeFileSync(join(root, "spec.ts"), `import "./types.js";`);
  expect(discoverInputClosure(root, ["spec.ts"]).unresolved).toContain(
    "Undeclared input types.ts: readFileSync(unknown)",
  );
});

test("exact lexical scopes bind duplicate kernel identity observations without hiding another read", () => {
  const expression = `readFileSync("/proc/sys/kernel/random/boot_id", "utf8")`;
  const root = fixture({
    "spec.ts": `import {readFileSync} from "node:fs"; function identity(){return ${expression}} function alive(){return ${expression}}`,
  });
  const declaration: InputDeclaration = {
    owner: "spec.ts",
    inputs: ["identity", "alive"].map((scope) => ({
      expression,
      scope,
      observation: "linux-proc-self-identity",
      targets: [],
    })),
  };
  expect(discoverInputClosure(root, ["spec.ts"], [declaration]).unresolved).toEqual([]);
  expect(
    discoverInputClosure(
      root,
      ["spec.ts"],
      [{ ...declaration, inputs: declaration.inputs.slice(0, 1) }],
    ).unresolved,
  ).toContain(`Undeclared input spec.ts: ${expression}`);
  writeFileSync(
    join(root, "spec.ts"),
    `import {readFileSync} from "node:fs"; function identity(){return readFileSync("/tmp/provider-data.json", "utf8")} function alive(){return ${expression}}`,
  );
  expect(discoverInputClosure(root, ["spec.ts"], [declaration]).unresolved.length).toBeGreaterThan(
    0,
  );
});

test("runner observation declarations cannot waive arbitrary files, dynamic imports, CSS or descriptor paths", () => {
  for (const expression of [
    `readFileSync("/tmp/provider-data.json", "utf8")`,
    `readFileSync(path, "utf8")`,
    `readFileSync("/proc/self/fd/5", "utf8")`,
    `import(target)`,
    `new Bun.Glob("**/*")`,
  ]) {
    const root = fixture({ "spec.ts": `import {readFileSync} from "node:fs"; ${expression};` });
    const closure = discoverInputClosure(
      root,
      ["spec.ts"],
      [
        {
          owner: "spec.ts",
          inputs: [{ expression, observation: "linux-proc-self-identity", targets: [] }],
        },
      ],
    );
    expect(closure.unresolved.some((item) => item.startsWith("Invalid runner observation"))).toBe(
      true,
    );
  }
  const css = fixture({ "entry.css": `@import "tailwindcss" source(none);` });
  expect(
    discoverInputClosure(
      css,
      ["entry.css"],
      [
        {
          owner: "entry.css",
          inputs: [
            {
              expression: `@import "tailwindcss" source(none);`,
              observation: "linux-proc-self-identity",
              targets: [],
            },
          ],
        },
      ],
    ).unresolved.length,
  ).toBeGreaterThan(0);
});

test("declared Linux self identity paths read actual kernel metadata with no repository payload", () => {
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  expect(boot).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  expect(readlinkSync("/proc/self/ns/pid")).toMatch(/^pid:\[[0-9]+\]$/);
  expect(readFileSync("/proc/self/status", "utf8")).toContain(`Pid:\t${process.pid}`);
});

test("shadowed or non-filesystem reader aliases cannot claim a kernel observation", () => {
  const expression = `readFileSync("/proc/sys/kernel/random/boot_id", "utf8")`;
  for (const source of [
    `import {readFileSync} from "node:fs"; function local(readFileSync: any) { return ${expression}; }`,
    `import {readFileSync} from "node:child_process"; ${expression};`,
  ]) {
    const root = fixture({ "spec.ts": source });
    expect(
      discoverInputClosure(
        root,
        ["spec.ts"],
        [
          {
            owner: "spec.ts",
            inputs: [{ expression, observation: "linux-proc-self-identity", targets: [] }],
          },
        ],
      ).unresolved.some((item) => item.startsWith("Invalid runner observation")),
    ).toBe(true);
  }
});

test("Git environment reads stay unknown while literal UI copy and local GitHub names are source bytes", () => {
  const root = fixture({
    "entry.ts": `const GITHUB_ITEM=/path/; const message="GITHUB_TOKEN"; console.log(GITHUB_ITEM,message);`,
  });
  expect(discoverInputClosure(root, ["entry.ts"]).unresolved).toEqual([]);
  writeFileSync(
    join(root, "entry.ts"),
    `console.log(process.env.GITHUB_SHA,process.env["GITHUB_RUN_ID"]);`,
  );
  expect(discoverInputClosure(root, ["entry.ts"]).unresolved).toContain(
    "Git-dependent execution input: entry.ts",
  );
});

test("EXPLICIT_JAVASCRIPT_RUNTIME_IS_NOT_ITS_DECLARATION: actual Bun reader remains an unresolved runtime input", () => {
  for (const [extension, declaration] of [
    ["mjs", "d.mts"],
    ["js", "d.ts"],
    ["cjs", "d.cts"],
  ]) {
    const common = extension === "cjs";
    const root = fixture({
      "entry.ts": `import{readFixture}from"./reader.${extension}";console.log(readFixture("fixture.txt"));`,
      [`reader.${extension}`]: common
        ? 'const{readFileSync}=require("node:fs");exports.readFixture=path=>readFileSync(path,"utf8");'
        : 'import{readFileSync}from"node:fs";export function readFixture(path){return readFileSync(path,"utf8");}',
      [`reader.${declaration}`]: "export function readFixture(path:string):string;",
      "fixture.txt": "Odysseus",
    });
    const child = Bun.spawnSync([process.execPath, join(root, "entry.ts")], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode, new TextDecoder().decode(child.stderr)).toBe(0);
    expect(new TextDecoder().decode(child.stdout).trim()).toBe("Odysseus");
    const closure = discoverInputClosure(root, ["entry.ts"]);
    expect(closure.files, "EXECUTED_JAVASCRIPT_MUST_BE_DISCOVERED").toContain(
      `reader.${extension}`,
    );
    expect(closure.unresolved.some((input) => input.includes(`reader.${extension}`))).toBe(true);
  }
});
test("type-only JavaScript declarations do not activate their neighboring runtime readers", () => {
  const root = fixture({
    "entry.ts": 'import type{readFixture}from"./reader.mjs";export type Shape=typeof readFixture;',
    "reader.mjs":
      'import{readFileSync}from"node:fs";export function readFixture(path){return readFileSync(path,"utf8");}',
    "reader.d.mts": "export function readFixture(path:string):string;",
  });
  const closure = discoverInputClosure(root, ["entry.ts"]);
  expect(closure.files).toContain("reader.d.mts");
  expect(closure.files).not.toContain("reader.mjs");
  expect(closure.unresolved).toEqual([]);
});

test("missing explicit JavaScript cannot turn a declaration into runtime proof", () => {
  for (const [extension, declaration] of [
    ["mjs", "d.mts"],
    ["js", "d.ts"],
    ["cjs", "d.cts"],
  ]) {
    const root = fixture({
      "entry.ts": `import{readFixture}from"./reader.${extension}";readFixture("Odysseus");`,
      [`reader.${declaration}`]: "export function readFixture(path:string):string;",
    });
    expect(
      discoverInputClosure(root, ["entry.ts"]).unresolved.some((input) =>
        input.includes(`reader.${extension}`),
      ),
    ).toBe(true);
  }
});
test("explicit JavaScript aliases and outside roots remain unsupported despite declaration neighbors", () => {
  const outside = fixture({ "reader.mjs": "export const value='Odysseus';" });
  const root = fixture({ "entry.ts": 'import "./reader.mjs";', "reader.d.mts": "export {};" });
  symlinkSync(join(outside, "reader.mjs"), join(root, "reader.mjs"));
  expect(discoverInputClosure(root, ["entry.ts"]).unresolved.length).toBeGreaterThan(0);
  writeFileSync(join(root, "entry.ts"), `import ${JSON.stringify(join(outside, "reader.mjs"))};`);
  expect(discoverInputClosure(root, ["entry.ts"]).unresolved.length).toBeGreaterThan(0);
});

test("missing JavaScript still preserves real Bun TypeScript source-extension substitution", () => {
  for (const [extension, source] of [
    ["js", "ts"],
    ["mjs", "mts"],
    ["cjs", "cts"],
  ]) {
    const root = fixture({
      "entry.ts": `import{world}from"./reader.${extension}";console.log(world);`,
      [`reader.${source}`]: 'export const world="Odysseus";',
    });
    const child = Bun.spawnSync([process.execPath, join(root, "entry.ts")], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode, new TextDecoder().decode(child.stderr)).toBe(0);
    expect(new TextDecoder().decode(child.stdout).trim()).toBe("Odysseus");
    const closure = discoverInputClosure(root, ["entry.ts"]);
    expect(closure.files).toContain(`reader.${source}`);
    expect(closure.unresolved).toEqual([]);
  }
});

test("the browser optimizer eagerly owns the direct Markdown decoder before lazy sharing loads React", () => {
  const root = resolve(import.meta.dir, "../..");
  const path = "packages/ui-kit/vite.config.ts";
  const ast = ts.createSourceFile(
    path,
    readFileSync(join(root, path), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const lists: string[][] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(ast) === "optimizeDeps" &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      const include = node.initializer.properties.find(
        (p) => ts.isPropertyAssignment(p) && p.name.getText(ast) === "include",
      );
      expect(
        include &&
          ts.isPropertyAssignment(include) &&
          ts.isArrayLiteralExpression(include.initializer),
      ).toBe(true);
      if (
        include &&
        ts.isPropertyAssignment(include) &&
        ts.isArrayLiteralExpression(include.initializer)
      ) {
        expect(include.initializer.elements.every(ts.isStringLiteral)).toBe(true);
        lists.push(include.initializer.elements.filter(ts.isStringLiteral).map((n) => n.text));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  expect(lists).toHaveLength(1);
  expect(lists[0]).toContain("micromark-util-decode-string");
  expect(lists[0]).toContain("react-dom/server");
  const closure = discoverInputClosure(root, [path]);
  expect(closure.files).toContain(path);
});

test("closures of one view analyze a file once, and only for the same declarations of that file (#5808)", () => {
  const root = fixture({
    "spec.ts": 'import "./shared.js"; const name = process.argv[2]; await import(name);',
    "shared.ts": 'import "./route.js";',
    "child.ts": 'import "./route.js";',
    "route.ts": "export {};",
  });
  const reads = new Map<string, number>();
  const view: ContentView = {
    content(path) {
      reads.set(path, (reads.get(path) ?? 0) + 1);
      return readFileSync(join(root, path), "utf8");
    },
  };
  const declared: InputDeclaration[] = [
    { owner: "spec.ts", inputs: [{ expression: "import(name)", targets: ["child.ts"] }] },
  ];
  const open = discoverInputClosure(root, ["spec.ts"], [], view);
  expect(open.unresolved).toEqual(["Computed import spec.ts: import(name)"]);
  // The same file under its own declaration is analyzed again; its undeclared reading is not reused.
  const closed = discoverInputClosure(root, ["spec.ts"], declared, view);
  expect(closed, "DECLARATIONS_PART_OF_THE_ANALYSIS").toEqual(
    discoverInputClosure(root, ["spec.ts"], declared),
  );
  expect(closed.unresolved).toEqual([]);
  expect(reads.get("spec.ts"), "OWN_DECLARATIONS_CHANGE_THE_ANALYSIS").toBe(2);
  // A file whose declarations match in both closures is read and analyzed once.
  expect(reads.get("shared.ts"), "UNDECLARED_FILE_ANALYZED_ONCE").toBe(1);
  expect(reads.get("route.ts"), "UNDECLARED_FILE_ANALYZED_ONCE").toBe(1);
  // A new view starts empty.
  const fresh = new Map<string, number>();
  discoverInputClosure(root, ["spec.ts"], declared, {
    content(path) {
      fresh.set(path, (fresh.get(path) ?? 0) + 1);
      return readFileSync(join(root, path), "utf8");
    },
  });
  expect(fresh.get("shared.ts"), "NEW_VIEW_ANALYZES_AGAIN").toBe(1);
});

test("the listing's own exit code decides it: a child process or worker that exits first cannot (#5808)", () => {
  const root = fixture({
    "scripts/visual.mjs": 'const projects = projectArgs.length ? [] : ["visual"];\n',
    "packages/ui-kit/tests/visual/sails.visual.tsx": "export {};\n",
  });
  const listing = ["visual", "ui-react-layout-a", "ui-react-layout-b", "ui-react-endurance"].map(
    (project) => ({
      projectName: `${project} (chromium)`,
      file: join(root, "packages/ui-kit/tests/visual/sails.visual.tsx"),
    }),
  );
  const runner = (exit: number) =>
    `import { spawnSync } from "node:child_process";\n` +
    `import { writeFileSync } from "node:fs";\n` +
    `import { Worker } from "node:worker_threads";\n` +
    `const output = process.argv.find((argument) => argument.startsWith("--json=")).slice("--json=".length);\n` +
    `writeFileSync(output, ${JSON.stringify(JSON.stringify(listing))});\n` +
    // A child with this process's node options, and a worker thread, both succeed before it exits.
    `spawnSync(process.execPath, [...process.execArgv, "-e", "process.exit(0)"], { stdio: "ignore" });\n` +
    `await new Promise((done) => new Worker("process.exit(0)", { eval: true }).on("exit", done));\n` +
    `process.exit(${exit});\n`;
  mkdirSync(join(root, "node_modules/vitest"), { recursive: true });
  writeFileSync(join(root, "node_modules/vitest/vitest.mjs"), runner(1));
  expect(() => listBrowserSpecs(root), "LISTING_EXIT_CODE_DECIDES").toThrow(
    "Installed Vitest discovery failed",
  );
  writeFileSync(join(root, "node_modules/vitest/vitest.mjs"), runner(0));
  expect(
    listBrowserSpecs(root)
      .map((spec) => spec.project)
      .sort(),
  ).toEqual(["ui-react-endurance", "ui-react-layout-a", "ui-react-layout-b", "visual"]);
  expect(readdirSync(join(root, "tmp")), "LISTING_FILES_REMOVED").toEqual([]);
});

test("endurance input closure has zero unresolved edges and ignores unrelated server changes", () => {
  const repoRoot = resolve(import.meta.dir, "../..");
  const closures = discoverBrowserClosures(repoRoot);
  expect(closures.endurance.unresolved, "ENDURANCE_ZERO_UNRESOLVED").toEqual([]);
  expect(closures.endurance.files).toContain("packages/ui-kit/vitest.endurance.config.ts");
  expect(closures.endurance.files).not.toContain("packages/ui-kit/vitest.config.ts");
  expect(
    closureSelects(["packages/ui-server/src/http/routes.ts"], closures.endurance, true),
    "UNRELATED_SERVER_ROUTE_DOES_NOT_SELECT_ENDURANCE",
  ).toBe(false);
  expect(
    closureSelects(["packages/ui-react/src/lib/recordings.ts"], closures.endurance, true),
    "RECORDINGS_LIB_SELECTS_ENDURANCE",
  ).toBe(true);
  expect(
    closureSelects(["packages/ui-react/src/voice/local-capture.ts"], closures.endurance, true),
    "LOCAL_CAPTURE_SELECTS_ENDURANCE",
  ).toBe(true);
  // Vitest loads setupFiles by path, so no import edge reaches them; with zero
  // unresolved edges nothing else would select endurance when one changes.
  const setup = configSetupFiles(repoRoot, "packages/ui-kit/vitest.endurance.config.ts");
  expect(setup).toEqual([
    "packages/ui-kit/tests/visual/browser-isolation-setup.ts",
    "packages/ui-kit/tests/visual/worker-boundary-setup.ts",
  ]);
  for (const file of setup)
    expect(
      closureSelects([file], closures.endurance, false),
      `SETUP_FILE_SELECTS_ENDURANCE ${file}`,
    ).toBe(true);
}, 120_000);

test("the static browser project manifest lists exactly what Vitest lists", () => {
  // selectDiagramExportProjects simulates the browser shard split from the
  // manifest; a drift from Vitest's own listing would put the native diagram
  // producer on the wrong shard.
  const repoRoot = resolve(import.meta.dir, "../..");
  const specs = listBrowserSpecs(repoRoot);
  const listed = specs.map((spec) => `${spec.project}::${spec.file}`);
  const projects = [...new Set(specs.map((spec) => spec.project))].sort();
  const manifest = discoverBrowserSpecsStatic(repoRoot, projects);
  expect(manifest, "every listed project has a manifest entry").not.toBeNull();
  expect(manifest!.map((spec) => spec.key).sort(), "MANIFEST_MATCHES_VITEST").toEqual(
    listed.sort(),
  );
}, 60_000);

test("configSetupFiles reads string setupFiles and refuses what it cannot resolve", () => {
  const root = fixture({
    "pkg/vitest.config.ts":
      'export default { test: { setupFiles: ["./setup/a.ts"], projects: [{ test: { setupFiles: ["./setup/b.ts", "./setup/a.ts"] } }] } };',
    "pkg/setup/a.ts": "",
    "pkg/setup/b.ts": "",
    "pkg/dynamic.config.ts": "export default { test: { setupFiles: [setup] } };",
    "pkg/missing.config.ts": 'export default { test: { setupFiles: ["./setup/c.ts"] } };',
  });
  expect(configSetupFiles(root, "pkg/vitest.config.ts")).toEqual([
    "pkg/setup/a.ts",
    "pkg/setup/b.ts",
  ]);
  expect(() => configSetupFiles(root, "pkg/dynamic.config.ts")).toThrow("not a string literal");
  expect(() => configSetupFiles(root, "pkg/missing.config.ts")).toThrow("missing setup file");
});

function listingFailure(root: string, deadlineMs?: number) {
  const wait = startBrowserSpecListing(root, deadlineMs);
  let message = "";
  try {
    wait();
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message, "LISTING_FAILURE_RECEIPT").toStartWith("Installed Vitest discovery failed: ");
  expect(wait).toThrow(message);
  expect(readdirSync(join(root, "tmp")), "LISTING_RECEIPT_CLEANED").toEqual([]);
  return JSON.parse(message.slice(message.indexOf(": ") + 2));
}

const receiptRunner = `
  import { writeFileSync } from "node:fs";
  const output = process.argv.find(arg => arg.startsWith("--json=")).slice(7);
  process.stdout.write("x".repeat(8192) + "ITHACA_OUT");
  process.stderr.write("y".repeat(8192) + "ITHACA_ERR");
`;

test("a failed browser listing retains bounded diagnostics before cleanup (#4241)", () => {
  const root = fixture({
    "packages/ui-kit/vitest.config.ts": "export default {};",
    "node_modules/vitest/vitest.mjs":
      receiptRunner +
      `
      writeFileSync(output, "[]");
      process.exitCode = 23;
    `,
  });
  const receipt = listingFailure(root);
  expect(receipt).toMatchObject({
    config: "vitest.config.ts",
    exitCode: 23,
    timedOut: false,
    signal: null,
    inventory: { present: true, bytes: 2 },
  });
  expect(receipt.inventory.sha256).toHaveLength(64);
  expect(receipt.elapsedMs).toBeGreaterThan(0);
  expect(receipt.deadlineMs).toBe(watchdogMs(90_000));
  for (const [stream, marker] of [
    [receipt.stdout, "ITHACA_OUT"],
    [receipt.stderr, "ITHACA_ERR"],
  ]) {
    expect(stream.bytes).toBeGreaterThan(8192);
    expect(stream.tail.length).toBeLessThanOrEqual(1000);
    expect(stream.tail).toEndWith(marker);
  }
});

test("a signalled endurance listing stops an unfinished main listing (#4241)", () => {
  const root = fixture({
    "packages/ui-kit/vitest.endurance.config.ts": "export default {};",
    "node_modules/vitest/vitest.mjs":
      receiptRunner +
      `
      import { existsSync } from "node:fs";
      if (process.argv.includes("--config=vitest.endurance.config.ts")) {
        while (!existsSync("main-started")) await new Promise(resolve => setTimeout(resolve, 10));
        process.kill(process.pid, "SIGTERM");
      } else {
        writeFileSync("main-started", "");
        setInterval(() => {}, 1000);
      }
    `,
  });
  expect(listingFailure(root, watchdogMs(5_000))).toMatchObject({
    config: "vitest.endurance.config.ts",
    exitCode: null,
    timedOut: false,
    signal: "SIGTERM",
    inventory: { present: false },
  });
});

test("a browser listing watchdog reports output from the running child (#4241)", () => {
  const root = fixture({
    "packages/ui-kit/vitest.config.ts": "export default {};",
    "node_modules/vitest/vitest.mjs": receiptRunner + "setInterval(() => {}, 1000);",
  });
  const deadlineMs = watchdogMs(3_000);
  const receipt = listingFailure(root, deadlineMs);
  expect(receipt).toMatchObject({ timedOut: true, deadlineMs, inventory: { present: false } });
  expect(receipt.elapsedMs).toBeGreaterThanOrEqual(deadlineMs);
  expect(receipt.stderr.tail).toEndWith("ITHACA_ERR");
});

test("a zero exit with missing, malformed or empty inventory still fails discovery (#4241)", () => {
  for (const value of [undefined, "{", "{}", "[]"]) {
    const root = fixture({
      "packages/ui-kit/vitest.config.ts": "export default {};",
      "node_modules/vitest/vitest.mjs":
        receiptRunner +
        (value === undefined ? "" : `writeFileSync(output, ${JSON.stringify(value)})`),
    });
    expect(listingFailure(root)).toMatchObject({
      exitCode: 0,
      timedOut: false,
      inventory: { present: value !== undefined },
    });
  }
});

test("a failed listing stops its sibling, which then writes no files (#6414)", () => {
  const root = fixture({
    "scripts/visual.mjs": 'const projects = projectArgs.length ? [] : ["visual"];\n',
    "packages/ui-kit/tests/visual/sails.visual.tsx": "export {};\n",
    "packages/ui-kit/vitest.endurance.config.ts": "export default {};\n",
  });
  // The main listing fails at once; the endurance listing would publish later.
  const runner =
    `import { writeFileSync } from "node:fs";\n` +
    `const output = process.argv.find((argument) => argument.startsWith("--json=")).slice("--json=".length);\n` +
    `if (!process.argv.includes("--config=vitest.endurance.config.ts")) process.exit(1);\n` +
    `await new Promise((done) => setTimeout(done, 1500));\n` +
    `writeFileSync(output, "[]");\n` +
    `process.exit(0);\n`;
  mkdirSync(join(root, "node_modules/vitest"), { recursive: true });
  writeFileSync(join(root, "node_modules/vitest/vitest.mjs"), runner);
  expect(() => listBrowserSpecs(root), "MAIN_LISTING_FAILS").toThrow(
    "Installed Vitest discovery failed",
  );
  Bun.sleepSync(2500);
  expect(readdirSync(join(root, "tmp")), "NO_LATE_LISTING_FILES").toEqual([]);
});

test("write-only openSync is ignored while read/dynamic openSync and computed calls stay fail-closed", () => {
  const root = fixture({
    "write-only.ts":
      'import { openSync } from "node:fs"; openSync("/tmp/out.bin", "w", 0o600); openSync("/tmp/a.bin", "ax");',
    "read-open.ts": 'import { openSync } from "node:fs"; openSync(target, "r");',
    "rw-open.ts": 'import { openSync } from "node:fs"; openSync(target, "w+");',
    "dynamic-open.ts": 'import { openSync } from "node:fs"; openSync(target, flags);',
    "pure-dispatch.ts":
      "const handlers: Record<string, (x: string) => void> = {}; handlers[kind](msg);",
    "global-computed.ts": "globalThis[method](target);",
    "literal-fulfill.ts": 'route["fulfill"]({ path: file });',
    "literal-read.ts": 'import * as fs from "node:fs"; fs["readFileSync"](target);',
    "dynamic-fulfill.ts": "route[verb]({ path: file });",
    "dynamic-import.ts": 'const fs = await import("node:fs"); (await import("node:fs"))[op](p);',
    "local-table.ts":
      'import { helper } from "./helper.ts"; import * as others from "./others.ts"; function own() {} const table = { a: (x: string) => x, b() {}, c: helper, d: own, own, ...others }; table[kind](msg);',
    "helper.ts": "export const helper = () => 1;",
    "others.ts": "export const more = () => 2;",
    "shadowed-table.ts":
      "function own() {} const table = { own }; export async function handler(table: any, verb: string, file: string) { await table[verb]({ path: file }); }",
    "alias-table.ts":
      'import * as fs from "node:fs"; const h = fs.readFileSync; const table = { read: h }; table[k](p);',
    "spread-table.ts":
      'import * as fs from "node:fs"; const o = { read: fs.readFileSync }; const table = { ...o }; table[k](p);',
    "require-table.ts": "const loaders = { load: require }; loaders[name](path);",
    "shorthand-require-table.ts": "const loaders = { require }; loaders[name](path);",
    "read-table.ts":
      'import { readFileSync } from "node:fs"; const table = { read: readFileSync }; table[kind](p);',
  });
  expect(discoverInputClosure(root, ["write-only.ts"]).unresolved).toEqual([]);
  expect(discoverInputClosure(root, ["read-open.ts"]).unresolved).toEqual([
    'Undeclared input read-open.ts: openSync(target, "r")',
  ]);
  expect(discoverInputClosure(root, ["rw-open.ts"]).unresolved).toEqual([
    'Undeclared input rw-open.ts: openSync(target, "w+")',
  ]);
  expect(discoverInputClosure(root, ["dynamic-open.ts"]).unresolved).toEqual([
    "Undeclared input dynamic-open.ts: openSync(target, flags)",
  ]);
  expect(discoverInputClosure(root, ["pure-dispatch.ts"]).unresolved).toEqual([]);
  expect(discoverInputClosure(root, ["global-computed.ts"]).unresolved).toEqual([
    "Undeclared input global-computed.ts: globalThis[method](target)",
  ]);
  // A string-literal key is checked as the dotted member it names (#6414 review).
  expect(discoverInputClosure(root, ["literal-fulfill.ts"]).unresolved).toEqual([
    'Undeclared input literal-fulfill.ts: route["fulfill"]({ path: file })',
  ]);
  expect(discoverInputClosure(root, ["literal-read.ts"]).unresolved).toEqual([
    'Undeclared input literal-read.ts: fs["readFileSync"](target)',
  ]);
  // A computed call fails closed unless it goes through a same-file table of
  // functions with no filesystem or process binding in it.
  expect(discoverInputClosure(root, ["dynamic-fulfill.ts"]).unresolved).toEqual([
    "Undeclared input dynamic-fulfill.ts: route[verb]({ path: file })",
  ]);
  expect(discoverInputClosure(root, ["dynamic-import.ts"]).unresolved).toContain(
    'Undeclared input dynamic-import.ts: (await import("node:fs"))[op](p)',
  );
  expect(discoverInputClosure(root, ["local-table.ts"]).unresolved).toEqual([]);
  expect(discoverInputClosure(root, ["shadowed-table.ts"]).unresolved).toEqual([
    "Undeclared input shadowed-table.ts: table[verb]({ path: file })",
  ]);
  for (const file of ["alias-table.ts", "spread-table.ts"])
    expect(discoverInputClosure(root, [file]).unresolved, file).toContain(
      `Undeclared input ${file}: table[k](p)`,
    );
  for (const file of ["require-table.ts", "shorthand-require-table.ts"])
    expect(discoverInputClosure(root, [file]).unresolved, file).toContain(
      `Undeclared input ${file}: loaders[name](path)`,
    );
  expect(discoverInputClosure(root, ["read-table.ts"]).unresolved).toContain(
    "Undeclared input read-table.ts: table[kind](p)",
  );
});
