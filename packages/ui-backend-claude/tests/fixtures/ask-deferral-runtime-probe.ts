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
 * - `followUp`: a message is sent while the model is still choosing to ask,
 *   so the runtime hands it over beside the deferred result, and the model
 *   answers that message with a tool (#6498).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import { addAskDeferralBackstop, createAskDeferral } from "../../src/ask-deferral";
import { createBrainUiMcpServer } from "../../src/ask-user-tool";
import { createTurnInput, userMessage, type TurnInput } from "../../src/turn-input";

const ASK = "mcp__brain-ui__ask_user";
const SLOW = "mcp__odysseus__slow";
/** The message the owner sends before the model asks. */
const STEER = "Also count the oars before we sail.";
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
/** Holds the reply to the main request with this index until it is released. */
let hold: { index: number; arrived: () => void; release: Promise<void> } | undefined;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (new URL(req.url).pathname !== "/v1/messages") return Response.json({});
    const body = (await req.json()) as { tools?: Array<{ name: string }>; messages: unknown[] };
    // Side requests (titles, summaries) offer no tools; answer them plainly.
    if (!(body.tools ?? []).some((t) => t.name === ASK)) return reply("side");
    const index = requests.push({ messages: body.messages }) - 1;
    const step = script.shift() ?? "done";
    if (hold?.index === index) {
      hold.arrived();
      await hold.release;
    }
    return reply(step);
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
  /** The request after the ask carried the deferred result and the steering message. */
  steeredWith?: boolean;
}

function text(content: unknown): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

async function scenario(name: "clean" | "backstop" | "followUp"): Promise<Scenario> {
  requests = [];
  hold = undefined;
  script =
    name === "clean"
      ? [
          [{ id: "toolu_ask_1", name: ASK, input: QUESTION }],
          "I will wait for your answer.",
          "Ithaca it is.",
        ]
      : name === "followUp"
        ? [
            [{ id: "toolu_ask_1", name: ASK, input: QUESTION }],
            [{ id: "toolu_slow_1", name: SLOW, input: { ms: 1 } }],
            "Twelve oars, and I will still wait for your answer.",
          ]
        : [
          [
            { id: "toolu_ask_1", name: ASK, input: QUESTION },
            { id: "toolu_slow_1", name: SLOW, input: { ms: 300 } },
          ],
            [{ id: "toolu_slow_2", name: SLOW, input: { ms: 1 } }],
            "never sent",
          ];
  /** The steered turn's input, which says whether its message was taken in yet. */
  let steered: TurnInput | undefined;
  const deferral = createAskDeferral(() => steered?.undelivered() ?? false);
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
  /** One turn whose input stays open, with `STEER` sent while the model chooses to ask. */
  const steeredTurn = async () => {
    const before = requests.length;
    const input = createTurnInput(() =>
      (async function* () {
        yield userMessage("Ask me where to sail.");
      })(),
    );
    steered = input;
    let arrived!: () => void;
    const asking = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let release!: () => void;
    hold = { index: before, arrived, release: new Promise<void>((resolve) => (release = resolve)) };
    let queued!: () => void;
    const read = new Promise<void>((resolve) => (queued = resolve));
    const run = (async () => {
      for await (const message of query({
        prompt: input.messages,
        options,
      }) as AsyncIterable<SDKMessage>) {
        input.observe(message);
        const frame = message as unknown as { type?: string; state?: string };
        if (frame.type === "command_lifecycle" && frame.state === "queued") queued();
        if (message.type === "system" && message.subtype === "init")
          apiKeySources.push(message.apiKeySource);
        if ("session_id" in message && message.session_id) sessionId = message.session_id;
        if (message.type === "result") {
          results.push({ subtype: message.subtype, isError: message.is_error });
          if (!input.settle().continues) input.close();
        }
      }
    })();
    // The model is still writing the step that asks; the runtime reads the message first.
    await asking;
    input.push(STEER);
    await read;
    release();
    await run;
    turnRequests.push(requests.length - before);
  };
  try {
    if (name === "followUp") await steeredTurn();
    else await turn("Ask me where to sail.");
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
      ...(name === "followUp"
        ? {
            steeredWith:
              JSON.stringify(requests[1]?.messages ?? []).includes(STEER) &&
              JSON.stringify(requests[1]?.messages ?? []).includes("toolu_ask_1"),
          }
        : {}),
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function settle(name: "clean" | "backstop" | "followUp"): Promise<Scenario> {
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
  const outcome = {
    clean: await settle("clean"),
    backstop: await settle("backstop"),
    followUp: await settle("followUp"),
  };
  writeFileSync(join(out, "requests.json"), JSON.stringify(outcome));
} finally {
  server.stop(true);
}
