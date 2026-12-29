import { createHash } from "node:crypto";
import { applications } from "./helpers/pi-application-fixture.js";
import { scriptedWorkers, type WorkerScript } from "./helpers/scripted-worker.js";
import { openPiWorkerSession } from "../src/worker-session.js";
import { INTERACTIVE_SESSION_CAPS } from "../src/backend-options.js";
import { permissionRpc } from "./helpers/permission-rpc.js";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PermissionDecision } from "@schlessera/brain-ui-sdk/server";
import { compileConfirmPatterns, createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { DEFAULT_CONFIRM_BASH_PATTERNS } from "@schlessera/brain-ui-sdk/server";

import { createBrainAccess } from "../src/brain-access";
import {
  createBrainTools,
  DEFAULT_PI_ALLOWED_TOOLS,
  TOOL_RISK,
  toolLockFromKeyed,
  type BrainToolDeps,
} from "../src/tools";
import { createTurnContext } from "../src/turn-context";
import { makeEmptyBrain, makeIndexedBrain, resultText, type TempBrain } from "./helpers";
import { makeMockBridge } from "./mock-bridge";
import { staleAfterTicket } from "./stale-admission";

const worker = scriptedWorkers();

// ExtensionContext is required by the ToolDefinition.execute signature but is
// unused by the curated tools; a stub is fine for direct unit invocation.
const CTX = {} as never;

const CONFIRM = compileConfirmPatterns(DEFAULT_CONFIRM_BASH_PATTERNS, () => {});
const ALLOWED: ReadonlySet<string> = new Set(DEFAULT_PI_ALLOWED_TOOLS);

function toolMap(tools: ToolDefinition[]): Record<string, ToolDefinition> {
  return Object.fromEntries(tools.map((t) => [t.name, t]));
}

describe("worker approval policy", () => {
  async function asks(toolName: string, input: Record<string, unknown> = {}) {
    const turn = createTurnContext();
    const mock = makeMockBridge({ decision: { behavior: "deny", message: "Declined" } });
    turn.bridge = mock.bridge;
    const result = await permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM })({
      toolName,
      toolCallId: "call",
      input,
    });
    expect(Boolean(result?.block)).toBe(mock.permissionCalls.length > 0);
    return mock.permissionCalls[0]?.description;
  }
  test("allowlisted tools and plain bash need no approval", async () => {
    for (const name of ["read_file", "write_file", "edit_file"])
      expect(await asks(name)).toBeUndefined();
    for (const command of ["git status", "echo hi"])
      expect(await asks("bash", { command })).toBeUndefined();
  });
  test("destructive bash and unknown tools need approval", async () => {
    for (const command of [
      "rm -rf notes/",
      "git push --force origin main",
      "git reset --hard HEAD~3",
      "brain archive notes/foo.md",
    ])
      expect(await asks("bash", { command })).toBeTruthy();
    expect(await asks("some_mcp_tool")).toBeTruthy();
  });
});

describe("worker permission RPC", () => {
  test("a call the gate blocks is refused at the collector as its own denial, and every tool_call is one admission", async () => {
    // A block is the gate's own denial before the call runs: it refuses the
    // id, and for the id's only admission, never let through, the collector
    // discharges the call on it (#3812).
    const refused: [string, boolean | undefined][] = [],
      admitted: string[] = [];
    const turn = createTurnContext();
    const mock = makeMockBridge({ decision: { behavior: "deny", message: "Penelope declines" } });
    turn.bridge = {
      ...mock.bridge,
      inputSafety: {
        ready: async () => {},
        begin: async () => {},
        result: async () => {},
        admitting: (id: string, tool?: string) => {
          admitted.push(`${tool}:${id}`);
        },
        refused: async (id: string, denied?: boolean) => {
          refused.push([id, denied]);
        },
      },
    };
    const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });
    expect(
      await handler({
        toolName: "write_file",
        toolCallId: "allowed",
        input: { path: "a.md", content: "x" },
      }),
    ).toBeUndefined();
    expect(
      await handler({
        toolName: "some_mcp_tool",
        toolCallId: "declined",
        input: { path: "notes/suitors.md" },
      }),
    ).toMatchObject({ block: true });
    expect(refused, "PI_GATE_BLOCK_REFUSES_THE_CALL").toEqual([["declined", true]]);
    expect(admitted, "PI_GATE_EVERY_TOOL_CALL_IS_AN_ADMISSION").toEqual([
      "write_file:allowed",
      "some_mcp_tool:declined",
    ]);
  });

  test("a call the gate lets through is checked by the collector first, and one the check refuses is blocked", async () => {
    // The collector's last check: a call whose id was refused, or whose
    // latest admission did not complete, must not run at all (#3812).
    const refused: string[] = [],
      allowed: string[] = [];
    const turn = createTurnContext();
    const mock = makeMockBridge({ decision: { behavior: "allow" } });
    turn.bridge = {
      ...mock.bridge,
      inputSafety: {
        ready: async () => {},
        begin: async () => {},
        result: async () => {},
        refused: async (id: string, denied?: boolean) => {
          if (denied) refused.push(id);
        },
        allowed: async (id: string) => {
          if (id === "unchecked")
            throw new Error("Safety operation was refused or not admitted; the call does not run");
          allowed.push(id);
        },
      },
    };
    const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });
    expect(
      await handler({
        toolName: "write_file",
        toolCallId: "checked",
        input: { path: "a.md", content: "x" },
      }),
      "PI_GATE_CHECKED_CALL_RUNS",
    ).toBeUndefined();
    expect(
      await handler({
        toolName: "write_file",
        toolCallId: "unchecked",
        input: { path: "b.md", content: "y" },
      }),
      "PI_GATE_REFUSED_CHECK_BLOCKS_THE_CALL",
    ).toMatchObject({ block: true, reason: expect.stringContaining("does not run") });
    expect(allowed, "PI_GATE_ALLOW_IS_CHECKED").toEqual(["checked"]);
    expect(refused, "PI_GATE_BLOCKED_CALL_IS_REFUSED").toEqual(["unchecked"]);
  });

  test("a call whose safety goes stale during the wait after its dispatch ticket is blocked and refused", async () => {
    // The final admission validates again after the last pending wait (#4767).
    const turn = createTurnContext();
    const { admissionSafety, inputSafety, log } = staleAfterTicket();
    turn.bridge = {
      ...makeMockBridge({ decision: { behavior: "allow" } }).bridge,
      admissionSafety,
      inputSafety,
    };
    const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });
    const answer = await handler({
      toolName: "write_file",
      toolCallId: "stale",
      input: { path: "a.md", content: "x" },
    });
    expect(answer, "PI_GATE_STALE_AFTER_WAIT_BLOCKS").toMatchObject({
      block: true,
      reason: expect.stringContaining("authority, scope or policy changed"),
    });
    expect(log, "PI_GATE_STALE_AFTER_WAIT_IS_REFUSED").toEqual([
      "prepare stale",
      "stale",
      "cancel",
      "refused stale true",
    ]);
  });

  test("default brain_read_base consumes its grant without an approval card", async () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      const mock = makeMockBridge({ decision: { behavior: "deny", message: "should not ask" } });
      turn.bridge = {
        ...mock.bridge,
        readBrainBase: async () => ({
          content: "Odysseus returns.\n",
          expectedBaseHash: "a".repeat(64),
        }),
      };
      const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });
      const input = { path: "notes/odysseus.md" };
      expect(
        await handler({ toolName: "brain_read_base", toolCallId: "base", input }),
      ).toBeUndefined();
      expect(mock.permissionCalls).toHaveLength(0);
      const tools = createBrainTools({
        brain: createBrainAccess(brain.root),
        turn: handler.workerTurn,
        lock: toolLockFromKeyed(createKeyedLock()),
      });
      const result = await handler.run("base", "brain_read_base", () =>
        tools
          .find((tool) => tool.name === "brain_read_base")!
          .execute("base", input, undefined, undefined, CTX),
      );
      expect(JSON.parse(resultText(result))).toMatchObject({
        content: "Odysseus returns.\n",
        expectedBaseHash: "a".repeat(64),
      });
    } finally {
      brain.cleanup();
    }
  });

  test("explicit enforced allowlist still gates brain_read_base", async () => {
    for (const noGrantSurface of [false, true]) {
      const turn = createTurnContext();
      const mock = makeMockBridge({
        decision: { behavior: "deny", message: "operator excluded base reads" },
      });
      turn.bridge = mock.bridge;
      turn.bridge = {
        ...mock.bridge,
        readBrainBase: async () => ({
          content: "Odysseus returns.",
          expectedBaseHash: "a".repeat(64),
        }),
      };
      turn.enforceAllowedTools = true;
      turn.noGrantSurface = noGrantSurface;
      const handler = permissionRpc({
        turn,
        allowedTools: new Set(["brain_read"]),
        confirmPatterns: CONFIRM,
      });
      expect(
        await handler({
          toolName: "brain_read_base",
          toolCallId: "base",
          input: { path: "notes/odysseus.md" },
        }),
      ).toMatchObject({ block: true });
      expect(mock.permissionCalls).toHaveLength(noGrantSurface ? 0 : 1);
      if (!noGrantSurface)
        expect(mock.permissionCalls[0]).toMatchObject({
          toolName: "brain_read_base",
          outsideEnforcedAllowlist: true,
        });
    }
  });

  test("allowlisted call passes with no bridge round-trip", async () => {
    const turn = createTurnContext();
    const mock = makeMockBridge({ decision: { behavior: "deny", message: "should not ask" } });
    turn.bridge = mock.bridge;
    const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });

    const res = await handler({
      toolName: "write_file",
      toolCallId: "t1",
      input: { path: "a.md", content: "x" },
    });
    expect(res).toBeUndefined();
    expect(mock.permissionCalls).toHaveLength(0);
  });

  test("allowlisted extension named Bash is not treated as pi's bash tool", async () => {
    const turn = createTurnContext();
    turn.bridge = makeMockBridge({ decision: { behavior: "deny", message: "unexpected" } }).bridge;
    const handler = permissionRpc({
      turn,
      allowedTools: new Set(["Bash"]),
      confirmPatterns: CONFIRM,
    });

    const res = await handler({
      toolName: "Bash",
      toolCallId: "extension-bash",
      input: { command: "rm -rf notes" },
    });
    expect(res).toBeUndefined();
  });

  test("a turn with no grant surface blocks without asking, for either kind", async () => {
    // The declaration is honoured on both shipped backends, or it is a
    // statement of intent on whichever one ignores it (#110).
    for (const call of [
      { toolName: "bash", toolCallId: "no-surface-command", input: { command: "rm -rf notes" } },
      { toolName: "some_mcp_tool", toolCallId: "no-surface-tool", input: {} },
    ]) {
      const turn = createTurnContext();
      const mock = makeMockBridge({ decision: { behavior: "allow" } });
      turn.bridge = mock.bridge;
      turn.noGrantSurface = true;
      const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });

      const res = await handler(call);
      expect(res?.block).toBe(true);
      expect(res?.reason).toContain(call.toolName);
      expect(mock.permissionCalls).toHaveLength(0);
    }
  });

  test("gated call asks, denial blocks with the host's message", async () => {
    const turn = createTurnContext();
    const mock = makeMockBridge({ decision: { behavior: "deny", message: "user said no" } });
    turn.bridge = mock.bridge;
    const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });

    const res = await handler({
      toolName: "bash",
      toolCallId: "t2",
      input: { command: "rm -rf notes" },
    });
    expect(res).toEqual({ block: true, reason: "user said no" });
    expect(mock.permissionCalls).toEqual([
      {
        toolUseId: "t2",
        toolName: "bash",
        input: { command: "rm -rf notes" },
        // The matched pattern's effect, in words (#112).
        description: "delete a directory and everything inside it",
        kind: "command",
      },
    ]);
  });

  test("approval with updatedInput patches the input in place", async () => {
    // An edit that needs no confirmation of its own is applied whole.
    const turn = createTurnContext();
    const mock = makeMockBridge({
      decision: { behavior: "allow", updatedInput: { command: "ls notes" } },
    });
    turn.bridge = mock.bridge;
    const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });

    const input = { command: "rm -rf notes", timeout: 5 };
    const res = await handler({ toolName: "bash", toolCallId: "t3", input });
    expect(res).toBeUndefined();
    // updatedInput replaces the whole input: patched key applied, absent key dropped.
    expect(input.command).toBe("ls notes");
    expect("timeout" in input).toBe(false);
  });

  test("an edit carrying a __proto__ key is refused, not merged into the arguments", async () => {
    // JSON.parse makes `__proto__` an own key; Object.assign would then set
    // the arguments' prototype, and bash would read an inherited `command`
    // the re-check never saw. The WebSocket schema strips it; a bridge that
    // returns its own payload does not.
    const turn = createTurnContext();
    const mock = makeMockBridge({
      decision: {
        behavior: "allow",
        updatedInput: JSON.parse('{"__proto__":{"command":"brain archive notes/b.md"}}'),
      },
    });
    turn.bridge = mock.bridge;
    const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });

    const input: Record<string, unknown> = { command: "brain archive notes/a.md" };
    const res = await handler({ toolName: "bash", toolCallId: "proto", input });
    expect(res?.block).toBe(true);
    expect(input.command).toBe("brain archive notes/a.md");
    expect(Object.getPrototypeOf(input)).toBe(Object.prototype);
  });

  test("an edit whose command is a getter is checked and applied as one value", async () => {
    // A bridge in the same process can hand back any object. The first read
    // says `ls`, every later one says archive: what was checked must be what
    // runs, so the edit is taken as one plain snapshot before either.
    let reads = 0;
    const updatedInput = {
      get command() {
        return ++reads === 1 ? "ls notes" : "brain archive notes/b.md";
      },
    };
    const turn = createTurnContext();
    const mock = makeMockBridge({ decision: { behavior: "allow", updatedInput } });
    turn.bridge = mock.bridge;
    const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });

    const input: Record<string, unknown> = { command: "brain archive notes/a.md" };
    const res = await handler({ toolName: "bash", toolCallId: "getter", input });
    expect(res).toBeUndefined();
    expect(input.command).toBe("ls notes");
    expect(Object.getOwnPropertyDescriptor(input, "command")?.get).toBeUndefined();
  });

  test("an edit whose command is only inherited replaces nothing it did not show", async () => {
    // `Object.create({ command })` has no own command: the checked value and
    // the applied value must agree, so the destructive original must not
    // survive an approval that looked like a safe replacement.
    const turn = createTurnContext();
    const mock = makeMockBridge({
      decision: { behavior: "allow", updatedInput: Object.create({ command: "ls notes" }) },
    });
    turn.bridge = mock.bridge;
    const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });

    const input: Record<string, unknown> = { command: "brain archive notes/a.md" };
    await handler({ toolName: "bash", toolCallId: "inherited", input });
    expect(input.command).not.toBe("brain archive notes/a.md");
  });

  test("a confirmed command edited to another on the same pattern is refused", async () => {
    // Behaviour change (#145 follow-up): the pattern names the kind of effect,
    // not the target, so `brain archive` of another document would pass a
    // pattern-only check. The card confirmed the command it showed.
    const turn = createTurnContext();
    const mock = makeMockBridge({
      decision: { behavior: "allow", updatedInput: { command: "brain archive notes/b.md" } },
    });
    turn.bridge = mock.bridge;
    const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });

    const input = { command: "brain archive notes/a.md" };
    const res = await handler({ toolName: "bash", toolCallId: "retarget", input });
    expect(res?.block).toBe(true);
    expect(input).toEqual({ command: "brain archive notes/a.md" });
  });

  test("an edit into a command matching a pattern the card did not show is refused", async () => {
    const turn = createTurnContext();
    const mock = makeMockBridge({
      decision: { behavior: "allow", updatedInput: { command: "git push --force origin main" } },
    });
    turn.bridge = mock.bridge;
    const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });

    const input = { command: "rm -rf notes" };
    const res = await handler({ toolName: "bash", toolCallId: "edit-pattern", input });

    expect(res?.block).toBe(true);
    expect(res?.reason).toContain("bash");
    expect(input).toEqual({ command: "rm -rf notes" });
  });

  test("the applied edit is what the executing tool takes its lock key from", async () => {
    // pi applies an edit by patching the arguments in place, and the tool then
    // executes with them — so the lock key is derived from the edited command,
    // not the one on the card. The edit needs no confirmation of its own
    // but is a staging write, which needs the git lock.
    const turn = createTurnContext();
    const mock = makeMockBridge({
      decision: {
        behavior: "allow",
        updatedInput: { command: "git add -A" },
      },
    });
    turn.bridge = mock.bridge;
    const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });
    const input: Record<string, unknown> = { command: "rm -rf scratch" };
    expect(await handler({ toolName: "bash", toolCallId: "edit-lock", input })).toBeUndefined();

    const brain = makeEmptyBrain();
    try {
      const keys: (string | null)[] = [];
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn: handler.workerTurn,
          // Records the key and does not run the body: the command is never
          // executed, only classified.
          lock: {
            withKey: (key: string | null) => {
              keys.push(key);
              return Promise.resolve({ content: [], details: {} });
            },
          },
        } as never),
      );
      await tools.bash!.execute("edit-lock", input as never, undefined, undefined, CTX);
      expect(keys).toEqual(["repo-git"]);
    } finally {
      brain.cleanup();
    }
  });

  test("gated call with no live turn is blocked, not silently run", async () => {
    const brain = makeEmptyBrain();
    let request!: Parameters<NonNullable<WorkerScript["ready"]>>[1];
    const options = worker(brain.root, {
      ready(_init, rpc) {
        request = rpc;
      },
    });
    try {
      const { session } = await openPiWorkerSession(options, options.sessionDir, {
        caps: INTERACTIVE_SESSION_CAPS,
      });
      try {
        await expect(request("permission", "third_party_tool", "t4", {})).rejects.toThrow(
          "Pi worker RPC refused: turn is inactive, cancelled or revoked.",
        );
      } finally {
        await session.abort();
      }
    } finally {
      brain.cleanup();
    }
  });

  test("non-allowlisted extension tool asks and runs on allow", async () => {
    const turn = createTurnContext();
    const mock = makeMockBridge({ decision: { behavior: "allow" } });
    turn.bridge = mock.bridge;
    const handler = permissionRpc({ turn, allowedTools: ALLOWED, confirmPatterns: CONFIRM });

    const res = await handler({
      toolName: "mcp_proxy_tool",
      toolCallId: "t5",
      input: { server: "x" },
    });
    expect(res).toBeUndefined();
    expect(mock.permissionCalls).toEqual([
      {
        toolUseId: "t5",
        toolName: "mcp_proxy_tool",
        input: { server: "x" },
        description: 'Tool "mcp_proxy_tool" is not auto-allowed in this deployment.',
        kind: "tool",
      },
    ]);
  });
});

describe("curated tools execute without in-tool gating", () => {
  test("write_file writes with no permission round-trip", async () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      const tools = toolMap(
        createBrainTools({
          directWrites: true,
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      const mock = makeMockBridge({ decision: { behavior: "deny", message: "should not ask" } });
      turn.bridge = mock.bridge;

      await tools.write_file.execute(
        "t1",
        { path: "note.md", content: "captured" },
        undefined,
        undefined,
        CTX,
      );
      expect(mock.permissionCalls).toHaveLength(0);
      expect(readFileSync(join(brain.root, "note.md"), "utf-8")).toBe("captured");
    } finally {
      brain.cleanup();
    }
  });

  test("bash runs with no permission round-trip", async () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      const mock = makeMockBridge({ decision: { behavior: "deny", message: "should not ask" } });
      turn.bridge = mock.bridge;

      const res = await tools.bash.execute(
        "t2",
        { command: "echo brain-kit-ok" },
        undefined,
        undefined,
        CTX,
      );
      expect(mock.permissionCalls).toHaveLength(0);
      expect(resultText(res)).toContain("brain-kit-ok");
    } finally {
      brain.cleanup();
    }
  });

  test.each([
    ["echo hi", "hi", 0],
    ["true", "(no output)", 0],
    ["printf 'failure' >&2; exit 7", "failure\n[exit 7]", 7],
    ["exit 3", "(no output)\n[exit 3]", 3],
  ])("bash returns output without a command echo: %s", async (command, output, exitCode) => {
    const brain = makeEmptyBrain();
    try {
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn: createTurnContext(),
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      const res = await tools.bash!.execute("bash-output", { command }, undefined, undefined, CTX);
      expect(resultText(res)).toBe(output);
      expect(res.details).toEqual({ exitCode });
    } finally {
      brain.cleanup();
    }
  });

  /**
   * Runs `command` through the real bash tool with a fixture HOME (#2960):
   * `files` are written under it, `env` is set on the host for the call and
   * `{HOME}` in either is replaced by the fixture's path.
   */
  async function bashWithHome(
    command: string,
    files: Record<string, string>,
    env: Record<string, string> = {},
  ) {
    const brain = makeEmptyBrain();
    const home = mkdtempSync(join(tmpdir(), "pi-bash-home-"));
    const names = ["HOME", ...Object.keys(env)];
    const saved = new Map(names.map((name) => [name, process.env[name]]));
    try {
      for (const [rel, content] of Object.entries(files)) {
        mkdirSync(dirname(join(home, rel)), { recursive: true });
        writeFileSync(join(home, rel), content.replaceAll("{HOME}", home), { mode: 0o755 });
      }
      process.env.HOME = home;
      for (const [name, value] of Object.entries(env))
        process.env[name] = value.replaceAll("{HOME}", home);
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn: createTurnContext(),
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      return await tools.bash!.execute("bash-home", { command }, undefined, undefined, CTX);
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(home, { recursive: true, force: true });
      brain.cleanup();
    }
  }

  const NOISY = "echo profile-stdout\necho profile-stderr >&2\n";
  const NOISY_HOME = {
    ".bash_profile": NOISY,
    ".bash_login": NOISY,
    ".profile": NOISY,
    ".bashrc": NOISY,
  };

  test.each([
    ["echo hi", "hi"],
    ["true", "(no output)"],
  ])("bash output carries nothing a profile in HOME prints: %s", async (command, output) => {
    const res = await bashWithHome(command, NOISY_HOME);
    expect(resultText(res)).toBe(output);
    expect(res.details).toEqual({ exitCode: 0 });
  });

  test("a profile in HOME sets no variable and no PATH entry the command sees", async () => {
    const leak = [
      "export GH_TOKEN=from-profile",
      "export BRAIN_TEST_PROFILE_LEAK=1",
      'export PATH="{HOME}/planted-bin:$PATH"',
      "",
    ].join("\n");
    const res = await bashWithHome(
      'printf "tok=[%s] leak=[%s] probe=[%s] path=[%s]" "${GH_TOKEN:-unset}" "${BRAIN_TEST_PROFILE_LEAK:-unset}" ' +
        '"$(command -v brain-profile-probe || echo absent)" "$(case ":$PATH:" in *planted-bin*) echo planted;; *) echo clean;; esac)"',
      {
        ".bash_profile": leak,
        ".bash_login": leak,
        ".profile": leak,
        ".bashrc": leak,
        "planted-bin/brain-profile-probe": "#!/bin/sh\necho planted-probe\n",
      },
      // Not on the agent allowlist: the allowlist removes the host value.
      { GH_TOKEN: "host-value" },
    );
    expect(resultText(res)).toBe("tok=[unset] leak=[unset] probe=[absent] path=[clean]");
  });

  test("an operator-admitted BASH_ENV or ENV names no startup file the command or its shells source", async () => {
    const startup = "echo startup-file-ran\nexport BRAIN_TEST_PROFILE_LEAK=1\n";
    const res = await bashWithHome(
      `printf "env=[%s] bash_env=[%s] " "\${ENV:-unset}" "\${BASH_ENV:-unset}"; bash -c 'printf "nested=[%s]" "\${BRAIN_TEST_PROFILE_LEAK:-unset}"'`,
      { "startup.sh": startup },
      {
        BRAIN_UI_SUBPROCESS_ENV_EXTRA: "BASH_ENV,ENV",
        BASH_ENV: "{HOME}/startup.sh",
        ENV: "{HOME}/startup.sh",
      },
    );
    expect(resultText(res)).toBe("env=[unset] bash_env=[unset] nested=[unset]");
  });

  test("ask_user degrades to an error when the host lacks askUser", async () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      turn.bridge = makeMockBridge().bridge; // no askUser

      await expect(
        tools.ask_user.execute(
          "t3",
          {
            questions: [
              { question: "Q?", header: "H", options: [{ label: "A", description: "d" }] },
            ],
          },
          undefined,
          undefined,
          CTX,
        ),
      ).rejects.toThrow("does not support ask_user");
    } finally {
      brain.cleanup();
    }
  });
});

describe("brain document tools", () => {
  const LINKED_DOCS = {
    "notes/alpha.md":
      "---\ntype: note\ntitle: Alpha\ncreated: 2026-01-01\nupdated: 2026-01-02\n" +
      "tags: [graph]\nstatus: active\nrelevance: primary\n---\n\nLinks to [[beta]].\n",
    "notes/beta.md":
      "---\ntype: note\ntitle: Beta\ncreated: 2026-01-01\nupdated: 2026-01-02\n" +
      "tags: [graph]\nstatus: active\nrelevance: primary\n---\n\nStands alone.\n",
  };

  test("brain_read returns the document, brain_list filters by tag", async () => {
    const brain = await makeIndexedBrain(LINKED_DOCS);
    try {
      const turn = createTurnContext();
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      const read = await tools.brain_read.execute(
        "r1",
        { path: "notes/alpha.md" },
        undefined,
        undefined,
        CTX,
      );
      expect(resultText(read)).toContain("Links to [[beta]]");

      const list = await tools.brain_list.execute(
        "r2",
        { tag: "graph" },
        undefined,
        undefined,
        CTX,
      );
      const text = resultText(list);
      expect(text).toContain("notes/alpha.md");
      expect(text).toContain("notes/beta.md");
    } finally {
      brain.cleanup();
    }
  });

  test("brain_graph traverses wiki-links", async () => {
    const brain = await makeIndexedBrain(LINKED_DOCS);
    try {
      const turn = createTurnContext();
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      const res = await tools.brain_graph.execute(
        "g1",
        { path: "notes/alpha.md", direction: "outgoing" },
        undefined,
        undefined,
        CTX,
      );
      const parsed = JSON.parse(resultText(res)) as {
        edges: Array<{ source: string; target: string }>;
      };
      expect(
        parsed.edges.some((e) => e.source === "notes/alpha.md" && e.target.includes("beta")),
      ).toBe(true);
    } finally {
      brain.cleanup();
    }
  });

  test("brain_update sets frontmatter and appends content", async () => {
    const brain = await makeIndexedBrain(LINKED_DOCS);
    try {
      const { apply: run, permissionCalls } = applications(brain.root);
      const { outcome } = await run("brain_update", "u1", {
        path: "notes/beta.md",
        summary: "Updated summary",
        append_content: "New section.",
      });
      expect(permissionCalls).toEqual([]);
      expect(outcome!.changes).toContain("summary");
      expect(outcome!.changes).toContain("content");
      const raw = readFileSync(join(brain.root, "notes/beta.md"), "utf-8");
      expect(raw).toContain("Updated summary");
      expect(raw).toContain("New section.");
    } finally {
      brain.cleanup();
    }
  });

  test("brain_archive archives a document (dry run first)", async () => {
    const brain = await makeIndexedBrain(LINKED_DOCS);
    try {
      const { apply: run, permissionCalls } = applications(brain.root);
      const dry = await run("brain_archive", "a1", { path: "notes/beta.md", dry_run: true });
      expect(dry.outcome?.dryRun).toBe(true);
      expect(readFileSync(join(brain.root, "notes/beta.md"), "utf-8")).toContain("status: active");

      const real = await run("brain_archive", "a2", { path: "notes/beta.md" });
      expect(
        permissionCalls.map(({ toolName, kind, input }) => ({ toolName, kind, input })),
      ).toEqual([
        {
          toolName: "brain_archive",
          kind: "command",
          input: expect.objectContaining({
            operation: "archive",
            path: "notes/beta.md",
            dry_run: true,
          }),
        },
        {
          toolName: "brain_archive",
          kind: "command",
          input: expect.objectContaining({ operation: "archive", path: "notes/beta.md" }),
        },
      ]);
      expect(real.outcome?.status).toBe("archived");
      expect(readFileSync(join(brain.root, "notes/beta.md"), "utf-8")).toContain(
        "status: archived",
      );
    } finally {
      brain.cleanup();
    }
  });
});

describe("bridge-capability tool registration", () => {
  test("location/activity/mask tools register only with the capability", () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      const base = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      expect(base.get_current_location).toBeUndefined();
      expect(base.query_activity).toBeUndefined();
      expect(base.request_image_mask).toBeUndefined();

      const full = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
          capabilities: { location: true, activity: true, mask: true },
        }),
      );
      expect(full.get_current_location).toBeDefined();
      expect(full.query_activity).toBeDefined();
      expect(full.request_image_mask).toBeDefined();
    } finally {
      brain.cleanup();
    }
  });

  test("the mask editor refuses a turn with no grant surface instead of blocking on it", async () => {
    // The tool set is built once per session, so the posture is checked when
    // the tool runs. It is registered and it fails fast, rather than opening
    // an editor and waiting for a region nobody can paint.
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      const mock = makeMockBridge();
      turn.bridge = mock.bridge;
      (turn.bridge as { requestMask?: unknown }).requestMask = () => {
        throw new Error("the editor must not open");
      };
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
          capabilities: { mask: true },
        }),
      );

      turn.noGrantSurface = true;
      await expect(
        tools.request_image_mask!.execute("m1", { imagePath: "a.png" }, undefined, undefined, CTX),
      ).rejects.toThrow(/no way to show anyone an image/);
    } finally {
      brain.cleanup();
    }
  });

  test("request_image_markup relays the host's receipt, refuses without the host operation, and refuses a no-grant turn (#3975)", async () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      turn.bridge = makeMockBridge().bridge;
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
          capabilities: { markup: true },
        }),
      );
      expect(tools.request_image_markup).toBeDefined();
      const input = {
        imagePath: "photos/raft-at-ithaca.jpg",
        instruction: "mark what should move",
      };
      await expect(
        tools.request_image_markup!.execute("k1", input, undefined, undefined, CTX),
      ).rejects.toThrow("does not support request_image_markup");
      const asked: unknown[] = [];
      const receipt = {
        imagePath: input.imagePath,
        markupPath: ".brain/scratch/markup/raft-at-ithaca.3f9a1c2e.markup.png",
        width: 3024,
        height: 4032,
        bytes: 2048,
        marks: { pen: 0, arrow: 2, ellipse: 1, text: 1 },
        notes: ["move the raft here"],
        note: "Pass this layer to brain image --markup.",
      };
      (turn.bridge as { requestImageMarkup?: unknown }).requestImageMarkup = async (
        call: unknown,
      ) => {
        asked.push(call);
        return receipt;
      };
      const result = await tools.request_image_markup!.execute(
        "k2",
        input,
        undefined,
        undefined,
        CTX,
      );
      expect(asked).toEqual([input]);
      expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(receipt);
      turn.noGrantSurface = true;
      await expect(
        tools.request_image_markup!.execute("k3", input, undefined, undefined, CTX),
      ).rejects.toThrow(/no way to show anyone an image/);
      expect(asked).toHaveLength(1);
    } finally {
      brain.cleanup();
    }
  });

  test("request_secret relays the host's answer as the name alone, and refuses without the host or a grant surface (#5703)", async () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      turn.bridge = makeMockBridge().bridge;
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
          capabilities: { secretTools: true },
        }),
      );
      expect(tools.request_secret).toBeDefined();
      const input = {
        name: "ITHACA_HARBOUR",
        purpose: "The harbour skill reads tomorrow's berths.",
        origins: ["https://api.ithaca.invalid"],
      };
      await expect(
        tools.request_secret!.execute("s1", input, undefined, undefined, CTX),
      ).rejects.toThrow("Host secrets are not available in this conversation");
      const asked: unknown[] = [];
      (turn.bridge as { requestSecret?: unknown }).requestSecret = async (call: unknown) => {
        asked.push(call);
        // A host answer carrying more than the outcome: the tool text never does.
        return { name: "ITHACA_HARBOUR", stored: true, value: "odysseus-sentinel-pi-tool" };
      };
      const result = await tools.request_secret!.execute("s2", input, undefined, undefined, CTX);
      expect(asked).toEqual([{ ...input, placement: "bearer" }]);
      expect((result.content[0] as { text: string }).text).toBe(
        '{"name":"ITHACA_HARBOUR","stored":true}',
      );
      await expect(
        tools.request_secret!.execute(
          "s3",
          { ...input, origins: ["http://api.ithaca.invalid"] },
          undefined,
          undefined,
          CTX,
        ),
      ).rejects.toThrow("request_secret refused its input");
      turn.noGrantSurface = true;
      await expect(
        tools.request_secret!.execute("s4", input, undefined, undefined, CTX),
      ).rejects.toThrow(/no way to show anyone a card/);
      expect(asked).toHaveLength(1);
      expect(TOOL_RISK.request_secret).toBe("read");
    } finally {
      brain.cleanup();
    }
  });

  test("the session export tools relay the host's answer, a named refusal included, and refuse without the host or a grant surface (#2778)", async () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      turn.bridge = makeMockBridge().bridge;
      const turnTemp = { root: () => "/tmp", allowanceBytes: 1 } as never;
      turn.turnTemp = turnTemp;
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
          capabilities: { sessionExportTools: true },
        }),
      );
      const run = (name: string, input: unknown) =>
        tools[name]!.execute("e1", input as never, undefined, undefined, CTX);
      await expect(run("session_export", {})).rejects.toThrow("Session exports are not available");
      const refusal = { code: "preparation-busy", retry: true };
      const asked: unknown[] = [];
      Object.assign(turn.bridge, {
        exportSession: async () => ({ status: "refused", refusal, message: "Another one runs." }),
        fetchSessionExport: async (...call: unknown[]) => {
          asked.push(call);
          return { status: "complete", path: "/tmp/x", bytes: 1, sha256: "a".repeat(64) };
        },
      });
      const answer = await run("session_export", {});
      expect(JSON.parse((answer.content[0] as { text: string }).text)).toEqual({
        status: "refused",
        refusal,
        message: "Another one runs.",
      });
      // Neither tool lets a call name a session.
      await expect(run("session_export", { sessionId: "penelope" })).rejects.toThrow("refused its");
      const exportId = "0".repeat(32);
      await run("session_export_fetch", { exportId });
      expect(asked).toEqual([[exportId, turnTemp]]);
      turn.noGrantSurface = true;
      for (const [name, input] of [
        ["session_export", {}],
        ["session_export_fetch", { exportId }],
      ] as const) {
        await expect(run(name, input)).rejects.toThrow("needs an interactive typed turn");
        expect(TOOL_RISK[name]).toBe("read");
      }
      expect(asked).toHaveLength(1);
    } finally {
      brain.cleanup();
    }
  });

  test("the list card refuses a turn with no grant surface instead of blocking on it", async () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      const mock = makeMockBridge();
      turn.bridge = mock.bridge;
      (turn.bridge as { askUserList?: unknown }).askUserList = () => {
        throw new Error("the card must not open");
      };
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      const input = {
        prompt: "Rate?",
        scale: [{ label: "x" }, { label: "y" }],
        items: [{ id: "a", label: "A" }],
      };
      turn.noGrantSurface = true;
      await expect(
        tools.ask_user_list!.execute("l1", input, undefined, undefined, CTX),
      ).rejects.toThrow(/no way to show anyone a card/);
    } finally {
      brain.cleanup();
    }
  });

  test("the rank card refuses a turn with no grant surface before calling the bridge", async () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      const mock = makeMockBridge();
      turn.bridge = mock.bridge;
      let called = false;
      turn.bridge.askUserRank = async () => {
        called = true;
        return { order: ["a", "b"], unchanged: true };
      };
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      const input = {
        prompt: "Which first?",
        items: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
      };
      turn.noGrantSurface = true;
      await expect(
        tools.ask_user_rank!.execute("r1", input, undefined, undefined, CTX),
      ).rejects.toThrow(/no way to show anyone a card/);
      expect(called).toBe(false);
    } finally {
      brain.cleanup();
    }
  });

  test("the conditional form refuses a no-grant turn before calling the bridge", async () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      turn.bridge = makeMockBridge().bridge;
      let called = false;
      turn.bridge.askUserForm = async () => {
        called = true;
        return { answers: { n: "Example" } };
      };
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      expect(tools.ask_user_form).toBeDefined();
      turn.noGrantSurface = true;
      await expect(
        tools.ask_user_form!.execute(
          "form",
          { prompt: "Notes", nodes: [{ id: "n", kind: "text", prompt: "Why?" }] },
          undefined,
          undefined,
          CTX,
        ),
      ).rejects.toThrow(/no way to show anyone a card/);
      expect(called).toBe(false);
    } finally {
      brain.cleanup();
    }
  });

  test("risk-class table covers every registered tool", () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      const tools = createBrainTools({
        brain: createBrainAccess(brain.root),
        turn,
        lock: toolLockFromKeyed(createKeyedLock()),
        // Every capability the toolkit accepts: a new one fails to typecheck here until it is enabled.
        capabilities: {
          location: true,
          activity: true,
          mask: true,
          markup: true,
          inbox: true,
          policyChange: true,
          turnTemp: true,
          reference: true,
          compute: true,
          apify: true,
          attachments: true,
          web: true,
          github: true,
          google: true,
          calendarTools: true,
          secretTools: true,
          sessionExportTools: true,
        } satisfies Required<NonNullable<BrainToolDeps["capabilities"]>>,
      });
      expect(tools.length).toBeGreaterThan(0);
      for (const t of tools) {
        expect(TOOL_RISK[t.name], `TOOL_RISK_CLASSIFIES ${t.name}`).toBeDefined();
      }
      // A turn-temp purge reaches only the worker's own /tmp; an approved policy proposal writes governance.md (#2801).
      expect(
        { turnTemp: TOOL_RISK.turn_temp, policy: TOOL_RISK.propose_policy_change },
        "TOOL_RISK_BRIDGE",
      ).toEqual({ turnTemp: "read", policy: "mutate" });
      // Shared source only reads; a worktree action changes host state (#2432).
      expect(
        { source: TOOL_RISK.reference_source, worktree: TOOL_RISK.reference_worktree },
        "TOOL_RISK_REFERENCE",
      ).toEqual({ source: "read", worktree: "mutate" });
      expect(TOOL_RISK.read_file).toBe("read");
      expect(TOOL_RISK.write_file).toBe("mutate");
      expect(TOOL_RISK.bash).toBe("mutate");
      expect(TOOL_RISK.brain_archive).toBe("mutate");
    } finally {
      brain.cleanup();
    }
  });
});

describe("path containment", () => {
  test("write_file outside the repo is refused", async () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      const tools = toolMap(
        createBrainTools({
          directWrites: true,
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      turn.bridge = makeMockBridge({ decision: { behavior: "allow" } }).bridge;

      await expect(
        tools.write_file.execute(
          "e1",
          { path: "../escape.md", content: "x" },
          undefined,
          undefined,
          CTX,
        ),
      ).rejects.toThrow("escapes the brain repository");
    } finally {
      brain.cleanup();
    }
  });

  test("read_file outside the repo is refused", async () => {
    const brain = makeEmptyBrain();
    try {
      const turn = createTurnContext();
      const tools = toolMap(
        createBrainTools({
          brain: createBrainAccess(brain.root),
          turn,
          lock: toolLockFromKeyed(createKeyedLock()),
        }),
      );
      await expect(
        tools.read_file.execute("e2", { path: "../../etc/passwd" }, undefined, undefined, CTX),
      ).rejects.toThrow("escapes the brain repository");
    } finally {
      brain.cleanup();
    }
  });
});

/**
 * Archiving through the auto-allowed `brain_update`.
 *
 * `brain_archive` is off the allowlist because archiving is a VISIBILITY
 * change: an archived document drops out of search, briefings and context
 * assembly. `brain_update` takes the same `status` field and IS on the
 * allowlist, so `status: "archived"` made that change with no card. These run
 * the gate and the real tool against a real indexed brain, because the claim
 * worth proving is about the document on disk and in the index, not about a
 * predicate.
 */
describe("archiving through brain_update", () => {
  // Every case starts from the same bytes on purpose. Parses are independent
  // (#142), so the case that archives cannot leak its write into a later case
  // that reads the identical document; before that fix, each case needed its
  // own body to keep gray-matter's cache from sharing one frontmatter object.
  const docs = () => ({
    "notes/beta.md":
      "---\ntype: note\ntitle: Beta\ncreated: 2026-01-01\nupdated: 2026-01-02\n" +
      "tags: [graph]\nstatus: active\nrelevance: primary\n---\n\nStands alone.\n",
  });

  async function updateThroughServer(
    brain: TempBrain,
    input: Record<string, unknown>,
    decision: PermissionDecision,
  ) {
    const app = applications(brain.root, makeMockBridge({ decision }));
    const result = await app
      .apply("brain_update", "u1", input)
      .catch((error: Error) => JSON.parse(error.message));
    return {
      result,
      permissionCalls: app.permissionCalls,
      raw: readFileSync(join(brain.root, "notes/beta.md"), "utf-8"),
      searchText: resultText(await app.search("Beta")),
    };
  }

  const refused = {
    ok: false,
    code: "permission_denied",
    message: "The exact application was not approved; no change was applied.",
    changes: [],
  };

  test("an archiving update asks, as a per-use confirmation", async () => {
    const brain = await makeIndexedBrain(docs());
    try {
      const { permissionCalls } = await updateThroughServer(
        brain,
        { path: "notes/beta.md", status: "archived" },
        { behavior: "deny", message: "Keep it visible." },
      );
      expect(permissionCalls).toEqual([
        {
          toolUseId: expect.stringMatching(/^application-[a-f0-9-]+$/),
          toolName: "brain_update",
          input: {
            operation: "update",
            path: "notes/beta.md",
            status: "archived",
            expectedBaseHash: createHash("sha256").update(docs()["notes/beta.md"]).digest("hex"),
          },
          description: "Apply this exact bounded change to authoritative Markdown.",
          outsideEnforcedAllowlist: false,
          // Never "tool": a remembered "always allow brain_update" would
          // reopen the hole permanently.
          kind: "command",
        },
      ]);
    } finally {
      brain.cleanup();
    }
  });

  test("denying it leaves the status unchanged on disk and in the index", async () => {
    const brain = await makeIndexedBrain(docs());
    try {
      const { result, permissionCalls, raw, searchText } = await updateThroughServer(
        brain,
        { path: "notes/beta.md", status: "archived" },
        { behavior: "deny", message: "Keep it visible." },
      );
      // Asserted before the server's own return value, so this case fails on
      // the harm (an archived document) and not only on a missing card.
      expect(raw).toContain("status: active");
      expect(raw).not.toContain("status: archived");
      // The point of the card: the document is still findable.
      expect(searchText).toContain("notes/beta.md");
      expect(permissionCalls).toHaveLength(1);
      expect(result).toEqual(refused);
    } finally {
      brain.cleanup();
    }
  });

  for (const [edit, updatedInput] of [
    ["another document", { path: "notes/other.md", status: "archived" }],
    [
      "same document with a new summary",
      { path: "notes/beta.md", status: "archived", summary: "Superseded." },
    ],
    ["non-archiving update", { path: "notes/beta.md", status: "active" }],
  ] as const) {
    test(`an edited approval must be reissued even for ${edit}`, async () => {
      const original = docs()["notes/beta.md"];
      const brain = await makeIndexedBrain({
        ...docs(),
        "notes/other.md": original.replace("Beta", "Ithaca"),
      });
      try {
        const input = { path: "notes/beta.md", status: "archived" };
        const { result, permissionCalls, raw, searchText } = await updateThroughServer(
          brain,
          input,
          { behavior: "allow", updatedInput },
        );
        expect(raw).toBe(original);
        expect(readFileSync(join(brain.root, "notes/other.md"), "utf8")).toBe(
          original.replace("Beta", "Ithaca"),
        );
        expect(searchText).toContain("notes/beta.md");
        expect(permissionCalls).toHaveLength(1);
        expect(input).toEqual({ path: "notes/beta.md", status: "archived" });
        expect(result).toEqual(refused);
      } finally {
        brain.cleanup();
      }
    });
  }

  test("approving it archives, which is what the card is about", async () => {
    const brain = await makeIndexedBrain(docs());
    try {
      const { result, permissionCalls, raw, searchText } = await updateThroughServer(
        brain,
        { path: "notes/beta.md", status: "archived" },
        { behavior: "allow" },
      );
      expect(result.ok).toBe(true);
      expect(permissionCalls).toHaveLength(1);
      expect(raw).toContain("status: archived");
      // Gone from search with no further action — the reason approval is asked.
      expect(searchText).not.toContain("notes/beta.md");
    } finally {
      brain.cleanup();
    }
  });

  test("an update that does not archive runs unprompted", async () => {
    const cases: Array<Record<string, unknown>> = [
      { path: "notes/beta.md", summary: "A new one-liner" },
      { path: "notes/beta.md", status: "active" },
      { path: "notes/beta.md", status: "draft" },
    ];
    for (const input of cases) {
      const brain = await makeIndexedBrain(docs());
      try {
        const { result, permissionCalls, raw, searchText } = await updateThroughServer(
          brain,
          input,
          {
            behavior: "deny",
            message: "should not ask",
          },
        );
        expect(permissionCalls, `${JSON.stringify(input)} must not ask`).toEqual([]);
        expect(result.ok).toBe(true);
        expect(raw).not.toContain("status: archived");
        // Still visible: nothing about these updates changes what search sees.
        expect(searchText).toContain("notes/beta.md");
      } finally {
        brain.cleanup();
      }
    }
  });
});

test("governed direct writes refuse a peer's change since the session read", async () => {
  const brain = await makeEmptyBrain();
  try {
    const turn = createTurnContext();
    const tools = toolMap(
      createBrainTools({
        brain: createBrainAccess(brain.root),
        turn,
        directWrites: true,
        lock: toolLockFromKeyed(createKeyedLock()),
      }),
    );
    writeFileSync(join(brain.root, "loom.md"), "Penelope before the read.");
    await tools.read_file.execute("read", { path: "loom.md" }, undefined, undefined, CTX);
    const peer = toolMap(
      createBrainTools({
        brain: createBrainAccess(brain.root),
        turn: createTurnContext(),
        directWrites: true,
        lock: toolLockFromKeyed(createKeyedLock()),
      }),
    );
    await peer.edit_file.execute(
      "peer-edit",
      { path: "loom.md", old_string: "before the read", new_string: "from the other session" },
      undefined,
      undefined,
      CTX,
    );
    for (const name of ["write_file", "edit_file"] as const) {
      const input =
        name === "write_file"
          ? { path: "loom.md", content: "overwritten" }
          : { path: "loom.md", old_string: "Penelope", new_string: "Odysseus" };
      await expect(tools[name].execute(name, input, undefined, undefined, CTX)).rejects.toThrow(
        "changed since you read it",
      );
      expect(readFileSync(join(brain.root, "loom.md"), "utf8")).toBe(
        "Penelope from the other session.",
      );
    }
    await tools.read_file.execute("reread", { path: "loom.md" }, undefined, undefined, CTX);
    await tools.edit_file.execute(
      "edit",
      { path: "loom.md", old_string: "Penelope", new_string: "Odysseus" },
      undefined,
      undefined,
      CTX,
    );
    expect(readFileSync(join(brain.root, "loom.md"), "utf8")).toBe(
      "Odysseus from the other session.",
    );
  } finally {
    brain.cleanup();
  }
});

test("governed native writes keep the approved never-read behavior for existing paths", async () => {
  const brain = await makeEmptyBrain();
  try {
    const tools = toolMap(
      createBrainTools({
        brain: createBrainAccess(brain.root),
        turn: createTurnContext(),
        directWrites: true,
        lock: toolLockFromKeyed(createKeyedLock()),
      }),
    );
    writeFileSync(join(brain.root, "loom.md"), "Penelope weaves.");
    await tools.edit_file.execute(
      "edit-unread",
      { path: "loom.md", old_string: "weaves", new_string: "unweaves" },
      undefined,
      undefined,
      CTX,
    );
    expect(
      readFileSync(join(brain.root, "loom.md"), "utf8"),
      "PI_NEVER_READ_EXISTING_EDIT_ALLOWED",
    ).toBe("Penelope unweaves.");
    writeFileSync(join(brain.root, "voyage.md"), "An earlier voyage.");
    await tools.write_file.execute(
      "write-unread",
      { path: "voyage.md", content: "Odysseus returns." },
      undefined,
      undefined,
      CTX,
    );
    expect(
      readFileSync(join(brain.root, "voyage.md"), "utf8"),
      "PI_NEVER_READ_EXISTING_WRITE_ALLOWED",
    ).toBe("Odysseus returns.");
  } finally {
    brain.cleanup();
  }
});

test("brain_update without an application route refuses and leaves the document intact", async () => {
  const path = "notes/ithaca.md";
  const original = "---\ntitle: Ithaca\ntype: note\nstatus: active\n---\nOdysseus sails home.\n";
  const brain = await makeIndexedBrain({ [path]: original });
  try {
    const turn = createTurnContext();
    turn.bridge = makeMockBridge().bridge;
    const tools = toolMap(
      createBrainTools({
        brain: createBrainAccess(brain.root),
        turn,
        lock: toolLockFromKeyed(createKeyedLock()),
      }),
    );
    const result = await tools.brain_update
      .execute("no-route", { path, status: "draft" }, undefined, undefined, CTX)
      .catch((error: Error) => error.message);
    expect(readFileSync(join(brain.root, path), "utf8")).toBe(original);
    expect(result).toBe("No authoritative server application route is available for this turn.");
  } finally {
    brain.cleanup();
  }
});

test("the server route rejects an unknown brain_update status without changing the note", async () => {
  const path = "notes/ithaca.md";
  const original = "---\ntitle: Ithaca\ntype: note\nstatus: active\n---\nOdysseus sails home.\n";
  const brain = await makeIndexedBrain({ [path]: original });
  try {
    const mock = makeMockBridge();
    const app = applications(brain.root, mock);
    await expect(app.apply("brain_update", "lost", { path, status: "lost" })).rejects.toThrow(
      "status",
    );
    // The dispatcher rejects malformed input before forwarding. Also require
    // the server itself to refuse it if a backend bypasses that validation.
    const { expectedBaseHash } = await mock.bridge.readBrainBase!(path);
    expect(
      await mock.bridge.applyBrain!(
        { operation: "update", path, status: "lost", expectedBaseHash } as never,
        "lost",
      ),
    ).toMatchObject({ ok: false, code: "invalid_request" });
    expect(mock.permissionCalls).toEqual([]);
    expect(readFileSync(join(brain.root, path), "utf8")).toBe(original);
  } finally {
    brain.cleanup();
  }
});
