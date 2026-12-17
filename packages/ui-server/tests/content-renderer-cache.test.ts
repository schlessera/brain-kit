import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { ConfiguredModule } from "@schlessera/brain-ui-sdk";
import type { AppEnv } from "../src/app-env.js";
import * as client from "../src/brain/client.js";
import type { BrainClient } from "../src/brain/client.js";
import {
  CONTENT_RENDERER_FAILURE_BACKOFF_MS,
  createContentRendererCache,
  linkRendererInvalidation,
  moduleInputsStamp,
} from "../src/brain/content-renderer-cache.js";
import { createModuleMetadataCache, type ModuleMetadataCache } from "../src/brain/module-cache.js";
import { createModuleRoutes } from "../src/routes/modules.js";
import { createStatusRoutes } from "../src/routes/health.js";
import { httpContractApp } from "./helpers/http-contract-app.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

/** The module metadata cache's default maximum age (`DEFAULT_TTL_MS`, `packages/ui-server/src/brain/module-cache.ts`). */
const MODULE_METADATA_MAX_AGE_MS = 5 * 60_000;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * A `brain module list` double that reads what the real one reads: the module
 * names from `brain.config.ts`, and each module's active/dormant state from
 * `settings/<name>.json`. Route writes change only its in-memory revision, so
 * a route's effect is visible only through invalidation, never the fingerprint.
 */
function brainDouble(root: string) {
  const state = {
    launches: 0,
    revision: 0,
    gate: undefined as Promise<void> | undefined,
    fail: undefined as Error | undefined,
  };
  const enabled = (): ConfiguredModule[] =>
    [...readFileSync(join(root, "brain.config.ts"), "utf8").matchAll(/"([a-z][a-z0-9-]*)"/g)].map(
      ([, name]) => {
        let dormant = false;
        try {
          dormant =
            (
              JSON.parse(readFileSync(join(root, "settings", `${name}.json`), "utf8")) as {
                enabled?: boolean;
              }
            ).enabled === false;
        } catch {
          // No saved settings: the module is active.
        }
        return {
          name: name!,
          key: name!,
          version: `1.0.${state.revision}`,
          description: null,
          state: dormant ? "dormant" : "active",
          renderers: { chart: { fences: [name!], client: "./never-imported.js" } },
        };
      },
    );
  const brain: BrainClient = {
    async modules() {
      state.launches++;
      // Like the CLI, it reads its inputs when it starts, not when it answers.
      const read = enabled();
      const gate = state.gate;
      if (gate) await gate;
      if (state.fail) throw state.fail;
      return { enabled: read, available: [] };
    },
    async moduleSettings(_name: string, operation: string) {
      if (!["get", "validate", "preview"].includes(operation)) state.revision++;
      return { ok: true };
    },
  } as unknown as BrainClient;
  return { brain, state };
}

function harness() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-renderer-cache-"));
  roots.push(root);
  writeFileSync(join(root, "brain.config.ts"), 'export default { modules: ["voyage"] };\n');
  const { brain, state } = brainDouble(root);
  const clock = { now: 1_000_000 };
  const failures: unknown[] = [];
  // The composition `createApp` uses: the metadata cache owns freshness, the
  // renderer layer owns sharing, backoff and warm.
  const metadata = createModuleMetadataCache(brain, root, { now: () => clock.now });
  const cache = createContentRendererCache({
    modules: metadata,
    inputs: () => moduleInputsStamp(root),
    now: () => clock.now,
    onFailure: (error) => failures.push(error),
  });
  const moduleCache = linkRendererInvalidation(metadata, cache);
  const app = new Hono<AppEnv>()
    .route(
      "/",
      createStatusRoutes({
        sourceCommit: "dev",
        getCronStatus: () => [],
        isTurnActive: () => false,
        getContentRenderers: cache.get,
      }),
    )
    .route("/", createModuleRoutes(brain, { cache: moduleCache }));
  const status = async (init?: RequestInit) =>
    (await (await app.request("/status", init)).json()) as {
      contentRenderers?: { module: string; version: string | null }[];
    };
  const post = (
    path: string,
    method: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(path, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  return { root, state, clock, failures, cache, app, status, post };
}

const renderer = (module: string, revision = 0) => ({
  module,
  version: `1.0.${revision}`,
  name: "chart",
  fences: [module],
  extensions: [],
});

test("sequential status calls with an unchanged brain root launch the module list once", async () => {
  const h = harness();
  expect((await h.status()).contentRenderers).toEqual([renderer("voyage")]);
  expect((await h.status()).contentRenderers).toEqual([renderer("voyage")]);
  expect(h.state.launches, "WARM_CACHE_LAUNCHES_ONCE").toBe(1);
});

test("ten concurrent cold status calls share one launch and one answer", async () => {
  const h = harness();
  const gate = deferred();
  h.state.gate = gate.promise;
  const pending = Array.from({ length: 10 }, () => h.status());
  await Bun.sleep(0);
  gate.resolve();
  const bodies = await Promise.all(pending);
  expect(h.state.launches, "CONCURRENT_COLD_SHARE_ONE_LAUNCH").toBe(1);
  for (const body of bodies) expect(body.contentRenderers).toEqual([renderer("voyage")]);
});

test("a requester that aborts detaches without cancelling the shared lookup or starting another", async () => {
  const h = harness();
  const gate = deferred();
  h.state.gate = gate.promise;
  const caller = new AbortController();
  const aborted = h.status({ signal: caller.signal });
  const others = Array.from({ length: 9 }, () => h.status());
  await Bun.sleep(0);
  expect(h.state.launches).toBe(1);
  caller.abort();
  expect(await aborted, "ABORTED_REQUESTER_GETS_NO_RENDERERS").not.toHaveProperty(
    "contentRenderers",
  );
  gate.resolve();
  for (const body of await Promise.all(others))
    expect(body.contentRenderers, "OTHER_WAITERS_GET_RENDERERS").toEqual([renderer("voyage")]);
  expect(h.state.launches, "ABORT_STARTS_NO_SECOND_LOOKUP").toBe(1);
  // A request already gone before it asks starts nothing either.
  h.cache.invalidate();
  const gone = new AbortController();
  gone.abort();
  expect(await h.status({ signal: gone.signal })).not.toHaveProperty("contentRenderers");
  expect(h.state.launches, "PRE_ABORTED_REQUEST_STARTS_NOTHING").toBe(1);
});

test("module routes that change the module set invalidate the cache; a preview does not", async () => {
  const h = harness();
  expect((await h.status()).contentRenderers).toEqual([renderer("voyage", 0)]);
  expect((await h.post("/modules/voyage/state", "POST", { state: "dormant" })).status).toBe(200);
  expect((await h.status()).contentRenderers, "STATE_ROUTE_INVALIDATES").toEqual([
    renderer("voyage", 1),
  ]);
  const saved = await h.post(
    "/modules/voyage/settings",
    "PUT",
    { values: { harbor: "Ithaca" } },
    { "If-Match": "r1" },
  );
  expect(saved.status).toBe(200);
  expect((await h.status()).contentRenderers, "SETTINGS_ROUTE_INVALIDATES").toEqual([
    renderer("voyage", 2),
  ]);
  for (const [path, body, headers] of [
    ["/modules/voyage/migration", {}, { "If-Match": "r2" }],
    ["/modules/voyage/actions/rebuild", {}, {}],
  ] as const) {
    const before = h.state.revision;
    expect((await h.post(path, "POST", body, headers)).status).toBe(200);
    expect((await h.status()).contentRenderers).toEqual([renderer("voyage", before + 1)]);
  }
  const launches = h.state.launches;
  expect((await h.post("/modules/voyage/settings/preview", "POST", { values: {} })).status).toBe(
    200,
  );
  await h.status();
  expect(h.state.launches, "PREVIEW_DOES_NOT_INVALIDATE").toBe(launches);
});

test("an on-disk brain.config.ts change reaches the next status without a route", async () => {
  const h = harness();
  expect((await h.status()).contentRenderers).toEqual([renderer("voyage")]);
  writeFileSync(
    join(h.root, "brain.config.ts"),
    'export default { modules: ["voyage", "harbor-log"] };\n',
  );
  expect((await h.status()).contentRenderers, "CONFIG_EDIT_INVALIDATES").toEqual([
    renderer("voyage"),
    renderer("harbor-log"),
  ]);
  expect(h.state.launches).toBe(2);
});

test("an on-disk settings/<name>.json change reaches the next status without a route", async () => {
  const h = harness();
  mkdirSync(join(h.root, "settings"));
  writeFileSync(join(h.root, "settings", "voyage.json"), '{ "enabled": true }\n');
  expect((await h.status()).contentRenderers).toEqual([renderer("voyage")]);
  // Rewritten in place, as `brain module disable` in a turn or a pull leaves it.
  writeFileSync(join(h.root, "settings", "voyage.json"), '{ "enabled": false }\n');
  expect((await h.status()).contentRenderers, "SETTINGS_FILE_EDIT_INVALIDATES").toEqual([]);
  expect(h.state.launches).toBe(2);
});

test("a cached entry older than the maximum age is refreshed on the next request", async () => {
  const h = harness();
  await h.status();
  h.clock.now += MODULE_METADATA_MAX_AGE_MS - 1;
  await h.status();
  expect(h.state.launches, "FRESH_ENTRY_SERVED").toBe(1);
  h.clock.now += 1;
  await h.status();
  expect(h.state.launches, "EXPIRED_ENTRY_REFRESHED").toBe(2);
});

test("a failed lookup backs off: no launches inside the interval, one retry after it", async () => {
  const h = harness();
  h.state.fail = Error("module list exited 1");
  expect(await h.status(), "FAILED_LOOKUP_OMITS_RENDERERS").not.toHaveProperty("contentRenderers");
  expect(h.state.launches).toBe(1);
  for (const step of [0, 1, CONTENT_RENDERER_FAILURE_BACKOFF_MS - 2]) {
    h.clock.now += step;
    expect(await h.status()).not.toHaveProperty("contentRenderers");
  }
  expect(h.state.launches, "BACKOFF_LAUNCHES_NOTHING").toBe(1);
  h.clock.now += 1;
  h.state.fail = undefined;
  expect((await h.status()).contentRenderers, "RETRY_AFTER_BACKOFF").toEqual([renderer("voyage")]);
  expect(h.state.launches).toBe(2);
});

test("a failed warm is reported once over several following requests and retries", async () => {
  const h = harness();
  h.state.fail = Error("module list exited 1");
  await h.cache.get();
  for (let request = 0; request < 3; request++) {
    await h.status();
    h.clock.now += CONTENT_RENDERER_FAILURE_BACKOFF_MS;
  }
  expect(h.state.launches, "EACH_BACKOFF_RETRIES_ONCE").toBe(3);
  expect(h.failures, "FAILED_WARM_LOGS_ONCE").toHaveLength(1);
  // A success ends the streak; the next failure is reported again.
  h.state.fail = undefined;
  await h.status();
  h.clock.now += MODULE_METADATA_MAX_AGE_MS;
  h.state.fail = Error("module list exited 1");
  await h.status();
  expect(h.failures).toHaveLength(2);
});

test("boot does not wait for the renderer warm, requests join it, and a warm status launches nothing", async () => {
  const gate = deferred();
  let calls = 0;
  const original = client.createBrainClient;
  const spy = spyOn(client, "createBrainClient").mockImplementation((options) => {
    const real = original(options);
    return {
      ...real,
      async modules(opts) {
        // The boot warm is the first call; any later launch would never answer.
        if (++calls > 1) return new Promise<never>(() => {});
        await gate.promise;
        return real.modules!(opts);
      },
    };
  });
  let fixture: Awaited<ReturnType<typeof httpContractApp>> | undefined;
  try {
    fixture = await httpContractApp();
    expect(calls, "BOOT_RESOLVED_WITH_WARM_IN_FLIGHT").toBe(1);
    expect((await fixture.fetch("/api/health")).status).toBe(200);
    const joined = [fixture.fetch("/api/status"), fixture.fetch("/api/status")];
    await Bun.sleep(0);
    gate.resolve();
    for (const response of await Promise.all(joined))
      expect(await response.json(), "REQUESTS_JOIN_THE_WARM").toHaveProperty(
        "contentRenderers",
        [],
      );
    const warm = await fixture.fetch("/api/status");
    expect(await warm.json()).toHaveProperty("contentRenderers", []);
    expect(calls, "WARM_STATUS_AWAITS_NO_LAUNCH").toBe(1);
  } finally {
    gate.resolve();
    spy.mockRestore();
    await fixture?.close();
  }
});

test("a module route ends a failure backoff and a lookup that started before it", async () => {
  const h = harness();
  h.state.fail = Error("module list exited 1");
  expect(await h.status()).not.toHaveProperty("contentRenderers");
  h.state.fail = undefined;
  // The owner repairs the module from Settings inside the backoff interval.
  expect((await h.post("/modules/voyage/state", "POST", { state: "active" })).status).toBe(200);
  expect((await h.status()).contentRenderers, "ROUTE_ENDS_BACKOFF").toEqual([
    renderer("voyage", 1),
  ]);
  // A status that arrives after a write never joins a lookup that read before it.
  h.clock.now += MODULE_METADATA_MAX_AGE_MS;
  const gate = deferred();
  h.state.gate = gate.promise;
  const before = h.status();
  await Bun.sleep(0);
  h.state.gate = undefined;
  expect((await h.post("/modules/voyage/state", "POST", { state: "active" })).status).toBe(200);
  expect((await h.status()).contentRenderers, "WRITE_SUPERSEDES_INFLIGHT_LOOKUP").toEqual([
    renderer("voyage", 2),
  ]);
  gate.resolve();
  await before;
  expect(h.state.launches).toBe(4);
});

test("a malformed module list is a failed lookup that backs off, not an unhandled rejection", async () => {
  const failures: unknown[] = [];
  let launches = 0;
  const cache = createContentRendererCache({
    modules: {
      list: async () => {
        launches++;
        return {} as Awaited<ReturnType<ModuleMetadataCache["list"]>>;
      },
    },
    inputs: () => "",
    now: () => 0,
    onFailure: (error) => failures.push(error),
  });
  expect(await cache.get(), "MALFORMED_LIST_OMITS_RENDERERS").toBeUndefined();
  expect(await cache.get()).toBeUndefined();
  expect(launches, "MALFORMED_LIST_BACKS_OFF").toBe(1);
  expect(failures).toHaveLength(1);
});

test("a status after an on-disk edit never joins a lookup that read the inputs before it", async () => {
  const h = harness();
  mkdirSync(join(h.root, "settings"));
  writeFileSync(join(h.root, "settings", "voyage.json"), '{ "enabled": true }\n');
  const gate = deferred();
  h.state.gate = gate.promise;
  // A slow lookup is in flight, as the boot warm behind the writer gate would be.
  const before = h.status();
  await Bun.sleep(0);
  h.state.gate = undefined;
  // `brain module disable` in a turn, or a pull, rewrites the settings meanwhile.
  writeFileSync(join(h.root, "settings", "voyage.json"), '{ "enabled": false }\n');
  const after = h.status();
  gate.resolve();
  expect((await before).contentRenderers).toEqual([renderer("voyage")]);
  expect((await after).contentRenderers, "DISK_EDIT_SUPERSEDES_INFLIGHT_LOOKUP").toEqual([]);
  expect(h.state.launches).toBe(2);
  // Once settled, the next status is served from the metadata cache.
  expect((await h.status()).contentRenderers).toEqual([]);
  expect(h.state.launches).toBe(2);
});
