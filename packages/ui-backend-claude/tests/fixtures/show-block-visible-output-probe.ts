/** Installed CLI/SDK against a scripted loopback model, isolated by the caller's offline network namespace (#6030). */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { DEFAULT_PROFILES } from "../../src/profiles.js";
import { createClaudeSdkTurn } from "../../src/sdk-options.js";
import { SHOW_BLOCK_TOOL_NAME } from "../../src/show-block-tool.js";
import { StreamAdapter } from "../../src/stream-adapter.js";
import { createTurnLockBinding } from "../../src/turn-lock.js";
import type { HistoryCapture } from "../../../../tests/helpers/provider-history.js";
import {
  createFixtureWorkerStartupView,
  prepareFixtureWorkerSandbox,
} from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";

const scratch = process.argv[2]!;
/** The shipped default profile's model, so the runtime sends the request shape production sends. */
const MODEL = DEFAULT_PROFILES[0]!.model!;
const SUMMARY = "Odysseus reached Ithaca at dawn; Penelope's loom is finished.";
const AFTERWORD = "Telemachus keeps the watch.";

/**
 * Each scenario's turn 0: the model writes its whole answer as text, then
 * makes one last tool call, then ends the turn with nothing more to say.
 * `block`: the last call is `show_block` (suggestion chips) and the closing
 * response has no content at all. `blank`: the closing response is one empty
 * text block. `thinking`: it is thinking alone, as an adaptive-thinking model
 * ends. The controls the runtime still asks to continue after: `read`, whose
 * last call is `Read`, and `refused`, whose `show_block` call is refused, so
 * no block was drawn.
 */
const SCENARIOS = ["block", "blank", "thinking", "read", "refused"] as const;
type Scenario = (typeof SCENARIOS)[number];

interface VisibleOutputCapture extends HistoryCapture {
  text: string[];
  results: { tool_use_id: string; is_error?: boolean }[];
  version?: string;
  terminalTools?: string;
}

function sse(id: string, model: string, content: any[], stop: "tool_use" | "end_turn"): Response {
  const events: any[] = [
    {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 0 },
      },
    },
  ];
  content.forEach((block, index) =>
    events.push(
      {
        type: "content_block_start",
        index,
        content_block:
          block.type === "tool_use"
            ? { ...block, input: {} }
            : block.type === "thinking"
              ? { type: "thinking", thinking: "", signature: "" }
              : { type: "text", text: "" },
      },
      ...(block.type === "tool_use"
        ? [{ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }]
        : block.type === "thinking"
          ? [
              { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } },
              { type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } },
            ]
          : block.text
            ? [{ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } }]
            : []),
      { type: "content_block_stop", index },
    ),
  );
  events.push(
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  );
  return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

async function runScenario(scenario: Scenario): Promise<VisibleOutputCapture> {
  const brain = join(scratch, `brain-${scenario}`),
    home = join(scratch, `home-${scenario}`);
  mkdirSync(join(brain, "notes"), { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(brain, "notes/raft.md"), "Odysseus repairs the raft.\n");
  const capture: VisibleOutputCapture = { sessions: [], exchanges: [], appends: [], text: [], results: [] };
  let turnIndex = 0,
    step = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path !== "/v1/messages") return Response.json({});
      const raw = await request.text(),
        body = JSON.parse(raw);
      const main = body.tools?.some((tool: any) => tool.name === SHOW_BLOCK_TOOL_NAME) === true;
      const call =
        scenario === "read"
          ? { type: "tool_use", id: "toolu_ithaca_last", name: "Read", input: { file_path: join(brain, "notes/raft.md") } }
          : {
              type: "tool_use",
              id: "toolu_ithaca_last",
              name: SHOW_BLOCK_TOOL_NAME,
              input: {
                block: { kind: "suggestions", items: scenario === "refused" ? [] : [{ label: "Who keeps the watch tonight?" }] },
              },
            };
      // Turn 0: the answer and its last call, then an end with nothing visible, then (only if
      // the runtime asks to continue) the answer written again. Turn 1: a short reply.
      const content: any[] = !main
        ? [{ type: "text", text: JSON.stringify({ title: "Odysseus reaches Ithaca" }) }]
        : turnIndex === 1
          ? [{ type: "text", text: AFTERWORD }]
          : step === 0
            ? [{ type: "text", text: SUMMARY }, call]
            : step === 1
              ? scenario === "blank"
                ? [{ type: "text", text: "" }]
                : scenario === "thinking"
                  ? [{ type: "thinking", thinking: "The answer and its chips are complete.", signature: "sig-ithaca" }]
                  : []
              : [{ type: "text", text: SUMMARY }];
      const stop = main && turnIndex === 0 && step === 0 ? "tool_use" : "end_turn";
      if (main && turnIndex === 0) step++;
      capture.exchanges.push({ turn: turnIndex, path, raw, main, answer: { role: "assistant", content } });
      return sse(`msg_ithaca_${capture.exchanges.length}`, body.model ?? MODEL, content, stop);
    },
  });
  try {
    let sessionId: string | undefined;
    for (turnIndex = 0; turnIndex < 2; turnIndex++) {
      const controller = new AbortController();
      const sandbox = prepareFixtureWorkerSandbox(brain, { profile: "governed", areas: [] });
      const view = createFixtureWorkerStartupView(brain);
      const lock = createTurnLockBinding({
        turn: { ended: false, pendingReleases: new Map() },
        writeLock: createKeyedLock(),
        lockWaitMs: 1000,
        log() {},
      });
      const turn = createClaudeSdkTurn({
        backend: { brainPath: brain },
        req: {
          prompt: turnIndex === 0 ? "Tell me how the voyage ended." : "Who keeps the watch?",
          sessionId,
          turnId: `ithaca-${scenario}-${turnIndex}`,
          signal: controller.signal,
          workerSandbox: sandbox,
          workerStartupView: view,
          applicationAuthority: "server",
          bridge: {
            emit() {},
            checkpointPermission() {},
            async requestPermission() {
              return { behavior: "allow" as const };
            },
          },
        } as never,
        profile: {
          id: "fixture",
          label: "Fixture",
          model: MODEL,
          billing: "api",
          requiredEnvKeys: [],
          buildEnv: () => ({
            HOME: home,
            CLAUDE_CONFIG_DIR: join(home, ".claude"),
            ANTHROPIC_BASE_URL: server.url.origin,
            ANTHROPIC_API_KEY: "offline-odysseus",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
          }),
        },
        abortController: controller,
        allowedTools: ["Read"],
        confirmPatterns: [],
        turnLock: lock,
        log() {},
      });
      capture.terminalTools ??= turn.options.env?.CLAUDE_CODE_TERMINAL_MCP_TOOLS;
      const adapter = new StreamAdapter();
      let text = "";
      const timer = setTimeout(() => controller.abort(), watchdogMs(60_000));
      try {
        let success = false;
        for await (const message of query({ prompt: turn.prompt, options: turn.options })) {
          if (message.type === "system" && message.subtype === "init")
            capture.version ??= message.claude_code_version;
          for (const frame of adapter.adapt(message)) if (frame.type === "text_delta") text += frame.text;
          if (message.type === "assistant")
            for (const block of message.message.content)
              if (block.type === "text") turn.observeAnswerText(block.text);
          if (message.type === "user" && Array.isArray(message.message.content))
            for (const block of message.message.content)
              if (block.type === "tool_result") {
                capture.results.push({ tool_use_id: block.tool_use_id, is_error: block.is_error });
                lock.releaseForTool(block.tool_use_id);
              }
          if (message.type === "result") {
            if (message.subtype !== "success") throw new Error(JSON.stringify(message));
            sessionId = message.session_id;
            success = true;
          }
        }
        if (!success || !sessionId) throw new Error("Missing successful SDK session result");
        capture.sessions.push(sessionId);
        capture.text.push(text);
      } finally {
        clearTimeout(timer);
        await turn.finishWorker();
        lock.close();
        view.cleanup();
      }
    }
    return capture;
  } finally {
    server.stop(true);
  }
}

const captures: Record<string, VisibleOutputCapture> = {};
for (const scenario of SCENARIOS) captures[scenario] = await runScenario(scenario);
writeFileSync(join(scratch, "requests.json"), JSON.stringify(captures));
