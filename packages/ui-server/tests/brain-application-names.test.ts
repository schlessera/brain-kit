/** Both backends take their application-tool lists from `BRAIN_APPLICATION_TOOLS` (#2491). */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRAIN_APPLICATION_TOOLS } from "@schlessera/brain-ui-sdk/server";

test("an operation added to the shared table reaches both backends", () => {
  const brainPath = mkdtempSync(join(tmpdir(), "brain-added-operation-"));
  try {
    const child = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "fixtures/added-application-operation.ts"),
        brainPath,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    const seen = JSON.parse(child.stdout.toString());
    const offered = [...Object.keys(BRAIN_APPLICATION_TOOLS), "chart"];
    expect(seen.claudeOffered, "CLAUDE_OFFERED").toEqual(offered);
    // The host's name and the project MCP server's grant it; a bare name does not.
    expect(seen.claudeGrants, "CLAUDE_GRANTS").toEqual([["chart"], ["chart"], []]);
    expect(seen.claudeRoster, "CLAUDE_ROSTER").toEqual(["mcp__brain-ui__brain_chart"]);
    expect(seen.claudeCallable, "CLAUDE_CALLABLE").toEqual(["mcp__brain-ui__brain_chart"]);
    expect(seen.claudeLegacy, "CLAUDE_LEGACY").toContain("mcp__brain__brain_chart");
    expect(seen.claudeRouted, "CLAUDE_ROUTED").toBe(true);
    expect(seen.claudeWithoutHandler, "CLAUDE_HANDLER").toContain("no available host handler");
    expect(seen.piOffered, "PI_OFFERED").toEqual(offered);
    expect(seen.piGrants, "PI_GRANTS").toEqual(["chart"]);
  } finally {
    rmSync(brainPath, { recursive: true, force: true });
  }
});
