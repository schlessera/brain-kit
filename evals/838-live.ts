// Explicit opt-in only. Keep the two follow-ups serialized in one external directory.
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, isAbsolute } from "node:path";
import { hash, shipped } from "./838-lean";
import { createJevClient, type JevRequest } from "../packages/core/src/lib/jev";
import { z } from "zod";

export const currentModel = "claude-sonnet-5-5";
export const choiceModel = "jev-1.13.0";
const attempt = z.object({
  issue: z.number().int().positive(),
  model: z.string(),
  usd: z.number().nonnegative(),
});
type Attempt = z.infer<typeof attempt>;
export function checkSpend(prior: Attempt[], next: Attempt) {
  attempt.parse(next);
  const sum = (rows: Attempt[]) => rows.reduce((n, r) => n + attempt.parse(r).usd, 0);
  if (
    next.usd <= 0 ||
    sum(prior) + next.usd > 150 ||
    sum(prior.filter((r) => r.issue === next.issue)) + next.usd > 15
  )
    throw new Error("Next dispatch exceeds the authorized limit");
}

export function subscription(env: NodeJS.ProcessEnv) {
  // Allowlist, never forward the Jev credential, API keys or auth tokens.
  return { HOME: env.HOME, CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR, PATH: env.PATH };
}

export function live(issue: 1569 | 1579, inputHash: string) {
  const scratch = process.env.EVAL_SCRATCH;
  const key = process.env.TYPESAFE_API_KEY?.trim();
  if (!scratch || !isAbsolute(scratch) || !key)
    throw new Error("Live runner needs external scratch and Jev access");
  const home = realpathSync(scratch);
  const repo = dirname(import.meta.dir);
  if (!relative(repo, home).startsWith("../") || !existsSync(join(home, "bin/brain")))
    throw new Error("Use a protected product-only copy outside the checkout");
  const env = subscription(process.env);
  const auth = Bun.spawnSync(["claude", "auth", "status", "--json"], { cwd: home, env });
  if (
    auth.exitCode !== 0 ||
    !z
      .object({
        loggedIn: z.literal(true),
        authMethod: z.literal("claude.ai"),
        subscriptionType: z.string().min(1),
      })
      .safeParse(JSON.parse(auth.stdout.toString())).success
  )
    throw new Error("Claude subscription access not confirmed");
  const usage = join(home, "usage.jsonl");
  const jevMax = z.coerce.number().positive().parse(process.env.EVAL_JEV_MAX_USD);
  // One line per physical attempt. A crash or missing usage retains the full bound.
  function reserve(model: string, usd: number) {
    const next = { model, issue, usd };
    const prior = existsSync(usage)
      ? readFileSync(usage, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => attempt.parse(JSON.parse(line)))
      : [];
    checkSpend(prior, next);
    appendFileSync(usage, JSON.stringify(next) + "\n", { mode: 0o600 });
  }
  const client = createJevClient({
    apiKey: key,
    fetch: async (url, init) => {
      reserve(choiceModel, jevMax);
      return fetch(url, init);
    },
  });
  const commands = [
    "brain config check",
    "brain config check --json",
    ...(issue === 1579
      ? [
          "brain config get modules.@schlessera/brain-module-jobs",
          "brain jobs pipeline",
          "brain jobs pipeline --json",
        ]
      : []),
  ];
  const hook = join(home, "commands-" + issue + ".ts");
  writeFileSync(
    hook,
    `const r=await new Response(Bun.stdin).json();if(!${JSON.stringify(commands)}.includes(r.tool_input?.command?.trim()))process.exit(2);`,
  );
  const settings = {
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: "bun '" + hook.replaceAll("'", "'\\''") + "'" }],
        },
      ],
    },
  };
  const identity = hash(JSON.stringify([shipped, issue, inputHash]));
  return {
    brain: () => mkdtempSync(join(home, "brain-")),
    async observe<T>(id: string, read: () => Promise<T>): Promise<T> {
      const file = join(home, issue + "-" + id + ".json");
      if (existsSync(file)) {
        const saved = JSON.parse(readFileSync(file, "utf8"));
        if (saved.identity !== identity) throw new Error("Refusing to mix different inputs");
        return saved.value;
      }
      const value = await read();
      writeFileSync(file, JSON.stringify({ identity, value }), { flag: "wx", mode: 0o600 });
      return value;
    },
    async jev(request: JevRequest) {
      if (request.model !== choiceModel) throw new Error("Unexpected Jev request");
      const result = await client.ask(request);
      if (result.model && result.model !== choiceModel) throw new Error("Unexpected Jev model");
      if (!["answered", "bad_response"].includes(result.outcome))
        throw new Error("Jev dispatch stopped: " + result.outcome);
      return result;
    },
    async current(root: string, prompt: string, schema: object) {
      const tools = ["Read", "Glob", "Grep", "Skill", ...(issue === 1579 ? ["Edit", "Write"] : [])];
      const cap = z.coerce.number().positive().parse(process.env.EVAL_CLAUDE_MAX_USD);
      reserve(currentModel, cap);
      const p = Bun.spawn(
        [
          "claude",
          "-p",
          prompt,
          "--model",
          currentModel,
          "--no-session-persistence",
          "--restricted",
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
          "--settings",
          JSON.stringify(settings),
          "--tools",
          [...tools, "Bash"].join(","),
          "--allowedTools",
          ...tools,
          ...commands.map((c) => "Bash(" + c + ")"),
          "--permission-mode",
          "dontAsk",
          "--output-format",
          "json",
          "--verbose",
          "--json-schema",
          JSON.stringify(schema),
          "--max-budget-usd",
          String(cap),
        ],
        {
          cwd: root,
          env: { ...env, PATH: join(home, "bin") + ":" + env.PATH },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [out, err, exit] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
        p.exited,
      ]);
      const raw = join(home, "raw-" + hash(root));
      writeFileSync(raw, JSON.stringify({ exit, out, err }), { flag: "wx", mode: 0o600 });
      const transcript = JSON.parse(out);
      const terminal = Array.isArray(transcript)
        ? transcript.findLast((item) => item.type === "result")
        : transcript;
      if (
        !terminal ||
        exit !== 0 ||
        terminal.is_error ||
        /evals\/|cases\.json|reviewed-labels/.test(out)
      )
        throw new Error(
          "Current dispatch or isolation failed. Inspect the external transcript before resuming.",
        );
      const models = Object.keys(terminal.modelUsage ?? {});
      if (models.length !== 1 || models[0] !== currentModel)
        throw new Error("Unexpected or missing current model");
      if (terminal.total_cost_usd > cap) {
        appendFileSync(
          usage,
          JSON.stringify({ issue, model: currentModel, usd: terminal.total_cost_usd - cap }) + "\n",
        );
        throw new Error("Reported usage exceeded the reserved bound");
      }
      return {
        model: currentModel,
        answer: terminal.structured_output ?? null,
        usage: terminal.usage,
        reportedUsd: terminal.total_cost_usd,
        denials: terminal.permission_denials?.length ?? 0,
      };
    },
  };
}
