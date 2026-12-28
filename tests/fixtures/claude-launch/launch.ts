/**
 * Starts the installed Claude Code CLI as a test would, for
 * tests/claude-launch-refusal.test.ts (#6509): with a loopback model and a
 * bogus key of its own, directly and through the Agent SDK. Returns how many
 * requests that model got. Run as a program it is a `captureOffline` probe.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { bundledClaudeBinary } from "../../../packages/core/src/providers/agents/claude-binary.ts";

const PROMPT = "Who waits on Ithaca?";

export async function launch(how: "spawn" | "sdk"): Promise<number> {
  let requests = 0;
  const model = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      requests++;
      return Response.json(
        { type: "error", error: { type: "invalid_request_error", message: "Penelope" } },
        { status: 400 },
      );
    },
  });
  const cwd = mkdtempSync(join(tmpdir(), "odysseus-launch-"));
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: cwd,
    CLAUDE_CONFIG_DIR: cwd,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`,
    ANTHROPIC_API_KEY: "odysseus-bogus-key",
    CLAUDE_CODE_MAX_RETRIES: "0",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  try {
    if (how === "spawn")
      await Bun.spawn([bundledClaudeBinary()!, "-p", PROMPT], {
        cwd,
        env,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }).exited;
    // The turn fails either way: its model refuses the request.
    else
      try {
        for await (const _message of query({ prompt: PROMPT, options: { cwd, env } }));
      } catch (error) {
        if (requests === 0) throw error;
      }
  } finally {
    await model.stop(true);
  }
  return requests;
}

if (import.meta.main)
  writeFileSync(
    join(process.argv[2]!, "requests.json"),
    JSON.stringify({ spawn: await launch("spawn"), sdk: await launch("sdk") }),
  );
