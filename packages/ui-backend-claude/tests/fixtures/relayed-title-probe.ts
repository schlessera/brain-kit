/**
 * A new relayed session's title, from the selected native runtime (#5694).
 * The caller denies all external network and binds a scratch directory at the
 * worker's egress directory, as `relayed-runtime-traffic-probe.ts` does. The
 * turn's options come from the production assembly and its stream runs
 * through the production stream loop; only the launcher is replaced, with the
 * worker bootstrap's proxy environment pointing at a loopback recorder that
 * refuses every connection. The fake model answers a title-schema request
 * with a fixed title.
 */
import { query, renameSession, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WORKER_EGRESS_DIR } from "@schlessera/brain-host-runtime/internal";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/server";
import { createHistory } from "../../src/history.js";
import { createClaudeSdkTurn } from "../../src/sdk-options.js";
import { StreamAdapter } from "../../src/stream-adapter.js";
import { createTurnInput } from "../../src/turn-input.js";
import { WorkerLimitReporter } from "../../src/turn-reporting.js";
import { runTurnStream } from "../../src/turn-stream.js";
import { TurnFrames, TurnTerminal } from "../../src/turn-terminal.js";

export const PROBE_TITLE = "Harbour notice check";
export const PROBE_RENAME = "Penelope's loom";
const scratch = process.argv[2]!;
/**
 * `baseline`: no title request; `title`, `long` and `aliased` ask for one;
 * `absent` asks through an SDK without the request;
 * `rename` asks for one, resumes the session for a second turn and renames it.
 */
const scenario = process.argv[3] ?? "baseline";
const prompt =
  scenario === "long"
    ? `Odysseus pastes the harbour log. ${"Oar stroke logged. ".repeat(2_800)}`
    : "Odysseus checks the harbour notice.";
const connections: string[] = [];
const relayed: Array<{ turn: number; title: boolean; model: string; messages: number; session?: string; mentionsTitle: boolean }> = [];
let turnIndex = 0;
const recorder = createServer((request, response) => {
  connections.push(`${request.method} ${request.url}`);
  response.writeHead(403);
  response.end();
});
recorder.on("connect", (request, socket) => {
  connections.push(`CONNECT ${request.url}`);
  socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
});
await new Promise<void>((resolve) => recorder.listen(0, "127.0.0.1", resolve));
const proxyUrl = `http://127.0.0.1:${(recorder.address() as { port: number }).port}`;

function textReply(text: string, stream: boolean, usage: { input_tokens: number; output_tokens: number }): Response {
  const message = { id: "msg_ithaca", type: "message", role: "assistant", model: "claude-probe" };
  if (!stream)
    return Response.json({ ...message, content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage });
  const events = [
    { type: "message_start", message: { ...message, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: usage.input_tokens, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: usage.output_tokens } },
    { type: "message_stop" },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

const relay = Bun.serve({
  unix: join(WORKER_EGRESS_DIR, "inference.sock"),
  async fetch(request) {
    const raw = await request.text();
    const body = JSON.parse(raw) as { stream?: boolean; model: string; messages: unknown[]; output_config?: { format?: unknown }; output_format?: unknown };
    // The runtime's title helper asks for a JSON object with one `title`.
    const title = JSON.stringify(body.output_config?.format ?? body.output_format ?? "").includes('"title"');
    const session = title ? /<session>\n([\s\S]*)\n<\/session>/.exec(raw.replace(/\\n/g, "\n"))?.[1] : undefined;
    relayed.push({ turn: turnIndex, title, model: body.model, messages: body.messages.length, ...(session !== undefined ? { session } : {}),
      mentionsTitle: raw.includes(PROBE_TITLE) });
    return title
      ? textReply(JSON.stringify({ title: PROBE_TITLE }), body.stream === true, { input_tokens: 7, output_tokens: 5 })
      : textReply("Done.", body.stream === true, { input_tokens: 1, output_tokens: 1 });
  },
});
const brainPath = join(scratch, "ithaca"), home = join(scratch, "home");
mkdirSync(brainPath, { recursive: true });
mkdirSync(home);
process.env.HOME = home;
process.env.CLAUDE_CONFIG_DIR = home;
const emitted: ServerMessage[] = [];
const activity: Array<{ kind?: string }> = [];
const logged: string[] = [];
const bridge = {
  emit(message: ServerMessage) { emitted.push(message); },
  activity(event: { kind?: string }) { activity.push(event); },
  checkpointPermission() {},
  async requestPermission() { return { behavior: "allow" as const }; },
};
const aliased = "vendor/odysseus-small";
const proxyEnv = { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, http_proxy: proxyUrl,
  https_proxy: proxyUrl, all_proxy: proxyUrl, NO_PROXY: "", no_proxy: "" };
let sessionId: string | undefined;
let modelUsage: unknown;
let pinned: string | undefined;

/** One turn through the production stream loop; `resume` continues an earlier session. */
async function runTurn(turnPrompt: string, resume?: string): Promise<void> {
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), 60_000);
  const turn = createClaudeSdkTurn({
    backend: { brainPath },
    req: { prompt: turnPrompt, sessionId: resume, signal: abortController.signal, turnBudgetMs: 45_000, bridge } as never,
    hostInference: { proxyDir: WORKER_EGRESS_DIR },
    turnEnvironment: { HOME: home, CLAUDE_CONFIG_DIR: home, PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
    profile: { id: "claude", label: "Claude", model: scenario === "aliased" ? aliased : "claude-haiku-4-5",
      billing: "subscription", requiredEnvKeys: [],
      // An Anthropic-compatible proxy's profile maps every model alias to its own model.
      buildEnv: (): Record<string, string> => scenario === "aliased"
        ? { ANTHROPIC_DEFAULT_OPUS_MODEL: aliased, ANTHROPIC_DEFAULT_SONNET_MODEL: aliased,
            ANTHROPIC_DEFAULT_HAIKU_MODEL: aliased, CLAUDE_CODE_SUBAGENT_MODEL: aliased }
        : {} },
    abortController, allowedTools: [], confirmPatterns: [],
    turnLock: { acquire: () => undefined, release: () => undefined } as never, log() {},
  });
  pinned = turn.options.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
  const input = createTurnInput(turn.prompt);
  const frames = new TurnFrames(bridge as never, resume ?? null);
  const terminal = new TurnTerminal({ frames, hostSignal: abortController.signal, abortController,
    startedAt: Date.now(), pendingFailure: () => null });
  try {
    const cli = query({ prompt: input.messages, options: { ...turn.options, maxTurns: 3,
      spawnClaudeCodeProcess: (spawnInput) => spawn(spawnInput.command, spawnInput.args, { cwd: spawnInput.cwd,
        env: { ...spawnInput.env, ...proxyEnv }, signal: spawnInput.signal, stdio: ["pipe", "pipe", "pipe"] }),
    } });
    const observed = (async function* () {
      for await (const message of cli) {
        if (message.type === "result" && !resume) modelUsage = (message as { modelUsage?: unknown }).modelUsage;
        yield message as SDKMessage;
      }
    })();
    // The runner hands the stream loop the SDK query itself; the probe's
    // observing wrapper carries the query's untyped title request along.
    await runTurnStream({
      // `absent` stands for an SDK without the request.
      stream: (scenario === "absent" ? observed
        : Object.assign(observed, { generateSessionTitle: (cli as { generateSessionTitle?: Function }).generateSessionTitle?.bind(cli) })) as never,
      input, adapter: new StreamAdapter(undefined, { subscriptionAuth: true }), frames, terminal,
      req: { sessionId: resume }, backendId: "claude", profileId: "claude", account: Promise.resolve(undefined),
      reportActivity: () => {}, reportRuntime: () => {}, runtimeRequirements: [], probedVersion: undefined,
      turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool: () => {}, close: () => {} } as never,
      limits: new WorkerLimitReporter(() => {}), observeAnswerText: undefined, abortController, ackGrace: {},
      adoptSessionId: (id) => { sessionId = id; },
      ...(scenario === "baseline" || resume ? {} : { sessionTitle: { prompt: turnPrompt, log: (_level, message) => { logged.push(message); } } }),
    });
  } finally {
    clearTimeout(timer);
    await turn.finishWorker();
  }
}

try {
  await runTurn(prompt);
  if (scenario === "rename" && sessionId) {
    turnIndex = 1;
    await runTurn("Penelope asks what the notice said.", sessionId);
  }
} finally {
  // A connection opened while the runtime exits still reaches the recorder (see the traffic probe).
  await Bun.sleep(500);
  recorder.close();
  relay.stop(true);
}
const history = createHistory({ brainPath });
const listed = async () => (await history.listSessions()).map((session) => session.title);
const titled = await listed();
if (scenario === "rename" && sessionId) await renameSession(sessionId, PROBE_RENAME, { dir: brainPath });
const projects = join(home, "projects");
const transcriptEntries = readdirSync(projects).flatMap((dir) =>
  readdirSync(join(projects, dir)).filter((file) => file.endsWith(".jsonl")).flatMap((file) =>
    readFileSync(join(projects, dir, file), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)));
writeFileSync(join(scratch, "result.json"), JSON.stringify({
  scenario, prompt: prompt.length > 200 ? `${prompt.slice(0, 200)}… (${prompt.length} characters)` : prompt,
  results: emitted.filter((message) => message.type === "result").length,
  sessionId, connections, relayed, modelUsage, logged,
  titled, renamed: scenario === "rename" ? await listed() : undefined,
  titleEntries: transcriptEntries.filter((entry) => typeof entry.type === "string" && /title/.test(entry.type))
    .map(({ type, aiTitle, customTitle }) => ({ type, aiTitle, customTitle })),
  titleUsage: activity.filter((event) => event.kind === "claude_title_usage"),
  pinned,
}, null, 2));
