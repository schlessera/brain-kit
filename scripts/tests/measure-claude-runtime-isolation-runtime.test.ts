/**
 * #6070 at the seam: a host's managed Claude Code settings that point the CLI
 * at another model reach no measured turn. `captureOffline`'s private /etc
 * carries such a file, an unreachable `ANTHROPIC_BASE_URL` with no retries, so
 * a CLI that read it would fail at once. The measurement, relaunched into its
 * own isolation, must still send every turn to its loopback model. The argv,
 * refusal and verdict rules are enumerated without a process in
 * `measure-claude-runtime.test.ts`.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { captureOffline } from "../../tests/helpers/provider-history";

interface Outcome {
  exit: number;
  report: null | {
    cases: Array<{
      name: string;
      verdict: string;
      detail?: string;
      observations: Record<string, { loopbackRequests: number }>;
    }>;
    credentials: Array<{ row: string; verdict: string; detail?: string }>;
  };
}

/** TEST-NET-1 (RFC 5737): reserved for documentation, never routed. */
const UNREACHABLE_MODEL = "http://192.0.2.1:9";

test("a managed setting pointing the CLI at another model reaches no measured turn", async () => {
  const outcome = (await captureOffline(
    join(import.meta.dir, "../../tests/fixtures/measure-claude-runtime/probe.ts"),
    {
      isolateManagedSettings: true,
      managedSettings: {
        env: {
          ANTHROPIC_BASE_URL: UNREACHABLE_MODEL,
          CLAUDE_CODE_MAX_RETRIES: "0",
        },
      },
    },
  )) as unknown as Outcome;
  expect(outcome.report, `MEASUREMENT_REPORTED (exit ${outcome.exit})`).not.toBeNull();
  const report = outcome.report!;
  expect(
    report.cases.map((c) => [c.name, c.verdict, c.detail ?? null]),
    "CASE_PASSES_ON_ITS_LOOPBACK",
  ).toEqual([["classifier-bypass", "pass", null]]);
  const turns = report.cases[0]!.observations;
  expect(Object.keys(turns), "BOTH_TURNS_OBSERVED").toEqual(["bypass", "underAsk"]);
  expect(
    Object.entries(turns)
      .filter(([, o]) => !(o.loopbackRequests > 0))
      .map(([label]) => label),
    "EVERY_TURN_REACHED_THE_LOOPBACK",
  ).toEqual([]);
  expect(
    report.credentials.map((r) => [r.row, r.verdict, r.detail ?? null]),
    "CREDENTIAL_ROWS_PASS_ON_THE_LOOPBACK",
  ).toEqual([
    ["OAuth only", "pass", null],
    ["API key only", "pass", null],
    ["both (raw CLI)", "pass", null],
    ["neither", "pass", null],
    ["both (production backend)", "pass", null],
  ]);
  expect(outcome.exit, "MEASUREMENT_EXITS_CLEAN").toBe(0);
}, 180_000);
