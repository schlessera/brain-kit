import { memo, useCallback, useMemo } from "react";
import { turnTimingText } from "./turn-timing.js";
import {
  isFailureOutcome,
  type ActivitySpan,
  type ActivityTurnLifecycle,
} from "@schlessera/brain-ui-sdk/protocol";

import type { ActivityRunSummary } from "../../lib/api-client.js";
import { useNow } from "../../hooks/use-now.js";
import { useActivityStore } from "../../stores/activity-store.js";
import { formatRelativeTime } from "../../lib/format-time.js";
import { formatDuration } from "../../lib/duration.js";
import { HistoryRow, LiveRunCard, toolState } from "./activity-views.js";
import { runCostText, spanToolLabel } from "./span-bits.js";
import { ReportButton, reportButtonName } from "./activity-report-button.js";

/**
 * The containers (S7) for the Activity index's rows: `LiveRow` subscribes to
 * a running run's child spans and renders a `LiveRunCard`; `RunRow` is a
 * recorded run rendered as a `HistoryRow`. The views are in
 * `activity-views.tsx`.
 */
export const LiveRow = memo(function LiveRow({
  span,
  selected,
  onOpen,
}: {
  span: ActivitySpan;
  selected?: boolean;
  onOpen: (row: { runId: string; origin: string; sessionId?: string | null }) => void;
}) {
  const runSpans = useActivityStore((s) => s.spans[span.runId]);
  const children = useMemo(() => {
    if (!runSpans) return [];
    const list: ActivitySpan[] = [];
    for (const key in runSpans) {
      const x = runSpans[key];
      if (x && x.parentSpanId) list.push(x);
    }
    return list;
  }, [runSpans]);
  const lifecycle = useActivityStore((s) => s.lifecycles[span.runId]);
  const now = useNow();
  const current = useMemo(() => {
    for (let i = children.length - 1; i >= 0; i--) {
      if (children[i]!.outcome === undefined) return children[i];
    }
    return undefined;
  }, [children]);
  const tools = useMemo(
    () => children.map((c) => ({ label: spanToolLabel(c), state: toolState(c.outcome) })),
    [children],
  );
  return (
    <div>
      <LiveRunCard
        name={span.jobName ?? span.name}
        // A span-only run (plain cron job) has no current step — name+elapsed
        // is its whole live story.
        current={current ? spanToolLabel(current) : null}
        elapsed={`Backend: ${formatDuration(now - span.startedAt)}`}
        tools={tools}
        selected={selected}
        onOpen={() => onOpen({ runId: span.runId, origin: span.origin, sessionId: span.sessionId })}
      />
      <p className="px-3 pb-2 text-xs text-muted-foreground">{turnTimingText(lifecycle)}</p>
    </div>
  );
});

interface RunRowProps {
  run: ActivityRunSummary;
  /** The run the detail shows (D52 N3). */
  selected?: boolean;
  onOpen: (row: ActivityRunSummary) => void;
  /** Send bug report, offered only for a failed run (#598). */
  onReport?: (row: ActivityRunSummary) => void;
  /**
   * Optional hoisted lifecycle from `ActivityPage` (`null` means hoisted and
   * absent; `undefined` falls back to subscribing to `useActivityStore`).
   */
  lifecycle?: ActivityTurnLifecycle | null;
}

const RunRowContent = memo(function RunRowContent({
  run,
  selected,
  onOpen,
  onReport,
  lifecycle,
}: Omit<RunRowProps, "lifecycle"> & { lifecycle: ActivityTurnLifecycle | undefined }) {
  const handleOpen = useCallback(() => onOpen(run), [onOpen, run]);
  const handleReport = useCallback(() => onReport?.(run), [onReport, run]);
  // Effective cost only — list price lives on the Spend card and the detail
  // view. "—" is unknown, never $0.00 (AE3); a pre-pricing server that never
  // sent the field keeps the original list-cost span instead (see runCostText).
  const cost = runCostText(run);
  const when = formatRelativeTime(run.startedAt);
  const meta = [
    cost,
    run.durationMs !== null ? `Backend: ${formatDuration(run.durationMs)}` : null,
    when,
  ]
    .filter((s): s is string => Boolean(s))
    .join(" · ");
  const name = run.jobName ?? run.name;
  const row = (
    <div>
      <HistoryRow
        name={name}
        cron={run.origin === "cron"}
        outcome={run.outcome}
        meta={meta}
        selected={selected}
        onOpen={handleOpen}
      />
      <p className="px-3 pb-2 text-xs text-muted-foreground">{turnTimingText(lifecycle)}</p>
    </div>
  );
  if (!onReport || !isFailureOutcome(run.outcome)) return row;
  // Siblings, never nested: the row keeps its own navigation and target.
  return (
    <div className="flex items-stretch gap-2" data-failed-run={run.runId}>
      <div className="min-w-0 flex-1">{row}</div>
      <ReportButton
        runId={run.runId}
        placement="row"
        name={reportButtonName(name, run.outcome!, when)}
        onClick={handleReport}
      />
    </div>
  );
});

const SubscribedRunRow = memo(function SubscribedRunRow(props: Omit<RunRowProps, "lifecycle">) {
  const storeLifecycle = useActivityStore((s) => s.lifecycles[props.run.runId]);
  return <RunRowContent {...props} lifecycle={storeLifecycle ?? props.run.lifecycle} />;
});

export const RunRow = memo(function RunRow({ lifecycle, ...rest }: RunRowProps) {
  if (lifecycle !== undefined) {
    return <RunRowContent {...rest} lifecycle={lifecycle ?? rest.run.lifecycle} />;
  }
  return <SubscribedRunRow {...rest} />;
});
