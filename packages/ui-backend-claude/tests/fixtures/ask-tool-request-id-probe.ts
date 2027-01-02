/**
 * Runs inside `captureOffline` (tests/helpers/provider-history.ts): no network
 * but loopback, and a private /etc without managed Claude Code settings, which
 * would beat this probe's loopback model (#6119). Starts the REAL Claude Code
 * CLI the lockfile installs against a scripted model on loopback, once for the
 * four ask tools and once for a subagent's Gmail call, and records what the
 * runtime and the host bridge saw for `ask-tool-request-id.test.ts`.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";

import { createBrainUiMcpServer } from "../../src/ask-user-tool";
import { StreamAdapter } from "../../src/stream-adapter";
import {
  AGENT_ID,
  type AskToolOutcome,
  CALLS,
  CHILD_ID,
  GMAIL,
  type PlannedCall,
} from "./ask-tool-request-id-calls";

function sse(events: unknown[]): Response {
  const body = events
    .map(
      (event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function reply(block: unknown, stopReason: string, delta?: unknown): Response {
  return sse([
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
    { type: "content_block_start", index: 0, content_block: block },
    ...(delta ? [{ type: "content_block_delta", index: 0, delta }] : []),
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ]);
}

/** The installed CLI's own report of where its key came from, from each turn's init message. */
function keySource(message: SDKMessage, into: string[]): void {
  if (message.type === "system" && message.subtype === "init") into.push(message.apiKeySource);
}

const out = process.argv[2]!;
let pending: PlannedCall[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (new URL(req.url).pathname !== "/v1/messages") return Response.json({});
    const body = (await req.json()) as { tools?: Array<{ name: string }> };
    const names = (body.tools ?? []).map((t) => t.name);
    const next = pending[0];
    // Side requests (titles, summaries) offer no tools; answer them plainly.
    if (!next || !names.includes(next.name))
      return reply({ type: "text", text: "" }, "end_turn", { type: "text_delta", text: "ok" });
    pending.shift();
    return reply({ type: "tool_use", id: next.id, name: next.name, input: {} }, "tool_use", {
      type: "input_json_delta",
      partial_json: JSON.stringify(next.input),
    });
  },
});

const apiKeySources: string[] = [];

/** Each ask tool, called once by the model with a known tool_use id: the ids the bridge saw. */
async function ask(): Promise<AskToolOutcome["ask"]> {
  pending = [...CALLS];
  const seen: Array<{ tool: string; requestId: string }> = [];
  const mcp = createBrainUiMcpServer({
    askUser: async (requestId, questions) => {
      seen.push({ tool: "ask_user", requestId });
      return { answers: { [questions[0]!.question]: "Ithaca" } };
    },
    askUserList: async (requestId) => {
      seen.push({ tool: "ask_user_list", requestId });
      return { answers: { oars: "Aboard", wine: "Missing" } };
    },
    askUserRank: async (requestId) => {
      seen.push({ tool: "ask_user_rank", requestId });
      return { order: ["scheria", "aeolia"], unchanged: false };
    },
    askUserForm: async (requestId) => {
      seen.push({ tool: "ask_user_form", requestId });
      return { answers: { course: "Coast" } };
    },
  });
  const home = mkdtempSync(join(tmpdir(), "ask-request-id-"));
  const toolUses: string[] = [];
  let resultSubtype: string | undefined;
  try {
    const stream = query({
      prompt: "Ask the planned questions.",
      options: {
        cwd: home,
        settingSources: [],
        maxTurns: CALLS.length + 2,
        model: "claude-sonnet-4-6",
        allowedTools: CALLS.map((c) => c.name),
        mcpServers: { "brain-ui": mcp },
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
          CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-oat01-${"o".repeat(95)}AA`,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      },
    }) as AsyncIterable<SDKMessage>;
    for await (const message of stream) {
      keySource(message, apiKeySources);
      if (message.type === "assistant") {
        for (const part of message.message.content) {
          if (part.type === "tool_use") toolUses.push(part.id);
        }
      }
      if (message.type === "result") {
        resultSubtype = message.subtype;
        break;
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return { resultSubtype, toolUses, seen };
}

/** A real Claude subagent's Gmail call: the ids the Google host and the stream saw. */
async function gmail(): Promise<AskToolOutcome["gmail"]> {
  pending = [
    {
      id: AGENT_ID,
      name: "Agent",
      input: {
        description: "Read the loom mail",
        subagent_type: "loom-reader",
        prompt: "Search for the loom mail.",
      },
    },
    { id: CHILD_ID, name: GMAIL, input: { query: "loom", view: "structured" } },
  ];
  const seen: Array<{ call: unknown; sourceToolUseId: string | undefined }> = [];
  const mcp = createBrainUiMcpServer({
    google: {
      google: async (call, sourceToolUseId) => {
        seen.push({ call, sourceToolUseId });
        return {
          ok: false,
          tool: call.tool,
          error: {
            code: "approval_denied",
            reason: "denied",
            message: "Penelope declined the read.",
          },
        };
      },
    },
  });
  const home = mkdtempSync(join(tmpdir(), "gmail-child-id-"));
  const adapter = new StreamAdapter();
  const frames: ServerMessage[] = [];
  let resultSubtype: string | undefined;
  try {
    const stream = query({
      prompt: "Ask the loom-reader to search the mail.",
      options: {
        cwd: home,
        settingSources: [],
        maxTurns: 4,
        model: "claude-sonnet-4-6",
        // The installed CLI offers Agent to the model but uses Task in its
        // permission rules. Explicit local grants avoid its remote classifier.
        permissionMode: "default",
        allowedTools: ["Agent", "Task", GMAIL],
        agents: {
          "loom-reader": {
            description: "Reads Penelope's loom mail",
            prompt: "Search the loom mail once.",
            tools: [GMAIL],
            maxTurns: 3,
          },
        },
        mcpServers: { "brain-ui": mcp },
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
          CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-oat01-${"o".repeat(95)}AA`,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
      },
    });
    for await (const message of stream) {
      keySource(message, apiKeySources);
      frames.push(...adapter.adapt(message));
      if (message.type === "result") resultSubtype = message.subtype;
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return {
    resultSubtype,
    pending: [...pending],
    steps: frames.filter((frame) => frame.type === "tool_use_start" && frame.toolName === GMAIL),
    seen,
  };
}

/** One scenario's outcome, or what stopped it, so the other still runs. */
async function settle<T extends object>(
  run: () => Promise<T>,
  empty: T,
): Promise<T & { error?: string }> {
  try {
    return await run();
  } catch (error) {
    return { ...empty, error: String((error as Error)?.stack ?? error) };
  }
}

try {
  const outcome: AskToolOutcome = {
    ask: await settle(ask, { toolUses: [], seen: [] }),
    gmail: await settle(gmail, { pending: [], steps: [], seen: [] }),
    apiKeySources,
  };
  writeFileSync(join(out, "requests.json"), JSON.stringify(outcome));
} finally {
  server.stop(true);
}
