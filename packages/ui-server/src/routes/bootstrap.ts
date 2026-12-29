import { Hono, type Handler, type Env } from "hono";
import type { BootstrapResponse, BootstrapSection } from "@schlessera/brain-ui-sdk/protocol";
import type { AppEnv } from "../app-env.js";
import type { Principal } from "../db/principals.js";
import { INDEX_READ_ROUTES, indexReadBarrier } from "./index-barrier.js";
import type { IndexBatch } from "../brain/index-batch.js";

/** Mount the very same handlers (including their middleware and closure
 * state) behind the outer request's origin and authentication checks. Only
 * the fixed GETs below can reach the private router. No forwarded auth
 * headers or synthetic peer address, even for socket-based authentication. */
export function bootstrapReads(
  app: Hono<AppEnv>,
  valid: (principal: Principal) => boolean,
  batch: IndexBatch,
) {
  const reads = new Hono<AppEnv & { Bindings: { principal: Principal } }>();
  reads.use("*", async (c, next) => {
    c.set("principal", c.env.principal);
    await next();
  });
  for (const path of INDEX_READ_ROUTES) reads.use(path, indexReadBarrier(batch));
  const mount = <E extends Env>(routes: Hono<E>) => {
    reads.route("/api", routes);
    app.route("/api", routes);
  };
  const handler: Handler<AppEnv> = async (c) => {
    const principal = c.get("principal");
    const unauthorized = () =>
      c.json({ error: "Authentication required", authRequired: true }, 401);
    if (!principal || !valid(principal)) return unauthorized();
    const session = c.req.query("session");
    if (
      session !== undefined &&
      (!session || session === "." || session === ".." || session.length > 2048)
    )
      return c.json({ error: "Invalid session" }, 400);
    const id = encodeURIComponent(session ?? "");
    const client = c.req.query("client");
    const compute = c.req.query("activityCompute");
    const paths: Partial<Record<BootstrapSection, string>> = {
      sessions: "/api/sessions?includeRetainedConversations=true",
      providers: "/api/providers",
      voiceProviders: "/api/voice/providers",
      storage: "/api/storage/guidance",
      wikilinks: "/api/files/wikilinks",
      drafts: "/api/drafts?include=body",
      inbox: "/api/activity/inbox",
      digest: "/api/activity/digest" + (client ? "?client=" + encodeURIComponent(client) : ""),
      ...(session
        ? {
            attachments: `/api/sessions/${id}/attachment-reads`,
            grants: `/api/sessions/${id}/network-grants`,
            runs:
              `/api/activity/runs?session=${id}&include=spans&limit=10` +
              (compute ? "&activityCompute=" + encodeURIComponent(compute) : ""),
          }
        : {}),
    };
    // Digest reads record a visit and may generate a notice. Only an explicit
    // request, after this browser has reported its zone, can ask for one.
    const include =
      c.req.query("include")?.split(",") ?? Object.keys(paths).filter((key) => key !== "digest");
    if (include.some((key) => !Object.hasOwn(paths, key)))
      return c.json({ error: "Unknown or unavailable section" }, 400);
    const sections: BootstrapResponse["sections"] = {};
    await Promise.all(
      [...new Set(include as BootstrapSection[])].map(async (key) => {
        try {
          const response = await reads.request(
            paths[key]!,
            { signal: c.req.raw.signal },
            { principal },
          );
          const body = response.headers.get("content-type")?.includes("application/json")
            ? await response.json()
            : null;
          sections[key] = { status: response.status, body };
        } catch {
          sections[key] = { status: 500, body: { error: "Section unavailable" } };
        }
      }),
    );
    if (!valid(principal) || Object.values(sections).some((section) => section.status === 401))
      return unauthorized();
    return c.json({ sections });
  };
  return { mount, handler };
}
