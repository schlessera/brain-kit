/**
 * The agent-facing read over backend activity, shaped for model consumption
 * and served through the backend
 * bridge's `queryActivity` seam (the MCP tool calls it).
 *
 * Read-only by construction: nothing here writes. Free-text fields that
 * originated outside the primary agent's own context (failure reasons /
 * stderr tails, subagent transcript excerpts) are DATA, not instructions —
 * the tool layer labels them as such before they reach a model.
 * Host lifecycle envelopes are UI diagnostics and never enter this result.
 *
 * Every scope reads only what its reader may read (#5942), by the rule the
 * Activity stream and REST reads follow (#5933, `activityViewer`,
 * `packages/ui-server/src/activity/audience.ts`): a run reaches its account,
 * and host material (a run no record attributes to a principal, or a system
 * principal's) and the host-wide aggregates reach the host's owner only. Lists
 * choose their rows before their limit. Whatever a reader may not read is
 * answered as if it were never recorded.
 */
import type { Database } from "bun:sqlite";
import type { Logger } from "@opentelemetry/api-logs";
import type { ActivityQuery, ActivityQueryResult } from "@schlessera/brain-ui-sdk/server";

import { isUsablePrincipal, resolvePrincipal, type Principal } from "../db/principals.js";
import {
  queryRoadblockReport,
  roadblockEpisodesVisibleTo,
} from "../governance/roadblock-report.js";
import {
  answeredTo,
  listedTo,
  visiblePrincipals,
  visibleRows,
  type ActivityViewer,
  type RunPrincipal,
} from "./audience.js";
import { latestActivityDigest } from "./digest.js";
import { isHostMaintenanceReceipt } from "./host-receipt-spans.js";
import type { ActivityNotifier } from "./notify.js";
import {
  ROLLUP_ROW_PRINCIPAL,
  rowToRunRollup,
  summarizeRollups,
  type AwaitableActivityStore,
  type SpanRow,
} from "./store.js";
import { runRollupRow } from "./rollup-helpers.js";
import { readablePage, skippedRows } from "../db/skipped-rows.js";

/**
 * The turn that calls `query_activity` (#5942): the principal that started
 * it, and the reader a principal is on the host, the one the Activity stream
 * reads through (`hostActivityViewer`, `packages/ui-server/src/ws/activity-viewer.ts`).
 */
export interface ActivityQueryCaller {
  readonly principalId: string;
  viewer(principal: Principal): ActivityViewer;
}

/**
 * The reader a turn's `query_activity` reads through (#5942): the caller's
 * reader for its principal's current row. A principal the host does not know,
 * one revoked or expired, or a row that cannot be read reads nothing, so every
 * scope answers as it does when nothing is recorded.
 */
export function callerActivityViewer(
  db: Database,
  caller: ActivityQueryCaller,
  now = Date.now(),
): ActivityViewer {
  try {
    const principal = resolvePrincipal(db, caller.principalId);
    if (principal && isUsablePrincipal(principal, now)) return caller.viewer(principal);
  } catch {
    // An unreadable row proves no principal: the caller reads nothing.
  }
  return { principalId: caller.principalId, sees: () => false };
}

/** A run nobody started: whoever sees it is the host's owner (#5933). */
const HOST_MATERIAL: RunPrincipal = { principalId: null, kind: null };

/**
 * `log`: the host log, where a roadblock episode whose run cannot be placed or admitted is recorded once per call
 * (`roadblockEpisodesVisibleTo`, #5946).
 */
export function runActivityQuery(
  db: Database,
  store: AwaitableActivityStore,
  query: ActivityQuery,
  viewer: ActivityViewer,
  notifier?: ActivityNotifier,
  log?: Logger,
): ActivityQueryResult {
  const limit = Math.min(Math.max(query.limit ?? 20, 1), 100);
  const hoursBack = Math.min(Math.max(query.hoursBack ?? 24, 1), 24 * 90);
  const since = Date.now() - hoursBack * 60 * 60 * 1000;
  const skipped = skippedRows(log);
  const running = () =>
    store
      .openRootSpans()
      .filter((span) => listedTo(viewer, store, span.runId, skipped))
      .map(liveSummary);

  switch (query.scope) {
    case "roadblocks":
      // Each episode is its turn's run's; one no turn names is host material.
      return queryRoadblockReport(
        db,
        query,
        Date.now(),
        roadblockEpisodesVisibleTo(viewer, store, log),
      );
    case "running": {
      return {
        running: running(),
      };
    }

    case "recent": {
      // Chosen before the limit, so another account's runs never crowd the
      // reader's out; each row by its own records, as the REST history list.
      const visible = visibleRows(
        ROLLUP_ROW_PRINCIPAL,
        visiblePrincipals(viewer, store, "rollups"),
      );
      const rows = readablePage(db, runRollupRow, limit, skipped, (size, offset) =>
        db
          .query(
            `SELECT * FROM activity_run_rollups WHERE started_at >= ? AND ${visible.sql}
             ORDER BY started_at DESC, rowid LIMIT ? OFFSET ?`,
          )
          .all(since, ...visible.params, size, offset),
      ).map(rowToRunRollup);
      return {
        windowHours: hoursBack,
        running: running(),
        finished: rows.map((r) => ({
          runId: r.runId,
          origin: r.origin,
          name: r.name,
          jobName: r.jobName,
          sessionId: r.sessionId,
          principalId: r.principalId,
          principalLabel: r.principalLabel,
          principalKind: r.principalKind,
          startedAt: iso(r.startedAt),
          outcome: r.outcome,
          durationMs: r.durationMs,
          costUsd: r.costUsd,
          // Explicit nulls, never omitted: the model must be able to tell
          // "unknown" (null) from "genuinely free" ($0) — AE3.
          effectiveCostUsd: r.effectiveCostUsd,
          billingMode: r.billingMode,
          pricingEstimate: r.pricingEstimate,
          failureReason: r.failureReason,
        })),
      };
    }

    case "run": {
      if (!query.runId) return { error: "scope 'run' needs runId" };
      // A run this reader may not read is answered as one nobody recorded. Its
      // rows are its root's principal's, its lifecycle its turn's (#5933).
      const unknown = { error: `unknown run ${query.runId}` };
      const shown = (runId: string) => answeredTo(viewer, store, runId, skipped, log);
      const runShown = shown(query.runId);
      const lifecycleShown = shown(`lifecycle:${query.runId}`);
      if (!runShown && !lifecycleShown) return unknown;
      const lifecycle = lifecycleShown ? (store.lifecycle(query.runId) ?? undefined) : undefined;
      const snapshot = runShown ? store.snapshotRun(query.runId) : null;
      // Host receipt spans are owner diagnostics, never model context. A run
      // recorded only by them is one this reader has no run for (#4350).
      const spans = snapshot?.spans.filter((span) => !isHostMaintenanceReceipt(span)) ?? [];
      if (spans.length) {
        // The cost facts live on the rollup, not the spans — attach them here
        // the same way the REST detail route does, so the agent sees the
        // frozen triple for a finished run without waiting for detail
        // pruning. Explicit nulls (AE3): a still-running run has no rollup
        // yet, and unknown must never read as $0.
        const rollupRow = runRollupRow.maybe(
          db.query("SELECT * FROM activity_run_rollups WHERE run_id = ?").get(query.runId),
        );
        const liveRollup = rollupRow ? rowToRunRollup(rollupRow) : null;
        return {
          runId: query.runId,
          costUsd: liveRollup?.costUsd ?? null,
          effectiveCostUsd: liveRollup?.effectiveCostUsd ?? null,
          billingMode: liveRollup?.billingMode ?? null,
          pricingEstimate: liveRollup?.pricingEstimate ?? null,
          failureReason: liveRollup?.failureReason ?? null,
          spans: spans.map((s) => ({
            spanId: s.spanId,
            parent: s.parentSpanId,
            name: s.name,
            kind: s.kind,
            principalId: s.principalId,
            startedAt: iso(s.startedAt),
            endedAt: s.endedAt ? iso(s.endedAt) : null,
            outcome: s.outcome,
            reason: s.outcomeReason,
            costUsd: s.usage.costUsd,
            tokens:
              s.usage.inputTokens !== undefined || s.usage.outputTokens !== undefined
                ? { in: s.usage.inputTokens, out: s.usage.outputTokens }
                : undefined,
          })),
        };
      }
      const row = runShown
        ? runRollupRow.maybe(
            db.query("SELECT * FROM activity_run_rollups WHERE run_id = ?").get(query.runId),
          )
        : null;
      if (!row) return lifecycle ? { runId: query.runId } : unknown;
      const rollup = rowToRunRollup(row);
      return {
        runId: query.runId,
        detailPruned: true,
        rollup: {
          name: rollup.name,
          jobName: rollup.jobName,
          principalId: rollup.principalId,
          principalLabel: rollup.principalLabel,
          principalKind: rollup.principalKind,
          outcome: rollup.outcome,
          startedAt: iso(rollup.startedAt),
          durationMs: rollup.durationMs,
          costUsd: rollup.costUsd,
          effectiveCostUsd: rollup.effectiveCostUsd,
          billingMode: rollup.billingMode,
          pricingEstimate: rollup.pricingEstimate,
          failureReason: rollup.failureReason,
        },
      };
    }

    case "rollups": {
      // The sums count only the runs this reader may read; the stored digest
      // counts every run on the host, so its time is the host owner's (#5933).
      const visible = visibleRows(
        ROLLUP_ROW_PRINCIPAL,
        visiblePrincipals(viewer, store, "rollups", since),
      );
      const rows = runRollupRow
        .all(
          db
            .query(`SELECT * FROM activity_run_rollups WHERE started_at >= ? AND ${visible.sql}`)
            .all(since, ...visible.params),
        )
        .map(rowToRunRollup);
      const digest = viewer.sees(HOST_MATERIAL) ? latestActivityDigest(db) : null;
      const summary = summarizeRollups(rows);
      return {
        windowHours: hoursBack,
        runs: summary.runs,
        failures: summary.failures,
        // Both sums are sum-of-KNOWNS; the runs excluded from the effective
        // sum ride along as unpricedRuns so unknown never reads as $0 (AE3).
        costUsd: round(summary.costUsd),
        effectiveCostUsd: round(summary.effectiveCostUsd),
        unpricedRuns: summary.unpricedRuns,
        inputTokens: summary.inputTokens,
        outputTokens: summary.outputTokens,
        ...(digest ? { lastDigestAt: iso(digest.generatedAt) } : {}),
      };
    }

    case "inbox": {
      // The unacknowledged notification inbox — the same list the UI shows.
      if (!notifier) return { error: "inbox unavailable" };
      // Its intents name no principal and are acknowledged once for every
      // reader: the host owner's alone (#5933). Anyone else reads it empty.
      if (!viewer.sees(HOST_MATERIAL)) return { intents: [] };
      return {
        intents: notifier.inbox(limit).map((i) => ({
          kind: i.kind,
          title: i.title,
          status: i.status,
          createdAt: iso(i.createdAt),
          runId: i.runId,
        })),
      };
    }

    default:
      return { error: `unknown scope` };
  }
}

function liveSummary(span: SpanRow) {
  return {
    runId: span.runId,
    origin: span.origin,
    name: span.name,
    jobName: span.jobName,
    sessionId: span.sessionId,
    principalId: span.principalId,
    startedAt: iso(span.startedAt),
    elapsedMs: Date.now() - span.startedAt,
  };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}
