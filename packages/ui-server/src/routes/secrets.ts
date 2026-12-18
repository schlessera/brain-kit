/**
 * The host secret store's owner routes (#5703; docs/decisions/host-secret-relay.md).
 *
 * - `GET /secrets`: names, bound origins, placements and timestamps, and the
 *   store's status. Never a value.
 * - `PUT /secrets/:name`: create or replace (`{ value, origins, placement }`),
 *   or narrow an existing binding without `value`. Widening where a secret may
 *   go needs the value entered again (`value_required`).
 * - `DELETE /secrets/:name`.
 *
 * Only the human owner (an owner login, or the operator under `none` and
 * `tailscale`; never a delegated agent or a proxy user) reaches them, and a
 * write needs the browser's exact Origin. A value is read from the body and
 * handed to the store; no response, log line or error carries it.
 * Mount BEHIND the /api auth guard.
 */
import { Hono } from "hono";
import type { AppEnv } from "../app-env.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireExactOrigin, requireJson } from "../middleware/origin.js";
import type { HostOwner } from "../activity/audience.js";
import { requireHostOwner } from "../middleware/require-owner.js";
import {
  SECRET_VALUE_MESSAGES,
  type HostSecretStore,
  type SecretValueProblem,
  type SecretWriteRefusal,
} from "../secrets/store.js";

/** A value is at most 4096 characters; the binding is small. */
const BODY_LIMIT = 16 * 1024;

const WRITE_MESSAGES: Record<Exclude<SecretWriteRefusal["reason"], SecretValueProblem>, string> = {
  unavailable: "The host secret store is unavailable.",
  name_invalid:
    "A secret name is 1-64 characters: an uppercase letter, then uppercase letters, digits or underscores.",
  binding_invalid: "Bind the secret to 1-8 exact https origins and one placement.",
  value_required:
    "Enter the value again: without it, a secret keeps its placement and may only lose origins.",
  store_full: "The host secret store is full.",
  not_found: "The host holds no secret of that name.",
};

/** The status and message a write refusal answers with. Never names a value. */
export function secretWriteRefusal(refusal: SecretWriteRefusal): {
  status: 400 | 404 | 409 | 503;
  body: { error: string; reason: string; detail?: string };
} {
  if (refusal.reason === "unavailable")
    return {
      status: 503,
      body: {
        error: WRITE_MESSAGES.unavailable,
        reason: refusal.status.reason,
        detail: refusal.status.detail,
      },
    };
  if (refusal.reason in SECRET_VALUE_MESSAGES)
    return {
      status: 400,
      body: {
        error: SECRET_VALUE_MESSAGES[refusal.reason as SecretValueProblem],
        reason: refusal.reason,
      },
    };
  const reason = refusal.reason as Exclude<SecretWriteRefusal["reason"], SecretValueProblem>;
  return {
    status:
      reason === "not_found"
        ? 404
        : reason === "value_required" || reason === "store_full"
          ? 409
          : 400,
    body: { error: WRITE_MESSAGES[reason], reason },
  };
}

/**
 * `hostOwner` is the host's owner rule (`googleOwner` in `createApp`): an owner
 * login in every auth mode and the operator under `none` and `tailscale`,
 * never a proxy user or a delegated agent; the rule the secret relay uses too.
 */
export function createSecretRoutes(
  store: HostSecretStore,
  trustProxy: boolean,
  hostOwner: HostOwner | undefined,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const exactOrigin = requireExactOrigin(trustProxy);
  const ownerOnly = requireHostOwner(hostOwner);
  const guard = async (c: Parameters<typeof ownerOnly>[0], next: () => Promise<void>) => {
    c.header("Cache-Control", "private, no-store");
    return ownerOnly(c, next);
  };
  app.use("/secrets", guard);
  app.use("/secrets/*", guard);
  const write = async (
    c: Parameters<Parameters<typeof app.use>[1]>[0],
    next: () => Promise<void>,
  ) => {
    if (!exactOrigin(c))
      return c.json(
        { error: "Cross-origin request refused.", reason: "cross_origin_rejected" },
        403,
      );
    await next();
  };

  app.get("/secrets", async (c) => {
    const { status, secrets } = await store.list();
    return c.json({ status, secrets });
  });

  app.put("/secrets/:name", write, requireJson(), async (c) => {
    const raw = await readJsonBody<Record<string, unknown>>(c, BODY_LIMIT);
    if (raw instanceof Response) return raw;
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      return c.json({ error: WRITE_MESSAGES.binding_invalid, reason: "binding_invalid" }, 400);
    const value = raw.value;
    if (value !== undefined && typeof value !== "string")
      return c.json({ error: WRITE_MESSAGES.binding_invalid, reason: "binding_invalid" }, 400);
    let result;
    try {
      result = await store.put(c.req.param("name"), {
        ...(value !== undefined ? { value } : {}),
        binding: { origins: raw.origins, placement: raw.placement } as never,
      });
    } catch {
      return c.json({ error: WRITE_MESSAGES.unavailable, reason: "store_write_failed" }, 503);
    }
    if (!result.ok) {
      const refused = secretWriteRefusal(result);
      return c.json(refused.body, refused.status);
    }
    return c.json({ secret: result.listing, created: result.created }, result.created ? 201 : 200);
  });

  app.delete("/secrets/:name", write, async (c) => {
    let result;
    try {
      result = await store.remove(c.req.param("name"));
    } catch {
      return c.json({ error: WRITE_MESSAGES.unavailable, reason: "store_write_failed" }, 503);
    }
    if (!result.ok) {
      const refused = secretWriteRefusal(result);
      return c.json(refused.body, refused.status);
    }
    return c.body(null, 204);
  });

  return app;
}
