/** Measurement only. Hosted merge jobs print bounded events and never write metrics. */
import { join } from "node:path";
import type { TimingAPI, TimingSnapshot } from "./ci-timings";
import type { WorkEvent } from "./ci-throughput";
import { seconds } from "./ci-timing-stats";

const MARKER = "BRAIN_MERGE_EVENT ";
const reasons = {
  requested: ["dispatch"],
  inventory: ["rerun"],
  unadmitted: ["never-started"],
  admitted: ["started"],
  confirmation: ["base-advanced", "head-changed", "other", "unknown"],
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
/** The workflow step that runs `scripts/merge/land.ts` and prints the markers. */
const GATE_STEP = "Evaluate every merge gate, then squash-merge the exact head";
const sha = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{40}$/.test(s);
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
const identity = (m: MergeFields) => `${m.request}-${m.phase}${m.head === null ? "-unknown" : ""}`;

/** Version 2 is the closed merge schema. No actor, host, free-form reason or log.
 * Returns a fresh row in one property order, so equal events compare equal. */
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
    !(
      sha(m.head) ||
      (["requested", "inventory", "unadmitted"].includes(m.phase) && m.head === null)
    ) ||
    (m.phase === "unadmitted" && (m.head !== null || m.candidateHead !== null)) ||
    (m.phase === "requested" && !m.request.endsWith("-1")) ||
    (m.phase === "inventory" &&
      (m.request.endsWith("-1") || m.head !== null || m.candidateHead !== null)) ||
    !(
      (sha(m.candidateHead) && sha(m.candidateBase)) ||
      (m.candidateHead === null && m.candidateBase === null)
    ) ||
    Object.keys(m).length !== 8 ||
    Object.keys(e).length !== 7 ||
    e.id !== identity(m)
  )
    throw new Error("Invalid merge event");
  return {
    version: 2,
    id: e.id,
    repository: e.repository,
    kind: "merge",
    at: e.at,
    pr: e.pr,
    merge: {
      request: m.request,
      phase: m.phase,
      reason: m.reason,
      dryRun: m.dryRun,
      head: m.head,
      base: m.base,
      candidateHead: m.candidateHead,
      candidateBase: m.candidateBase,
    },
  };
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
  let moved = false,
    confirmed = false;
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
    // One attempt has one confirmation identity. A PR that someone returned to
    // draft can need a second ready request, which keeps the first reason.
    confirmation: (reason: (typeof reasons.confirmation)[number]) => {
      if (!confirmed) emit("confirmation", reason);
      confirmed = true;
    },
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

/** GitHub's own inventory proves that a finished attempt never reached the gate:
 * it created no job, or its job ended with the gate step skipped. A missing
 * marker, an unverified inventory or any other step state proves nothing. */
function neverAdmitted(run: any, attempt: number, inventory: any) {
  if (inventory.total_count === 0 && inventory.jobs.length === 0)
    return (
      attempt < run.run_attempt ||
      ["cancelled", "failure", "startup_failure"].includes(run.conclusion)
    );
  const jobs = inventory.jobs.filter(
    (j: any) => j.name === "merge" && j.run_id === run.id && j.run_attempt === attempt,
  );
  const steps = jobs[0]?.steps?.filter((s: any) => s.name === GATE_STEP) ?? [];
  return (
    jobs.length === 1 &&
    jobs[0].status === "completed" &&
    ["cancelled", "failure"].includes(jobs[0].conclusion) &&
    steps.length === 1 &&
    steps[0].conclusion === "skipped"
  );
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
      if (
        (await Bun.file(file(request + "-outcome")).exists()) ||
        (await Bun.file(file(request + "-unadmitted-unknown")).exists())
      )
        continue;
      const observed: MergeEvent[] = [];
      // A branch dry run can run arbitrary branch code. Its metadata is useful,
      // but its log cannot attest to the default branch's merge implementation.
      if (run.head_branch === "main" && (attempt < run.run_attempt || run.status === "completed")) {
        try {
          if (remaining-- <= 0) throw new Error("limit");
          const jobs = await api.json(
            `actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`,
          );
          const never = neverAdmitted(run, attempt, jobs);
          const job = jobs.jobs.find(
            (j: any) => j.name === "merge" && j.run_id === run.id && j.run_attempt === attempt,
          );
          if (!never && !positive(job?.id)) throw new Error("no merge job");
          const log = never ? "" : await api.log(job.id);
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
              e.merge.phase === "inventory" ||
              e.merge.phase === "unadmitted" ||
              observed.some((o) => o.merge.head !== e.merge.head || o.id === e.id)
            )
              throw new Error("contradictory observation");
            observed.push(e);
          }
          // Anchored at workflow creation, like a rerun. Nothing dates the end.
          if (never)
            observed.push(
              event(repository, pr, run.created_at, {
                request,
                phase: "unadmitted",
                reason: "never-started",
                dryRun,
                head: null,
                base: run.head_sha,
                candidateHead: null,
                candidateBase: null,
              }),
            );
          if (!observed.length) throw new Error("no observation");
        } catch {
          observed.length = 0;
          problems.push(`${request} evidence unavailable`);
        }
      }
      // Workflow creation is stable across retries. For a rerun this anchors
      // inventory only, never the missing time of the rerun request.
      observed.unshift(
        event(repository, pr, run.created_at, {
          request,
          phase: attempt === 1 ? "requested" : "inventory",
          reason: attempt === 1 ? "dispatch" : "rerun",
          dryRun,
          head: attempt === 1 ? (observed[0]?.merge.head ?? null) : null,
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

/** Read the latest observed confirmation before admission from the same
 * normalized jobs the hourly collector already retains. A push runs feedback
 * with candidate validation skipped. It cannot replace an older confirmation.
 * Never use branch-name attribution, a later ready run or an ambiguous step. */
function priorConfirmation(snapshots: TimingSnapshot[], admitted: MergeEvent) {
  const cutoff = Date.parse(admitted.at);
  const candidates = snapshots
    .filter(
      ({ repository, run }) =>
        repository === admitted.repository &&
        run.path === ".github/workflows/ci.yml" &&
        run.event === "pull_request" &&
        run.prs.includes(admitted.pr) &&
        Date.parse(run.createdAt) < cutoff,
    )
    .sort((a, b) => b.run.id - a.run.id || b.run.attempt - a.run.attempt);
  for (const { run, jobs, problems, candidate, context, evidenceProblem } of candidates) {
    if (
      run.headRepository !== admitted.repository ||
      run.prs.length !== 1 ||
      run.attribution !== "run payload" ||
      !sha(run.head) ||
      (context && context.head !== run.head) ||
      problems.length ||
      evidenceProblem
    )
      return null;
    const metadata = jobs.filter((j) => j.name === "changeset");
    const job = metadata[0];
    if (
      !job ||
      metadata.length !== 1 ||
      job.execution !== "observed" ||
      !Array.isArray(job.steps) ||
      !(Date.parse(job.completedAt ?? "") >= Date.parse(run.createdAt)) ||
      !(Date.parse(job.completedAt ?? "") < cutoff)
    )
      return null;
    const steps = job.steps.filter(
      (s) => s.name === "Validate requested candidate before product proof",
    );
    if (steps.length !== 1) return null;
    const result = steps[0]!.conclusion;
    if (
      result === "skipped" &&
      job.conclusion === "success" &&
      !candidate &&
      (!context || ["draft", "feedback"].includes(context.cadence))
    )
      continue;
    if (
      result !== "success" ||
      (context && context.cadence !== "confirmation") ||
      (candidate &&
        (candidate.head !== run.head ||
          !sha(candidate.base) ||
          !sha(candidate.checkout?.sha) ||
          !sha(candidate.checkout?.tree) ||
          JSON.stringify(candidate.checkout?.parents) !==
            JSON.stringify([candidate.base, run.head])))
    )
      return null;
    return { run: run.id, attempt: run.attempt, head: run.head, base: candidate?.base ?? null };
  }
  return null;
}

export function mergeDemand(
  events: WorkEvent[],
  since: number,
  until: number,
  snapshots: TimingSnapshot[] = [],
) {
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
      inventory = find("inventory"),
      unadmitted = find("unadmitted"),
      admitted = find("admitted"),
      confirmation = find("confirmation"),
      outcome = find("outcome");
    const first = requested ?? admitted ?? confirmation ?? outcome ?? inventory ?? unadmitted!;
    const at = Date.parse(first.at);
    if (at < since || at >= until) continue;
    const head = items.find((e) => e.merge.head !== null)?.merge.head ?? null;
    const candidate = outcome?.merge ?? confirmation?.merge;
    const phases = [requested, admitted, confirmation, outcome].filter((e): e is MergeEvent => !!e);
    const conflict =
      (unadmitted && (admitted || confirmation || outcome)) ||
      phases.some((e, i) => i > 0 && Date.parse(e.at) < Date.parse(phases[i - 1]!.at)) ||
      items.some(
        (e) =>
          e.repository !== first.repository ||
          e.pr !== first.pr ||
          e.merge.dryRun !== first.merge.dryRun ||
          e.merge.base !== first.merge.base ||
          (e.merge.head !== null && e.merge.head !== head) ||
          (e.merge.candidateHead !== null &&
            (e.merge.candidateHead !== candidate?.candidateHead ||
              e.merge.candidateBase !== candidate?.candidateBase)),
      );
    let reason = conflict ? null : (confirmation?.merge.reason ?? null);
    const previousConfirmation =
      reason === "unknown" && admitted && candidate?.candidateHead
        ? priorConfirmation(snapshots, admitted)
        : null;
    // A candidate other than the dispatched head was made by the queue's own
    // refresh. Its missing base history is not evidence of an author's push.
    if (previousConfirmation && candidate?.candidateHead === head) {
      if (previousConfirmation.head !== candidate.candidateHead) reason = "head-changed";
      // Receipts identify commits, not the target branch. A different base
      // may be a stack retarget, with no change to main at all.
      else if (previousConfirmation.base === candidate.candidateBase) reason = "other";
    }
    rows.push({
      request,
      pr: first.pr,
      dryRun: first.merge.dryRun,
      head: conflict ? null : head,
      base: conflict ? null : first.merge.base,
      candidateHead: conflict ? null : (candidate?.candidateHead ?? null),
      candidateBase: conflict ? null : (candidate?.candidateBase ?? null),
      workflowCreatedAt: requested?.at ?? inventory?.at ?? null,
      requestedAt: requested?.at ?? null,
      admittedAt: conflict ? null : (admitted?.at ?? null),
      waitSeconds:
        !first.merge.dryRun && !conflict && requested && admitted
          ? seconds(requested.at, admitted.at)
          : null,
      confirmationAt: conflict ? null : (confirmation?.at ?? null),
      confirmation: reason,
      previousConfirmation,
      outcome: conflict
        ? "unknown"
        : unadmitted
          ? "never-admitted"
          : (outcome?.merge.reason ?? "unknown"),
      finishedAt: conflict ? null : (outcome?.at ?? null),
    });
  }
  return rows.length ? rows.sort((a, b) => a.request.localeCompare(b.request)) : null;
}
