/**
 * The owner's undo of a reversible Gmail write (#4217): the chat's recorded
 * inverses for its journal, and one undo. Owner-only, like the other Google
 * owner routes; an undo is the owner's own action on screen, so it raises no
 * approval card and nothing it reads returns to a model.
 */
import { Hono, type Context } from "hono";
import { z } from "zod";
import { compensationRequest } from "../google/calendar-compensation.js";
import type { GoogleError } from "@schlessera/brain-common/internal/google-operations";
import type { AppEnv } from "../app-env.js";
import { logGoogleCall, type GoogleCallLogger } from "../google/call-log.js";
import type { GoogleToolsHost } from "../google/host.js";
import { readJsonBody } from "../middleware/body-limit.js";
import { requireJson } from "../middleware/origin.js";

const body = z.strictObject({ inverseId: z.string().min(1).max(128) });

/** The tool an undo's lines name, as its `google_call` audit line does (`GOOGLE_UNDO_ROUTE`, `../google/host.ts`). */
const UNDO_TOOL = "gmail_undo";

export function createGoogleUndoRoutes(deps: {
  undo: () => GoogleToolsHost["undo"];
  authorized(principalId: string): boolean;
  owns(principalId: string, sessionId: string): boolean;
  /** The caller's own new chat, until its row is written (`announcedSession`, #6829); nothing to wait for otherwise. */
  announced?(principalId: string, sessionId: string): Promise<void> | undefined;
  /**
   * The host's `brain` logger (#6059): each refusal the route answers writes one line of its code and reason
   * (`logGoogleCall`, `../google/call-log.ts`), never the chat, the undo or the principal it named. A request with no
   * principal is the app's authentication answering, not a refusal of the undo, and writes none. The host's refusal
   * names what the HTTP answer of the undo's own request showed (`facts`, #6112) on that line only, never in the
   * route's answer.
   */
  log?: GoogleCallLogger;
}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const path = "/sessions/:id/google/inverses";
  /** One fixed line for a refusal the route answers (#6059), with what its request's answer showed (#6112). */
  const note = (
    error: Pick<GoogleError, "code" | "reason">,
    facts?: { httpStatus?: number; bytes?: number },
  ) =>
    logGoogleCall(deps.log, {
      tool: UNDO_TOOL,
      operation: null,
      code: error.code,
      reason: error.reason,
      ...(facts?.httpStatus !== undefined ? { httpStatus: facts.httpStatus } : {}),
      ...(facts?.bytes !== undefined ? { bytes: facts.bytes } : {}),
    });
  /** The route's own refusal, in its plain words, with its one line. */
  const refuse = (
    c: Context<AppEnv>,
    status: 400 | 403 | 404 | 503,
    words: string,
    error: Pick<GoogleError, "code" | "reason">,
  ) => {
    note(error);
    return c.json({ error: words }, status);
  };
  const NOT_OWNER = { code: "forbidden", reason: "not_owner" } as const;
  const NOT_IN_SESSION = { code: "not_found", reason: "not_in_session" } as const;
  const UNAVAILABLE = { code: "unavailable", reason: "undo_unavailable" } as const;
  /** The refusal of an admitted request that lost its owner access, or its chat, during a wait; nothing while it has both. */
  const lostAuthority = (c: Context<AppEnv>) => {
    const principalId = c.get("principal")!.id;
    if (!deps.authorized(principalId))
      return refuse(c, 403, "Google undo requires owner access.", NOT_OWNER);
    if (!deps.owns(principalId, c.req.param("id")!))
      return refuse(c, 404, "Session unavailable.", NOT_IN_SESSION);
    return undefined;
  };
  routes.use(`${path}*`, async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const principal = c.get("principal");
    if (!principal) return c.json({ error: "Authentication required." }, 401);
    if (!deps.authorized(principal.id))
      return refuse(c, 403, "Google undo requires owner access.", NOT_OWNER);
    const pending =
      c.req.method === "GET" ? deps.announced?.(principal.id, c.req.param("id")!) : undefined;
    if (pending) {
      await pending;
      if (!deps.authorized(principal.id))
        return refuse(c, 403, "Google undo requires owner access.", NOT_OWNER);
    }
    if (!deps.owns(principal.id, c.req.param("id")!))
      return refuse(c, 404, "Session unavailable.", NOT_IN_SESSION);
    await next();
  });
  routes.onError((_error, c) =>
    refuse(c, 503, "Google undo storage is temporarily unavailable.", {
      code: "unavailable",
      reason: "state_unavailable",
    }),
  );
  routes.get(path, async (c) => {
    const undo = deps.undo();
    if (!undo) return refuse(c, 503, "Gmail undo is not available on this host.", UNAVAILABLE);
    const listing = await undo.list(c.req.param("id"));
    // Authority is read again after the listing, which waits on the account's state (#5974): a principal that lost it
    // meanwhile gets no row of it.
    return lostAuthority(c) ?? c.json(listing);
  });
  const json = requireJson();
  routes.post(`${path}/compensation`, json, async (c) => {
    const raw = await readJsonBody(c).catch(() => null);
    if (raw instanceof Response) return raw;
    const parsed = compensationRequest.safeParse(raw);
    if (!parsed.success)
      return c.json({ error: "Expected a Calendar review request or exact card answer." }, 400);
    const compensate = deps.undo()?.compensate;
    if (!compensate) return c.json({ error: "Calendar changes unavailable." }, 503);
    const principal = c.get("principal")!.id,
      session = c.req.param("id");
    const owns = () => deps.authorized(principal) && deps.owns(principal, session);
    if (!owns()) return c.json({ error: "Session unavailable." }, 404);
    return c.json(await compensate(principal, session, parsed.data, owns));
  });
  routes.post(
    `${path}/undo`,
    async (c, next) => {
      const refused = await json(c, next);
      if (refused) note({ code: "invalid_input", reason: "media_type" });
      return refused;
    },
    async (c) => {
      const raw = await readJsonBody(c).catch(() => null);
      if (raw instanceof Response) {
        note({ code: "invalid_input", reason: "body_too_large" });
        return raw;
      }
      const parsed = body.safeParse(raw);
      if (!parsed.success)
        return refuse(c, 400, "Expected { inverseId }.", { code: "invalid_input", reason: "body" });
      const undo = deps.undo();
      if (!undo) return refuse(c, 503, "Gmail undo is not available on this host.", UNAVAILABLE);
      // Authority is read again after the body: a principal that lost it while sending runs nothing.
      const lost = lostAuthority(c);
      if (lost) return lost;
      const principalId = c.get("principal")!.id,
        sessionId = c.req.param("id");
      const result = await undo.run(principalId, sessionId, parsed.data.inverseId);
      if (result.ok) return c.json(result);
      // The host's refusal is answered in the body, as it always was, and logged as the route's own are: its facts
      // go to the line alone (#6112).
      const { facts, ...answer } = result;
      note(answer.error, facts);
      return c.json(answer);
    },
  );
  return routes;
}
