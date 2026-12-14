/**
 * Count the captured installed-CLI surface; never generate an answer.
 * Its two halves run apart. The capture points the real Claude CLI at a
 * scripted loopback model, and a host's managed Claude Code settings could
 * send that turn to a real model instead, so it never runs in this process:
 * it runs as a child, `capture-turn-surface.ts --token-count`, whose entry
 * enters the measurement isolation (`claude-runtime-isolation.ts`) before it
 * starts anything and refuses without bubblewrap. The child is handed no API
 * key. The count is live by design: it asks Anthropic's count_tokens endpoint
 * with the authorized key, so it needs the network and runs here, outside the
 * isolation, once the capture has ended.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SURFACE_MODEL, TOKEN_COUNT_FLAG, type CapturedRequest } from "./capture-turn-surface";
import {
  attributeTokenCounts,
  tokenGroupPayloads,
  type TokenGroup,
} from "./turn-surface-token-groups";

/** The isolated entry that captures the surface this instrument counts. */
const CAPTURE_ENTRY = join(import.meta.dir, "capture-turn-surface.ts");

/** How the instrument starts its capture child. */
export interface CaptureHost {
  env: Record<string, string | undefined>;
  /** Starts `argv` with `env` and resolves to its exit status. */
  spawn(argv: string[], env: Record<string, string | undefined>): Promise<number>;
}

export const hostCapture: CaptureHost = {
  env: process.env,
  spawn: (argv, env) =>
    Bun.spawn(argv, { env, stdin: "ignore", stdout: "inherit", stderr: "inherit" }).exited,
};

/**
 * Captures the surface in the isolated capture entry, started as a child, and
 * returns what it wrote. The child gets this process's environment without
 * the API key, and `--no-env-file`, so no `.env` file hands it one either.
 */
async function isolatedCapture(
  host: CaptureHost,
): Promise<{ runtime: { agentSdk: string; claudeCode: string }; request: CapturedRequest }> {
  const scratch = mkdtempSync(join(tmpdir(), "turn-surface-tokens-"));
  try {
    const out = join(scratch, "capture.json");
    const env = Object.fromEntries(
      Object.entries(host.env).filter(([name]) => name !== "ANTHROPIC_API_KEY"),
    );
    const status = await host.spawn(
      [process.execPath, "--no-env-file", CAPTURE_ENTRY, TOKEN_COUNT_FLAG, "--out", out],
      env,
    );
    if (status !== 0)
      throw Error(`The isolated surface capture exited ${status}; nothing was counted`);
    let capture: { runtime?: unknown; request?: unknown } | null = null;
    try {
      capture = JSON.parse(readFileSync(out, "utf8"));
    } catch {
      // No capture file, or not JSON: refused below.
    }
    if (!capture?.request || typeof capture.request !== "object")
      throw Error("The isolated surface capture wrote no request; nothing was counted");
    return capture as {
      runtime: { agentSdk: string; claudeCode: string };
      request: CapturedRequest;
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function countSurfaceTokens(
  apiKey: string,
  doFetch: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
  host: CaptureHost = hostCapture,
) {
  if (!apiKey.trim()) throw Error("Token-count instrument requires its authorized API key");
  const capture = await isolatedCapture(host);
  const counts: Array<{ group: TokenGroup; inputTokens: number }> = [];
  for (const entry of tokenGroupPayloads(capture.request)) {
    const response = await doFetch("https://api.anthropic.com/v1/messages/count_tokens", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(entry.body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw Error(`Token count failed for ${entry.group}: HTTP ${response.status}`);
    const value = (await response.json()) as { input_tokens?: unknown };
    if (!Number.isSafeInteger(value.input_tokens) || (value.input_tokens as number) < 0)
      throw Error("Missing actual token-count receipt");
    counts.push({ group: entry.group, inputTokens: value.input_tokens as number });
  }
  return {
    evidence: "provider-counted-installed-cli-surface",
    model: SURFACE_MODEL,
    runtime: capture.runtime,
    observedRequestSha: createHash("sha256").update(JSON.stringify(capture.request)).digest("hex"),
    rows: attributeTokenCounts(counts),
    method:
      "Ordered cumulative marginals: everything else, built-in definitions/deferred names, core MCP definitions/deferred names, bridge definitions/deferred names, then actual CLI skill listing. Shipped core tools are deferred name-only entries, not eight loaded schemas. Shared ToolSearch/placeholder definitions are counted with built-ins; server instructions remain in everything else. The final payload retains original tool order and message blocks; fragments are not independently tokenized and summed.",
    billingRoute: "API key for count_tokens only; no inference",
    countTokensAdditionalChargeUsd: 0,
    billingSource: "https://platform.claude.com/docs/en/build-with-claude/token-counting#pricing",
    limitations:
      "One fictional representative turn. CLI skill listing includes project and built-in CLI entries. Loopback capture changes authentication/endpoint only; it measures serialization, not subscription quota, cache hits or tool-use quality.",
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--out" || process.env.BRAIN_LIVE_EVAL !== "587") {
    throw Error(
      "Require the reviewed #587 protocol and BRAIN_LIVE_EVAL=587; usage: --out report.json",
    );
  }
  await Bun.write(
    args[1],
    JSON.stringify(await countSurfaceTokens(process.env.ANTHROPIC_API_KEY ?? ""), null, 2) + "\n",
  );
}
