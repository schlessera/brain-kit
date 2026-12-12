import type { Logger } from "@opentelemetry/api-logs";
import type { Context, MiddlewareHandler } from "hono";

import type { HostOwner } from "../activity/audience.js";
import type { AppEnv } from "../app-env.js";
import { isHumanOwner } from "../db/principals.js";

/** Require the authenticated request principal to be the owner. */
export function requireOwner(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.get("principal")?.kind !== "owner") {
      return c.json({ error: "Owner access required" }, 403);
    }
    await next();
  };
}

/**
 * Whether the request's principal is the host's owner (#5945), by the host's
 * owner rule `hostOwner` (`googleOwner` in `createApp`): no principal is
 * nobody. A rule that cannot be read answers no for this request alone and is
 * logged by its error class, never its text; the next request asks again.
 */
export function isHostOwnerRequest(
  c: Context<AppEnv>,
  hostOwner: HostOwner | undefined,
  log?: Logger,
): boolean {
  const principal = c.get("principal");
  if (!principal || !hostOwner) return false;
  try {
    return hostOwner(principal);
  } catch (error) {
    log?.emit({
      severityText: "WARN",
      body: "host owner rule unreadable; the request is answered as not the owner's",
      attributes: {
        "error.class": error instanceof Error ? error.name : "unknown",
        "http.request.method": c.req.method,
        "url.path": c.req.path,
      },
    });
    return false;
  }
}

/**
 * Require the request principal to be the host's owner (#5945): an owner
 * login in every auth mode and the operator under `none` and `tailscale`,
 * never a proxy user or a delegated agent (`isHostOwnerRequest`). Anyone else
 * gets exactly `requireOwner`'s answer, and so does a request whose rule
 * cannot be read. Without a rule the host has no owner.
 */
export function requireHostOwner(
  hostOwner: HostOwner | undefined,
  log?: Logger,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!isHostOwnerRequest(c, hostOwner, log)) {
      return c.json({ error: "Owner access required" }, 403);
    }
    await next();
  };
}

/**
 * Require the request principal to be the human owner (`isHumanOwner`):
 * every response is `private, no-store`, no principal is a 401 and any other
 * principal a 403 carrying the router's own message.
 */
export function requireHumanOwner(forbidden: string): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const principal = c.get("principal");
    if (!principal) return c.json({ error: "Authentication required." }, 401);
    if (!isHumanOwner(principal)) return c.json({ error: forbidden }, 403);
    await next();
  };
}
