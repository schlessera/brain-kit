import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfiguredModule } from "@schlessera/brain-ui-sdk";
import type { BrainClient } from "../src/brain/client.js";
import type { HostBoundary } from "../src/brain/host-boundary.js";
import { createModuleMetadataCache } from "../src/brain/module-cache.js";
import { createBrainRoutes } from "../src/routes/brain.js";
import { createModuleRoutes } from "../src/routes/modules.js";
import { createSkillRoutes } from "../src/routes/skills.js";
import type { KeytermSettings } from "../src/voice/keyterm-builder.js";

function tempBrain(): string {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-module-cache-"));
  writeFileSync(
    join(dir, "brain.config.json"),
    JSON.stringify({ modules: { "@schlessera/brain-module-voyages": {} } }),
  );
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name: "ithaca-brain",
      dependencies: { "@schlessera/brain-module-voyages": "1.0.0" },
    }),
  );
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".bin", "brain"), "#!/bin/sh\necho 0.45.0\n");
  chmodSync(join(dir, "node_modules", ".bin", "brain"), 0o755);
  mkdirSync(join(dir, ".git", "refs", "heads"), { recursive: true });
  writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(
    join(dir, ".git", "refs", "heads", "main"),
    "1111111111111111111111111111111111111111\n",
  );
  return dir;
}

const sampleModule: ConfiguredModule = {
  name: "voyages",
  key: "@schlessera/brain-module-voyages",
  description: "Routes, landfalls and crews of Ithaca.",
  state: "active",
  settings: true,
};

function sampleSnapshot(revision = '"rev-1"', limit = 3) {
  return {
    module: "voyages",
    key: "@schlessera/brain-module-voyages",
    state: "active",
    canBeDormant: true,
    dormancyReason: null,
    schema: { type: "object", properties: { limit: { type: "number" } } },
    values: { limit },
    inherited: { limit: 3 },
    overrides: limit === 3 ? {} : { limit },
    provenance: { limit: limit === 3 ? "brain-config" : "saved" },
    inheritedProvenance: { limit: "brain-config" },
    revision,
    notes: [],
    ui: { fields: [], actions: [], migration: null },
  };
}

function makeGate<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("createModuleMetadataCache", () => {
  test("caches list and settings hits, returns isolated clones, and coalesces concurrent callers", async () => {
    const brainPath = tempBrain();
    try {
      let listCalls = 0;
      let settingsCalls = 0;
      const listGate = makeGate<{ enabled: ConfiguredModule[]; available: unknown[] }>();
      const settingsGate = makeGate<unknown>();

      const brain: Pick<BrainClient, "modules" | "moduleSettings"> = {
        modules: async () => {
          listCalls++;
          return listGate.promise;
        },
        moduleSettings: async () => {
          settingsCalls++;
          return settingsGate.promise;
        },
      };

      const cache = createModuleMetadataCache(brain, brainPath);
      const listA = cache.list();
      const listB = cache.list();
      expect(listCalls).toBe(1);
      listGate.resolve({ enabled: [sampleModule], available: [] });
      const [firstList, secondList] = await Promise.all([listA, listB]);
      expect(firstList.enabled).toEqual([sampleModule]);
      expect(secondList.enabled).toEqual([sampleModule]);

      // Mutating a returned object must not corrupt the cached entry.
      firstList.enabled[0]!.description = "corrupted";
      const cachedList = await cache.list();
      expect(listCalls).toBe(1);
      expect(cachedList.enabled[0]!.description).toBe(sampleModule.description);

      const settingsA = cache.settings("voyages");
      const settingsB = cache.settings("voyages");
      expect(settingsCalls).toBe(1);
      settingsGate.resolve(sampleSnapshot());
      const [firstSettings, secondSettings] = await Promise.all([settingsA, settingsB]);
      expect((firstSettings as { revision: string }).revision).toBe('"rev-1"');
      expect((secondSettings as { revision: string }).revision).toBe('"rev-1"');

      (firstSettings as { revision: string }).revision = '"mutated"';
      const cachedSettings = (await cache.settings("voyages")) as { revision: string };
      expect(settingsCalls).toBe(1);
      expect(cachedSettings.revision).toBe('"rev-1"');
    } finally {
      rmSync(brainPath, { recursive: true, force: true });
    }
  });

  test("preserves exact per-waiter AbortSignal cancellation semantics", async () => {
    const brainPath = tempBrain();
    try {
      let calls = 0;
      let lastSignal: AbortSignal | undefined;
      let currentGate = makeGate<{ enabled: ConfiguredModule[]; available: unknown[] }>();

      const brain: Pick<BrainClient, "modules" | "moduleSettings"> = {
        modules: async (opts) => {
          calls++;
          lastSignal = opts?.signal;
          const gate = currentGate;
          return new Promise((resolve, reject) => {
            opts?.signal?.addEventListener(
              "abort",
              () => reject(opts.signal?.reason ?? new DOMException("Aborted", "AbortError")),
              { once: true },
            );
            void gate.promise.then(resolve, reject);
          });
        },
      };

      const cache = createModuleMetadataCache(brain, brainPath);

      // 1. Pre-aborted signal rejects immediately without calling brain.modules.
      const preAborted = new AbortController();
      preAborted.abort(new DOMException("Pre-aborted", "AbortError"));
      await expect(cache.list({ signal: preAborted.signal })).rejects.toThrow("Pre-aborted");
      expect(calls).toBe(0);

      // 2. Single caller abort cancels the underlying brain.modules signal.
      const single = new AbortController();
      const singlePromise = cache.list({ signal: single.signal });
      expect(calls).toBe(1);
      expect(lastSignal?.aborted).toBe(false);
      single.abort(new DOMException("Single cancelled", "AbortError"));
      await expect(singlePromise).rejects.toThrow("Single cancelled");
      expect(lastSignal?.aborted).toBe(true);

      // 3. One of two concurrent callers aborting rejects only that caller; the other succeeds.
      currentGate = makeGate();
      const first = new AbortController();
      const second = new AbortController();
      const p1 = cache.list({ signal: first.signal });
      const p2 = cache.list({ signal: second.signal });
      expect(calls).toBe(2);
      first.abort(new DOMException("First cancelled", "AbortError"));
      await expect(p1).rejects.toThrow("First cancelled");
      expect(lastSignal?.aborted).toBe(false);
      currentGate.resolve({ enabled: [sampleModule], available: [] });
      const result = await p2;
      expect(result.enabled).toEqual([sampleModule]);

      // 4. Aborting the last waiter after admission (when the worker ignores abort and must drain)
      // holds both the caller promise and cache.drain() until the worker settles.
      const admittedGate = makeGate<{ enabled: ConfiguredModule[]; available: unknown[] }>();
      const admittedBrain: Pick<BrainClient, "modules" | "moduleSettings"> = {
        modules: async () => admittedGate.promise,
      };
      const admittedCache = createModuleMetadataCache(admittedBrain, brainPath);
      const disconnect = new AbortController();
      let callerSettled = false;
      let drained = false;
      const callerPromise = admittedCache.list({ signal: disconnect.signal }).catch((err) => {
        callerSettled = true;
        return err;
      });
      const drainPromise = admittedCache.drain().then(() => {
        drained = true;
      });
      disconnect.abort(new DOMException("Client disconnected", "AbortError"));
      await Promise.resolve();
      await Promise.resolve();
      expect(callerSettled).toBe(false);
      expect(drained).toBe(false);
      admittedGate.resolve({ enabled: [sampleModule], available: [] });
      const err = await callerPromise;
      await drainPromise;
      expect(callerSettled).toBe(true);
      expect(drained).toBe(true);
      expect((err as Error).message).toBe("Client disconnected");
    } finally {
      rmSync(brainPath, { recursive: true, force: true });
    }
  });

  test("invalidates on same-size edits to config, settings, CLI bin, git ref, local modules, and TTL", async () => {
    const brainPath = tempBrain();
    try {
      let nowMs = 1_000_000;
      let listCalls = 0;
      let settingsCalls = 0;
      const brain: Pick<BrainClient, "modules" | "moduleSettings"> = {
        modules: async () => {
          listCalls++;
          return { enabled: [{ ...sampleModule, description: `v${listCalls}` }], available: [] };
        },
        moduleSettings: async () => {
          settingsCalls++;
          return sampleSnapshot(`"rev-${settingsCalls}"`, settingsCalls);
        },
      };

      const cache = createModuleMetadataCache(brain, brainPath, {
        ttlMs: 10_000,
        now: () => nowMs,
      });

      expect((await cache.list()).enabled[0]!.description).toBe("v1");
      expect((await cache.list()).enabled[0]!.description).toBe("v1");
      expect(listCalls).toBe(1);

      // Same-size edit to brain.config.json invalidates immediately.
      writeFileSync(
        join(brainPath, "brain.config.json"),
        JSON.stringify({ modules: { "@schlessera/brain-module-ithacas": {} } }),
      );
      expect((await cache.list()).enabled[0]!.description).toBe("v2");
      expect(listCalls).toBe(2);

      // Creating and same-size editing settings/voyages.json invalidates both list and settings.
      mkdirSync(join(brainPath, "settings"), { recursive: true });
      writeFileSync(join(brainPath, "settings", "voyages.json"), '{"limit":3}');
      expect(((await cache.settings("voyages")) as { revision: string }).revision).toBe('"rev-1"');
      expect(((await cache.settings("voyages")) as { revision: string }).revision).toBe('"rev-1"');
      expect(settingsCalls).toBe(1);

      writeFileSync(join(brainPath, "settings", "voyages.json"), '{"limit":4}');
      expect(((await cache.settings("voyages")) as { revision: string }).revision).toBe('"rev-2"');
      expect(settingsCalls).toBe(2);
      expect((await cache.list()).enabled[0]!.description).toBe("v3");
      expect(listCalls).toBe(3);

      // Same-size edit to .git branch ref invalidates settings (migration provenance).
      writeFileSync(
        join(brainPath, ".git", "refs", "heads", "main"),
        "2222222222222222222222222222222222222222\n",
      );
      expect(((await cache.settings("voyages")) as { revision: string }).revision).toBe('"rev-3"');
      expect(settingsCalls).toBe(3);

      // Same-size edit to regular node_modules/.bin/brain invalidates list.
      writeFileSync(join(brainPath, "node_modules", ".bin", "brain"), "#!/bin/sh\necho 0.46.0\n");
      expect((await cache.list()).enabled[0]!.description).toBe("v4");
      expect(listCalls).toBe(4);

      // Local module file edits invalidate list.
      mkdirSync(join(brainPath, "modules", "harbor"), { recursive: true });
      writeFileSync(
        join(brainPath, "modules", "harbor", "module.ts"),
        'export default { name: "harbor", v: 1 };\n',
      );
      writeFileSync(
        join(brainPath, "brain.config.json"),
        JSON.stringify({ modules: { "./modules/harbor": {} } }),
      );
      expect((await cache.list()).enabled[0]!.description).toBe("v5");
      expect((await cache.list()).enabled[0]!.description).toBe("v5");
      expect(listCalls).toBe(5);
      writeFileSync(
        join(brainPath, "modules", "harbor", "module.ts"),
        'export default { name: "harbor", v: 2 };\n',
      );
      expect((await cache.list()).enabled[0]!.description).toBe("v6");
      expect(listCalls).toBe(6);

      // TTL expiry forces refresh even without file edits.
      nowMs += 10_000;
      expect((await cache.list()).enabled[0]!.description).toBe("v7");
      expect(listCalls).toBe(7);
    } finally {
      rmSync(brainPath, { recursive: true, force: true });
    }
  });

  test("fails closed on symlinks, oversized files, relative TS imports, concurrent disk edits, stat errors, and error envelopes while keeping other scopes cached", async () => {
    const brainPath = tempBrain();
    const outsideDir = mkdtempSync(join(tmpdir(), "odysseus-outside-cache-"));
    try {
      let listCalls = 0;
      const settingsCallsByModule: Record<string, number> = {};
      let returnErrorEnvelope = true;
      let editDuringFlight = false;
      let localConfigEditDuringFlight = false;
      let listKey = "@schlessera/brain-module-voyages";

      const brain: Pick<BrainClient, "modules" | "moduleSettings"> = {
        modules: async () => {
          listCalls++;
          if (editDuringFlight) {
            editDuringFlight = false;
            writeFileSync(
              join(brainPath, "brain.config.json"),
              JSON.stringify({ modules: { "@schlessera/brain-module-voyages": { limit: 9 } } }),
            );
          }
          if (localConfigEditDuringFlight) {
            localConfigEditDuringFlight = false;
            writeFileSync(
              join(brainPath, "modules", "harbor", "module.ts"),
              'export default { name: "harbor", v: 2 };\n',
            );
          }
          return {
            enabled: [{ ...sampleModule, key: listKey, description: `v${listCalls}` }],
            available: [],
          };
        },
        moduleSettings: async (name: string) => {
          settingsCallsByModule[name] = (settingsCallsByModule[name] ?? 0) + 1;
          const count = settingsCallsByModule[name]!;
          if (name === "voyages" && returnErrorEnvelope) {
            return { error: "Module is unavailable", status: 404 };
          }
          return {
            ...sampleSnapshot(`"rev-${name}-${count}"`),
            module: name,
            key: name === "harbor" && listKey.startsWith("./") ? listKey : sampleModule.key,
          };
        },
      };

      const cache = createModuleMetadataCache(brain, brainPath);

      // Error envelopes with numeric status are never cached.
      expect(await cache.settings("voyages")).toEqual({
        error: "Module is unavailable",
        status: 404,
      });
      returnErrorEnvelope = false;
      expect(((await cache.settings("voyages")) as { revision: string }).revision).toBe(
        '"rev-voyages-2"',
      );
      expect(settingsCallsByModule.voyages).toBe(2);

      // Disk edit during an in-flight read prevents caching that stale answer.
      editDuringFlight = true;
      expect((await cache.list()).enabled[0]!.description).toBe("v1");
      expect((await cache.list()).enabled[0]!.description).toBe("v2");
      expect(listCalls).toBe(2);

      // Symlinked settings/voyages.json fails closed for voyages and list (which scans all settings/*.json)
      // while leaving another module's settings cache (harbor) working and cached.
      mkdirSync(join(brainPath, "settings"), { recursive: true });
      writeFileSync(join(outsideDir, "external.json"), '{"limit":3}');
      symlinkSync(join(outsideDir, "external.json"), join(brainPath, "settings", "voyages.json"));
      await cache.settings("voyages");
      await cache.settings("voyages");
      expect(settingsCallsByModule.voyages).toBe(4);
      // Unrelated module stays cached while voyages.json is a symlink.
      await cache.settings("harbor");
      await cache.settings("harbor");
      expect(settingsCallsByModule.harbor).toBe(1);
      // List read still succeeds via uncached fallback (never refuses).
      const beforeSymlinkList = listCalls;
      await cache.list();
      await cache.list();
      expect(listCalls).toBe(beforeSymlinkList + 2);
      rmSync(join(brainPath, "settings", "voyages.json"));

      // Oversized (>1 MiB) settings file fails closed for that module while leaving harbor cached.
      writeFileSync(join(brainPath, "settings", "voyages.json"), "x".repeat(1024 * 1024 + 1));
      const beforeOversized = settingsCallsByModule.voyages!;
      await cache.settings("voyages");
      await cache.settings("voyages");
      expect(settingsCallsByModule.voyages).toBe(beforeOversized + 2);
      await cache.settings("harbor");
      expect(settingsCallsByModule.harbor).toBe(1);
      rmSync(join(brainPath, "settings", "voyages.json"));

      // Multi-line relative import, no-space import, bare "."/".." specifiers,
      // absolute/file: URLs, createRequire, and template-literal dynamic import
      // in brain.config.ts all fail closed (never cached).
      for (const source of [
        'import { helper } from "./helper.js";\nexport default helper;\n',
        'import {\n  helper,\n} from "./helper.js";\nexport default helper;\n',
        'import"./helper.js";\nexport default {};\n',
        'import helper from "/abs/helper.js";\nexport default helper;\n',
        'import "/abs/helper.js";\nexport default {};\n',
        'import helper from "file:///tmp/helper.js";\nexport default helper;\n',
        'export default () => import("file:///tmp/helper.js");\n',
        'import { createRequire } from "node:module";\nexport default createRequire(import.meta.url)("./helper.js");\n',
        'export * from ".";\n',
        'export {\n  shared,\n} from "..";\n',
        "export default () => import(`./helper.js`);\n",
      ]) {
        writeFileSync(join(brainPath, "brain.config.ts"), source);
        const before = listCalls;
        await cache.list();
        await cache.list();
        expect(listCalls).toBe(before + 2);
      }
      rmSync(join(brainPath, "brain.config.ts"));

      // Symlinked local module directory and symlinked skills directory fail closed.
      mkdirSync(join(outsideDir, "escaped-mod"), { recursive: true });
      writeFileSync(join(outsideDir, "escaped-mod", "module.ts"), 'export default { name: "x" };');
      mkdirSync(join(brainPath, "modules"), { recursive: true });
      symlinkSync(join(outsideDir, "escaped-mod"), join(brainPath, "modules", "escaped"));
      writeFileSync(
        join(brainPath, "brain.config.json"),
        JSON.stringify({ modules: { "./modules/escaped": {} } }),
      );
      const beforeSymlinkMod = listCalls;
      await cache.list();
      await cache.list();
      expect(listCalls).toBe(beforeSymlinkMod + 2);
      rmSync(join(brainPath, "modules", "escaped"));

      mkdirSync(join(brainPath, "modules", "skilled", "skills"), { recursive: true });
      writeFileSync(
        join(brainPath, "modules", "skilled", "module.ts"),
        'export default { name: "skilled" };',
      );
      mkdirSync(join(outsideDir, "ext-skill"), { recursive: true });
      writeFileSync(join(outsideDir, "ext-skill", "SKILL.md"), "---\ndescription: x\n---\n");
      symlinkSync(
        join(outsideDir, "ext-skill"),
        join(brainPath, "modules", "skilled", "skills", "nav"),
      );
      writeFileSync(
        join(brainPath, "brain.config.json"),
        JSON.stringify({ modules: { "./modules/skilled": {} } }),
      );
      const beforeSymlinkSkill = listCalls;
      await cache.list();
      await cache.list();
      expect(listCalls).toBe(beforeSymlinkSkill + 2);

      // Local ./ module declared only in brain.config.ts edited mid-flight must not cache stale pre-edit result.
      rmSync(join(brainPath, "brain.config.json"));
      mkdirSync(join(brainPath, "modules", "harbor"), { recursive: true });
      writeFileSync(
        join(brainPath, "modules", "harbor", "module.ts"),
        'export default { name: "harbor", v: 1 };\n',
      );
      writeFileSync(
        join(brainPath, "brain.config.ts"),
        'export default { modules: { "./modules/harbor": {} } };\n',
      );
      listKey = "./modules/harbor";
      localConfigEditDuringFlight = true;
      const staleCandidate = await cache.list();
      const postEditRead = await cache.list();
      expect(postEditRead.enabled[0]!.description).not.toBe(staleCandidate.enabled[0]!.description);
      // Third read hits cache because second read hashed ./modules/harbor both pre- and post-flight.
      const callsAfterSecond = listCalls;
      const thirdRead = await cache.list();
      expect(thirdRead.enabled[0]!.description).toBe(postEditRead.enabled[0]!.description);
      expect(listCalls).toBe(callsAfterSecond);
      rmSync(join(brainPath, "brain.config.ts"));
      writeFileSync(
        join(brainPath, "brain.config.json"),
        JSON.stringify({ modules: { "@schlessera/brain-module-voyages": {} } }),
      );
      listKey = "@schlessera/brain-module-voyages";

      // Non-ENOENT stat errors (e.g. symlink loop ELOOP on lockfile or CLI bin) fail closed.
      symlinkSync(join(brainPath, "bun.lock"), join(brainPath, "bun.lock"));
      const beforeEloop = listCalls;
      await cache.list();
      await cache.list();
      expect(listCalls).toBe(beforeEloop + 2);
      rmSync(join(brainPath, "bun.lock"));

      rmSync(join(brainPath, "node_modules", ".bin", "brain"));
      symlinkSync(
        join(brainPath, "node_modules", ".bin", "brain"),
        join(brainPath, "node_modules", ".bin", "brain"),
      );
      const beforeBinLoop = listCalls;
      await cache.list();
      await cache.list();
      expect(listCalls).toBe(beforeBinLoop + 2);
    } finally {
      rmSync(brainPath, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test("POST /brain/sync triggers onBrainChanged and invalidates cached module list and settings", async () => {
    const brainPath = tempBrain();
    try {
      let listCalls = 0;
      let settingsCalls = 0;
      const brain = {
        cliCommand: () => [process.execPath, "sync.ts"],
        modules: async () => {
          listCalls++;
          return {
            enabled: [{ ...sampleModule, description: `sync-v${listCalls}` }],
            available: [],
          };
        },
        moduleSettings: async () => {
          settingsCalls++;
          return sampleSnapshot(`"rev-${settingsCalls}"`, settingsCalls);
        },
      } as unknown as BrainClient;

      const cache = createModuleMetadataCache(brain, brainPath);
      const brainRoutes = createBrainRoutes({
        brainPath,
        brain,
        keyterms: { brainPath } as KeytermSettings,
        exec: {},
        boundary: {
          launch: async () => ({
            stdout: new ReadableStream({
              start(controller) {
                controller.close();
              },
            }),
            stderr: new ReadableStream({
              start(controller) {
                controller.close();
              },
            }),
            exited: Promise.resolve(0),
            signalCode: null,
            kill() {},
          }),
        } as unknown as HostBoundary,
        onBrainChanged: () => cache.invalidateAll(),
      });

      expect((await cache.list()).enabled[0]!.description).toBe("sync-v1");
      expect(((await cache.settings("voyages")) as { revision: string }).revision).toBe('"rev-1"');
      expect(listCalls).toBe(1);
      expect(settingsCalls).toBe(1);

      const syncResponse = await brainRoutes.request("/brain/sync", { method: "POST" });
      expect(syncResponse.status).toBe(200);
      await syncResponse.text();

      // Even without filesystem edits, sync invalidated all module metadata caches.
      expect((await cache.list()).enabled[0]!.description).toBe("sync-v2");
      expect(((await cache.settings("voyages")) as { revision: string }).revision).toBe('"rev-2"');
      expect(listCalls).toBe(2);
      expect(settingsCalls).toBe(2);
    } finally {
      rmSync(brainPath, { recursive: true, force: true });
    }
  });

  test("does not coalesce concurrent cold brain.config.ts reads across a mid-flight local module edit", async () => {
    const brainPath = tempBrain();
    try {
      rmSync(join(brainPath, "brain.config.json"));
      mkdirSync(join(brainPath, "modules", "harbor"), { recursive: true });
      writeFileSync(
        join(brainPath, "modules", "harbor", "module.ts"),
        'export default { name: "harbor", v: 1 };\n',
      );
      writeFileSync(
        join(brainPath, "brain.config.ts"),
        'export default { modules: { "./modules/harbor": {} } };\n',
      );

      let listCalls = 0;
      const firstGate = makeGate<{ enabled: ConfiguredModule[]; available: unknown[] }>();
      const secondGate = makeGate<{ enabled: ConfiguredModule[]; available: unknown[] }>();
      const brain: Pick<BrainClient, "modules" | "moduleSettings"> = {
        modules: async () => {
          listCalls++;
          return listCalls === 1 ? firstGate.promise : secondGate.promise;
        },
      };

      const cache = createModuleMetadataCache(brain, brainPath);
      // Caller 1 starts cold with brain.config.ts before ./modules/harbor is known.
      const caller1 = cache.list();
      expect(listCalls).toBe(1);

      // Local module changes on disk while caller 1 is in flight.
      writeFileSync(
        join(brainPath, "modules", "harbor", "module.ts"),
        'export default { name: "harbor", v: 2 };\n',
      );

      // Caller 2 must NOT coalesce onto caller 1's pre-edit flight.
      const caller2 = cache.list();
      expect(listCalls).toBe(2);

      firstGate.resolve({
        enabled: [{ ...sampleModule, key: "./modules/harbor", description: "v1-stale" }],
        available: [],
      });
      secondGate.resolve({
        enabled: [{ ...sampleModule, key: "./modules/harbor", description: "v2-fresh" }],
        available: [],
      });

      const [r1, r2] = await Promise.all([caller1, caller2]);
      expect(r1.enabled[0]!.description).toBe("v1-stale");
      expect(r2.enabled[0]!.description).toBe("v2-fresh");

      // Reverting brain.config.ts (H1 -> H2 -> H1) must also disallow stale coalescing
      // until H1's local modules are rediscovered.
      const h1Config = 'export default { modules: { "./modules/harbor": {} } };\n';
      const h2Config = "export default { modules: {} };\n";
      let nextCalls = 0;
      const revertGate1 = makeGate<{ enabled: ConfiguredModule[]; available: unknown[] }>();
      const revertGate2 = makeGate<{ enabled: ConfiguredModule[]; available: unknown[] }>();
      const revertBrain: Pick<BrainClient, "modules" | "moduleSettings"> = {
        modules: async () => {
          nextCalls++;
          if (nextCalls === 1) {
            return {
              enabled: [{ ...sampleModule, key: "./modules/harbor", description: "h1-init" }],
              available: [],
            };
          }
          if (nextCalls === 2) return { enabled: [], available: [] };
          return nextCalls === 3 ? revertGate1.promise : revertGate2.promise;
        },
      };
      const revertCache = createModuleMetadataCache(revertBrain, brainPath);
      writeFileSync(join(brainPath, "brain.config.ts"), h1Config);
      await revertCache.list(); // discovers H1
      writeFileSync(join(brainPath, "brain.config.ts"), h2Config);
      await revertCache.list(); // transitions H1 -> H2 (clears knownLocalKeys & knownListConfigTsHash)
      writeFileSync(join(brainPath, "brain.config.ts"), h1Config);
      const revCaller1 = revertCache.list();
      expect(nextCalls).toBe(3);
      writeFileSync(
        join(brainPath, "modules", "harbor", "module.ts"),
        'export default { name: "harbor", v: 3 };\n',
      );
      const revCaller2 = revertCache.list();
      expect(nextCalls).toBe(4);
      revertGate1.resolve({
        enabled: [{ ...sampleModule, key: "./modules/harbor", description: "h1-stale" }],
        available: [],
      });
      revertGate2.resolve({
        enabled: [{ ...sampleModule, key: "./modules/harbor", description: "h1-fresh" }],
        available: [],
      });
      const [rev1, rev2] = await Promise.all([revCaller1, revCaller2]);
      expect(rev1.enabled[0]!.description).toBe("h1-stale");
      expect(rev2.enabled[0]!.description).toBe("h1-fresh");

      // A mid-flight brain.config.ts edit from H1 (with local module) to H2 (empty) must NOT
      // poison H1 as having empty knownLocalKeys when later reverting to H1.
      let poisonCalls = 0;
      const poisonGate1 = makeGate<{ enabled: ConfiguredModule[]; available: unknown[] }>();
      const poisonGate2 = makeGate<{ enabled: ConfiguredModule[]; available: unknown[] }>();
      const poisonBrain: Pick<BrainClient, "modules" | "moduleSettings"> = {
        modules: async () => {
          poisonCalls++;
          if (poisonCalls === 1) {
            // Disk edits H1 -> H2 mid-flight and CLI reads H2 (empty enabled list).
            writeFileSync(join(brainPath, "brain.config.ts"), h2Config);
            return { enabled: [], available: [] };
          }
          return poisonCalls === 2 ? poisonGate1.promise : poisonGate2.promise;
        },
      };
      const poisonCache = createModuleMetadataCache(poisonBrain, brainPath);
      writeFileSync(join(brainPath, "brain.config.ts"), h1Config);
      await poisonCache.list(); // starts on H1, edits to H2 mid-flight -> must not record H1 as known
      writeFileSync(join(brainPath, "brain.config.ts"), h1Config);
      const pCaller1 = poisonCache.list();
      expect(poisonCalls).toBe(2);
      writeFileSync(
        join(brainPath, "modules", "harbor", "module.ts"),
        'export default { name: "harbor", v: 4 };\n',
      );
      const pCaller2 = poisonCache.list();
      expect(poisonCalls).toBe(3);
      poisonGate1.resolve({
        enabled: [{ ...sampleModule, key: "./modules/harbor", description: "p1-stale" }],
        available: [],
      });
      poisonGate2.resolve({
        enabled: [{ ...sampleModule, key: "./modules/harbor", description: "p2-fresh" }],
        available: [],
      });
      const [pr1, pr2] = await Promise.all([pCaller1, pCaller2]);
      expect(pr1.enabled[0]!.description).toBe("p1-stale");
      expect(pr2.enabled[0]!.description).toBe("p2-fresh");
    } finally {
      rmSync(brainPath, { recursive: true, force: true });
    }
  });

  test("invalidates module list on .agents/skills edits, custom manifest.skills edits, and skill route writes while tolerating materialized skill symlinks", async () => {
    const brainPath = tempBrain();
    const pkgSkillDir = mkdtempSync(join(tmpdir(), "odysseus-pkg-skill-"));
    try {
      let listCalls = 0;
      let settingsCalls = 0;
      const brain: Pick<BrainClient, "modules" | "moduleSettings"> = {
        modules: async () => {
          listCalls++;
          return {
            enabled: [{ ...sampleModule, description: `tokens-${listCalls}` }],
            available: [],
          };
        },
        moduleSettings: async () => {
          settingsCalls++;
          return sampleSnapshot(`"rev-${settingsCalls}"`, settingsCalls);
        },
      };
      const cache = createModuleMetadataCache(brain, brainPath);

      // Materialized package skill symlink in .agents/skills/ must NOT disable caching.
      mkdirSync(join(brainPath, ".agents", "skills"), { recursive: true });
      writeFileSync(join(pkgSkillDir, "SKILL.md"), "---\ndescription: builtin\n---\n");
      symlinkSync(pkgSkillDir, join(brainPath, ".agents", "skills", "voyage-builtin"));

      expect((await cache.list()).enabled[0]!.description).toBe("tokens-1");
      expect((await cache.list()).enabled[0]!.description).toBe("tokens-1");
      expect(listCalls).toBe(1);

      // Adding and editing a real repo-local skill in .agents/skills/ invalidates list immediately.
      mkdirSync(join(brainPath, ".agents", "skills", "harbor-brief"), { recursive: true });
      writeFileSync(
        join(brainPath, ".agents", "skills", "harbor-brief", "SKILL.md"),
        "---\ndescription: first\n---\nBody\n",
      );
      expect((await cache.list()).enabled[0]!.description).toBe("tokens-2");
      expect(listCalls).toBe(2);

      writeFileSync(
        join(brainPath, ".agents", "skills", "harbor-brief", "SKILL.md"),
        "---\ndescription: second\n---\nBody\n",
      );
      expect((await cache.list()).enabled[0]!.description).toBe("tokens-3");
      expect(listCalls).toBe(3);

      // Custom manifest.skills directory on a local module is hashed and invalidates on edit.
      mkdirSync(join(brainPath, "modules", "harbor", "prompts", "landfall"), { recursive: true });
      writeFileSync(
        join(brainPath, "modules", "harbor", "module.ts"),
        'export default { name: "harbor", skills: "prompts" };\n',
      );
      writeFileSync(
        join(brainPath, "modules", "harbor", "prompts", "landfall", "SKILL.md"),
        "---\ndescription: harbor v1\n---\n",
      );
      writeFileSync(
        join(brainPath, "brain.config.json"),
        JSON.stringify({ modules: { "./modules/harbor": {} } }),
      );
      expect((await cache.list()).enabled[0]!.description).toBe("tokens-4");
      expect((await cache.list()).enabled[0]!.description).toBe("tokens-4");
      expect(listCalls).toBe(4);

      writeFileSync(
        join(brainPath, "modules", "harbor", "prompts", "landfall", "SKILL.md"),
        "---\ndescription: harbor v2\n---\n",
      );
      expect((await cache.list()).enabled[0]!.description).toBe("tokens-5");
      expect(listCalls).toBe(5);

      // Quoted `"skills": "prompts"` is hashed and invalidates on edit too.
      writeFileSync(
        join(brainPath, "modules", "harbor", "module.ts"),
        'export default { name: "harbor", "skills": "prompts" };\n',
      );
      const beforeQuoted = listCalls;
      await cache.list();
      await cache.list();
      expect(listCalls).toBe(beforeQuoted + 1);
      writeFileSync(
        join(brainPath, "modules", "harbor", "prompts", "landfall", "SKILL.md"),
        "---\ndescription: harbor v3\n---\n",
      );
      await cache.list();
      expect(listCalls).toBe(beforeQuoted + 2);

      // Dynamic, shorthand (`{ skills }`), and computed (`{ ["skills"]: ... }`) `skills` declarations fail closed.
      for (const source of [
        'const dir = "prompts";\nexport default { name: "harbor", skills: dir };\n',
        'const skills = "prompts";\nexport default { name: "harbor", skills };\n',
        'export default { name: "harbor", ["skills"]: "prompts" };\n',
      ]) {
        writeFileSync(join(brainPath, "modules", "harbor", "module.ts"), source);
        const before = listCalls;
        await cache.list();
        await cache.list();
        expect(listCalls).toBe(before + 2);
      }

      // Restore cacheable config and prove createSkillRoutes mutation invalidates moduleCache.
      writeFileSync(
        join(brainPath, "brain.config.json"),
        JSON.stringify({ modules: { "@schlessera/brain-module-voyages": {} } }),
      );
      const beforeRestore = listCalls;
      expect((await cache.list()).enabled[0]!.description).toBe(`tokens-${beforeRestore + 1}`);
      expect((await cache.list()).enabled[0]!.description).toBe(`tokens-${beforeRestore + 1}`);
      expect(listCalls).toBe(beforeRestore + 1);
      // Warm module settings cache (its fingerprint does NOT hash .agents/skills, so
      // invalidation after POST /skills proves onSkillsChanged actually fired).
      expect(((await cache.settings("voyages")) as { revision: string }).revision).toBe('"rev-1"');
      expect(((await cache.settings("voyages")) as { revision: string }).revision).toBe('"rev-1"');
      expect(settingsCalls).toBe(1);

      let skillsChangedCalls = 0;
      const skillRoutes = createSkillRoutes({
        brainPath,
        syncSkills: async () => "ok",
        onSkillsChanged: () => {
          skillsChangedCalls++;
          cache.invalidateAll();
        },
      });
      const createSkill = await skillRoutes.request("/skills", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "ithaca-notes",
          content: "---\nname: ithaca-notes\ndescription: Summarize council notes.\n---\n# Notes\n",
        }),
      });
      expect(createSkill.status).toBe(201);
      expect(skillsChangedCalls).toBeGreaterThan(0);
      expect((await cache.list()).enabled[0]!.description).toBe(`tokens-${beforeRestore + 2}`);
      expect(listCalls).toBe(beforeRestore + 2);
      expect(((await cache.settings("voyages")) as { revision: string }).revision).toBe('"rev-2"');
      expect(settingsCalls).toBe(2);

      // Unhashable .agents/skills file (symlinked SKILL.md) fails closed for list()
      // while leaving per-module settings() cached because module settings never reads skills.
      const extSkillFile = join(pkgSkillDir, "SKILL.md");
      mkdirSync(join(brainPath, ".agents", "skills", "bad-skill"), { recursive: true });
      symlinkSync(extSkillFile, join(brainPath, ".agents", "skills", "bad-skill", "SKILL.md"));
      const beforeBadSkillList = listCalls;
      await cache.list();
      await cache.list();
      expect(listCalls).toBe(beforeBadSkillList + 2);
      expect(((await cache.settings("voyages")) as { revision: string }).revision).toBe('"rev-2"');
      expect(settingsCalls).toBe(2);
    } finally {
      rmSync(brainPath, { recursive: true, force: true });
      rmSync(pkgSkillDir, { recursive: true, force: true });
    }
  });

  test("createModuleRoutes serves cached GETs and invalidates on PUT/POST mutations", async () => {
    const brainPath = tempBrain();
    try {
      let listCalls = 0;
      let getSettingsCalls = 0;
      let currentLimit = 3;

      const brain = {
        modules: async () => {
          listCalls++;
          return {
            enabled: [{ ...sampleModule, description: `limit-${currentLimit}` }],
            available: [],
          };
        },
        moduleSettings: async (_name: string, op: string) => {
          if (op === "get") {
            getSettingsCalls++;
            return sampleSnapshot(`"rev-${currentLimit}"`, currentLimit);
          }
          if (op === "save") {
            currentLimit = 7;
            return sampleSnapshot('"rev-7"', 7);
          }
          if (op === "disable") {
            currentLimit = 0;
            return {
              module: "voyages",
              state: "dormant",
              changed: true,
              context: { entered: [], left: [] },
            };
          }
          return { ok: true };
        },
      } as unknown as BrainClient;

      const cache = createModuleMetadataCache(brain, brainPath);
      const app = createModuleRoutes(brain, { cache });

      // Repeated GET /modules and GET /modules/:name/settings hit cache.
      const list1 = await app.request("/modules");
      expect(list1.status).toBe(200);
      const list2 = await app.request("/modules");
      expect(list2.status).toBe(200);
      expect(listCalls).toBe(1);

      const get1 = await app.request("/modules/voyages/settings");
      expect(get1.status).toBe(200);
      expect(get1.headers.get("ETag")).toBe('"rev-3"');
      expect(get1.headers.get("Cache-Control")).toBe("no-store");
      const get2 = await app.request("/modules/voyages/settings");
      expect(get2.status).toBe(200);
      expect(getSettingsCalls).toBe(1);

      // PUT /modules/:name/settings invalidates both settings and list caches.
      const save = await app.request("/modules/voyages/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "If-Match": '"rev-3"' },
        body: JSON.stringify({ values: { limit: 7 } }),
      });
      expect(save.status).toBe(200);

      const get3 = await app.request("/modules/voyages/settings");
      expect(get3.headers.get("ETag")).toBe('"rev-7"');
      expect(getSettingsCalls).toBe(2);

      const list3 = await app.request("/modules");
      expect(
        ((await list3.json()) as { enabled: ConfiguredModule[] }).enabled[0]!.description,
      ).toBe("limit-7");
      expect(listCalls).toBe(2);

      // POST /modules/:name/state invalidates cache too.
      const disable = await app.request("/modules/voyages/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: "dormant" }),
      });
      expect(disable.status).toBe(200);
      const list4 = await app.request("/modules");
      expect(
        ((await list4.json()) as { enabled: ConfiguredModule[] }).enabled[0]!.description,
      ).toBe("limit-0");
      expect(listCalls).toBe(3);
    } finally {
      rmSync(brainPath, { recursive: true, force: true });
    }
  });
});
