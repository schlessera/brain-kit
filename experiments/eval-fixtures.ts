import { appendFileSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { canonical, discover, repo, sha256, verifiedBytes, type Scenario } from "../evals/catalog";
import { matrix, type Cell, type Receipt } from "../evals/matrix";
import { pendingSummaries, singleSummary } from "../evals/receipt";
import { importResult, type Run } from "../evals/results";
import { rowScorer, rowVerifier } from "../evals/subscription-score";
// Simulate the import boundary for synthetic runs before testing selection.
export function fixtureRun({ coverage: _coverage, ...data }: Run): Run {
  return { ...data, coverage: sha256(canonical(data)) };
}

/** An offline CLI and namespace wrapper. Neither can contact a provider. */
export function subscriptionStub(dir: string, ledger: string, model: string, issue = 843) {
  appendFileSync(
    ledger,
    JSON.stringify({ issue, model: "review", usd: 1, subscriptionCalls: 5 }) + "\n",
  );
  symlinkSync(process.execPath, join(dir, "bun"));
  const env = {
    PATH: dir + ":/usr/bin:/bin",
    CLAUDE_CODE_OAUTH_TOKEN: "offline-fixture",
    ANTHROPIC_API_KEY: "must-not-reach-child",
    EVAL_AUTHORIZED_ISSUE: String(issue),
    EVAL_AUTHORIZED_MODELS: model,
    EVAL_SUBSCRIPTION_STATUS: "available-no-overage",
    EVAL_SUBSCRIPTION_LIMIT: "37",
    EVAL_USAGE_FILE: ledger,
  };
  const program = (name: string, lines: string[]) =>
    writeFileSync(join(dir, name), ["#!/bin/sh", ...lines].join("\n") + "\n", { mode: 0o755 });
  // Starts the wrapped command without a namespace. The real wrapper has its own test.
  program("bwrap", ['while [ "$1" != "--" ]; do shift; done', "shift", 'exec "$@"']);
  const script = (lines: string[]) =>
    program("claude", [
      'test "$1" = "--effort" && test "$2" = high || exit 4',
      'test -z "$ANTHROPIC_API_KEY" && test -z "$TYPESAFE_API_KEY" && test -z "$EVAL_USAGE_FILE" || exit 5',
      'test "$CLAUDE_CODE_OAUTH_TOKEN" = offline-fixture || exit 6',
      ...lines,
    ]);
  const emit = (event: unknown) => "echo '" + JSON.stringify(event) + "'";
  const stub = (result: unknown) =>
    script((Array.isArray(result) ? result : [result]).map((event) => emit(event)));
  return { env, script, stub, emit };
}

/** Replay one archived Sonnet repetition as if a harness had just measured it. No model is called. */
export function recordedArm(home: Scenario) {
  const set = home.sets[0];
  const { review: _review, ...file } = set.records.find((r) =>
    r.path.endsWith("/results-2026-10-11.json"),
  )!;
  const runs = importResult(home, set, file);
  const control = runs.find((r) => r.kind === "shipped")!;
  const data = JSON.parse(verifiedBytes(file).toString());
  const split = new Map(control.observations.map((o) => [o.caseId, o.split]));
  const derive = rowVerifier(set);
  const score = rowScorer(set, split);
  const briefing = set.issue === 1416;
  const archived = (data.rows ?? data.runs ?? data.results)
    .filter((r: any) => r.arm === control.identity.arm)
    .map(({ summaryQuality: _quality, ...row }: any) => ({
      // A fresh row has no semantic review yet.
      ...derive(row),
      ...(briefing ? { arm: "haiku-rerun" } : {}),
    }));
  const measured = ({ rep, target }: Cell): Receipt => {
    const rows = archived.filter((r: any) => (r.rep ?? r.repetition) === rep);
    const { rawTypeCorrect: _raw, fullCorrect: _full, ...summary } = score(rows, 1);
    return {
      status: "complete",
      reason: null,
      runIds: [],
      samples: [],
      observedEffort: null,
      current: {
        source: control.evidence.sha256,
        controls: runs.filter((r) => r.identity.arm !== control.identity.arm).map((r) => r.id),
        cases: ([...split.keys()] as string[]).sort(),
        rows,
        summary: briefing || set.issue === 846 ? null : singleSummary(summary),
        reviewPending: briefing
          ? rows.length
          : set.issue === 850
            ? pendingSummaries(rows).length
            : rows.filter((r: any) => r.observation?.pendingSemanticReview).length,
        calls: Array.from({ length: rows.length * (set.issue === 842 ? 2 : 1) }, () => ({
          models: [target.model],
          inputTokens: null,
          outputTokens: null,
          latencyMs: 1,
          outcome: "answered",
        })),
      },
    };
  };
  return { set, control, archived, derive, score, measured };
}

/** The checked-in catalog after one synthetic measurement has been registered. Remove `dir`. */
export async function registeredCatalog(issue = 843) {
  const dir = mkdtempSync(join(repo, "temp-measurement-"));
  const catalog = discover();
  const home = catalog.find((h) => h.sets[0].issue === issue)!;
  const { artifacts } = await matrix(
    {
      issue,
      measurement: basename(dir),
      protocol: "current-v1",
      rubric: "recorded",
      revision: "b".repeat(40),
      concurrency: 1,
      repetitions: 3,
      targets: [
        {
          provider: "claude",
          model: "claude-haiku-5-5",
          endpoint: "https://api.anthropic.com",
          credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN",
          maxAttemptUsd: 0.01,
        },
      ],
    },
    dir,
    "scenario",
    async (cell) => recordedArm(home).measured(cell),
  );
  const pins = artifacts.map((file) => ({
    path: file.slice(repo.length + 1),
    commit: "a".repeat(40),
    sha256: sha256(readFileSync(file)),
  }));
  home.sets[0].measurements = [...(home.sets[0].measurements ?? []), ...pins];
  return { dir, catalog, home };
}
