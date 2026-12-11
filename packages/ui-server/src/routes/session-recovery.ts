import { Hono } from "hono";
import { SESSION_NOT_FOUND, SESSION_RECOVERY_FAILED } from "@schlessera/brain-ui-sdk/protocol";

import type { AppEnv } from "../app-env.js";
import type { WsHost } from "../ws/host.js";
import { readSessionRecovery } from "../ws/recovery.js";
import { mayActOnSession } from "../ws/session-recovery.js";

/**
 * `GET /api/sessions/:id/recovery` (#964, D52 §6). Mounted behind the auth
 * guard, and only on a host that advertises `sessionRecovery`. Read-only:
 * it never selects a session, starts work, replies or grants. Responses are
 * not cached; they describe live work.
 */
export function createSessionRecoveryRoutes(host: WsHost): Hono<AppEnv> {
  return new Hono<AppEnv>().get("/sessions/:id/recovery", async (c) => {
    c.header("Cache-Control", "no-store");
    const principal = c.get("principal");
    const unauthorized = () =>
      c.json({ error: "Authentication required", authRequired: true }, 401);
    if (!principal) return unauthorized();
    const sessionId = c.req.param("id");
    const notFound = () =>
      c.json({ error: SESSION_NOT_FOUND, message: "This host has no such session." }, 404);
    try {
      // A revoked caller is told 401 first, for any session.
      if (!host.isPrincipalValid(principal)) return unauthorized();
      // Another account's chat is answered as an unknown one before any of its recovery state is read (#5939).
      if (!mayActOnSession(host, sessionId, principal.id)) return notFound();
      const read = await readSessionRecovery(host, sessionId, principal);
      switch (read.kind) {
        case "ok":
          // Asked again: a chat the backend alone held may have been taken by another account while it was probed.
          return mayActOnSession(host, sessionId, principal.id)
            ? c.json(read.recovery)
            : notFound();
        case "unauthorized":
          // The established auth envelope, and nothing about the session.
          return unauthorized();
        case "not_found":
          return notFound();
      }
    } catch (err) {
      host.log.emit({
        severityText: "ERROR",
        body: "session recovery read failed",
        attributes: {
          "session.id": sessionId,
          error: err instanceof Error ? err.message : String(err),
        },
      });
      // Never a successful `unknown`: unknown means the read worked.
      return c.json(
        {
          error: SESSION_RECOVERY_FAILED,
          message: "The host could not read this session's recovery state.",
        },
        500,
      );
    }
  });
}
