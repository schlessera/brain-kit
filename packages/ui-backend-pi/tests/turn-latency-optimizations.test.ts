/**
 * Keyless behavioral proofs for Pi turn-latency optimizations (#6081):
 * - lazy @schlessera/brain loading and concurrent ensureContext() deduplication
 * - single DefaultPackageManager.resolve() pass with missing-package refusal preserved
 * - concurrent ModelRuntime.create + resource load with resumed model pinning preserved
 * - memoized bridge tool JSON schemas without duplicate createPiBridgeTools builds
 * - resumed-turn transcript_append delta emission and append-only session persistence
 * - per-turn command policy compilation, git remote target reuse with live taint/safety fences,
 *   and cached web-search.json env-name resolution
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DefaultPackageManager } from "@earendil-works/pi-coding-agent";
import * as hostRuntime from "@schlessera/brain-host-runtime";
import * as hostRuntimeInternal from "@schlessera/brain-host-runtime/internal";
import type { LaunchedWorker, NativeFileVersions } from "@schlessera/brain-host-runtime/internal";
import {
  createKeyedLock,
  SAFETY_ADMISSION_REFUSALS,
  type AdmissionSafety,
  type AdmissionSafetySnapshot,
} from "@schlessera/brain-ui-sdk/server";
import * as brainInternal from "@schlessera/brain/internal";

import { INTERACTIVE_SESSION_CAPS } from "../src/backend-options.js";
import { createBrainAccess } from "../src/brain-access.js";
import {
  ASK_USER_INPUT_SCHEMA,
  createPiBridgeTools,
  piBridgeToolNames,
  toPiParameters,
} from "../src/bridge-tools.js";
import { resolveEnabledWebSearchEnvNames } from "../src/config/env.js";
import { createSessionRuntime } from "../src/native-session-runtime.js";
import { decidePiToolPermission } from "../src/permission-gate.js";
import { createSessionResources } from "../src/session-resources.js";
import { readPiSession, savePiSession } from "../src/session-storage.js";
import { preparePiOutwardPlan, revalidatePiAdmission } from "../src/tool-admission.js";
import { createBrainTools, toolLockFromKeyed } from "../src/tools.js";
import { createTurnContext } from "../src/turn-context.js";
import {
  PI_PIPE_MAX_BYTES,
  SessionTooLargeError,
  checkSessionSize,
  sendPipe,
  snapshotFrameBytes,
} from "../src/worker-protocol.js";
import { readPiWorkerProtocol, type PiWorkerTurnState } from "../src/worker-reader.js";
import { createPiWorkerReceipts } from "../src/worker-receipts.js";

const SESSION = "22222222-2222-4222-8222-222222222222";
const cleanups: Array<() => void> = [];
let root: string;
let brain: string;
let sessionDir: string;
let agentDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "odysseus-pi-6081-"));
  brain = join(root, "brain");
  sessionDir = join(root, "sessions");
  agentDir = join(root, "agent");
  mkdirSync(brain);
  mkdirSync(sessionDir);
  mkdirSync(agentDir);
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  rmSync(root, { recursive: true, force: true });
});

function setEnv(name: string, value: string | undefined): void {
  const prev = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  cleanups.push(() => {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  });
}

test("brain-access and brain-tools do not eagerly import @schlessera/brain on worker boot", async () => {
  const probe = `
    import { createBrainAccess } from ${JSON.stringify(join(import.meta.dir, "../src/brain-access.ts"))};
    import { createBrainTools, toolLockFromKeyed } from ${JSON.stringify(join(import.meta.dir, "../src/tools.ts"))};
    import { createTurnContext } from ${JSON.stringify(join(import.meta.dir, "../src/turn-context.ts"))};
    import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
    const root = ${JSON.stringify(brain)};
    const access = createBrainAccess(root);
    const resolved = access.resolveInRepo("notes/odysseus.md");
    const escaped = access.resolveInRepo("../outside.md");
    const tools = createBrainTools({ brain: access, turn: createTurnContext(), lock: toolLockFromKeyed(createKeyedLock()) });
    const loaded = Object.keys(require.cache).filter((p) =>
      p.includes("/packages/core/src/") || p.includes("/@schlessera/brain/")
    );
    console.log(JSON.stringify({ resolved, escaped, toolCount: tools.length, loaded }));
  `;
  const child = Bun.spawn([process.execPath, "-e", probe], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code, err || out).toBe(0);
  const result = JSON.parse(out.trim()) as {
    resolved: string | null;
    escaped: string | null;
    toolCount: number;
    loaded: string[];
  };
  expect(result.resolved).toEndWith("/notes/odysseus.md");
  expect(result.escaped).toBeNull();
  expect(result.toolCount).toBeGreaterThan(10);
  expect(result.loaded, "PI_WORKER_BOOT_DEFERS_BRAIN_CORE_IMPORT").toEqual([]);
});

test("createBrainAccess deduplicates concurrent ensureContext() calls into one initContext()", async () => {
  mkdirSync(join(brain, "notes"));
  writeFileSync(
    join(brain, "brain.config.json"),
    JSON.stringify({ profile: { name: "Odysseus" } }),
  );
  writeFileSync(
    join(brain, "notes/voyage.md"),
    "---\ntitle: Voyage\ntype: note\nstatus: active\nrelevance: primary\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\nHomeward to Ithaca.\n",
  );
  const setupCtx = await brainInternal.initContext({ root: brain });
  const db = brainInternal.openDatabase(setupCtx.dbPath);
  try {
    await brainInternal.indexAll(db, {
      root: setupCtx.root,
      taxonomy: setupCtx.taxonomy,
      force: true,
      quiet: true,
    });
  } finally {
    db.close();
  }

  let calls = 0;
  const originalInit = brainInternal.initContext;
  const spy = spyOn(brainInternal, "initContext").mockImplementation(async (opts) => {
    calls++;
    await Bun.sleep(25);
    return originalInit(opts);
  });
  cleanups.push(() => spy.mockRestore());

  const access = createBrainAccess(brain);
  const results = await Promise.all([
    access.search({ query: "Ithaca" }),
    access.search({ query: "Voyage" }),
    access.context("Ithaca", 500),
  ]);
  expect(calls, "BRAIN_ACCESS_ENSURE_CONTEXT_DEDUPLICATES_CONCURRENT_CALLS").toBe(1);
  expect(results[0]!.results.length).toBeGreaterThan(0);
  expect(results[1]!.results.length).toBeGreaterThan(0);
  expect(results[2]!).toContain("Ithaca");
});

test("createPiBridgeTools memoizes static JSON schemas while preserving byte-identical output", () => {
  const turn = createTurnContext();
  const first = createPiBridgeTools({
    brainPath: brain,
    turn,
    capabilities: INTERACTIVE_SESSION_CAPS,
  });
  const second = createPiBridgeTools({
    brainPath: brain,
    turn,
    capabilities: INTERACTIVE_SESSION_CAPS,
  });
  expect(second.map((t) => t.name)).toEqual(first.map((t) => t.name));
  for (let i = 0; i < first.length; i++) {
    expect(JSON.stringify(second[i]!.parameters)).toBe(JSON.stringify(first[i]!.parameters));
    expect(second[i]!.parameters, `PI_BRIDGE_SCHEMA_MEMOIZED_${first[i]!.name}`).toBe(
      first[i]!.parameters,
    );
  }
  expect(toPiParameters(ASK_USER_INPUT_SCHEMA), "TO_PI_PARAMETERS_MEMOIZES_SCHEMA").toBe(
    toPiParameters(ASK_USER_INPUT_SCHEMA),
  );
  for (const caps of [
    INTERACTIVE_SESSION_CAPS,
    {},
    { location: true, mask: true, github: true },
    { inbox: true, web: true, google: true, apify: true, compute: true, reference: true },
  ]) {
    const builtNames = new Set(
      createPiBridgeTools({ brainPath: brain, turn, capabilities: caps }).map((t) => t.name),
    );
    expect(piBridgeToolNames(caps), "PI_BRIDGE_TOOL_NAMES_MATCHES_CREATE").toEqual(builtNames);
  }
});

test("session-resources runs DefaultPackageManager.resolve once per build while refusing missing packages", async () => {
  setEnv("PI_CODING_AGENT_DIR", agentDir);
  writeFileSync(join(brain, "AGENTS.md"), "# Odysseus instructions\n");
  const resolveSpy = spyOn(DefaultPackageManager.prototype, "resolve");
  cleanups.push(() => resolveSpy.mockRestore());

  const resources = createSessionResources({
    backend: { brainPath: brain, loadExtensions: false },
    brain: createBrainAccess(brain),
    lock: toolLockFromKeyed(createKeyedLock()),
    allowedTools: new Set(),
    confirmPatterns: [],
    loadExtensions: false,
    settingsSnapshot: "{}",
    requireInstalledPackages: true,
    managedToolSafety: true,
  });
  const toolkit = resources.buildToolkit(INTERACTIVE_SESSION_CAPS);
  const { loader } = await resources.build(toolkit, { caps: INTERACTIVE_SESSION_CAPS });
  expect(resolveSpy.mock.calls.length, "SESSION_RESOURCES_SINGLE_PACKAGE_RESOLVE").toBe(1);
  expect(loader.getAgentsFiles().agentsFiles.some((f) => f.content.includes("Odysseus"))).toBe(
    true,
  );

  // An unprepared npm package in settings must still refuse identically.
  resolveSpy.mockClear();
  const missingResources = createSessionResources({
    backend: { brainPath: brain, loadExtensions: false },
    brain: createBrainAccess(brain),
    lock: toolLockFromKeyed(createKeyedLock()),
    allowedTools: new Set(),
    confirmPatterns: [],
    loadExtensions: false,
    settingsSnapshot: JSON.stringify({ packages: ["npm:odysseus-nonexistent-package-6081"] }),
    requireInstalledPackages: true,
    managedToolSafety: true,
  });
  await expect(
    missingResources.build(toolkit, { caps: INTERACTIVE_SESSION_CAPS }),
    "SESSION_RESOURCES_STILL_REFUSES_MISSING_PACKAGE",
  ).rejects.toThrow("Pi worker requires prepared package resources:");
  expect(resolveSpy.mock.calls.length).toBe(1);
});

test("resumed turn emits transcript_append on first message and appends without truncating the session file", async () => {
  // Run turn 1 through the real worker-entry probe to get a valid persisted transcript.
  const runProbe = async (mode: string, init: Record<string, unknown> = {}) => {
    const scratch = mkdtempSync(join(root, "worker-"));
    const messages = [
      {
        type: "init",
        backend: { brainPath: brain },
        env: { caps: {} },
        sessionId: SESSION,
        resume: false,
        agentFiles: {},
        ...init,
      },
      { type: "prompt", text: "Sail home to Ithaca" },
    ];
    const input = join(scratch, "stdin");
    const output = join(scratch, "stdout");
    const diagnostic = join(scratch, "stderr");
    writeFileSync(input, messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
    const fds = [openSync(input, "r"), openSync(output, "w"), openSync(diagnostic, "w")];
    let code: number;
    try {
      const child = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dir, "fixtures/worker-transcript-probe.ts"),
          scratch,
          mode,
        ],
        { stdin: fds[0], stdout: fds[1], stderr: fds[2] },
      );
      code = await child.exited;
    } finally {
      fds.forEach((fd) => closeSync(fd));
    }
    expect(readFileSync(diagnostic, "utf8")).toBe("");
    expect(code).toBe(0);
    const lines = readFileSync(output, "utf8").trim().split("\n");
    const final = JSON.parse(readFileSync(join(scratch, "final.json"), "utf8")) as Record<
      string,
      unknown
    >[];
    return {
      frames: lines.map((line) => JSON.parse(line)) as Array<{
        type: string;
        base?: number;
        entries?: Record<string, unknown>[];
      }>,
      final,
    };
  };

  const first = await runProbe("turn");
  const path = join(sessionDir, `${SESSION}.jsonl`);
  const savedBytes = savePiSession(sessionDir, SESSION, first.final);
  const resumed = readPiSession(path);

  const second = await runProbe("resume", { resume: true, entries: resumed });
  const transcriptFrames = second.frames.filter(
    (frame) => frame.type === "snapshot" || frame.type === "transcript_append",
  );
  expect(transcriptFrames.length).toBeGreaterThan(0);
  expect(transcriptFrames[0]!.type, "RESUMED_FIRST_FRAME_IS_TRANSCRIPT_APPEND").toBe(
    "transcript_append",
  );
  expect(transcriptFrames[0]!.base, "RESUMED_FIRST_FRAME_BASE_MATCHES_HISTORY").toBe(
    resumed.length,
  );
  expect(
    transcriptFrames.some((frame) => frame.type === "snapshot"),
    "RESUMED_APPEND_ONLY_SENDS_NO_SNAPSHOT",
  ).toBe(false);

  // Feed the resumed frames to the real host reader + receipts and verify zero truncates.
  const truncateSpy = spyOn(fs, "ftruncateSync");
  cleanups.push(() => truncateSpy.mockRestore());

  const receipts = createPiWorkerReceipts({
    sessionDir,
    brainPath: brain,
    sessionId: SESSION,
    autonomous: false,
    entries: resumed,
    resumedBytes: savedBytes,
    resumedIds: new Set(resumed.map((entry) => (entry as { id?: unknown }).id)),
    turn: createTurnContext(),
    backend: {},
  } as Parameters<typeof createPiWorkerReceipts>[0]);

  const stdout = new PassThrough();
  const child = {
    stdout,
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    exited: new Promise<number>(() => {}),
    kill: () => {},
    released: async () => {},
    limitReport: () => ({ hits: [], fatal: false }),
  } as unknown as LaunchedWorker;
  const state: PiWorkerTurnState = {
    active: true,
    initialized: true,
    ended: false,
    error: undefined,
    cost: 0,
    thinkingLevel: undefined,
    levels: [],
    model: undefined,
    ownedPrompt: undefined,
  };
  const reading = readPiWorkerProtocol({
    child,
    state,
    ready: Promise.withResolvers<void>(),
    done: Promise.withResolvers<void>(),
    sessionId: SESSION,
    backend: { brainPath: brain },
    startupStarted: 0,
    promptContext: undefined,
    sessionBudgetLimits: undefined,
    autonomous: false,
    resumed: true,
    turnContext: createTurnContext(),
    nativeVersions: { cancelPending() {} } as unknown as NativeFileVersions,
    receipts,
    resumedIds: new Set(resumed.map((entry) => (entry as { id?: unknown }).id)),
    listeners: new Set(),
    proof: { loaded: () => {}, started: () => {}, ended: () => undefined },
    toolExecution: undefined,
    dispatch: async () => undefined,
    send: () => {},
    fail: () => {},
    reportLimitHits: () => {},
    limitEnded: async () => undefined,
    diagnostic: () => "",
  });
  for (const frame of transcriptFrames) sendPipe(stdout, frame);
  sendPipe(stdout, { type: "done", cost: 0 });
  stdout.end();
  await reading;

  expect(truncateSpy.mock.calls.length, "RESUMED_HOST_APPENDS_WITHOUT_FULL_REWRITE").toBe(0);
  expect(readPiSession(path)).toEqual(second.final as never);

  // An upstream branch mutation on a resumed turn still falls back to a full snapshot.
  const branched = await runProbe("resume-branch", { resume: true, entries: resumed });
  const branchedFrames = branched.frames.filter(
    (frame) => frame.type === "snapshot" || frame.type === "transcript_append",
  );
  expect(branchedFrames[0]!.type, "RESUMED_BRANCH_STARTS_WITH_APPEND").toBe("transcript_append");
  expect(
    branchedFrames.some((frame) => frame.type === "snapshot"),
    "RESUMED_BRANCH_MUTATION_FALLS_BACK_TO_SNAPSHOT",
  ).toBe(true);
  const lastSnapshot = branchedFrames.findLast((frame) => frame.type === "snapshot")!;
  expect(lastSnapshot.entries!.map((e) => e.id).slice(0, 4)).toEqual([
    SESSION,
    (resumed[1] as { id: unknown }).id,
    (resumed[3] as { id: unknown }).id,
    (resumed[2] as { id: unknown }).id,
  ]);

  // A pre-v3 legacy session that requires migration still emits a full snapshot on first frame.
  const legacyEntries = [
    { ...(resumed[0] as unknown as Record<string, unknown>), version: 2 },
    ...resumed.slice(1),
  ];
  const migrated = await runProbe("resume", { resume: true, entries: legacyEntries });
  const migratedFrames = migrated.frames.filter(
    (frame) => frame.type === "snapshot" || frame.type === "transcript_append",
  );
  expect(migratedFrames[0]!.type, "RESUMED_PRE_V3_EMITS_FULL_SNAPSHOT").toBe("snapshot");

  // Resumed host reader still enforces PI_PIPE_MAX_BYTES across resumed history + appended delta.
  const hugeEntry = {
    type: "custom",
    id: "overflow",
    data: "x".repeat(PI_PIPE_MAX_BYTES - snapshotFrameBytes(resumed) + 64),
  };
  const boundStdout = new PassThrough();
  const boundChild = {
    stdout: boundStdout,
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    exited: new Promise<number>(() => {}),
    kill: () => {},
    released: async () => {},
    limitReport: () => ({ hits: [], fatal: false }),
  } as unknown as LaunchedWorker;
  const boundState: PiWorkerTurnState = {
    active: true,
    initialized: true,
    ended: false,
    error: undefined,
    cost: 0,
    thinkingLevel: undefined,
    levels: [],
    model: undefined,
    ownedPrompt: undefined,
  };
  const boundReceipts = createPiWorkerReceipts({
    sessionDir,
    brainPath: brain,
    sessionId: SESSION,
    autonomous: false,
    entries: resumed,
    resumedBytes: savedBytes,
    resumedIds: new Set(resumed.map((entry) => (entry as { id?: unknown }).id)),
    turn: createTurnContext(),
    backend: {},
  });
  const boundReading = readPiWorkerProtocol({
    child: boundChild,
    state: boundState,
    ready: Promise.withResolvers<void>(),
    done: Promise.withResolvers<void>(),
    sessionId: SESSION,
    backend: { brainPath: brain },
    startupStarted: 0,
    promptContext: undefined,
    sessionBudgetLimits: undefined,
    autonomous: false,
    resumed: true,
    turnContext: createTurnContext(),
    nativeVersions: { cancelPending() {} } as unknown as NativeFileVersions,
    receipts: boundReceipts,
    snapshotBytes: checkSessionSize({ type: "init" }, resumed, { agentFiles: {} }).snapshotBytes,
    resumedIds: new Set(resumed.map((entry) => (entry as { id?: unknown }).id)),
    listeners: new Set(),
    proof: { loaded: () => {}, started: () => {}, ended: () => undefined },
    toolExecution: undefined,
    dispatch: async () => undefined,
    send: () => {},
    fail: () => {},
    reportLimitHits: () => {},
    limitEnded: async () => undefined,
    diagnostic: () => "",
  });
  sendPipe(boundStdout, { type: "transcript_append", base: resumed.length, entries: [hugeEntry] });
  boundStdout.end();
  await expect(boundReading, "RESUMED_APPEND_STILL_ENFORCES_PIPE_BOUND").rejects.toBeInstanceOf(
    SessionTooLargeError,
  );
});

test("createBrainAccess recovers and retries ensureContext() after an initial initContext failure", async () => {
  mkdirSync(join(brain, "notes"));
  writeFileSync(
    join(brain, "brain.config.json"),
    JSON.stringify({ profile: { name: "Odysseus" } }),
  );
  writeFileSync(
    join(brain, "notes/ithaca.md"),
    "---\ntitle: Ithaca\ntype: note\nstatus: active\nrelevance: primary\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\nReturn home.\n",
  );
  const setupCtx = await brainInternal.initContext({ root: brain });
  const db = brainInternal.openDatabase(setupCtx.dbPath);
  try {
    await brainInternal.indexAll(db, {
      root: setupCtx.root,
      taxonomy: setupCtx.taxonomy,
      force: true,
      quiet: true,
    });
  } finally {
    db.close();
  }

  let attempts = 0;
  const originalInit = brainInternal.initContext;
  const spy = spyOn(brainInternal, "initContext").mockImplementation(async (opts) => {
    attempts++;
    if (attempts === 1) throw new Error("Transient initContext failure");
    return originalInit(opts);
  });
  cleanups.push(() => spy.mockRestore());

  const access = createBrainAccess(brain);
  await expect(access.search({ query: "Ithaca" })).rejects.toThrow("Transient initContext failure");
  const recovered = await access.search({ query: "Ithaca" });
  expect(attempts, "ENSURE_CONTEXT_RETRIES_AFTER_FAILURE").toBe(2);
  expect(recovered.results.length).toBeGreaterThan(0);
});

test("permission-gate caches compiled command policy and git remote lookups per turn while enforcing live taint/safety fences", async () => {
  const compileSpy = spyOn(hostRuntime, "compileWorkerCommandPolicy");
  const maintenanceSpy = spyOn(hostRuntimeInternal, "runMaintenanceWorkerSync").mockReturnValue({
    exitCode: 0,
    stdout: "git@github.com:odysseus/voyage.git\n",
    stderr: "",
    timedOut: false,
    killed: false,
  } as unknown as ReturnType<typeof hostRuntimeInternal.runMaintenanceWorkerSync>);
  cleanups.push(() => {
    compileSpy.mockRestore();
    maintenanceSpy.mockRestore();
  });

  let restricted = false;
  const safetySnapshot = (): AdmissionSafetySnapshot => ({
    evidenceRevision: restricted ? "2" : "1",
    trustRevision: restricted ? "2" : "1",
    authorityEpoch: "1",
    scope: "session",
    policyHash: "odysseus-policy-1",
    restricted,
    recordingAvailable: true,
    authorityCurrent: true,
  });
  const admissionSafety: AdmissionSafety = {
    read: safetySnapshot,
    pendingRecording: () => [],
    subscribe: () => () => {},
  };

  const turn = createTurnContext();
  turn.configurationRoot = brain;
  const commandPolicy = {
    hash: "odysseus-policy-1",
    deny: [{ pattern: "^rm\\s+-rf\\s+/", reason: "root delete", index: 0 }],
    confirm: [{ pattern: "^git\\s+reset\\s+--hard", reason: "hard reset", index: 0 }],
    outwardAllow: [{ command: "^git push origin ", remotes: ["github.com/odysseus/*"], index: 0 }],
    taint: () => (restricted ? { eventId: 9, source: "web_search" } : null),
  };
  turn.commandPolicy = commandPolicy;
  turn.bridge = {
    emit() {},
    requestPermission: async () => ({ behavior: "deny", message: "No card expected." }),
    admissionSafety,
  };

  const opts = {
    turn,
    allowedTools: new Set(["read_file", "bash"]),
    confirmPatterns: [],
  };

  // Multiple tool calls reuse the compiled command policy (compiled once, not N times).
  expect(
    (await decidePiToolPermission(opts, "read_file", { path: "notes/a.md" }, "c1")).behavior,
  ).toBe("allow");
  expect(
    (await decidePiToolPermission(opts, "read_file", { path: "notes/b.md" }, "c2")).behavior,
  ).toBe("allow");
  expect(
    (await decidePiToolPermission(opts, "bash", { command: "git push origin main" }, "c3"))
      .behavior,
  ).toBe("allow");
  expect(compileSpy.mock.calls.length, "COMMAND_POLICY_COMPILED_ONCE_PER_TURN").toBe(1);

  // Repeated admission revalidation fences for the same git push resolve git remote at most once.
  expect(revalidatePiAdmission(turn, "bash", "c3", { command: "git push origin main" })).toBeNull();
  expect(revalidatePiAdmission(turn, "bash", "c3", { command: "git push origin main" })).toBeNull();
  expect(maintenanceSpy.mock.calls.length, "OUTWARD_GIT_REMOTE_RESOLVED_AT_MOST_ONCE").toBe(1);

  // Flipping live safety/taint to restricted MUST refuse immediately even with cached remote target!
  restricted = true;
  const taintedPlan = preparePiOutwardPlan(turn, {
    toolName: "bash",
    input: { command: "git push origin main" },
    allow: commandPolicy.outwardAllow,
    taint: commandPolicy.taint,
    safety: admissionSafety,
  });
  expect(taintedPlan.tainted, "PREPARE_OUTWARD_RE_READS_LIVE_TAINT").toBe(true);
  expect(taintedPlan.needsApproval, "PREPARE_OUTWARD_TAINTED_NEEDS_APPROVAL").toBe(true);
  expect(taintedPlan.rules).toEqual([null]);
  expect(
    revalidatePiAdmission(turn, "bash", "c3", { command: "git push origin main" }),
    "LIVE_TAINT_STILL_REFUSES_CACHED_REMOTE",
  ).toBe(SAFETY_ADMISSION_REFUSALS.evidence_changed);
  expect(maintenanceSpy.mock.calls.length).toBe(1);
});

test("brain-tools static schema bounds stay identical to @schlessera/brain/internal and init serialization matches JSON.stringify byte-for-byte", () => {
  const tools = createBrainTools({
    brain: createBrainAccess(brain),
    turn: createTurnContext(),
    lock: toolLockFromKeyed(createKeyedLock()),
  });
  const search = tools.find((t) => t.name === "brain_search")!.parameters as any;
  const context = tools.find((t) => t.name === "brain_context")!.parameters as any;
  const readMany = tools.find((t) => t.name === "brain_read_many")!;
  const readManyParams = readMany.parameters as any;

  expect(search.properties.sort.anyOf.map((v: { const: string }) => v.const)).toEqual([
    ...brainInternal.SEARCH_SORTS,
  ]);
  expect(search.properties.mode.anyOf.map((v: { const: string }) => v.const)).toEqual([
    "hybrid",
    ...brainInternal.LINE_SEARCH_MODES,
  ]);
  expect(context.properties.include.maxItems).toBe(brainInternal.MAX_SCOPE_ENTRIES);
  expect(context.properties.include.items.maxLength).toBe(brainInternal.MAX_SCOPE_ENTRY_LENGTH);
  expect(readMany.description).toBe(brainInternal.READ_MANY_DESCRIPTION);
  expect(readManyParams.properties.requests.maxItems).toBe(brainInternal.READ_MANY_MAX_REQUESTS);
  expect(readManyParams.properties.requests.items.properties.path.maxLength).toBe(
    brainInternal.READ_MANY_MAX_PATH_CHARS,
  );
  expect(readManyParams.properties.requests.items.properties.section.maxLength).toBe(
    brainInternal.READ_MANY_MAX_SECTION_CHARS,
  );
  expect(readManyParams.properties.max_total_chars.minimum).toBe(
    brainInternal.READ_MANY_MIN_TOTAL_CHARS,
  );
  expect(readManyParams.properties.max_total_chars.maximum).toBe(
    brainInternal.READ_MANY_MAX_TOTAL_CHARS,
  );
  expect(readManyParams.properties.max_item_chars.minimum).toBe(
    brainInternal.READ_MANY_MIN_ITEM_CHARS,
  );

  // Single init JSON serialization produces byte-identical NDJSON to spreading sandboxNote.
  const init = {
    type: "init",
    sessionId: SESSION,
    resume: true,
  };
  const entries = [
    { type: "session", version: 3, id: SESSION, cwd: brain },
    { type: "custom", data: 'Ἰθάκη\n"Voyage"' },
  ];
  const state = { agentFiles: { "settings.json": "{}" } };
  const sandboxNote = 'Writable scratch: "/tmp/brain-worker-scratch"\nLine 2.';
  const { json, observation, snapshotBytes } = checkSessionSize(init, entries, state);
  expect(snapshotBytes, "RESUMED_SEED_INCLUDES_UTF8_AND_FRAMING").toBe(
    Buffer.byteLength(JSON.stringify({ type: "snapshot", entries }) + "\n"),
  );
  const assembled = `${json.slice(0, -1)},"sandboxNote":${JSON.stringify(sandboxNote)}}\n`;
  expect(assembled, "INIT_SINGLE_SERIALIZATION_BYTE_IDENTICAL").toBe(
    JSON.stringify({ ...init, entries, ...state, sandboxNote }) + "\n",
  );
  expect(observation.allowanceBytes).toBe(PI_PIPE_MAX_BYTES);
});

test("resolveEnabledWebSearchEnvNames caches unchanged web-search.json and invalidates on write", async () => {
  setEnv("PI_CODING_AGENT_DIR", agentDir);
  const configPath = join(agentDir, "web-search.json");
  writeFileSync(configPath, JSON.stringify({ provider: "exa" }));

  const readSpy = spyOn(fs, "readFileSync");
  cleanups.push(() => readSpy.mockRestore());

  const first = resolveEnabledWebSearchEnvNames();
  const second = resolveEnabledWebSearchEnvNames();
  const third = resolveEnabledWebSearchEnvNames();
  expect(first).toEqual(["EXA_API_KEY"]);
  expect(second).toEqual(["EXA_API_KEY"]);
  expect(third).toEqual(["EXA_API_KEY"]);
  const readsOfConfig = () => readSpy.mock.calls.filter((call) => call[0] === configPath).length;
  expect(readsOfConfig(), "WEB_SEARCH_CONFIG_READ_ONCE_WHEN_UNCHANGED").toBe(1);

  // Updating web-search.json must immediately invalidate the cache.
  writeFileSync(configPath, JSON.stringify({ provider: "exa,brave" }));
  expect(resolveEnabledWebSearchEnvNames(), "WEB_SEARCH_CONFIG_INVALIDATES_ON_UPDATE").toEqual([
    "EXA_API_KEY",
    "BRAVE_API_KEY",
  ]);
  expect(readsOfConfig()).toBe(2);
});

test("createSessionRuntime preserves resumed model pinning and refuses missing saved credentials", async () => {
  setEnv("PI_CODING_AGENT_DIR", agentDir);
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify({ openai: { type: "api_key", key: "sk-odysseus-6081" } }),
  );
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({ providers: { openai: { baseUrl: "http://127.0.0.1:19999/v1" } } }),
  );

  const backend = {
    brainPath: brain,
    profiles: [{ id: "sol", label: "Sol", vendor: "openai", model: "gpt-6.1-sol" }],
    loadExtensions: false,
  };
  const resources = createSessionResources({
    backend,
    brain: createBrainAccess(brain),
    lock: toolLockFromKeyed(createKeyedLock()),
    allowedTools: new Set(),
    confirmPatterns: [],
    loadExtensions: false,
    settingsSnapshot: "{}",
    requireInstalledPackages: true,
    managedToolSafety: true,
  });
  const savedEntries = [
    {
      type: "session",
      version: 3,
      id: SESSION,
      timestamp: "2026-07-12T10:00:00.000Z",
      cwd: brain,
    },
    {
      type: "model_change",
      id: "mc1",
      parentId: null,
      timestamp: "2026-07-12T10:00:00.000Z",
      provider: "openai",
      modelId: "gpt-6.1-sol",
    },
    {
      type: "message",
      id: "u1",
      parentId: "mc1",
      timestamp: "2026-07-12T10:00:01.000Z",
      message: { role: "user", content: "Sail home", timestamp: 1 },
    },
  ];
  const toolSafety = {
    permission: async () => ({ behavior: "allow" as const }),
    result: async () => undefined,
    stop() {},
  };

  // Resuming with valid auth restores the exact saved model.
  const runtime = createSessionRuntime({
    backend,
    sessionDir,
    resources,
    toolSafety,
    sessionId: SESSION,
    entries: savedEntries as never,
    observeManager: () => {},
    modelRuntimeOptions: {
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-cache.json"),
    },
  });
  const opened = await runtime.openSession(SESSION, { caps: INTERACTIVE_SESSION_CAPS });
  try {
    expect(opened.session.model?.provider).toBe("openai");
    expect(opened.session.model?.id).toBe("gpt-6.1-sol");
  } finally {
    opened.session.dispose();
  }

  // Removing auth must still refuse resume instead of silently substituting another model.
  const prevOpenAiKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  cleanups.push(() => {
    if (prevOpenAiKey !== undefined) process.env.OPENAI_API_KEY = prevOpenAiKey;
  });
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify({}));
  const missingAuthRuntime = createSessionRuntime({
    backend,
    sessionDir,
    resources,
    toolSafety,
    sessionId: SESSION,
    entries: savedEntries as never,
    observeManager: () => {},
    modelRuntimeOptions: {
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-cache.json"),
    },
  });
  await expect(
    missingAuthRuntime.openSession(SESSION, { caps: INTERACTIVE_SESSION_CAPS }),
    "RESUMED_MISSING_CREDENTIAL_STILL_REFUSES",
  ).rejects.toThrow("Cannot resume on the session's saved model:");
});
