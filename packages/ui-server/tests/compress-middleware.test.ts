import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { compressMiddleware } from "../src/middleware/compress.js";

function buildApp() {
  const app = new Hono();
  app.use("*", compressMiddleware());
  app.get("/large.json", (c) => {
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
  return app;
}

describe("compressMiddleware", () => {
  test("gzips compressible responses >= 1 KiB, appends Vary, and weakens strong ETag", async () => {
    const app = buildApp();
    const res = await app.request("/large.json", {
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
