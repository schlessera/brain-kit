import type { Logger } from "@opentelemetry/api-logs";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { HostOwner } from "../activity/audience.js";
import type { AppEnv } from "../app-env.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireJson } from "../middleware/origin.js";
import { requireHostOwner } from "../middleware/require-owner.js";
import {
  ScratchKeepRefused,
  type ScratchKeep,
  type ScratchKeepRefusal,
} from "../brain/scratch-keep.js";

const request = z.strictObject({
  source: z.string().min(1).max(1024),
  destination: z.string().min(1).max(1024),
  replace: z.boolean().optional(),
});

const STATUS: Record<ScratchKeepRefusal, ContentfulStatusCode> = {
  invalid_request: 400,
  source_not_scratch: 400,
  source_missing: 404,
  source_not_file: 422,
  source_too_large: 413,
  destination_invalid: 422,
  destination_outside_brain: 422,
  destination_brain_internal: 422,
  destination_protected: 422,
  destination_symlink: 422,
  destination_parent_not_folder: 422,
  destination_not_file: 422,
  destination_exists: 409,
  destination_not_retainable: 422,
  destination_changed: 409,
  journal_unavailable: 503,
  busy: 503,
};

/**
 * Keep in brain (#5704): `POST /api/files/keep` copies one scratch file to a
 * brain path. Only the host's owner may call it (`requireHostOwner`): a
 * delegated agent or a proxy user gets the 403 every owner route gives.
 */
export function createScratchKeepRoutes(deps: {
  keep: ScratchKeep;
  hostOwner: HostOwner | undefined;
  log?: Logger;
}): Hono<AppEnv> {
  const refused = (error: ScratchKeepRefusal, message: string, limit?: number) => ({
    error,
    message,
    ...(limit === undefined ? {} : { limit }),
  });
  return new Hono<AppEnv>().post(
    "/files/keep",
    requireHostOwner(deps.hostOwner, deps.log),
    requireJson(),
    async (c) => {
      c.header("Cache-Control", "no-store");
      const body = await readJsonBody(c, 8 * 1024).catch(() => null);
      if (body instanceof Response) return body;
      const parsed = request.safeParse(body);
      if (!parsed.success)
        return c.json(refused("invalid_request", "The keep request is not valid."), 400);
      try {
        return c.json(
          await deps.keep.keep(c.get("principal")!.id, parsed.data, c.req.raw.signal),
          201,
        );
      } catch (error) {
        if (error instanceof ScratchKeepRefused)
          return c.json(refused(error.code, error.message, error.limit), STATUS[error.code]);
        deps.log?.emit({
          severityText: "ERROR",
          body: "keep in brain failed",
          attributes: { "error.class": error instanceof Error ? error.name : "unknown" },
        });
        return c.json({ error: "keep_failed", message: "The file could not be kept." }, 500);
      }
    },
  );
}
