import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { checkExtensionImports, lintGate, sharedEntries } from "../checks/check-extension-imports";

const ROOT = resolve(import.meta.dir, "../..");
const shared = sharedEntries(readFileSync(join(ROOT, "packages/common/package.json"), "utf8"));
const EXTENSIONS = [
  "packages/module-travel/src/route-gpx.ts",
  "packages/ui-backend-claude/src/deep/forwarder.ts",
];
const check = (source: string, file = EXTENSIONS[0]!) =>
  checkExtensionImports(source, file, shared);

test.each(EXTENSIONS)("%s: every form that names a private entry is refused", (file) => {
  for (const line of [
    'import { hostOf } from "@schlessera/brain-scrape/internal";',
    'import type { WorkerDataTree } from "@schlessera/brain-host-runtime/internal";',
    'import { brainReadDefinitions } from "@schlessera/brain/internal/read-definitions";',
    'import "@schlessera/brain/internal";',
    'export { MAX_ROUTE_BYTES } from "@schlessera/brain-geo/internal";',
    'export * from "@schlessera/brain-ui-sdk/internal/client";',
    'export type { Tree } from "@schlessera/brain-host-runtime/internal";',
    'const sdk = await import("@schlessera/brain-ui-sdk/internal");',
    "const sdk = await import(`@schlessera/brain-ui-sdk/internal`);",
    'type Sdk = typeof import("@schlessera/brain-ui-sdk/internal");',
    'type Tree = import("@schlessera/brain-host-runtime/internal").WorkerDataTree;',
    'import scrape = require("@schlessera/brain-scrape/internal");',
    'const entry = import.meta.resolve("@schlessera/brain/internal");',
    String.raw`import { x } from "@schlessera/brain/\internal";`,
    String.raw`import { x } from "@schlessera/brain/\x69nternal";`,
  ])
    expect(check(line, file), line).toHaveLength(1);
});

test("a finding names the file, the line and the entry", () => {
  expect(
    check('\nexport { MAX_ROUTE_BYTES } from "@schlessera/brain-geo/internal";')[0],
  ).toStartWith("packages/module-travel/src/route-gpx.ts:2: @schlessera/brain-geo/internal — ");
});

test("only the internal entries brain-common exports are shared", () => {
  expect(shared.size).toBeGreaterThan(10);
  for (const entry of shared) {
    expect(entry).toStartWith("@schlessera/brain-common/internal/");
    for (const file of EXTENSIONS)
      expect(check(`import { x } from "${entry}";`, file), entry).toEqual([]);
    // The same subpath of another package is private.
    const elsewhere = entry.replace("brain-common", "brain-ui-sdk");
    expect(check(`import { x } from "${elsewhere}";`), elsewhere).toHaveLength(1);
  }
  for (const entry of [
    "@schlessera/brain-common/internal",
    "@schlessera/brain-common/internal/not-exported",
    "@schlessera/brain-common-x/internal/frontmatter",
  ])
    expect(check(`import { x } from "${entry}";`), entry).toHaveLength(1);
});

test("public entries, own files, comments and prose are allowed", () => {
  expect(
    check(
      [
        'import { hostOf } from "@schlessera/brain-scrape";',
        'import { local } from "./internal/local.js";',
        'import { definitions } from "@schlessera/brain/read-definitions";',
        '// import { x } from "@schlessera/brain/internal";',
        'const note = "see @schlessera/brain/internal for more";',
        'const other = "@schlessera/brain/internals";',
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("packages that are one product, and an extension's own tests, are outside the rule", () => {
  const line = 'import { x } from "@schlessera/brain-host-runtime/internal";';
  for (const file of [
    "packages/ui-server/src/ws/host.ts",
    "packages/ui-react/src/lib/x.ts",
    "packages/ui-backend-pi/tests/worker.test.ts",
    "packages/module-jobs/tests/enrichment.test.ts",
  ])
    expect(check(line, file), file).toEqual([]);
});

let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});
function gate(files: Record<string, string>) {
  root = mkdtempSync(join(tmpdir(), "extension-imports-"));
  const manifest = JSON.stringify({ exports: { "./internal/frontmatter": "./frontmatter.ts" } });
  for (const [file, text] of Object.entries({
    "packages/common/package.json": manifest,
    ...files,
  })) {
    mkdirSync(join(root, dirname(file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const { log, error } = console;
  console.log = console.error = () => {};
  try {
    return lintGate(root);
  } finally {
    console.log = log;
    console.error = error;
  }
}

test("the gate scans both extension families, and refuses to pass when one is missing", () => {
  const ok = 'import { parse } from "@schlessera/brain-common/internal/frontmatter";\n';
  const bad = 'export * from "@schlessera/brain/internal";\n';
  const [module, backend] = ["packages/module-raft/src/a.ts", "packages/ui-backend-oar/src/a.tsx"];
  const clean = { [module]: ok, [backend]: ok };
  expect(gate(clean), "CLEAN_TREE").toBe(0);
  rmSync(root, { recursive: true, force: true });
  expect(gate({ ...clean, [module]: bad }), "MODULE_SCANNED").toBe(1);
  rmSync(root, { recursive: true, force: true });
  expect(gate({ ...clean, [backend]: bad }), "BACKEND_SCANNED").toBe(1);
  rmSync(root, { recursive: true, force: true });
  expect(gate({ [module]: ok }), "NO_BACKEND_FILES").toBe(1);
  rmSync(root, { recursive: true, force: true });
  expect(gate({ [backend]: ok }), "NO_MODULE_FILES").toBe(1);
});
