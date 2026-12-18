/**
 * Runs inside `captureOffline` (tests/helpers/provider-history.ts): no network
 * but loopback, and a private /etc without managed Claude Code settings, which
 * would beat this probe's loopback model (#6119). Starts the installed Claude
 * runtime with a loopback model over the note-rule host, makes each planned
 * tool call once, and records what the runtime and the brain show afterwards
 * for `google-note-rule-native-claude.test.ts`, which asserts on it.
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { watchdogMs } from "../../../../scripts/test-deadlines";
import { nativeModelReply } from "../../../ui-backend-claude/tests/helpers/native-model-reply";
import { host, type NoteNativeOutcome, THREAD } from "./google-note-native-host";

/** The text of the tool result a request carries for `id`. */
function resultText(body: { messages?: { content?: unknown }[] }, id: string): string | null {
  for (const message of body.messages ?? []) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as {
      type?: string;
      tool_use_id?: string;
      content?: unknown;
    }[]) {
      if (block.type !== "tool_result" || block.tool_use_id !== id) continue;
      if (typeof block.content === "string") return block.content;
      if (Array.isArray(block.content))
        return (block.content as { text?: string }[]).map((part) => part.text ?? "").join("");
      return "";
    }
  }
  return null;
}

const scratchOut = process.argv[2]!;
const h = await host();
const voyage = join(h.brain, "notes/voyage.md");
const calls: { name: string; id: string; input: Record<string, unknown> }[] = [
  {
    name: "Write",
    id: "toolu_write",
    input: {
      file_path: join(h.brain, "notes/plan.md"),
      content: `Thread ${THREAD} has the plan.\n`,
    },
  },
  { name: "Read", id: "toolu_read", input: { file_path: voyage } },
  {
    name: "Edit",
    id: "toolu_edit",
    input: {
      file_path: voyage,
      old_string: "Ship provisioned.",
      new_string: `Ship provisioned; see thread ${THREAD}.`,
    },
  },
  {
    // Ids only in a valid source line: an ordinary write (#5126).
    name: "Write",
    id: "toolu_sourced",
    input: {
      file_path: join(h.brain, "notes/sourced.md"),
      content: `Ship provisioned.\n\nSource: Gmail, Penelope, 2026-07-12, "Voyage", thread ${THREAD}\n`,
    },
  },
  {
    name: "Bash",
    id: "toolu_bash",
    input: { command: `printf 'thread ${THREAD}\\n' >> notes/voyage.md` },
  },
  {
    // Looks outside the brain, reaches into it through `..`.
    name: "Write",
    id: "toolu_dotdot",
    input: {
      file_path: join(h.scratch, "../brain/notes/dotdot.md"),
      content: `Thread ${THREAD} has the plan.\n`,
    },
  },
  {
    // Looks outside the brain, reaches into it through a link.
    name: "Write",
    id: "toolu_link",
    input: {
      file_path: join(h.scratch, "notes-link/linked.md"),
      content: `Thread ${THREAD} has the plan.\n`,
    },
  },
  {
    name: "Write",
    id: "toolu_scratch",
    input: { file_path: join(h.scratch, "ids.txt"), content: `${THREAD}\n` },
  },
  {
    // The worker's own /tmp, not a directory the host names as shared: beyond the rule under the plan (#6062).
    name: "Write",
    id: "toolu_own",
    input: { file_path: join(h.own, "ids.md"), content: `Thread ${THREAD} has the plan.\n` },
  },
  {
    // Outside the worker's /tmp: its working directory, the brain, by another name (#6062).
    name: "Write",
    id: "toolu_proc",
    input: {
      file_path: "/proc/self/cwd/notes/proc.md",
      content: `Thread ${THREAD} has the plan.\n`,
    },
  },
  { name: "Bash", id: "toolu_grep", input: { command: `grep -rn ${THREAD} notes` } },
];
const files: Record<string, string> = {
  plan: join(h.brain, "notes/plan.md"),
  dotdot: join(h.brain, "notes/dotdot.md"),
  linked: join(h.brain, "notes/linked.md"),
  sourced: join(h.brain, "notes/sourced.md"),
  voyage,
  scratch: join(h.scratch, "ids.txt"),
  own: join(h.own, "ids.md"),
  proc: join(h.brain, "notes/proc.md"),
};
const bodies: { messages?: { content?: unknown }[] }[] = [];
let version: string | undefined;
let apiKeySource: string | undefined;
const origin = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    if (new URL(request.url).pathname !== "/v1/messages") return Response.json({});
    const body = (await request.json()) as {
      tools?: unknown[];
      messages?: { content?: unknown }[];
    };
    if (!body.tools?.length) return nativeModelReply();
    bodies.push(body);
    return nativeModelReply(calls[bodies.length - 1]);
  },
});
const timer = setTimeout(() => h.controller.abort(), watchdogMs(60000));
try {
  for await (const message of query({
    prompt: "Note the voyage plan.",
    options: {
      cwd: h.brain,
      settingSources: [],
      model: "claude-sonnet-4-6",
      maxTurns: calls.length + 2,
      permissionMode: "default",
      allowedTools: ["Read", "Write", "Edit", "Bash"],
      ...h.wiring,
      abortController: h.controller,
      env: {
        HOME: h.home,
        CLAUDE_CONFIG_DIR: join(h.home, ".claude"),
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        ANTHROPIC_BASE_URL: origin.url.origin,
        ANTHROPIC_API_KEY: "odysseus-offline-only-key",
        ANTHROPIC_AUTH_TOKEN: undefined,
        CLAUDE_CODE_OAUTH_TOKEN: undefined,
        CLAUDE_CODE_USE_BEDROCK: "",
        CLAUDE_CODE_USE_VERTEX: "",
        CLAUDE_CODE_USE_FOUNDRY: "",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    },
  }))
    if (message.type === "system" && message.subtype === "init") {
      version = message.claude_code_version;
      apiKeySource = message.apiKeySource;
    }
  const last = bodies.at(-1) ?? {};
  const outcome: NoteNativeOutcome = {
    version,
    apiKeySource,
    requests: bodies.length,
    calls: calls.length,
    answers: Object.fromEntries(calls.map(({ id }) => [id, resultText(last, id)])),
    files: Object.fromEntries(
      Object.entries(files).map(([name, path]) => [
        name,
        existsSync(path) ? readFileSync(path, "utf8") : null,
      ]),
    ),
  };
  writeFileSync(join(scratchOut, "requests.json"), JSON.stringify(outcome));
} finally {
  clearTimeout(timer);
  origin.stop(true);
  await h.close();
}
