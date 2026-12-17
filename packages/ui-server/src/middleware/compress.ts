import type { MiddlewareHandler } from "hono";

/** Minimum uncompressed payload size (bytes) worth gzipping. */
const MIN_COMPRESS_BYTES = 1024;

const COMPRESSIBLE_EXACT = new Set([
  "application/json",
  "application/javascript",
  "application/ecmascript",
  "application/xml",
  "application/xhtml+xml",
  "application/wasm",
  "image/svg+xml",
]);

/** Whether the client's `Accept-Encoding` header permits gzip. */
function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  for (const part of header.split(",")) {
    const [encodingRaw, ...params] = part.split(";");
    const encoding = encodingRaw?.trim().toLowerCase();
    if (encoding !== "gzip" && encoding !== "x-gzip") continue;
    let q = 1;
    for (const param of params) {
      const trimmed = param.trim().toLowerCase();
      if (trimmed.startsWith("q=")) {
        const parsed = Number.parseFloat(trimmed.slice(2));
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q > 0) return true;
  }
  return false;
}

/** Whether a `Content-Type` header names a compressible, non-streaming media type. */
function isCompressibleContentType(header: string | null): boolean {
  if (!header) return false;
  const semi = header.indexOf(";");
  const mime = (semi >= 0 ? header.slice(0, semi) : header).trim().toLowerCase();
  if (!mime || mime === "text/event-stream") return false;
  if (mime.startsWith("text/")) return true;
  if (COMPRESSIBLE_EXACT.has(mime)) return true;
  return mime.endsWith("+json") || mime.endsWith("+xml");
}

function appendVary(headers: Headers, token: string): void {
  const existing = headers.get("Vary");
  if (!existing) {
    headers.set("Vary", token);
    return;
  }
  const lower = token.toLowerCase();
  const parts = existing.split(",").map((p) => p.trim());
  if (parts.some((p) => p === "*" || p.toLowerCase() === lower)) return;
  headers.set("Vary", `${existing}, ${token}`);
}

/**
 * Dynamic gzip compression for uncompressed compressible HTTP responses >= 1 KiB.
 *
 * Precompressed static files served with `Content-Encoding` already set, SSE
 * streams (`text/event-stream`), WebSocket upgrades, partial responses, binary
 * media types and `Cache-Control: no-transform` answers pass through untouched.
 */
export function compressMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === "HEAD" || c.req.header("upgrade")?.toLowerCase() === "websocket") {
      return next();
    }
    const wantGzip = acceptsGzip(c.req.header("accept-encoding"));
    await next();
    if (!wantGzip) return;

    const res = c.res;
    if (
      res.status < 200 ||
      res.status === 204 ||
      res.status === 206 ||
      res.status === 304 ||
      res.body === null
    ) {
      return;
    }
    if (res.headers.has("content-encoding") || res.headers.has("content-range")) return;

    const cacheControl = res.headers.get("cache-control");
    if (cacheControl && /\bno-transform\b/i.test(cacheControl)) return;
    if (!isCompressibleContentType(res.headers.get("content-type"))) return;

    const declaredLength = res.headers.get("content-length");
    if (declaredLength !== null) {
      const parsed = Number(declaredLength);
      if (Number.isFinite(parsed) && parsed < MIN_COMPRESS_BYTES) return;
    }

    const raw = new Uint8Array(await res.arrayBuffer());
    if (raw.byteLength < MIN_COMPRESS_BYTES) {
      c.res = new Response(raw, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
      return;
    }

    const compressed = Bun.gzipSync(raw);
    if (compressed.byteLength >= raw.byteLength) {
      c.res = new Response(raw, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
      return;
    }

    const headers = new Headers(res.headers);
    headers.set("Content-Encoding", "gzip");
    headers.set("Content-Length", String(compressed.byteLength));
    appendVary(headers, "Accept-Encoding");
    const etag = headers.get("ETag");
    const weakEtag = etag && !etag.startsWith("W/") ? `W/${etag}` : null;
    if (weakEtag) headers.set("ETag", weakEtag);

    c.res = new Response(compressed, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
    // Hono merges route-level `c.header()` entries back in when `c.res` is reassigned.
    c.res.headers.set("Content-Encoding", "gzip");
    c.res.headers.set("Content-Length", String(compressed.byteLength));
    appendVary(c.res.headers, "Accept-Encoding");
    if (weakEtag) c.res.headers.set("ETag", weakEtag);
  };
}
