import { Hono } from "hono";
import type { Database } from "bun:sqlite";
import type { Logger } from "@opentelemetry/api-logs";

import type { ActivityViewer, HostOwner, RunPrincipal } from "../activity/audience.js";
import {
  queryRoadblockReport,
  recordUnreadableCheck,
  roadblockEpisodesVisibleTo,
  ROADBLOCK_REPORT_QUERY,
} from "../governance/roadblock-report.js";
import type { AppEnv } from "../app-env.js";
import type { Principal } from "../db/principals.js";
import {
  isGovernanceEventKind,
  queryGovernanceEvents,
  type GovernanceEvent,
  type GovernanceEventKind,
} from "../governance/events.js";
import { overlapReader, servedOverlaps } from "../brain/journal-overlaps.js";

const GOVERNANCE_EVENTS_DEFAULT_LIMIT = 100;
const GOVERNANCE_EVENTS_MAX_LIMIT = 500;
const ID_MAX = 200;

export interface GovernanceRoutesDeps {
  db: Database;
  /**
   * Whether `principalId`'s account may read chat `sessionId` (#5946): `mayActOnSession`, the rule every message and
   * HTTP route acting on a session asks (#5931, #5939). A chat with no ownership record is admitted, and one whose
   * ownership cannot be read is refused, as there.
   */
  owns(sessionId: string, principalId: string): boolean;
  /**
   * Whether a principal is the host's owner, who alone reads host material (#5933): the host's owner rule, the one
   * the Google tools use (`googlePrincipalKind(…) === "owner"`). `createApp` passes its `googleOwner`.
   */
  hostOwner: HostOwner;
  /**
   * The reader `principal` is of the Activity record: `hostActivityViewer`
   * (`packages/ui-server/src/ws/activity-viewer.ts`), the one its `query_activity` reads through.
   */
  viewer(principal: Principal): ActivityViewer;
  /** The Activity record, which places a turn's run with the principal that started it. */
  store: { runPrincipal?(runId: string): RunPrincipal };
  /**
   * The host log, where a check these reads cannot make is recorded once per request, by which check and the
   * failure's class (`recordUnreadableCheck`).
   */
  log: Logger;
  /**
   * The chat a journaled turn ran in (`TurnJournal.turnChat`), which decides whose a `steering_change` event's
   * overlapping turn is (#5948). Absent, or null for a turn, the overlap is counted and never named.
   */
  turnChat?(turnId: string): string | null;
}

/** A `steering_change` event as served to the reader `mine` decides for (#5948): its overlaps; every other event as stored. */
function servedEvent(event: GovernanceEvent, mine: (turnId: string) => boolean): GovernanceEvent {
  const overlaps = event.payload.overlappingTurnIds;
  if (event.kind !== "steering_change" || !Array.isArray(overlaps)) return event;
  return {
    ...event,
    payload: {
      ...event.payload,
      ...servedOverlaps(
        overlaps.filter((turnId): turnId is string => typeof turnId === "string"),
        mine,
      ),
    },
  };
}

/** Whether `read` admits, with a read that throws admitting nothing (#5946) and handing its error to `failed`. */
function admits(read: () => boolean, failed?: (error: unknown) => void): boolean {
  try {
    return read();
  } catch (error) {
    failed?.(error);
    return false;
  }
}

/**
 * The governance-event read API (#1651). Auth-guarded like every /api route.
 * Read-only and quiet: it renders nothing. Recorded tool inputs are
 * credential-redacted by the writer.
 *
 * Each read answers only what its caller may read (#5946). An event of a chat
 * reaches the chat's account (`deps.owns`), and one no chat holds is host
 * material, for the host's owner only (`deps.hostOwner`); both are decided per
 * event, before the page's limit. `?session=` naming a chat the caller may not
 * read is answered exactly as an id the host does not know. A roadblock
 * episode is counted only when the caller may read its turn's run, as the
 * caller's `query_activity` counts it (`roadblockEpisodesVisibleTo`). A
 * host-owner check, a reader, or a run's placement or audience that cannot be
 * read leaves out what it decides, and the request records it once in
 * `deps.log`. A `steering_change` event names only the caller's account's
 * overlapping turns, by the same rule over each turn's chat, and counts the
 * rest in `otherAccountOverlaps` (#5948, K3); the stored event is unchanged.
 */
export function createGovernanceRoutes(deps: GovernanceRoutesDeps): Hono<AppEnv> {
  const { db, log } = deps;
  return new Hono<AppEnv>()
    .get("/governance/roadblocks", (c) => {
      const input: Record<string, number | string> = {};
      const remedies = c.req.queries("remedy");
      if (remedies !== undefined) {
        if (remedies.length !== 1) return c.json({ error: "remedy must be one filter" }, 400);
        input.remedy = remedies[0]!;
      }
      for (const name of ["hoursBack", "limit"]) {
        const values = c.req.queries(name);
        if (values === undefined) continue;
        if (values.length !== 1 || !/^\d+$/.test(values[0]!))
          return c.json({ error: `${name} must be one integer` }, 400);
        input[name] = Number(values[0]);
      }
      const query = ROADBLOCK_REPORT_QUERY.safeParse(input);
      if (!query.success)
        return c.json(
          {
            error:
              "hoursBack must be 1–2160, limit 1–100, and remedy actionable/all/guidance/capability/abandoned",
          },
          400,
        );
      // A reader that cannot be built reads nothing, and the report is empty.
      const principal = c.get("principal");
      let visible: (turnId: string | null) => boolean = () => false;
      if (principal)
        try {
          visible = roadblockEpisodesVisibleTo(deps.viewer(principal), deps.store, log);
        } catch (error) {
          recordUnreadableCheck(log, "reader", error);
        }
      try {
        c.header("Cache-Control", "no-store");
        return c.json(queryRoadblockReport(db, query.data, Date.now(), visible));
      } catch {
        return c.json({ error: "Failed to read roadblock report" }, 500);
      }
    })
    .get("/governance/events", (c) => {
      const one = (name: string): string | undefined | null => {
        const values = c.req.queries(name);
        if (!values) return undefined;
        return values.length === 1 && values[0]!.length > 0 && values[0]!.length <= ID_MAX
          ? values[0]!
          : null;
      };
      const sessionId = one("session");
      const turnId = one("turn");
      if (sessionId === null) return c.json({ error: "session must be one non-empty id" }, 400);
      if (turnId === null) return c.json({ error: "turn must be one non-empty id" }, 400);

      const kinds: GovernanceEventKind[] = [];
      for (const value of (c.req.queries("kind") ?? []).flatMap((v) => v.split(","))) {
        if (!isGovernanceEventKind(value))
          return c.json({ error: `Unknown governance event kind: ${value}` }, 400);
        if (!kinds.includes(value)) kinds.push(value);
      }

      const integer = (name: string, min: number, max: number, fallback: number): number | null => {
        const raw = one(name);
        if (raw === undefined) return fallback;
        if (raw === null || !/^\d+$/.test(raw)) return null;
        const value = Number(raw);
        return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
      };
      const limit = integer(
        "limit",
        1,
        GOVERNANCE_EVENTS_MAX_LIMIT,
        GOVERNANCE_EVENTS_DEFAULT_LIMIT,
      );
      if (limit === null)
        return c.json(
          { error: `limit must be an integer from 1 to ${GOVERNANCE_EVENTS_MAX_LIMIT}` },
          400,
        );
      const after = integer("after", 0, Number.MAX_SAFE_INTEGER, 0);
      if (after === null)
        return c.json({ error: "after must be a non-negative integer event id" }, 400);

      // Each chat's ownership and the host's owner are read once per request. No principal reads nothing.
      const principal = c.get("principal");
      const chats = new Map<string, boolean>();
      let hostMaterial: boolean | undefined;
      const visible = (session: string | null): boolean => {
        if (!principal) return false;
        if (session === null)
          return (hostMaterial ??= admits(
            () => deps.hostOwner(principal),
            (error) => recordUnreadableCheck(log, "host_owner", error),
          ));
        let owned = chats.get(session);
        if (owned === undefined) {
          owned = admits(() => deps.owns(session, principal.id));
          chats.set(session, owned);
        }
        return owned;
      };

      try {
        // Another account's chat reads as one the host does not know, and nothing of it is read.
        const events =
          sessionId !== undefined && !visible(sessionId)
            ? []
            : queryGovernanceEvents(db, {
                ...(sessionId !== undefined ? { sessionId } : {}),
                ...(turnId !== undefined ? { turnId } : {}),
                kinds,
                after,
                limit,
                visible,
              });
        // A full page may have more behind it; a short page is the end.
        const nextAfter = events.length === limit ? events.at(-1)!.id : null;
        // Another account's overlapping turn is counted, never named (#5948).
        const mine = principal
          ? overlapReader(
              principal.id,
              (turn) => deps.turnChat?.(turn) ?? null,
              (session) => visible(session),
            )
          : () => false;
        c.header("Cache-Control", "no-store");
        return c.json({ events: events.map((event) => servedEvent(event, mine)), nextAfter });
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : "Failed to read governance events" },
          500,
        );
      }
    });
}
