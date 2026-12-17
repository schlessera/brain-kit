/**
 * Every answer on a route whose documentation promises `Cache-Control: private, no-store` carries it, the refusals the
 * app gives before any route runs included: the origin policy's 403 to another site's request and the authentication
 * guard's 401. The Google routes (#5604 item 59) and the storage, history restoration, configuration coverage and
 * trust Settings routes (#5604 item 69). Proved through `createApp`'s own stack, and the Gmail detail route's own
 * header for where it is mounted alone.
 *
 * The inventory is read from the app as `createApp` builds it (#5604 item 70): each route factory's router is found
 * where the app mounted it, and every route it registers, its middleware (`ALL`) included, is requested at that
 * mount, every parameter filled and the filled path checked against the route's own pattern. Each
 * `src/routes/google-*.ts` factory takes part, so a Google route added there is covered without a list to keep.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { Hono } from "hono";
import type { AppEnv } from "../src/app-env.js";
import { createGoogleDetailRoutes } from "../src/routes/google-details.js";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { testPasswordHash } from "../../../tests/helpers/test-password";

const PRIVATE = "private, no-store";
const ROUTES = join(import.meta.dir, "../src/routes");

/** A factory whose answers are documented `private, no-store`: every route it registers, or those `covers` keeps. */
interface Family {
  file: string;
  factory: string;
  covers?: (pattern: string) => boolean;
}
/** The documented non-Google families (#5604 item 69). */
const PRIVATE_FAMILIES: Family[] = [
  { file: "storage.ts", factory: "createStorageRoutes" },
  { file: "storage-maintenance.ts", factory: "createStorageMaintenanceRoutes" },
  { file: "storage-removal.ts", factory: "createStorageRemovalRoutes" },
  { file: "turn-revert.ts", factory: "createTurnRevertRoutes" },
  // The journal's other routes promise it on some answers only; configuration coverage on every one.
  {
    file: "journal.ts",
    factory: "createJournalRoutes",
    covers: (pattern) => pattern === "/journal/configuration-coverage",
  },
  { file: "trust-settings.ts", factory: "createTrustSettingsRoutes" },
];

/** A route to request: its factory's file, the method it registers (`ALL` for middleware), its pattern and filled path. */
interface Route {
  file: string;
  method: string;
  pattern: string;
  path: string;
}

/** One `route(prefix, child)` call `createApp` made. */
interface Mount {
  parent: Hono<AppEnv>;
  prefix: string;
  child: Hono<AppEnv>;
}

/** Boots the app while recording every router it mounts, and where. */
async function bootRecordingMounts(boot: () => Promise<TestApp>) {
  const mounts: Mount[] = [];
  const route = Hono.prototype.route;
  const spy = spyOn(Hono.prototype, "route").mockImplementation(function (
    this: Hono,
    ...args: Parameters<Hono["route"]>
  ) {
    mounts.push({
      parent: this as unknown as Hono<AppEnv>,
      prefix: args[0],
      child: args[1] as unknown as Hono<AppEnv>,
    });
    return Reflect.apply(route, this, args);
  } as Hono["route"]);
  try {
    return { app: await boot(), mounts };
  } finally {
    spy.mockRestore();
  }
}

const signature = (app: Hono<AppEnv>) => app.routes.map((route) => `${route.method} ${route.path}`);

/**
 * A route pattern with every parameter filled: a named one (`:name`, `:name?`, `:name{…}`) becomes `odysseus-name`, a
 * wildcard after a slash `odysseus`, and a trailing one nothing (`/storage*` is `/storage`).
 */
function fill(pattern: string) {
  return pattern
    .replace(/:(\w+)(\{[^}]*\})?\??/g, (_match, name: string) => `odysseus-${name}`)
    .replace(/\/\*/g, "/odysseus")
    .replace(/\*/g, "");
}

/**
 * Each family's routes where `createApp` mounted its router (#5604 item 70). A factory's router is the one mount whose
 * every route the factory registers when built alone; its prefix is the whole chain of mounts above it, and each joined
 * pattern must be a route of the app itself.
 */
async function mountedRoutes(mounts: Mount[], families: Family[]): Promise<Route[]> {
  const prefixOf = (app: Hono<AppEnv>): string => {
    const mount = mounts.find((candidate) => candidate.child === app);
    return mount ? `${prefixOf(mount.parent)}${mount.prefix.replace(/\/$/, "")}` : "";
  };
  const rootOf = (app: Hono<AppEnv>): Hono<AppEnv> => {
    const mount = mounts.find((candidate) => candidate.child === app);
    return mount ? rootOf(mount.parent) : app;
  };
  // Registering a route reads none of a factory's dependencies beyond their presence (the training confirmation's
  // `confirm` is mounted only with its `voice`), so each is built alone with every dependency present.
  const present: unknown = new Proxy(
    {},
    { get: (_target, key) => (key === "then" ? undefined : {}) },
  );
  const routes = new Map<string, Route>();
  for (const { file, factory, covers } of families) {
    const module = (await import(join(ROUTES, file))) as Record<string, unknown>;
    const create = module[factory] as (...deps: unknown[]) => Hono<AppEnv>;
    expect(typeof create, `ROUTE_FACTORY_EXISTS ${file} ${factory}`).toBe("function");
    const alone = new Set(signature(create(present, present)));
    const found = mounts.filter(({ child }) => {
      const own = signature(child);
      return (
        own.some((entry) => !entry.startsWith("ALL ")) && own.every((entry) => alone.has(entry))
      );
    });
    expect(found.length, `ROUTE_FACTORY_MOUNTED_ONCE ${file} ${factory}`).toBe(1);
    const { child } = found[0]!;
    const prefix = prefixOf(child),
      app = rootOf(child);
    for (const { method, path } of child.routes) {
      if (covers && !covers(path)) continue;
      const pattern = `${prefix}${path === "/" ? "" : path}`;
      expect(
        app.routes.some((route) => route.method === method && route.path === pattern),
        `ROUTE_AT_ITS_MOUNT ${file} ${method} ${pattern}`,
      ).toBe(true);
      const filled = fill(pattern);
      // The filled path reaches this route's own pattern: a parameter form `fill` does not know fails here.
      const probe = new Hono();
      probe.on(method === "ALL" ? "GET" : method, pattern, (c) => c.text("matched"));
      const reached = await probe.request(filled, { method: method === "ALL" ? "GET" : method });
      expect(await reached.text(), `ROUTE_PATH_FILLED ${file} ${method} ${pattern} ${filled}`).toBe(
        "matched",
      );
      routes.set(`${method} ${filled}`, { file, method, pattern, path: filled });
    }
  }
  return [...routes.values()];
}

/** Every `createGoogle…Routes` factory in `src/routes/google-*.ts`. */
async function googleFamilies(): Promise<Family[]> {
  const families: Family[] = [];
  for (const file of [...new Bun.Glob("google-*.ts").scanSync(ROUTES)].sort()) {
    const module = (await import(join(ROUTES, file))) as Record<string, unknown>;
    for (const [factory, value] of Object.entries(module))
      if (/^createGoogle\w*Routes$/.test(factory) && typeof value === "function")
        families.push({ file, factory });
  }
  return families;
}

/** Another site's request and an unauthenticated one, each refused before the route runs, each private. */
async function expectGuardRefusalsPrivate(app: TestApp, routes: Route[], label: string) {
  for (const { file, method, path } of routes) {
    // Another site's page: the origin policy refuses any request that is not a GET before a route runs.
    const foreign = await app.fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://troy.example" },
      body: "{}",
    });
    expect(
      [foreign.status, await foreign.json(), foreign.headers.get("cache-control")],
      `${label}_ORIGIN_REFUSAL_PRIVATE ${file} ${path}`,
    ).toEqual([403, { error: "cross_origin_rejected" }, PRIVATE]);
    // No login: the authentication guard refuses before a route runs. Middleware answers every method; GET asks it.
    const asked = method === "ALL" ? "GET" : method;
    const anonymous = await app.fetch(path, {
      method: asked,
      headers: { "content-type": "application/json" },
      ...(asked === "GET" ? {} : { body: "{}" }),
    });
    expect(
      [anonymous.status, await anonymous.json(), anonymous.headers.get("cache-control")],
      `${label}_AUTH_REFUSAL_PRIVATE ${file} ${method} ${path}`,
    ).toEqual([401, { error: "Authentication required", authRequired: true }, PRIVATE]);
  }
}

describe("routes documented private stay private through the app's own refusals (#5604 items 59, 69 and 70)", () => {
  let app: TestApp;
  let mounts: Mount[];
  beforeAll(async () => {
    const booted = await bootRecordingMounts(async () =>
      createTestApp({
        env: {
          AUTH_MODE: "password",
          BRAIN_UI_PASSWORD_HASH: await testPasswordHash("the bow of Odysseus"),
          COOKIE_SECRET: "ithaca-cookie-secret-0123456789abcdef",
        },
      }),
    );
    app = booted.app;
    mounts = booted.mounts;
  });
  afterAll(async () => {
    await app?.teardown();
  });

  test("another site's request and an unauthenticated one each get private, no-store on every Google route", async () => {
    const routes = await mountedRoutes(mounts, await googleFamilies());
    // The route the app mounts only with its checks is among them.
    expect(
      routes.some(
        (route) =>
          route.method === "POST" && route.path === "/api/google/training-confirmations/confirm",
      ),
      "GOOGLE_CONDITIONAL_ROUTE_FOUND",
    ).toBe(true);
    // Every factory registers routes: the route families all take part.
    expect([...new Set(routes.map((route) => route.file))], "GOOGLE_ROUTE_FAMILIES_FOUND").toEqual([
      "google-approvals.ts",
      "google-details.ts",
      "google-disconnect.ts",
      "google-read-grants.ts",
      "google-settings.ts",
      "google-training-confirmations.ts",
      "google-undo.ts",
    ]);
    // A router's own middleware is requested too.
    expect(
      routes.some((route) => route.method === "ALL"),
      "GOOGLE_MIDDLEWARE_ROUTES_FOUND",
    ).toBe(true);
    await expectGuardRefusalsPrivate(app, routes, "GOOGLE");
  });

  test("another site's request and an unauthenticated one each get private, no-store on every storage, history restoration, configuration coverage and trust Settings route (#5604 item 69)", async () => {
    const routes = await mountedRoutes(mounts, PRIVATE_FAMILIES);
    // Each family the documentation names, at the paths it names.
    expect(
      routes.map((route) => `${route.method} ${route.path}`),
      "PRIVATE_ROUTES_FOUND",
    ).toEqual(
      expect.arrayContaining([
        "GET /api/storage",
        "GET /api/storage/history",
        "GET /api/storage/guidance",
        "GET /api/storage/events",
        "GET /api/storage/maintenance",
        "GET /api/storage/removals",
        "POST /api/sessions/odysseus-sessionId/turns/odysseus-turnId/revert",
        "GET /api/sessions/odysseus-sessionId/turns/odysseus-turnId/revert/odysseus-operationId",
        "GET /api/journal/configuration-coverage",
        "GET /api/trust-settings/odysseus-request",
        "POST /api/trust-settings/commit",
      ]),
    );
    expect([...new Set(routes.map((route) => route.file))], "PRIVATE_ROUTE_FAMILIES_FOUND").toEqual(
      PRIVATE_FAMILIES.map((family) => family.file),
    );
    // Only configuration coverage of the journal's routes.
    expect(
      routes.filter((route) => route.file === "journal.ts").map((route) => route.path),
      "PRIVATE_JOURNAL_COVERAGE_ONLY",
    ).toEqual(["/api/journal/configuration-coverage"]);
    await expectGuardRefusalsPrivate(app, routes, "PRIVATE");
  });
});

test("the Gmail detail route answers private, no-store where it is mounted alone (#5604 item 59)", async () => {
  // No principal: the route's own refusal, before any of its dependencies is read.
  const routes = new Hono<AppEnv>().route("/api", createGoogleDetailRoutes({} as never));
  const answer = await routes.fetch(
    new Request("http://localhost/api/sessions/ithaca/google/gmail/messages/18c2f0a1b2c3d4e5/body"),
  );
  expect(
    [answer.status, answer.headers.get("cache-control")],
    "GMAIL_DETAIL_ROUTE_PRIVATE",
  ).toEqual([401, PRIVATE]);
});
