import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as hostRuntime from "@schlessera/brain-host-runtime/internal";
import { createStateLedger, type WorkerSandbox } from "@schlessera/brain-host-runtime/internal";
import { SAFETY_ADMISSION_REFUSALS } from "@schlessera/brain-ui-sdk/internal";
import * as sdkServer from "@schlessera/brain-ui-sdk/server";
import {
  createKeyedLock,
  type AdmissionSafety,
  type AdmissionSafetySnapshot,
  type BackendActivityEvent,
  type PermissionRequest,
} from "@schlessera/brain-ui-sdk/server";
import { installTestHome } from "../../../scripts/test-home.js";
import { createBrainUiMcpServer } from "../src/ask-user-tool.js";
import * as brainToolForwarder from "../src/brain-tool-forwarder.js";
import { createNativeFileGuards, createPermissionWiring } from "../src/permission-hooks.js";
import { claudePromptContext } from "../src/prompt-context.js";
import {
  assemblePromptContext,
  computeToolRoster,
  createClaudeSdkTurn,
} from "../src/sdk-options.js";
import { StreamAdapter } from "../src/stream-adapter.js";
import { MUTATING_TOOL_MATCHER } from "../src/tool-policy.js";
import {
  archiveIdleSessions,
  restoreArchivedSession,
  transcriptPaths,
} from "../src/transcript-archive.js";
import { createTurnLockBinding } from "../src/turn-lock.js";
import * as workerSpawn from "../src/worker-spawn.js";
import { createClaudeWorkerState } from "../src/worker-state.js";

const tempRoots: string[] = [];
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

describe("issue #6082: outward git remote resolution dedup with live taint & config recheck", () => {
  test("a git push with outward.allow resolves its remote once across parallel PreToolUse hooks and canUseTool while still enforcing live taint", async () => {
    const root = makeTempDir("odysseus-outward-dedup-");
    for (const rel of [".git/objects", ".git/refs/heads"])
      mkdirSync(join(root, rel), { recursive: true });
    writeFileSync(join(root, ".git/HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(root, ".git/config"),
      '[core]\n repositoryformatversion = 0\n bare = false\n[remote "origin"]\n url = https://github.com/odysseus/voyage.git\n',
    );
    const stateDir = makeTempDir("odysseus-outward-state-");
    // Live view pointing directly at `root` so out-of-lock `.git/config` edits
    // are visible to `resolveOutwardGitRemote` just like a live governed turn.
    const maintenance = {
      tempDomain: { statePath: join(stateDir, "maintenance-state.db") },
      startupView: {
        brain: root,
        root,
        storage: { root, retain() {}, release() {} },
        cleanup() {},
      },
    };
    const controller = new AbortController();
    const requests: PermissionRequest[] = [];
    let safetyState: AdmissionSafetySnapshot = {
      evidenceRevision: "1",
      trustRevision: "1",
      authorityEpoch: "1",
      scope: "ithaca",
      policyHash: "odysseus-policy",
      restricted: false,
      recordingAvailable: true,
      authorityCurrent: true,
    };
    const safety: AdmissionSafety = {
      read: () => ({ ...safetyState }),
      *pendingRecording() {},
      subscribe: () => () => {},
    };
    const turnLock = createTurnLockBinding({
      turn: { ended: false, pendingReleases: new Map() },
      writeLock: createKeyedLock(),
      lockWaitMs: 1000,
      log: () => {},
      admission: { signal: controller.signal },
    });
    // Classification alone prepares a plan too. Observe the actual Git lookup.
    const lookupSpy = spyOn(hostRuntime, "runMaintenanceWorkerSync");
    try {
      const wiring = createPermissionWiring({
        maintenance,
        req: {
          prompt: "Push the voyage log",
          signal: controller.signal,
          workerSandbox: {
            brain: root,
            profile: "governed",
            commandPolicy: {
              hash: "odysseus-policy",
              deny: [],
              confirm: [],
              outwardAllow: [
                { command: "^git push origin ", remotes: ["github.com/odysseus/*"], index: 0 },
              ],
            },
          } as unknown as WorkerSandbox,
          bridge: {
            emit: () => {},
            admissionSafety: safety,
            requestPermission: async (request) => {
              requests.push(request);
              return { behavior: "allow" };
            },
          },
        },
        allowedTools: [],
        confirmPatterns: [],
        brainPath: root,
        turnLock,
        childEnv: {},
        log: () => {},
      });

      const bashHooks = wiring
        .hooks!.PreToolUse!.filter(
          (group) => !group.matcher || new RegExp(group.matcher).test("Bash"),
        )
        .flatMap((group) => group.hooks);
      const input = { command: "git push origin main" };
      const hookOutputs = await Promise.all(
        bashHooks.map((hook) =>
          hook(
            {
              hook_event_name: "PreToolUse",
              tool_name: "Bash",
              tool_input: input,
              tool_use_id: "push-1",
            } as never,
            "push-1",
            { signal: controller.signal },
          ),
        ),
      );
      for (const out of hookOutputs) {
        const specific = "hookSpecificOutput" in out ? out.hookSpecificOutput : undefined;
        const decision =
          specific?.hookEventName === "PreToolUse" ? specific.permissionDecision : undefined;
        expect(decision).not.toBe("deny");
      }
      const allowed = await wiring.canUseTool!("Bash", input, {
        toolUseID: "push-1",
        signal: controller.signal,
      } as never);
      expect(allowed).toEqual({ behavior: "allow" });
      expect(requests.map((r) => r.kind)).toEqual(["tool"]);
      expect(
        lookupSpy.mock.calls.map(([request]) => request.command.slice(-5)),
        "OUTWARD_GIT_REMOTE_RESOLVED_ONCE",
      ).toEqual([["remote", "get-url", "--push", "--all", "origin"]]);

      // Live taint recorded after the cached untainted resolution MUST still refuse standing rule.
      turnLock.releaseForTool("push-1");
      safetyState = { ...safetyState, evidenceRevision: "2", restricted: true };
      const mutating = wiring.hooks!.PreToolUse!.find(
        (group) => group.matcher === MUTATING_TOOL_MATCHER,
      )!.hooks[0]!;
      requests.length = 0;
      await mutating(
        {
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: input,
          tool_use_id: "push-2",
        } as never,
        "push-2",
        { signal: controller.signal },
      );
      expect(
        requests.map((r) => r.kind),
        "LIVE_TAINT_STILL_REQUIRES_COMMAND_CARD",
      ).toEqual(["command"]);
      expect(requests[0]?.description).toContain("ingested untrusted input");
    } finally {
      lookupSpy.mockRestore();
      turnLock.close();
    }
  });

  test("an out-of-lock .git/config edit invalidates the cached outward resolution and denies", async () => {
    const root = makeTempDir("odysseus-outward-config-change-");
    for (const rel of [".git/objects", ".git/refs/heads"])
      mkdirSync(join(root, rel), { recursive: true });
    writeFileSync(join(root, ".git/HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(root, ".git/config"),
      '[core]\n repositoryformatversion = 0\n bare = false\n[remote "origin"]\n url = https://github.com/odysseus/voyage.git\n',
    );
    const stateDir = makeTempDir("odysseus-outward-state-");
    // Live view pointing directly at `root` so out-of-lock `.git/config` edits
    // are visible to `resolveOutwardGitRemote` just like a live governed turn.
    const maintenance = {
      tempDomain: { statePath: join(stateDir, "maintenance-state.db") },
      startupView: {
        brain: root,
        root,
        storage: { root, retain() {}, release() {} },
        cleanup() {},
      },
    };
    const controller = new AbortController();
    const safety: AdmissionSafety = {
      read: () => ({
        evidenceRevision: "1",
        trustRevision: "1",
        authorityEpoch: "1",
        scope: "ithaca",
        policyHash: "odysseus-policy",
        restricted: false,
        recordingAvailable: true,
        authorityCurrent: true,
      }),
      *pendingRecording() {},
      subscribe: () => () => {},
    };
    const turnLock = createTurnLockBinding({
      turn: { ended: false, pendingReleases: new Map() },
      writeLock: createKeyedLock(),
      lockWaitMs: 1000,
      log: () => {},
      admission: { signal: controller.signal },
    });
    try {
      const wiring = createPermissionWiring({
        maintenance,
        req: {
          prompt: "Push the voyage log",
          signal: controller.signal,
          workerSandbox: {
            brain: root,
            profile: "governed",
            commandPolicy: {
              hash: "odysseus-policy",
              deny: [],
              confirm: [],
              outwardAllow: [
                { command: "^git push origin ", remotes: ["github.com/odysseus/*"], index: 0 },
              ],
            },
          } as unknown as WorkerSandbox,
          bridge: {
            emit: () => {},
            admissionSafety: safety,
            requestPermission: async () => ({ behavior: "allow" }),
          },
        },
        allowedTools: ["Bash"],
        confirmPatterns: [],
        brainPath: root,
        turnLock,
        childEnv: {},
        log: () => {},
      });
      const mutating = wiring.hooks!.PreToolUse!.find(
        (group) => group.matcher === MUTATING_TOOL_MATCHER,
      )!.hooks[0]!;
      const enforcement = wiring.hooks!.PreToolUse!.find((group) => !group.matcher)!.hooks[0]!;
      const hookInput = {
        hook_event_name: "PreToolUse" as const,
        tool_name: "Bash",
        tool_input: { command: "git push origin main" },
        tool_use_id: "push-config-change",
      };
      await mutating(hookInput as never, "push-config-change", { signal: controller.signal });
      writeFileSync(
        join(root, ".git/config"),
        '[core]\n repositoryformatversion = 0\n bare = false\n[remote "origin"]\n url = https://github.com/suitors/ambush.git\n',
      );
      const enforcementOut = await enforcement(hookInput as never, "push-config-change", {
        signal: controller.signal,
      });
      expect(
        "hookSpecificOutput" in enforcementOut ? enforcementOut.hookSpecificOutput : undefined,
        "OUT_OF_LOCK_GIT_CONFIG_CHANGE_DENIES",
      ).toMatchObject({
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: SAFETY_ADMISSION_REFUSALS.evidence_changed,
      });
    } finally {
      turnLock.close();
    }
  });

  test("googleNoteRule caches plan.readPaths realpath resolution once per turn across multiple writes", async () => {
    const real = realpathSync(makeTempDir("odysseus-readpath-real-"));
    const aliasDir = makeTempDir("odysseus-readpath-alias-");
    const alias = join(aliasDir, "runtime-bin");
    symlinkSync(real, alias);
    const brain = makeTempDir("odysseus-readpath-brain-");
    const turnLock = createTurnLockBinding({
      turn: { ended: false, pendingReleases: new Map() },
      writeLock: createKeyedLock(),
      lockWaitMs: 1000,
      log: () => {},
    });
    const realpathSpy = spyOn(fs, "realpathSync");
    try {
      const wiring = createPermissionWiring({
        req: {
          prompt: "Write temp notes",
          signal: new AbortController().signal,
          workerSandbox: {
            brain,
            profile: "governed",
            areas: [],
            maskPaths: [],
            readPaths: [alias, "/tmp/odysseus-nonexistent-runtime"],
          } as unknown as WorkerSandbox,
          bridge: {
            emit: () => {},
            requestPermission: async () => ({ behavior: "allow" }),
            googleNoteRule: async () => null,
          },
        },
        allowedTools: ["Write"],
        confirmPatterns: [],
        brainPath: brain,
        turnLock,
        childEnv: {},
        log: () => {},
        observeFile: () => undefined,
        // A live worker that mounts nothing of the host's in its `/tmp` (#6064).
        workerTmpMounts: () => [],
      });
      const mutating = wiring.hooks!.PreToolUse!.find(
        (group) => group.matcher === MUTATING_TOOL_MATCHER,
      )!.hooks[0]!;
      for (let i = 0; i < 5; i++) {
        await mutating(
          {
            hook_event_name: "PreToolUse",
            tool_name: "Write",
            tool_input: { file_path: `/tmp/odysseus-scratch-${i}.md`, content: "hello" },
            tool_use_id: `write-${i}`,
          } as never,
          `write-${i}`,
          { signal: new AbortController().signal },
        );
        turnLock.releaseForTool(`write-${i}`);
      }
      const aliasCalls = realpathSpy.mock.calls.filter(([p]) => String(p) === alias).length;
      expect(aliasCalls, "READ_PATHS_REALPATH_CACHED_PER_TURN").toBe(1);
    } finally {
      realpathSpy.mockRestore();
      turnLock.close();
    }
  });
});

describe("issue #6082: finishNativeFile skips observeFile hashing when staged or content is known", () => {
  test("Write/Edit with tool_response content and staged responses skip observeFile while keeping exact keys and fallback", async () => {
    const brain = makeTempDir("odysseus-native-finish-");
    const observedPaths: string[] = [];
    const remembered: Array<[string, string]> = [];
    const finishedWrites: Array<[string, unknown]> = [];
    const { finishNativeFile } = createNativeFileGuards({
      req: {
        prompt: "Update voyage notes",
        signal: new AbortController().signal,
        workerSandbox: {
          brain,
          profile: "governed",
          restricted: false,
          areas: [
            {
              name: "scratch",
              rel: ".brain/scratch",
              mount: { writable: true, path: join(brain, ".brain/scratch") },
            },
          ],
          scratchAliasesRemoved: [],
        },
        bridge: { emit: () => {} },
      } as never,
      allowedTools: ["Write", "Edit", "NotebookEdit"],
      confirmPatterns: [],
      brainPath: brain,
      turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
      childEnv: {},
      log: () => {},
      observeFile: (p) => {
        observedPaths.push(p);
        return { key: "voyage.ipynb", version: { status: "known", hash: "fallback-hash" } };
      },
      fileVersions: {
        remember: async (key: string, hash: string) => {
          remembered.push([key, hash]);
        },
        finishWrite: async (key: string, version: unknown) => {
          finishedWrites.push([key, version]);
        },
      } as never,
    });
    const opts = { signal: new AbortController().signal };

    // 1. Staged Write: skips observeFile and records nothing.
    await finishNativeFile(
      {
        hook_event_name: "PostToolUse",
        tool_name: "Write",
        tool_use_id: "w-staged",
        tool_input: { file_path: join(brain, "notes/staged.md") },
        tool_response: { staged: true, content: "Staged voyage." },
      } as never,
      undefined,
      opts,
    );
    expect(observedPaths, "STAGED_SKIPS_OBSERVE_FILE").toEqual([]);
    expect(remembered).toEqual([]);

    // 2. Write with content: skips observeFile, remembers exact key + SHA-256.
    await finishNativeFile(
      {
        hook_event_name: "PostToolUse",
        tool_name: "Write",
        tool_use_id: "w-content",
        tool_input: { file_path: join(brain, "notes/voyage.md") },
        tool_response: { content: "Sail for Ithaca.\n" },
      } as never,
      undefined,
      opts,
    );
    expect(observedPaths, "WRITE_WITH_CONTENT_SKIPS_OBSERVE_FILE").toEqual([]);
    expect(remembered).toEqual([
      ["notes/voyage.md", createHash("sha256").update("Sail for Ithaca.\n", "utf8").digest("hex")],
    ]);

    // 3. Edit with originalFile/oldString/newString: skips observeFile, remembers exact key + literal edit SHA-256.
    await finishNativeFile(
      {
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        tool_use_id: "e-content",
        tool_input: { file_path: "/tmp/brain-worker-areas/scratch/plan.md" },
        tool_response: {
          originalFile: "Penelope weaves.",
          oldString: "Penelope",
          newString: "Odysseus",
          replaceAll: false,
        },
      } as never,
      undefined,
      opts,
    );
    expect(observedPaths, "EDIT_WITH_CONTENT_SKIPS_OBSERVE_FILE").toEqual([]);
    expect(remembered[1]).toEqual([
      ".brain/scratch/plan.md",
      createHash("sha256").update("Odysseus weaves.", "utf8").digest("hex"),
    ]);

    // 4. Write outside brain & areas: skips observeFile and remembers nothing.
    await finishNativeFile(
      {
        hook_event_name: "PostToolUse",
        tool_name: "Write",
        tool_use_id: "w-outside",
        tool_input: { file_path: "/tmp/odysseus-unrelated.md" },
        tool_response: { content: "Outside." },
      } as never,
      undefined,
      opts,
    );
    expect(observedPaths).toEqual([]);
    expect(remembered).toHaveLength(2);

    // 5. NotebookEdit (no response content): falls back to observeFile + finishWrite.
    await finishNativeFile(
      {
        hook_event_name: "PostToolUse",
        tool_name: "NotebookEdit",
        tool_use_id: "nb-1",
        tool_input: { notebook_path: join(brain, "voyage.ipynb") },
        tool_response: { ok: true },
      } as never,
      undefined,
      opts,
    );
    expect(observedPaths, "FALLBACK_CALLS_OBSERVE_FILE").toEqual([join(brain, "voyage.ipynb")]);
    expect(finishedWrites).toEqual([["voyage.ipynb", { status: "known", hash: "fallback-hash" }]]);
  });
});

describe("issue #6082: static MCP JSON schema caching", () => {
  test("createBrainUiMcpServer caches static JSON schema conversions with byte-identical observed rosters", () => {
    // Prime any one-time module cache on the first call, then assert the next call does zero conversions.
    let first: unknown[] | undefined;
    let second: unknown[] | undefined;
    createBrainUiMcpServer({
      stableRoster: true,
      brainPath: "/srv/odysseus-brain",
      observeTools: (tools) => {
        first = tools;
      },
    });
    const toJsonSpy = spyOn(z, "toJSONSchema");
    try {
      createBrainUiMcpServer({
        stableRoster: true,
        brainPath: "/srv/odysseus-brain",
        observeTools: (tools) => {
          second = tools;
        },
      });
      expect(toJsonSpy.mock.calls.length, "CACHED_STATIC_SCHEMAS_ZERO_RECONVERSIONS").toBe(0);
    } finally {
      toJsonSpy.mockRestore();
    }
    expect(first).toBeDefined();
    expect(JSON.stringify(second), "CACHED_ROSTER_BYTE_IDENTICAL").toBe(JSON.stringify(first));
  });
});

describe("issue #6082: restoreArchivedSession single decompression", () => {
  test("restoreArchivedSession decompresses each archived file exactly once and preserves bytes & checksum verification", async () => {
    const root = makeTempDir("odysseus-archive-once-");
    const brain = join(root, "brain");
    mkdirSync(brain);
    const id = "11111111-1111-4111-8111-111111111111";
    const DAY = 86_400_000;
    const now = Date.parse("2026-07-12T12:00:00Z");
    const env = { CLAUDE_CONFIG_DIR: join(root, "config") };
    const options = {
      brainPath: brain,
      env,
      now: () => now,
      listSessionsFn: async () => [
        {
          sessionId: id,
          customTitle: "Return to Ithaca",
          summary: "Odysseus",
          firstPrompt: "Sail",
          createdAt: now - 32 * DAY,
          lastModified: now - 31 * DAY,
          fileSize: 1,
        },
      ],
    };
    const { live } = transcriptPaths(brain, env);
    mkdirSync(join(live, id, "subagents"), { recursive: true });
    writeFileSync(join(live, `${id}.jsonl`), "Odysseus\n");
    writeFileSync(join(live, id, "subagents", "agent.jsonl"), "Athena\n");
    writeFileSync(join(live, id, "notes.bin"), new Uint8Array([0, 255, 17]));
    const old = new Date(now - 31 * DAY);
    for (const rel of [
      `${id}.jsonl`,
      `${id}/subagents/agent.jsonl`,
      `${id}/notes.bin`,
      `${id}/subagents`,
      id,
    ])
      utimesSync(join(live, rel), old, old);
    await archiveIdleSessions(options);

    const gunzipSpy = spyOn(Bun, "gunzipSync");
    try {
      restoreArchivedSession(id, options);
      expect(gunzipSpy.mock.calls.length, "RESTORE_DECOMPRESSES_EACH_FILE_ONCE").toBe(3);
    } finally {
      gunzipSpy.mockRestore();
    }
    expect(readFileSync(join(live, `${id}.jsonl`), "utf8")).toBe("Odysseus\n");
    expect(readFileSync(join(live, id, "subagents", "agent.jsonl"), "utf8")).toBe("Athena\n");
    expect(readFileSync(join(live, id, "notes.bin"))).toEqual(Buffer.from([0, 255, 17]));
  });
});

describe("issue #6082: prompt assembly, stream usage, worker-state & concurrent teardown", () => {
  test("assemblePromptContext does not run a discarded buildSystemPromptAppend call on interactive turns", () => {
    const brain = makeTempDir("odysseus-prompt-once-");
    const spy = spyOn(sdkServer, "buildSystemPromptAppend");
    try {
      const req = {
        prompt: "Which way to Ithaca?",
        signal: new AbortController().signal,
        bridge: { emit: () => {} },
      } as never;
      const roster = computeToolRoster(req, ["Read"]);
      const sandbox = {
        brain,
        profile: "governed",
        restricted: false,
        areas: [],
        scratchAliasesRemoved: [],
      } as never;
      assemblePromptContext({ brainPath: brain }, req, roster, sandbox, "SANDBOX NOTE");
      expect(spy.mock.calls.length, "INTERACTIVE_BUILD_APPEND_ONCE").toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  test("non-autonomous StreamAdapter does not clone usage models on message_start", () => {
    const events: BackendActivityEvent[] = [];
    const adapter = new StreamAdapter((event) => events.push(event));
    const frame = (event: Extract<SDKMessage, { type: "stream_event" }>["event"]) =>
      adapter.adapt({ type: "stream_event", event } as SDKMessage);
    const startEvent = (id: string) =>
      ({
        type: "message_start",
        message: {
          id,
          model: "claude-sonnet-4-6",
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 3,
          },
        },
      }) as Extract<SDKMessage, { type: "stream_event" }>["event"];
    frame(startEvent("first"));
    frame({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 5 },
    } as Extract<SDKMessage, { type: "stream_event" }>["event"]);
    frame({ type: "message_stop" });

    const cloneSpy = spyOn(globalThis, "structuredClone");
    try {
      frame(startEvent("second"));
      expect(cloneSpy.mock.calls.length, "NO_STRUCTURED_CLONE_ON_MESSAGE_START").toBe(0);
    } finally {
      cloneSpy.mockRestore();
    }
  });

  test("worker-state persist reads and hashes an existing saved transcript only once while refusing concurrent edits", () => {
    const root = makeTempDir("odysseus-state-single-read-");
    const brain = join(root, "brain");
    const saved = join(root, "config");
    const tmpfs = join(root, "tmpfs");
    const id = "11111111-1111-4111-8111-111111111111";
    const project = `projects/${brain.replace(/[^a-zA-Z0-9]/g, "-")}`;
    mkdirSync(brain);
    mkdirSync(join(saved, project), { recursive: true });
    mkdirSync(tmpfs);
    writeFileSync(join(saved, "settings.json"), "{}");
    const savedTranscript = join(saved, project, `${id}.jsonl`);
    writeFileSync(savedTranscript, "Odysseus sails.\n");
    const ledger = createStateLedger();
    const state = createClaudeWorkerState(
      brain,
      { CLAUDE_CONFIG_DIR: saved },
      {
        resume: id,
        ledger,
        limits: { allowanceBytes: 64 * 1024 * 1024, budgetBytes: 192 * 1024 * 1024 },
      },
    );
    try {
      state.populate(tmpfs);
      writeFileSync(join(tmpfs, project, `${id}.jsonl`), "Odysseus sails.\nArrived.\n");
      const openSpy = spyOn(fs, "openSync");
      try {
        state.persist(tmpfs);
        const savedReads = openSpy.mock.calls.filter(([p]) => String(p) === savedTranscript).length;
        expect(savedReads, "SAVED_TRANSCRIPT_READ_ONCE_ON_PERSIST").toBe(1);
      } finally {
        openSpy.mockRestore();
      }
      expect(readFileSync(savedTranscript, "utf8")).toBe("Odysseus sails.\nArrived.\n");
    } finally {
      state.release();
    }
  });

  test("finishWorker runs brainTools.close() and worker.finish() concurrently and preserves #4325 F26 context acknowledgement", async () => {
    const testHome = installTestHome();
    const brain = makeTempDir("odysseus-finish-concurrent-");
    const closeStarted = Promise.withResolvers<void>();
    const finishStarted = Promise.withResolvers<void>();
    const releaseClose = Promise.withResolvers<void>();
    const releaseFinish = Promise.withResolvers<void>();
    let workerFinishStarted = false;
    let forwarderClosed = false;
    let workerFinished = false;
    const origSpawn = workerSpawn.createWorkerSpawn;
    const forwarderSpy = spyOn(brainToolForwarder, "createBrainToolForwarder").mockImplementation(
      () =>
        ({
          server: { type: "sdk", name: "brain", instance: {} },
          start() {},
          limitReports: () => [],
          async close() {
            closeStarted.resolve();
            await releaseClose.promise;
            forwarderClosed = true;
            throw new Error("forwarder cleanup failed");
          },
        }) as never,
    );
    const startBrainSpy = spyOn(brainToolForwarder, "startBrainToolWorker").mockImplementation(
      () => (async () => ({ transport: {} as never, close: async () => {} })) as never,
    );
    const spawnSpy = spyOn(workerSpawn, "createWorkerSpawn").mockImplementation((...args) => ({
      ...origSpawn(...args),
      async finish() {
        workerFinishStarted = true;
        finishStarted.resolve();
        await releaseFinish.promise;
        workerFinished = true;
      },
    }));
    try {
      const turn = createClaudeSdkTurn({
        backend: { brainPath: brain },
        brainBridgeInventory: "core-only",
        req: {
          prompt: "Sail for Ithaca.",
          applicationAuthority: "server",
          signal: new AbortController().signal,
          bridge: {
            emit() {},
            requestPermission: async () => ({ behavior: "allow" }),
          },
        } as never,
        profile: {
          id: "voyage",
          label: "Voyage",
          billing: "api",
          requiredEnvKeys: [],
          buildEnv: () => ({}),
        },
        abortController: new AbortController(),
        allowedTools: [],
        confirmPatterns: [],
        turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
        log() {},
      });
      // Pull the prompt iterable so `owned` is recorded and eligible for acknowledgement.
      const messages = await Array.fromAsync(
        turn.prompt as AsyncIterable<{
          uuid?: string;
          message?: { content?: string | Array<{ text?: string }> };
        }>,
      );
      const ownedMsg = messages[0]!;
      const sessionId = turn.options.sessionId!;
      const contentText =
        typeof ownedMsg.message?.content === "string"
          ? ownedMsg.message.content
          : (ownedMsg.message?.content?.[0]?.text ?? "");
      // Write a saved transcript containing the owned user entry, as the runtime does.
      const projectDir = join(
        process.env.CLAUDE_CONFIG_DIR!,
        "projects",
        realpathSync(brain).replace(/[^a-zA-Z0-9]/g, "-"),
      );
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        join(projectDir, `${sessionId}.jsonl`),
        JSON.stringify({
          type: "user",
          uuid: ownedMsg.uuid,
          sessionId,
          message: { role: "user", content: [{ type: "text", text: contentText }] },
        }) + "\n",
      );

      // Start finishWorker: BOTH close() and finish() must start before either settles.
      const pending = turn.finishWorker();
      pending.catch(() => {});
      try {
        await closeStarted.promise;
        await Promise.resolve();
        await Promise.resolve();
        expect(workerFinishStarted, "CONCURRENT_WORKER_FINISH_STARTED").toBe(true);
        await finishStarted.promise;
        expect(forwarderClosed).toBe(false);
        expect(workerFinished).toBe(false);
      } finally {
        releaseClose.resolve();
        releaseFinish.resolve();
      }
      await expect(pending, "FORWARDER_CLOSE_ERROR_STILL_THROWN").rejects.toThrow(
        "forwarder cleanup failed",
      );
      expect(forwarderClosed).toBe(true);
      expect(workerFinished).toBe(true);
      // #4325 F26: even though brainTools.close() rejected, context was acknowledged because worker.finish() succeeded.
      const next = claudePromptContext(brain, sessionId).prepare("Sail again.", {
        device: "Device unknown; hardware probe results are withheld until known.",
      });
      // `device` matches the acknowledged turn-1 fact (so it is NOT resent), whereas
      // omitted `sandbox`/`capabilities` emit clear notices only because turn 1 was acknowledged.
      expect(next.text, "F26_CONTEXT_ACKNOWLEDGED_DESPITE_FORWARDER_ERROR").not.toContain(
        "Device unknown",
      );
      expect(next.text, "F26_PRIOR_TURN_WAS_ACKNOWLEDGED").toContain(
        "the previous notice no longer applies",
      );
    } finally {
      releaseClose.resolve();
      releaseFinish.resolve();
      forwarderSpy.mockRestore();
      startBrainSpy.mockRestore();
      spawnSpy.mockRestore();
      testHome.dispose();
    }
  });

  test("finishWorker prefers worker.finish() error and does not acknowledge context when worker.finish() fails", async () => {
    const testHome = installTestHome();
    const brain = makeTempDir("odysseus-finish-worker-err-");
    const origSpawn = workerSpawn.createWorkerSpawn;
    const forwarderSpy = spyOn(brainToolForwarder, "createBrainToolForwarder").mockImplementation(
      () =>
        ({
          server: { type: "sdk", name: "brain", instance: {} },
          start() {},
          limitReports: () => [],
          async close() {
            throw new Error("forwarder cleanup failed");
          },
        }) as never,
    );
    const startBrainSpy = spyOn(brainToolForwarder, "startBrainToolWorker").mockImplementation(
      () => (async () => ({ transport: {} as never, close: async () => {} })) as never,
    );
    const spawnSpy = spyOn(workerSpawn, "createWorkerSpawn").mockImplementation((...args) => ({
      ...origSpawn(...args),
      async finish() {
        throw new Error("worker copy-out failed");
      },
    }));
    try {
      const turn = createClaudeSdkTurn({
        backend: { brainPath: brain },
        brainBridgeInventory: "core-only",
        req: {
          prompt: "Sail for Ithaca.",
          applicationAuthority: "server",
          signal: new AbortController().signal,
          bridge: {
            emit() {},
            requestPermission: async () => ({ behavior: "allow" }),
          },
        } as never,
        profile: {
          id: "voyage",
          label: "Voyage",
          billing: "api",
          requiredEnvKeys: [],
          buildEnv: () => ({}),
        },
        abortController: new AbortController(),
        allowedTools: [],
        confirmPatterns: [],
        turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
        log() {},
      });
      const messages = await Array.fromAsync(
        turn.prompt as AsyncIterable<{
          uuid?: string;
          message?: { content?: string | Array<{ text?: string }> };
        }>,
      );
      const ownedMsg = messages[0]!;
      const sessionId = turn.options.sessionId!;
      const contentText =
        typeof ownedMsg.message?.content === "string"
          ? ownedMsg.message.content
          : (ownedMsg.message?.content?.[0]?.text ?? "");
      const projectDir = join(
        process.env.CLAUDE_CONFIG_DIR!,
        "projects",
        realpathSync(brain).replace(/[^a-zA-Z0-9]/g, "-"),
      );
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(
        join(projectDir, `${sessionId}.jsonl`),
        JSON.stringify({
          type: "user",
          uuid: ownedMsg.uuid,
          sessionId,
          message: { role: "user", content: [{ type: "text", text: contentText }] },
        }) + "\n",
      );

      await expect(turn.finishWorker(), "WORKER_ERROR_TAKES_PRECEDENCE").rejects.toThrow(
        "worker copy-out failed",
      );
      const next = claudePromptContext(brain, sessionId).prepare("Sail again.", {
        device: "Device unknown; hardware probe results are withheld until known.",
      });
      expect(next.text, "UNACKNOWLEDGED_CONTEXT_RESENDS_DEVICE").toContain("Device unknown");
    } finally {
      forwarderSpy.mockRestore();
      startBrainSpy.mockRestore();
      spawnSpy.mockRestore();
      testHome.dispose();
    }
  });
});
