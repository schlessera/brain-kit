/**
 * TEMPORARY evidence for #6793 and #6739, on its own draft pull request that is never merged.
 *
 * In that draft's one heavy feedback run, `runtime_host` job 2/3 first runs its ordinary native proof
 * unchanged. After that has passed, it runs two more native proofs, one after the other: the
 * standalone shared-Git phases and the focused scratch-mask phases. Each is an ordinary, unchanged
 * `prove-worker-identity.ts` process with its own container, filesystem and artifact directory.
 *
 * A green job alone is not the evidence: each proof's own receipt and artifact directory are.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { heavyFeedbackDispatch, type CheckPlan } from "../ci-plan";
import { runCommands, type Command, type Settled } from "../ci-runner";

/** The one draft that may collect this. Inert until its number is known; activation changes only this line. */
const EVIDENCE_PR: number | null = null;

const REPOSITORY = "schlessera/brain-kit";
/** All that the draft changes against its base, so the plan shows it was planned against that base. */
const CHANGED = ["scripts/ci-proof.ts", "scripts/native-proof/evidence-6793.ts"];
const ORDINARY = {
  name: "native separate-UID worker identity",
  script: "scripts/prove-worker-identity.ts",
};
/** Docker Engine versions whose own setting writes at a container's start were read for #1710. */
const ENGINES = ["28.0.4", "29.1.3"];
/** `prove-worker-identity.ts`'s own values. Importing it would load it into every other proof job. */
const IMAGE = "brain-kit-native-runtime:1";
const LOOP = "loop1790";
const CONTAINERS = "brain-kit-identity-proof-";
/** Long enough for a stopped proof to remove its container before its process group is killed. */
const CLEANUP_GRACE_MS = 10_000;

export const PROOFS = [
  {
    id: "standalone-shared-git",
    name: "TEMPORARY #6793 standalone shared-Git native proof",
    options: ["--shared-git", "--native-phase-only"],
    scope: "native-phase-only",
    phases: ["fresh", "warm", "strict"],
    timeoutMs: 10 * 60_000,
  },
  {
    id: "focused-scratch-mask",
    name: "TEMPORARY #6739 focused scratch-mask native proof",
    options: [
      "--shared-git",
      "--private-git-inputs",
      "--native-phase-only",
      "--application-qualification",
      "--scratch-mask",
      "--boot-prune-capture",
    ],
    scope: "scratch-mask-application-qualification-boot-prune-capture-variant",
    phases: ["private-positive", "fresh-git", "fresh-app", "warm", "strict"],
    timeoutMs: 13 * 60_000,
  },
] as const;

interface Job {
  category: string;
  shard: string | undefined;
  plan: Pick<CheckPlan, "cadence" | "changed">;
  checkout: { sha: string; tree: string };
  commands: readonly Command[];
  root: string;
}
export interface ProofPhase {
  name: string;
  elapsedSeconds: number;
  success: boolean;
}

/** Whether this job is this draft's own dispatch. Every other run leaves before any other check. */
export function selected(job: Job, env: NodeJS.ProcessEnv, pr: number | null): boolean {
  if (pr === null || job.category !== "runtime_host" || job.shard !== "2/3") return false;
  if (job.plan.cadence !== "feedback-heavy" || !env.GITHUB_EVENT_PATH) return false;
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  return heavyFeedbackDispatch(env, event) && event.inputs.pr === String(pr);
}

const docker = (...args: string[]): string => {
  const child = Bun.spawnSync(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  if (child.exitCode !== 0)
    throw Error(`docker ${args[0]} failed: ${child.stderr.toString().trim()}`);
  return child.stdout.toString().trim();
};
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const json = (path: string) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);

/** What the runner is, and why this dispatch may not collect here. A refusal is final: no retry. */
function admission(job: Job, env: NodeJS.ProcessEnv) {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
  const facts = {
    pr: event.inputs.pr as string,
    head: event.inputs.head_sha as string,
    checkout: job.checkout,
    changed: job.plan.changed,
    repository: env.GITHUB_REPOSITORY,
    workflow: env.GITHUB_WORKFLOW_REF,
    workflowSha: env.GITHUB_WORKFLOW_SHA,
    run: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
    job: env.GITHUB_JOB,
    runner: {
      environment: env.RUNNER_ENVIRONMENT,
      os: env.RUNNER_OS,
      arch: env.RUNNER_ARCH,
      name: env.RUNNER_NAME,
      image: env.ImageVersion,
    },
    engine: docker("version", "--format", "{{.Server.Version}}"),
    security: JSON.parse(docker("info", "--format", "{{json .SecurityOptions}}")) as string[],
  };
  const ordinary = job.commands.map((command) => [command.name, ...command.argv.slice(1)]);
  const wants: [string, boolean][] = [
    ["the dispatched head", facts.head === job.checkout.sha],
    ["the reviewed base", JSON.stringify([...facts.changed].sort()) === JSON.stringify(CHANGED)],
    ["this repository", facts.repository === REPOSITORY],
    [
      "main's heavy feedback workflow",
      facts.workflow === `${REPOSITORY}/.github/workflows/heavy-feedback.yml@refs/heads/main`,
    ],
    ["the first attempt", facts.attempt === "1"],
    ["the runtime_host job", facts.job === "runtime_host"],
    [
      "a disposable hosted Linux runner",
      facts.runner.environment === "github-hosted" &&
        facts.runner.os === "Linux" &&
        facts.runner.arch === "X64",
    ],
    ["a read Docker Engine", ENGINES.includes(facts.engine)],
    ["AppArmor", facts.security.some((option) => option.startsWith("name=apparmor"))],
    [
      "only the ordinary identity proof before it",
      JSON.stringify(ordinary) === JSON.stringify([[ORDINARY.name, ORDINARY.script]]),
    ],
  ];
  return { facts, problems: wants.filter(([, met]) => !met).map(([want]) => `not ${want}`) };
}

/** Read-only: what a finished proof left behind. Docker may still be finishing a removal. */
async function leftovers(sysBlock: string): Promise<string[]> {
  const loop = join(sysBlock, LOOP);
  const deadline = Date.now() + 30_000;
  for (;;) {
    const names = docker("ps", "--all", "--filter", `name=${CONTAINERS}`, "--format", "{{.Names}}");
    const left = [...names.split("\n").filter(Boolean), ...(existsSync(loop) ? [loop] : [])];
    if (!left.length || Date.now() >= deadline) return left;
    await Bun.sleep(500);
  }
}

/** Every file of one proof's artifact directory, so a later copy cannot be mixed or exchanged. */
const inventory = (directory: string) =>
  Object.fromEntries(
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map((path) => [path.slice(directory.length + 1), sha256(path)]),
  );

/** The proof's own files must say that every phase ran and passed and that its container is gone. */
function runProblems(directory: string, proof: (typeof PROOFS)[number]): string[] {
  const receipt = json(join(directory, "receipt.json"));
  const cleanup = json(join(directory, "cleanup.json"));
  const problems: string[] = [];
  if (receipt?.result !== "pass" || receipt.exitCode !== 0) problems.push("no passing receipt");
  if (receipt && receipt.proofScope !== proof.scope) problems.push(`scope ${receipt.proofScope}`);
  if (receipt && receipt.apparmor !== true) problems.push("AppArmor was not enforced");
  if (cleanup?.removed !== true) problems.push("its container's removal is unconfirmed");
  for (const phase of proof.phases) {
    const result = json(join(directory, `shared-git-${phase}-phase.json`));
    if (!result) problems.push(`phase ${phase} did not finish`);
    else if (result.code !== 0) problems.push(`phase ${phase} exited ${result.code}`);
  }
  return problems;
}

/**
 * Runs both proofs, or throws. A proof that failed does not stop the other, whose evidence is
 * independent, but one that was stopped, or whose teardown is unconfirmed, does. Nothing is retried.
 */
export async function collect(
  job: Job,
  phases: ProofPhase[],
  env: NodeJS.ProcessEnv = process.env,
  pr: number | null = EVIDENCE_PR,
  sysBlock = "/sys/block",
): Promise<void> {
  if (!selected(job, env, pr)) return;
  const { facts, problems: refused } = admission(job, env);
  const proofs = join(job.root, "tmp/worker-identity-proof");
  const evidence = join(proofs, "evidence-6793");
  const record = (file: string, value: Record<string, unknown>) => {
    const text = JSON.stringify({ at: new Date().toISOString(), ...value });
    // "wx": a second write of the same evidence fails instead of replacing the first.
    writeFileSync(join(evidence, file), `${text}\n`, { flag: "wx" });
    console.log(`EVIDENCE_6793 ${JSON.stringify({ file, ...JSON.parse(text), files: undefined })}`);
  };
  if (existsSync(evidence)) throw Error("EVIDENCE_6793 refused: this checkout already has some");
  const before = await leftovers(sysBlock);
  if (before.length) refused.push(`not clean before the first proof: ${before.join(", ")}`);
  mkdirSync(evidence, { recursive: true });
  record("admission.json", { ...facts, refused });
  if (refused.length) throw Error(`EVIDENCE_6793 refused: ${refused.join("; ")}`);

  const failures: string[] = [];
  for (const proof of PROOFS) {
    const known = readdirSync(proofs);
    const command = [process.execPath, ORDINARY.script, `--image=${IMAGE}`, ...proof.options];
    const identity = { proof: proof.id, head: facts.head, run: facts.run, attempt: facts.attempt };
    record(`${proof.id}.started.json`, { ...identity, command: command.slice(1) });
    let settled: Settled | undefined, error: string | undefined;
    const began = performance.now();
    try {
      await runCommands(
        [
          {
            name: proof.name,
            argv: command,
            timeoutMs: proof.timeoutMs,
            settled: (result) => (settled = result),
          },
        ],
        job.root,
        1,
        CLEANUP_GRACE_MS,
      );
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    const elapsedSeconds = (performance.now() - began) / 1000;
    const problems = error ? [error] : [];
    let left: string[] | undefined;
    const added = readdirSync(proofs).filter((name) => !known.includes(name));
    let files: Record<string, string> = {};
    try {
      if (added.length !== 1 || !/^run-[A-Za-z0-9_-]+$/.test(added[0]!))
        problems.push(`expected one artifact directory, found ${added.length}`);
      else {
        problems.push(...runProblems(join(proofs, added[0]!), proof));
        files = inventory(join(proofs, added[0]!));
      }
      left = await leftovers(sysBlock);
      if (left.length) problems.push(`left behind: ${left.join(", ")}`);
    } catch (cause) {
      problems.push(`unreadable result: ${cause}`);
    }
    record(`${proof.id}.finished.json`, {
      ...identity,
      command: command.slice(1),
      directory: added,
      settled: settled ?? null,
      left: left ?? null,
      problems,
      files,
    });
    phases.push({ name: proof.name, elapsedSeconds, success: problems.length === 0 });
    failures.push(...problems.map((problem) => `${proof.id}: ${problem}`));
    if (left?.length !== 0 || !settled || settled.stopped || settled.timedOut || settled.signal) {
      failures.push(`stopped after ${proof.id}: no clean state is known for another proof`);
      break;
    }
  }
  record("outcome.json", {
    head: facts.head,
    run: facts.run,
    complete: !failures.length,
    failures,
  });
  if (failures.length) throw Error(`EVIDENCE_6793 incomplete:\n${failures.join("\n")}`);
}
