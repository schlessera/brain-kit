import type { Logger } from "@opentelemetry/api-logs";
import type { Database } from "bun:sqlite";
import { Hono, type Context } from "hono";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { HostOwner } from "../activity/audience.js";
import type { AppEnv } from "../app-env.js";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";
import * as linkWrites from "../files/file-link-writes.js";
import { artifactOrigin, publicArtifactHandler } from "../files/public-artifact.js";
import { readHtmlPreview } from "../files/walker.js";
import type { AuthMode } from "../middleware/auth.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireExactOrigin, requireJson } from "../middleware/origin.js";
import { requireHostOwner } from "../middleware/require-owner.js";
import { errorResponse, HTML_REQUEST } from "./files.js";

const publishRequest = z.strictObject({
  path: z.string().min(1).max(4096),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

interface LinkRecord {
  id: string;
  token: string;
  path: string;
  createdAt: number;
}

export function createFileLinks(deps: {
  db: Database;
  writer: SqliteWriter;
  brain: string;
  brainRoot: string;
  publicOrigin?: string;
  authMode: AuthMode;
  trustProxy: boolean;
  hostOwner: HostOwner;
  log: Logger;
}) {
  const { db, brain, authMode, log } = deps;
  // Only enable public serving in modes where an authenticated owner can revoke.
  const origin =
    authMode === "password" || authMode === "tailscale"
      ? artifactOrigin(deps.publicOrigin)
      : undefined;
  if (deps.publicOrigin && !origin)
    log.emit({
      severityText: "WARN",
      body: "Public links disabled: check the sharing origin and authentication mode",
    });
  const write = origin
    ? procedureCaller(db, linkWrites, { authMode, brain, origin: origin.origin }, deps.writer)
    : undefined;
  const view = ({ token, ...record }: LinkRecord) => ({
    ...record,
    url: `${origin!.origin}/s/${token}`,
  });
  const exactOrigin = requireExactOrigin(deps.trustProxy);
  const owner = requireHostOwner(deps.hostOwner, log);
  const enabled = (c: Context<AppEnv>) => {
    if (!origin) return false;
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    const app = URL.parse(`https://${host}`);
    return !!app && app.hostname !== origin.hostname;
  };

  const routes = new Hono<AppEnv>();
  routes.onError((error, c) => {
    log.emit({
      severityText: "ERROR",
      body: "Public link management failed",
      attributes: { "error.class": error.name },
    });
    return c.json({ error: "unavailable" }, 503);
  });
  routes.get("/files/links", owner, (c) => {
    const active = enabled(c) && (!c.req.header("origin") || exactOrigin(c));
    if (c.req.query("capability") === "1") return c.json({ enabled: active });
    const links = active
      ? db
          .query<
            LinkRecord & { origin: string; complete: number; checksumFailedAt: number | null },
            [string]
          >(
            `SELECT id, token, origin, path, created_at AS createdAt, complete,
                    checksum_failed_at AS checksumFailedAt FROM file_link_status
             WHERE brain = ? ORDER BY created_at DESC, id`,
          )
          .all(brain)
          .map(({ origin: publishedAt, complete, checksumFailedAt, token, ...record }) => {
            if (publishedAt !== origin!.origin) return { ...record, inactive: true };
            if (checksumFailedAt !== null)
              return { ...record, unavailable: true, checksumFailedAt };
            if (!complete) return { ...record, unavailable: true };
            return view({ ...record, token });
          })
      : [];
    return c.json({ enabled: active, links });
  });

  // One bounded preview and its worker copy at a time. Never accept caller-supplied HTML.
  let publishing = false;
  routes.post("/files/links", owner, requireJson(), async (c) => {
    if (!write || !enabled(c)) return c.json({ error: "disabled" }, 404);
    if (!exactOrigin(c)) return c.json({ error: "cross_origin_rejected" }, 403);
    const body = await readJsonBody(c, 16 * 1024).catch(() => null);
    if (body instanceof Response) return body;
    const parsed = publishRequest.safeParse(body);
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const { path, sha256 } = parsed.data;
    if (!HTML_REQUEST.test(path)) return c.json({ error: "not_html" }, 400);
    if (publishing) return c.json({ error: "busy" }, 503);
    publishing = true;
    try {
      // No attachment admission: composer originals are outside this sharing surface.
      const snapshot = await readHtmlPreview(path, deps.brainRoot, false).catch((err) => {
        const failure = errorResponse(err, log);
        return c.json(failure.body, failure.status);
      });
      if (snapshot instanceof Response) return snapshot;
      if (!snapshot?.bytes) return c.json({ error: "not_html" }, 400);
      if (createHash("sha256").update(snapshot.bytes).digest("hex") !== sha256)
        return c.json({ error: "file_changed" }, 409);
      const result = await write("publish", c.get("principal")!.id, path, snapshot.bytes);
      if (result === "forbidden") return c.json({ error: result }, 403);
      if (result === "link_limit") return c.json({ error: result }, 429);
      return c.json(view(result), 201);
    } finally {
      publishing = false;
    }
  });
  routes.delete("/files/links/:id", owner, async (c) => {
    if (!write || !enabled(c)) return c.json({ error: "disabled" }, 404);
    if (!exactOrigin(c)) return c.json({ error: "cross_origin_rejected" }, 403);
    if (!(await write("revoke", c.get("principal")!.id, c.req.param("id"))))
      return c.json({ error: "forbidden" }, 403);
    return c.body(null, 204);
  });

  return {
    routes,
    fetch:
      origin && write
        ? publicArtifactHandler(db, origin, brain, log, (id, part, sha256, bytes) =>
            write("checksumFailure", id, part, sha256, bytes),
          )
        : undefined,
  };
}
