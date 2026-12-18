/**
 * The secret capture card's answer (#5703; docs/decisions/host-secret-relay.md).
 * One open `secret_request` is answered here, never on the socket:
 *
 * - `POST /secret-requests/:requestId?turnId=<turn>` with `{ "value": "..." }`
 *   stores the value under the request's name, bound to the origins and
 *   placement the request names, and settles the request as stored.
 * - `POST /secret-requests/:requestId/decline?turnId=<turn>` settles it as
 *   declined.
 *
 * Only the principal whose turn opened the request may answer it, with that
 * turn's id, and a value is taken only from the host's human owner (an owner
 * login, or the operator under `none` and `tailscale`; never a delegated agent
 * or a proxy user). Both need the browser's exact Origin. A refused value
 * (a line break, too long or short, other characters, an unavailable store)
 * leaves the request open, so the card stays up with the reason.
 *
 * The value is read from the body and handed to the store; no response, log
 * line, error or frame carries it, and the request is settled with the outcome
 * alone, so the tool result the host composes cannot hold it.
 * Mount BEHIND the /api auth guard.
 */
import { Hono, type Context } from "hono";
import type { AppEnv } from "../app-env.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireExactOrigin, requireJson } from "../middleware/origin.js";
import type { HostOwner } from "../activity/audience.js";
import { requireHostOwner } from "../middleware/require-owner.js";
import {
  SECRET_VALUE_MESSAGES,
  secretValueProblem,
  type HostSecretStore,
} from "../secrets/store.js";
import type { PendingSecret, TurnCoordinator } from "../ws/turns.js";
import { secretWriteRefusal } from "./secrets.js";

const REQUEST_ID = /^secret-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A value is at most 4096 characters. */
const BODY_LIMIT = 16 * 1024;
const NOT_FOUND = {
  error: "secret_request_not_found",
  message: "No secret card is waiting for this answer.",
} as const;

/**
 * The request's own principal and exact turn, or nothing: an id from another
 * account, a stale tab's turn, or no turn at all finds no request.
 */
function ownership(c: Context<AppEnv>): ((p: PendingSecret) => boolean) | null {
  const principal = c.get("principal");
  if (!principal) return null;
  const turnId = c.req.query("turnId");
  return (p) =>
    p.principalId === principal.id &&
    typeof turnId === "string" &&
    turnId.length > 0 &&
    p.turnId === turnId;
}

export function createSecretRequestRoutes(
  coordinator: Pick<TurnCoordinator, "peekSecret" | "claimSecret">,
  store: Pick<HostSecretStore, "put">,
  trustProxy: boolean,
  /** The host's owner rule, as the secret routes and relay use it: never a proxy user or a delegated agent. */
  hostOwner: HostOwner | undefined,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const exactOrigin = requireExactOrigin(trustProxy);
  app.use("/secret-requests/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    if (!c.get("principal")) return c.json({ error: "Authentication required." }, 401);
    if (!exactOrigin(c))
      return c.json(
        { error: "Cross-origin request refused.", reason: "cross_origin_rejected" },
        403,
      );
    await next();
  });

  app.post("/secret-requests/:requestId/decline", (c) => {
    const owns = ownership(c)!;
    const requestId = c.req.param("requestId");
    const pending = REQUEST_ID.test(requestId)
      ? coordinator.claimSecret(requestId, owns)
      : undefined;
    if (!pending) return c.json(NOT_FOUND, 404);
    pending.resolve({ stored: false, reason: "declined" });
    return c.json({ declined: true });
  });

  app.post("/secret-requests/:requestId", requireHostOwner(hostOwner), requireJson(), async (c) => {
    const owns = ownership(c)!;
    const requestId = c.req.param("requestId");
    const pending = REQUEST_ID.test(requestId)
      ? coordinator.peekSecret(requestId, owns)
      : undefined;
    if (!pending) return c.json(NOT_FOUND, 404);
    let raw: unknown;
    try {
      raw = await readJsonBody(c, BODY_LIMIT);
    } catch {
      raw = undefined;
    }
    if (raw instanceof Response) return raw;
    const value =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>).value
        : undefined;
    if (typeof value !== "string")
      return c.json(
        { error: "Send the value as a JSON string field named value.", reason: "value_invalid" },
        400,
      );
    // Checked before the store is reached, so a refused value never waits behind a write.
    const problem = secretValueProblem(value);
    if (problem) return c.json({ error: SECRET_VALUE_MESSAGES[problem], reason: problem }, 400);
    if (pending.storing)
      return c.json(
        { error: "This secret is already being stored.", reason: "secret_request_busy" },
        409,
      );
    pending.storing = true;
    let result: Awaited<ReturnType<typeof store.put>>;
    try {
      result = await store.put(pending.name, {
        value,
        binding: { origins: [...pending.origins], placement: pending.placement },
      });
    } catch {
      return c.json(
        { error: "The host secret store is unavailable.", reason: "store_write_failed" },
        503,
      );
    } finally {
      pending.storing = false;
    }
    if (!result.ok) {
      const refused = secretWriteRefusal(result);
      return c.json(refused.body, refused.status);
    }
    // The request may have been withdrawn while the store wrote: the value is
    // stored either way, and only an open request is settled.
    coordinator.claimSecret(requestId, (p) => p === pending)?.resolve({ stored: true });
    return c.json({ stored: true, name: pending.name, created: result.created });
  });

  return app;
}
