import { readBatch } from "./read-batch.js";
import type { Logger } from "@opentelemetry/api-logs";

import { hostOwnerOfRequest, ownerRefusal, requireHostOwner } from "../middleware/require-owner.js";
import { sameAccount } from "../middleware/account-partition.js";
import type { Principal } from "../db/principals.js";
import {
  activityViewer,
  answeredTo,
  listedTo,
  visiblePrincipals,
  visibleRows,
  type ActivityViewer,
  type HostOwner,
} from "../activity/audience.js";
import { turnTimingSummary } from "../activity/turn-timing-summary.js";
import { cacheDiagnostics } from "../activity/cache-diagnostics.js";
import { hostContext } from "../activity/host-context.js";
import { Hono } from "hono";
import type { Database } from "bun:sqlite";
import { nullable, number, rowShape, text } from "@schlessera/brain-common/internal/sqlite-rows";
import {
  ACTIVITY_COMPUTE_CAPABILITY,
  isFailureOutcome,
  type ActivityAggregate,
  type ActivityRollups,
  type ActivityRunDetail,
  type ActivityRunSummary,
} from "@schlessera/brain-ui-sdk/protocol";

import {
  ROLLUP_ROW_PRINCIPAL,
  rowToRunRollup,
  type AwaitableActivityStore,
  type RunRollupDbRow,
} from "../activity/store.js";
import { COMPUTE_RUN_PREFIX, toWireEvent, toWireRollup, toWireSpan } from "../activity/stream.js";
import type { ActivityNotifier } from "../activity/notify.js";
import { noticeClientId } from "../inbox/notify.js";
import type { AwaitableActionNotifier } from "../inbox/notify-writes.js";
import { runRollupRow, spanOutcome } from "../activity/rollup-helpers.js";
import type { AppEnv } from "../app-env.js";
import { leaveOut, readablePage, skippedRows } from "../db/skipped-rows.js";
import { digestDismissedAt, latestActivityDigest } from "../activity/digest.js";
import { createSettingsWrites, type SettingsWrites } from "../db/settings-writes.js";
import { getSetting } from "../db/settings.js";
import {
  computeRuntimeStats,
  RUNTIME_STATS_DEFAULT_DAYS,
  RUNTIME_STATS_MAX_DAYS,
} from "../activity/stats.js";

/**
 * The activity record's read API. Auth-guarded like every /api route (the
 * record leaks strictly more than /api/status, which is itself deliberately
 * behind the guard), and each run reaches only its account (#5933): a run's
 * rows are listed, read and counted for a principal in the account of the
 * run's principal, by `sameAccount`, the rule a turn's live frames follow;
 * host material (a run no record attributes to a principal, or a system
 * principal's) for the host's owner only (`deps.hostOwner`). A run of another
 * account is answered as one that never existed. Host-wide aggregates the rows
 * cannot be filtered out of (the stored digest, runtime stats, the
 * notification inbox, the turn timing summary) answer the host's owner only.
 *
 * Resolution rules (origin R26): a run id that ever existed resolves — to
 * the full span tree while detail is retained, to its rollup ("detail
 * pruned") afterwards; only never-existed ids 404. Cost/token aggregates
 * read per-run rollups, which carry ROOT-span accounting only.
 */
/**
 * A request that parses `compute`-origin runs (#3108) declares it as the live
 * stream's `client_hello` does: `?activityCompute=1`. Without it, compute runs
 * are left out of the run list and their detail is unknown, so an older
 * client's span schema never meets an origin it does not know.
 */
const declaresCompute = (value: string | undefined) => value === "1" || value === "true";

/** The request's reader (#5933). A request with no principal sees no run. */
function viewerOf(
  db: Database,
  principal: Principal | undefined,
  hostOwner: HostOwner,
): ActivityViewer {
  if (!principal) return { principalId: "", sees: () => false };
  return activityViewer(principal, (run) => sameAccount(db, run, principal.id), hostOwner);
}

export function createActivityRoutes(deps: {
  db: Database;
  settingsWrites?: SettingsWrites;
  store: AwaitableActivityStore;
  notifier?: ActivityNotifier;
  /** Durable Action notices; their digest contribution is per client context. */
  actionNotices?: AwaitableActionNotifier;
  /**
   * Whether a principal is the host's owner (#5933), who alone reads host
   * material, the stored digest, runtime stats and the notification inbox.
   * It is the rule the Google tools use (`googlePrincipalKind(…) === "owner"`,
   * `packages/ui-server/src/google/authority.ts`): an owner login in every auth
   * mode and the operator under `none` and `tailscale`, never a proxy user, a
   * delegated agent or a system principal. `createApp` passes its `googleOwner`.
   * The turn timing summary answers the host's owner only too (#5945).
   */
  hostOwner: HostOwner;
  /** Where a host's owner rule an aggregate cannot read is logged, by class (#5945, #5972). */
  log?: Logger;
}): Hono<AppEnv> {
  const { db, store, notifier, actionNotices, hostOwner } = deps;
  const writes = deps.settingsWrites ?? createSettingsWrites(db);
  const skipped = skippedRows(deps.log);
  /** `requireOwner`'s answer, over the host's owner rule; one that cannot be read refuses too (#5972). */
  const ownerOnly = requireHostOwner(hostOwner, deps.log);

  function readDetail(
    runId: string,
    viewer: ActivityViewer,
    includePayloads: boolean,
    payloadSpanId?: string,
  ): ActivityRunDetail | undefined {
    // A run this reader does not see never existed for it (#5933). Its
    // rows are its root's principal's, its lifecycle its turn's.
    const shown = (id: string) => answeredTo(viewer, store, id, skipped, deps.log);
    const runShown = shown(runId);
    const lifecycleShown = shown(`lifecycle:${runId}`);
    if (!runShown && !lifecycleShown) return undefined;
    const snapshot = runShown ? store.snapshotRun(runId) : null;
    const row = runShown
      ? runRollupRow.maybe(
          db.query("SELECT * FROM activity_run_rollups WHERE run_id = ?").get(runId),
        )
      : null;
    const lifecycleSnapshot = lifecycleShown ? store.lifecycleSnapshot?.(runId) : undefined;
    const scoped =
      lifecycleSnapshot || !lifecycleShown
        ? undefined
        : store.snapshotLifecycles?.({ turnId: runId });
    // A legacy store may use another SQLite connection. Read its floor
    // first, so a concurrent write can advance the row but never its floor.
    const legacySeq =
      lifecycleSnapshot || scoped || !lifecycleShown
        ? undefined
        : store.runHighWaterSeq(`lifecycle:${runId}`);
    const lifecycle = !lifecycleShown
      ? undefined
      : lifecycleSnapshot
        ? lifecycleSnapshot.lifecycle
        : scoped
          ? scoped.lifecycles[0]
          : (store.lifecycle(runId) ?? undefined);
    // A sequence with no lifecycle beside it would describe nothing.
    const lifecycleSeq = !lifecycle
      ? undefined
      : (lifecycleSnapshot?.highWaterSeq ??
        scoped?.highWaterSeq[lifecycle.lifecycleId] ??
        legacySeq);
    if (snapshot) {
      // Tool payload events (up to 16 KB each) dominate a run's byte
      // size, and the history list opens details eagerly — so the REST
      // detail ships WITHOUT them unless the drill-in asks
      // (?include=payloads). A single expanded row needs only its own
      // input and output, even late in a run with many earlier tools.
      const events = snapshot.events.filter(
        (e) =>
          (e.eventType !== "tool_input" && e.eventType !== "tool_output") ||
          (includePayloads && (payloadSpanId === undefined || e.spanId === payloadSpanId)),
      );
      // Through the SAME wire mappers the live stream uses: a raw
      // SpanRow serializes null fields where the wire contract omits
      // them, which broke the client's `outcome === undefined`
      // liveness test on REST-loaded runs. The rollup rides along when
      // it exists (finished runs) so the detail view can show cost facts
      // without waiting for detail pruning to force the rollup-only path.
      const rootAttrs = snapshot.spans.find((span) => span.parentSpanId === null)?.attrs ?? {};
      const detail: ActivityRunDetail = {
        lifecycle,
        lifecycleSeq,
        runId,
        detailPruned: false,
        cacheDiagnostics: cacheDiagnostics(rootAttrs),
        hostContext: hostContext(rootAttrs),
        spans: snapshot.spans.map(toWireSpan),
        events: events.map(toWireEvent),
        highWaterSeq: snapshot.highWaterSeq,
        ...(row ? { rollup: { ...toWireRollup(rowToRunRollup(row)), lifecycle } } : {}),
      };
      return detail;
    }
    if (!row)
      return lifecycle ? { runId, detailPruned: false, lifecycle, lifecycleSeq } : undefined;
    const r = rowToRunRollup(row);
    const detail: ActivityRunDetail = {
      lifecycle,
      lifecycleSeq,
      runId,
      detailPruned: true,
      rollup: { ...toWireRollup(r), lifecycle },
    };
    return detail;
  }

  return new Hono<AppEnv>()
    .get("/activity/digest", async (c) => {
      try {
        const principal = c.get("principal");
        // The stored digest counts every run on the host: it is the host
        // owner's (#5933). The owner's authenticated fetch IS the app opening —
        // the marker the next digest window's framing leans on.
        const asked = hostOwnerOfRequest(c, hostOwner, deps.log);
        // Unproven either way: refused, not answered as a host with no digest (#5972).
        if (asked === "unreadable") return ownerRefusal(c);
        const owner = asked === "owner";
        if (owner) await writes.setSetting("activity.lastVisitAt", Date.now());
        // A client return is also a generation opportunity for this context's
        // Actions/FYI summary: one current catch-up, never a replay of slots.
        // `?client=` names this browser's own context; an invalid one is ignored.
        const clientId = noticeClientId(c.req.query("client"));
        return c.json({
          digest: owner ? latestActivityDigest(db) : null,
          dismissedAt: owner ? digestDismissedAt(db) : 0,
          ...(actionNotices && principal && clientId !== null
            ? { actions: await actionNotices.digest({ principalId: principal.id, clientId }) }
            : {}),
        });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Failed to load digest" }, 500);
      }
    })

    .post("/activity/digest/dismiss", async (c) => {
      try {
        const principal = c.get("principal");
        // Only the host's owner holds the stored digest, so only it dismisses it (#5933).
        // A rule that cannot be read refuses before anything is dismissed (#5972).
        const asked = hostOwnerOfRequest(c, hostOwner, deps.log);
        if (asked === "unreadable") return ownerRefusal(c);
        if (asked === "owner") await writes.dismissActivityDigest(Date.now());
        // The Actions contribution is per client context: dismissing here
        // never hides another browser's unseen summary.
        const clientId = noticeClientId(c.req.query("client"));
        const through = c.req.query("through");
        if (actionNotices && principal && clientId !== null) {
          await actionNotices.dismiss(
            { principalId: principal.id, clientId },
            through === undefined ? undefined : Number(through),
          );
        }
        return c.json({ ok: true });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Failed to dismiss" }, 500);
      }
    })

    .post("/activity/digest/generate", ownerOnly, async (c) => {
      // Manual trigger (the cron job calls generateActivityDigest directly
      // through the script; this exists for dev and for a pull-to-refresh).
      try {
        return c.json({ digest: await writes.generateActivityDigest(Date.now()) });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Failed to generate" }, 500);
      }
    })

    .get("/activity/inbox", ownerOnly, (c) => {
      // The inbox is the host's notification ledger: one acknowledgement per
      // intent, shared with push delivery. It is the host owner's (#5933).
      try {
        return c.json({ intents: notifier?.inbox() ?? [] });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Failed to list inbox" }, 500);
      }
    })

    .post("/activity/inbox/ack-all", ownerOnly, async (c) => {
      try {
        return c.json({ acknowledged: (await notifier?.acknowledgeAll()) ?? 0 });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Failed to acknowledge" }, 500);
      }
    })

    .post("/activity/inbox/:id/ack", ownerOnly, async (c) => {
      const id = Number(c.req.param("id"));
      if (!Number.isInteger(id) || id < 1) return c.json({ error: "Bad intent id" }, 400);
      // The version the card was read at (#5699): a job item raised again
      // since stays, and the client reads the inbox again.
      const raw = c.req.query("version");
      const version = raw === undefined ? undefined : Number(raw);
      if (version !== undefined && (!Number.isSafeInteger(version) || version < 0))
        return c.json({ error: "Bad intent version" }, 400);
      try {
        const ok = (await notifier?.acknowledge(id, version)) ?? false;
        if (ok) return c.json({ ok: true });
        return version === undefined
          ? c.json({ error: "Unknown intent" }, 404)
          : c.json({ error: "Unknown intent, or raised again since it was read" }, 409);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Failed to acknowledge" }, 500);
      }
    })
    .get("/activity/turn-timings/summary", ownerOnly, (c) => {
      // A host-wide aggregate like the stats: the host's owner's, by the same rule (#5945).
      const limit = Number(c.req.query("limit") ?? 100),
        since = Number(c.req.query("since") ?? 0);
      const before = Number(c.req.query("before") ?? Number.MAX_SAFE_INTEGER);
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        !Number.isFinite(since) ||
        !Number.isFinite(before) ||
        before <= since
      )
        return c.json(
          { error: "Expected a positive integer limit and a nonempty epoch-millisecond window" },
          400,
        );
      return c.json(
        turnTimingSummary(
          db,
          Math.min(limit, 200),
          since,
          before,
          c.req.query("origin"),
          c.req.query("outcome"),
        ),
      );
    })
    .get("/activity/runs", (c) => {
      try {
        const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
        const before = Number(c.req.query("before")) || Date.now() + 1;
        const origin = c.req.query("origin");
        const job = c.req.query("job");
        const session = c.req.query("session");
        const status = c.req.query("status");
        const compute = declaresCompute(c.req.query(ACTIVITY_COMPUTE_CAPABILITY));
        const viewer = viewerOf(db, c.get("principal"), hostOwner);
        // A summary's lifecycle is its turn's, shown only to whom that turn's
        // own principal allows, as the run read decides it (#5933): a run this
        // reader sees may carry another account's lifecycle.
        // A damaged one is reported and takes only itself from its summary.
        const lifecycleOf = (runId: string) => {
          if (!listedTo(viewer, store, `lifecycle:${runId}`, skipped)) return undefined;
          try {
            return store.lifecycle(runId) ?? undefined;
          } catch (error) {
            leaveOut(error, skipped, { "run.id": runId });
            return undefined;
          }
        };

        // Live first (open roots), then history from rollups. Rollups exist
        // for every finished run (terminal writes upsert them), so one table
        // serves the history list regardless of pruning state. Each takes only
        // the runs this reader sees, before its limit (#5933).
        const live: ActivityRunSummary[] = store
          .openRootSpans()
          .filter((s) => listedTo(viewer, store, s.runId, skipped))
          .filter((s) => !origin || s.origin === origin)
          .filter((s) => compute || s.origin !== "compute")
          .filter((s) => !job || s.jobName === job)
          .filter((s) => !session || s.sessionId === session)
          .map((s) => ({
            lifecycle: lifecycleOf(s.runId),
            runId: s.runId,
            origin: s.origin,
            name: s.name,
            sessionId: s.sessionId,
            jobName: s.jobName,
            principalId: s.principalId,
            principalLabel: null,
            principalKind: null,
            startedAt: s.startedAt,
            endedAt: null,
            outcome: null,
            running: true,
            durationMs: null,
            costUsd: s.usage.costUsd ?? null,
            // No rollup yet — effective cost is unknown until the run prices.
            effectiveCostUsd: null,
            failureReason: null,
            detailPruned: false,
          }));

        const rows = visibleRows(ROLLUP_ROW_PRINCIPAL, visiblePrincipals(viewer, store, "rollups"));
        const filters: string[] = ["started_at < ?", rows.sql];
        const params: unknown[] = [before, ...rows.params];
        if (origin) {
          filters.push("origin = ?");
          params.push(origin);
        }
        if (!compute) filters.push("origin != 'compute'");
        if (job) {
          filters.push("job_name = ?");
          params.push(job);
        }
        if (session) {
          filters.push("session_id = ?");
          params.push(session);
        }
        if (status) {
          filters.push("outcome = ?");
          params.push(status);
        }
        if (live.length > 0) {
          filters.push(`run_id NOT IN (${live.map(() => "?").join(", ")})`);
          params.push(...live.map((r) => r.runId));
        }
        const history: ActivityRunSummary[] = readablePage(
          db,
          runRollupRow,
          limit,
          skipped,
          (size, offset) =>
            db
              .query(
                `SELECT * FROM activity_run_rollups WHERE ${filters.join(" AND ")}
               ORDER BY started_at DESC, rowid LIMIT ? OFFSET ?`,
              )
              .all(...(params as never[]), size, offset),
        )
          .map(rowToRunRollup)
          // The wire mapping (explicit-null vs omit) lives in toWireRollup;
          // a summary adds only its identity and liveness fields on top.
          .map((r) => ({
            ...toWireRollup(r),
            lifecycle: lifecycleOf(r.runId),
            origin: r.origin,
            runId: r.runId,
            running: false,
            detailPruned: r.detailPruned,
          }));

        // Lifecycles are checked again, as a store that ignores `visible` returns them.
        const lifecycles = store
          .lifecycles(session, limit, visiblePrincipals(viewer, store, "lifecycles"))
          .filter((record) => listedTo(viewer, store, record.lifecycleId, skipped));
        if (c.req.query("include") === "spans") {
          const ids = history.filter((run) => !run.detailPruned).map((run) => run.runId);
          const { values, omitted } = readBatch(ids, (runId) => {
            if (!compute && runId.startsWith(COMPUTE_RUN_PREFIX)) return;
            try {
              return readDetail(runId, viewer, false);
            } catch {
              // A failed optional detail does not invalidate the summary.
              return;
            }
          });
          return c.json({ live, history, lifecycles, details: values, omittedRunIds: omitted });
        }
        return c.json({ live, history, lifecycles });
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : "Failed to list activity" },
          500,
        );
      }
    })

    .get("/activity/runs/:runId", (c) => {
      const runId = c.req.param("runId");
      if (
        runId.startsWith(COMPUTE_RUN_PREFIX) &&
        !declaresCompute(c.req.query(ACTIVITY_COMPUTE_CAPABILITY))
      )
        return c.json({ error: "Unknown run" }, 404);
      try {
        const detail = readDetail(
          runId,
          viewerOf(db, c.get("principal"), hostOwner),
          c.req.query("include") === "payloads",
          c.req.query("payloadSpanId"),
        );
        return detail ? c.json(detail) : c.json({ error: "Unknown run" }, 404);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Failed to load run" }, 500);
      }
    })

    .get("/activity/rollups", (c) => {
      try {
        // Whole days, clamped as on /activity/stats — junk and zero fall to
        // the default, and the floor keeps a negative from pointing the
        // window at the future.
        const raw = Math.trunc(Number(c.req.query("days")));
        const days = Math.min(Math.max(raw || 7, 1), 90);
        const since = Date.now() - days * 24 * 60 * 60 * 1000;
        // The day boundary is the USER'S day, not UTC's — cron runs in UTC
        // but nobody reviews spend in it. Configurable server-side.
        const timeZone = getSetting<string>(db, "activity.timezone", "UTC");
        const dayOf = makeDayFormatter(timeZone);
        // Every aggregate counts only the runs this reader sees (#5933).
        const viewer = viewerOf(db, c.get("principal"), hostOwner);
        const visible = visibleRows(
          ROLLUP_ROW_PRINCIPAL,
          visiblePrincipals(viewer, store, "rollups", since),
        );

        // Job/session aggregates group SQL-side; the per-day fold stays in
        // JS because only Intl knows the configured timezone's day boundary.
        // These rows are the ones the groups below sum, so checking them here
        // refuses a damaged figure for every aggregate.
        const rows = rollupDayRow.all(
          db
            .query(
              `SELECT started_at, outcome, duration_ms, cost_usd, effective_cost_usd,
                    input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                    job_name, session_id
             FROM activity_run_rollups WHERE started_at >= ? AND ${visible.sql}`,
            )
            .all(since, ...visible.params),
        );
        const byDay = new Map<string, ActivityAggregate>();
        for (const r of rows) {
          add(byDay, dayOf(r.started_at), r);
        }

        const rollups: ActivityRollups = {
          timeZone,
          days: [...byDay.entries()]
            .map(([key, a]) => ({ day: key, ...roundAggregateCosts(a) }))
            .sort((a, b) => (a.day < b.day ? 1 : -1)),
          jobs: groupedAggregates(db, since, "job_name", visible).map(({ key, ...a }) => ({
            jobName: key,
            ...roundAggregateCosts(a),
          })),
          sessions: groupedAggregates(db, since, "session_id", visible).map(({ key, ...a }) => ({
            sessionId: key,
            ...roundAggregateCosts(a),
          })),
        };
        return c.json(rollups);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Failed to aggregate" }, 500);
      }
    })

    .get("/activity/stats", ownerOnly, (c) => {
      // The runtime half of the stats page: lifetime session figures and a
      // windowed rollup summary, each labelled with what it covers. The
      // corpus half is /brain/stats; the PWA merges the two. Its lifetime
      // figures read the whole session catalog and its size the whole
      // database, neither of which names a run's principal: it is the host
      // owner's (#5933).
      try {
        // Whole days, clamped — junk and zero fall to the default, as on
        // /activity/rollups, and the floor keeps a negative from inverting
        // the window into the future.
        const raw = Math.trunc(Number(c.req.query("days")));
        const days = Math.min(
          Math.max(raw || RUNTIME_STATS_DEFAULT_DAYS, 1),
          RUNTIME_STATS_MAX_DAYS,
        );
        return c.json(computeRuntimeStats(db, { days }));
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : "Failed to compute stats" },
          500,
        );
      }
    });
}

/**
 * SQL-side aggregation per group key. The failure predicate mirrors the
 * SDK's `isFailureOutcome` — it cannot be shared into SQL, so keep the two
 * in sync.
 */
function groupedAggregates(
  db: Database,
  since: number,
  column: "job_name" | "session_id",
  visible: ReturnType<typeof visibleRows>,
): Array<ActivityAggregate & { key: string }> {
  // Compute uses job_name for the provider instance. Keep its spend in sessions and days.
  const scheduled = column === "job_name" ? "AND origin IS NOT 'compute'" : "";
  return db
    .query(
      `SELECT ${column} AS key,
              COUNT(*) AS runs,
              SUM(CASE WHEN outcome IN ('error', 'timeout', 'interrupted') THEN 1 ELSE 0 END) AS failures,
              SUM(COALESCE(cost_usd, 0)) AS costUsd,
              SUM(COALESCE(effective_cost_usd, 0)) AS effectiveCostUsd,
              SUM(CASE WHEN effective_cost_usd IS NULL THEN 1 ELSE 0 END) AS unpricedRuns,
              SUM(COALESCE(input_tokens, 0)) AS inputTokens,
              SUM(COALESCE(output_tokens, 0)) AS outputTokens,
              SUM(COALESCE(cache_read_tokens, 0)) AS cacheReadTokens,
              SUM(COALESCE(cache_creation_tokens, 0)) AS cacheCreationTokens,
              SUM(COALESCE(duration_ms, 0)) AS durationMs
       FROM activity_run_rollups
       WHERE started_at >= ? AND ${column} IS NOT NULL ${scheduled} AND ${visible.sql}
       GROUP BY ${column}`,
    )
    .all(since, ...visible.params) as Array<ActivityAggregate & { key: string }>;
}

/** The `activity_run_rollups` columns the per-day fold reads. */
type RollupDayRow = Pick<
  RunRollupDbRow,
  | "started_at"
  | "outcome"
  | "duration_ms"
  | "cost_usd"
  | "effective_cost_usd"
  | "input_tokens"
  | "output_tokens"
  | "cache_read_tokens"
  | "cache_creation_tokens"
  | "job_name"
  | "session_id"
>;
const rollupDayRow = rowShape<RollupDayRow>("run rollup", {
  started_at: number,
  outcome: spanOutcome,
  duration_ms: nullable(number),
  cost_usd: nullable(number),
  effective_cost_usd: nullable(number),
  input_tokens: nullable(number),
  output_tokens: nullable(number),
  cache_read_tokens: nullable(number),
  cache_creation_tokens: nullable(number),
  job_name: nullable(text),
  session_id: nullable(text),
});

function add(map: Map<string, ActivityAggregate>, key: string, r: RollupDayRow): void {
  const a =
    map.get(key) ??
    ({
      runs: 0,
      failures: 0,
      costUsd: 0,
      effectiveCostUsd: 0,
      unpricedRuns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      durationMs: 0,
    } satisfies ActivityAggregate);
  a.runs += 1;
  if (isFailureOutcome(r.outcome)) {
    a.failures += 1;
  }
  // Both cost sums are sum-of-KNOWNS (a missing value contributes nothing);
  // for effective cost the excluded rows are counted so no surface can pass
  // an unknown off as $0 (AE3).
  a.costUsd += r.cost_usd ?? 0;
  if (r.effective_cost_usd == null) {
    a.unpricedRuns = (a.unpricedRuns ?? 0) + 1;
  } else {
    a.effectiveCostUsd = (a.effectiveCostUsd ?? 0) + r.effective_cost_usd;
  }
  a.inputTokens += r.input_tokens ?? 0;
  a.outputTokens += r.output_tokens ?? 0;
  a.cacheReadTokens += r.cache_read_tokens ?? 0;
  a.cacheCreationTokens += r.cache_creation_tokens ?? 0;
  a.durationMs += r.duration_ms ?? 0;
  map.set(key, a);
}

/** YYYY-MM-DD in the given zone; a bad zone degrades loudly to UTC once. */
function makeDayFormatter(timeZone: string): (ms: number) => string {
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" });
  } catch {
    fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC", dateStyle: "short" });
  }
  return (ms) => fmt.format(new Date(ms));
}

/** Round completed response sums; stored costs and runtime stats stay raw. */
function roundAggregateCosts(a: ActivityAggregate): ActivityAggregate {
  return {
    ...a,
    costUsd: Math.round(a.costUsd * 10_000) / 10_000,
    effectiveCostUsd: Math.round((a.effectiveCostUsd ?? 0) * 10_000) / 10_000,
  };
}
