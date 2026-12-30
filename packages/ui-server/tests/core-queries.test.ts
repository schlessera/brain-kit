import { requireCore } from "../src/core-peer";
import { coreMetadata, storageReferences } from "../src/storage/process";
import { tempDirs } from "../../../tests/helpers/temp";
import { inProcessPlanner } from "../src/brain/application";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createRequire } from "module";
import { join } from "path";
import { createRecordingObservability } from "../src/observability";
import {
  CORE_QUERIES_RANGE,
  createCoreQueryAccess,
  setCoreModuleLoaderForTesting,
  type CoreModuleLoader,
} from "../src/core-queries";

const real = createRequire(import.meta.url);
const realEntry = real("@schlessera/brain/queries") as Record<string, unknown>;

interface Staged {
  manifest?: { name?: unknown; version?: unknown } | Error;
  manifestPath?: string;
  entryPath?: string | Error;
  entry?: Record<string, unknown> | Error;
}

/** A loader that serves a staged installation and counts what it was asked. */
function staged(stage: Staged) {
  const calls: string[] = [];
  const loader: CoreModuleLoader = {
    resolve(specifier) {
      calls.push(`resolve ${specifier}`);
      if (specifier.endsWith("/package.json")) {
        if (stage.manifest === undefined)
          throw Object.assign(new Error("Cannot find package"), { code: "MODULE_NOT_FOUND" });
        return stage.manifestPath ?? "/opt/odysseus/node_modules/@schlessera/brain/package.json";
      }
      if (stage.entryPath instanceof Error) throw stage.entryPath;
      return stage.entryPath ?? "/opt/odysseus/node_modules/@schlessera/brain/src/queries/index.ts";
    },
    load(specifier) {
      calls.push(`load ${specifier}`);
      const value = specifier.endsWith("/package.json") ? stage.manifest : stage.entry;
      if (value instanceof Error) throw value;
      return value;
    },
  };
  return { loader, calls };
}

const COMPLETE = { ...realEntry };
const OK_MANIFEST = { name: "@schlessera/brain", version: "0.40.0" };

afterEach(() => setCoreModuleLoaderForTesting(null));

function access(stage: Staged) {
  const { loader, calls } = staged(stage);
  setCoreModuleLoaderForTesting(() => loader);
  const observability = createRecordingObservability();
  const log = observability.logger("core-queries");
  return { access: createCoreQueryAccess({ log }), calls, observability };
}

describe("core query capability resolution", () => {
  test("the workspace's real core resolves with every graph and voice operation", () => {
    const resolved = createCoreQueryAccess();
    const graph = resolved.graph();
    const voice = resolved.voice();
    expect(graph.ok).toBe(true);
    expect(voice.ok).toBe(true);
    if (!graph.ok || !voice.ok) return;
    // The functions are core's own, not wrappers or copies.
    expect(graph.queries.readGraphMeta).toBe(realEntry.readGraphMeta as never);
    expect(voice.queries.readVoiceVocabulary).toBe(realEntry.readVoiceVocabulary as never);
  });

  test("a usable staged installation exposes exactly its validated functions", () => {
    const { access: a } = access({ manifest: OK_MANIFEST, entry: COMPLETE });
    const graph = a.graph();
    expect(graph.ok).toBe(true);
    if (!graph.ok) return;
    expect(Object.keys(graph.queries).sort()).toEqual([
      "readGraphClusters",
      "readGraphDiscovery",
      "readGraphMaintenance",
      "readGraphMeta",
      "readGraphNeighborhood",
    ]);
  });

  const refusals: [string, Staged, string][] = [
    ["absent package", {}, "not_installed"],
    [
      "package without the ./queries entry",
      {
        manifest: OK_MANIFEST,
        entryPath: Object.assign(new Error("not exported"), {
          code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
        }),
      },
      "not_installed",
    ],
    [
      "another package's manifest",
      { manifest: { name: "@odysseus/brain", version: "0.40.0" }, entry: COMPLETE },
      "identity_mismatch",
    ],
    [
      "an entry outside the manifest's package",
      { manifest: OK_MANIFEST, entryPath: "/opt/ithaca/queries/index.ts", entry: COMPLETE },
      "identity_mismatch",
    ],
    [
      "a release before the query entry",
      { manifest: { ...OK_MANIFEST, version: "0.39.0" }, entry: COMPLETE },
      "version_unsupported",
    ],
    [
      "an unchecked major line",
      { manifest: { ...OK_MANIFEST, version: "1.0.0" }, entry: COMPLETE },
      "version_unsupported",
    ],
    [
      "a manifest without a version",
      { manifest: { name: "@schlessera/brain" }, entry: COMPLETE },
      "version_unsupported",
    ],
    ["an unreadable manifest", { manifest: new Error("EACCES /opt/odysseus") }, "load_failed"],
    [
      "an entry that throws while loading",
      { manifest: OK_MANIFEST, entry: new Error("SyntaxError at /opt/odysseus") },
      "load_failed",
    ],
    [
      "an entry lacking a graph operation",
      { manifest: OK_MANIFEST, entry: { ...COMPLETE, readGraphDiscovery: undefined } },
      "operation_missing",
    ],
  ];
  for (const [name, stage, reason] of refusals) {
    test(`refuses ${name} as ${reason}`, () => {
      const { access: a } = access(stage);
      expect(a.graph()).toEqual({ ok: false, reason } as never);
    });
  }

  test("each feature checks only the operations it calls", () => {
    const { access: a } = access({
      manifest: OK_MANIFEST,
      entry: { ...COMPLETE, readVoiceVocabulary: undefined },
    });
    expect(a.graph().ok).toBe(true);
    expect(a.voice()).toEqual({ ok: false, reason: "operation_missing" });
  });

  test("resolution is lazy, happens once per access, and reports each feature once without paths", () => {
    const {
      access: a,
      calls,
      observability,
    } = access({ manifest: { ...OK_MANIFEST, version: "0.39.0" }, entry: COMPLETE });
    expect(calls).toEqual([]);
    for (let i = 0; i < 3; i++) {
      expect(a.graph().ok).toBe(false);
      expect(a.voice().ok).toBe(false);
    }
    expect(calls).toEqual([
      "resolve @schlessera/brain/package.json",
      "resolve @schlessera/brain/queries",
      "load @schlessera/brain/package.json",
    ]);
    const warnings = observability.logs.find({ severity: "WARN" });
    expect(warnings).toHaveLength(2);
    for (const warning of warnings) {
      expect(warning.attributes).toEqual({
        "core.reason": "version_unsupported",
        "core.required": CORE_QUERIES_RANGE,
        "core.version": "0.39.0",
      });
      expect(JSON.stringify(warning)).not.toContain("/opt/");
    }
  });

  test("a second access resolves afresh", () => {
    const { loader, calls } = staged({ manifest: OK_MANIFEST, entry: COMPLETE });
    setCoreModuleLoaderForTesting(() => loader);
    createCoreQueryAccess().graph();
    createCoreQueryAccess().graph();
    expect(calls.filter((c) => c === "load @schlessera/brain/queries")).toHaveLength(2);
  });

  test("the documented range is the one the manifest metadata advertises", async () => {
    const manifest = await Bun.file(join(import.meta.dir, "../package.json")).json();
    expect(manifest.peerDependencies["@schlessera/brain"]).toBe("*");
    expect(manifest.peerDependenciesMeta["@schlessera/brain"]).toEqual({ optional: true });
    expect(CORE_QUERIES_RANGE).toBe(">=0.40.0 <1.0.0");
    // The workspace's own core is inside the range it is shipped with.
    expect(
      Bun.semver.satisfies(
        (real("@schlessera/brain/package.json") as { version: string }).version,
        CORE_QUERIES_RANGE,
      ),
    ).toBe(true);
  });
});

const tempDir = tempDirs();
async function brainRoot() {
  const root = tempDir("ithaca-peer-");
  await Bun.write(join(root, "brain.config.ts"), "export default {};");
  return root;
}

describe("optional core operations", () => {
  for (const operation of ["capture", "index"] as const) {
    test(operation + " refuses a queries-only release before calling core", async () => {
      const root = await brainRoot();
      let ran = 0;
      const { calls } = access({
        manifest: OK_MANIFEST,
        entry: { planCapture: () => ran++, indexBrain: () => ran++ },
      });
      const work =
        operation === "capture"
          ? inProcessPlanner.planAdd(
              root,
              { content: "Return to Ithaca" },
              () => null,
              new AbortController().signal,
            )
          : inProcessPlanner.index(root, undefined);
      await expect(work).rejects.toThrow("version_unsupported");
      expect(calls).not.toContain("load @schlessera/brain/host");
      expect(ran).toBe(0);
    });
  }
});

const HOST_MANIFEST = { ...OK_MANIFEST, version: "0.47.0" };
test("the index path checks identity, location, entry and operation before use", async () => {
  const root = await brainRoot();
  const cases: [Staged, string][] = [
    [{}, "not_installed"],
    [{ manifest: { ...HOST_MANIFEST, name: "@odysseus/brain" } }, "identity_mismatch"],
    [{ manifest: HOST_MANIFEST, entryPath: "/opt/ithaca/host.ts" }, "identity_mismatch"],
    [{ manifest: HOST_MANIFEST, entryPath: new Error("not exported") }, "not_installed"],
    [{ manifest: HOST_MANIFEST, entry: { indexBrain: null } }, "operation_missing"],
    [{ manifest: { ...HOST_MANIFEST, version: "1.0.0" } }, "version_unsupported"],
  ];
  for (const [stage, reason] of cases) {
    let calls = 0;
    access({ entry: { indexBrain: () => calls++ }, ...stage });
    await expect(inProcessPlanner.index(root, undefined)).rejects.toThrow(reason);
    expect(calls).toBe(0);
  }
});

// Through 0.43.1 core opened `<brainPath>/brain.db`. 0.44.0 moved it to `.brain-index/` (#2667).
test("a reader from before 0.44 gets the current index, never the stale root-level copy", async () => {
  const root = await brainRoot();
  const { signal } = new AbortController();
  const note = (title: string) => `---\ntitle: ${title}\ntype: note\n---\nThe voyage of Odysseus.\n`;
  await Bun.write(join(root, "notes/ithaca.md"), note("Ithaca"));
  await inProcessPlanner.index(root, signal);
  const current = new Database(join(root, ".brain-index/brain.db"));
  current.run("VACUUM INTO ?", [join(root, "brain.db")]);
  current.close();
  await Bun.write(join(root, "notes/troy.md"), note("Troy"));
  await inProcessPlanner.index(root, signal);

  const seen: Record<string, unknown>[] = [];
  const names = [
    "readGraphMeta",
    "readGraphClusters",
    "readGraphNeighborhood",
    "readGraphDiscovery",
    "readGraphMaintenance",
    "readVoiceVocabulary",
  ] as const;
  const older = (opts: Record<string, unknown>) => {
    seen.push(opts);
    const db = new Database(join(opts.brainPath as string, "brain.db"), { readonly: true });
    try {
      return db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM documents").get()!.n;
    } finally {
      db.close();
    }
  };
  const entry = Object.fromEntries(names.map((name) => [name, older]));
  for (const version of ["0.40.0", "0.41.0", "0.42.1", "0.43.1"]) {
    const { access: a } = access({ manifest: { ...OK_MANIFEST, version }, entry });
    const graph = a.graph();
    const voice = a.voice();
    if (!graph.ok || !voice.ok) throw new Error(`${version} is inside the supported range`);
    const queries = { ...graph.queries, ...voice.queries } as unknown as Record<
      string,
      (opts: object) => unknown
    >;
    expect(Object.keys(queries)).toEqual([...names]);
    for (const name of names) {
      expect({
        version,
        name,
        documents: queries[name]!({ brainPath: root, limit: 7 }),
      }).toEqual({ version, name, documents: 2 });
      expect(seen.at(-1)).toEqual({ brainPath: join(root, ".brain-index"), limit: 7 });
    }
  }
  // From 0.44.0 core resolves the index directory itself.
  const { access: a } = access({ manifest: { ...OK_MANIFEST, version: "0.44.0" }, entry });
  const graph = a.graph();
  expect(graph.ok && graph.queries.readGraphMeta).toBe(older as never);
});

test("older graph support never grants scratch protection or storage access", () => {
  const entry = { ...COMPLETE, pruneScratch: () => {}, readStorageInventory: () => {} };
  for (const [version, scratch, storage] of [
    ["0.41.0", false, false],
    ["0.42.0", true, false],
    ["0.43.1", true, false],
    ["0.44.0", true, true],
  ] as const) {
    const { access: a, calls } = access({ manifest: { ...OK_MANIFEST, version }, entry });
    expect(a.graph().ok).toBe(true);
    expect(a.storage!().ok).toBe(storage);
    expect(a.voice().ok).toBe(true);
    const prune = () => requireCore<typeof entry>("scratch", ["pruneScratch"]);
    const inventory = () => requireCore<typeof entry>("storage", ["readStorageInventory"]);
    if (scratch) expect(prune().pruneScratch).toBe(entry.pruneScratch);
    else expect(prune).toThrow("version_unsupported");
    if (storage) expect(inventory().readStorageInventory).toBe(entry.readStorageInventory);
    else expect(inventory).toThrow("version_unsupported");
    expect(calls.includes("load @schlessera/brain/storage")).toBe(storage);
    expect(calls.includes("load @schlessera/brain/module")).toBe(scratch);
  }
});

test("storage rejects a peer inside content before loading even its manifest", async () => {
  const root = await brainRoot();
  const { calls } = access({
    manifest: HOST_MANIFEST,
    manifestPath: join(root, "package.json"),
    entryPath: join(root, "storage.ts"),
  });
  expect(() =>
    requireCore<{ readStorageInventory(): void }>("storage", ["readStorageInventory"], root),
  ).toThrow("identity_mismatch");
  expect(calls.some((call) => call.startsWith("load "))).toBe(false);
});

test("real peer plans without writing, refreshes the index and serves both isolated storage readers", async () => {
  const root = await brainRoot();
  const { signal } = new AbortController();
  const plan = await inProcessPlanner.planAdd(
    root,
    {
      content: "Return to Ithaca",
      path: "notes/ithaca.md",
    },
    () => null,
    signal,
  );
  expect(plan.path).toBe("notes/ithaca.md");
  expect(plan.content).toContain("Return to Ithaca");
  expect(plan.baseContent).toBeNull();
  expect(await Bun.file(join(root, plan.path)).exists()).toBe(false);
  await Bun.write(join(root, plan.path), plan.content);
  await inProcessPlanner.index(root, signal, [plan.path]);
  const graph = createCoreQueryAccess().graph();
  expect(graph.ok && graph.queries.readGraphMeta({ brainPath: root })).toMatchObject({
    ok: true,
    value: { nodeCount: 1 },
  });
  expect(await coreMetadata(root, [], signal)).toMatchObject({
    schema_version: 1,
    status: "complete",
  });
  expect(await storageReferences(root, "notes/raft.pdf", signal)).toMatchObject({
    ok: true,
    value: { sources: [] },
  });
});
