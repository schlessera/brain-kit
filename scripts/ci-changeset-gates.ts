/**
 * Runs the metadata job's independent fast gates concurrently (#6200):
 * product scenario discovery (non-draft), lint/leakage/workflow guards,
 * env-docs check, changeset package-name check, and required-changeset check.
 *
 * Each gate's output is buffered so logs never interleave, printed in gate
 * order with elapsed duration, and any non-zero exit fails the step.
 */
import { performance } from "node:perf_hooks";

export interface ChangesetGate {
  name: string;
  argv: string[];
}

export interface ChangesetGateResult {
  name: string;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
}

/** Builds the exact list of independent metadata gates for the current CI event and cadence. */
export function changesetGateCommands(env: NodeJS.ProcessEnv = process.env): ChangesetGate[] {
  const gates: ChangesetGate[] = [];
  if (env.CADENCE !== "draft") {
    gates.push({
      name: "proof-inventory",
      argv: ["bun", "scripts/proof-inventory.ts"],
    });
  }
  gates.push(
    { name: "lint", argv: ["bun", "run", "lint"] },
    { name: "env-docs", argv: ["bun", "scripts/env-docs.ts", "--check"] },
    {
      name: "check-changeset-packages",
      argv: ["bun", "scripts/checks/check-changeset-packages.ts"],
    },
  );
  if (env.GITHUB_EVENT_NAME === "pull_request") {
    gates.push({
      name: "check-changeset",
      argv: ["bun", "scripts/checks/check-changeset.ts", env.BASE_SHA ?? ""],
    });
  } else if (env.GITHUB_EVENT_NAME === "push") {
    gates.push({
      name: "check-changeset",
      argv: ["bun", "scripts/checks/check-changeset.ts", env.BEFORE_SHA ?? ""],
    });
  }
  return gates;
}

/** Runs all given metadata gates concurrently, buffering output per gate and returning every result. */
export async function runChangesetGates(
  gates: readonly ChangesetGate[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ChangesetGateResult[]> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  return await Promise.all(
    gates.map(async (gate): Promise<ChangesetGateResult> => {
      const start = performance.now();
      const child = Bun.spawn(gate.argv, {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return {
        name: gate.name,
        exitCode,
        durationMs: Math.round(performance.now() - start),
        stdout,
        stderr,
      };
    }),
  );
}

if (import.meta.main) {
  const wallStart = performance.now();
  const gates = changesetGateCommands(process.env);
  const results = await runChangesetGates(gates);
  const wallMs = Math.round(performance.now() - wallStart);
  let exitCode = 0;
  for (const result of results) {
    const status = result.exitCode === 0 ? "PASS" : `FAIL (exit ${result.exitCode})`;
    console.log(`\n=== [${result.name}] ${status} (${result.durationMs} ms) ===`);
    if (result.stdout.trim())
      process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : result.stdout + "\n");
    if (result.stderr.trim())
      process.stderr.write(result.stderr.endsWith("\n") ? result.stderr : result.stderr + "\n");
    if (result.exitCode !== 0 && exitCode === 0) exitCode = result.exitCode;
  }
  const summary = results.map((r) => `${r.name}=${r.durationMs}ms`).join(" ");
  console.log(`\n[changeset-gates] wall=${wallMs}ms (${summary})`);
  process.exit(exitCode);
}
