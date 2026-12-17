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
 *
 * The first deny of a call is kept per admission, only while that admission's
 * hooks run, so a reused id starts clean (#6055), or until the runtime
 * abandons the hooks that have not returned (#6077). A launched worker's own
 * `/tmp` is free only while the worker is live, and never where it mounted
 * something of the host's (#6064); the assembled turn reads both from the
 * worker it launched, and an exited worker's `/tmp` is checked again before
 * its persistence (#6077).
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { spawn as spawnProcess } from "node:child_process";
import { query, type HookCallback } from "@anthropic-ai/claude-agent-sdk";
import * as internal from "@schlessera/brain-host-runtime/internal";
import { SAFETY_ADMISSION_REFUSALS, type PermissionRequest } from "@schlessera/brain-ui-sdk/server";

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
import { createClaudeSdkTurn } from "../src/sdk-options.js";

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
    /** The turn's sandbox plan; null for a worker whose view is the host's own. */
    plan?: Record<string, unknown> | null;
    /** The live worker's own mounts below `/tmp`, as the launcher reports them; undefined with no live worker (#6064). */
    tmpMounts?: () => readonly string[] | undefined;
  } = {},
) {
  const asked: { toolUseId: string; toolName: string; input: unknown }[] = [];
  const locks: string[] = [];
  const plan =
    options.plan === undefined
      ? // A governed typed turn, where the native writers write the brain directly.
        { profile: "governed", areas: [], maskPaths: [] }
      : options.plan;
  const wiring: PermissionWiringOptions = {
    req: {
      prompt: "Save the voyage plan",
      signal: new AbortController().signal,
      ...(plan ? { workerSandbox: plan } : {}),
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
    ...(options.tmpMounts ? { workerTmpMounts: options.tmpMounts } : {}),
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
// Review F2: the host resolves in its own view, so a name under a directory it names as shared with the worker is
// decided by where it lands there, with a sandbox plan or without. Without one, nothing else is beyond the rule (#6062).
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
    // A governed turn's sandbox plan, the only one whose native writes run (`toolAvailabilityRefusal`): a name under
    // the shared directory is still decided by where it lands there (#6062).
    for (const [tool, input, inside] of cases) {
      const label = `${tool} ${String(input.file_path ?? input.notebook_path).replace(root, "<root>")}`;
      const h = hook({
        rule: async () => REFUSAL,
        brainPath: brain,
        shared: [scratch],
        plan: { profile: "governed", brain, areas: [], maskPaths: [] },
      });
      const output = await h.call(tool, input);
      expect(h.asked.length, `CLAUDE_NOTE_RULE_REACH_ASKED ${label}`).toBe(inside ? 1 : 0);
      expect(
        decision(output).permissionDecisionReason,
        `CLAUDE_NOTE_RULE_REACH_ANSWER ${label}`,
      ).toBe(inside ? REFUSAL : undefined);
    }
  });

  // With no plan the gate runs no Write, Edit or NotebookEdit at all (`toolAvailabilityRefusal`), so the reach is
  // asked of `nativeWriteOutsideBrain` itself.
  test("with no sandbox plan, anywhere the worker may see otherwise is checked: its own /tmp, a directory not named as shared, a link through one, `..` (review F2)", () => {
    const { root, brain, scratch, elsewhere } = places();
    const cases: [string, string[]][] = [
      // The worker's private /tmp: dangling on the host, and a link the worker made there is invisible to it.
      ["/tmp/brain-worker-scratch/ids.txt", [scratch]],
      ["/tmp/brain-worker-scratch/notes/plan.md", [scratch]],
      // A strict worker's alias of a brain area.
      ["/tmp/brain-worker-areas/notes/plan.md", [scratch]],
      // Outside the brain, but not a directory the host names as shared.
      [join(elsewhere, "ids.txt"), [scratch]],
      // A brain reached through a link of its own, outside every shared directory.
      [join(root, "brain-link/notes/plan.md"), [scratch]],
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
    const beyond: Record<string, boolean> = {};
    for (const [path, shared] of cases) {
      const label = `${path.replaceAll(root, "<root>")} shared ${shared.map((dir) => dir.replace(root, "<root>")).join(",") || "none"}`;
      beyond[label] = nativeWriteOutsideBrain(
        "Write",
        { file_path: path, content: "19a0c3d2e4f50601" },
        brain,
        shared,
      );
    }
    expect(beyond, "CLAUDE_NOTE_REACH_NO_PLAN_UNSHARED_CHECKED").toEqual(
      Object.fromEntries(Object.keys(beyond).map((label) => [label, false])),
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

// #6062, maintainer ruling O2: a launched worker's /tmp is a private tmpfs of its own, so a native write there is
// beyond the rule. The host cannot see the worker's mounts (#6028 review F2), so it decides from the name and the
// turn's sandbox plan alone, and still checks the brain, every place the launcher mounts host content at in that
// /tmp, anything outside it, and any name it cannot place.
describe("a launched worker's own /tmp is beyond the rule (#6062, ruling O2)", () => {
  const BRAIN = "/srv/odysseus-brain";
  const THREAD = "19a0c3d2e4f50601";
  /** A governed turn's plan, the only one whose native writes run (`toolAvailabilityRefusal`). */
  const PLAN = { profile: "governed", brain: BRAIN, areas: [], maskPaths: [] };
  type Call = readonly [tool: string, input: Record<string, unknown>];
  const write = (file_path: unknown): Call => [
    "Write",
    { file_path, content: `Thread ${THREAD} has the plan.` },
  ];
  /**
   * What each call met at the gate: the rule's refusal when the hook asked the rule, else "not asked". The
   * worker is live and mounted nothing of its own below `/tmp` unless `tmpMounts` says otherwise (#6064).
   */
  async function answers(
    calls: readonly Call[],
    options: {
      brainPath?: string;
      plan?: Record<string, unknown>;
      tmpMounts?: () => readonly string[] | undefined;
    } = {},
  ) {
    const seen: Record<string, string> = {};
    for (const [tool, input] of calls) {
      const h = hook({
        rule: async () => REFUSAL,
        brainPath: options.brainPath ?? BRAIN,
        plan: options.plan ?? PLAN,
        tmpMounts: options.tmpMounts ?? (() => []),
      });
      const output = await h.call(tool, input);
      seen[`${tool} ${JSON.stringify(input.file_path ?? input.notebook_path)}`] =
        h.asked.length === 1
          ? (decision(output).permissionDecisionReason ?? "asked, let go")
          : "not asked";
    }
    return seen;
  }
  const every = (seen: Record<string, string>, answer: string) =>
    Object.fromEntries(Object.keys(seen).map((label) => [label, answer]));

  test("a native write into the worker's own /tmp holding a Gmail id is not asked about", async () => {
    const seen = await answers([
      write("/tmp/odysseus-scratch.md"),
      write("/tmp/brain-worker-scratch/ids.md"),
      write("/tmp/brain-worker-home/.local/state/ids.md"),
      write("/tmp/./odysseus-drafts//plan.md"),
      [
        "Edit",
        {
          file_path: "/tmp/odysseus-scratch.md",
          old_string: "plan",
          new_string: `thread ${THREAD}`,
        },
      ],
      [
        "MultiEdit",
        {
          file_path: "/tmp/odysseus-drafts/plan.md",
          edits: [{ old_string: "plan", new_string: `thread ${THREAD}` }],
        },
      ],
      ["NotebookEdit", { notebook_path: "/tmp/voyage.ipynb", new_source: `thread ${THREAD}` }],
    ]);
    expect(seen, "CLAUDE_NOTE_REACH_OWN_TMP_NOT_ASKED").toEqual(every(seen, "not asked"));
  });

  test("the brain root is checked, by the host's name for it and by the plan's, and so is every place above it", async () => {
    const seen = {
      ...(await answers([write(`${BRAIN}/notes/plan.md`)])),
      // A brain under /tmp, as the plan names it.
      ...(await answers([write("/tmp/ithaca/brain/notes/plan.md"), write("/tmp/ithaca")], {
        plan: { ...PLAN, brain: "/tmp/ithaca/brain" },
      })),
      // As the host names it, with a plan that names none.
      ...(await answers([write("/tmp/ithaca/brain/.brain/scratch/ids.md")], {
        brainPath: "/tmp/ithaca/brain",
        plan: { profile: "governed", areas: [], maskPaths: [] },
      })),
    };
    expect(seen, "CLAUDE_NOTE_REACH_BRAIN_ROOT_CHECKED").toEqual(every(seen, REFUSAL));
  });

  test("a writable area's alias is checked, the whole alias root with it", async () => {
    const seen = await answers([
      write("/tmp/brain-worker-areas/scratch/ids.md"),
      write("/tmp/brain-worker-areas/workspaces/voyage/plan.md"),
      write("/tmp/brain-worker-areas"),
    ]);
    expect(seen, "CLAUDE_NOTE_REACH_AREA_ALIAS_CHECKED").toEqual(every(seen, REFUSAL));
    // A strict turn mounts its areas there; its gate runs no native write, but its plan reads the same.
    const strict = {
      ...PLAN,
      profile: "strict",
      areas: [
        {
          name: "scratch",
          rel: ".brain/scratch",
          mount: { writable: true, path: `${BRAIN}/.brain/scratch` },
        },
      ],
    };
    expect(
      nativeWriteOutsideBrain(
        "MultiEdit",
        { file_path: "/tmp/brain-worker-areas/scratch/ids.md" },
        BRAIN,
        [],
        strict,
        [],
      ),
      "CLAUDE_NOTE_REACH_STRICT_AREA_ALIAS_CHECKED",
    ).toBe(false);
  });

  test("a managed worktree is checked", async () => {
    const seen = await answers(
      [write("/tmp/brain-worktrees/ithaca-ledger/README.md"), write("/tmp/brain-worktrees")],
      { plan: { ...PLAN, worktrees: { source: "/srv/odysseus-pool/generation-1" } } },
    );
    expect(seen, "CLAUDE_NOTE_REACH_WORKTREE_CHECKED").toEqual(every(seen, REFUSAL));
  });

  test("the data tree is checked", async () => {
    const seen = await answers(
      [
        write("/tmp/brain-worker-data/notes/plan.md"),
        write("/tmp/brain-worker-data/.brain-index/plan.md"),
      ],
      {
        plan: {
          ...PLAN,
          dataTree: { root: "/srv/odysseus-data/turn-1", index: "/srv/odysseus-data/turn-1-index" },
        },
      },
    );
    expect(seen, "CLAUDE_NOTE_REACH_DATA_TREE_CHECKED").toEqual(every(seen, REFUSAL));
  });

  test("a shared reference view is checked", async () => {
    const seen = await answers([write("/tmp/brain-reference/public/odyssey/README.md")], {
      plan: { ...PLAN, references: { public: "/srv/odysseus-pool/public-view" } },
    });
    expect(seen, "CLAUDE_NOTE_REACH_REFERENCE_CHECKED").toEqual(every(seen, REFUSAL));
  });

  test("the runtime's state directory, whose memory notes outlive the turn, is checked (D46)", async () => {
    const seen = await answers(
      [
        write("/tmp/brain-worker-state/projects/odysseus/memory/suitors.md"),
        write("/tmp/brain-worker-state/settings.json"),
      ],
      { plan: PLAN },
    );
    expect(seen, "CLAUDE_NOTE_REACH_WORKER_STATE_CHECKED").toEqual(every(seen, REFUSAL));
  });

  test("a runtime path the plan restores is checked, at its own name and at its real path, with every place above and below it (review F2)", async () => {
    // The launcher binds each one read-only at both names (`bindBack`, `temporaryRuntimeMounts`): a host link
    // inside it may lead into the brain, so a write there is not the worker's own.
    const real = realpathSync(mkdtempSync("/tmp/odysseus-runtime-"));
    const repoTmp = join(import.meta.dir, "../../../tmp");
    mkdirSync(repoTmp, { recursive: true });
    const outside = mkdtempSync(join(repoTmp, "odysseus-runtime-alias-"));
    const alias = join(outside, "claude");
    symlinkSync(real, alias);
    try {
      const plan = { ...PLAN, readPaths: ["/tmp/odysseus-install/bin/claude", alias] };
      const seen = await answers(
        [
          write("/tmp/odysseus-install/bin/claude"),
          write("/tmp/odysseus-install/bin/claude/notes-link/plan.md"),
          write("/tmp/odysseus-install"),
          write(`${real}/notes-link/plan.md`),
          write(real),
        ],
        { plan },
      );
      expect(seen, "CLAUDE_NOTE_REACH_RUNTIME_MOUNT_CHECKED").toEqual(every(seen, REFUSAL));
      expect(
        await answers([write("/tmp/odysseus-scratch.md"), write("/tmp/odysseus-installer.md")], {
          plan,
        }),
        "CLAUDE_NOTE_REACH_RUNTIME_MOUNT_LEAVES_OWN_TMP",
      ).toEqual({
        'Write "/tmp/odysseus-scratch.md"': "not asked",
        'Write "/tmp/odysseus-installer.md"': "not asked",
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(real, { recursive: true, force: true });
    }
  });

  test("a name holding `..` is checked, even one that reads as the worker's own", async () => {
    const seen = await answers([
      write("/tmp/odysseus-scratch/../odysseus-ids.md"),
      write("/tmp/brain-worker-scratch/notes-link/../plan.md"),
      write(`/tmp/..${BRAIN}/notes/plan.md`),
    ]);
    expect(seen, "CLAUDE_NOTE_REACH_DOTDOT_CHECKED").toEqual(every(seen, REFUSAL));
  });

  test("a name starting `~` is checked", async () => {
    const seen = await answers([write("~/ids.md"), write("~odysseus/ids.md"), write("~")]);
    expect(seen, "CLAUDE_NOTE_REACH_TILDE_CHECKED").toEqual(every(seen, REFUSAL));
  });

  test("a relative name resolves against the brain and is checked", async () => {
    const seen = await answers([
      write("notes/plan.md"),
      write("./ids.md"),
      write("tmp/ids.md"),
      write("ids.md"),
    ]);
    expect(seen, "CLAUDE_NOTE_REACH_RELATIVE_CHECKED").toEqual(every(seen, REFUSAL));
  });

  test("a name that cannot be placed is checked", async () => {
    const seen = await answers([write(""), write("/tmp/ids\u0000.md"), write(42)]);
    expect(seen, "CLAUDE_NOTE_REACH_UNPLACEABLE_CHECKED").toEqual(every(seen, REFUSAL));
  });

  test("outside its /tmp the worker sees the host's root, where nothing is its own and a name may lead into the brain: checked", async () => {
    const seen = await answers([
      // Its working directory is the brain.
      write("/proc/self/cwd/notes/plan.md"),
      write(`/proc/1/root${BRAIN}/notes/plan.md`),
      write("/home/odysseus/ids.md"),
      write("/var/tmp/ids.md"),
      write("/dev/shm/ids.md"),
      write("/tmp"),
    ]);
    expect(seen, "CLAUDE_NOTE_REACH_OUTSIDE_TMP_CHECKED").toEqual(every(seen, REFUSAL));
  });

  test("the plan is what frees the worker's /tmp: without one only a shared directory is beyond the rule", () => {
    expect(
      nativeWriteOutsideBrain(
        "Write",
        { file_path: "/tmp/odysseus-scratch.md" },
        BRAIN,
        [],
        PLAN,
        [],
      ),
      "CLAUDE_NOTE_REACH_PLAN_OWN_TMP",
    ).toBe(true);
    expect(
      nativeWriteOutsideBrain("Write", { file_path: "/tmp/odysseus-scratch.md" }, BRAIN, []),
      "CLAUDE_NOTE_REACH_NO_PLAN_CHECKED",
    ).toBe(false);
    expect(
      nativeWriteOutsideBrain(
        "Bash",
        { command: "printf x > /tmp/odysseus-scratch.md" },
        BRAIN,
        [],
        PLAN,
      ),
      "CLAUDE_NOTE_REACH_PLAN_ONLY_NATIVE_WRITERS",
    ).toBe(false);
  });

  // #6064 item 1: a runtime path the launcher derived from the worker's command, which the plan does not name.
  test("a place the live worker mounts below /tmp is checked, at, under and above it, and the rest of /tmp stays free (#6064)", async () => {
    const tmpMounts = () => ["/tmp/odysseus-bunx/bin/bun", "/tmp/odysseus-bunx-real/bun"];
    const seen = await answers(
      [
        write("/tmp/odysseus-bunx/bin/bun"),
        write("/tmp/odysseus-bunx/bin/bun/notes-link/plan.md"),
        write("/tmp/odysseus-bunx"),
        write("/tmp/odysseus-bunx-real/bun/notes-link/plan.md"),
      ],
      { tmpMounts },
    );
    expect(seen, "CLAUDE_NOTE_REACH_LIVE_MOUNT_CHECKED").toEqual(every(seen, REFUSAL));
    expect(
      await answers([write("/tmp/odysseus-scratch.md"), write("/tmp/odysseus-bunx-cache.md")], {
        tmpMounts,
      }),
      "CLAUDE_NOTE_REACH_LIVE_MOUNT_LEAVES_OWN_TMP",
    ).toEqual({
      'Write "/tmp/odysseus-scratch.md"': "not asked",
      'Write "/tmp/odysseus-bunx-cache.md"': "not asked",
    });
  });

  test("with no live worker, or a wiring that cannot see one, every name in /tmp is checked (#6064)", async () => {
    const calls = [write("/tmp/odysseus-scratch.md"), write("/tmp/brain-worker-scratch/ids.md")];
    const seen = {
      ...(await answers(calls, { tmpMounts: () => undefined })),
      ...Object.fromEntries(
        await Promise.all(
          calls.map(async ([tool, input]) => {
            const h = hook({ rule: async () => REFUSAL, brainPath: BRAIN, plan: PLAN });
            const output = await h.call(tool, input);
            return [
              `unseen ${JSON.stringify(input.file_path)}`,
              h.asked.length === 1
                ? (decision(output).permissionDecisionReason ?? "asked, let go")
                : "not asked",
            ];
          }),
        ),
      ),
    };
    expect(seen, "CLAUDE_NOTE_REACH_NO_LIVE_WORKER_CHECKED").toEqual(every(seen, REFUSAL));
    expect(
      nativeWriteOutsideBrain("Write", { file_path: "/tmp/odysseus-scratch.md" }, BRAIN, [], PLAN),
      "CLAUDE_NOTE_REACH_UNKNOWN_MOUNTS_CHECKED",
    ).toBe(false);
  });
});

// #6055 items 1-2: the first deny of a call is kept per admission, and only while that admission's hooks run.
describe("each admission of a call has its own first deny (#6055)", () => {
  /**
   * A typed turn whose admission view can be taken out of recording mid-test. While `held` names a wait, every
   * hook that starts waits on it for the view's recording, as the host's collector makes it.
   */
  function staled(firstDenials?: Map<string, unknown>, held?: { wait?: Promise<void> }) {
    let snapshot = {
      evidenceRevision: "1",
      trustRevision: "1",
      authorityEpoch: "1",
      scope: "ithaca",
      policyHash: null,
      restricted: false,
      recordingAvailable: true,
      authorityCurrent: true,
    };
    const signal = new AbortController().signal;
    const wiring = createPermissionWiring({
      req: {
        prompt: "Save the voyage plan",
        signal,
        workerSandbox: { profile: "governed", areas: [], maskPaths: [] },
        bridge: {
          emit: () => {},
          requestPermission: async () => ({ behavior: "allow" }),
          admissionSafety: {
            read: () => snapshot,
            subscribe: () => () => {},
            pendingRecording: () => (held?.wait ? [held.wait] : []),
          },
          googleNoteRule: async () => REFUSAL,
        },
      } as never,
      allowedTools: ["Read", "Write", "Bash"],
      confirmPatterns: [],
      brainPath: "/srv/odysseus-brain",
      turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
      childEnv: {},
      log: () => {},
      observeFile: () => undefined,
      ...(firstDenials ? { firstDenials } : {}),
    } as PermissionWiringOptions);
    const hooksFor = (toolName: string) =>
      wiring
        .hooks!.PreToolUse!.filter(
          (group) => group.matcher === undefined || new RegExp(group.matcher).test(toolName),
        )
        .flatMap((group) => group.hooks);
    /** `hookSignal`: the abort signal the SDK hands this one hook, which it raises when it abandons the hook. */
    const run = (
      hook: ReturnType<typeof hooksFor>[number],
      tool: string,
      input: unknown,
      id: string,
      hookSignal: AbortSignal = signal,
    ) =>
      hook(
        {
          hook_event_name: "PreToolUse",
          tool_name: tool,
          tool_input: input,
          tool_use_id: id,
        } as never,
        id,
        { signal: hookSignal },
      );
    /** The hook of the group whose matcher names the tool, and the others: the mutating hook asks the rule. */
    const split = (toolName: string) => {
      const groups = wiring.hooks!.PreToolUse!.filter(
        (group) => group.matcher === undefined || new RegExp(group.matcher).test(toolName),
      );
      const named = groups.filter((group) => group.matcher !== undefined);
      return {
        named: named.flatMap((group) => group.hooks),
        rest: groups.filter((group) => group.matcher === undefined).flatMap((group) => group.hooks),
      };
    };
    return {
      hooksFor,
      split,
      run,
      stale() {
        snapshot = { ...snapshot, recordingAvailable: false };
      },
    };
  }
  const reasons = (outputs: unknown[]) =>
    outputs
      .map((output) => decision(output as never))
      .filter((answer) => answer.permissionDecision === "deny")
      .map((answer) => answer.permissionDecisionReason);
  const NOTE = { file_path: "/srv/odysseus-brain/notes/voyage.md", content: LETTER };

  test("a reused tool-use id's deny carries its own reason, not the earlier call's", async () => {
    for (const reuse of ["Write", "Bash"] as const) {
      const s = staled();
      const first = await Promise.all(
        s.hooksFor("Write").map((hook) => s.run(hook, "Write", NOTE, "toolu_reused")),
      );
      expect(reasons(first), `CLAUDE_FIRST_DENY_IS_THE_RULES ${reuse}`).toEqual([REFUSAL]);
      // The runtime admits a later call under the same id, after a safety change: every hook refuses it as stale.
      s.stale();
      const input = reuse === "Write" ? NOTE : { command: "ls notes" };
      const later = await Promise.all(
        s.hooksFor(reuse).map((hook) => s.run(hook, reuse, input, "toolu_reused")),
      );
      expect(reasons(later).length, `CLAUDE_REUSED_ID_DENIED ${reuse}`).toBeGreaterThan(0);
      expect(reasons(later), `CLAUDE_REUSED_ID_OWN_REASON ${reuse}`).toEqual(
        reasons(later).map(() => SAFETY_ADMISSION_REFUSALS.recording_unavailable),
      );
    }
  });

  test("a later admission under an id whose earlier admission is still open keeps its own reason", async () => {
    const held = new Map<string, unknown>();
    const wait: { wait?: Promise<void> } = {};
    const s = staled(held, wait);
    const { named, rest } = s.split("Write");
    expect([named.length, rest.length > 0], "CLAUDE_OPEN_ADMISSION_HOOKS").toEqual([1, true]);
    // The first admission: the rule refuses it; its other hooks are still waiting on the view's recording.
    const first = [await s.run(named[0]!, "Write", NOTE, "toolu_open")];
    let release = () => {};
    wait.wait = new Promise<void>((done) => (release = done));
    const open = rest.map((hook) => s.run(hook, "Write", NOTE, "toolu_open"));
    delete wait.wait;
    expect(reasons(first), "CLAUDE_OPEN_FIRST_DENY_IS_THE_RULES").toEqual([REFUSAL]);
    expect(held.size, "CLAUDE_OPEN_ADMISSION_HELD").toBe(1);
    // A second admission under the same id, after a safety change, while the first is still open.
    s.stale();
    const later = await Promise.all(
      s.hooksFor("Write").map((hook) => s.run(hook, "Write", NOTE, "toolu_open")),
    );
    expect(reasons(later).length, "CLAUDE_OPEN_LATER_DENIED").toBeGreaterThan(0);
    expect(reasons(later), "CLAUDE_OPEN_LATER_OWN_REASON").toEqual(
      reasons(later).map(() => SAFETY_ADMISSION_REFUSALS.recording_unavailable),
    );
    release();
    expect(reasons(await Promise.all(open)), "CLAUDE_OPEN_FIRST_KEEPS_THE_RULES_REASON").toEqual(
      rest.map(() => REFUSAL),
    );
    expect(held.size, "CLAUDE_OPEN_ADMISSIONS_RELEASED").toBe(0);
  });

  test("a call's first deny is held while its hooks run, and released once the last of them returns", async () => {
    const held = new Map<string, unknown>();
    const s = staled(held);
    const hooks = s.hooksFor("Write");
    expect(hooks.length, "CLAUDE_WRITE_HAS_SIBLING_HOOKS").toBeGreaterThan(1);
    const outputs = [await s.run(hooks[0]!, "Write", NOTE, "toolu_settled")];
    expect(reasons(outputs), "CLAUDE_FIRST_HOOK_DENIES").toEqual([REFUSAL]);
    expect(held.size, "CLAUDE_FIRST_DENY_HELD_WHILE_SIBLINGS_RUN").toBe(1);
    for (const hook of hooks.slice(1))
      outputs.push(await s.run(hook, "Write", NOTE, "toolu_settled"));
    expect(held.size, "CLAUDE_FIRST_DENY_RELEASED_ON_SETTLE").toBe(0);
    // A call none of whose hooks denies leaves nothing behind either.
    await Promise.all(
      s
        .hooksFor("Read")
        .map((hook) => s.run(hook, "Read", { file_path: "notes/a.md" }, "toolu_read")),
    );
    expect(held.size, "CLAUDE_ALLOWED_CALL_LEAVES_NOTHING").toBe(0);
  });

  // #6077 item 4: the SDK aborts each in-flight hook callback's signal when the runtime cancels it and when the turn's
  // query ends (`Query.cleanup` in @anthropic-ai/claude-agent-sdk 0.3.293), so a hook that never returns is abandoned.
  test("an admission whose sibling hooks never return holds nothing once the runtime abandons them at the turn's end", async () => {
    const held = new Map<string, unknown>();
    const wait: { wait?: Promise<void> } = {};
    const s = staled(held, wait);
    const { named, rest } = s.split("Write");
    expect(reasons([await s.run(named[0]!, "Write", NOTE, "toolu_abandoned")])).toEqual([REFUSAL]);
    // Its other hooks wait on a recording that never comes.
    const turnEnd = new AbortController();
    let late = () => {};
    wait.wait = new Promise<void>((done) => (late = done));
    const open = rest.map((hook) => s.run(hook, "Write", NOTE, "toolu_abandoned", turnEnd.signal));
    delete wait.wait;
    expect(held.size, "CLAUDE_ABANDONED_HELD_WHILE_OPEN").toBe(1);
    turnEnd.abort();
    expect(held.size, "CLAUDE_ABANDONED_RELEASED_AT_TURN_END").toBe(0);
    // Should an abandoned hook still return later, it leaves nothing behind either.
    late();
    const answers = reasons(await Promise.all(open));
    expect(answers.length, "CLAUDE_ABANDONED_LATE_HOOKS_DENY").toBe(rest.length);
    expect(held.size, "CLAUDE_ABANDONED_LATE_RETURN_LEAVES_NOTHING").toBe(0);
    // A hook handed a signal the runtime has already raised is abandoned from its start.
    const before = new Map<string, unknown>();
    const never: { wait?: Promise<void> } = {};
    const t = staled(before, never);
    const gone = t.split("Write");
    expect(reasons([await t.run(gone.named[0]!, "Write", NOTE, "toolu_gone")])).toEqual([REFUSAL]);
    never.wait = new Promise<void>(() => {});
    gone.rest.forEach((hook) => void t.run(hook, "Write", NOTE, "toolu_gone", turnEnd.signal));
    delete never.wait;
    expect(before.size, "CLAUDE_ABANDONED_BEFORE_START_HOLDS_NOTHING").toBe(0);
  });

  const SESSION = "77777777-7777-4777-8777-777777777777";
  /**
   * A keyless runtime for the installed SDK's `query`, run as `process.execPath -e`: it answers the SDK's control
   * requests and, on the user's message, runs `onUser`. In scope there and in `onResponse`, which runs on each
   * control response the SDK writes back (`frame`): `send`, `hookRequest(requestId, toolUseId)`, which asks for the
   * PreToolUse hook on a Write, and `endTurn()`, which sends the turn's result and exits.
   */
  function keylessRuntime(onUser: string, onResponse = ""): string {
    return `
import { createInterface } from "node:readline";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
setTimeout(() => { console.error("Keyless SDK fixture did not finish its protocol exchange"); process.exit(1); }, 20000);
let callback;
const hookRequest = (requestId, toolUseId) => send({ type: "control_request", request_id: requestId, request: { subtype: "hook_callback", callback_id: callback, input: { hook_event_name: "PreToolUse", session_id: "${SESSION}", cwd: process.cwd(), transcript_path: "", tool_name: "Write", tool_input: { file_path: "/tmp/odysseus-scratch.md", content: "The raft is ready." }, tool_use_id: toolUseId } } });
const endTurn = () => {
  send({ type: "result", subtype: "success", session_id: "${SESSION}", uuid: "odysseus-result", is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: "", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, modelUsage: {}, permission_denials: [] });
  process.exit(0);
};
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request.subtype === "initialize") {
    callback = frame.request.hooks.PreToolUse.at(-1).hookCallbackIds[0];
    send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: { commands: [], models: [], account: { tokenSource: "none", apiProvider: "firstParty" } } } });
  } else if (frame.type === "control_request") {
    send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: { settings: {}, sources: [] } } });
  } else if (frame.type === "control_response") {
    ${onResponse}
  } else if (frame.type === "user") {
    send({ type: "system", subtype: "init", session_id: "${SESSION}", model: "claude-sonnet-5-5", claude_code_version: "fixture-native", apiKeySource: "none" });
    ${onUser}
  }
}
`;
  }

  /** One turn of the installed SDK's `query` against `runtime`, with `hook` its only PreToolUse hook: the kinds of message it streamed. */
  async function keylessTurn(runtime: string, hook: HookCallback): Promise<string[]> {
    const root = mkdtempSync(join(tmpdir(), "odysseus-keyless-hook-"));
    try {
      const turn = query({
        prompt: "Odysseus checks the raft.",
        options: {
          cwd: root,
          hooks: { PreToolUse: [{ hooks: [hook] }] },
          spawnClaudeCodeProcess: (spawn) =>
            spawnProcess(process.execPath, ["-e", runtime], {
              cwd: root,
              env: {
                PATH: "/usr/bin:/bin",
                HOME: root,
                CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
              },
              stdio: ["pipe", "pipe", "inherit"],
              signal: spawn.signal,
            }),
        },
      });
      const kinds: string[] = [];
      for await (const message of turn) kinds.push(message.type);
      return kinds;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // What the release above relies on, pinned on the installed SDK: a hook callback still running when the turn's
  // query ends has its own signal raised. A keyless runtime asks for one PreToolUse hook, then ends the turn
  // without waiting for its answer.
  test("the installed SDK raises a still-running hook's signal when the turn's query ends", async () => {
    const signals: AbortSignal[] = [];
    const kinds = await keylessTurn(
      keylessRuntime(`hookRequest("odysseus-abandoned-hook", "toolu_abandoned");
    endTurn();`),
      // Never answers: it waits on a recording that never comes.
      async (_input, _id, { signal }) => {
        signals.push(signal);
        return new Promise<never>(() => {});
      },
    );
    expect(kinds, "SDK_FIXTURE_TURN_ENDED").toContain("result");
    expect(signals.length, "SDK_HOOK_STARTED").toBe(1);
    // The stream ends only once the query's cleanup has run.
    expect(signals[0]!.aborted, "SDK_RAISES_ABANDONED_HOOK_SIGNAL_AT_QUERY_END").toBe(true);
  });

  // The other half (#6106): a hook callback the runtime cancels (`control_cancel_request`) has its own signal raised
  // then, while the query is still open. The keyless runtime asks for one hook, cancels it and asks for a second.
  // The SDK handles the runtime's frames in order, so the second sees whether the cancellation raised the first's
  // signal; the turn ends only once the second has answered.
  test("the installed SDK raises a hook's signal when the runtime cancels it while the query is open", async () => {
    const signals = new Map<string, AbortSignal>();
    let raisedWhenProbed: boolean | undefined;
    const kinds = await keylessTurn(
      keylessRuntime(
        `hookRequest("odysseus-cancelled-hook", "toolu_cancelled");
    send({ type: "control_cancel_request", request_id: "odysseus-cancelled-hook" });
    hookRequest("odysseus-probe-hook", "toolu_probe");`,
        `if (frame.response.request_id === "odysseus-probe-hook") endTurn();`,
      ),
      async (input, _id, { signal }) => {
        const id = "tool_use_id" in input ? input.tool_use_id : "";
        if (id === "toolu_probe") {
          raisedWhenProbed = signals.get("toolu_cancelled")?.aborted;
          return {};
        }
        signals.set(id, signal);
        // Never answers: only the runtime's cancellation ends it.
        return new Promise<never>(() => {});
      },
    );
    expect(kinds, "SDK_CANCEL_FIXTURE_TURN_ENDED").toContain("result");
    expect([...signals.keys()], "SDK_CANCELLED_HOOK_STARTED").toEqual(["toolu_cancelled"]);
    expect(raisedWhenProbed, "SDK_RAISES_CANCELLED_HOOK_SIGNAL_WHILE_QUERY_OPEN").toBe(true);
  });
});

// #6077 items 1-2: the gate the turn assembles reads the mounts of the worker that turn launched, and only while it
// is live. Reach tests hand the gate their own callback, so only the assembled turn proves the two are joined.
describe("the assembled turn reads the live worker's own /tmp (#6077)", () => {
  const MiB = 1024 * 1024;
  /** A place the worker's launch mounts something of the host's at, below /tmp, as the launcher reports it. */
  const MOUNT = "/tmp/odysseus-bunx/bin/bun";
  /** One governed typed turn assembled as the backend assembles it, whose worker launch is a fake the test ends. */
  async function assembled() {
    const repoTmp = join(import.meta.dir, "../../../tmp");
    mkdirSync(repoTmp, { recursive: true });
    const root = realpathSync(mkdtempSync(join(repoTmp, "odysseus-assembled-reach-")));
    const brain = join(root, "brain"),
      config = join(root, "config"),
      home = join(root, "home");
    for (const dir of [brain, config, home]) mkdirSync(dir);
    writeFileSync(join(brain, "brain.config.json"), "{}");
    writeFileSync(join(config, "settings.json"), "{}");
    const asked: string[] = [];
    const exit = Promise.withResolvers<number>();
    void exit.promise.catch(() => {});
    const stdin = new PassThrough(),
      stdout = new PassThrough(),
      stderr = new PassThrough();
    const handle = (name: string) => {
      const path = join(root, name);
      mkdirSync(path, { recursive: true });
      return {
        root: path,
        space: () => ({ total: MiB, free: MiB }),
        close() {},
        async closeAsync() {},
      };
    };
    const state = handle("state");
    const ended = () => {
      stdout.end();
      stderr.end();
      exit.resolve(0);
    };
    const launched = {
      pid: 0,
      stdin,
      stdout,
      stderr,
      exited: exit.promise,
      state,
      turnTemp: handle("worker-tmp"),
      tmpMounts: Object.freeze([MOUNT]),
      kill: ended,
      async released() {},
      limitReport: () => ({ hits: [], fatal: false }),
    };
    const launch = spyOn(internal, "launchAgentWorkerAsync").mockImplementation(
      (async () => launched) as never,
    );
    const host = spyOn(internal, "requireWorkerHostAsync").mockImplementation((async () => ({
      ok: true,
    })) as never);
    const started = Promise.withResolvers<void>();
    /** Holds the worker's memory note while the test looks at the gate, as a host recording it off its loop would. */
    const persisting = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const controller = new AbortController();
    const turn = createClaudeSdkTurn({
      backend: { brainPath: brain },
      req: {
        prompt: "Chart the course to Ithaca",
        signal: controller.signal,
        workerSandbox: {
          brain,
          profile: "governed",
          restricted: false,
          areas: [],
          scratchAliasesRemoved: [],
        },
        workerStarted: () => started.resolve(),
        persistClaudeMemory: async (_change: unknown, save: () => void) => {
          persisting.resolve();
          await release.promise;
          save();
        },
        bridge: {
          emit() {},
          requestPermission: async () => ({ behavior: "allow" }),
          googleNoteRule: async (write: { toolUseId: string }) => {
            asked.push(write.toolUseId);
            return REFUSAL;
          },
        },
      } as never,
      profile: {
        id: "fixture",
        label: "Fixture",
        requiredEnvKeys: [],
        buildEnv: () => ({}),
      } as never,
      turnEnvironment: { HOME: home },
      abortController: controller,
      allowedTools: ["Read", "Write"],
      confirmPatterns: [],
      turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
      log() {},
    });
    let calls = 0;
    /** Whether the gate the turn registered asks the rule about a native write to `file_path`. */
    async function checked(file_path: string) {
      const id = `toolu_assembled_${++calls}`;
      await Promise.all(
        turn.options
          .hooks!.PreToolUse!.filter(
            (group) => group.matcher === undefined || new RegExp(group.matcher).test("Write"),
          )
          .flatMap((group) => group.hooks)
          .map((hook) =>
            hook(
              {
                hook_event_name: "PreToolUse",
                tool_name: "Write",
                tool_input: { file_path, content: "Thread 19a0c3d2e4f50601 has the plan." },
                tool_use_id: id,
              } as never,
              id,
              { signal: new AbortController().signal },
            ),
          ),
      );
      return asked.includes(id);
    }
    return {
      checked,
      persisting: persisting.promise,
      /** Launches the turn's worker through the runtime's spawn, as the SDK does, and waits until it is live. */
      async start() {
        const child = turn.options.spawnClaudeCodeProcess!({
          command: "/bin/true",
          args: [],
          env: { ...turn.options.env, CLAUDE_CONFIG_DIR: config, HOME: home },
          signal: controller.signal,
        } as never);
        child.on("error", () => {});
        await started.promise;
        expect(launch, "CLAUDE_ASSEMBLED_WORKER_LAUNCHED").toHaveBeenCalledTimes(1);
      },
      /** The worker exits holding one memory note, which the turn persists after it is gone. */
      exit() {
        const project = `projects/${brain.replace(/[^a-zA-Z0-9]/g, "-")}`;
        mkdirSync(join(state.root, project, "memory"), { recursive: true });
        writeFileSync(join(state.root, project, "memory", "suitors.md"), "The suitors wait.\n");
        ended();
      },
      release: () => release.resolve(),
      async close() {
        release.resolve();
        ended();
        try {
          await turn.finishWorker().catch(() => {});
        } finally {
          launch.mockRestore();
          host.mockRestore();
          rmSync(root, { recursive: true, force: true });
        }
      },
    };
  }

  test("the gate frees the worker's own /tmp only while the worker the turn launched is live, and checks where it mounts the host's (#6077 item 1)", async () => {
    const t = await assembled();
    try {
      expect(
        await t.checked("/tmp/odysseus-scratch.md"),
        "CLAUDE_ASSEMBLED_NO_WORKER_CHECKED",
      ).toBe(true);
      await t.start();
      expect(
        await t.checked("/tmp/odysseus-scratch.md"),
        "CLAUDE_ASSEMBLED_LIVE_OWN_TMP_FREE",
      ).toBe(false);
      expect(
        await t.checked(`${MOUNT}/notes-link/plan.md`),
        "CLAUDE_ASSEMBLED_LIVE_MOUNT_CHECKED",
      ).toBe(true);
    } finally {
      await t.close();
    }
  });

  test("once the worker exits, every name in /tmp is checked again while its persistence is still running (#6077 item 2)", async () => {
    const t = await assembled();
    try {
      await t.start();
      expect(await t.checked("/tmp/odysseus-scratch.md"), "CLAUDE_EXITED_BEFORE_EXIT_FREE").toBe(
        false,
      );
      t.exit();
      // The turn is persisting the exited worker's memory note, held by the host.
      await t.persisting;
      expect(
        await t.checked("/tmp/odysseus-scratch.md"),
        "CLAUDE_EXITED_TMP_CHECKED_DURING_PERSISTENCE",
      ).toBe(true);
      t.release();
    } finally {
      await t.close();
    }
  });
});
