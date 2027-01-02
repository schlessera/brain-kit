import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createBrainClient } from "../src/brain/client.js";
import { createBrainRoutes } from "../src/routes/brain.js";
import { compressMiddleware } from "../src/middleware/compress.js";

function buildApp() {
  const app = new Hono();
  app.use("*", compressMiddleware());
  app.get("/large.json", (c) => {
    const items = Array.from({ length: 80 }, (_, i) => ({
      id: `voyage-${i}`,
      title: "Odysseus logs the crossing past Ogygia on 2026-07-12",
    }));
    return c.json({ items });
  });
  app.get("/weak-etag.json", (c) => {
    const items = Array.from({ length: 80 }, (_, i) => ({
      id: `voyage-${i}`,
      title: "Odysseus logs the crossing past Ogygia on 2026-07-12",
    }));
    c.header("ETag", 'W/"ithaca-v1"');
    return c.json({ items });
  });
  app.get("/strong-etag.json", (c) => {
    const items = Array.from({ length: 80 }, (_, i) => ({
      id: `voyage-${i}`,
      title: "Odysseus logs the crossing past Ogygia on 2026-07-12",
    }));
    c.header("ETag", '"ithaca-v1"');
    return c.json({ items });
  });
  app.get("/small.json", (c) => c.json({ ok: true }));
  app.get("/events", () => {
    const body = "data: " + "event-payload-".repeat(200) + "\n\n";
    return new Response(body, {
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    });
  });
  app.get("/precompressed", () => {
    const payload = Bun.gzipSync(new TextEncoder().encode("already-gzipped-".repeat(200)));
    return new Response(payload, {
      headers: {
        "Content-Type": "application/javascript",
        "Content-Encoding": "gzip",
      },
    });
  });
  app.get("/no-transform", () => {
    return new Response("no-transform-".repeat(200), {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, no-transform",
      },
    });
  });
  app.get("/image.png", () => {
    return new Response(new Uint8Array(4096), {
      headers: { "Content-Type": "image/png" },
    });
  });
  app.get("/partial", () => {
    return new Response("partial-body-".repeat(200), {
      status: 206,
      headers: {
        "Content-Type": "text/plain",
        "Content-Range": "bytes 0-100/2600",
      },
    });
  });
  app.get("/raw-rangeable", () => {
    return new Response("raw-rangeable-".repeat(200), {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Accept-Ranges": "bytes",
      },
    });
  });
  app.get("/oversized-known", () => {
    const payload = new Uint8Array(4 * 1024 * 1024 + 64);
    payload.fill(65);
    return new Response(payload, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": String(payload.byteLength),
      },
    });
  });
  return app;
}

describe("compressMiddleware", () => {
  test("gzips compressible responses >= 1 KiB, appends Vary, and preserves weak ETag", async () => {
    const app = buildApp();
    const res = await app.request("/weak-etag.json", {
      headers: { "Accept-Encoding": "br, gzip" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Encoding")).toBe("gzip");
    expect(res.headers.get("Vary")).toContain("Accept-Encoding");
    expect(res.headers.get("ETag")).toBe('W/"ithaca-v1"');

    const compressed = new Uint8Array(await res.arrayBuffer());
    expect(Number(res.headers.get("Content-Length"))).toBe(compressed.byteLength);
    const decoded = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(compressed)));
    expect(decoded.items).toHaveLength(80);
    expect(decoded.items[0].id).toBe("voyage-0");
  });

  test("preserves strong ETag responses uncompressed so If-Match concurrency stays intact", async () => {
    const app = buildApp();
    const res = await app.request("/strong-etag.json", {
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Encoding")).toBeNull();
    expect(res.headers.get("ETag")).toBe('"ithaca-v1"');
    const decoded = await res.json();
    expect(decoded.items).toHaveLength(80);
  });

  test("skips Accept-Ranges: bytes, declared >4 MiB, and streams unknown-length >4 MiB with cancel propagation", async () => {
    const app = buildApp();
    const headers = { "Accept-Encoding": "gzip" };

    const raw = await app.request("/raw-rangeable", { headers });
    expect(raw.headers.get("Content-Encoding")).toBeNull();
    expect(raw.headers.get("Accept-Ranges")).toBe("bytes");
    expect(await raw.text()).toStartWith("raw-rangeable-");

    const big = await app.request("/oversized-known", { headers });
    expect(big.headers.get("Content-Encoding")).toBeNull();
    expect((await big.arrayBuffer()).byteLength).toBe(4 * 1024 * 1024 + 64);

    // Unknown-length stream exceeding MAX_COMPRESS_BYTES streams through and propagates cancel.
    let pulled = 0;
    let cancelled = false;
    const streamApp = new Hono();
    streamApp.use("*", compressMiddleware());
    streamApp.get("/stream-big", () => {
      const chunk = new Uint8Array(1024 * 1024).fill(97);
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          if (pulled > 8) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    });

    const streamed = await streamApp.request("/stream-big", { headers });
    expect(streamed.headers.get("Content-Encoding")).toBeNull();
    // Stopped buffering right after crossing 4 MiB (5 x 1 MiB chunks), not the full 8 MiB.
    expect(pulled).toBeLessThanOrEqual(6);
    await streamed.body!.cancel();
    expect(cancelled).toBe(true);

    // Zero-length chunks after overflowing 4 MiB must loop cleanly instead of stalling pull().
    const emptyChunkApp = new Hono();
    emptyChunkApp.use("*", compressMiddleware());
    emptyChunkApp.get("/stream-empty-chunks", () => {
      let step = 0;
      const meg = new Uint8Array(1024 * 1024).fill(66);
      const tail = new TextEncoder().encode("tail-after-empty");
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          step++;
          if (step <= 5) {
            controller.enqueue(meg);
          } else if (step <= 7) {
            controller.enqueue(new Uint8Array(0));
          } else if (step === 8) {
            controller.enqueue(tail);
          } else {
            controller.close();
          }
        },
      });
      return new Response(body, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    });
    const zeroChunkRes = await emptyChunkApp.request("/stream-empty-chunks", { headers });
    expect(zeroChunkRes.headers.get("Content-Encoding")).toBeNull();
    const zeroChunkBuf = new Uint8Array(await zeroChunkRes.arrayBuffer());
    expect(zeroChunkBuf.byteLength).toBe(5 * 1024 * 1024 + "tail-after-empty".length);
    expect(new TextDecoder().decode(zeroChunkBuf.subarray(zeroChunkBuf.byteLength - 16))).toBe(
      "tail-after-empty",
    );
  });

  test("skips compression when client declines gzip or sends q=0", async () => {
    const app = buildApp();
    const noHeader = await app.request("/large.json");
    expect(noHeader.headers.get("Content-Encoding")).toBeNull();

    const zeroQ = await app.request("/large.json", {
      headers: { "Accept-Encoding": "gzip;q=0, identity;q=1" },
    });
    expect(zeroQ.headers.get("Content-Encoding")).toBeNull();
  });

  test("skips small payloads, SSE streams, precompressed, no-transform, binary, HEAD, and 206", async () => {
    const app = buildApp();
    const headers = { "Accept-Encoding": "gzip" };

    const small = await app.request("/small.json", { headers });
    expect(small.headers.get("Content-Encoding")).toBeNull();

    const sse = await app.request("/events", { headers });
    expect(sse.headers.get("Content-Encoding")).toBeNull();
    expect(sse.headers.get("Content-Type")).toContain("text/event-stream");

    const pre = await app.request("/precompressed", { headers });
    expect(pre.headers.get("Content-Encoding")).toBe("gzip");
    const preDecoded = new TextDecoder().decode(
      Bun.gunzipSync(new Uint8Array(await pre.arrayBuffer())),
    );
    expect(preDecoded.startsWith("already-gzipped-")).toBe(true);

    const noTransform = await app.request("/no-transform", { headers });
    expect(noTransform.headers.get("Content-Encoding")).toBeNull();

    const png = await app.request("/image.png", { headers });
    expect(png.headers.get("Content-Encoding")).toBeNull();

    const head = await app.request("/large.json", { method: "HEAD", headers });
    expect(head.headers.get("Content-Encoding")).toBeNull();

    const partial = await app.request("/partial", { headers });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("Content-Encoding")).toBeNull();
  });
});

describe("bounded API representations", () => {
  const title = "π".repeat(256);
  function fixture() {
    const app = new Hono();
    app.use("*", compressMiddleware());
    app.get("*", (c) => {
      c.header("Vary", "Origin");
      if (c.req.header("Cookie")) c.header("Set-Cookie", "session=ithaca");
      if (c.req.header("X-Draft")) c.header("Cache-Control", "private, no-store");
      if (c.req.header("X-Revision")) c.header("ETag", 'W/"revision"');
      return c.text(c.req.query("title") ?? title);
    });
    return app;
  }

  test("negotiates on UTF-8 bytes, including exclusions, wildcard precedence and identity", async () => {
    const app = fixture();
    for (const [offer, expected] of [
      ["gzip, deflate, zstd", "zstd"],
      ["gzip, deflate", "gzip"],
      ["gzip;q=0.1, deflate;q=0.8", "deflate"],
      ["*;q=0.5, zstd;q=0", "gzip"],
      ["*;q=0, deflate;q=1", "deflate"],
      ["gzip;q=0.3, identity;q=0.4", null],
      ["gzip;q=0", null],
      ["", null],
    ] as const) {
      const res = await app.request("/api/sessions", { headers: { "Accept-Encoding": offer } });
      expect(res.headers.get("Vary")).toBe("Origin, Accept-Encoding");
      expect(res.headers.get("Content-Encoding"), offer).toBe(expected);
      const bytes = await res.bytes();
      if (expected) expect(Number(res.headers.get("content-length"))).toBe(bytes.length);
      const raw =
        expected === "gzip"
          ? Bun.gunzipSync(bytes)
          : expected === "zstd"
            ? Bun.zstdDecompressSync(bytes)
            : expected === "deflate"
              ? (await import("node:zlib")).inflateSync(bytes)
              : bytes;
      expect(new TextDecoder().decode(raw)).toBe(title);
    }
    const short = await app.request("/api/sessions?title=" + title.slice(1) + "a", {
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(short.headers.has("content-encoding")).toBe(false);
    expect(
      (await app.request("/api/sessions", { headers: { "Accept-Encoding": "*;q=0" } })).status,
    ).toBe(406);
    const noise = new Hono();
    noise.use("*", compressMiddleware());
    noise.get(
      "/api/sessions",
      () =>
        new Response(
          Uint8Array.from({ length: 512 }, (_, i) => Bun.hash.crc32(String(i * 7919)) & 255),
          { headers: { "Content-Type": "text/plain" } },
        ),
    );
    const response = await noise.request("/api/sessions", {
      headers: { "Accept-Encoding": "gzip" },
    });
    expect(response.headers.has("Content-Encoding")).toBe(false);
    expect((await response.bytes()).length).toBe(512);
  });

  test("tries the next acceptable coding when the preferred encoding expands", async () => {
    const raw = Uint8Array.from(
      { length: 512 },
      (_, i) => Bun.hash.crc32(String(i * 7919 + 45)) % 113,
    );
    expect(Bun.zstdCompressSync(raw).byteLength).toBeGreaterThanOrEqual(raw.length);
    expect(Bun.gzipSync(raw).length).toBeLessThan(raw.length);
    const app = new Hono()
      .use("*", compressMiddleware())
      .get("/api/sessions", () => new Response(raw, { headers: { "Content-Type": "text/plain" } }));
    for (const offer of ["zstd, gzip;q=0.5, identity;q=0", "zstd, gzip;q=0.5", "zstd, *;q=0.5"]) {
      const headers = { "Accept-Encoding": offer };
      const res = await app.request("/api/sessions", { headers });
      expect(res.status, offer).toBe(200);
      expect(res.headers.get("Content-Encoding")).toBe("gzip");
      const bytes = await res.bytes();
      expect(Number(res.headers.get("Content-Length"))).toBe(bytes.length);
      expect(Bun.gunzipSync(bytes)).toEqual(raw);
      const conditional = await app.request("/api/sessions", {
        headers: { ...headers, "If-None-Match": res.headers.get("ETag")! },
      });
      expect(conditional.status).toBe(304);
    }
    for (const offer of ["zstd, gzip;q=0", "zstd, identity;q=0.8, gzip;q=0.5"]) {
      const res = await app.request("/api/sessions", { headers: { "Accept-Encoding": offer } });
      expect(res.headers.get("Content-Encoding")).toBeNull();
      expect(await res.bytes()).toEqual(raw);
    }
  });

  test("compresses the stats history route without opting it into revalidation", async () => {
    const brainPath = process.cwd();
    const brain = createBrainClient({ brainPath });
    const data = {
      dates: Array.from({ length: 128 }, () => "2026-07-12"),
      documents: Array.from({ length: 128 }, (_, i) => i),
      health: {
        brokenLinkRate: [],
        embeddingCoverage: [],
        stale: [],
        orphans: [],
        untagged: [],
      },
    };
    brain.statsHistory = async () => data;
    const app = new Hono().use("*", compressMiddleware()).route(
      "/api",
      createBrainRoutes({
        brain,
        brainPath,
        keyterms: { brainPath, cacheDir: brainPath, limit: 10 },
        exec: {},
      }),
    );
    const res = await app.request("/api/brain/stats/history", {
      headers: { "Accept-Encoding": "gzip", "If-None-Match": "*" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Encoding")).toBe("gzip");
    expect(res.headers.get("Vary")).toBe("Accept-Encoding");
    expect(res.headers.has("ETag")).toBe(false);
    expect(new TextDecoder().decode(Bun.gunzipSync(await res.bytes()))).toBe(JSON.stringify(data));
  });

  test("compresses other buffered reads independently of their cache policies", async () => {
    const app = fixture();
    for (const path of [
      "/api/bootstrap?include=providers,voiceProviders,wikilinks",
      "/api/geo/coastline",
      "/api/skills/ithaca",
      "/api/schedules/due",
      "/api/files/resolve",
      "/api/activity/digest",
      "/api/storage/guidance",
      "/api/drafts/ithaca",
      "/api/sessions/ithaca/profile",
      "/api/voice/personas",
      "/api/governance/events",
      "/api/modules",
    ]) {
      const res = await app.request(path, {
        headers: { "Accept-Encoding": "gzip", "If-None-Match": "*", "X-Draft": "1" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Encoding"), path).toBe("gzip");
      expect(res.headers.get("Vary")).toBe("Origin, Accept-Encoding");
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(res.headers.has("ETag")).toBe(false);
      expect(new TextDecoder().decode(Bun.gunzipSync(await res.bytes()))).toBe(title);
    }
  });

  test("rejects unacceptable representations before comparing validators", async () => {
    const app = fixture();
    for (const [url, offer] of [
      ["/api/sessions", "*;q=0"],
      ["/api/sessions?title=short", "gzip, identity;q=0"],
      ["/api/providers", "identity;q=0, *;q=0"],
    ] as const) {
      const tag = (await app.request(url)).headers.get("etag")!;
      expect(tag).toStartWith('W/"');
      for (const condition of ["", tag, "*"]) {
        const res = await app.request(url, {
          headers: { "Accept-Encoding": offer, "If-None-Match": condition },
        });
        expect(res.status, condition).toBe(406);
        expect(res.body).toBeNull();
        expect(res.headers.has("ETag")).toBe(false);
        expect(res.headers.get("Cache-Control")).toBe("no-store");
        expect(res.headers.get("Vary")).toBe("Origin, Accept-Encoding");
      }
    }
    const accepted = await app.request("/api/sessions", {
      headers: { "Accept-Encoding": "gzip, identity;q=0", "If-None-Match": "*" },
    });
    expect(accepted.status).toBe(304);
    expect(accepted.body).toBeNull();
  });

  test("compares weak and strong lists over every authorized byte before coding", async () => {
    const app = fixture();
    const first = await app.request("/api/sessions");
    const etag = first.headers.get("ETag")!;
    expect(etag).toStartWith('W/"');
    const headers = { "If-None-Match": '"other,tag", ' + etag.slice(2), "Accept-Encoding": "gzip" };
    const again = await app.request("/api/sessions", { headers });
    expect(again.status).toBe(304);
    expect(again.body).toBeNull();
    for (const name of ["Vary", "ETag", "Cache-Control"])
      expect(again.headers.get(name)).toBe(first.headers.get(name));
    expect(again.headers.get("Cache-Control")).toBe("private, no-cache");
    expect(again.headers.has("content-length")).toBe(false);
    const changed = await app.request("/api/sessions?title=" + title.slice(1) + "α", { headers });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
    expect(new TextDecoder().decode(Bun.gunzipSync(await changed.bytes()))).toBe(
      title.slice(1) + "α",
    );
    for (const path of [
      "/api/providers",
      "/api/files/tree",
      "/api/files/content",
      "/api/files/wikilinks",
      "/api/activity/runs",
    ]) {
      expect((await app.request(path, { headers: { "If-None-Match": "*" } })).status).toBe(304);
    }
    const stored = await app.request("/api/sessions", { headers: { ...headers, "X-Draft": "1" } });
    expect(stored.headers.get("Cache-Control")).toBe("private, no-store");
    expect(stored.headers.has("ETag")).toBe(false);
    expect((await app.request("/api/status", { headers })).headers.has("ETag")).toBe(false);
  });

  test("a validator issued to one login never confirms the list for another", async () => {
    let login: string | undefined = "ithaca-login";
    const app = new Hono();
    app.use("*", compressMiddleware());
    app.get("/api/sessions", (c) => {
      if (login) c.header("X-Brain-Principal", login);
      return c.text(title);
    });
    const read = (etag?: string) =>
      app.request("/api/sessions", { headers: etag ? { "If-None-Match": etag } : {} });
    const mine = (await read()).headers.get("ETag")!;
    const again = await read(mine);
    expect(again.status).toBe(304);
    expect(again.headers.get("X-Brain-Principal")).toBe(login);
    login = "another-login";
    const theirs = await read(mine);
    expect(theirs.status).toBe(200);
    expect(await theirs.text()).toBe(title);
    login = undefined;
    expect((await read(mine)).status).toBe(200);
  });

  test("leaves sensitive, range, raw and route-validated answers alone", async () => {
    const app = fixture();
    for (const path of [
      "/api/bootstrap/other",
      "/api/vpn-check",
      "/api/auth/passkey/list",
      "/api/auth/principals",
      "/api/secrets",
      "/api/pi-auth/login/ithaca",
      "/api/health",
      "/api/push/subscriptions",
      "/api/files/links",
      "/api/voice/token",
      "/api/voice/session",
      "/api/google/status",
      "/api/sessions/ithaca/google/allowances",
      "/api/modules/ithaca/settings",
      "/api/files/content?raw=1",
      "/api/sessions",
    ]) {
      const cases: Record<string, string>[] =
        path === "/api/sessions"
          ? [{ Cookie: "ithaca" }, { Range: "bytes=0-5" }, { "X-Revision": "1" }]
          : [{}];
      for (const extra of cases) {
        const res = await app.request(path, {
          headers: new Headers({ "Accept-Encoding": "gzip", "If-None-Match": "*", ...extra }),
        });
        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Encoding"), path).toBeNull();
        expect(res.headers.get("ETag")).toBe("X-Revision" in extra ? 'W/"revision"' : null);
      }
    }
  });
});

test("a live text stream reaches its reader before EOF and still cancels", async () => {
  const app = new Hono();
  let stopped = false;
  app.use("*", compressMiddleware());
  app.get(
    "/api/providers",
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("Ithaca".repeat(200)));
          },
          cancel() {
            stopped = true;
          },
        }),
        { headers: { "Content-Type": "text/plain" } },
      ),
  );
  const result = await app.request("/api/providers", { headers: { "Accept-Encoding": "gzip" } });
  expect(result.headers.has("content-encoding")).toBe(false);
  expect(result.headers.has("etag")).toBe(false);
  const reader = result.body!.getReader();
  expect((await reader.read()).value?.length).toBe(1200);
  await reader.cancel();
  expect(stopped).toBe(true);
});
