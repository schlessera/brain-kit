/**
 * Every answer on a Google route is `Cache-Control: private, no-store` (#5604 item 59), the refusals the app gives
 * before any route runs included: the origin policy's 403 to another site's request and the authentication guard's
 * 401. Proved through `createApp`'s own stack for every route each `src/routes/google-*.ts` factory registers, so a
 * route added there is covered without a list to keep; and the Gmail detail route's own header, for where it is
 * mounted alone.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Hono } from "hono";
import type { AppEnv } from "../src/app-env.js";
import { createGoogleDetailRoutes } from "../src/routes/google-details.js";
import { createTestApp, type TestApp } from "./helpers/test-app.js";

const PRIVATE = "private, no-store";

/** Each Google route factory's routes, by file: its method and its path under `/api`, every parameter filled. */
async function googleRoutes(): Promise<Array<{ file: string; method: string; path: string }>> {
  const routes = new Map<string, { file: string; method: string; path: string }>();
  const dir = join(import.meta.dir, "../src/routes");
  for (const file of [...new Bun.Glob("google-*.ts").scanSync(dir)].sort()) {
    const module = (await import(join(dir, file))) as Record<string, unknown>;
    for (const [name, factory] of Object.entries(module)) {
      if (!/^createGoogle\w*Routes$/.test(name) || typeof factory !== "function") continue;
      // Registering a route reads none of its dependencies, except that the training confirmation's `confirm` is
      // mounted only with its checks (`voice`), as `createApp` gives them: present, so every route registers.
      const app = (factory as (deps: never) => Hono<AppEnv>)({ voice: {} } as never);
      // A route's middleware (`ALL`) and each of its handlers are entries of their own: one request per route.
      for (const route of app.routes) {
        if (route.method === "ALL") continue;
        const path = `/api${route.path.replace(/:(\w+)/g, (_match, param: string) => `odysseus-${param}`)}`;
        routes.set(`${route.method} ${path}`, { file, method: route.method, path });
      }
    }
  }
  return [...routes.values()];
}

describe("Google routes stay private through the app's own refusals (#5604 item 59)", () => {
  let app: TestApp;
  beforeAll(async () => {
    app = await createTestApp({
      env: {
        AUTH_MODE: "password",
        BRAIN_UI_PASSWORD_HASH: await Bun.password.hash("the bow of Odysseus"),
        COOKIE_SECRET: "ithaca-cookie-secret-0123456789abcdef",
      },
    });
  });
  afterAll(async () => {
    await app?.teardown();
  });

  test("another site's request and an unauthenticated one each get private, no-store on every Google route", async () => {
    const routes = await googleRoutes();
    // The route mounted only with its checks is among them.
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
    for (const { file, method, path } of routes) {
      const body = method === "GET" ? {} : { body: "{}" };
      // Another site's page: the origin policy refuses any request that is not a GET before a route runs.
      const foreign = await app.fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://troy.example" },
        body: "{}",
      });
      expect(
        [foreign.status, await foreign.json(), foreign.headers.get("cache-control")],
        `GOOGLE_ORIGIN_REFUSAL_PRIVATE ${file} ${path}`,
      ).toEqual([403, { error: "cross_origin_rejected" }, PRIVATE]);
      // No login: the authentication guard refuses before a route runs.
      const anonymous = await app.fetch(path, {
        method,
        headers: { "content-type": "application/json" },
        ...body,
      });
      expect(
        [anonymous.status, await anonymous.json(), anonymous.headers.get("cache-control")],
        `GOOGLE_AUTH_REFUSAL_PRIVATE ${file} ${method} ${path}`,
      ).toEqual([401, { error: "Authentication required", authRequired: true }, PRIVATE]);
    }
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
