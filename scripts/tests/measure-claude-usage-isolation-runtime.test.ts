/**
 * #6105 at the seam: a keyless script migrated onto the shared isolation, run
 * as a hand run would start it, relaunches itself and still reaches its own
 * loopback model when the host's managed Claude Code settings point the CLI at
 * another one. `captureOffline`'s private /etc carries such a file, an
 * unreachable `ANTHROPIC_BASE_URL` with no retries, so a CLI that read it
 * would fail at once. Each script's entry, and the relaunch and refusal rules,
 * are enumerated without a process in `measure-claude-runtime.test.ts`.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { captureOffline } from "../../tests/helpers/provider-history";

interface Outcome {
  exit: number;
  stderr: string;
  report: null | {
    requests: Array<{ turn: number; model: string; stream: boolean }>;
    turns: Array<{ turn: number }>;
    cli?: string;
  };
}

/** TEST-NET-1 (RFC 5737): reserved for documentation, never routed. */
const UNREACHABLE_MODEL = "http://192.0.2.1:9";

test("a migrated script started by hand reaches its loopback model past a managed setting", async () => {
  const outcome = (await captureOffline(
    join(import.meta.dir, "../../tests/fixtures/measure-claude-usage/probe.ts"),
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
  expect(
    outcome.report,
    `MEASUREMENT_REPORTED (exit ${outcome.exit}: ${outcome.stderr})`,
  ).not.toBeNull();
  const report = outcome.report!;
  expect(
    report.turns.map((t) => t.turn),
    "BOTH_TURNS_COMPLETED",
  ).toEqual([1, 2]);
  expect(
    [1, 2].filter((turn) => !report.requests.some((r) => r.turn === turn)),
    "EVERY_TURN_REACHED_THE_LOOPBACK",
  ).toEqual([]);
  expect(typeof report.cli, "THE_INSTALLED_CLI_ANSWERED").toBe("string");
  expect(outcome.exit, "MEASUREMENT_EXITS_CLEAN").toBe(0);
}, 180_000);
