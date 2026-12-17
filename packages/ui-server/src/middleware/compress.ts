import type { MiddlewareHandler } from "hono";

/** Minimum uncompressed payload size (bytes) worth gzipping. */
const MIN_COMPRESS_BYTES = 1024;
/** Maximum uncompressed payload size (bytes) buffered for dynamic gzip. */
const MAX_COMPRESS_BYTES = 4 * 1024 * 1024;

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

function concatChunks(chunks: Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  if (
    chunks.length === 1 &&
    chunks[0]!.byteOffset === 0 &&
    chunks[0]!.byteLength === chunks[0]!.buffer.byteLength
  ) {
    return chunks[0] as Uint8Array<ArrayBuffer>;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Dynamic gzip compression for uncompressed compressible HTTP responses between
 * 1 KiB and 4 MiB.
 *
 * Precompressed static files served with `Content-Encoding` already set, SSE
 * streams (`text/event-stream`), WebSocket upgrades, partial or byte-rangeable
 * responses (`Accept-Ranges`, `Content-Range`, 206), responses carrying strong
 * `ETag` validators (e.g. `If-Match` optimistic concurrency), binary media
 * types, payloads above 4 MiB and `Cache-Control: no-transform` answers pass
 * through untouched without unbounded buffering.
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

    // Never buffer or compress byte-rangeable transfers (e.g. raw file downloads
    // with `Accept-Ranges: bytes`): 206 ranges are uncompressed and >10 MiB raw
    // files stream directly from their file descriptor (`raw-transfer-change-check`).
    const acceptRanges = res.headers.get("accept-ranges");
    if (acceptRanges && acceptRanges.trim().toLowerCase() !== "none") return;

    // Preserve strong ETag validators untouched: RFC 9110 §8.8.3.2 forbids
    // keeping a strong ETag across content-coding changes, and weakening it to
    // `W/` breaks `ETag -> If-Match` optimistic concurrency writes.
    const etag = res.headers.get("etag");
    if (etag && !etag.trimStart().startsWith("W/")) return;

    const cacheControl = res.headers.get("cache-control");
    if (cacheControl && /\bno-transform\b/i.test(cacheControl)) return;
    if (!isCompressibleContentType(res.headers.get("content-type"))) return;

    const declaredLength = res.headers.get("content-length");
    if (declaredLength !== null) {
      const parsed = Number(declaredLength);
      if (Number.isFinite(parsed) && (parsed < MIN_COMPRESS_BYTES || parsed > MAX_COMPRESS_BYTES)) {
        return;
      }
    }

    // Read up to MAX_COMPRESS_BYTES incrementally so unknown-length streams can
    // never buffer unbounded memory and keep streaming + cancel semantics.
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let overflowed = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      chunks.push(value);
      total += value.byteLength;
      if (total > MAX_COMPRESS_BYTES) {
        overflowed = true;
        break;
      }
    }

    if (overflowed) {
      let prefixIndex = 0;
      const passthrough = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (prefixIndex < chunks.length) {
            controller.enqueue(chunks[prefixIndex++]!);
            return;
          }
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              controller.close();
              return;
            }
            if (value && value.byteLength > 0) {
              controller.enqueue(value);
              return;
            }
          }
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      c.res = new Response(passthrough, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
      return;
    }

    const raw = concatChunks(chunks, total);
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

    c.res = new Response(compressed, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
    // Hono merges route-level `c.header()` entries back in when `c.res` is reassigned.
    c.res.headers.set("Content-Encoding", "gzip");
    c.res.headers.set("Content-Length", String(compressed.byteLength));
    appendVary(c.res.headers, "Accept-Encoding");
  };
}
