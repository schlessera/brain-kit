import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createFingerprintMemo,
  FINGERPRINT_FILE,
  inputFingerprint,
  isFresh,
  outputFingerprint,
  PRODUCER_FILES,
  recordFingerprint,
  tsrsInputs,
} from "../build-fingerprint";
import { scriptClosure } from "../../tests/helpers/script-closure";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const write = (root: string, path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

/** ithaca references raft, raft references oar; ui-kit compiles a stylesheet. Compilers are small stand-ins. */
function workspace() {
  const outer = mkdtempSync(join(tmpdir(), "odysseus-fingerprint-"));
  roots.push(outer);
  const root = join(outer, "ithaca-workspace");
  mkdirSync(root);
  write(outer, "compiler.json", JSON.stringify({ compilerOptions: { strict: true } }));
  symlinkSync("../compiler.json", join(root, "tsconfig.json"));
  write(root, "bun.lock", "{}\n");
  for (const file of PRODUCER_FILES) write(root, file, `// ${file}\n`);
  for (const { name, files } of tsrsInputs(join(import.meta.dir, "../.."))) {
    if (name === "launcher") continue;
    for (const file of files) {
      const path = `node_modules/${name}/${file}`;
      write(root, path, file === "package.json" ? "{}" : `// ${file}\n`);
      if (file === "tsrs" || file === "tsrs.exe") chmodSync(join(root, path), 0o755);
    }
  }
  for (const file of ["package.json", "dist/index.mjs"])
    write(root, `node_modules/@tailwindcss/cli/${file}`, `// tailwind ${file}\n`);
  write(root, "node_modules/.bin/tsrs", "#!/bin/sh\n");
  chmodSync(join(root, "node_modules/.bin/tsrs"), 0o755);
  write(root, "node_modules/.bin/tailwindcss", "#!/bin/sh\n");
  const pkg = (dir: string, references: string[]) => {
    write(
      root,
      `packages/${dir}/package.json`,
      JSON.stringify({ name: `@odysseus/${dir}`, version: "1.0.0" }),
    );
    write(
      root,
      `packages/${dir}/tsconfig.build.json`,
      JSON.stringify({
        extends: "../../tsconfig.json",
        references: references.map((ref) => ({ path: `../${ref}/tsconfig.build.json` })),
      }),
    );
    write(root, `packages/${dir}/src/index.ts`, `export const name = ${JSON.stringify(dir)};\n`);
    write(root, `packages/${dir}/dist/index.js`, `export const name = ${JSON.stringify(dir)};\n`);
    write(root, `packages/${dir}/dist/index.d.ts`, "export declare const name: string;\n");
    write(root, `packages/${dir}/tsconfig.build.tsbuildinfo`, "{}\n");
  };
  pkg("oar", []);
  pkg("raft", ["oar"]);
  pkg("ithaca", ["raft"]);
  pkg("ui-kit", []);
  return { root, outer };
}

test("the producer list is the builder's script closure", () => {
  expect<string[]>([...PRODUCER_FILES]).toEqual(scriptClosure(["scripts/build.ts"]));
});

test("an unchanged package keeps its fingerprints, and a recorded one matches", () => {
  const { root } = workspace();
  const inputs = inputFingerprint(root, "ithaca", root);
  expect(inputs).toMatch(/^[0-9a-f]{32}$/);
  expect(inputFingerprint(root, "ithaca", root)).toBe(inputs);
  expect(
    isFresh(root, "ithaca", inputFingerprint(root, "ithaca", root)),
    "NO_RECORD_IS_STALE",
  ).toBe(false);
  recordFingerprint(root, "ithaca", inputs);
  expect(isFresh(root, "ithaca", inputFingerprint(root, "ithaca", root)), "RECORD_MATCHES").toBe(
    true,
  );
});

test.each([
  [
    "SOURCE_EDITED",
    (root: string) =>
      write(root, "packages/ithaca/src/index.ts", "export const name = 'Telemachus';\n"),
  ],
  ["SOURCE_ADDED", (root: string) => write(root, "packages/ithaca/src/new.ts", "export {};\n")],
  ["SOURCE_DELETED", (root: string) => rmSync(join(root, "packages/ithaca/src/index.ts"))],
  [
    "MANIFEST",
    (root: string) =>
      write(
        root,
        "packages/ithaca/package.json",
        JSON.stringify({ name: "@odysseus/ithaca", version: "2.0.0" }),
      ),
  ],
  [
    "BUILD_CONFIG",
    (root: string) =>
      write(
        root,
        "packages/ithaca/tsconfig.build.json",
        JSON.stringify({
          extends: "../../tsconfig.json",
          references: [{ path: "../raft/tsconfig.build.json" }],
          compilerOptions: { removeComments: true },
        }),
      ),
  ],
  [
    "EXTENDED_CONFIG_THROUGH_ALIAS",
    (_root: string, outer: string) =>
      write(outer, "compiler.json", JSON.stringify({ compilerOptions: { strict: false } })),
  ],
  [
    "REFERENCE_DECLARATIONS",
    (root: string) =>
      write(root, "packages/raft/dist/index.d.ts", "export declare const name: 'raft';\n"),
  ],
  [
    "TRANSITIVE_REFERENCE_DECLARATIONS",
    (root: string) => write(root, "packages/oar/dist/extra.d.ts", "export {};\n"),
  ],
  [
    "REFERENCE_MANIFEST",
    (root: string) =>
      write(
        root,
        "packages/raft/package.json",
        JSON.stringify({ name: "@odysseus/raft", version: "1.0.0", exports: {} }),
      ),
  ],
  ["LOCK", (root: string) => write(root, "bun.lock", '{"lockfileVersion":2}\n')],
  ["TSRS_LAUNCHER", (root: string) => write(root, "node_modules/.bin/tsrs", "#!/bin/sh\nexit 0\n")],
  [
    "COMPILER_CONTENTS",
    (root: string) => write(root, "node_modules/tsrs/lib/getExePath.js", "// patched\n"),
  ],
  ...PRODUCER_FILES.map(
    (file) => [`PRODUCER:${file}`, (root: string) => write(root, file, "// changed\n")] as const,
  ),
] as const)("%s changes the input fingerprint", (_label, change) => {
  const { root, outer } = workspace();
  const before = inputFingerprint(root, "ithaca", root);
  expect(before).not.toBeNull();
  change(root, outer);
  const after = inputFingerprint(root, "ithaca", root);
  expect(after).not.toBeNull();
  expect(after).not.toBe(before);
});

test("a referenced package's JavaScript is not an input; only its declarations and manifest are", () => {
  const { root } = workspace();
  const before = inputFingerprint(root, "ithaca", root);
  expect(before).not.toBeNull();
  write(root, "packages/raft/dist/index.js", "export const name = 'body only';\n");
  expect(inputFingerprint(root, "ithaca", root)).toBe(before);
});

test("the Tailwind CLI is an input of the stylesheet packages only", () => {
  const { root } = workspace();
  const ithaca = inputFingerprint(root, "ithaca", root);
  expect(ithaca).not.toBeNull();
  for (const [file, contents] of [
    ["node_modules/@tailwindcss/cli/dist/index.mjs", "// patched\n"],
    ["node_modules/.bin/tailwindcss", "#!/bin/sh\nexit 0\n"],
  ] as const) {
    const before = inputFingerprint(root, "ui-kit", root);
    expect(before, file).not.toBeNull();
    write(root, file, contents);
    const after = inputFingerprint(root, "ui-kit", root);
    expect(after, file).not.toBeNull();
    expect(after, file).not.toBe(before);
    expect(inputFingerprint(root, "ithaca", root), file).toBe(ithaca);
  }
});

test.each([
  ["OUTPUT_EDITED", (root: string) => write(root, "packages/ithaca/dist/index.js", "stale\n")],
  ["OUTPUT_ADDED", (root: string) => write(root, "packages/ithaca/dist/extra.js", "stale\n")],
  ["OUTPUT_DELETED", (root: string) => rmSync(join(root, "packages/ithaca/dist/index.d.ts"))],
  ["OUTPUT_MODE", (root: string) => chmodSync(join(root, "packages/ithaca/dist/index.js"), 0o755)],
  [
    "BUILD_INFO_EDITED",
    (root: string) =>
      write(root, "packages/ithaca/tsconfig.build.tsbuildinfo", '{"version":"6"}\n'),
  ],
  [
    "BUILD_INFO_DELETED",
    (root: string) => rmSync(join(root, "packages/ithaca/tsconfig.build.tsbuildinfo")),
  ],
] as const)(
  "%s changes the output fingerprint and makes a recorded package stale",
  (_label, change) => {
    const { root } = workspace();
    recordFingerprint(root, "ithaca", inputFingerprint(root, "ithaca", root));
    const before = outputFingerprint(root, "ithaca");
    expect(before).not.toBeNull();
    change(root);
    const after = outputFingerprint(root, "ithaca");
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
    expect(isFresh(root, "ithaca", inputFingerprint(root, "ithaca", root))).toBe(false);
  },
);

test.each([
  [
    "NO_SOURCE_TREE",
    (root: string) => rmSync(join(root, "packages/ithaca/src"), { recursive: true }),
    "inputs",
  ],
  [
    "MALFORMED_CONFIG",
    (root: string) => write(root, "packages/ithaca/tsconfig.build.json", "{"),
    "inputs",
  ],
  [
    "UNRESOLVABLE_COMPILER",
    (root: string) => rmSync(join(root, "node_modules/tsrs"), { recursive: true }),
    "inputs",
  ],
  [
    "MISSING_REFERENCE_OUTPUT",
    (root: string) => rmSync(join(root, "packages/oar/dist"), { recursive: true }),
    "inputs",
  ],
  [
    "SYMLINK_IN_SOURCES",
    (root: string) => symlinkSync("index.ts", join(root, "packages/ithaca/src/alias.ts")),
    "inputs",
  ],
  [
    "SYMLINK_IN_OUTPUTS",
    (root: string) => symlinkSync("index.js", join(root, "packages/ithaca/dist/alias.js")),
    "outputs",
  ],
  [
    "NO_DIST",
    (root: string) => rmSync(join(root, "packages/ithaca/dist"), { recursive: true }),
    "outputs",
  ],
] as const)("%s yields no fingerprint, so the package rebuilds", (_label, change, side) => {
  const { root } = workspace();
  recordFingerprint(root, "ithaca", inputFingerprint(root, "ithaca", root));
  expect(isFresh(root, "ithaca", inputFingerprint(root, "ithaca", root))).toBe(true);
  change(root);
  expect(
    side === "inputs" ? inputFingerprint(root, "ithaca", root) : outputFingerprint(root, "ithaca"),
  ).toBeNull();
  expect(isFresh(root, "ithaca", inputFingerprint(root, "ithaca", root))).toBe(false);
});

test.each([
  ["MALFORMED_RECORD", "{"],
  [
    "OTHER_FORMAT",
    (record: string) => record.replace("brain-build-fingerprint/2", "brain-build-fingerprint/1"),
  ],
  [
    "MISSING_FIELD",
    (record: string) => JSON.stringify({ ...JSON.parse(record), outputs: undefined }),
  ],
] as const)("%s in the recorded fingerprint is never trusted", (_label, change) => {
  const { root } = workspace();
  recordFingerprint(root, "ithaca", inputFingerprint(root, "ithaca", root));
  const path = join(root, "packages/ithaca", FINGERPRINT_FILE);
  const original = readFileSync(path, "utf8");
  const damaged = typeof change === "string" ? change : change(original);
  expect(damaged).not.toBe(original);
  writeFileSync(path, damaged);
  expect(isFresh(root, "ithaca", inputFingerprint(root, "ithaca", root))).toBe(false);
});

test("per-run fingerprint memo matches unmemoized hashes and invalidates rebuilt references", () => {
  const { root } = workspace();
  const memo = createFingerprintMemo();
  for (const dir of ["oar", "raft", "ithaca", "ui-kit"]) {
    const fresh = inputFingerprint(root, dir, root);
    expect(fresh, dir).not.toBeNull();
    expect(inputFingerprint(root, dir, root, memo), `MEMO_MATCHES_${dir}`).toBe(fresh);
  }
  const before = inputFingerprint(root, "ithaca", root, memo);
  write(root, "packages/raft/dist/index.d.ts", "export declare const name: number;\n");
  memo.invalidate("raft");
  const after = inputFingerprint(root, "ithaca", root, memo);
  expect(after).not.toBeNull();
  expect(after, "INVALIDATED_REFERENCE_HASHES_FRESH").toBe(inputFingerprint(root, "ithaca", root));
  expect(after, "INVALIDATED_REFERENCE_CHANGES_HASH").not.toBe(before);
});
