import { appendFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonical, sha256 } from "../evals/catalog";
import type { Run } from "../evals/results";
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
