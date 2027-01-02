/** Draft heavy feedback: affected heavy categories on a draft head, never proof (#3272).
 *
 * `admit` runs first in `.github/workflows/heavy-feedback.yml`. It reads the
 * live PR and refuses unless it is open, a draft, from this repository and at
 * exactly the requested head. It then yields to merges: it waits while a
 * merge workflow run is queued or in progress, since a confirming merge waits
 * there for its candidate proof (#5259), and while another feedback run
 * already occupies the repository-wide slot. Pending requests yield to older run IDs.
 * `aggregate` reports the selected categories under the `draft heavy
 * feedback` check. It prints no candidate receipt, and the merge gate never
 * reads this workflow. Policy: docs/decisions/ci-utility.md, "Hosted heavy
 * feedback on draft heads".
 */
import { appendFileSync } from "node:fs";
import { proofProblems } from "../ci-proof";
import { GitHubProofAPI, type API } from "../proof-api";

export const FEEDBACK_WORKFLOW = "heavy-feedback.yml";
export const FEEDBACK_AGGREGATE = "draft heavy feedback";
/** The server-side merge workflow; feedback yields to its queue (#5259). */
const MERGE_WORKFLOW = "merge.yml";
const UNFINISHED = ["queued", "in_progress", "waiting", "requested", "pending"];
/** Feedback runs allowed in flight repository-wide, counting the admitted run. */
const FEEDBACK_SLOTS = 2;
const ADMISSION_WAIT_MS = 30 * 60_000,
  ADMISSION_POLL_MS = 30_000;

interface FeedbackRequest {
  repository: string;
  pr: number;
  head: string;
}
interface LiveDraft {
  base: string;
  head: string;
}

/** Parses workflow inputs; strings arrive from `workflow_dispatch`, never trusted as shell text. */
export function feedbackRequest(env: NodeJS.ProcessEnv): FeedbackRequest {
  const pr = Number(env.FEEDBACK_PR),
    head = env.FEEDBACK_HEAD_SHA ?? "",
    repository = env.GITHUB_REPOSITORY ?? "";
  if (!/^[1-9]\d{0,9}$/.test(env.FEEDBACK_PR ?? "") || !Number.isSafeInteger(pr))
    throw new Error("Draft heavy feedback requires a positive PR number");
  if (!/^[a-f0-9]{40}$/.test(head))
    throw new Error("Draft heavy feedback requires the exact 40-character head SHA");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
    throw new Error("Draft heavy feedback requires GITHUB_REPOSITORY");
  return { repository, pr, head };
}

/** The live PR must be an open same-repository draft at exactly the requested head. */
export async function requireLiveDraftHead(api: API, request: FeedbackRequest): Promise<LiveDraft> {
  const live = await api.json(`pulls/${request.pr}`);
  if (live?.state !== "open")
    throw new Error(`Draft heavy feedback refused: PR #${request.pr} is not open`);
  if (live.draft !== true)
    throw new Error(
      `Draft heavy feedback refused: PR #${request.pr} is ready; ready PRs get proof through candidate confirmation`,
    );
  if (
    live.head?.repo?.full_name !== request.repository ||
    live.base?.repo?.full_name !== request.repository
  )
    throw new Error(
      `Draft heavy feedback refused: PR #${request.pr} is not a branch of ${request.repository}`,
    );
  if (live.head?.sha !== request.head)
    throw new Error(
      `Draft heavy feedback refused: the live head ${String(live.head?.sha)} differs from the requested ${request.head}`,
    );
  if (!/^[a-f0-9]{40}$/.test(live.base?.sha ?? ""))
    throw new Error("Draft heavy feedback refused: the live PR base is unavailable");
  return { base: live.base.sha, head: live.head.sha };
}

/** Matches `merge.yml`'s dry-run `run-name`; anything else is treated as a real merge (fail closed, #5620). */
export function isMergeDryRun(
  run: { display_title?: unknown; name?: unknown; [key: string]: unknown } | null | undefined,
): boolean {
  const title =
    typeof run?.display_title === "string"
      ? run.display_title
      : typeof run?.name === "string"
        ? run.name
        : "";
  return /^Dry-run merge of PR [1-9]\d*$/.test(title);
}

/** Only a visibly pending admission is a contender, not an occupied slot.
 * Planning after the step succeeds already belongs to the admitted run. */
async function awaitingAdmission(api: API, id: number, attempt: number): Promise<boolean> {
  const result = await api.json(`actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`);
  if (!Array.isArray(result?.jobs)) return false;
  const jobs = result.jobs.filter((job: any) => job?.name === "heavy feedback admission");
  const job = jobs[0];
  if (
    jobs.length !== 1 ||
    job.status !== "in_progress" ||
    job.conclusion !== null ||
    !Array.isArray(job.steps)
  )
    return false;
  const steps = job.steps.filter(
    (step: any) =>
      step?.name === "Refuse a stale, ready, closed or foreign head; yield to ready confirmation",
  );
  return (
    steps.length === 1 &&
    steps[0].conclusion === null &&
    ["queued", "pending", "in_progress"].includes(steps[0].status)
  );
}

/** Why this run must wait for a merge or another feedback run, or undefined when admitted. */
export async function yieldReason(api: API, ownRun: number): Promise<string | undefined> {
  // One list call: up to 100 runs covers real merges queued under `queue: max` plus concurrent dry runs (#5620).
  const merges = await api.json(`actions/workflows/${MERGE_WORKFLOW}/runs?per_page=100`);
  if (!Array.isArray(merges?.workflow_runs))
    throw new Error("Missing merge workflow run inventory");
  const merging = merges.workflow_runs
    .filter(
      (run: any) =>
        UNFINISHED.includes(run?.status) && Number.isSafeInteger(run?.id) && !isMergeDryRun(run),
    )
    .map((run: any) => run.id as number);
  if (merging.length)
    return `the merge workflow is merging (run${merging.length > 1 ? "s" : ""} ${merging.join(", ")})`;
  if (!Number.isSafeInteger(ownRun) || ownRun <= 0) throw new Error("Missing feedback run ID");
  // Read queued first so a transition to in_progress cannot slip between the two lists.
  // An older request wins regardless of whether it has reached its admission step.
  const newer = new Map<number, number>();
  let visible = false;
  for (const status of ["queued", "in_progress"]) {
    const result = await api.json(
      `actions/workflows/${FEEDBACK_WORKFLOW}/runs?event=workflow_dispatch&status=${status}&per_page=100`,
    );
    if (!Array.isArray(result?.workflow_runs) || result.total_count > result.workflow_runs.length)
      throw new Error("Missing or incomplete draft heavy feedback run inventory");
    for (const run of result.workflow_runs) {
      if (!Number.isSafeInteger(run?.id) || run.id <= 0)
        throw new Error("Missing draft heavy feedback run identity");
      if (run.id < ownRun) return `older draft heavy feedback run ${run.id} has priority`;
      if (run.id === ownRun && status === "in_progress") visible = true;
      if (run.id === ownRun || status === "queued") continue;
      if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt <= 0)
        return `draft heavy feedback run ${run.id} has no readable attempt`;
      newer.set(run.id, run.run_attempt);
    }
  }
  if (!visible) return `waiting for draft heavy feedback run ${ownRun} to appear in progress`;
  // Preserve the existing threshold, including this admission. A younger run may
  // have been admitted before this run appeared, so run order alone is insufficient.
  const occupied: number[] = [];
  for (const [id, attempt] of newer) {
    if (!(await awaitingAdmission(api, id, attempt))) occupied.push(id);
    if (occupied.length >= FEEDBACK_SLOTS - 1)
      return `draft heavy feedback capacity held by run(s) ${occupied.join(", ")}`;
  }
  return undefined;
}

interface AdmitOptions {
  ownRun: number;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  waitMs?: number;
  pollMs?: number;
}

/** Bounded admission: the head is rechecked on every poll, so a push refuses a waiting run.
 * Each poll gets a fresh client, because one proof API client has a short request budget. */
export async function admit(
  client: () => API,
  request: FeedbackRequest,
  options: AdmitOptions,
): Promise<LiveDraft> {
  const clock = options.clock ?? Date.now,
    sleep = options.sleep ?? Bun.sleep,
    log = options.log ?? console.log;
  const deadline = clock() + (options.waitMs ?? ADMISSION_WAIT_MS);
  for (;;) {
    const api = client();
    const live = await requireLiveDraftHead(api, request);
    const reason = await yieldReason(api, options.ownRun);
    if (!reason) return live;
    if (clock() >= deadline)
      throw new Error(
        `Draft heavy feedback yielded for the whole admission window: ${reason}. Request it again later.`,
      );
    log(`Waiting: ${reason}.`);
    await sleep(options.pollMs ?? ADMISSION_POLL_MS);
  }
}

/** Same category policy as the proof aggregate, without its candidate identity: this is feedback. */
export function feedbackProblems(needs: Parameters<typeof proofProblems>[0]): string[] {
  if (needs?.changeset?.outputs?.cadence !== "feedback-heavy")
    return ["admission did not plan a feedback-heavy selection"];
  return proofProblems(needs);
}

if (import.meta.main) {
  try {
    const command = process.argv[2];
    const request = feedbackRequest(process.env);
    if (process.env.GITHUB_EVENT_NAME !== "workflow_dispatch")
      throw new Error("Draft heavy feedback runs only from its dispatch");
    if (!process.env.GH_TOKEN)
      throw new Error("Draft heavy feedback requires a read-only GitHub token");
    const token = process.env.GH_TOKEN;
    if (command === "admit") {
      const live = await admit(() => new GitHubProofAPI(request.repository, token), request, {
        ownRun: Number(process.env.GITHUB_RUN_ID),
      });
      if (process.env.GITHUB_OUTPUT)
        appendFileSync(process.env.GITHUB_OUTPUT, `base_sha=${live.base}\n`);
      console.log(
        `BRAIN_FEEDBACK_ADMISSION ${JSON.stringify({ pr: request.pr, head: live.head, base: live.base })}`,
      );
    } else if (command === "aggregate") {
      const problems = feedbackProblems(JSON.parse(process.env.PROOF_NEEDS ?? "null"));
      if (problems.length) throw new Error(problems.join("\n"));
      console.log(
        `Draft heavy feedback passed for PR #${request.pr} at ${request.head}. This is feedback, not proof: request candidate confirmation after the final push.`,
      );
    } else throw new Error("Usage: bun scripts/merge/heavy-feedback.ts admit|aggregate");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
