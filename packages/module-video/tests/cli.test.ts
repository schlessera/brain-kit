import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandContext, CompletionProvider } from "@schlessera/brain";
import { cleanup, makeTempBrain, runCli } from "../../core/tests/cli-harness.js";
import { runCliInProcess } from "../../core/tests/cli-in-process-runner.js";
import { buildTaxonomy } from "@schlessera/brain/module";
import { tempDirs } from "../../../tests/helpers/temp";
import command from "../src/cli.js";
import { configSchema, type VideoConfig } from "../src/module.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) cleanup(root);
});
type CompletionRequest = Parameters<CompletionProvider["complete"]>[0];
const tempDir = tempDirs();
const defaultQuestion = "Summarize the main events and what is demonstrated, with timestamps.";
const docs = "https://github.com/schlessera/brain-kit/blob/main/packages/module-video/README.md";
const unavailable =
  "Source title and duration are unavailable; they were not inferred from model observations.";
const disclosure =
  "Google receives the video or URL and your question. Free-tier data may be used for training, depending on your region and account terms.";
const URL = "https://www.youtube.com/watch?v=Odysseus001";
function fixture(
  options: {
    capability?: boolean;
    builtin?: boolean;
    declared?: boolean;
    dormant?: boolean;
    answer?: string;
    emptyAnswer?: boolean;
  } = {},
) {
  const root = makeTempBrain({ empty: true });
  roots.push(root);
  writeFileSync(
    join(root, "brain.config.ts"),
    `
import { defineConfig } from "@schlessera/brain";
import { join } from "node:path";
export default defineConfig({
  skills: { emitters: ["codex"] },
  ${
    options.builtin
      ? ""
      : `completions: { provider: {
    id: "gemini:fictional-model", capabilities: { vision: true, video: ${options.capability ?? true} },
    async complete(req) {
      console.error("fictional-provider-invoked");
      await Bun.write(join(${JSON.stringify(root)}, "request.json"), JSON.stringify({ prompt: req.prompt, parts: req.parts }));
      return ${JSON.stringify(options.emptyAnswer ? "" : (options.answer ?? "00:10 Odysseus checks the supplies."))};
    },
  } },`
  }
  modules: ${options.declared === false ? "{}" : `{ "@schlessera/brain-module-video": { ${options.dormant ? "enabled: false" : ""} } }`},
});
`,
  );
  return root;
}

describe("real brain video CLI", () => {
  test("pins success JSON, verbatim question, clip and disclosure before completion", async () => {
    const root = fixture();
    const question = 'What does Odysseus mean by "ready"?';
    const result = await runCli(root, [
      "video",
      "watch",
      URL,
      "--question",
      question,
      "--start",
      "0:00",
      "--end",
      "2:00",
      "--json",
    ]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      source: { kind: "youtube", url: URL, path: null, title: null, durationSeconds: null },
      engine: "gemini",
      model: "fictional-model",
      clip: { start: 0, end: 120 },
      answer: "00:10 Odysseus checks the supplies.",
      timestamps: ["00:10"],
      warnings: [
        "Source title and duration are unavailable; they were not inferred from model observations.",
      ],
    });
    expect(JSON.parse(readFileSync(join(root, "request.json"), "utf8"))).toEqual({
      prompt: question,
      parts: [{ kind: "video", uri: URL, mimeType: "video/mp4", clip: { start: 0, end: 120 } }],
    });
    expect(result.stderr.split("\n")).toEqual([disclosure, "fictional-provider-invoked", ""]);
  });
  test("local source is an explicit root-relative path and filename, not guessed metadata", async () => {
    const root = fixture();
    writeFileSync(join(root, "odysseus.mp4"), "fictional video");
    const result = await runCliInProcess(root, ["video", "watch", "odysseus.mp4", "--json"]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      source: {
        kind: "file",
        url: null,
        path: "odysseus.mp4",
        title: "odysseus.mp4",
        durationSeconds: null,
      },
      engine: "gemini",
      model: "fictional-model",
      clip: { start: null, end: null },
      answer: "00:10 Odysseus checks the supplies.",
      timestamps: ["00:10"],
      warnings: ["Source duration is unavailable; it was not inferred from model observations."],
    });
    expect(JSON.parse(readFileSync(join(root, "request.json"), "utf8"))).toEqual({
      prompt: defaultQuestion,
      parts: [{ kind: "video", path: join(root, "odysseus.mp4"), mimeType: "video/mp4" }],
    });
    expect(result.stderr.split("\n")).toEqual([disclosure, "fictional-provider-invoked", ""]);
  });
  test("missing GEMINI_API_KEY names environment variable and module docs", async () => {
    const root = fixture({ builtin: true });
    const result = await runCli(root, ["video", "watch", URL, "--json"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("GEMINI_API_KEY");
    expect(result.stderr).toContain("packages/module-video/README.md");
  });
  test("configured incompatible provider refuses before invoking completion", async () => {
    const root = fixture({ capability: false });
    const result = await runCliInProcess(root, ["video", "watch", URL, "--json"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      `Configured completion provider gemini:fictional-model does not support video\nSee ${docs}\n`,
    );
    expect(existsSync(join(root, "request.json"))).toBe(false);
    expect(result.stdout).toBe("");
  });
  test("undeclared module contributes no namespace, watch skill or instructions", async () => {
    const root = fixture({ declared: false });
    // `skills sync` never writes module instructions; only `module enable` can, so ask it.
    const enable = await runCli(root, ["module", "enable", "video", "--json"]);
    expect(enable.code).not.toBe(0);
    expect(enable.stderr).toContain('Module "video" is not configured');
    const help = await runCliInProcess(root, ["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).not.toMatch(/^\s+video\s/m);
    const sync = await runCliInProcess(root, ["skills", "sync", "--json"]);
    expect(sync.code, sync.stderr).toBe(0);
    expect(existsSync(join(root, ".agents/skills/watch"))).toBe(false);
    const instructions = readFileSync(join(root, "AGENTS.md"), "utf8");
    expect(instructions).not.toContain("The video module is enabled");
  });
  test("active skill lints and disappears on dormancy with its instruction block", async () => {
    const root = fixture();
    const sync = await runCliInProcess(root, ["skills", "sync", "--json"]);
    expect(sync.code, sync.stderr).toBe(0);
    expect(existsSync(join(root, ".agents/skills/watch/SKILL.md"))).toBe(true);
    const enable = await runCli(root, ["module", "enable", "video", "--json"]);
    expect(enable.code, enable.stderr).toBe(0);
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain("The video module is enabled");
    const lint = await runCliInProcess(root, ["skills", "lint", "--json"]);
    expect(lint.code, lint.stderr + lint.stdout).toBe(0);
    const disable = await runCli(root, ["module", "disable", "video", "--json"]);
    expect(disable.code, disable.stderr).toBe(0);
    expect(existsSync(join(root, ".agents/skills/watch"))).toBe(false);
    expect(readFileSync(join(root, "AGENTS.md"), "utf8")).not.toContain(
      "The video module is enabled",
    );
    const watch = await runCli(root, ["video", "watch", URL, "--json"]);
    expect(watch.code).toBe(1);
    expect(watch.stderr).toContain("dormant");
    expect(watch.stdout).toBe("");
    expect(existsSync(join(root, "request.json"))).toBe(false);
  });
  test("missing/outside citations are warned, answer stays unchanged", async () => {
    const answer = "00:10 Supplies. 03:00 Later. 00:10 Supplies again.";
    const root = fixture({ answer });
    const result = await runCliInProcess(root, ["video", "watch", URL, "--end", "2:00", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      source: { kind: "youtube", url: URL, path: null, title: null, durationSeconds: null },
      engine: "gemini",
      model: "fictional-model",
      answer,
      clip: { start: null, end: 120 },
      timestamps: ["00:10"],
      warnings: [
        unavailable,
        "The model cited timestamps outside the requested clip; inspect its answer. Those citations are excluded from timestamps.",
      ],
    });
    expect(JSON.parse(readFileSync(join(root, "request.json"), "utf8"))).toEqual({
      prompt: defaultQuestion,
      parts: [{ kind: "video", uri: URL, mimeType: "video/mp4", clip: { end: 120 } }],
    });
    const text = "No reliable timing is visible.";
    const missing = await runCliInProcess(fixture({ answer: text }), [
      "video",
      "watch",
      URL,
      "--json",
    ]);
    expect(missing.code).toBe(0);
    expect(JSON.parse(missing.stdout)).toEqual({
      source: { kind: "youtube", url: URL, path: null, title: null, durationSeconds: null },
      engine: "gemini",
      model: "fictional-model",
      answer: text,
      clip: { start: null, end: null },
      timestamps: [],
      warnings: [unavailable, "The model supplied no usable timestamps; do not invent them."],
    });
  });
  test("empty answer fails without success JSON", async () => {
    const root = fixture({ emptyAnswer: true });
    const result = await runCli(root, ["video", "watch", URL, "--json"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("empty answer");
  });
});

// Capture the module's actual console calls, including the order of disclosure
// and provider invocation. No CLI startup or config file is needed for these rows.
async function invoke(
  args: string[],
  {
    json = true,
    root = tempDir("video-cli-"),
    answer = async () => "00:10 Preparations.",
  }: { json?: boolean; root?: string; answer?: () => Promise<string> } = {},
) {
  const events: string[] = [];
  const requests: CompletionRequest[] = [];
  const ctx: CommandContext<VideoConfig> = {
    root,
    json,
    taxonomy: buildTaxonomy({}),
    config: configSchema.parse({ model: "module-default" }),
    completions: {
      provider: {
        id: "gemini:ship:deck+fallback:unused",
        capabilities: { vision: true, video: true },
        async complete(req) {
          events.push("complete");
          requests.push(req);
          return answer();
        },
      },
    },
  };
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation((message) => {
    events.push(message);
  });
  try {
    const code = await command.run(args, ctx);
    return { code, requests, events, output: log.mock.calls.map((args) => args[0]) };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

describe("real brain video CLI", () => {
  const range = "Clip end must be greater than start; offsets must be non-negative";
  const publicOnly =
    "Only HTTPS public YouTube URLs are supported; no private/authenticated video or downloads";
  const sourceCount = "Expected one video URL or path";
  for (const [args, message] of [
    [[URL, "--end", "0"], range],
    [[URL, "--start", "2:00", "--end", "1:00"], range],
    [[URL, "--start", "1:60"], "Minute/second fields must be below 60"],
    [[URL, "--engine", "local"], "Unknown option: --engine"],
    [[URL, "--question"], "--question requires a value"],
    [[URL, "--start", "0", "--start", "1"], "Duplicate option: --start"],
    [["https://youtube.com.attacker.invalid/watch?v=Odysseus001"], publicOnly],
    [["https://www.youtube.com/playlist?list=Odysseus001"], "YouTube URL must identify one video"],
    [["https://user:secret@www.youtube.com/watch?v=Odysseus001"], publicOnly],
    [["https://www.youtube.com:8443/watch?v=Odysseus001"], publicOnly],
    [["missing.mp4"], /ENOENT.*missing\.mp4/],
    [[], sourceCount],
    [[URL, "another.mp4"], sourceCount],
    [[URL, "--end", "--start", "2"], "--end requires a value"],
    [[URL, "--question", "one", "--question", "two"], "Duplicate option: --question"],
    [[URL, "--end", "1", "--end", "2"], "Duplicate option: --end"],
    [[URL, "--start", "-1"], "Time must be seconds, mm:ss or hh:mm:ss"],
  ] as const) {
    test(`rejects invalid input without invocation ${JSON.stringify(args)}`, async () => {
      const result = await invoke(["watch", ...args, "--json"]);
      expect(result.code).toBe(1);
      expect(result.output).toEqual([]);
      expect(result.requests).toEqual([]);
      expect(result.events).toEqual([
        typeof message === "string" ? `${message}\nSee ${docs}` : expect.stringMatching(message),
      ]);
    });
  }
  test("unknown subcommand prints usage and the module guide", async () => {
    expect(await invoke(["download", URL])).toEqual({
      code: 1,
      requests: [],
      output: [],
      events: [`Expected: brain video watch <url|path>\nSee ${docs}`],
    });
  });
  test("help explains time units, data sharing and limitations without a request", async () => {
    for (const args of [[], ["watch", URL, "--help"]]) {
      const result = await invoke(args);
      expect(result).toMatchObject({ code: 0, requests: [], events: [] });
      expect(result.output).toHaveLength(1);
      expect(result.output[0]).toContain(
        "brain video watch <url|path> [--question TEXT] [--start T] [--end T] [--json]",
      );
      expect(result.output[0]).toContain(
        "Times: seconds, mm:ss or hh:mm:ss. Relative paths resolve from the brain root.",
      );
      expect(result.output[0]).toContain(disclosure);
      expect(result.output[0]).toContain(
        `No downloads, local engine or silent provider fallback. See ${docs}`,
      );
    }
  });
  test("human output keeps the answer apart from disclosure and warnings", async () => {
    const result = await invoke(["watch", URL, "--human", "--start", "11"], { json: false });
    expect(result.code).toBe(0);
    expect(result.output).toEqual(["00:10 Preparations."]);
    expect(result.events).toEqual([
      disclosure,
      "complete",
      `Warning: ${unavailable}`,
      "Warning: The model cited timestamps outside the requested clip; inspect its answer. Those citations are excluded from timestamps.",
      "Warning: The model supplied no usable timestamps; do not invent them.",
    ]);
  });
  test("a literal filename after the separator reaches the configured provider", async () => {
    const root = tempDir("video-");
    writeFileSync(join(root, "--voyage.mov"), "fictional video");
    const result = await invoke(
      [
        "watch",
        "--start",
        "0:01.5",
        "--question",
        "  Where is Ithaca?  ",
        "--end",
        "1:02:03",
        "--json",
        "--",
        "--voyage.mov",
      ],
      { root },
    );
    expect(result.code).toBe(0);
    expect(result.events).toEqual([disclosure, "complete"]);
    expect(result.requests).toHaveLength(1);
    expect(result.requests[0].prompt).toBe("  Where is Ithaca?  ");
    expect(result.requests[0].parts).toEqual([
      {
        kind: "video",
        path: join(root, "--voyage.mov"),
        mimeType: "video/quicktime",
        clip: { start: 1.5, end: 3723 },
      },
    ]);
    expect(result.output).toHaveLength(1);
    expect(JSON.parse(result.output[0])).toMatchObject({
      model: "ship:deck",
      clip: { start: 1.5, end: 3723 },
      source: { path: "--voyage.mov" },
    });
  });
  test("provider failures and blank answers produce only diagnostics", async () => {
    for (const [answer, message] of [
      [async () => " \n ", "Video provider returned an empty answer"],
      [
        async () => {
          throw new Error("Voyage unavailable");
        },
        "Voyage unavailable",
      ],
      [
        async () => {
          throw "Unavailable";
        },
        "Video request failed",
      ],
    ] as const) {
      const result = await invoke(["watch", URL], { answer });
      expect(result).toMatchObject({
        code: 1,
        output: [],
        events: [disclosure, "complete", `${message}\nSee ${docs}`],
      });
      expect(result.requests).toHaveLength(1);
    }
  });
});
