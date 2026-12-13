/**
 * The Google note rule in the Claude backend's gate (#5126): every native
 * writer and the shell ask the host's `googleNoteRule` on the input that will
 * run, before the write lock, whatever admitted them; a refusal is the deny
 * the model is told, and no lock is taken. Routed brain writes meet the rule
 * on the server's application route instead, so the gate leaves them alone.
 *
 * The input that runs is the input checked (review F2): a permission answer
 * that replaces the input, or a rewrite hook's `updatedInput`, is checked
 * again before it is allowed. `MultiEdit` is in the hook's matcher (review C3).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionRequest } from "@schlessera/brain-ui-sdk/server";

import {
  createNativeFileGuards,
  createPermissionContext,
  createPermissionWiring,
  mutatingHookFor,
  type PermissionWiringOptions,
} from "../src/permission-hooks.js";
import { MUTATING_TOOL_MATCHER } from "../src/tool-policy.js";
import { registerBrainApplicationTools } from "../src/brain-application-tools.js";
import { TOOL_USE_ID_META_KEY } from "../src/tool-use-id.js";
import { landingPath, nativeWriteOutsideBrain } from "../src/note-rule-reach.js";

const REFUSAL =
  "This write repeats 64 words of a mail from this chat word for word. Nothing was written.";

function hook(
  options: {
    rule?: (write: {
      toolUseId: string;
      toolName: string;
      input: unknown;
    }) => Promise<string | null>;
    applyBrain?: boolean;
    confirmPatterns?: RegExp[];
    decide?: (
      request: PermissionRequest,
    ) => Promise<{ behavior: "allow"; updatedInput?: Record<string, unknown> }>;
    brainPath?: string;
    shared?: string[];
  } = {},
) {
  const asked: { toolUseId: string; toolName: string; input: unknown }[] = [];
  const locks: string[] = [];
  const wiring: PermissionWiringOptions = {
    req: {
      prompt: "Save the voyage plan",
      signal: new AbortController().signal,
      // A governed typed turn, where the native writers write the brain directly.
      workerSandbox: { profile: "governed", areas: [], maskPaths: [] },
      bridge: {
        emit: () => {},
        requestPermission: options.decide ?? (async () => ({ behavior: "allow" })),
        ...(options.applyBrain
          ? { applyBrain: async () => ({ ok: true, message: "", changes: [] }) }
          : {}),
        ...(options.rule
          ? {
              googleNoteRule: async (write: {
                toolUseId: string;
                toolName: string;
                input: unknown;
              }) => {
                asked.push(write);
                return options.rule!(write);
              },
            }
          : {}),
      },
    } as never,
    allowedTools: ["Read", "Write", "Edit", "NotebookEdit", "Bash"],
    confirmPatterns: options.confirmPatterns ?? [],
    brainPath: options.brainPath ?? "/srv/odysseus-brain",
    turnLock: {
      acquireForTool: async (id: string) => {
        locks.push(id);
        return { ok: true };
      },
      releaseForTool() {},
    } as never,
    childEnv: {},
    log: () => {},
    observeFile: () => undefined,
    ...(options.shared ? { sharedDirectories: options.shared } : {}),
  };
  const { nativeRefusal } = createNativeFileGuards(wiring);
  const run = mutatingHookFor(createPermissionContext(wiring, nativeRefusal));
  const call = (tool_name: string, tool_input: Record<string, unknown>) =>
    run(
      { hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id: "toolu_raft" } as never,
      undefined,
      { signal: new AbortController().signal },
    );
  return { call, asked, locks };
}

const decision = (output: Awaited<ReturnType<ReturnType<typeof hook>["call"]>>) =>
  "hookSpecificOutput" in output
    ? (output.hookSpecificOutput as {
        permissionDecision?: string;
        permissionDecisionReason?: string;
      })
    : {};

describe("the Claude gate asks the host's note rule", () => {
  test("a refused native write or shell command is denied with the host's words, before the write lock", async () => {
    for (const [tool, input] of [
      ["Write", { file_path: "/srv/odysseus-brain/notes/voyage.md", content: "the letter" }],
      [
        "Edit",
        {
          file_path: "/srv/odysseus-brain/notes/voyage.md",
          old_string: "a",
          new_string: "the letter",
        },
      ],
      [
        "NotebookEdit",
        { notebook_path: "/srv/odysseus-brain/voyage.ipynb", new_source: "the letter" },
      ],
      ["Bash", { command: "cat > notes/voyage.md" }],
      ["mcp__brain__brain_add", { content: "the letter" }],
    ] as const) {
      const h = hook({ rule: async () => REFUSAL });
      const output = await h.call(tool, input);
      expect(decision(output), `CLAUDE_NOTE_RULE_DENIES ${tool}`).toMatchObject({
        permissionDecision: "deny",
        permissionDecisionReason: REFUSAL,
      });
      expect(h.asked, `CLAUDE_NOTE_RULE_ASKED ${tool}`).toEqual([
        { toolUseId: "toolu_raft", toolName: tool, input },
      ]);
      expect(h.locks, `CLAUDE_NOTE_RULE_BEFORE_LOCK ${tool}`).toEqual([]);
    }
  });

  test("a write the rule lets go on runs as given, and takes its lock", async () => {
    const h = hook({ rule: async () => null });
    const output = await h.call("Write", {
      file_path: "/srv/odysseus-brain/notes/voyage.md",
      content: "Ship provisioned.",
    });
    expect(decision(output).permissionDecision, "CLAUDE_NOTE_RULE_ALLOWS").toBeUndefined();
    expect(h.locks, "CLAUDE_NOTE_RULE_ALLOWED_TAKES_LOCK").toEqual(["toolu_raft"]);
  });

  test("the rule sees the input that will run: an approved edit of a confirmed command", async () => {
    // The owner narrows a confirmed removal to a listing on its card.
    const h = hook({
      rule: async () => null,
      confirmPatterns: [/^rm /],
      decide: async () => ({ behavior: "allow", updatedInput: { command: "ls notes" } }),
    });
    const output = await h.call("Bash", { command: "rm notes/voyage.md" });
    expect(decision(output), "CLAUDE_NOTE_RULE_EDIT_ADMITTED").not.toMatchObject({
      permissionDecision: "deny",
    });
    expect(
      h.asked.map((write) => write.input),
      "CLAUDE_NOTE_RULE_SEES_EDIT",
    ).toEqual([{ command: "ls notes" }]);
  });

  test("routed brain writes are left to the server's application route, and a host without the rule writes as before", async () => {
    const routed = hook({ rule: async () => REFUSAL, applyBrain: true });
    await routed.call("mcp__brain-ui__write_file", {
      path: "notes/voyage.md",
      content: "the letter",
      expectedBaseHash: null,
    });
    expect(routed.asked, "CLAUDE_NOTE_RULE_NOT_FOR_ROUTED").toEqual([]);
    const without = hook();
    const output = await without.call("Write", {
      file_path: "/srv/odysseus-brain/notes/voyage.md",
      content: "the letter",
    });
    expect(decision(output).permissionDecision, "CLAUDE_NO_RULE_WRITES_AS_BEFORE").toBeUndefined();
  });
});

/** The whole wiring, as the SDK registers it: hooks by matcher and the permission callback. */
function wired(options: {
  rule: (write: { toolUseId: string; toolName: string; input: unknown }) => Promise<string | null>;
  decide?: (
    request: PermissionRequest,
  ) => Promise<{ behavior: "allow"; updatedInput?: Record<string, unknown> }>;
  rewrite?: (command: string) => Promise<string>;
}) {
  const asked: { toolUseId: string; toolName: string; input: unknown }[] = [];
  const signal = new AbortController().signal;
  const wiring = createPermissionWiring({
    req: {
      prompt: "Save the voyage plan",
      signal,
      workerSandbox: { profile: "governed", areas: [], maskPaths: [] },
      bridge: {
        emit: () => {},
        requestPermission: options.decide ?? (async () => ({ behavior: "allow" })),
        googleNoteRule: async (write: { toolUseId: string; toolName: string; input: unknown }) => {
          asked.push(write);
          return options.rule(write);
        },
      },
    } as never,
    allowedTools: ["Read", "Bash"],
    confirmPatterns: [],
    brainPath: "/srv/odysseus-brain",
    turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
    childEnv: {},
    log: () => {},
    observeFile: () => undefined,
    ...(options.rewrite ? { rewriteRtk: options.rewrite } : {}),
  });
  /** Every PreToolUse hook the runtime would run for `toolName`, in order. */
  const hooksFor = (toolName: string) =>
    wiring
      .hooks!.PreToolUse!.filter(
        (group) => group.matcher === undefined || new RegExp(group.matcher).test(toolName),
      )
      .flatMap((group) => group.hooks);
  return { wiring, asked, hooksFor, signal };
}

const LETTER =
  "Telemachus, the ship is provisioned and the crew will be at the harbour at first light.";

describe("the input that runs is the input checked (review F2)", () => {
  test("a permission answer that replaces a write's input is checked again before it is allowed", async () => {
    // The owner's generic card for a Write outside the allowlist answers with a different text than the hook saw.
    const w = wired({
      rule: async (write) =>
        (write.input as { content?: string }).content === LETTER ? REFUSAL : null,
      decide: async () => ({
        behavior: "allow",
        updatedInput: { file_path: "/srv/odysseus-brain/notes/voyage.md", content: LETTER },
      }),
    });
    const output = await w.wiring.canUseTool!(
      "Write",
      { file_path: "/srv/odysseus-brain/notes/voyage.md", content: "Ship provisioned." },
      { toolUseID: "toolu_raft", signal: w.signal } as never,
    );
    expect(
      w.asked.map((write) => write.input),
      "CLAUDE_NOTE_RULE_RECHECKS_REPLACEMENT",
    ).toContainEqual({ file_path: "/srv/odysseus-brain/notes/voyage.md", content: LETTER });
    expect(output, "CLAUDE_NOTE_RULE_REPLACEMENT_DENIED").toEqual({
      behavior: "deny",
      message: REFUSAL,
    });
  });

  test("the permission callback checks the input it is given, so a write another hook rewrote is checked as it will run", async () => {
    const w = wired({ rule: async () => null });
    const output = await w.wiring.canUseTool!(
      "Write",
      { file_path: "/srv/odysseus-brain/notes/voyage.md", content: LETTER },
      { toolUseID: "toolu_raft", signal: w.signal } as never,
    );
    expect(output, "CLAUDE_NOTE_RULE_CALLBACK_ALLOWS").toMatchObject({ behavior: "allow" });
    expect(w.asked, "CLAUDE_NOTE_RULE_CALLBACK_ASKS").toEqual([
      {
        toolUseId: "toolu_raft",
        toolName: "Write",
        input: { file_path: "/srv/odysseus-brain/notes/voyage.md", content: LETTER },
      },
    ]);
  });

  test("a rewrite hook's replacement of a shell command is checked again before it runs", async () => {
    const w = wired({
      rule: async (write) =>
        String((write.input as { command?: string }).command).startsWith("rtk ") ? REFUSAL : null,
      rewrite: async (command) => `rtk ${command}`,
    });
    const [rewriter] = w.wiring
      .hooks!.PreToolUse!.filter((group) => group.matcher === "^Bash$")
      .flatMap((group) => group.hooks);
    const output = await rewriter!(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "echo ready" },
        tool_use_id: "toolu_raft",
      } as never,
      "toolu_raft",
      { signal: w.signal },
    );
    expect(
      w.asked.map((write) => write.input),
      "CLAUDE_NOTE_RULE_RECHECKS_REWRITE",
    ).toContainEqual({ command: "rtk echo ready" });
    expect(decision(output), "CLAUDE_NOTE_RULE_REWRITE_DENIED").toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: REFUSAL,
    });
  });
});

describe("MultiEdit is registered (review C3)", () => {
  test("the mutating hook's matcher names MultiEdit, and the hook the runtime runs for it asks the rule", async () => {
    expect(new RegExp(MUTATING_TOOL_MATCHER).test("MultiEdit"), "CLAUDE_MULTIEDIT_IN_MATCHER").toBe(
      true,
    );
    const w = wired({ rule: async () => REFUSAL });
    const input = {
      file_path: "/srv/odysseus-brain/notes/voyage.md",
      edits: [{ old_string: "a", new_string: LETTER }],
    };
    const outputs = [];
    for (const hook of w.hooksFor("MultiEdit"))
      outputs.push(
        await hook(
          {
            hook_event_name: "PreToolUse",
            tool_name: "MultiEdit",
            tool_input: input,
            tool_use_id: "toolu_raft",
          } as never,
          "toolu_raft",
          { signal: w.signal },
        ),
      );
    expect(w.asked, "CLAUDE_NOTE_RULE_MULTIEDIT_REGISTERED").toContainEqual({
      toolUseId: "toolu_raft",
      toolName: "MultiEdit",
      input,
    });
    expect(outputs.map(decision), "CLAUDE_NOTE_RULE_MULTIEDIT_DENIED").toContainEqual(
      expect.objectContaining({ permissionDecision: "deny", permissionDecisionReason: REFUSAL }),
    );
  });
});

// #5612 item 12: a module's tool on the brain's MCP server meets the rule as a core write does.
describe("a module's brain MCP tool is checked (#5612)", () => {
  test("the hooks the runtime runs for a module tool ask the rule on its input, and a refusal denies it before the lock", async () => {
    const tool = "mcp__brain__household_log";
    expect(new RegExp(MUTATING_TOOL_MATCHER).test(tool), "CLAUDE_MODULE_TOOL_IN_MATCHER").toBe(
      true,
    );
    const w = wired({ rule: async () => REFUSAL });
    const input = { entry: { title: "Orders", body: LETTER } };
    const outputs = [];
    for (const hook of w.hooksFor(tool))
      outputs.push(
        await hook(
          {
            hook_event_name: "PreToolUse",
            tool_name: tool,
            tool_input: input,
            tool_use_id: "toolu_log",
          } as never,
          "toolu_log",
          { signal: w.signal },
        ),
      );
    expect(w.asked, "CLAUDE_NOTE_RULE_MODULE_TOOL_ASKED").toContainEqual({
      toolUseId: "toolu_log",
      toolName: tool,
      input,
    });
    expect(outputs.map(decision), "CLAUDE_NOTE_RULE_MODULE_TOOL_DENIED").toContainEqual(
      expect.objectContaining({ permissionDecision: "deny", permissionDecisionReason: REFUSAL }),
    );
  });
});

describe("a routed application names its tool call (review F6)", () => {
  test("the application tool hands the host the runtime's id for the call, so the note card can name it", async () => {
    const handlers: Record<
      string,
      (input: Record<string, unknown>, extra: unknown) => Promise<unknown>
    > = {};
    const applied: unknown[][] = [];
    registerBrainApplicationTools(
      {
        registerTool: (
          name: string,
          _config: unknown,
          handler: (input: Record<string, unknown>, extra: unknown) => Promise<unknown>,
        ) => {
          handlers[name] = handler;
        },
      } as never,
      {
        applyBrain: async (...args: unknown[]) => {
          applied.push(args);
          return { ok: true, message: "", changes: [] };
        },
      } as never,
    );
    await handlers.write_file!(
      { path: "notes/voyage.md", content: LETTER, expectedBaseHash: null },
      { _meta: { [TOOL_USE_ID_META_KEY]: "toolu_capture" } },
    );
    expect(applied, "CLAUDE_APPLICATION_NAMES_ITS_CALL").toEqual([
      [
        { path: "notes/voyage.md", content: LETTER, expectedBaseHash: null, operation: "write" },
        "toolu_capture",
      ],
    ]);
  });
});

// #6028, ruling O1: the rule keeps mail out of notes, so it reaches only a native write that lands in the brain.
// Review F2: the host resolves in its own view, so only a directory it names as shared with the worker is beyond it.
describe("the rule reaches only native writes into the brain (#6028)", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  /** A brain beside a scratch directory the worker shares and one it does not, with the links the cases below write through. */
  function places() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-note-reach-")));
    roots.push(root);
    const brain = join(root, "brain"),
      scratch = join(root, "scratch"),
      elsewhere = join(root, "elsewhere");
    mkdirSync(join(brain, "notes"), { recursive: true });
    mkdirSync(join(scratch, "inner"), { recursive: true });
    mkdirSync(elsewhere);
    writeFileSync(join(brain, "notes/voyage.md"), "# Voyage\n");
    // From outside into the brain: a directory link, and a dangling link to a note not written yet.
    symlinkSync(join(brain, "notes"), join(scratch, "notes-link"));
    symlinkSync(join(brain, "notes/plan.md"), join(scratch, "plan-link.md"));
    // From inside the brain out of it.
    symlinkSync(scratch, join(brain, "scratch-link"));
    // A brain reached through a link of its own.
    symlinkSync(brain, join(root, "brain-link"));
    // From the shared directory through one the worker may see otherwise, and back.
    symlinkSync(join(scratch, "inner"), join(elsewhere, "back"));
    symlinkSync(join(elsewhere, "back"), join(scratch, "hop"));
    return { root, brain, scratch, elsewhere };
  }

  test("a write that lands in a shared directory outside the brain is not asked about; one that lands inside, through .. or a link, is", async () => {
    const { root, brain, scratch } = places();
    const cases: [string, Record<string, unknown>, boolean][] = [
      ["Write", { file_path: join(scratch, "ids.txt"), content: "19a0c3d2e4f50601" }, false],
      ["Write", { file_path: join(scratch, "drafts/new/ids.txt"), content: "x" }, false],
      ["Write", { file_path: join(brain, "notes/plan.md"), content: "19a0c3d2e4f50601" }, true],
      ["Write", { file_path: "notes/plan.md", content: "x" }, true],
      ["Write", { file_path: join(scratch, "../brain/notes/plan.md"), content: "x" }, true],
      ["Write", { file_path: join(scratch, "notes-link/plan.md"), content: "x" }, true],
      ["Write", { file_path: join(scratch, "notes-link/drafts/new/plan.md"), content: "x" }, true],
      ["Write", { file_path: join(scratch, "plan-link.md"), content: "x" }, true],
      ["Write", { file_path: join(root, "brain-link/notes/plan.md"), content: "x" }, true],
      [
        "Edit",
        { file_path: join(scratch, "notes-link/voyage.md"), old_string: "a", new_string: "x" },
        true,
      ],
      [
        "MultiEdit",
        {
          file_path: join(scratch, "../brain/notes/voyage.md"),
          edits: [{ old_string: "a", new_string: "x" }],
        },
        true,
      ],
      [
        "NotebookEdit",
        { notebook_path: join(scratch, "notes-link/v.ipynb"), new_source: "x" },
        true,
      ],
      ["NotebookEdit", { notebook_path: join(scratch, "v.ipynb"), new_source: "x" }, false],
    ];
    for (const [tool, input, inside] of cases) {
      const label = `${tool} ${String(input.file_path ?? input.notebook_path).replace(root, "<root>")}`;
      const h = hook({ rule: async () => REFUSAL, brainPath: brain, shared: [scratch] });
      const output = await h.call(tool, input);
      expect(h.asked.length, `CLAUDE_NOTE_RULE_REACH_ASKED ${label}`).toBe(inside ? 1 : 0);
      expect(
        decision(output).permissionDecisionReason,
        `CLAUDE_NOTE_RULE_REACH_ANSWER ${label}`,
      ).toBe(inside ? REFUSAL : undefined);
    }
  });

  test("anywhere the worker may see otherwise is asked about: its own /tmp, a directory not named as shared, a link through one, `..` (review F2)", async () => {
    const { root, brain, scratch, elsewhere } = places();
    const cases: [string, string[]][] = [
      // The worker's private /tmp: dangling on the host, and a link the worker made there is invisible to it.
      ["/tmp/brain-worker-scratch/ids.txt", [scratch]],
      ["/tmp/brain-worker-scratch/notes/plan.md", [scratch]],
      // A strict worker's alias of a brain area.
      ["/tmp/brain-worker-areas/notes/plan.md", [scratch]],
      // Outside the brain, but not a directory the host names as shared.
      [join(elsewhere, "ids.txt"), [scratch]],
      // Lands in the shared directory, through a place the worker may see otherwise.
      [join(scratch, "hop/ids.txt"), [scratch]],
      // A link inside the brain that leads out: the brain may hold the worker's own masks.
      [join(brain, "scratch-link/ids.txt"), [scratch]],
      // Physically through the link, `..` leaves the brain's notes for the brain itself.
      [`${scratch}/notes-link/../ids.txt`, [scratch]],
      ["/tmp/../" + join(scratch, "ids.txt").slice(1), [scratch]],
      // A shared directory that does not exist names nothing.
      [join(elsewhere, "ids.txt"), [join(root, "missing")]],
      // A host that names no shared directory, as every launched worker's host does.
      [join(scratch, "ids.txt"), []],
    ];
    const answers: Record<string, string | undefined> = {};
    for (const [path, shared] of cases) {
      const label = `${path.replaceAll(root, "<root>")} shared ${shared.map((dir) => dir.replace(root, "<root>")).join(",") || "none"}`;
      const h = hook({ rule: async () => REFUSAL, brainPath: brain, shared });
      const output = await h.call("Write", { file_path: path, content: "19a0c3d2e4f50601" });
      answers[label] =
        h.asked.length === 1 ? decision(output).permissionDecisionReason : "not asked";
    }
    expect(answers, "CLAUDE_NOTE_RULE_REACH_UNSHARED_REFUSED").toEqual(
      Object.fromEntries(Object.keys(answers).map((label) => [label, REFUSAL])),
    );
  });

  test("where a write lands is its nearest existing ancestor's real path; what cannot be told counts as inside", () => {
    const { root, brain, scratch } = places();
    expect(
      landingPath(join(scratch, "notes-link/a/b.md")),
      "CLAUDE_NOTE_LANDING_THROUGH_LINK",
    ).toBe(join(brain, "notes/a/b.md"));
    expect(landingPath(join(scratch, "plan-link.md")), "CLAUDE_NOTE_LANDING_DANGLING_LINK").toBe(
      join(brain, "notes/plan.md"),
    );
    symlinkSync(join(root, "loop-b"), join(scratch, "loop-a"));
    symlinkSync(join(scratch, "loop-a"), join(root, "loop-b"));
    expect(
      landingPath(join(scratch, "loop-a/x.md")),
      "CLAUDE_NOTE_LANDING_LOOP_UNKNOWN",
    ).toBeNull();
    expect(
      nativeWriteOutsideBrain("Write", { file_path: join(scratch, "loop-a/x.md") }, brain, [
        scratch,
      ]),
      "CLAUDE_NOTE_REACH_UNKNOWN_IS_INSIDE",
    ).toBe(false);
    expect(
      nativeWriteOutsideBrain("Write", { file_path: "~/ids.txt" }, brain, [scratch]),
      "CLAUDE_NOTE_REACH_HOME_IS_INSIDE",
    ).toBe(false);
    expect(
      nativeWriteOutsideBrain("Bash", { command: `echo x > ${join(scratch, "x")}` }, brain, [
        scratch,
      ]),
      "CLAUDE_NOTE_REACH_ONLY_NATIVE_WRITERS",
    ).toBe(false);
    expect(
      nativeWriteOutsideBrain("Write", { file_path: join(scratch, "ids.txt") }, brain, [scratch]),
      "CLAUDE_NOTE_REACH_SHARED_OUTSIDE",
    ).toBe(true);
  });
});
