import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { ActivityViewer, HostOwner } from "../../src/activity/audience";
import type { AppEnv } from "../../src/app-env";
import { resolvePrincipal } from "../../src/db/principals";
import { googlePrincipalKind } from "../../src/google/authority";
import type { AuthMode } from "../../src/middleware/auth";
import { seedOwnerLogins, testPrincipal } from "./principal";

/**
 * A reader that sees every run: for a test of the Activity stream's own
 * mechanics (snapshots, floors, deltas), not of who may read a run. Who reads
 * a run is tested through the real handler in
 * `activity-account-audience.test.ts` (#5933).
 */
export function everyRun(principalId: string): ActivityViewer {
  return { principalId, sees: () => true };
}

/**
 * The host's owner under `authMode`, as `createApp` wires it into the Activity
 * routes and the stream (`googleOwner`, #5933): an owner login in every auth
 * mode and the operator under `none` and `tailscale`, never a proxy user, a
 * delegated agent or a system principal.
 */
export function hostOwnerRule(db: Database, authMode: AuthMode = "password"): HostOwner {
  return (principal) =>
    googlePrincipalKind(resolvePrincipal(db, principal.id), authMode, Date.now()) === "owner";
}

/** The owner login a route test reads as, stored as an owner row so the account rule knows it. */
export const ROUTE_OWNER = "test-principal";

/**
 * Activity routes as the auth guard serves them to the host's owner (#5933):
 * the principal is set before the route runs, and stored in `db`, where the
 * account rule reads it. Same request surface as the routes themselves.
 */
export function asOwner<T extends Hono<AppEnv, any, any>>(db: Database, routes: T): T {
  seedOwnerLogins(db, ROUTE_OWNER);
  return new Hono<AppEnv>()
    .use("*", async (c, next) => {
      c.set("principal", testPrincipal(ROUTE_OWNER));
      await next();
    })
    .route("/", routes) as unknown as T;
}
