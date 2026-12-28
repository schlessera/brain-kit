import { EmptyState, IconButton } from "@schlessera/brain-ui-kit";
import type { ActivitySpanOrigin } from "@schlessera/brain-ui-sdk/protocol";

import { ArrowLeft } from "../icons.js";

/**
 * A missed scheduled job (#5714) has an inbox item but no run of its own: the
 * item is tagged `missed:<job>` and carries that tag as its run id, in the
 * push link too. Opening it opens the job's latest run instead (#6408).
 */

/** The job that a `missed:<job>` tag or run id names; null for any other. */
export function missedJob(id: string): string | null {
  return /^missed:(.+)$/.exec(id)?.[1] ?? null;
}

/**
 * The search for a missed job's latest run, held while the detail has no run
 * to show: `loading` until the page's run list has settled, `asking` while the
 * host is asked for the job, then what came of it. Finding a run opens it and
 * ends the search.
 */
export interface MissedLookup {
  job: string;
  step: "loading" | "asking" | "none" | "failed";
}

/** The job's newest scheduled run. A job name can also appear on runs of another origin. */
export function newestCronRun<
  R extends { origin: ActivitySpanOrigin; jobName?: string | null; startedAt: number },
>(job: string, runs: readonly R[]): R | undefined {
  let newest: R | undefined;
  for (const run of runs) {
    if (run.origin !== "cron" || run.jobName !== job) continue;
    if (!newest || run.startedAt > newest.startedAt) newest = run;
  }
  return newest;
}

/**
 * The detail of a missed job with no run to show (yet). `none` also covers a
 * job whose runs are no longer kept or not visible to this reader, so it never
 * says that the job has not run. A request that failed is not `none`.
 */
export function MissedRunPane({ lookup, onBack }: { lookup: MissedLookup; onBack: () => void }) {
  const { job, step } = lookup;
  return (
    <div className="flex h-full flex-col overflow-y-auto">
      <div className="flex items-center gap-2 border-b border-border-subtle px-4 py-3">
        <span className="laptop:hidden">
          <IconButton size="sm" name="Back" glyph={<ArrowLeft />} onClick={onBack} />
        </span>
        <h1
          className="min-w-0 flex-1 truncate text-sm font-medium outline-none"
          tabIndex={-1}
          data-destination-heading=""
        >
          {job}
        </h1>
      </div>
      <div role="status" className="flex flex-1 items-center justify-center break-words p-4">
        {step === "none" ? (
          <EmptyState
            variant="quiet"
            title="No run to show"
            body={`Activity has no run of ${job} to show.`}
            meta=""
            minHeight={0}
          />
        ) : step === "failed" ? (
          <EmptyState
            variant="quiet"
            icon="failed"
            tone="red"
            title="Run could not be checked"
            body={`The request for the latest run of ${job} failed. There may still be one.`}
            meta=""
            minHeight={0}
          />
        ) : (
          <p className="text-xs text-muted-foreground">Looking for the latest run of {job}…</p>
        )}
      </div>
    </div>
  );
}
