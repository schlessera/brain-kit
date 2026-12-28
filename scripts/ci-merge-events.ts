/** Measurement only. Hosted merge jobs print bounded events and never write metrics. */
import { join } from "node:path";
import type { TimingAPI } from "./ci-timings";
import type { WorkEvent } from "./ci-throughput";
import { seconds } from "./ci-timing-stats";

const MARKER = "BRAIN_MERGE_EVENT ";
const reasons = {
  requested: ["dispatch"],
  admitted: ["started"],
  confirmation: ["base-advanced", "head-changed", "other"],
  outcome: ["merged", "would-merge", "refused", "head-changed"],
} as const;
type Phase = keyof typeof reasons;
type Reason = (typeof reasons)[Phase][number];
type Candidate = { head: string; base: string };
export type MergeFields = {
  request: string;
  phase: Phase;
  reason: Reason;
  dryRun: boolean;
  head: string | null;
  base: string;
  candidateHead: string | null;
  candidateBase: string | null;
};
export interface MergeEvent extends WorkEvent {
  version: 2;
  kind: "merge";
  merge: MergeFields;
  pr: number;
}
const sha = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
const identity = (m: MergeFields) => `${m.request}-${m.phase}${m.head === null ? "-unknown" : ""}`;

/** Version 2 is the closed merge schema. No actor, host, free-form reason or log. */
export function validateMergeEvent(value: unknown): MergeEvent {
  const e = value as MergeEvent,
    m = e?.merge;
  if (
    !m ||
    e.version !== 2 ||
    e.kind !== "merge" ||
    !positive(e.pr) ||
    typeof e.repository !== "string" ||
    typeof e.at !== "string" ||
    typeof m.request !== "string" ||
    typeof m.phase !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/.test(e.repository) ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(e.at) ||
    !Number.isFinite(Date.parse(e.at)) ||
    !/^merge-[1-9]\d{0,15}-[1-9]\d{0,6}$/.test(m.request) ||
    !Object.hasOwn(reasons, m.phase) ||
    !(reasons[m.phase] as readonly string[]).includes(m.reason) ||
    typeof m.dryRun !== "boolean" ||
    (m.reason === "merged" && m.dryRun) ||
    (m.reason === "would-merge" && !m.dryRun) ||
    !sha(m.base) ||
    !(sha(m.head) || (m.phase === "requested" && m.head === null)) ||
    !(
      (sha(m.candidateHead) && sha(m.candidateBase)) ||
      (m.candidateHead === null && m.candidateBase === null)
    ) ||
    Object.keys(m).length !== 8 ||
    Object.keys(e).length !== 7 ||
    e.id !== identity(m)
  )
    throw new Error("Invalid merge event");
  return e;
}

function event(repository: string, pr: number, at: string, merge: MergeFields): MergeEvent {
  return validateMergeEvent({
    version: 2,
    id: identity(merge),
    repository,
    kind: "merge",
    at,
    pr,
    merge,
  });
}

export function mergeRecorder(io: {
  env: Record<string, string | undefined>;
  out(line: string): void;
  now(): number;
}) {
  const env = io.env;
  let candidate: Candidate | undefined;
  let moved = false;
  function emit(phase: Phase, reason: Reason) {
    if (!env.GITHUB_RUN_ID) return;
    try {
      const row = event(env.GITHUB_REPOSITORY!, Number(env.PR), new Date(io.now()).toISOString(), {
        request: `merge-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`,
        phase,
        reason,
        dryRun: env.DRY_RUN === "true",
        head: env.HEAD_SHA!,
        base: env.GITHUB_SHA!,
        candidateHead: candidate?.head ?? null,
        candidateBase: candidate?.base ?? null,
      });
      io.out(MARKER + JSON.stringify(row));
    } catch {
      /* An unavailable observation must never change a merge decision. */
    }
  }
  return {
    admitted: () => emit("admitted", "started"),
    candidate: (c: Candidate) => {
      candidate = c;
    },
    moved: () => {
      moved = true;
    },
    confirmation: (reason: "base-advanced" | "head-changed" | "other") =>
      emit("confirmation", reason),
    finish: (code: number) =>
      emit(
        "outcome",
        code === 0
          ? env.DRY_RUN === "true"
            ? "would-merge"
            : "merged"
          : moved
            ? "head-changed"
            : "refused",
      ),
  };
}

/** Keep the request even if no job ever ran. Dispatch creation is available
 * only for the first attempt. A rerun has its own identity, no invented start. */
export async function collectMergeEvents(
  api: TimingAPI,
  repository: string,
  dir: string,
  since: string,
  until: string,
) {
  const problems: string[] = [];
  const listing = await api.json(
    `actions/workflows/merge.yml/runs?event=workflow_dispatch&per_page=100&created=${encodeURIComponent(since + ".." + until)}`,
  );
  if (!Number.isSafeInteger(listing.total_count) || !Array.isArray(listing.workflow_runs))
    throw new Error("Invalid merge inventory");
  if (listing.total_count !== listing.workflow_runs.length)
    problems.push("partial merge inventory");
  let remaining = 12;
  for (const run of listing.workflow_runs.slice(0, 100)) {
    const title = /^(Dry-run merge|Merge) of PR ([1-9]\d{0,9})$/.exec(run.display_title);
    if (
      !title ||
      !positive(run.id) ||
      !positive(run.run_attempt) ||
      !sha(run.head_sha) ||
      !Number.isFinite(Date.parse(run.created_at)) ||
      run.path !== ".github/workflows/merge.yml" ||
      run.event !== "workflow_dispatch"
    ) {
      problems.push("unrecognized merge dispatch");
      continue;
    }
    const pr = Number(title[2]),
      dryRun = title[1] === "Dry-run merge";
    if (run.run_attempt > 10) problems.push(`merge ${run.id} attempt limit`);
    for (let attempt = 1; attempt <= Math.min(run.run_attempt, 10); attempt++) {
      const request = `merge-${run.id}-${attempt}`;
      const file = (id: string) => join(dir, `event-${id}.json`);
      if (await Bun.file(file(request + "-outcome")).exists()) continue;
      const observed: MergeEvent[] = [];
      // A branch dry run can run arbitrary branch code. Its metadata is useful,
      // but its log cannot attest to the default branch's merge implementation.
      if (run.head_branch === "main" && (attempt < run.run_attempt || run.status === "completed")) {
        try {
          if (remaining-- <= 0) throw new Error("limit");
          const jobs = await api.json(
            `actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`,
          );
          const job = jobs.jobs.find(
            (j: any) => j.name === "merge" && j.run_id === run.id && j.run_attempt === attempt,
          );
          if (!positive(job?.id)) throw new Error("no merge job");
          const log = await api.log(job.id);
          for (const line of log.split(/\r?\n/)) {
            const match = /^(?:\S+Z )?BRAIN_MERGE_EVENT (\{.*\})$/.exec(line);
            if (!match) continue;
            const e = validateMergeEvent(JSON.parse(match[1]!));
            if (
              e.repository !== repository ||
              e.pr !== pr ||
              e.merge.request !== request ||
              e.merge.dryRun !== dryRun ||
              e.merge.base !== run.head_sha ||
              e.merge.phase === "requested" ||
              observed.some((o) => o.merge.head !== e.merge.head || o.id === e.id)
            )
              throw new Error("contradictory observation");
            observed.push(e);
          }
          if (!observed.length) throw new Error("no observation");
        } catch {
          observed.length = 0;
          problems.push(`${request} evidence unavailable`);
        }
      }
      if (attempt === 1)
        observed.unshift(
          event(repository, pr, run.created_at, {
            request,
            phase: "requested",
            reason: "dispatch",
            dryRun,
            head: observed[0]?.merge.head ?? null,
            base: run.head_sha,
            candidateHead: null,
            candidateBase: null,
          }),
        );
      for (const row of observed) await Bun.write(file(row.id), JSON.stringify(row));
    }
  }
  return problems;
}

export function mergeDemand(events: WorkEvent[], since: number, until: number) {
  const groups = new Map<string, MergeEvent[]>();
  for (const e of events)
    if (e.kind === "merge") {
      const row = validateMergeEvent(e),
        key = row.merge.request;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(row);
    }
  const rows = [];
  for (const [request, items] of groups) {
    const find = (phase: Phase) =>
      items.find((e) => e.merge.phase === phase && e.merge.head !== null) ??
      items.find((e) => e.merge.phase === phase);
    const requested = find("requested"),
      admitted = find("admitted"),
      confirmation = find("confirmation"),
      outcome = find("outcome");
    const first = requested ?? admitted ?? confirmation ?? outcome!;
    const at = Date.parse(first.at);
    if (at < since || at >= until) continue;
    const head = items.find((e) => e.merge.head !== null)?.merge.head ?? null;
    const conflict = items.some(
      (e) =>
        e.pr !== first.pr ||
        e.merge.dryRun !== first.merge.dryRun ||
        e.merge.base !== first.merge.base ||
        (e.merge.head !== null && e.merge.head !== head),
    );
    rows.push({
      request,
      pr: first.pr,
      dryRun: first.merge.dryRun,
      head: conflict ? null : head,
      base: first.merge.base,
      requestedAt: requested?.at ?? null,
      admittedAt: conflict ? null : (admitted?.at ?? null),
      waitSeconds:
        !first.merge.dryRun && !conflict && requested && admitted
          ? seconds(requested.at, admitted.at)
          : null,
      confirmation: conflict ? null : (confirmation?.merge.reason ?? null),
      outcome: conflict ? "unknown" : (outcome?.merge.reason ?? "unknown"),
      finishedAt: conflict ? null : (outcome?.at ?? null),
    });
  }
  return rows.length ? rows.sort((a, b) => a.request.localeCompare(b.request)) : null;
}
