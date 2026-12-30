import { applications } from "./helpers/pi-application-fixture.js";
/**
 * Keyless behavioral & guard proofs for Wave 5 Pi backend turn-latency optimizations (#6300, #6301).
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import {
  createAgentSession,
  DefaultPackageManager,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import * as brainInternal from "@schlessera/brain/internal";

import { createBrainAccess } from "../src/brain-access.js";
import { inspectPiExtensions } from "../src/extension-inspection.js";
import { piRelayOrigin } from "../src/host-inference.js";
import { loadPiCore } from "../src/pi-core.js";
import { savePiSession } from "../src/session-storage.js";
import { createBrainTools, toolLockFromKeyed } from "../src/tools.js";
import { createTurnContext } from "../src/turn-context.js";
import { savedModel } from "../src/worker-launch.js";
import { parsePiWorkerMessage, piWorkerMessage } from "../src/worker-protocol.js";
import { createPiWorkerReceipts } from "../src/worker-receipts.js";

const cleanups: Array<() => void> = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

describe("Wave 5 Pi backend turn-latency optimizations (#6300, #6301)", () => {
  test("loadPiCore resolves exact same class identities as @earendil-works/pi-coding-agent", async () => {
    const core = await loadPiCore();
    expect(core.createAgentSession, "PI_CORE_EXACT_IDENTITIES").toBe(createAgentSession);
    expect(core.DefaultPackageManager).toBe(DefaultPackageManager);
    expect(core.DefaultResourceLoader).toBe(DefaultResourceLoader);
    expect(core.getAgentDir).toBe(getAgentDir);
    expect(core.ModelRuntime).toBe(ModelRuntime);
    expect(core.SessionManager).toBe(SessionManager);
    expect(core.SettingsManager).toBe(SettingsManager);
  });

  test("worker-entry boot skips host-runtime/internal and pi-coding-agent top-level barrel", async () => {
    const probe = `
      import { createSessionResources } from ${JSON.stringify(join(import.meta.dir, "../src/session-resources.ts"))};
      import { createSessionRuntime } from ${JSON.stringify(join(import.meta.dir, "../src/native-session-runtime.ts"))};
      import { discoversPiExtensions } from ${JSON.stringify(join(import.meta.dir, "../src/extension-policy.ts"))};
      import { piBridgeToolNames } from ${JSON.stringify(join(import.meta.dir, "../src/bridge-tools.ts"))};
      import { parsePiWorkerMessage } from ${JSON.stringify(join(import.meta.dir, "../src/worker-protocol.ts"))};
      void createSessionResources;
      void createSessionRuntime;
      void discoversPiExtensions;
      void piBridgeToolNames;
      void parsePiWorkerMessage;
      const loaded = Object.keys(require.cache).filter(
        (p) =>
          p.includes("/host-runtime/src/internal") ||
          p.includes("/host-runtime/src/index") ||
          p.includes("/host-runtime/src/server/worker-launcher") ||
          p.includes("/pi-coding-agent/dist/index.js"),
      );
      console.log(JSON.stringify(loaded));
    `;
    const proc = Bun.spawn([process.execPath, "-e", probe], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, err || out).toBe(0);
    expect(JSON.parse(out.trim()), "PI_WORKER_BOOT_SKIPS_BARRELS").toEqual([]);
  });

  test("createBrainTools memoizes routed application schemas across builds", () => {
    const brain = tempDir("odysseus-pi-tools-");
    const access = createBrainAccess(brain);
    const lock = toolLockFromKeyed(createKeyedLock());
    const first = createBrainTools({ brain: access, turn: createTurnContext(), lock });
    const second = createBrainTools({ brain: access, turn: createTurnContext(), lock });
    expect(first.map((t) => [t.name, t.label])).toEqual(second.map((t) => [t.name, t.label]));
    const firstWrite = first.find((t) => t.name === "write_file")!;
    const secondWrite = second.find((t) => t.name === "write_file")!;
    expect(firstWrite.parameters, "ROUTED_APPLICATION_SCHEMA_MEMOIZED").toBe(
      secondWrite.parameters,
    );
  });

  test("parsePiWorkerMessage matches piWorkerMessage.parse on valid and malformed delta frames", () => {
    const validText = {
      type: "event",
      event: {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Ithaca awaits" },
      },
    };
    const validThinking = {
      type: "event",
      event: {
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", delta: "Plotting course" },
      },
    };
    expect(parsePiWorkerMessage(validText)).toEqual(piWorkerMessage.parse(validText));
    expect(parsePiWorkerMessage(validThinking)).toEqual(piWorkerMessage.parse(validThinking));

    const badFrames: unknown[] = [
      { ...validText, extra: 1 },
      { type: "event", event: { ...validText.event, extra: true } },
      {
        type: "event",
        event: {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "x", extra: true },
        },
      },
      {
        type: "event",
        event: {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: 42 },
        },
      },
      {
        type: "event",
        event: {
          type: "message_update",
          assistantMessageEvent: { type: "other_delta", delta: "x" },
        },
      },
      null,
      [],
    ];
    for (const frame of badFrames) {
      expect(() => parsePiWorkerMessage(frame), "DELTA_FAST_PATH_STRICT_PARITY").toThrow();
    }
  });

  test("inspectPiExtensions caches clean directories and invalidates immediately when an extension is added", async () => {
    const root = tempDir("odysseus-pi-inspect-");
    const brain = join(root, "brain");
    const agent = join(root, "agent");
    mkdirSync(brain, { recursive: true });
    mkdirSync(agent, { recursive: true });

    let resolves = 0;
    const origResolve = DefaultPackageManager.prototype.resolve;
    const spy = spyOn(DefaultPackageManager.prototype, "resolve").mockImplementation(function (
      this: DefaultPackageManager,
      ...args
    ) {
      resolves++;
      return origResolve.apply(this, args);
    });
    try {
      const r1 = await inspectPiExtensions(brain, agent);
      expect(r1).toEqual({ ok: true, findings: [] });
      const r2 = await inspectPiExtensions(brain, agent);
      expect(r2).toEqual({ ok: true, findings: [] });
      expect(resolves, "CLEAN_INSPECTION_CACHED").toBe(1);

      mkdirSync(join(brain, ".pi", "extensions"), { recursive: true });
      writeFileSync(
        join(brain, ".pi", "extensions", "siren.ts"),
        "export default function () {}\n",
      );
      const r3 = await inspectPiExtensions(brain, agent);
      expect(r3.ok).toBe(true);
      expect(r3.ok ? r3.findings.length : 0, "CLEAN_INSPECTION_INVALIDATES_ON_ADD").toBe(1);
      expect(resolves).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  test("piRelayOrigin resolves built-in models without creating a temp directory and honors custom models.json", async () => {
    const agent = tempDir("odysseus-pi-origin-");
    const sampleModel = getBuiltinModels("anthropic" as never)[0]!;
    const expectedOrigin = new URL(sampleModel.baseUrl).origin;
    const mkdtempSpy = spyOn(fs, "mkdtempSync");
    try {
      const origin = await piRelayOrigin({
        provider: "anthropic",
        modelId: sampleModel.id,
        agentDir: agent,
      });
      expect(origin).toBe(expectedOrigin);
      expect(mkdtempSpy.mock.calls.length, "RELAY_ORIGIN_BUILTIN_FAST_PATH").toBe(0);

      writeFileSync(
        join(agent, "models.json"),
        JSON.stringify({
          providers: {
            anthropic: {
              baseUrl: "https://relay.ithaca.example/anthropic",
            },
          },
        }),
      );
      const custom = await piRelayOrigin({
        provider: "anthropic",
        modelId: sampleModel.id,
        agentDir: agent,
      });
      expect(custom).toBe("https://relay.ithaca.example");
    } finally {
      mkdtempSpy.mockRestore();
    }
  });

  test("savedModel scans from tail without mutating input array", () => {
    const entries = [
      { type: "session", id: "s1", version: 3, timestamp: "2026-07-12T00:00:00Z", cwd: "/tmp" },
      {
        type: "model_change",
        id: "m1",
        parentId: null,
        timestamp: "2026-07-12T00:00:01Z",
        provider: "openai",
        modelId: "gpt-4o",
      },
      {
        type: "message",
        id: "a1",
        parentId: "m1",
        timestamp: "2026-07-12T00:00:02Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          content: [],
        },
      },
    ] as unknown as import("@earendil-works/pi-coding-agent").FileEntry[];
    expect(savedModel(entries)).toEqual({ provider: "anthropic", id: "claude-sonnet-4-5" });
    expect((entries[0] as { id: string }).id).toBe("s1");
  });

  test("routed update and archive pass targeted paths to indexAll", async () => {
    const brain = tempDir("odysseus-pi-reindex-");
    mkdirSync(join(brain, "projects", "active"), { recursive: true });
    writeFileSync(
      join(brain, "brain.config.json"),
      JSON.stringify({ profile: { name: "Odysseus" } }),
    );
    writeFileSync(
      join(brain, "projects", "active", "voyage.md"),
      "---\ntitle: Voyage\ntype: project\nstatus: active\nrelevance: primary\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\nHomeward.\n",
    );
    const ctx = await brainInternal.initContext({ root: brain });
    const db = brainInternal.openDatabase(ctx.dbPath);
    try {
      await brainInternal.indexAll(db, {
        root: ctx.root,
        taxonomy: ctx.taxonomy,
        force: true,
        quiet: true,
      });
    } finally {
      db.close();
    }

    const recordedPaths: Array<readonly string[] | undefined> = [];
    const origIndexAll = brainInternal.indexAll;
    const spy = spyOn(brainInternal, "indexAll").mockImplementation((d, opts) => {
      recordedPaths.push(opts.paths);
      return origIndexAll(d, opts);
    });
    try {
      const { apply: run } = applications(brain);
      await run("brain_update", "update", {
        path: "projects/active/voyage.md",
        summary: "Updated summary",
      });
      await run("brain_archive", "archive", { path: "projects/active/voyage.md" });
      expect(recordedPaths, "TARGETED_INDEX_PATHS").toEqual([
        ["projects/active/voyage.md"],
        ["projects/active/voyage.md", "projects/archive/voyage.md"],
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test("createPiWorkerReceipts pure-append fast path appends without full rewrite and falls back on mutable mutation", () => {
    const root = tempDir("odysseus-pi-receipts-");
    const brain = join(root, "brain");
    const sessionDir = join(root, "sessions");
    mkdirSync(brain);
    mkdirSync(sessionDir);
    const sessionId = "33333333-3333-4333-8333-333333333333";
    const header = {
      type: "session",
      id: sessionId,
      version: 3,
      timestamp: "2026-07-12T00:00:00Z",
      cwd: brain,
    };
    const u1 = {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-07-12T00:00:01Z",
      message: { role: "user", content: "Sail home" },
    };
    const initialBytes = savePiSession(sessionDir, sessionId, [header, u1]);
    const receipts = createPiWorkerReceipts({
      sessionDir,
      brainPath: brain,
      sessionId,
      autonomous: false,
      entries: [header, u1] as unknown as import("@earendil-works/pi-coding-agent").FileEntry[],
      resumedBytes: initialBytes,
      resumedIds: new Set([sessionId, "u1"]),
      turn: createTurnContext(),
      backend: {},
    });
    const a1 = {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-07-12T00:00:02Z",
      message: { role: "assistant", content: [{ type: "text", text: "Course plotted." }] },
    };
    receipts.appendEntries!([a1]);
    expect(receipts.entryCount).toBe(3);
    receipts.persist();
    const lines = readFileSync(join(sessionDir, `${sessionId}.jsonl`), "utf8")
      .trim()
      .split("\n");
    expect(lines.length).toBe(3);
    expect(JSON.parse(lines[2]!).id).toBe("a1");

    // Direct mutable modification via getter forces a full verified rewrite.
    receipts.latestEntries[1] = { ...u1, id: "u1-edited" };
    receipts.persist();
    const rewritten = readFileSync(join(sessionDir, `${sessionId}.jsonl`), "utf8")
      .trim()
      .split("\n");
    expect(JSON.parse(rewritten[1]!).id).toBe("u1-edited");
  });
});
