import type { Logger } from "@opentelemetry/api-logs";
import { Hono } from "hono";
import { z } from "zod";
import type { HostOwner } from "../activity/audience.js";
import type { AppEnv } from "../app-env.js";
import type { ComputeHost } from "../brain/compute-host.js";
import type { Principal } from "../db/principals.js";
import type { GovernanceWrites } from "../governance/event-writes.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireJson } from "../middleware/origin.js";
import { requireHostOwner } from "../middleware/require-owner.js";

const decision = z.strictObject({
  reason: z.string().trim().min(1).max(500),
  acceptLostRecord: z.literal(true).optional(),
});

/** The authenticated human owner alone accepts an uncertain hosted outcome (#3347). */
export function createComputeRoutes(deps: {
  compute: Pick<ComputeHost, "abandon">;
  governance: Pick<GovernanceWrites, "record">;
  authenticatedOwner: HostOwner;
  log: Logger;
  principalValid(principal: Principal): boolean;
}): Hono<AppEnv> {
  return new Hono<AppEnv>().post(
    "/compute/jobs/:id/abandon",
    requireHostOwner(deps.authenticatedOwner, deps.log),
    requireJson(),
    async (c) => {
      c.header("Cache-Control", "no-store");
      const principal = c.get("principal")!;
      const jobId = c.req.param("id");
      const body = await readJsonBody(c, 4096).catch(() => null);
      if (body instanceof Response) return body;
      const parsed = decision.safeParse(body);
      if (!parsed.success || jobId.length > 128)
        return c.json({ error: "INVALID_COMPUTE_ABANDON" }, 400);
      const valid = () => deps.principalValid(principal);
      try {
        const result = await deps.compute.abandon(
          jobId,
          async (accepts) => {
            if (!valid()) return false;
            // A host decision may outlive its chat. Never revive a retired
            // session or bind the owner's reason to provider history.
            const { recorded } = await deps.governance.record({
              actor: "user",
              sessionId: null,
              turnId: null,
              model: null,
              profile: null,
              kind: "compute_abandon",
              payload: {
                jobId,
                principalId: principal.id,
                reason: parsed.data.reason,
                ...(accepts === "lost_record" ? { lostRecord: true } : {}),
              },
            });
            if (!recorded) throw new Error("Unrecorded compute decision");
            return valid();
          },
          parsed.data.acceptLostRecord,
        );
        if (!valid()) return c.json({ error: "Authentication required", authRequired: true }, 401);
        if (result === "unknown") return c.json({ error: "COMPUTE_JOB_UNKNOWN" }, 404);
        if (result === "record_lost") return c.json({ error: "COMPUTE_JOB_RECORD_LOST" }, 409);
        if (result === "record_unusable")
          return c.json({ error: "COMPUTE_JOB_RECORD_UNUSABLE" }, 409);
        if (result === "conflict") return c.json({ error: "COMPUTE_JOB_CONFLICT" }, 409);
        if (result !== "unavailable") return c.json(result);
      } catch {
        // No claim about cleanup or settlement after an interrupted write.
      }
      return c.json({ error: "COMPUTE_ABANDON_UNAVAILABLE" }, 503);
    },
  );
}
