import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { httpContractApp } from "./helpers/http-contract-app";
import { documentedRoutes, httpSpecification } from "./helpers/http-spec";

test("real app method/path inventory equals the complete classified HTTP specification", async () => {
  expect(documentedRoutes.length).toBeGreaterThan(0);
  expect(new Set(documentedRoutes.map((r) => `${r.method} ${r.path}`)).size).toBe(
    documentedRoutes.length,
  );
  for (const staticRoot of [false, true]) {
    const t = await httpContractApp({ staticRoot });
    try {
      const declared = [
        ...new Set(t.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`)),
      ].sort();
      const specified = documentedRoutes
        .filter((r) => !r.conditional || staticRoot)
        .map((r) => `${r.method} ${r.path}`)
        .sort();
      expect(declared).toEqual(specified);
      if (!staticRoot) {
        const proseCounts = [
          ...httpSpecification.matchAll(/(?: (\d+) unique declared|All (\d+) declared endpoints)/g),
        ].map((m) => Number(m[1] ?? m[2]));
        expect(proseCounts.length).toBe(2);
        expect(proseCounts).toEqual([declared.length, declared.length]);
      }
      const middleware = [
        ...new Set(t.routes.filter((r) => r.method === "ALL").map((r) => r.path)),
      ].sort();
      expect(middleware).toEqual([
        "/*",
        "/api/*",
        "/api/apify*",
        "/api/auth/passkey/*",
        "/api/auth/principals/*",
        "/api/bootstrap",
        "/api/brain/briefing",
        "/api/brain/list",
        "/api/brain/search",
        "/api/brain/stats",
        "/api/brain/stats/history",
        "/api/files/links/*",
        "/api/google/*",
        "/api/google/approvals*",
        "/api/google/training-confirmations*",
        "/api/graph/*",
        "/api/internal/inbox/poke",
        "/api/journal/configuration-coverage",
        "/api/secret-requests/*",
        "/api/secrets",
        "/api/secrets/*",
        "/api/sessions",
        "/api/sessions/:id/google/*",
        "/api/sessions/:id/google/allowances*",
        "/api/sessions/:id/google/inverses*",
        "/api/sessions/:id/google/read-grants*",
        "/api/sessions/:id/safety/reviews/*",
        "/api/sessions/:sessionId/turns/:turnId/revert*",
        "/api/sessions/:sessionId/turns/:turnId/revert/*",
        "/api/storage*",
        "/api/storage/*",
        "/api/storage/maintenance*",
        "/api/storage/removals*",
        "/api/trust-settings*",
        "/api/trust-settings/*",
        "/api/vpn-check",
      ]);
      expect(t.routes.filter((r) => r.method === "ALL" && r.path === "/*")).toHaveLength(
        staticRoot ? 3 : 2,
      );
      expect(t.routes.some((r) => r.method === "HEAD" || r.method === "OPTIONS")).toBe(false);
    } finally {
      await t.close();
    }
  }
});

test("implicit HEAD preserves every ordinary GET handler's status and headers while suppressing its body", async () => {
  const t = await httpContractApp({ staticRoot: true });
  try {
    // Parameterized rows use a missing ID/path, still reaching their actual
    // handler. WebSocket admission deliberately requires an actual GET.
    for (const route of documentedRoutes.filter((r) => r.method === "GET" && r.path !== "/ws")) {
      const path = route.path.replace(/:[^/]+/g, "missing").replace("/*", "/deep/link");
      const get = await t.fetch(path);
      const head = await t.fetch(path, { method: "HEAD" });
      expect({ path, status: head.status }).toEqual({ path, status: get.status });
      expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"));
      if (path.startsWith("/api/trust-settings"))
        expect([...head.headers]).toEqual([...get.headers]);
      expect({
        path,
        vary: head.headers.get("vary"),
        cache: head.headers.get("cache-control"),
      }).toEqual({ path, vary: get.headers.get("vary"), cache: get.headers.get("cache-control") });
      expect(await head.text()).toBe("");
      await get.arrayBuffer();
    }
  } finally {
    await t.close();
  }
});

test("configured CORS preflight runs before authentication and refuses unapproved origins", async () => {
  const t = await httpContractApp({
    env: {
      AUTH_MODE: "proxy",
      TRUST_PROXY: "1",
      PROXY_AUTH_HEADER: "x-fixture-user",
      ALLOWED_ORIGINS: "https://client.example",
    },
  });
  try {
    const response = await t.fetch("/api/status", {
      method: "OPTIONS",
      headers: {
        origin: "https://client.example",
        "access-control-request-method": "PUT",
        "access-control-request-headers":
          "Content-Type,Content-SHA256,Speech-Provider,X-Brain-Principal-Key,X-File-Name",
      },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("https://client.example");
    expect(response.headers.get("access-control-allow-methods")?.split(",").sort()).toEqual([
      "DELETE",
      "GET",
      "POST",
      "PUT",
    ]);
    expect(response.headers.get("access-control-allow-headers")).toBe(
      "Content-Type,If-Match,Idempotency-Key,Content-SHA256,Speech-Provider,X-Brain-Principal-Key,X-File-Name",
    );
    expect(response.headers.get("access-control-allow-credentials")).toBe("true");
    expect(await response.text()).toBe("");
    expect(
      (
        await t.fetch("/api/status", {
          method: "OPTIONS",
          headers: { origin: "https://attacker.example" },
        })
      ).status,
    ).toBe(403);
    expect((await t.fetch("/api/status")).status).toBe(401);
  } finally {
    await t.close();
  }
  const unconfigured = await httpContractApp({
    env: { AUTH_MODE: "proxy", TRUST_PROXY: "1", PROXY_AUTH_HEADER: "x-fixture-user" },
  });
  try {
    expect((await unconfigured.fetch("/api/status", { method: "OPTIONS" })).status).toBe(401);
    expect(
      (
        await unconfigured.fetch("/api/status", {
          method: "OPTIONS",
          headers: { "x-fixture-user": "Odysseus" },
        })
      ).status,
    ).toBe(404);
  } finally {
    await unconfigured.close();
  }
});

test("conditional SPA fallback serves deep links, preserves API precedence and reports a missing index", async () => {
  const t = await httpContractApp({ staticRoot: true });
  try {
    const deep = await t.fetch("/deep/link");
    expect(deep.status).toBe(200);
    expect(deep.headers.get("content-type")).toContain("text/html");
    expect(await deep.text()).toContain("<main>Harbor</main>");
    expect((await (await t.fetch("/api/health")).json()).status).toBe("healthy");
    const unknownApi = await t.fetch("/api/no-such-route");
    expect(unknownApi.headers.get("content-type")).toContain("text/html");
    expect(await unknownApi.text()).toContain("<main>Harbor</main>");
    rmSync(join(t.staticRoot, "index.html"));
    expect((await t.fetch("/deep/link")).status).toBe(404);
  } finally {
    await t.close();
  }
});

test("conditional static middleware serves existing assets before the SPA fallback", async () => {
  const t = await httpContractApp({ staticRoot: true });
  try {
    const asset = await t.fetch("/fixture.css");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("text/css");
    expect(await asset.text()).toBe("main { color: #123456; }");
  } finally {
    await t.close();
  }
});

test("bootstrap keeps non-owner refusals per section and does not invent a visit", async () => {
  const t = await httpContractApp({
    env: { AUTH_MODE: "proxy", TRUST_PROXY: "1", PROXY_AUTH_HEADER: "x-fixture-user" },
  });
  try {
    const get = (path: string) =>
      t.fetch("/api/" + path, { headers: { "x-fixture-user": "Penelope" } });
    const unauth = await t.fetch("/api/bootstrap");
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("cache-control")).toBe("private, no-store");
    const result = await get(
      "bootstrap?include=inbox,digest,providers,runs,grants&session=fixture-session&client=ithaca",
    );
    expect(result.status).toBe(200);
    const { sections } = await result.json();
    expect(sections.inbox.status).toBe(403);
    expect(sections.providers.status).toBe(200);
    expect(sections.digest.body.digest).toBeNull();
    for (const [key, path] of Object.entries({
      digest: "activity/digest?client=ithaca",
      inbox: "activity/inbox",
      runs: "activity/runs?session=fixture-session&include=spans&limit=10",
      grants: "sessions/fixture-session/network-grants",
    })) {
      const response = await get(path);
      expect(sections[key]).toEqual({ status: response.status, body: await response.json() });
    }
  } finally {
    await t.close();
  }
});
