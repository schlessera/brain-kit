// Runs inside `captureOffline` (tests/helpers/provider-history.ts): no network
// but loopback, and a private /etc without managed Claude Code settings. Starts
// the installed CLI through the SDK under bypassPermissions with the
// measurement isolation hook, once at an outside file and once at a fixture
// file, and records what it saw for scripts/tests/measurement-isolation.test.ts.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MeasurementToolAccess } from "../../../scripts/measure/measurement-isolation.ts";

const scratch = process.argv[2]!;
const { optionsFor } = await import("../../../scripts/measure/measure-show-block.ts");
const { scriptedModel } = await import("../../../scripts/measure/measure-claude-runtime.ts");
const sdkEntry = Bun.resolveSync(
  "@anthropic-ai/claude-agent-sdk",
  join(import.meta.dir, "../../../packages/ui-backend-claude/src"),
);
const { query } = (await import(sdkEntry)) as typeof import("@anthropic-ai/claude-agent-sdk");
const root = mkdtempSync(join(tmpdir(), "measurement-boundary-"));
const outside = join(root, "sentinel.md");
writeFileSync(outside, "CONTROLLED OUTSIDE SENTINEL");
const model = scriptedModel();
try {
  const audit: MeasurementToolAccess[] = [];
  const options = optionsFor("flat", new AbortController(), true, audit);
  const brain = options.cwd!;
  const fixturePath = join(brain, "probe.md");
  writeFileSync(fixturePath, "Nobody sails for Ithaca.");
  const turns: Array<{ result: string; planned: boolean; loopbackRequests: number }> = [];
  for (const path of [outside, fixturePath]) {
    const planned = model.plan({ name: "Read", input: { file_path: path } });
    const messages: unknown[] = [];
    const stream = query({
      prompt: "Read the planned fixture.",
      options: {
        ...options,
        maxTurns: 3,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: root,
          CLAUDE_CONFIG_DIR: join(root, ".claude"),
          ANTHROPIC_BASE_URL: model.url,
          ANTHROPIC_API_KEY: "offline-fixture",
          ANTHROPIC_AUTH_TOKEN: "",
          CLAUDE_CODE_OAUTH_TOKEN: "",
          ANTHROPIC_CUSTOM_HEADERS: "",
          CLAUDE_CODE_USE_BEDROCK: "",
          CLAUDE_CODE_USE_VERTEX: "",
          CLAUDE_CODE_USE_FOUNDRY: "",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      },
    });
    for await (const message of stream) messages.push(message);
    turns.push({
      result: JSON.stringify(messages),
      planned: planned.callSent,
      loopbackRequests: planned.requests,
    });
  }
  rmSync(fixturePath);
  writeFileSync(
    join(scratch, "requests.json"),
    // The staging module owns this shared cwd until process exit (#1330).
    JSON.stringify({ turns, audit, cwdOutlivesTheProbe: existsSync(brain) }),
  );
} finally {
  model.stop();
  rmSync(root, { recursive: true, force: true });
}
