import type { Logger } from "@opentelemetry/api-logs";
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../app-env.js";

/**
 * Paths that clients and supervisors poll (#5701): the Docker healthcheck
 * polls `/api/health`, and every open tab polls `/api/vpn-check` every 15 s
 * (every 3 s while offline). Their successful answers made up most of the
 * server log, so only a failing or slow answer on them is logged.
 */
export const POLL_PATHS: ReadonlySet<string> = new Set(["/api/health", "/api/vpn-check"]);

/** A poll answer at least this slow is logged even when it succeeded, so a stall stays visible. */
export const POLL_SLOW_MS = 1000;

export interface RequestLogOptions {
  log: Logger;
  /** Wall clock in ms. Default `Date.now`; injected so tests control a request's duration. */
  now?: () => number;
}

/**
 * Logs each request through the observability layer, so BRAIN_UI_LOG_LEVEL
 * governs it like every other emission. Path only, never the query string or
 * body. A successful (2xx/3xx), fast answer on a poll path is not logged; a
 * non-success or slow one is, so outages and stalls stay visible.
 */
export function requestLogMiddleware(options: RequestLogOptions): MiddlewareHandler<AppEnv> {
  const { log } = options;
  const now = options.now ?? Date.now;
  return async (c, next) => {
    const startedAt = now();
    await next();
    const status = c.res.status;
    const duration = now() - startedAt;
    if (POLL_PATHS.has(c.req.path) && status < 400 && duration < POLL_SLOW_MS) return;
    const principal = c.get("principal");
    log.emit({
      severityText: "INFO",
      body: "request",
      attributes: {
        method: c.req.method,
        // Never record a bearer URL sent to the wrong listener.
        path: c.req.path.startsWith("/s/") ? "/s/[redacted]" : c.req.path,
        status,
        "duration.ms": duration,
        ...(principal
          ? {
              "auth.principal.id": principal.id,
              "auth.principal.label": principal.label,
            }
          : {}),
      },
    });
  };
}
