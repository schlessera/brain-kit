/**
 * Runs inside `captureOffline` (tests/helpers/provider-history.ts): no network
 * but loopback, and a private /etc without managed Claude Code settings. Starts
 * the REAL Claude Code CLI the lockfile installs against a scripted model on
 * loopback, with this backend's ask tool and its deferred-question guard and
 * backstop (#5691), and records what the runtime did for
 * `ask-deferral-runtime.test.ts`.
 *
 * - `clean`: the model asks, the ask defers, the model ends its own turn with
 *   text; the session is resumed with the answer message.
 * - `backstop`: the model asks with a slow sibling in the same message, the
 *   ask defers, and the model calls a tool anyway.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import { addAskDeferralBackstop, createAskDeferral } from "../../src/ask-deferral";
import { createBrainUiMcpServer } from "../../src/ask-user-tool";

const ASK = "mcp__brain-ui__ask_user";
const SLOW = "mcp__odysseus__slow";
const ANSWER =
  'Answer to your earlier question (toolu_ask_1, ask_user):\n{"answers":{"q1":"Ithaca"}}';

type Step = Array<{ id: string; name: string; input: unknown }> | string;

function sse(events: unknown[]): Response {
  const body = events
    .map(
      (event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function reply(step: Step): Response {
  const blocks =
    typeof step === "string"
      ? [{ block: { type: "text", text: "" }, delta: { type: "text_delta", text: step } }]
      : step.map((call) => ({
          block: { type: "tool_use", id: call.id, name: call.name, input: {} },
          delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
        }));
  const events: unknown[] = [
    {
      type: "message_start",
      message: {
        id: `msg_${crypto.randomUUID()}`,
        type: "message",
        role: "assistant",
        model: "claude-probe",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
  ];
  blocks.forEach(({ block, delta }, index) => {
    events.push({ type: "content_block_start", index, content_block: block });
    events.push({ type: "content_block_delta", index, delta });
    events.push({ type: "content_block_stop", index });
  });
  events.push(
    {
      type: "message_delta",
      delta: { stop_reason: typeof step === "string" ? "end_turn" : "tool_use", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  );
  return sse(events);
}

const QUESTION = {
  questions: [
    {
      question: "Which harbour first?",
      header: "Harbour",
      multiSelect: false,
      options: [
        { label: "Ithaca", description: "Home" },
        { label: "Pylos", description: "Nestor’s court" },
      ],
    },
  ],
};

const out = process.argv[2]!;
let script: Step[] = [];
/** Every main-thread model request body, in order. */
let requests: Array<{ messages: unknown[] }> = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (new URL(req.url).pathname !== "/v1/messages") return Response.json({});
    const body = (await req.json()) as { tools?: Array<{ name: string }>; messages: unknown[] };
    // Side requests (titles, summaries) offer no tools; answer them plainly.
    if (!(body.tools ?? []).some((t) => t.name === ASK)) return reply("side");
    requests.push({ messages: body.messages });
    return reply(script.shift() ?? "done");
  },
});

export interface Scenario {
  error?: string;
  apiKeySources: string[];
  /** Model requests in the asking turn, and in the answer turn. */
  turnRequests: number[];
  results: Array<{ subtype?: string; isError?: boolean }>;
  settlements: unknown[];
  slowRuns: string[];
  /** Every tool result the runtime sent back, by tool_use id, from the last request of each turn. */
  toolResults: Record<string, string>;
  transcript: string;
  /** The asking turn's last request and the answer turn's first, as sent. */
  askTurnLast?: unknown[];
  answerTurnFirst?: unknown[];
}

function text(content: unknown): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

async function scenario(name: "clean" | "backstop"): Promise<Scenario> {
  requests = [];
  script =
    name === "clean"
      ? [
          [{ id: "toolu_ask_1", name: ASK, input: QUESTION }],
          "I will wait for your answer.",
          "Ithaca it is.",
        ]
      : [
          [
            { id: "toolu_ask_1", name: ASK, input: QUESTION },
            { id: "toolu_slow_1", name: SLOW, input: { ms: 300 } },
          ],
          [{ id: "toolu_slow_2", name: SLOW, input: { ms: 1 } }],
          "never sent",
        ];
  const deferral = createAskDeferral();
  const settlements: unknown[] = [];
  const slowRuns: string[] = [];
  const brainUi = createBrainUiMcpServer({
    askUser: (requestId, questions) =>
      deferral.ask(requestId, async (options) => {
        const result = options.deferrable
          ? ({ deferred: true } as const)
          : { answers: { [questions[0]!.question]: "Ithaca" } };
        settlements.push({ requestId, options, result });
        return result;
      }),
  });
  const odysseus = createSdkMcpServer({
    name: "odysseus",
    version: "0.1.0",
    alwaysLoad: true,
    tools: [
      tool("slow", "Wait a moment.", { ms: z.number() }, async ({ ms }, extra) => {
        await Bun.sleep(ms);
        slowRuns.push(String((extra as { _meta?: Record<string, unknown> })?._meta?.["claudecode/toolUseId"] ?? ms));
        return { content: [{ type: "text", text: "rested" }] };
      }),
    ],
  });
  const home = mkdtempSync(join(tmpdir(), `ask-deferral-${name}-`));
  const options: Options = {
    cwd: home,
    settingSources: [],
    maxTurns: 6,
    model: "claude-sonnet-4-6",
    allowedTools: [ASK, SLOW],
    mcpServers: { "brain-ui": brainUi, odysseus },
    hooks: { PreToolUse: [{ hooks: [deferral.hooks.preToolUse] }] },
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
      CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-oat01-${"o".repeat(95)}AA`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
  };
  addAskDeferralBackstop(options, deferral);
  const apiKeySources: string[] = [];
  const results: Scenario["results"] = [];
  const turnRequests: number[] = [];
  let sessionId = "";
  const turn = async (prompt: string, resume?: string) => {
    const before = requests.length;
    for await (const message of query({
      prompt,
      options: { ...options, ...(resume ? { resume } : {}) },
    }) as AsyncIterable<SDKMessage>) {
      if (message.type === "system" && message.subtype === "init")
        apiKeySources.push(message.apiKeySource);
      if ("session_id" in message && message.session_id) sessionId = message.session_id;
      if (message.type === "result")
        results.push({ subtype: message.subtype, isError: message.is_error });
    }
    turnRequests.push(requests.length - before);
  };
  try {
    await turn("Ask me where to sail.");
    const askTurnLast = requests.at(-1)?.messages;
    if (name === "clean") await turn(ANSWER, sessionId);
    const answerTurnFirst = name === "clean" ? requests[turnRequests[0]!]?.messages : undefined;
    const projects = join(home, ".claude", "projects");
    const transcript = readdirSync(projects)
      .flatMap((dir) => readdirSync(join(projects, dir)).map((file) => join(projects, dir, file)))
      .filter((file) => file.endsWith(".jsonl"))
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    const toolResults: Record<string, string> = {};
    for (const request of requests)
      for (const message of request.messages as Array<{ content?: unknown }>)
        if (Array.isArray(message.content))
          for (const block of message.content as Array<Record<string, unknown>>)
            if (block.type === "tool_result")
              toolResults[String(block.tool_use_id)] = text(block.content);
    return {
      apiKeySources,
      turnRequests,
      results,
      settlements,
      slowRuns,
      toolResults,
      transcript,
      askTurnLast,
      ...(answerTurnFirst ? { answerTurnFirst } : {}),
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function settle(name: "clean" | "backstop"): Promise<Scenario> {
  try {
    return await scenario(name);
  } catch (error) {
    return {
      error: String((error as Error)?.stack ?? error),
      apiKeySources: [],
      turnRequests: [],
      results: [],
      settlements: [],
      slowRuns: [],
      toolResults: {},
      transcript: "",
    };
  }
}

try {
  const outcome = { clean: await settle("clean"), backstop: await settle("backstop") };
  writeFileSync(join(out, "requests.json"), JSON.stringify(outcome));
} finally {
  server.stop(true);
}
