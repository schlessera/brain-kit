import { Hono, type Context } from "hono";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireHumanOwner } from "../middleware/require-owner.js";
import type { AppEnv } from "../app-env.js";
import type {
  TurnRevertRequest,
  JournalObservationReference,
} from "@schlessera/brain-ui-sdk/protocol";
import { CapabilityUnavailableError, type RequireCapability } from "../capabilities/resolver.js";
import { RevertUnavailable, type TurnReverts } from "../brain/turn-revert.js";
/**
 * Only a current authenticated human principal can start or reconcile a history effect. `owns` is the rule every
 * message acting on a session asks (`mayActOnSession`, #5931): another account's chat is answered exactly as one with
 * no retained history, and nothing of it is read or changed (#5939).
 */
export function createTurnRevertRoutes(
  reverts: TurnReverts,
  owns?: (sessionId: string, principalId: string) => boolean,
  requireCapability?: RequireCapability,
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const known = (c: Context<AppEnv>) =>
    !owns || owns(c.req.param("sessionId")!, c.get("principal")!.id);
  const noHistory = (c: Context<AppEnv>) =>
    c.json({ error: "No retained eligible history is available." }, 409);
  routes.use(
    "/sessions/:sessionId/turns/:turnId/revert*",
    requireHumanOwner("User history action unavailable."),
  );
  routes.get("/sessions/:sessionId/turns/:turnId/revert/plan", (c) => {
    const action = c.req.query("action") ?? "revert";
    if (!["revert", "restore"].includes(action))
      return c.json({ error: "Invalid history action." }, 400);
    if (!known(c)) return noHistory(c);
    try {
      return c.json(
        reverts.plan(
          c.req.param("sessionId"),
          c.req.param("turnId"),
          action as "revert" | "restore",
        ),
      );
    } catch {
      return noHistory(c);
    }
  });
  routes.get("/sessions/:sessionId/turns/:turnId/revert", (c) =>
    c.json({
      receipt: known(c)
        ? reverts.latest(c.get("principal")!.id, c.req.param("sessionId"), c.req.param("turnId"))
        : null,
    }),
  );
  routes.get("/sessions/:sessionId/turns/:turnId/revert/:operationId", (c) => {
    const receipt = known(c)
      ? reverts.receipt(
          c.req.param("operationId"),
          c.get("principal")!.id,
          c.req.param("sessionId"),
          c.req.param("turnId"),
        )
      : null;
    return receipt
      ? c.json(receipt)
      : c.json({ error: "Original operation receipt unavailable; no effect was retried." }, 404);
  });
  routes.post("/sessions/:sessionId/turns/:turnId/revert", async (c) => {
    let input: unknown;
    try {
      input = await readJsonBody(c);
    } catch {
      return c.json({ error: "Invalid history action." }, 400);
    }
    if (input instanceof Response) return input;
    if (!input || typeof input !== "object" || Array.isArray(input))
      return c.json({ error: "Invalid history action." }, 400);
    const request = input as TurnRevertRequest;
    const reference = (value: unknown): value is JournalObservationReference => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const ref = value as JournalObservationReference;
      return (
        Object.keys(ref).every((key) => ["turnId", "sequence", "side"].includes(key)) &&
        typeof ref.turnId === "string" &&
        ref.turnId.length > 0 &&
        ref.turnId.length <= 200 &&
        Number.isSafeInteger(ref.sequence) &&
        ref.sequence > 0 &&
        ref.side === "after"
      );
    };
    const resolving = request.action === "keep_version" || request.action === "keep_both";
    if (
      Object.keys(request).some(
        (key) => !["id", "path", "action", "version", "otherVersion", "expected"].includes(key),
      ) ||
      typeof request.id !== "string" ||
      (request.path !== undefined && typeof request.path !== "string") ||
      (request.action !== undefined &&
        !["revert", "restore", "keep_version", "keep_both"].includes(request.action)) ||
      (resolving &&
        (!request.path ||
          !reference(request.version) ||
          !reference(request.expected) ||
          (request.action === "keep_both" && !reference(request.otherVersion)))) ||
      (request.otherVersion !== undefined && !reference(request.otherVersion))
    )
      return c.json({ error: "Invalid history action." }, 400);
    try {
      // Another account's chat is answered below exactly as one with no history (#5939).
      if (known(c)) await requireCapability?.("undo", c.req.raw.signal);
      return c.json(
        await reverts.start(
          c.get("principal")!.id,
          c.req.param("sessionId"),
          c.req.param("turnId"),
          request,
          known(c),
        ),
        202,
      );
    } catch (error) {
      if (error instanceof CapabilityUnavailableError) return c.json(error.toRefusal(), 503);
      return c.json(
        {
          error:
            error instanceof RevertUnavailable
              ? error.message
              : "History storage is temporarily unavailable; reconcile the original operation identity before considering another effect.",
        },
        error instanceof RevertUnavailable ? 409 : 503,
      );
    }
  });
  return routes;
}
