import type { WorkerLimitHit, WorkerLimitReport } from "@schlessera/brain-host-runtime";

/** Several workers' reports as one: each limit once, its events summed. */
export function mergeLimitReports(reports: readonly WorkerLimitReport[]): WorkerLimitReport {
  const byLimit = new Map<string, WorkerLimitHit>();
  for (const hit of reports.flatMap((report) => report.hits)) {
    const key = `${hit.source}:${hit.limit}`;
    const seen = byLimit.get(key);
    byLimit.set(
      key,
      seen
        ? {
            ...seen,
            events: seen.events === null || hit.events === null ? null : seen.events + hit.events,
          }
        : { ...hit },
    );
  }
  return { hits: [...byLimit.values()], fatal: reports.some((report) => report.fatal) };
}
