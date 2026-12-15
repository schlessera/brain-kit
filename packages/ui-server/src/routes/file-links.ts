import type { Logger } from "@opentelemetry/api-logs";
import type { Database } from "bun:sqlite";
import { Hono, type Context } from "hono";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { FIRST_PARTY_FAILURE_CLASSES } from "@schlessera/brain-ui-sdk/protocol";
import type { HostOwner } from "../activity/audience.js";
import type { AppEnv } from "../app-env.js";
import type { SettingsWrites } from "../db/settings-writes.js";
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

export async function createFileLinks(deps: {
  db: Database;
  writer: SqliteWriter;
  settingsWrites: SettingsWrites;
  closing: AbortSignal;
  brain: string;
  brainRoot: string;
  publicOrigin?: string;
  authMode: AuthMode;
  trustProxy: boolean;
  hostOwner: HostOwner;
  log: Logger;
}) {
  const { db, brain, authMode, log, closing } = deps;
  // Keep the affected URL hidden even while the database cannot record the
  // failure. At most one part per link is held. Retry only failed writes.
  const pendingFailures = new Map<string, number>();
  async function record(key: string, save: (at: number) => void | Promise<void>) {
    if (pendingFailures.has(key) || closing.aborted) return;
    const at = Date.now();
    pendingFailures.set(key, at);
    async function attempt(backoff: number) {
      if (closing.aborted || !pendingFailures.has(key)) return;
      try {
        await save(at);
        pendingFailures.delete(key);
      } catch (error) {
        if (backoff === 1000)
          log.emit({
            severityText: "ERROR",
            body: "Could not record a sharing failure. Retrying.",
            attributes: {
              "error.class": error instanceof Error ? error.name : "unknown",
              scope: key,
            },
          });
        void delay(backoff, undefined, { signal: closing, ref: false }).then(
          () => attempt(Math.min(30_000, backoff * 2)),
          () => {}, // The app is closing.
        );
      }
    }
    await attempt(1000);
  }
  // An owner must be able to revoke the copy, and both publication and
  // revocation must survive a restart. Check the database actually opened.
  const supported = authMode === "password" || authMode === "tailscale";
  const ephemeral = !db.filename || db.filename === ":memory:";
  const origin = supported && !ephemeral ? artifactOrigin(deps.publicOrigin) : undefined;
  const configurationError =
    supported && deps.publicOrigin !== undefined && !origin
      ? ephemeral
        ? "ephemeral_database"
        : "invalid_origin"
      : undefined;
  const messages = {
    unsupported_auth: "Public links require password or Tailscale authentication.",
    ephemeral_database: "Public links require a persistent database on the host.",
    invalid_origin: "Public links disabled. Check the sharing origin on the host.",
    same_hostname: "Use a separate sharing hostname. Existing links may still be public.",
  };
  async function warn(reason: keyof typeof messages) {
    const cause = {
      scope: "file-links",
      callSite: "createFileLinks",
      errorClass: FIRST_PARTY_FAILURE_CLASSES.sharing_configuration,
      reason,
      message: messages[reason],
    };
    log.emit({ severityText: "WARN", body: cause.message, attributes: cause });
    await record("configuration", (at) => {
      return deps.settingsWrites.setSetting("fileLinks.lastConfigurationFailure", { ...cause, at });
    });
  }
  if (deps.publicOrigin !== undefined && !origin)
    await warn(configurationError ?? "unsupported_auth");
  const write = origin
    ? procedureCaller(db, linkWrites, { authMode, brain, origin: origin.origin }, deps.writer)
    : undefined;
  const view = ({ token, ...record }: LinkRecord) => ({
    ...record,
    url: `${origin!.origin}/s/${token}`,
  });
  const exactOrigin = requireExactOrigin(deps.trustProxy);
  const owner = requireHostOwner(deps.hostOwner, log);
  let warned = false;
  const access = (c: Context<AppEnv>) => {
    if (!origin) return;
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    const app = URL.parse(`https://${host}`);
    if (!app) return;
    return app.hostname.replace(/\.$/, "") === origin.hostname.replace(/\.$/, "")
      ? "revoke"
      : "publish";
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
  routes.get("/files/links", owner, async (c) => {
    const mode = !c.req.header("origin") || exactOrigin(c) ? access(c) : undefined;
    const capability = c.req.query("capability") === "1";
    if (mode === "revoke") {
      // The private host is known only at request time. Never use one request's
      // Host to shut down the public listener or strand already published links.
      if (!warned) {
        warned = true;
        await warn("same_hostname");
      }
      const state = { enabled: false, configurationError: "same_hostname" };
      if (capability) return c.json(state);
      const links = db
        .query<Omit<LinkRecord, "token">, [string]>(
          `SELECT id, path, created_at AS createdAt FROM file_links
         WHERE brain = ? ORDER BY created_at DESC, id`,
        )
        .all(brain)
        .map((row) => ({ ...row, revokeOnly: true }));
      return c.json({ ...state, links });
    }
    const active = mode === "publish";
    if (capability) return c.json({ enabled: active, configurationError });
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
            const failedAt = checksumFailedAt ?? pendingFailures.get(record.id);
            if (failedAt !== undefined)
              return { ...record, unavailable: true, checksumFailedAt: failedAt };
            if (!complete) return { ...record, unavailable: true };
            return view({ ...record, token });
          })
      : [];
    return c.json({ enabled: active, links });
  });

  // One bounded preview and its worker copy at a time. Never accept caller-supplied HTML.
  let publishing = false;
  routes.post("/files/links", owner, requireJson(), async (c) => {
    if (!write || access(c) !== "publish") return c.json({ error: "disabled" }, 404);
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
    if (!write || !access(c)) return c.json({ error: "disabled" }, 404);
    if (!exactOrigin(c)) return c.json({ error: "cross_origin_rejected" }, 403);
    if (!(await write("revoke", c.get("principal")!.id, c.req.param("id"))))
      return c.json({ error: "forbidden" }, 403);
    pendingFailures.delete(c.req.param("id"));
    return c.body(null, 204);
  });

  return {
    routes,
    fetch:
      origin && write
        ? publicArtifactHandler(
            db,
            origin,
            brain,
            log,
            pendingFailures,
            (id, part, sha256, bytes) =>
              record(id, (at) => write("checksumFailure", id, part, sha256, bytes, at)),
          )
        : undefined,
  };
}
