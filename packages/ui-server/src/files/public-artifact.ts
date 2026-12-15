import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Logger } from "@opentelemetry/api-logs";
import { PUBLIC_HTML_CSP } from "../routes/files.js";

const HEADERS = {
  "Cache-Control": "private, no-store",
  "Content-Security-Policy": PUBLIC_HTML_CSP,
  "Cross-Origin-Opener-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
};

export function artifactOrigin(raw: string | undefined): URL | undefined {
  if (!raw) return;
  const url = URL.parse(raw);
  if (!url || (raw !== url.origin && raw !== url.origin + "/")) return;
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    return url;
}

/** Serve only snapshots. No app routes, static fallback, cookies or request-path logging. */
export function publicArtifactHandler(
  db: Database,
  origin: URL,
  brain: string,
  log: Logger,
  pendingFailures: ReadonlyMap<string, number>,
  checksumFailure: (id: string, part: number, sha256: string, bytes: Uint8Array) => Promise<void>,
) {
  const explicitHost = origin.port
    ? origin.host
    : origin.hostname + (origin.protocol === "https:" ? ":443" : ":80");
  function report(errorClass: string, id?: string) {
    log.emit({
      severityText: "ERROR",
      body: "Shared file could not be read",
      attributes: { "error.class": errorClass, ...(id ? { "link.id": id } : {}) },
    });
  }
  return (request: Request): Response => {
    const missing = () =>
      new Response(request.method === "HEAD" ? null : "This shared link is unavailable.", {
        status: 404,
        headers: { ...HEADERS, "Content-Type": "text/plain; charset=utf-8" },
      });
    const url = new URL(request.url);
    const token = /^\/s\/([a-zA-Z0-9_-]{43})$/.exec(url.pathname)?.[1];
    // Validate the preserved public Host first. A TLS proxy's internal HTTP
    // URL drops :80 and retains :443, the reverse of the public HTTPS URL.
    const host = (request.headers.get("host") ?? url.host).toLowerCase();
    if (
      !token ||
      (host !== origin.host && host !== explicitHost) ||
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      (url.host !== origin.host && url.host !== new URL(`${url.protocol}//${host}`).host) ||
      (request.method !== "GET" && request.method !== "HEAD")
    )
      return missing();

    try {
      const row = db
        .query<{ id: string; size: number; complete: number }, [string, string, string]>(
          "SELECT id, size, complete FROM file_link_status WHERE token = ? AND brain = ? AND origin = ?",
        )
        .get(token, brain, origin.origin);
      if (!row || pendingFailures.has(row.id)) return missing();
      if (!row.complete) {
        report("IncompleteSnapshot", row.id);
        return missing();
      }
      let part = 0;
      let remaining = row.size;
      const body =
        request.method === "HEAD" || !remaining
          ? null
          : new ReadableStream<Uint8Array>({
              async pull(controller) {
                // A revoke deletes the parts atomically. Never pin a read transaction for a slow client.
                try {
                  const chunk = db
                    .query<{ bytes: Uint8Array; sha256: string | null }, [string, number]>(
                      "SELECT bytes, sha256 FROM file_link_parts WHERE link_id = ? AND part = ?",
                    )
                    .get(row.id, part);
                  if (
                    chunk?.sha256 &&
                    createHash("sha256").update(chunk.bytes).digest("hex") !== chunk.sha256
                  ) {
                    report("ChecksumMismatch", row.id);
                    await checksumFailure(row.id, part, chunk.sha256, chunk.bytes);
                  } else if (
                    chunk?.sha256 &&
                    chunk.bytes.length &&
                    chunk.bytes.length <= remaining
                  ) {
                    part++;
                    remaining -= chunk.bytes.length;
                    controller.enqueue(chunk.bytes);
                    if (!remaining) controller.close();
                    return;
                  } else if (db.query("SELECT 1 FROM file_links WHERE id = ?").get(row.id)) {
                    // An owner revoking during a download is an ordinary cancellation.
                    report("IncompleteSnapshot", row.id);
                  }
                } catch (error) {
                  report(error instanceof Error ? error.name : "unknown", row.id);
                }
                controller.error(new Error("Shared file no longer available"));
              },
            });
      return new Response(body, {
        headers: {
          ...HEADERS,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": String(row.size),
        },
      });
    } catch (error) {
      report(error instanceof Error ? error.name : "unknown");
      return missing();
    }
  };
}
