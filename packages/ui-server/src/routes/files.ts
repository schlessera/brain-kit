import type { Logger } from "@opentelemetry/api-logs";
import { createHash } from "node:crypto";
import { closeSync, fstatSync } from "node:fs";
import { stat } from "node:fs/promises";
import { posix } from "node:path";
import { Hono, type Context } from "hono";
import type { Database } from "bun:sqlite";
import type { FileContentResponse } from "@schlessera/brain-ui-sdk/protocol";
import type {
  FileResolveResponse,
  FileTreeResponse,
  WikilinkMapResponse,
} from "@schlessera/brain-ui-sdk/internal";
import type { AppEnv } from "../app-env.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { isHumanOwner, type Principal } from "../db/principals.js";
import {
  getUntrustedMark,
  listUntrustedMarks,
  markKey,
  type UntrustedMark,
} from "../files/untrusted-marks.js";
import { createUntrustedMarkWrites } from "../files/untrusted-mark-writes.js";
import type { SqliteWriter } from "../db/write-worker.js";
import {
  listDirectory,
  readFileContent,
  readDescriptor,
  readDescriptorBytes,
  resolveAncestors,
  resolveForClient,
  resolveForRaw,
  readHtmlPreview,
  buildWikilinkMap,
  NotFoundError,
  PathEscapeError,
  TooLargeError,
  type AttachmentAdmission,
} from "../files/walker.js";

const WIKILINK_TTL_MS = 30_000;

/** Where the interactive HTML preview is served (#1084). */
export const HTML_PREVIEW_PATH = "/api/files/html";

/**
 * The interactive HTML preview's policy (#1084). The `sandbox` directive gives
 * the document an opaque origin, whether it is framed or opened as a tab, so
 * its script can read neither the app's DOM nor its cookies or storage.
 * `connect-src 'none'` stops every fetch, XHR, WebSocket and EventSource,
 * whatever the auth mode. `form-action 'none'` and the missing `allow-forms`
 * stop form submission. The missing `allow-popups`, `allow-downloads` and
 * `allow-top-navigation` stop window.open, downloads and navigation of the
 * app's own window.
 *
 * The maintainer ruling accepts two residual risks: no directive restricts a
 * document navigating *itself*, so the page can carry what it can read (its own
 * file and anything typed into it) to any URL; and a tab shows that content
 * under the app's host. `tests/html-preview-runtime.test.ts` in ui-react
 * asserts both, so a change to either is a reviewed diff.
 */
const HTML_SANDBOX =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'";
export const HTML_PREVIEW_CSP = `${HTML_SANDBOX}; frame-ancestors 'self'`;
export const PUBLIC_HTML_CSP = `${HTML_SANDBOX}; frame-ancestors 'none'; base-uri 'none'`;

export const HTML_REQUEST = /\.html?$/i;

export function errorResponse(
  err: unknown,
  log?: Logger,
): { body: { error: string; size?: number; mtime?: number }; status: 400 | 404 | 413 | 500 } {
  if (err instanceof PathEscapeError) {
    return { body: { error: "invalid_path" }, status: 400 };
  }
  if (err instanceof NotFoundError) {
    return { body: { error: "not_found" }, status: 404 };
  }
  if (err instanceof TooLargeError) {
    return { body: { error: "file_too_large", size: err.size, mtime: err.mtime }, status: 413 };
  }
  log?.emit({
    severityText: "ERROR",
    body: "file request failed",
    attributes: { error: err instanceof Error ? err.message : String(err) },
  });
  return { body: { error: "internal_error" }, status: 500 };
}

/**
 * The single byte range a `Range` header asks for, "unsatisfiable" when it
 * starts past the end, or null to serve the whole file. The whole file is
 * served when the header is missing, malformed, or asks for several ranges,
 * which RFC 9110 §14.2 lets a server ignore. Media elements rely on this:
 * iOS Safari opens a video or audio file with `bytes=0-1` and will not play
 * it unless the reply is a 206.
 */
function byteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "unsatisfiable" | null {
  const match = header ? /^bytes=(\d*)-(\d*)$/.exec(header.trim()) : null;
  if (!match || (match[1] === "" && match[2] === "")) return null;
  if (match[1] === "") {
    // A suffix range: the last N bytes. Of an empty file that is all of it.
    const length = Number(match[2]);
    if (length === 0) return "unsatisfiable";
    if (size === 0) return null;
    return { start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(match[1]);
  if (start >= size) return "unsatisfiable";
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  return end < start ? null : { start, end };
}

const RAW_CHUNK_BYTES = 64 * 1024;
const RAW_BUFFER_LIMIT_BYTES = 10 * 1024 * 1024;

/** What a streamed file looked like when the response's headers were built. */
interface StreamBaseline {
  size: number;
  mtimeNs: bigint;
}

/**
 * Whether the open file changed in place since the headers were built. Only
 * the size and mtime count: replacing the file by rename changes the old
 * version's ctime and link count, and that version is still served whole.
 */
function changedInPlace(fd: number, baseline: StreamBaseline): boolean {
  const now = fstatSync(fd, { bigint: true });
  return now.size !== BigInt(baseline.size) || now.mtimeNs !== baseline.mtimeNs;
}

/**
 * The stream owns the descriptor until EOF, a read failure or cancellation.
 * Before each chunk goes out it checks the file against `baseline`, and on a
 * change it errors, so the body ends short of its advertised length instead of
 * passing a mixed or short file off as complete.
 */
function streamDescriptor(
  fd: number,
  start: number,
  length: number,
  baseline: StreamBaseline,
  log?: Logger,
) {
  let position = start;
  const end = start + length;
  let pending: Promise<number> | undefined;
  let cancelled = false;

  return new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      async pull(controller) {
        const bytes = new Uint8Array(Math.min(end - position, RAW_CHUNK_BYTES));
        pending = readDescriptor(fd, bytes, 0, position);
        try {
          const count = await pending;
          if (cancelled) return;
          if (count === 0 || changedInPlace(fd, baseline))
            throw new Error("file changed while streaming");
          position += count;
          controller.enqueue(bytes.subarray(0, count));
          if (position === end) {
            closeSync(fd);
            controller.close();
          }
        } catch (error) {
          if (cancelled) return;
          closeSync(fd);
          log?.emit({
            severityText: "ERROR",
            body: "raw file stream failed",
            attributes: { error: error instanceof Error ? error.message : String(error) },
          });
          controller.error(error);
        } finally {
          pending = undefined;
        }
      },
      async cancel() {
        cancelled = true;
        // The read owns the descriptor until its callback runs.
        await pending?.catch(() => {});
        closeSync(fd);
      },
    },
    { highWaterMark: 0 },
  );
}

type RawFile = Awaited<ReturnType<typeof resolveForRaw>>;

function attachmentDisposition(path: string): string {
  const filename = encodeURIComponent(posix.basename(path)).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename*=UTF-8''${filename}`;
}

/**
 * Snapshot an agent-writable file within the buffer limit. Read and verify
 * ranges within that limit before sending headers, with one remeasurement
 * after a short read. Any larger transfer streams from the descriptor its
 * headers were measured on (#5864).
 */
async function rawFileResponse(
  request: Request,
  rel: string,
  file: RawFile,
  headers: Record<string, string>,
  log?: Logger,
): Promise<Response> {
  const { abs, fd, anchored } = file;
  let size = file.size;
  let handedOff = false;
  try {
    if (request.method === "HEAD") {
      return new Response(null, { headers: { ...headers, "Content-Length": String(size) } });
    }
    const snapshot =
      anchored && size <= RAW_BUFFER_LIMIT_BYTES
        ? await readDescriptorBytes(fd, 0, size)
        : undefined;
    size = snapshot?.length ?? size;
    const requested = request.headers.get("Range");
    const rangeHeader = request.headers.has("If-Range") ? undefined : (requested ?? undefined);
    for (let attempt = 0; attempt < 2; attempt++) {
      const range = byteRange(rangeHeader, size);
      if (range === "unsatisfiable") break;
      const start = range?.start ?? 0;
      const length = range ? range.end - start + 1 : size;
      let body: BodyInit;
      let total: number | "*" = size;
      let sent = length;
      if (snapshot) {
        body = snapshot.subarray(start, start + length);
      } else if (length === 0) {
        body = new Uint8Array();
      } else if (length <= RAW_BUFFER_LIMIT_BYTES && (range || requested !== null)) {
        // A file that grows before transmission can look like a whole native
        // file body to Bun, which then applies the original ignored Range.
        const bytes = anchored
          ? await readDescriptorBytes(fd, start, length)
          : await Bun.file(abs)
              .slice(start, start + length)
              .bytes();
        if (range && bytes.length < length) {
          if (attempt === 0) {
            size = anchored ? fstatSync(fd).size : (await stat(abs)).size;
            continue;
          }
          if (bytes.length === 0) break;
          total = "*";
        }
        body = bytes;
        sent = bytes.length;
      } else if (length > RAW_BUFFER_LIMIT_BYTES) {
        // A stream is a body Bun cannot re-slice or re-measure at send time.
        body = streamDescriptor(fd, start, length, { size: file.size, mtimeNs: file.mtimeNs }, log);
        handedOff = true;
      } else {
        // Only an ordinary file within the bound, requested without Range,
        // gets here. Bun sends it natively.
        body = Bun.file(abs);
      }
      return new Response(body, {
        status: range ? 206 : 200,
        headers: {
          ...headers,
          "Content-Length": String(sent),
          ...(range ? { "Content-Range": `bytes ${start}-${start + sent - 1}/${total}` } : {}),
        },
      });
    }
    return new Response(null, {
      status: 416,
      headers: { ...headers, "Content-Range": `bytes */${size}` },
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new NotFoundError(rel);
    throw error;
  } finally {
    if (!handedOff) closeSync(fd);
  }
}

/**
 * Whether `path` names a file this request may read: the `GET /files/content`
 * rule, without reading it. A path that no longer resolves inside the brain
 * (a parent became a link out of it), and an original `admit` denies, is as
 * unreadable as a missing one.
 */
async function readableFile(
  path: string,
  brainRoot: string,
  admit: AttachmentAdmission,
): Promise<boolean> {
  try {
    return (await stat(await resolveForClient(path, brainRoot, admit))).isFile();
  } catch (err) {
    if (
      err instanceof PathEscapeError ||
      err instanceof NotFoundError ||
      (err as NodeJS.ErrnoException).code
    )
      return false;
    throw err;
  }
}

/**
 * A mark as one principal may see it. Only the owner gets the marker's
 * label, and `you` when the owner's own principal marked it; a reader's
 * response carries no marker field at all (disclosure ruling A).
 */
function markView(mark: UntrustedMark, principal: Principal | undefined, missing: boolean) {
  return {
    path: mark.path,
    marked: true as const,
    markedAt: mark.markedAt,
    missing,
    ...(isHumanOwner(principal)
      ? {
          markedBy: {
            label: mark.markedByLabel,
            you: mark.markedBy !== null && mark.markedBy === principal!.id,
          },
        }
      : {}),
  };
}

interface FilesRouteDeps {
  brainRoot: string;
  log?: Logger;
  /** The untrusted-mark records (#2673) and the hosted write worker they commit on. Absent: the mark routes are not mounted. */
  marks?: { db: Database; writer?: SqliteWriter };
  /**
   * Whether `principalId` may read composer original `fileId` (`attachmentReadableBy`, #5948). Every route here
   * answers a path to an original it denies, and the attachment area itself, exactly as a missing file. Absent, no
   * original is reachable by its path.
   */
  attachmentReadable?: (fileId: string, principalId: string) => boolean;
}

/** The originals this request's caller may reach by their path (#5948). */
function admission(
  c: Context<AppEnv>,
  readable: FilesRouteDeps["attachmentReadable"],
): AttachmentAdmission {
  const principal = c.get("principal");
  return (fileId) => !!principal && !!readable && readable(fileId, principal.id);
}

export function createFilesRoutes(deps: FilesRouteDeps): Hono<AppEnv> {
  const { brainRoot, log } = deps;
  let wikilinkBuild: Promise<void> | null = null;
  let wikilinkCache: { generatedAt: number; map: Record<string, string> } | null = null;
  const app = new Hono<AppEnv>()
    .get("/files/tree", async (c) => {
      const path = c.req.query("path") ?? "";
      try {
        const entries = await listDirectory(path, brainRoot);
        return c.json({ path, entries } satisfies FileTreeResponse);
      } catch (err) {
        const { body, status } = errorResponse(err, log);
        return c.json(body, status);
      }
    })

    .get("/files/content", async (c) => {
      const path = c.req.query("path");
      if (!path) return c.json({ error: "missing_path" }, 400);
      const raw = c.req.query("raw") === "1";
      try {
        const admit = admission(c, deps.attachmentReadable);
        if (raw) {
          const file = await resolveForRaw(path, brainRoot, admit);
          return await rawFileResponse(
            c.req.raw,
            path,
            file,
            {
              "Content-Type": file.mime,
              "Content-Disposition":
                c.req.query("download") === "1" ? attachmentDisposition(path) : "inline",
              "Accept-Ranges": "bytes",
              "X-Content-Type-Options": "nosniff",
              "Content-Security-Policy":
                "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'none'",
              "Cache-Control": "private, max-age=0, must-revalidate",
            },
            log,
          );
        }
        const result = await readFileContent(path, brainRoot, admit);
        return c.json({ path, ...result } satisfies FileContentResponse);
      } catch (err) {
        const { body, status } = errorResponse(err, log);
        return c.json(body, status);
      }
    })

    // The interactive preview (#1084) serves bounded HTML under HTML_PREVIEW_CSP. The app's
    // frame middleware gives this response alone X-Frame-Options: SAMEORIGIN.
    .get("/files/html", async (c) => {
      const path = c.req.query("path");
      if (!path) return c.json({ error: "missing_path" }, 400);
      if (!HTML_REQUEST.test(path)) return c.json({ error: "not_html" }, 400);
      try {
        // A pinned preview and the public copy must match the same loaded file, even across edits.
        const digest = c.req.query("sha256");
        const preview = await readHtmlPreview(
          path,
          brainRoot,
          c.req.method === "HEAD" && digest === undefined,
          admission(c, deps.attachmentReadable),
        );
        if (!preview) return c.json({ error: "not_html" }, 400);
        if (
          digest !== undefined &&
          createHash("sha256").update(preview.bytes!).digest("hex") !== digest
        )
          return c.json({ error: "file_changed" }, 409);
        return new Response(c.req.method === "HEAD" ? null : preview.bytes, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": String(preview.size),
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": HTML_PREVIEW_CSP,
            // A self-navigation the ruling accepts must not also carry the path.
            "Referrer-Policy": "no-referrer",
            "Cache-Control": "private, max-age=0, must-revalidate",
          },
        });
      } catch (err) {
        const { body, status } = errorResponse(err, log);
        return c.json(body, status);
      }
    })

    .get("/files/resolve", async (c) => {
      const path = c.req.query("path");
      if (!path) return c.json({ error: "missing_path" }, 400);
      try {
        const result = await resolveAncestors(
          path,
          brainRoot,
          admission(c, deps.attachmentReadable),
        );
        return c.json({ path, ...result } satisfies FileResolveResponse);
      } catch (err) {
        const { body, status } = errorResponse(err, log);
        return c.json(body, status);
      }
    })

    .get("/files/wikilinks", async (c) => {
      const refresh = c.req.query("refresh") === "1";
      const now = Date.now();
      try {
        if (refresh || !wikilinkCache || now - wikilinkCache.generatedAt > WIKILINK_TTL_MS) {
          if (!wikilinkBuild) {
            wikilinkBuild = buildWikilinkMap(brainRoot)
              .then((map) => {
                wikilinkCache = { generatedAt: Date.now(), map };
              })
              .finally(() => {
                wikilinkBuild = null;
              });
          }
          await wikilinkBuild;
        }
        return c.json({
          generatedAt: wikilinkCache!.generatedAt,
          count: Object.keys(wikilinkCache!.map).length,
          slugs: wikilinkCache!.map,
        } satisfies WikilinkMapResponse);
      } catch (err) {
        const { body, status } = errorResponse(err, log);
        return c.json(body, status);
      }
    });
  if (deps.marks)
    mountUntrustedMarks(
      app,
      brainRoot,
      deps.marks,
      (c) => admission(c, deps.attachmentReadable),
      log,
    );
  return app;
}

/**
 * The untrusted-mark routes (#2673). Marking needs the read access
 * `GET /files/content` already grants and a file at the path; it grants
 * nothing further. Clearing is the owner's alone, for present and missing
 * records. A reader never learns of a record whose file is gone, nor who
 * marked a file: those are filtered here, not in the UI.
 */
function mountUntrustedMarks(
  app: Hono<AppEnv>,
  brainRoot: string,
  store: NonNullable<FilesRouteDeps["marks"]>,
  admitted: (c: Context<AppEnv>) => AttachmentAdmission,
  log?: Logger,
) {
  const marks = { db: store.db, writes: createUntrustedMarkWrites(store.db, store.writer) };
  const failed = (c: Context<AppEnv>, err: unknown) => {
    const { body, status } = errorResponse(err, log);
    return c.json(body, status);
  };
  /** The request's record key, after the same path validation as a read. */
  const keyFor = async (path: string | undefined, admit: AttachmentAdmission) => {
    if (!path) return { error: "missing_path" as const };
    const key = markKey(path);
    if (key === null) throw new PathEscapeError(path);
    return { key, readable: await readableFile(key, brainRoot, admit) };
  };
  const detail = (key: string, readable: boolean, principal: Principal | undefined) => {
    const mark = getUntrustedMark(marks.db, key);
    const owner = isHumanOwner(principal);
    if (!readable && !(owner && mark)) return null;
    return mark
      ? { ...markView(mark, principal, !readable), canClear: owner }
      : { path: key, marked: false as const, canClear: owner };
  };

  app.get("/files/untrusted", async (c) => {
    try {
      const target = await keyFor(c.req.query("path"), admitted(c));
      if ("error" in target) return c.json(target, 400);
      const view = detail(target.key, target.readable, c.get("principal"));
      return view ? c.json(view) : c.json({ error: "not_found" }, 404);
    } catch (err) {
      return failed(c, err);
    }
  });

  app.get("/files/untrusted/list", async (c) => {
    const principal = c.get("principal");
    const owner = isHumanOwner(principal);
    const admit = admitted(c);
    try {
      const rows: ReturnType<typeof markView>[] = [];
      for (const mark of listUntrustedMarks(marks.db)) {
        const readable = await readableFile(mark.path, brainRoot, admit);
        if (readable || owner) rows.push(markView(mark, principal, !readable));
      }
      // Missing records first, because they need the owner's action; then newest first.
      rows.sort(
        (a, b) =>
          Number(b.missing) - Number(a.missing) ||
          b.markedAt - a.markedAt ||
          a.path.localeCompare(b.path),
      );
      return c.json({ marks: rows, canClear: owner });
    } catch (err) {
      return failed(c, err);
    }
  });

  app.put("/files/untrusted", async (c) => {
    const read = await readJsonBody(c).catch(() => null);
    if (read instanceof Response) return read;
    const body = read as { path?: unknown } | null;
    if (!body || typeof body !== "object" || Array.isArray(body))
      return c.json({ error: "invalid_body" }, 400);
    if (body.path !== undefined && typeof body.path !== "string")
      return c.json({ error: "invalid_path" }, 400);
    try {
      const target = await keyFor(body.path as string | undefined, admitted(c));
      if ("error" in target) return c.json(target, 400);
      if (!target.readable) return c.json({ error: "not_found" }, 404);
      const principal = c.get("principal");
      const status = await marks.writes.mark(target.key, principal?.id ?? null, Date.now());
      return c.json({ status, mark: detail(target.key, true, principal) });
    } catch (err) {
      return failed(c, err);
    }
  });

  app.delete("/files/untrusted", async (c) => {
    const principal = c.get("principal");
    if (!isHumanOwner(principal)) return c.json({ error: "owner_required" }, 403);
    const path = c.req.query("path");
    if (!path) return c.json({ error: "missing_path" }, 400);
    // A retained record is cleared by its key alone: its file may be gone.
    const key = markKey(path);
    if (key === null) return c.json({ error: "invalid_path" }, 400);
    try {
      return c.json({ status: await marks.writes.clear(key) });
    } catch (err) {
      return failed(c, err);
    }
  });
}
