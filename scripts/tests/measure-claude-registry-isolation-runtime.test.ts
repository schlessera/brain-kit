/**
 * #6117 F1 at the seam: under WSL the installed Claude CLI queries the Windows
 * registry's managed policy by running `/mnt/c/Windows/System32/reg.exe`.
 * `captureOffline` stands in a `reg.exe` there that records each call, on any
 * host, and the probe starts the CLI under a WSL environment twice: directly,
 * where the stand-in must record the registry queries, and relaunched into the
 * measurement isolation, where it must record none while the CLI ends the same
 * way. The masks themselves are enumerated without a process in
 * `measure-claude-runtime.test.ts`.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureOffline } from "../../tests/helpers/provider-history";

interface Run {
  exit: number;
  calls: string[];
  result: unknown;
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("inside the isolation the CLI reads no registry policy through reg.exe", async () => {
  const system32 = mkdtempSync(join(tmpdir(), "measure-registry-system32-"));
  roots.push(system32);
  // Exits 1, as reg.exe does for a key that is not there.
  writeFileSync(
    join(system32, "reg.exe"),
    '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$(dirname "$0")/calls"\nexit 1\n',
    { mode: 0o755 },
  );
  const outcome = (await captureOffline(
    join(import.meta.dir, "../../tests/fixtures/measure-claude-registry/probe.ts"),
    { isolateManagedSettings: true, windowsSystem32: system32 },
  )) as unknown as { control: Run; isolated: Run };
  const { control, isolated } = outcome;
  // The CLI runs both queries at once, so they are recorded in either order.
  expect(control.calls.toSorted(), "CONTROL_CLI_QUERIES_THE_REGISTRY_THROUGH_REG_EXE").toEqual([
    "query HKCU\\SOFTWARE\\Policies\\ClaudeCode /v Settings",
    "query HKLM\\SOFTWARE\\Policies\\ClaudeCode /v Settings",
  ]);
  expect(isolated.calls, "ISOLATED_CLI_RUNS_NO_REG_EXE").toEqual([]);
  expect(control.result, "CONTROL_CLI_PRINTS_ITS_RESULT").toMatchObject({ type: "result" });
  expect(isolated.result, "ISOLATED_CLI_ENDS_AS_THE_CONTROL_DOES").toEqual(control.result);
  expect(isolated.exit, "ISOLATED_CLI_EXITS_AS_THE_CONTROL_DOES").toBe(control.exit);
}, 180_000);
