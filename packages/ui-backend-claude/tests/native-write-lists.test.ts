/**
 * Every list of Claude's native file writers names every tool the gate treats
 * as one (#6064 item 4). `MUTATING_TOOLS` and the note rule handle `MultiEdit`;
 * the pinned runtime offers no such tool, so a list that left it out was
 * latent: a runtime that offered it again would pass a strict or voice turn's
 * native-write refusal, skip the stale-write observation and escape an
 * autonomous turn's disallow list.
 *
 * The writers are read from `MUTATING_TOOLS` (`packages/ui-backend-claude/src/tool-policy.ts`):
 * whatever it locks that is neither the shell nor a brain MCP tool. Each site
 * is asked about each of them through its own behaviour, so a site that keeps
 * a list of its own fails here as soon as that list misses one.
 *
 * Odysseus fixtures only.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";

import {
  createNativeFileGuards,
  createPermissionContext,
  createPermissionWiring,
  type PermissionWiringOptions,
} from "../src/permission-hooks.js";
import { createClaudeSdkTurn } from "../src/sdk-options.js";
import { toolAvailabilityRefusal } from "../src/tool-availability.js";
import { MUTATING_TOOLS, lockKeyForTool } from "../src/tool-policy.js";
import { createTurnLockBinding } from "../src/turn-lock.js";

const BRAIN = "/srv/odysseus-brain";
/** The native writers `MUTATING_TOOLS` locks: not the shell, not a brain MCP tool. */
const WRITERS = [...MUTATING_TOOLS].filter((name) => name !== "Bash" && !name.startsWith("mcp__"));
const input = (name: string) =>
  name === "NotebookEdit"
    ? { notebook_path: `${BRAIN}/voyage.ipynb`, new_source: "Ithaca" }
    : { file_path: `${BRAIN}/notes/voyage.md`, content: "Ithaca", edits: [] };

/** Options for one typed governed turn, with a file-version ledger that records what it is asked. */
function options(extra: Partial<PermissionWiringOptions> = {}) {
  const ledger: string[] = [];
  const fileVersions = {
    check: () => null,
    beginWrite: async (key: string) => void ledger.push(`begin ${key}`),
    finishWrite: async (key: string) => void ledger.push(`finish ${key}`),
    remember: async (key: string) => void ledger.push(`remember ${key}`),
    beginRead: async () => {},
    finishRead: async () => {},
  };
  const wiring = {
    req: {
      prompt: "Chart the course to Ithaca",
      signal: new AbortController().signal,
      workerSandbox: { profile: "governed", areas: [], maskPaths: [] },
      bridge: { emit: () => {}, requestPermission: async () => ({ behavior: "allow" }) },
    },
    allowedTools: ["Read", ...WRITERS],
    confirmPatterns: [],
    brainPath: BRAIN,
    turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} },
    childEnv: {},
    log: () => {},
    fileVersions,
    observeFile: () => ({ key: "notes/voyage.md", version: { status: "unavailable" } }),
    ...extra,
  } as unknown as PermissionWiringOptions;
  return { wiring, ledger };
}

describe("every native-write list names every native writer (#6064)", () => {
  test("the writers are the four the runtime has offered", () => {
    expect([...WRITERS].sort(), "CLAUDE_NATIVE_WRITERS").toEqual([
      "Edit",
      "MultiEdit",
      "NotebookEdit",
      "Write",
    ]);
  });

  test("each takes the same per-file lock", () => {
    for (const name of WRITERS)
      expect(
        lockKeyForTool(
          name,
          { file_path: "notes/voyage.md", notebook_path: "notes/voyage.md" },
          BRAIN,
        ),
        `CLAUDE_NATIVE_WRITE_LOCK ${name}`,
      ).toBe(`path:${BRAIN}/notes/voyage.md`);
  });

  test("a strict or voice turn refuses each by availability and by authority", () => {
    const { wiring } = options({ denyNativeWrites: true });
    const context = createPermissionContext(wiring, async () => null);
    for (const name of WRITERS) {
      expect(
        toolAvailabilityRefusal({ ...wiring.req, posture: "voice" } as never, name),
        `CLAUDE_NATIVE_WRITE_AVAILABILITY ${name}`,
      ).toBe("Native writes require a governed typed turn.");
      expect(
        toolAvailabilityRefusal(
          {
            ...wiring.req,
            workerSandbox: { profile: "strict", areas: [], maskPaths: [] },
          } as never,
          name,
        ),
        `CLAUDE_NATIVE_WRITE_AVAILABILITY_STRICT ${name}`,
      ).toBe("Native writes require a governed typed turn.");
      expect(
        context.nativeAuthorityRefusal(name),
        `CLAUDE_NATIVE_WRITE_AUTHORITY ${name}`,
      ).toBeString();
    }
  });

  test("each write's observation is begun before it runs and finished after it", async () => {
    for (const name of WRITERS) {
      const { wiring, ledger } = options();
      const { nativeRefusal } = createNativeFileGuards(wiring);
      expect(await nativeRefusal(name, input(name)), `CLAUDE_NATIVE_WRITE_ADMITTED ${name}`).toBe(
        null,
      );
      expect(ledger, `CLAUDE_NATIVE_WRITE_OBSERVATION_BEGUN ${name}`).toEqual([
        "begin notes/voyage.md",
      ]);
      const hooks = createPermissionWiring(wiring).hooks!;
      for (const event of ["PostToolUse", "PostToolUseFailure"] as const) {
        const matched = hooks[event]!.filter(
          (group) => group.matcher !== undefined && new RegExp(group.matcher).test(name),
        );
        expect(matched.length, `CLAUDE_NATIVE_WRITE_OBSERVED_AFTER ${event} ${name}`).toBe(1);
      }
      const [finish] = hooks
        .PostToolUse!.filter(
          (group) => group.matcher !== undefined && new RegExp(group.matcher).test(name),
        )
        .flatMap((group) => group.hooks);
      await finish!(
        {
          hook_event_name: "PostToolUse",
          tool_name: name,
          tool_input: input(name),
          tool_use_id: `toolu_${name}`,
          tool_response: {},
        } as never,
        `toolu_${name}`,
        { signal: new AbortController().signal },
      );
      expect(ledger, `CLAUDE_NATIVE_WRITE_OBSERVATION_FINISHED ${name}`).toEqual([
        "begin notes/voyage.md",
        "finish notes/voyage.md",
      ]);
    }
  });

  test("an autonomous hosted strict turn disallows each", async () => {
    const brain = mkdtempSync(join(tmpdir(), "odysseus-native-writers-"));
    const lock = createTurnLockBinding({
      turn: { ended: false, pendingReleases: new Map() },
      writeLock: createKeyedLock(),
      lockWaitMs: 1000,
      log: () => {},
    });
    const controller = new AbortController();
    const turn = createClaudeSdkTurn({
      backend: { brainPath: brain },
      req: {
        prompt: "Summarise the voyage so far.",
        signal: controller.signal,
        enforceAllowedTools: true,
        noGrantSurface: true,
        autonomous: {
          origin: "autonomous",
          persistence: "none",
          allowedTools: ["Read"],
          systemPromptAppend: "Summarise the voyage so far.",
        },
        workerSandbox: {
          brain,
          profile: "strict",
          restricted: false,
          areas: [],
          scratchAliasesRemoved: [],
        },
        bridge: { emit: () => {}, applyBrain: async () => ({}) },
      } as never,
      profile: { requiredEnvKeys: [], buildEnv: () => ({}) } as never,
      abortController: controller,
      allowedTools: ["Read"],
      confirmPatterns: [],
      turnLock: lock,
      log: () => {},
    });
    try {
      for (const name of WRITERS)
        expect(turn.options.disallowedTools, `CLAUDE_AUTONOMOUS_DISALLOWS ${name}`).toContain(name);
    } finally {
      await turn.finishWorker();
      lock.close();
      rmSync(brain, { recursive: true, force: true });
    }
  });
});
