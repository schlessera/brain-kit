import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSignedCookie } from "hono/cookie";
import { until } from "../../../tests/helpers/until.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createPrincipal } from "../src/db/principals.js";
import { getSetting } from "../src/db/settings.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { expectRejection } from "./helpers/expect-rejection.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createFixtureApp } from "./helpers/native-app-fixture.js";
import { seedServingDb } from "./helpers/serving-seed.js";
import { createTestApp, type TestApp } from "./helpers/test-app.js";
import { testServerConfig } from "./helpers/test-config.js";

const SECRET = "file-links-fixture-secret-0123456789";
const env = {
  AUTH_MODE: "password",
  BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
  COOKIE_SECRET: SECRET,
};
const publicArtifactOrigin = "https://share.example";
const API = "/api/files/links";
const PATH = ".brain/scratch/beacon.html";
const HTML = "<!doctype html><title>Ithaca</title><script>document.title += ' lit'</script>\n";
const reviewed = (path = PATH, html = HTML) =>
  JSON.stringify({ path, sha256: createHash("sha256").update(html).digest("hex") });
const requestHeaders = (cookie: string) => ({
  cookie,
  host: "localhost",
  origin: "http://localhost",
  "content-type": "application/json",
});

async function signIn(t: TestApp, createdBy?: string) {
  const principal = seedServingDb(t.app.db, (db) =>
    createPrincipal(db, {
      ...(createdBy
        ? { authMethod: "delegated" as const, createdBy, label: "Telemachus" }
        : { authMethod: "password" as const, label: "Penelope" }),
      ttlSeconds: 3600,
    }),
  );
  const cookie = (await generateSignedCookie("brain_ui_session", principal.id, SECRET)).split(
    ";",
  )[0]!;
  return { id: principal.id, cookie };
}

const observability = createRecordingObservability();
let app: TestApp;
let owner: Awaited<ReturnType<typeof signIn>>;
beforeAll(async () => {
  app = await createTestApp({ env, appOptions: { publicArtifactOrigin, observability } });
  owner = await signIn(app);
  mkdirSync(join(app.brainPath, ".brain/scratch"), { recursive: true });
  writeFileSync(join(app.brainPath, PATH), HTML);
});
afterEach(() => {
  seedServingDb(app.app.db, (db) => db.exec("DELETE FROM file_links"));
});
afterAll(() => app.teardown());

async function manage(
  method: string,
  suffix = "",
  body?: string,
  headers = requestHeaders(owner.cookie),
) {
  const response = await app.fetch(API + suffix, { method, body, headers });
  expect(response.headers.get("cache-control"), method + " " + API + suffix).toBe(
    "private, no-store",
  );
  return response;
}
const recipient = (url: string, method = "GET") =>
  app.app.publicArtifactFetch!(new Request(url, { method }));
async function publish(path = PATH, html = HTML) {
  const response = await manage("POST", "", reviewed(path, html));
  expect(response.status).toBe(201);
  return (await response.json()) as {
    id: string;
    url: string;
    path: string;
    createdAt: number;
  };
}

test("the owner can publish a reviewed HTML snapshot to the configured share origin", async () => {
  const link = await publish();
  expect(link.path).toBe(PATH);
  expect(link.url).toMatch(/^https:\/\/share\.example\/s\/[a-zA-Z0-9_-]{43}$/);
  expect(Object.keys(link).sort()).toEqual(["createdAt", "id", "path", "url"]);
  expect(link.createdAt).toBeGreaterThan(0);
  expect(await (await manage("GET", "?capability=1")).json()).toEqual({ enabled: true });
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [link] });
  expect(await recipient(link.url).text()).toBe(HTML);
});

test("even a link sent to the private listener cannot serve the snapshot or log its token", async () => {
  observability.logs.clear();
  const link = await publish();
  const path = new URL(link.url).pathname;
  expect(await recipient(link.url).text()).toBe(HTML);
  expect((await app.fetch(path)).status).toBe(404);
  const logs = observability.logs;
  expect(logs.find({ scope: "http" }).map((row) => row.attributes.path)).toEqual([
    API,
    "/s/[redacted]",
  ]);
  expect(JSON.stringify(logs.records())).not.toContain(path.slice(3));
});

test("public GET and HEAD sandbox inline interaction and keep the path and app session private", async () => {
  const link = await publish();
  for (const method of ["GET", "HEAD"]) {
    const response = recipient(link.url, method);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(HTML)));
    expect(response.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(JSON.stringify([...response.headers])).not.toContain(PATH);
    expect(await response.text()).toBe(method === "GET" ? HTML : "");
  }
});

test("a link keeps every reviewed byte after edits and deletion, then revocation removes the copy", async () => {
  const path = "sail.HTM";
  const source = join(app.brainPath, path);
  // Cross two storage part boundaries and leave a short final part.
  const page = HTML + "<p>" + "Ἰθάκη ".repeat(14000) + "</p>";
  writeFileSync(source, page);
  const link = await publish(path, page);
  writeFileSync(source, HTML);
  expect(await recipient(link.url).text()).toBe(page);
  unlinkSync(source);
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [link] });
  expect(await recipient(link.url).text()).toBe(page);
  expect((await manage("DELETE", "/" + link.id)).status).toBe(204);
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [] });
  expect(recipient(link.url).status).toBe(404);
  expect(app.app.db.query("SELECT count(*) AS n FROM file_link_parts").get()).toEqual({ n: 0 });
});

test("an old snapshot stays listed and readable until the owner revokes it", async () => {
  const link = await publish();
  seedServingDb(app.app.db, (db) =>
    db.query("UPDATE file_links SET created_at = 1 WHERE id = ?").run(link.id),
  );
  expect(await (await manage("GET")).json()).toEqual({
    enabled: true,
    links: [{ ...link, createdAt: 1 }],
  });
  expect(await recipient(link.url).text()).toBe(HTML);
  expect((await manage("DELETE", "/" + link.id)).status).toBe(204);
  expect(recipient(link.url).status).toBe(404);
});

test("the public handler answers revoked and unknown links and unrelated requests alike", async () => {
  const revoked = await publish();
  const active = await publish();
  expect(revoked.url).not.toBe(active.url);
  expect((await manage("DELETE", "/" + revoked.id)).status).toBe(204);
  const unavailable = recipient(publicArtifactOrigin + "/s/" + "a".repeat(43));
  expect(unavailable.status).toBe(404);
  const message = "This shared link is unavailable.";
  expect(await unavailable.text()).toBe(message);
  for (const request of [
    recipient(revoked.url),
    recipient(active.url, "POST"),
    app.app.publicArtifactFetch!(new Request(active.url, { headers: { host: "other.example" } })),
    recipient(active.url.replace(publicArtifactOrigin, "https://other.example")),
    recipient(publicArtifactOrigin + "/s/" + active.id),
    recipient(publicArtifactOrigin + "/api/files/html?path=" + PATH),
    recipient(publicArtifactOrigin + "/api/health"),
    recipient(publicArtifactOrigin + "/"),
  ]) {
    expect(request.status).toBe(404);
    expect(await request.text()).toBe(message);
  }
  const head = recipient(revoked.url, "HEAD");
  expect(head.status).toBe(404);
  expect(await head.text()).toBe("");
  expect(await recipient(active.url).text()).toBe(HTML);
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [active] });
});

test("only the authenticated owner can discover, list, create or revoke public links", async () => {
  const link = await publish();
  const agent = await signIn(app, owner.id);
  for (const [cookie, status] of [
    ["", 401],
    [agent.cookie, 403],
  ] as const) {
    const headers = requestHeaders(cookie);
    expect((await manage("GET", "?capability=1", undefined, headers)).status).toBe(status);
    expect((await manage("GET", "", undefined, headers)).status).toBe(status);
    expect((await manage("POST", "", reviewed(), headers)).status).toBe(status);
    expect((await manage("DELETE", "/" + link.id, undefined, headers)).status).toBe(status);
  }
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [link] });
});

test("an owner session revoked during the request body cannot publish the file", async () => {
  const device = await signIn(app);
  let revocationStatus = 0;
  // With no read-ahead, pull runs only once the admitted request needs its body.
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const revoked = await app.fetch("/api/auth/principals/" + device.id, {
          method: "DELETE",
          headers: requestHeaders(owner.cookie),
        });
        revocationStatus = revoked.status;
        controller.enqueue(new TextEncoder().encode(reviewed()));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const result = await app.fetch(API, {
    method: "POST",
    headers: requestHeaders(device.cookie),
    body,
  });
  expect(revocationStatus).toBe(200);
  expect(result.status).toBe(403);
  expect(await result.json()).toEqual({ error: "forbidden" });
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [] });
});

test("both mutations require the exact Origin even when fetch metadata claims same origin", async () => {
  const link = await publish();
  for (const origin of ["", "https://other.example"]) {
    const headers = { ...requestHeaders(owner.cookie), origin, "sec-fetch-site": "same-origin" };
    expect((await manage("POST", "", reviewed(), headers)).status).toBe(403);
    expect((await manage("DELETE", "/" + link.id, undefined, headers)).status).toBe(403);
  }
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [link] });
});

test("publication requires JSON and a matching digest of the current file", async () => {
  const text = { ...requestHeaders(owner.cookie), "content-type": "text/plain" };
  expect((await manage("POST", "", reviewed(), text)).status).toBe(415);
  expect((await manage("POST", "", JSON.stringify({ path: PATH }))).status).toBe(400);
  const inline = JSON.stringify({ ...JSON.parse(reviewed()), html: HTML });
  expect((await manage("POST", "", inline)).status).toBe(400);
  expect((await manage("POST", "", reviewed().padEnd(16 * 1024 + 1))).status).toBe(413);
  const stale = await manage("POST", "", reviewed(PATH, HTML.replace("lit", "dim")));
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ error: "file_changed" });
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [] });
});

test("the owner can share only bounded HTML inside the brain and cannot publish an attachment by alias", async () => {
  const root = app.brainPath;
  writeFileSync(join(root, "arrival.md"), HTML);
  symlinkSync("arrival.md", join(root, "disguised.html"));
  const originals = ".brain-ui/attachments/11111111-2222-4333-8444-555555555555";
  mkdirSync(join(root, originals), { recursive: true });
  writeFileSync(join(root, originals, "original.html"), HTML);
  symlinkSync(originals + "/original.html", join(root, "alias.html"));
  writeFileSync(join(root, "large.html"), HTML);
  truncateSync(join(root, "large.html"), 25 * 1024 * 1024 + 1);
  for (const [path, status, error] of [
    ["arrival.md", 400, "not_html"],
    ["disguised.html", 400, "not_html"],
    ["../outside.html", 400, "invalid_path"],
    ["missing.html", 404, "not_found"],
    ["alias.html", 404, "not_found"],
    ["large.html", 413, "file_too_large"],
  ] as const) {
    const response = await manage("POST", "", reviewed(path));
    expect({ path, status: response.status }).toEqual({ path, status });
    expect(await response.json()).toMatchObject({ error });
  }
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [] });
});

test("a split-origin client cannot create a link or see an existing one", async () => {
  const link = await publish();
  const headers = { ...requestHeaders(owner.cookie), origin: "https://other.example" };
  expect(await (await manage("GET", "", undefined, headers)).json()).toEqual({
    enabled: false,
    links: [],
  });
  expect((await manage("POST", "", reviewed(), headers)).status).toBe(403);
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [link] });
});

test.each(["share.example", "share.example:8443"])(
  "an owner on %s can revoke existing links but cannot publish or copy on the share hostname",
  async (host) => {
    const link = await publish();
    const origin = "https://" + host;
    const headers = {
      ...requestHeaders(owner.cookie),
      host,
      origin,
    };
    const endpoint = origin + API;
    expect(await recipient(link.url).text()).toBe(HTML);
    const get = await app.fetch(endpoint, { headers });
    expect(await get.json()).toEqual({
      enabled: false,
      configurationError: "same_hostname",
      links: [{ id: link.id, path: link.path, createdAt: link.createdAt, revokeOnly: true }],
    });
    expect(await (await app.fetch(endpoint + "?capability=1", { headers })).json()).toEqual({
      enabled: false,
      configurationError: "same_hostname",
    });
    expect(getSetting(app.app.db, "fileLinks.lastConfigurationFailure", null)).toMatchObject({
      errorClass: "sharing_configuration",
      reason: "same_hostname",
    });
    expect((await app.fetch(endpoint, { headers, method: "POST", body: reviewed() })).status).toBe(
      404,
    );
    const url = endpoint + "/" + link.id;
    expect(
      (
        await app.fetch(url, {
          method: "DELETE",
          headers: { ...headers, origin: "https://other.example" },
        })
      ).status,
    ).toBe(403);
    expect(recipient(link.url).status).toBe(200);
    expect((await app.fetch(url, { headers, method: "DELETE" })).status).toBe(204);
    expect(recipient(link.url).status).toBe(404);
  },
);

for (const [name, origin, password] of [
  ["missing origin", undefined, true],
  ["insecure origin", "http://share.example", true],
  ["unauthenticated app", publicArtifactOrigin, false],
] as const) {
  test(
    "sharing is disabled without affecting private previews on a host with " + name,
    async () => {
      const t = await createTestApp({
        env: password ? env : {},
        appOptions: { publicArtifactOrigin: origin, observability: createRecordingObservability() },
      });
      try {
        const headers = requestHeaders(password ? (await signIn(t)).cookie : "");
        writeFileSync(join(t.brainPath, "voyage.html"), HTML);
        expect(t.app.publicArtifactFetch).toBeUndefined();
        expect(await (await t.fetch(API, { headers })).json()).toEqual({
          enabled: false,
          links: [],
        });
        expect(
          (await t.fetch(API, { method: "POST", headers, body: reviewed("voyage.html") })).status,
        ).toBe(404);
        const preview = await t.fetch("/api/files/html?path=voyage.html", { headers });
        expect(await preview.text()).toBe(HTML);
        const cause = getSetting(t.app.db, "fileLinks.lastConfigurationFailure", null);
        if (origin) {
          expect(structuredClone(cause)).toMatchObject({
            errorClass: "sharing_configuration",
            reason: password ? "invalid_origin" : "unsupported_auth",
            at: expect.any(Number),
            scope: "file-links",
            callSite: "createFileLinks",
          });
          expect(JSON.stringify(cause)).not.toContain(origin);
        } else expect(cause).toBeNull();
        expect(await (await t.fetch(API + "?capability=1", { headers })).json()).toEqual({
          enabled: false,
          ...(origin
            ? { configurationError: password ? "invalid_origin" : "unsupported_auth" }
            : {}),
        });
      } finally {
        await t.teardown();
      }
    },
  );
}

test.each(["", ":memory:"])(
  "ephemeral database %j cannot promise permanent links",
  async (dbPath) => {
    const brain = mkdtempSync(join(tmpdir(), "odysseus-temporary-links-"));
    let host: Awaited<ReturnType<typeof createFixtureApp>> | undefined;
    try {
      host = await createFixtureApp({
        config: testServerConfig(
          { brain, db: ":memory:" },
          {
            AUTH_MODE: "tailscale",
            TRUST_PROXY: "1",
          },
        ),
        dbPath,
        publicArtifactOrigin,
        registry: createStaticBackendRegistry([makeFakeBackend({ id: "fixture" })]),
        observability: createRecordingObservability(),
      });
      const request = (path: string, init?: RequestInit) =>
        host!.fetch(
          new Request("http://localhost" + path, {
            ...init,
            headers: { ...requestHeaders(""), "x-forwarded-for": "100.64.0.7" },
          }),
        );
      writeFileSync(join(brain, "voyage.html"), HTML);
      expect(await (await request("/api/files/html?path=voyage.html")).text()).toBe(HTML);
      expect((await request(API, { method: "POST", body: reviewed("voyage.html") })).status).toBe(
        404,
      );
      expect(host.publicArtifactFetch).toBeUndefined();
      expect(getSetting(host.db, "fileLinks.lastConfigurationFailure", null)).toMatchObject({
        errorClass: "sharing_configuration",
        reason: "ephemeral_database",
      });
      expect(await (await request(API + "?capability=1")).json()).toEqual({
        enabled: false,
        configurationError: "ephemeral_database",
      });
    } finally {
      await host?.close();
      rmSync(brain, { recursive: true, force: true });
    }
  },
);

test.each(["count", "bytes"] as const)(
  "the %s limit admits exactly its capacity and revocation makes room again",
  async (limit) => {
    const first = await publish();
    // Seed the already-charged usage so the two real writes exercise the exact
    // limit without allocating 128 MiB of payloads or issuing 100 requests.
    seedServingDb(app.app.db, (db) => {
      if (limit === "bytes") {
        db.query("UPDATE file_links SET size = ? WHERE id = ?").run(
          128 * 1024 * 1024 - Buffer.byteLength(HTML),
          first.id,
        );
      } else {
        db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 98)
        INSERT INTO file_links (id,token,brain,origin,path,size,created_at)
        SELECT 'row-'||i,'link-'||i,brain,origin,path,size,created_at FROM file_links, n`);
      }
    });
    const last = await publish();
    const over = await manage("POST", "", reviewed());
    expect(over.status).toBe(429);
    expect(await over.json()).toEqual({ error: "link_limit" });
    expect((await manage("DELETE", "/" + first.id)).status).toBe(204);
    const next = await publish();
    expect(await recipient(last.url).text()).toBe(HTML);
    expect(await recipient(next.url).text()).toBe(HTML);
  },
);

test.each(["", ":80", ":8443"])(
  "the private operator behind a trusted TLS proxy can publish and revoke with Tailscale auth on share.example%s",
  async (port) => {
    const authority = "share.example" + port;
    const t = await createTestApp({
      env: { AUTH_MODE: "tailscale", TRUST_PROXY: "1" },
      appOptions: {
        publicArtifactOrigin: "https://" + authority,
        observability: createRecordingObservability(),
      },
    });
    const headers = {
      host: "app.example",
      origin: "https://app.example",
      "x-forwarded-proto": "https",
      "x-forwarded-for": "100.64.0.7",
      "content-type": "application/json",
    };
    try {
      writeFileSync(join(t.brainPath, "voyage.html"), HTML);
      expect(
        (await t.fetch(API, { headers: { ...headers, "x-forwarded-for": "192.0.2.1" } })).status,
      ).toBe(403);
      const created = await t.fetch(API, {
        method: "POST",
        headers,
        body: reviewed("voyage.html"),
      });
      expect(created.status).toBe(201);
      const link = (await created.json()) as { id: string; url: string };
      const open = () => t.app.publicArtifactFetch!(new Request(link.url));
      expect(await open().text()).toBe(HTML);
      const path = new URL(link.url).pathname;
      const proxied = (host: string, internalHost = host) =>
        t.app.publicArtifactFetch!(
          new Request("http://" + internalHost + path, { headers: { host } }),
        );
      expect(await proxied(authority).text()).toBe(HTML);
      if (!port) expect(await proxied("SHARE.example:443").text()).toBe(HTML);
      expect(proxied("other.example", authority).status).toBe(404);
      expect(proxied("share.example:8080", authority).status).toBe(404);
      expect(proxied(authority, "share.example:8080").status).toBe(404);
      if (port) expect(proxied("share.example", authority).status).toBe(404);
      expect((await t.fetch(API + "/" + link.id, { method: "DELETE", headers })).status).toBe(204);
      expect(open().status).toBe(404);
      expect(proxied(authority).status).toBe(404);
    } finally {
      await t.teardown();
    }
  },
);

test("the HTML content digest identifies the original UTF-16 bytes including the BOM", async () => {
  const path = "loom.html";
  const bytes = Buffer.from("\uFEFF" + HTML, "utf16le");
  const source = join(app.brainPath, path);
  writeFileSync(source, bytes);
  const headers = requestHeaders(owner.cookie);
  const response = await app.fetch("/api/files/content?path=" + path, { headers });
  expect(response.status).toBe(200);
  const { htmlSha256 } = (await response.json()) as { htmlSha256: string };
  expect(htmlSha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  const preview = () => app.fetch(`/api/files/html?path=${path}&sha256=${htmlSha256}`, { headers });
  const create = () => manage("POST", "", JSON.stringify({ path, sha256: htmlSha256 }));
  expect(Buffer.from(await (await preview()).arrayBuffer())).toEqual(bytes);

  writeFileSync(source, Buffer.from("\uFEFF" + HTML.replace("lit", "dim"), "utf16le"));
  for (const result of [await preview(), await create()]) {
    expect(result.status).toBe(409);
    expect(await result.json()).toEqual({ error: "file_changed" });
  }
  writeFileSync(source, bytes);
  expect(Buffer.from(await (await preview()).arrayBuffer())).toEqual(bytes);
  const created = await create();
  expect(created.status).toBe(201);
  const link = (await created.json()) as { url: string };
  expect(Buffer.from(await recipient(link.url).arrayBuffer())).toEqual(bytes);
});

test("after a hostname change the owner can revoke inactive links to reclaim quota", async () => {
  const link = await publish();
  seedServingDb(app.app.db, (db) =>
    db
      .query("UPDATE file_links SET origin = ?, size = ? WHERE id = ?")
      .run("https://old.example", 128 * 1024 * 1024, link.id),
  );
  expect(recipient(link.url).status).toBe(404);
  expect((await manage("POST", "", reviewed())).status).toBe(429);
  expect(await (await manage("GET")).json()).toEqual({
    enabled: true,
    links: [{ id: link.id, path: link.path, createdAt: link.createdAt, inactive: true }],
  });
  expect((await manage("DELETE", "/" + link.id)).status).toBe(204);
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [] });
  const replacement = await publish();
  expect(await recipient(replacement.url).text()).toBe(HTML);
});

test("restoring to a different brain cannot exhaust its quota with inaccessible links", async () => {
  const prior = await publish();
  seedServingDb(app.app.db, (db) =>
    db
      .query("UPDATE file_links SET brain = ?, size = ? WHERE id = ?")
      .run("another-brain", 128 * 1024 * 1024, prior.id),
  );
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [] });
  const current = await publish();
  expect(await recipient(current.url).text()).toBe(HTML);
  expect(recipient(prior.url).status).toBe(404);
});

test("a link from another brain is hidden, unavailable and cannot be revoked here", async () => {
  const local = await publish();
  const foreign = await publish();
  seedServingDb(app.app.db, (db) =>
    db.query("UPDATE file_links SET brain = ? WHERE id = ?").run("another-brain", foreign.id),
  );
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [local] });
  expect(recipient(foreign.url).status).toBe(404);
  expect((await manage("DELETE", "/" + foreign.id)).status).toBe(204);
  expect(app.app.db.query("SELECT brain FROM file_links WHERE id = ?").get(foreign.id)).toEqual({
    brain: "another-brain",
  });
  expect(await recipient(local.url).text()).toBe(HTML);
});

test("the HTML preview refuses bytes different from the version reviewed in Files", async () => {
  const sha256 = createHash("sha256").update(HTML.replace("lit", "dim")).digest("hex");
  const url = `/api/files/html?path=${PATH}&sha256=${sha256}`;
  const headers = requestHeaders(owner.cookie);
  const mismatch = await app.fetch(url, { headers });
  expect(mismatch.status).toBe(409);
  expect(await mismatch.json()).toEqual({ error: "file_changed" });
  const head = await app.fetch(url, { method: "HEAD", headers });
  expect(head.status).toBe(409);
  expect(await head.text()).toBe("");
  expect(await (await app.fetch("/api/files/html?path=" + PATH, { headers })).text()).toBe(HTML);
});

async function publishChart() {
  const page = HTML.padEnd(2 * 64 * 1024 + 1);
  writeFileSync(join(app.brainPath, "chart.html"), page);
  return publish("chart.html", page);
}

function removeMiddlePart(id: string) {
  const result = seedServingDb(app.app.db, (db) =>
    db.query("DELETE FROM file_link_parts WHERE link_id = ? AND part = 1").run(id),
  );
  expect(result.changes).toBe(1);
}

test("a missing snapshot part hides only that URL and leaves the unavailable copy revocable", async () => {
  const broken = await publishChart();
  const healthy = await publish();
  removeMiddlePart(broken.id);

  const missing = recipient(broken.url);
  expect(missing.status).toBe(404);
  expect(await missing.text()).toBe("This shared link is unavailable.");
  expect(recipient(broken.url, "HEAD").status).toBe(404);
  const { links } = (await (await manage("GET")).json()) as { links: unknown[] };
  expect(links).toHaveLength(2);
  expect(links).toContainEqual({
    id: broken.id,
    path: broken.path,
    createdAt: broken.createdAt,
    unavailable: true,
  });
  expect(links).toContainEqual(healthy);
  expect(await recipient(healthy.url).text()).toBe(HTML);
  expect((await manage("DELETE", "/" + broken.id)).status).toBe(204);
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [healthy] });
});

test("losing a snapshot part after headers ends the stream and logs the link id without the path or token", async () => {
  const chart = await publishChart();
  observability.logs.clear();
  const response = recipient(chart.url);
  expect(response.status).toBe(200);
  removeMiddlePart(chart.id);
  const reader = response.body!.getReader();
  try {
    expect((await reader.read()).value?.length).toBe(64 * 1024);
    await expectRejection(reader.read(), "Shared file no longer available");
  } finally {
    reader.releaseLock();
  }
  const failures = observability.logs.find({ scope: "file-links", severity: "ERROR" });
  expect(failures).toHaveLength(1);
  expect(failures[0]!.attributes["link.id"]).toBe(chart.id);
  expect(failures[0]!.attributes["error.class"]).toBe("IncompleteSnapshot");
  const logs = JSON.stringify(observability.logs.records());
  expect(logs).not.toContain(chart.path);
  expect(logs).not.toContain(new URL(chart.url).pathname.slice(3));
});

test("revoking a snapshot partway through a download interrupts the stream without reporting corruption", async () => {
  const chart = await publishChart();
  observability.logs.clear();
  const response = recipient(chart.url);
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  try {
    expect((await reader.read()).value?.length).toBe(64 * 1024);
    expect((await manage("DELETE", "/" + chart.id)).status).toBe(204);
    // A buffered part may still arrive. The reader must not reach a successful EOF.
    const finish = async () => {
      while (!(await reader.read()).done) {
        // Drain any bytes already enqueued before revocation.
      }
    };
    await expectRejection(finish(), "Shared file no longer available");
  } finally {
    reader.releaseLock();
  }
  expect(observability.logs.find({ scope: "file-links", severity: "ERROR" })).toEqual([]);
});

test("proxy authentication never opens a public listener without a managing owner", async () => {
  const t = await createTestApp({
    env: { AUTH_MODE: "proxy", TRUST_PROXY: "1", PROXY_AUTH_HEADER: "x-forwarded-user" },
    appOptions: { publicArtifactOrigin, observability: createRecordingObservability() },
  });
  try {
    expect(t.app.publicArtifactFetch).toBeUndefined();
    const headers = { ...requestHeaders(""), "x-forwarded-user": "odysseus" };
    expect((await t.fetch(API, { headers })).status).toBe(403);
    writeFileSync(join(t.brainPath, "voyage.html"), HTML);
    expect(await (await t.fetch("/api/files/html?path=voyage.html", { headers })).text()).toBe(
      HTML,
    );
  } finally {
    await t.teardown();
  }
});

test("replacing stored HTML with different bytes of the same length cannot change the public page", async () => {
  const link = await publish();
  const replacement = Buffer.from(HTML.replace("lit", "dim"));
  expect(replacement.length).toBe(Buffer.byteLength(HTML));
  seedServingDb(app.app.db, (db) =>
    db.query("UPDATE file_link_parts SET bytes = ? WHERE link_id = ?").run(replacement, link.id),
  );
  expect(recipient(link.url).status).toBe(404);
  expect(recipient(link.url, "HEAD").status).toBe(404);
  expect(await (await manage("GET")).json()).toEqual({
    enabled: true,
    links: [{ id: link.id, path: link.path, createdAt: link.createdAt, unavailable: true }],
  });
  expect((await manage("DELETE", "/" + link.id)).status).toBe(204);
});

test("a streamed checksum mismatch persists, hides only the broken URL and remains revocable", async () => {
  const link = await publish();
  const healthy = await publish();
  observability.logs.clear();
  seedServingDb(app.app.db, (db) =>
    db
      .query("UPDATE file_link_parts SET sha256 = ? WHERE link_id = ?")
      .run("0".repeat(64), link.id),
  );
  const response = recipient(link.url);
  await expectRejection(response.arrayBuffer(), "Shared file no longer available");
  expect(recipient(link.url, "HEAD").status).toBe(404);
  expect(recipient(link.url).status).toBe(404);
  const { links } = (await (await manage("GET")).json()) as { links: unknown[] };
  expect(links).toHaveLength(2);
  expect(links).toContainEqual({
    id: link.id,
    path: link.path,
    createdAt: link.createdAt,
    unavailable: true,
    checksumFailedAt: expect.any(Number),
  });
  expect(links).toContainEqual(healthy);
  expect(
    observability.logs.find({ scope: "file-links", severity: "ERROR" })[0]!.attributes,
  ).toMatchObject({ "error.class": "ChecksumMismatch", "link.id": link.id });
  expect((await manage("DELETE", "/" + link.id)).status).toBe(204);
  expect(await (await manage("GET")).json()).toEqual({ enabled: true, links: [healthy] });
  expect(await recipient(healthy.url).text()).toBe(HTML);
});

test("a failed checksum write keeps the URL hidden and retries after storage recovers", async () => {
  const link = await publish();
  const healthy = await publish();
  seedServingDb(app.app.db, (db) => {
    db.query("UPDATE file_link_parts SET sha256 = ? WHERE link_id = ?").run(
      "0".repeat(64),
      link.id,
    );
    db.exec(`CREATE TRIGGER refuse_checksum BEFORE UPDATE OF checksum_failed_at ON file_links
      BEGIN SELECT RAISE(ABORT, 'fixture temporarily read only'); END`);
  });
  const recorded = () =>
    app.app.db
      .query<{ checksum_failed_at: number | null }, [string]>(
        "SELECT checksum_failed_at FROM file_links WHERE id = ?",
      )
      .get(link.id)!.checksum_failed_at;
  try {
    await expectRejection(recipient(link.url).arrayBuffer(), "Shared file no longer available");
    expect(recorded()).toBeNull();
    expect(recipient(link.url, "HEAD").status).toBe(404);
    expect(recipient(link.url).status).toBe(404);
    const { links } = (await (await manage("GET")).json()) as { links: unknown[] };
    expect(links).toContainEqual({
      id: link.id,
      path: link.path,
      createdAt: link.createdAt,
      unavailable: true,
      checksumFailedAt: expect.any(Number),
    });
    expect(links).toContainEqual(healthy);
    expect(await recipient(healthy.url).text()).toBe(HTML);
  } finally {
    seedServingDb(app.app.db, (db) => db.exec("DROP TRIGGER refuse_checksum"));
  }
  await until(() => recorded() !== null, "automatic checksum failure recording", 15_000);
  expect(recipient(link.url, "HEAD").status).toBe(404);
  expect((await manage("DELETE", "/" + link.id)).status).toBe(204);
});
