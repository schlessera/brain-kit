import { Hono, type Context } from "hono";
import type {
  SessionExportList,
  SessionExportRefusal,
  SessionExportStatus,
} from "@schlessera/brain-ui-sdk/protocol";
import type { AppEnv } from "../app-env.js";
import type { ExportRequester, SessionExports } from "../session-evidence/exports.js";

const NOT_PERMITTED: SessionExportRefusal = { code: "not-permitted", retry: false };

/**
 * A session's evidence exports for its owner (#2778, epic #1767). The rule is
 * the store's own (`mayExport`): the owner in person, for a chat this host
 * holds. An agent principal is refused here and exports its own conversation
 * through the bridge. A refusal is answered as the store names it.
 */
export function createSessionExportRoutes(
  exports: Pick<
    SessionExports,
    "permits" | "list" | "start" | "status" | "cancel" | "open" | "downloadable"
  >,
): Hono<AppEnv> {
  const requesterOf = (c: Context<AppEnv>): ExportRequester => ({
    surface: "api",
    principalId: c.get("principal")?.id ?? "",
    sessionId: c.req.param("id")!,
  });
  const refused = (c: Context<AppEnv>, refusal: SessionExportRefusal) =>
    c.json(
      { refused: refusal },
      refusal.code === "not-permitted" ? 403 : refusal.code === "expired" ? 410 : 409,
    );
  const unknown = (c: Context<AppEnv>) => c.json({ error: "No such export." }, 404);

  const answer = (c: Context<AppEnv>, status: ReturnType<typeof exports.status>) =>
    !status
      ? unknown(c)
      : "refused" in status
        ? refused(c, status.refused)
        : c.json(status satisfies SessionExportStatus);

  return new Hono<AppEnv>()
    .use("/sessions/:id/exports/*", noStore)
    .get("/sessions/:id/exports", (c) => {
      const listed = exports.list(requesterOf(c));
      return "refused" in listed
        ? refused(c, listed.refused)
        : c.json(listed satisfies SessionExportList);
    })
    .post("/sessions/:id/exports", (c) => {
      const started = exports.start(requesterOf(c));
      return "refused" in started
        ? refused(c, started.refused)
        : c.json(started satisfies SessionExportStatus, 202);
    })
    .get("/sessions/:id/exports/:exportId", (c) => {
      const requester = requesterOf(c);
      if (!exports.permits(requester)) return refused(c, NOT_PERMITTED);
      const status = exports.status(requester, c.req.param("exportId"));
      return answer(c, status);
    })
    .delete("/sessions/:id/exports/:exportId", async (c) => {
      const requester = requesterOf(c);
      if (!exports.permits(requester)) return refused(c, NOT_PERMITTED);
      const status = await exports.cancel(requester, c.req.param("exportId"));
      return answer(c, status);
    })
    .get("/sessions/:id/exports/:exportId/file", async (c) => {
      const requester = requesterOf(c),
        id = c.req.param("exportId");
      if (!exports.permits(requester)) return refused(c, NOT_PERMITTED);
      // Hono answers HEAD here too: whether a download would start now, without taking a slot.
      if (c.req.method === "HEAD") {
        const blocked = exports.downloadable(requester, id);
        return blocked === null ? unknown(c) : blocked ? refused(c, blocked) : c.body(null, 200);
      }
      const transfer = await exports.open(requester, id, c.req.raw.signal);
      if (!transfer) return unknown(c);
      if ("refused" in transfer) return refused(c, transfer.refused);
      return new Response(transfer.stream, {
        headers: {
          "Content-Type": "application/x-ndjson",
          "Content-Disposition": `attachment; filename="${transfer.filename}"`,
          Digest: `sha-256=${Buffer.from(transfer.sha256, "hex").toString("base64")}`,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    });
}

async function noStore(c: Context<AppEnv>, next: () => Promise<void>): Promise<void> {
  c.header("Cache-Control", "private, no-store");
  await next();
}
