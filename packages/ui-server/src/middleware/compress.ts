import { deflateSync } from "node:zlib";
import type { MiddlewareHandler } from "hono";

/** Minimum uncompressed payload size (bytes) worth encoding. */
const MIN_COMPRESS_BYTES = 512;
/** Maximum uncompressed payload size (bytes) buffered for dynamic compression. */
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

const codings = ["zstd", "gzip", "deflate"] as const;
type Coding = (typeof codings)[number];

// Prefer an explicitly higher quality identity. An implicit identity is
// the fallback, even when the allowed coding has a fractional quality.
function negotiate(header = "") {
  const qualities = new Map<string, number>();
  for (const part of header.toLowerCase().split(",")) {
    const [name, ...parameters] = part.trim().split(/\s*;\s*/);
    if (!name) continue;
    const match = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(parameters.join(";"));
    const quality = !parameters.length ? 1 : match ? Number(match[1]) : 0;
    qualities.set(name === "x-gzip" ? "gzip" : name, quality);
  }
  const wildcard = qualities.get("*");
  const identity = qualities.get("identity");
  const quality = (coding: Coding) => qualities.get(coding) ?? wildcard ?? 0;
  const candidates = codings
    .filter((coding) => quality(coding) > 0 && quality(coding) >= (identity ?? 0))
    .sort((a, b) => quality(b) - quality(a));
  return { candidates, identity: identity !== undefined ? identity > 0 : wildcard !== 0 };
}

// New API routes opt in. In particular auth, passkeys, tokens, secrets,
// account probes and share links must never be compressed or validated.
const reads = new Set([
  "/api/sessions",
  "/api/providers",
  "/api/files/wikilinks",
  "/api/files/tree",
  "/api/files/content",
  "/api/activity/inbox",
  "/api/activity/rollups",
  "/api/activity/runs",
  "/api/activity/stats",
  "/api/activity/turn-timings/summary",
]);

// These buffered reads also negotiate encodings, without gaining validators.
// Keep raw transfers, login and credential settings out of both lists.
const compressionOnly = [
  /^\/api\/bootstrap$/,
  /^\/api\/(?:status|models(?:\/pricing)?|brain\/(?:briefing|list|search|stats(?:\/history)?)|graph\/[^/]+)$/,
  /^\/api\/(?:activity\/digest|geo\/coastline|governance\/(?:roadblocks|events)|hygiene\/review(?:\/details\/[^/]+)?)$/,
  /^\/api\/(?:modules|skills(?:\/[^/]+)?|schedules(?:\/due)?|tracks|files\/(?:html|resolve|untrusted(?:\/list)?))$/,
  /^\/api\/(?:drafts|sessions)(?:\/[^/]+(?:\/(?:code-changes|profile))?)?$/,
  /^\/api\/sessions\/[^/]+\/(?:safety|network-grants|attachment-reads|recovery|github\/[^/]+\/[^/]+\/[^/]+\/[^/]+)$/,
  /^\/api\/sessions\/[^/]+\/turns\/[^/]+\/(?:revert(?:\/[^/]+)?|journal(?:\/[^/]+\/preview|\/code\/revert\/[^/]+)?)$/,
  /^\/api\/(?:chat-deletions\/[^/]+|journal\/configuration-coverage|markup\/[^/]+\/source|attachments\/[^/]+\/photos)$/,
  /^\/api\/(?:agent-policy|policy-proposals\/[^/]+\/[^/]+|trust-settings(?:\/[^/]+)?|tool-permissions)$/,
  /^\/api\/storage(?:\/(?:history|guidance|events|(?:removals|maintenance)(?:\/[^/]+)?|scans\/[^/]+\/(?:entries(?:\/[^/]+\/references)?|tree)))?$/,
  /^\/api\/(?:settings\/voice|voice\/(?:personas(?:\/[^/]+)?|providers|dictation\/settings|capabilities|keyterms|overrides|recordings\/[^/]+\/transcription))$/,
];

function matches(header: string | undefined, opaque: string) {
  if (!header) return false;
  if (header.trim() === "*") return true;
  // A quoted opaque value may itself contain commas. Consume whole
  // entity tags, never search inside another tag or a malformed field.
  const tag = /\s*(?:W\/)?("[^"]*")\s*(?:,|$)/y;
  let found = false;
  while (tag.lastIndex < header.length) {
    const match = tag.exec(header);
    if (!match) return false;
    if (match[1] === opaque) found = true;
  }
  return found;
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

function compress(raw: Uint8Array<ArrayBuffer>, candidates: Coding[]) {
  if (raw.byteLength < MIN_COMPRESS_BYTES) return;
  for (const coding of candidates) {
    // HTTP deflate uses a zlib wrapper, unlike WebSocket deflate.
    const encoded =
      coding === "zstd"
        ? new Uint8Array(Bun.zstdCompressSync(raw))
        : coding === "gzip"
          ? Bun.gzipSync(raw)
          : new Uint8Array(deflateSync(raw));
    if (encoded.byteLength < raw.byteLength) return { coding, bytes: encoded };
  }
}

/** Authorize and generate the complete representation before evaluating any condition. */
export function compressMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    const path = c.req.path;
    const api = path.startsWith("/api/");
    const selected = reads.has(path) || /^\/api\/activity\/runs\/[^/]+$/.test(path);
    if (
      (c.req.method !== "GET" && c.req.method !== "HEAD") ||
      c.req.header("upgrade") ||
      c.req.header("range") !== undefined ||
      (path === "/api/files/content" && c.req.query("raw") === "1") ||
      (api && !selected && !compressionOnly.some((route) => route.test(path)))
    )
      return next();
    await next();

    const res = c.res;
    if (res.status !== 200 || res.body === null) return;
    const headers = res.headers;
    if (
      headers.has("content-encoding") ||
      headers.has("content-range") ||
      headers.has("set-cookie") ||
      headers.has("transfer-encoding")
    )
      return;

    // Never buffer or compress byte-rangeable transfers (e.g. raw file downloads
    // with `Accept-Ranges: bytes`): 206 ranges are uncompressed and >10 MiB raw
    // files stream directly from their file descriptor (`raw-transfer-change-check`).
    const acceptRanges = res.headers.get("accept-ranges");
    if (acceptRanges && acceptRanges.trim().toLowerCase() !== "none") return;

    // Preserve strong ETag validators untouched: RFC 9110 §8.8.3.2 forbids
    // keeping a strong ETag across content-coding changes, and weakening it to
    // `W/` breaks `ETag -> If-Match` optimistic concurrency writes.
    const etag = res.headers.get("etag");
    if (etag && (api || !etag.trimStart().startsWith("W/"))) return;

    const cacheControl = res.headers.get("cache-control");
    if (cacheControl && /\bno-transform\b/i.test(cacheControl)) return;
    if (!isCompressibleContentType(res.headers.get("content-type"))) return;

    const revalidate = selected && !/\bno-store\b/i.test(cacheControl ?? "");
    const { candidates, identity } = negotiate(c.req.header("accept-encoding"));
    appendVary(headers, "Accept-Encoding");
    // HEAD states the same policy as GET without building the representation.
    if (c.req.method === "HEAD") {
      if (revalidate) headers.set("Cache-Control", "private, no-cache");
      return;
    }
    if (Number(headers.get("content-length")) > MAX_COMPRESS_BYTES) return;
    if (!revalidate && !candidates.length && identity) return;

    // Bun makes buffered response chunks available by the next microtask.
    // Forward a pending read without waiting on a live producer. Keep the
    // same reader and cancellation path if a chunk crosses the size limit.
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let pending: ReturnType<typeof reader.read> | undefined;
    while (true) {
      const read = reader.read();
      await Promise.resolve();
      if (Bun.peek(read) === read) {
        pending = read;
        break;
      }
      const { done, value } = await read;
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      chunks.push(value);
      total += value.byteLength;
      if (total > MAX_COMPRESS_BYTES) break;
    }

    if (pending || total > MAX_COMPRESS_BYTES) {
      let prefixIndex = 0;
      const passthrough = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (prefixIndex < chunks.length) {
            controller.enqueue(chunks[prefixIndex++]!);
            return;
          }
          while (true) {
            const { done, value } = await (pending ?? reader.read());
            pending = undefined;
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
    // A precondition can only replace an otherwise successful response.
    // If identity is available, a match can still avoid compression work.
    let encoded = identity ? undefined : compress(raw, candidates);
    if (!identity && !encoded) {
      headers.delete("Content-Length");
      headers.delete("Content-Type");
      headers.delete("ETag");
      // Keep a route’s stronger private, no-store policy on a 406 as well.
      if (!/\bno-store\b/i.test(cacheControl ?? "")) headers.set("Cache-Control", "no-store");
      c.res = new Response(null, { status: 406, headers });
      return;
    }
    if (revalidate) {
      // A representation that names its login is confirmed only for that login,
      // whether or not the 304 still carries the name. JSON holds no raw NUL.
      const login = headers.get("X-Brain-Principal");
      const hash = new Bun.CryptoHasher("sha256");
      if (login) hash.update(login + "\0");
      const opaque = '"' + hash.update(raw).digest("hex") + '"';
      headers.set("ETag", "W/" + opaque);
      headers.set("Cache-Control", "private, no-cache");
      if (matches(c.req.header("if-none-match"), opaque)) {
        headers.delete("Content-Length");
        headers.delete("Content-Type");
        c.res = new Response(null, { status: 304, headers });
        return;
      }
    }

    if (identity) encoded = compress(raw, candidates);
    if (encoded) {
      // Hono merges the previous headers on assignment.
      headers.set("Content-Encoding", encoded.coding);
      headers.set("Content-Length", String(encoded.bytes.byteLength));
    }
    c.res = new Response(encoded?.bytes ?? raw, { headers });
  };
}
