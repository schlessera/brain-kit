/**
 * The exclusion rules for file contents (#2776), against the tools both
 * runtimes really register: a reader the rules do not know would put a
 * settings file into the export.
 */
import type { SettingsPlaces } from "../src/session-evidence/settings-places.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { DEFAULT_ALLOWED_TOOLS } from "../../ui-backend-claude/src/tool-policy.js";
import { createBrainAccess } from "../../ui-backend-pi/src/brain-access.js";
import { createBrainTools, TOOL_RISK, toolLockFromKeyed } from "../../ui-backend-pi/src/tools.js";
import { createTurnContext } from "../../ui-backend-pi/src/turn-context.js";
import { createActivityStore } from "../src/activity/store.js";
import { readBrainApplicationBase } from "../src/brain/application-target.js";
import { fileUse } from "../src/session-evidence/config-paths.js";
import {
  type Call,
  outcomes,
  recordCalls,
  type Runtime,
  type Spelling,
  transcriptOf,
} from "./helpers/evidence-calls.js";
import {
  claudeLine,
  EvidenceHost,
  lines,
  toolResult,
  toolUse,
  type EvidenceRun,
} from "./helpers/evidence-fixture.js";

const SECRET = "olive-tree-bed";
let host: EvidenceHost;
beforeEach(() => (host = new EvidenceHost()));
afterEach(() => host.close());

/** The calls as one runtime stores them, and as the recorder stores them beside it. */
async function exported(
  runtime: Runtime,
  calls: readonly Call[],
  { settings, spell, input }: { settings?: SettingsPlaces } & Spelling = {},
): Promise<EvidenceRun> {
  host.root();
  recordCalls(host.db, calls, { spell, input });
  return host.prepare(transcriptOf(runtime, calls, spell), {
    kind: runtime === "pi" ? "pi-jsonl" : "claude-jsonl",
    ...(settings ? { settings } : {}),
  });
}

const everywhere = (mark: string) => [mark, mark, mark];

describe("the tools the runtimes register", () => {
  /** Every file reader of the Pi roster, run on a small brain. `brain_read_base` takes Markdown only. */
  async function readAll(path: string, document = path): Promise<Call[]> {
    const root = join(host.directory, "ithaca");
    mkdirSync(join(root, "ships"), { recursive: true });
    writeFileSync(join(root, "brain.config.yaml"), `harbour: ${SECRET}\n`);
    writeFileSync(join(root, "ships/credentials.md"), `harbour: ${SECRET}\n`);
    writeFileSync(join(root, "ships/board.md"), "Swift: crew 20\n");
    const turn = createTurnContext();
    turn.bridge = {
      emit() {},
      requestPermission: async () => ({ behavior: "deny", message: "nobody to ask" }),
      readBrainBase: async (file) => readBrainApplicationBase(root, file),
    };
    const tools = createBrainTools({
      brain: createBrainAccess(root),
      turn,
      lock: toolLockFromKeyed(createKeyedLock()),
    });
    const calls: Call[] = [];
    for (const [name, input] of [
      ["read_file", { path }],
      ["brain_read", { path }],
      ["brain_read_base", { path: document }],
      ["brain_read_many", { requests: [{ path }] }],
      ["grep", { pattern: ".", path }],
    ] as const) {
      const tool = tools.find((candidate) => candidate.name === name)!;
      const { content } = await tool.execute(
        name,
        input as never,
        undefined,
        undefined,
        {} as never,
      );
      calls.push({ name, input, output: (content[0] as { text: string }).text });
    }
    return calls;
  }
  const claudeName = ({ name, ...call }: Call): Call => ({
    ...call,
    name: name === "brain_read_base" ? `mcp__brain-ui__${name}` : `mcp__brain__${name}`,
  });

  for (const runtime of ["pi", "claude"] as const) {
    const named = (calls: Call[]) =>
      runtime === "pi"
        ? calls
        : calls.filter(({ name }) => name.startsWith("brain_")).map(claudeName);

    test(`no ${runtime} reader's result of a settings file is in the file`, async () => {
      const calls = named(await readAll("brain.config.yaml", "ships/credentials.md"));
      // The tools did return it, so this shows the rule and not an empty result.
      for (const { name, output } of calls)
        expect([name, output]).toEqual([name, expect.stringContaining(SECRET)]);
      const run = await exported(runtime, calls);
      expect(outcomes(run)).toEqual(calls.map(() => everywhere("config-path")));
      expect(run.text).not.toContain(SECRET);
    });

    test(`a ${runtime} reader's result of a named document stays`, async () => {
      const calls = named(await readAll("ships/board.md")).filter(({ name }) => name !== "grep");
      const run = await exported(runtime, calls);
      expect(outcomes(run)).toEqual(calls.map(() => everywhere("kept")));
    });
  }

  test("each of them is known to read files or known not to", () => {
    const readers = {
      content: ["read_file", "Read", "LSP", "read_attachment", "reference_read"],
      search: ["grep", "Grep"],
      edit: ["write_file", "edit_file", "Write", "Edit", "NotebookEdit"],
    };
    const brain = ["brain_read", "brain_read_base", "brain_read_many"];
    // They return no file they name, or name none. Rule 2 still applies to a path they do name.
    const others = `
      apply_staged_changes brain_add brain_update brain_archive brain_search brain_context brain_list brain_graph
      ask_user ask_user_list ask_user_rank ask_user_form get_current_location query_activity show_block
      inbox_list inbox_get inbox_add resolve_action complete_share reference_source reference_worktree
      brain_compute_health brain_compute_plan brain_compute_run brain_compute_status brain_compute_cancel brain_compute_collect
      brain_apify_availability brain_apify_approvals brain_apify_revoke brain_apify_discover brain_apify_inspect
      brain_apify_prepare brain_apify_run brain_apify_status brain_apify_results brain_apify_abort
      web_search fetch_content get_search_content source_check
      brain_github_issue_read brain_github_issue_search brain_github_issue_create brain_github_issue_comment
      brain_google_calendar_read brain_google_calendar_event brain_google_calendar_respond
      brain_google_gmail_search brain_google_gmail_read brain_google_gmail_modify brain_google_gmail_trash
      brain_google_gmail_draft brain_google_gmail_send request_secret session_export session_export_fetch
      request_image_mask request_image_markup turn_temp propose_policy_change
      bash Bash Glob WebSearch WebFetch Agent Skill jobs_review`
      .trim()
      .split(/\s+/);
    const registered = [...Object.keys(TOOL_RISK), ...DEFAULT_ALLOWED_TOOLS];
    const bare = (name: string) => name.replace(/^mcp__.+__/, "");
    const known = new Map<string, string>([
      ...[...readers.content, ...brain].map((name) => [name, "content"] as const),
      ...readers.search.map((name) => [name, "search"] as const),
      ...readers.edit.map((name) => [name, "edit"] as const),
      ...others.map((name) => [name, "other"] as const),
    ]);
    // A new tool must be put in one of these lists by decision, not by accident.
    expect(registered.filter((name) => !known.has(bare(name)))).toEqual([]);
    expect(registered.map((name) => [name, fileUse(name)])).toEqual(
      registered.map((name) => [name, known.get(bare(name))!]),
    );
  });
});

describe("what a call must show before its result is exported", () => {
  const long = "oar".repeat(1_500);
  const cases: [string, Record<string, unknown>, transcript: string, activity?: string][] = [
    // Readers under other names and other servers.
    ["mcp__harbour__read_text_file", { path: "ships/.env" }, "config-path"],
    ["mcp__harbour__read_text_file", { path: "ships/board.md" }, "kept"],
    ["reference_read", { repository: "ithaca/fleet", path: "deploy/.env" }, "config-path"],
    ["reference_read", { repository: "ithaca/fleet", path: "README.md" }, "kept"],
    ["NotebookRead", { notebook_path: ".claude/plan.ipynb" }, "config-path"],
    ["LSP", { operation: "hover", filePath: "brain.config.ts", line: 1 }, "config-path"],
    ["LSP", { operation: "hover", filePath: "src/fleet.ts", line: 1 }, "kept"],
    ["ReadMcpResourceTool", { server: "ithaca", uri: "file:///ships/.env" }, "config-path"],
    // An attachment is named by its id, so nothing shows what it holds.
    ["read_attachment", { id: "att-1" }, "unverifiable-call"],
    // Other spellings of one path.
    ["read_file", { path: "@.env" }, "config-path"],
    ["read_file", { path: "ships/.env/x/.." }, "config-path"],
    ["read_file", { path: ["ships/.env"] }, "config-path"],
    ["read_file", { paths: "ships/.env" }, "config-path"],
    ["read_file", { path: 7 }, "unverifiable-call"],
    ["read_file", { path: "ships/a\nb.key" }, "config-path"],
    ["read_file", { paths: ["ships/board.md", { note: "oar" }, "ships/.env"] }, "config-path"],
    ["read_file", { paths: ["ships/board.md", ["ships/.env"]] }, "config-path"],
    // A search returns lines of whatever lies below its path.
    ["grep", { pattern: "TOKEN" }, "unverifiable-call"],
    ["grep", { pattern: "TOKEN", path: "ships" }, "unverifiable-call"],
    ["Grep", { pattern: "TOKEN", output_mode: "content", path: "ships" }, "unverifiable-call"],
    ["Grep", { pattern: "TOKEN", output_mode: "content", path: "ships/.env" }, "config-path"],
    ["Grep", { pattern: "TOKEN", path: "ships" }, "kept"],
    ["Grep", { pattern: "TOKEN", output_mode: "count" }, "kept"],
    ["Grep", { pattern: long }, "kept", "unverifiable-call"],
    ["Grep", { pattern: "TOKEN", output_mode: long }, "unverifiable-call"],
    // An edit's result quotes the file around the change.
    ["Edit", { file_path: "ships/.env", old_string: "a", new_string: "b" }, "config-path"],
    ["Edit", { file_path: "ships/board.md", old_string: long, new_string: "b" }, "kept"],
    ["Edit", { old_string: long, file_path: "ships/board.md" }, "kept", "unverifiable-call"],
    ["Write", { content: "a" }, "unverifiable-call"],
    ["mcp__brain-ui__edit_file", { path: ".pi/agent/models.json" }, "config-path"],
    // Any other tool, once it names such a file.
    ["mcp__harbour__open", { path: "keys/harbour.pem" }, "config-path"],
    ["mcp__harbour__open", { berth: 4 }, "kept"],
    ["Bash", { command: `echo ${long}` }, "kept"],
    // What was cut off may name such a file, whatever the tool is.
    ["mcp__harbour__open", { note: long, path: "ships/.env" }, "config-path", "unverifiable-call"],
    ["mcp__harbour__open", { path: "ships/.env", note: long }, "config-path"],
    ["mcp__harbour__open", { path: "ships/board.md", note: long }, "kept", "unverifiable-call"],
    ["harbour_open", { note: long, path: "ships/.env" }, "config-path", "unverifiable-call"],
    ["brain_add", { content: long, path: ".pi/note.md" }, "config-path", "unverifiable-call"],
    // Another server's edit can take more than one path; the runtimes' own take one.
    [
      "mcp__harbour__edit_file",
      { path: "ships/board.md", text: long, uri: "ships/.env" },
      "config-path",
      "unverifiable-call",
    ],
    ["mcp__harbour__bash", { note: long, path: "ships/.env" }, "config-path", "unverifiable-call"],
    // Just as long, and whole.
    ["mcp__harbour__open", { note: "oar".repeat(1_300), path: "ships/board.md" }, "kept"],
    // The name does not say which tool it is.
    [`harbour_${"oar".repeat(100)}`, { berth: 4 }, "unverifiable-call"],
  ];
  for (const runtime of ["claude", "pi"] as const)
    test(`in a ${runtime} transcript and in Activity`, async () => {
      const run = await exported(
        runtime,
        cases.map(([name, input]) => ({ name, input, output: SECRET })),
      );
      const label = (index: number) =>
        `${cases[index]![0]} ${JSON.stringify(cases[index]![1]).slice(0, 80)}`;
      expect(outcomes(run).map((found, index) => [label(index), ...found])).toEqual(
        cases.map(([, , transcript, activity = transcript], index) => [
          label(index),
          transcript,
          activity,
          activity,
        ]),
      );
    });

  test("Activity without a call's stored input keeps only what no file reader returned", async () => {
    host.root();
    const store = createActivityStore(host.db);
    const names = ["read_file", "grep", "Edit", "brain_search", "mcp__harbour__open", "Bash"];
    names.forEach((name, index) => {
      host.span({
        span_id: `span-${index}`,
        run_id: "run-1",
        parent_span_id: "run-1-root",
        name: `execute_tool ${name}`,
        started_at: Date.parse("2026-07-12T08:01:00Z") + index,
      });
      store.appendEvent(`span-${index}`, "tool_output", SECRET, undefined, 4096);
    });
    const { records } = await host.prepare("");
    const kept = { v: SECRET };
    const withheld = { excluded: "unverifiable-call", bytes: JSON.stringify(kept).length };
    expect(records.filter(({ dir }) => dir === "output").map(({ payload }) => payload)).toEqual([
      withheld,
      withheld,
      withheld,
      withheld,
      withheld,
      kept,
    ]);
  });

  test("a span whose name cannot be read may be a tool's, so its output is withheld", async () => {
    host.root();
    const store = createActivityStore(host.db);
    const names = [`execute_tool ${"oar".repeat(1_400)}`, Buffer.from("execute_tool Read"), "chat"];
    names.forEach((name, index) => {
      host.span({
        span_id: `span-${index}`,
        run_id: "run-1",
        parent_span_id: "run-1-root",
        name: name as string,
        started_at: Date.parse("2026-07-12T08:01:00Z") + index,
      });
      store.appendEvent(`span-${index}`, "tool_output", SECRET, undefined, 4096);
    });
    const { records } = await host.prepare("");
    expect(
      records
        .filter(({ dir }) => dir === "output")
        .map(({ payload }) => (payload as { excluded?: string }).excluded ?? "kept"),
    ).toEqual(["unverifiable-call", "unverifiable-call", "kept"]);
  });

  test("a settings file of this host is known by any path that leads to it", async () => {
    const paths = [
      "/etc/ithaca/host.json",
      "/etc/ithaca/../ithaca/host.json",
      "../ithaca/host.json",
    ];
    const source = lines(
      [...paths, "ships/host.json.md"].flatMap((path, index) => [
        claudeLine("assistant", `a${index}`, null, 1, [
          toolUse(`c${index}`, "Read", { file_path: path }),
        ]),
        claudeLine("user", `u${index}`, `a${index}`, 2, [toolResult(`c${index}`, SECRET)]),
      ]),
    );
    const run = await host.prepare(source, { settings: { files: ["/etc/ithaca/host.json"] } });
    expect(
      run.records.filter(({ type }) => type === "tool_result").map(({ content }) => content),
    ).toEqual([...paths.map(() => ({ excluded: "config-path", bytes: SECRET.length })), SECRET]);
  });

  test("everything in a settings folder of this host is known, and a folder of the brain with its name is not", async () => {
    const settings: SettingsPlaces = {
      root: "/srv/ithaca/brain",
      files: ["/srv/ithaca/keep/harbour.txt"],
      directories: ["/srv/ithaca/keep/claude", "/srv/ithaca/brain/harbour/runtime"],
      homes: ["/srv/ithaca"],
    };
    const cases: [string, string][] = [
      ["/srv/ithaca/keep/claude", "config-path"],
      ["/srv/ithaca/keep/claude/a/b.json", "config-path"],
      ["/srv/ithaca/brain/../keep/claude/b.json", "config-path"],
      ["../keep/claude/b.json", "config-path"],
      ["~/keep/claude/b.json", "config-path"],
      ["~/keep/harbour.txt", "config-path"],
      // From a copy of the brain that lies elsewhere.
      ["../../../../srv/ithaca/keep/claude/b.json", "config-path"],
      ["../claude/b.json", "config-path"],
      ["harbour/runtime/b.json", "config-path"],
      ["./ships/../harbour/runtime/b.json", "config-path"],
      ["harbour/../.mcp.json", "config-path"],
      ["harbour/.credentials.json", "config-path"],
      ["claude/b.json", "kept"],
      ["keep/claude/b.json", "kept"],
      ["runtime/b.json", "kept"],
      ["harbour/runtime.md", "kept"],
      ["/srv/ithaca/keep/claude.md", "kept"],
      ["/srv/ithaca/keep/board.md", "kept"],
      ["../keep/board.md", "kept"],
      ["../../../../srv/ithaca/keep/board.md", "kept"],
      ["~/claude/b.json", "kept"],
    ];
    const calls = cases.map(([path]) => ({
      name: "Read",
      input: { file_path: path },
      output: SECRET,
    }));
    const run = await exported("claude", calls, { settings });
    expect(outcomes(run).map((found, index) => [cases[index]![0], ...found])).toEqual(
      cases.map(([path, mark]) => [path, ...everywhere(mark)]),
    );
  });

  describe("a settings file whose path is not ASCII", () => {
    const FILE = "/etc/Ἰθάκη/θησαυρός 🏛.json";
    const escape = (text: string) =>
      text.replace(
        /[^\n\x20-\x7e]/g,
        (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
    const cases: [string, Record<string, unknown>, string][] = [
      ["Read", { file_path: FILE }, "config-path"],
      ["mcp__harbour__open", { path: FILE }, "config-path"],
      ["Read", { file_path: FILE.normalize("NFD") }, "config-path"],
      ["Read", { file_path: FILE.toUpperCase() }, "config-path"],
      ["Read", { file_path: "../Ἰθάκη/θησαυρός 🏛.json" }, "config-path"],
      ["brain_read_many", { paths: ["ships/board.md", FILE] }, "config-path"],
      ["ReadMcpResourceTool", { uri: `file://${encodeURI(FILE)}` }, "config-path"],
      ["ReadMcpResourceTool", { uri: `file://localhost${FILE}` }, "config-path"],
      ["ReadMcpResourceTool", { uri: "file:///ships/%2Eenv" }, "config-path"],
      // Another file whose name is as long, and names that only look encoded.
      ["Read", { file_path: "/etc/Ἰθάκα/θησαυρός 🏛.json" }, "kept"],
      ["Read", { file_path: "/etc/Ἰθάκη/θησαυρός 🏺.json" }, "kept"],
      ["Read", { file_path: "ships/Ἰθάκη.md" }, "kept"],
      ["Read", { file_path: "ships/%2Eenv" }, "kept"],
      ["ReadMcpResourceTool", { uri: "file:///ships/100%.md" }, "kept"],
    ];
    const label = (index: number) => `${cases[index]![0]} ${JSON.stringify(cases[index]![1])}`;

    for (const runtime of ["claude", "pi"] as const)
      for (const spelled of ["raw", "escaped", "escaped twice"] as const)
        test(`is known in a ${runtime} transcript and in Activity, ${spelled}`, async () => {
          const run = await exported(
            runtime,
            cases.map(([name, input]) => ({ name, input, output: SECRET })),
            {
              settings: { files: [FILE] },
              ...(spelled === "raw" ? {} : { spell: escape }),
              ...(spelled === "escaped twice" ? { input: escape } : {}),
            },
          );
          expect(outcomes(run).map((found, index) => [label(index), ...found])).toEqual(
            cases.map(([, , mark], index) => [label(index), ...everywhere(mark)]),
          );
        });

    test("is known when the configured path is the decomposed one", async () => {
      const calls = [{ name: "Read", input: { file_path: FILE }, output: SECRET }];
      const run = await exported("claude", calls, { settings: { files: [FILE.normalize("NFD")] } });
      expect(outcomes(run)).toEqual([everywhere("config-path")]);
    });
  });
});
