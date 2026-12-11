/**
 * Static SPA assets carry a cache policy (#4815): every static response is
 * `no-cache` unless an embedder names the one URL prefix its build hashes, and
 * a precompressed sibling is served to a client that accepts it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";

import { createApp } from "../src/app";
import { createTestApp, type TestApp } from "./helpers/test-app";

const IMMUTABLE = "public, max-age=31536000, immutable";
const BUNDLE = "export const crew = 'Odysseus';\n".repeat(64);

let staticRoot: string;
let plain: TestApp;
let hashed: TestApp;

beforeAll(async () => {
  staticRoot = mkdtempSync(join(tmpdir(), "brain-ui-static-headers-"));
  mkdirSync(join(staticRoot, "assets"));
  writeFileSync(join(staticRoot, "index.html"), "<!doctype html><title>Ithaca</title>");
  writeFileSync(join(staticRoot, "sw.js"), "self.addEventListener('fetch', () => {});\n");
  writeFileSync(join(staticRoot, "assets", "x.js"), BUNDLE);
  writeFileSync(join(staticRoot, "assets", "x.js.br"), brotliCompressSync(BUNDLE));
  plain = await createTestApp({ appOptions: { staticRoot } });
  hashed = await createTestApp({ appOptions: { staticRoot, staticImmutablePrefix: "/assets/" } });
});

afterAll(async () => {
  await plain?.teardown();
  await hashed?.teardown();
  rmSync(staticRoot, { recursive: true, force: true });
});

async function policy(app: TestApp, path: string): Promise<[number, string | null]> {
  const response = await app.fetch(path);
  await response.arrayBuffer();
  return [response.status, response.headers.get("cache-control")];
}

describe("static cache policy", () => {
  test("with no immutable prefix every static response is no-cache", async () => {
    expect(await policy(plain, "/"), "ROOT_NO_CACHE").toEqual([200, "no-cache"]);
    expect(await policy(plain, "/voyage/ithaca"), "DEEP_LINK_NO_CACHE").toEqual([200, "no-cache"]);
    expect(await policy(plain, "/sw.js"), "ROOT_FILE_NO_CACHE").toEqual([200, "no-cache"]);
    expect(await policy(plain, "/assets/x.js"), "ASSET_NO_CACHE_WITHOUT_PREFIX").toEqual([
      200,
      "no-cache",
    ]);
  });

  test("only an existing file under the named prefix is immutable", async () => {
    expect(await policy(hashed, "/assets/x.js"), "HASHED_ASSET_IMMUTABLE").toEqual([
      200,
      IMMUTABLE,
    ]);
    expect(await policy(hashed, "/"), "ROOT_STILL_NO_CACHE").toEqual([200, "no-cache"]);
    expect(await policy(hashed, "/index.html"), "INDEX_STILL_NO_CACHE").toEqual([200, "no-cache"]);
    expect(await policy(hashed, "/sw.js"), "OUTSIDE_PREFIX_NO_CACHE").toEqual([200, "no-cache"]);
    // A missing hashed file is answered by the index fallback, which must be revalidated.
    expect(
      await policy(hashed, "/assets/missing.js"),
      "MISSING_UNDER_PREFIX_IS_FALLBACK_NO_CACHE",
    ).toEqual([200, "no-cache"]);
  });

  test("a precompressed sibling is served to a client that accepts it, under its path's policy", async () => {
    for (const [app, cache] of [
      [plain, "no-cache"],
      [hashed, IMMUTABLE],
    ] as const) {
      const compressed = await app.fetch("/assets/x.js", { headers: { "Accept-Encoding": "br" } });
      expect(compressed.headers.get("content-encoding"), "BROTLI_SERVED").toBe("br");
      expect(compressed.headers.get("vary"), "VARY_ACCEPT_ENCODING").toBe("Accept-Encoding");
      expect(compressed.headers.get("cache-control"), "COMPRESSED_KEEPS_POLICY").toBe(cache);
      await compressed.arrayBuffer();
      const identity = await app.fetch("/assets/x.js", {
        headers: { "Accept-Encoding": "identity" },
      });
      expect(identity.headers.get("content-encoding"), "IDENTITY_UNCOMPRESSED").toBeNull();
      expect(await identity.text(), "IDENTITY_BODY").toBe(BUNDLE);
      expect(identity.headers.get("cache-control"), "IDENTITY_KEEPS_POLICY").toBe(cache);
    }
  });
});

describe("staticImmutablePrefix validation", () => {
  test.each(["/", "assets/", "/assets"])("refuses %p before creating anything", async (prefix) => {
    // No config is passed: a check that ran later would fail on the missing
    // managed storage instead of naming the prefix.
    await expect(
      createApp({ staticImmutablePrefix: prefix }),
      `PREFIX_REFUSED ${prefix}`,
    ).rejects.toThrow('staticImmutablePrefix must start and end with "/"');
  });

  test("is accepted without staticRoot and has no effect", async () => {
    const app = await createTestApp({ appOptions: { staticImmutablePrefix: "/assets/" } });
    try {
      const response = await app.fetch("/assets/x.js");
      await response.arrayBuffer();
      expect(response.status, "NO_STATIC_ROUTE").toBe(404);
      expect(response.headers.get("cache-control"), "NO_STATIC_POLICY").toBeNull();
    } finally {
      await app.teardown();
    }
  });
});

describe("the private-routes policy and static answers (#5604 item 74)", () => {
  test("a static file or index fallback served under a path the app keeps private keeps its own header, and the app's refusals there stay private", async () => {
    // An embedder's build with files under API namespaces the app keeps private, its hashed directory among them.
    const root = mkdtempSync(join(tmpdir(), "brain-ui-static-private-"));
    for (const dir of ["api/google/assets", "api/storage/assets"]) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, "loom.js"), BUNDLE);
    }
    writeFileSync(join(root, "index.html"), "<!doctype html><title>Ithaca</title>");
    const app = await createTestApp({
      appOptions: { staticRoot: root, staticImmutablePrefix: "/api/google/assets/" },
    });
    try {
      expect(
        await policy(app, "/api/google/assets/loom.js"),
        "STATIC_PRIVATE_PATH_IMMUTABLE_KEPT",
      ).toEqual([200, IMMUTABLE]);
      expect(
        await policy(app, "/api/storage/assets/loom.js"),
        "STATIC_PRIVATE_PATH_NO_CACHE_KEPT",
      ).toEqual([200, "no-cache"]);
      expect(
        await policy(app, "/api/sessions/ithaca/google/assets/missing.js"),
        "FALLBACK_PRIVATE_PATH_NO_CACHE_KEPT",
      ).toEqual([200, "no-cache"]);
      // The origin policy's refusal of another site's request on the same path is the app's own answer: still private.
      const refused = await app.fetch("/api/google/assets/loom.js", {
        method: "POST",
        headers: { Origin: "https://suitors.example" },
      });
      await refused.arrayBuffer();
      expect(
        [refused.status, refused.headers.get("cache-control")],
        "PRIVATE_PATH_REFUSAL_STILL_PRIVATE",
      ).toEqual([403, "private, no-store"]);
    } finally {
      await app.teardown();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
