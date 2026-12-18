import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  diagramInstallationIdentity,
  diagramRuntimePackages,
} from "../diagram-export-installation.mjs";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-native-install-"));
  roots.push(root);
  mkdirSync(join(root, "node_modules/fixture-package"), { recursive: true });
  writeFileSync(
    join(root, "node_modules/fixture-package/package.json"),
    JSON.stringify({ name: "fixture-package", version: "1.0.0" }),
  );
  writeFileSync(
    join(root, "node_modules/fixture-package/index.js"),
    'export const world="Odysseus";',
  );
  return root;
}
test("native installed identity binds complete bytes, modes, additions and names", () => {
  const root = fixture(),
    base = diagramInstallationIdentity(root);
  writeFileSync(
    join(root, "node_modules/fixture-package/index.js"),
    'export const world="Ithaca";',
  );
  expect(diagramInstallationIdentity(root).sha256).not.toBe(base.sha256);
  writeFileSync(
    join(root, "node_modules/fixture-package/index.js"),
    'export const world="Odysseus";',
  );
  expect(diagramInstallationIdentity(root)).toEqual(base);
  chmodSync(join(root, "node_modules/fixture-package/index.js"), 0o755);
  expect(diagramInstallationIdentity(root).sha256).not.toBe(base.sha256);
  chmodSync(join(root, "node_modules/fixture-package/index.js"), 0o644);
  writeFileSync(join(root, "node_modules/fixture-package/added.js"), "export const extra=true;");
  expect(diagramInstallationIdentity(root).sha256).not.toBe(base.sha256);
});
test("an allowlisted identity hashes packages in the directory identity's order", () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-native-install-"));
  roots.push(root);
  // One scope is a prefix of another: directory order lists @aws/a first, a
  // plain name sort lists @aws-sdk/b first.
  for (const name of ["@aws/a", "@aws-sdk/b"]) {
    mkdirSync(join(root, "node_modules", name), { recursive: true });
    writeFileSync(
      join(root, "node_modules", name, "package.json"),
      JSON.stringify({ name, version: "1.0.0" }),
    );
    writeFileSync(join(root, "node_modules", name, "index.js"), 'export const ship="Argo";');
  }
  expect(diagramInstallationIdentity(root, new Set(["@aws/a", "@aws-sdk/b"]))).toEqual(
    diagramInstallationIdentity(root),
  );
});

test("native installed identity is stable through independent snapshot package links", () => {
  const root = fixture(),
    snapshot = mkdtempSync(join(tmpdir(), "odysseus-native-snapshot-"));
  roots.push(snapshot);
  mkdirSync(join(snapshot, "node_modules"));
  symlinkSync(
    join(root, "node_modules/fixture-package"),
    join(snapshot, "node_modules/fixture-package"),
    "dir",
  );
  expect(diagramInstallationIdentity(snapshot)).toEqual(diagramInstallationIdentity(root));
});
test("native installed identity binds package alias and rejects escaping nested links", () => {
  const root = fixture(),
    base = diagramInstallationIdentity(root);
  symlinkSync("./index.js", join(root, "node_modules/fixture-package/local.js"));
  expect(diagramInstallationIdentity(root).sha256).not.toBe(base.sha256);
  writeFileSync(join(root, "outside.js"), "export const outside=true;");
  symlinkSync("../../outside.js", join(root, "node_modules/fixture-package/escape.js"));
  expect(() => diagramInstallationIdentity(root)).toThrow("Unsupported native dependency alias");
});
test("native installed identity excludes only roots omitted by the actual materializer", () => {
  const root = fixture(),
    base = diagramInstallationIdentity(root);
  mkdirSync(join(root, "node_modules/.cache"));
  writeFileSync(join(root, "node_modules/.cache/data"), "generated unused cache");
  mkdirSync(join(root, "node_modules/@schlessera/brain"), { recursive: true });
  writeFileSync(
    join(root, "node_modules/@schlessera/brain/source"),
    "workspaces are independently owned source inputs",
  );
  expect(diagramInstallationIdentity(root)).toEqual(base);
});

test("native dependency aliases cannot mix different installation origins with identical bytes", () => {
  const root = fixture(),
    other = fixture();
  cpSync(join(root, "node_modules/fixture-package"), join(root, "node_modules/second-package"), {
    recursive: true,
  });
  writeFileSync(
    join(root, "node_modules/second-package/package.json"),
    JSON.stringify({ name: "second-package", version: "1.0.0" }),
  );
  cpSync(join(root, "node_modules/second-package"), join(other, "node_modules/second-package"), {
    recursive: true,
  });
  rmSync(join(root, "node_modules/second-package"), { recursive: true });
  symlinkSync(
    join(other, "node_modules/second-package"),
    join(root, "node_modules/second-package"),
    "dir",
  );
  expect(() => diagramInstallationIdentity(root)).toThrow("NATIVE_DEPENDENCY_ORIGIN_CHANGED");
});

test("diagramRuntimePackages resolves only transitive runtime deps and linux/x64/glibc optional binaries", () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-native-runtime-"));
  roots.push(root);
  const pkg = (rel: string, manifest: Record<string, unknown>) => {
    const dir = join(root, rel);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
  };
  pkg("packages/core", {
    name: "@schlessera/brain",
    version: "1.0.0",
    dependencies: { "runtime-dep": "^1.0.0", "@schlessera/brain-common": "workspace:*" },
    devDependencies: { vitest: "^4.0.0" },
  });
  pkg("node_modules/playwright", {
    name: "playwright",
    version: "1.0.0",
    dependencies: { "playwright-core": "1.0.0" },
  });
  pkg("node_modules/playwright-core", { name: "playwright-core", version: "1.0.0" });
  pkg("node_modules/runtime-dep", {
    name: "runtime-dep",
    version: "1.0.0",
    dependencies: { "transitive-dep": "1.0.0" },
    optionalDependencies: {
      "native-gnu": "1.0.0",
      "native-musl": "1.0.0",
      "native-darwin": "1.0.0",
      "optional-toolkit": "1.0.0",
    },
  });
  pkg("node_modules/transitive-dep", { name: "transitive-dep", version: "1.0.0" });
  pkg("node_modules/native-gnu", {
    name: "native-gnu",
    version: "1.0.0",
    os: ["linux"],
    cpu: ["x64"],
    libc: ["glibc"],
  });
  pkg("node_modules/native-musl", {
    name: "native-musl",
    version: "1.0.0",
    os: ["linux"],
    cpu: ["x64"],
    libc: ["musl"],
  });
  pkg("node_modules/native-darwin", {
    name: "native-darwin",
    version: "1.0.0",
    os: ["darwin"],
    cpu: ["arm64"],
  });
  pkg("node_modules/optional-toolkit", { name: "optional-toolkit", version: "1.0.0" });
  pkg("node_modules/vitest", { name: "vitest", version: "4.0.0" });

  const closure = diagramRuntimePackages(root, ["core"]);
  expect([...closure].sort()).toEqual([
    "native-gnu",
    "playwright",
    "playwright-core",
    "runtime-dep",
    "transitive-dep",
  ]);
  const full = diagramInstallationIdentity(root);
  const filtered = diagramInstallationIdentity(root, closure);
  expect(filtered.packages).toBe(5);
  expect(full.packages).toBe(9);
  expect(filtered.sha256).not.toBe(full.sha256);
});
