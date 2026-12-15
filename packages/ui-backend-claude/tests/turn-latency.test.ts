import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionReplay } from "@schlessera/brain-ui-sdk/server";
import { installTestHome } from "../../../scripts/test-home.js";
import { createPermissionContext } from "../src/permission-hooks.js";
import { acknowledgeClaudeContext, claudePromptContext } from "../src/prompt-context.js";
import { probeClaudeRuntime } from "../src/runtime-probe.js";
import { taskNotificationMessages } from "../src/task-notification-history.js";
import { createClaudeTitleUsageCollector } from "../src/title-usage.js";
import { createClaudeWorkerState } from "../src/worker-state.js";

const scratch: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Wave 3 Claude backend turn-latency optimizations", () => {
  describe("worker-state single-pass copy-out", () => {
    test("reuses transcript bytes and prefix check across prepareCopyOut passes and persist", async () => {
      const root = tempDir("odysseus-ws-");
      const brain = join(root, "brain");
      const claudeHome = join(root, "claude-home");
      const workerRoot = join(root, "worker");
      mkdirSync(brain, { recursive: true });
      mkdirSync(workerRoot, { recursive: true });
      const project = `projects/${realpathSync(brain).replace(/[^a-zA-Z0-9]/g, "-")}`;
      const projectDir = join(claudeHome, project);
      mkdirSync(projectDir, { recursive: true });
      const sid = crypto.randomUUID();
      const baseLine =
        JSON.stringify({
          type: "assistant",
          uuid: crypto.randomUUID(),
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Voyage entry. ".repeat(40) }],
          },
        }) + "\n";
      const initial = baseLine.repeat(200);
      const savedTranscript = join(projectDir, `${sid}.jsonl`);
      writeFileSync(savedTranscript, initial);

      const state = createClaudeWorkerState(
        brain,
        { CLAUDE_CONFIG_DIR: claudeHome },
        { resume: sid },
      );
      try {
        state.populate(workerRoot);
        const msgId = crypto.randomUUID();
        const appended =
          JSON.stringify({
            type: "assistant",
            uuid: msgId,
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Chart saved at /tmp/turn/map.png" }],
            },
          }) + "\n";
        const workerTranscript = join(workerRoot, project, `${sid}.jsonl`);
        writeFileSync(workerTranscript, initial + appended);

        const openSpy = spyOn(fs, "openSync");
        const preparedA: string[] = [];
        const preparedB: string[] = [];
        try {
          await state.prepareCopyOut!(workerRoot, async (text) => {
            preparedA.push(text);
          });
          await state.prepareCopyOut!(workerRoot, async (text) => {
            preparedB.push(text);
          });
          await state.persist(workerRoot, (text) =>
            text.replace("/tmp/turn/map.png", "notes/map.png"),
          );
          const workerOpens = openSpy.mock.calls.filter(([p]) => p === workerTranscript).length;
          expect(workerOpens, "SINGLE_PASS_WORKER_TRANSCRIPT_OPEN").toBe(1);
        } finally {
          openSpy.mockRestore();
        }
        expect(preparedA).toEqual(["Chart saved at /tmp/turn/map.png"]);
        expect(preparedB).toEqual(["Chart saved at /tmp/turn/map.png"]);
        expect(readFileSync(savedTranscript, "utf8")).toBe(initial + appended);
        const replay = sessionReplay(claudeHome, brain, sid).texts();
        expect(replay(msgId, 0, "Chart saved at /tmp/turn/map.png")).toBe(
          "Chart saved at notes/map.png",
        );
      } finally {
        state.release();
      }
    });

    test("concurrent overwrite of saved transcript is still refused after prepareCopyOut", async () => {
      const root = tempDir("odysseus-ws-race-");
      const brain = join(root, "brain");
      const claudeHome = join(root, "claude-home");
      const workerRoot = join(root, "worker");
      mkdirSync(brain, { recursive: true });
      mkdirSync(workerRoot, { recursive: true });
      const project = `projects/${realpathSync(brain).replace(/[^a-zA-Z0-9]/g, "-")}`;
      const projectDir = join(claudeHome, project);
      mkdirSync(projectDir, { recursive: true });
      const sid = crypto.randomUUID();
      const savedTranscript = join(projectDir, `${sid}.jsonl`);
      writeFileSync(savedTranscript, '{"type":"user","message":{"content":"first"}}\n');

      const state = createClaudeWorkerState(
        brain,
        { CLAUDE_CONFIG_DIR: claudeHome },
        { resume: sid },
      );
      try {
        state.populate(workerRoot);
        const workerTranscript = join(workerRoot, project, `${sid}.jsonl`);
        writeFileSync(
          workerTranscript,
          '{"type":"user","message":{"content":"first"}}\n{"type":"assistant","message":{"content":[{"type":"text","text":"second"}]}}\n',
        );
        await state.prepareCopyOut!(workerRoot, async () => {});
        // Concurrent write on saved transcript with identical byte length.
        writeFileSync(savedTranscript, '{"type":"user","message":{"content":"other"}}\n');
        expect(() => state.persist(workerRoot, (t) => t)).toThrow(
          /saved transcript changed concurrently/,
        );
      } finally {
        state.release();
      }
    });
  });

  describe("acknowledgeClaudeContext tail-first scan", () => {
    let home: ReturnType<typeof installTestHome>;
    let brain: string;

    beforeEach(() => {
      home = installTestHome();
      brain = tempDir("odysseus-ack-tail-");
    });
    afterEach(() => {
      home.dispose();
    });

    const env = () => ({
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      HOME: process.env.HOME,
    });

    function makeStoreAndTranscript() {
      const session = crypto.randomUUID();
      const store = claudePromptContext(brain, session);
      store.retainAppend("Odysseus logs the voyage.");
      const facts = { vessel: "Argo", date: "2026-07-12" };
      const sent = store.prepare("Check the stars.", facts);
      const dir = join(
        process.env.CLAUDE_CONFIG_DIR!,
        "projects",
        realpathSync(brain).replace(/[^a-zA-Z0-9]/g, "-"),
      );
      mkdirSync(dir, { recursive: true });
      const transcript = join(dir, `${session}.jsonl`);
      const userLine = (uuid: string, text: string) =>
        JSON.stringify({
          type: "user",
          uuid,
          sessionId: session,
          message: { role: "user", content: [{ type: "text", text }] },
        });
      const isAcknowledged = () =>
        claudePromptContext(brain, session).prepare("Check the stars.", facts).text ===
        "Check the stars.";
      return { session, sent, transcript, userLine, isAcknowledged };
    }

    test("reads only the tail window when owned entry is near EOF on a >512 KiB transcript", () => {
      const { session, sent, transcript, userLine, isAcknowledged } = makeStoreAndTranscript();
      const filler = userLine(crypto.randomUUID(), "Aegean log entry. ".repeat(200));
      const lines = Array.from({ length: 200 }, () => filler);
      lines.push(userLine(sent.id, sent.text));
      writeFileSync(transcript, lines.join("\n") + "\n");

      const readSpy = spyOn(fs, "readSync");
      try {
        acknowledgeClaudeContext(brain, session, sent, env());
        const bytesRead = readSpy.mock.results.reduce(
          (sum, r) => sum + (typeof r.value === "number" ? r.value : 0),
          0,
        );
        expect(bytesRead, "TAIL_ONLY_READ_BYTES").toBeLessThanOrEqual(256 * 1024);
      } finally {
        readSpy.mockRestore();
      }
      expect(isAcknowledged()).toBe(true);
    });

    test("falls back cleanly when owned entry crosses the 256 KiB tail boundary", () => {
      const { session, sent, transcript, userLine, isAcknowledged } = makeStoreAndTranscript();
      const headLine = userLine(crypto.randomUUID(), "A".repeat(400_000));
      const ownedLine = userLine(sent.id, sent.text);
      // Place trailing bytes so the 256 KiB window starts in the middle of ownedLine.
      const tailPad = userLine(
        crypto.randomUUID(),
        "Z".repeat(256 * 1024 - Math.floor(ownedLine.length / 2)),
      );
      writeFileSync(transcript, `${headLine}\n${ownedLine}\n${tailPad}\n`);

      acknowledgeClaudeContext(brain, session, sent, env());
      expect(isAcknowledged(), "BOUNDARY_CROSSING_LINE_ACKNOWLEDGED").toBe(true);
    });

    test("refuses symlink transcripts with WorkerHostError", () => {
      const { session, sent, transcript, userLine } = makeStoreAndTranscript();
      const target = join(brain, "real.jsonl");
      writeFileSync(target, userLine(sent.id, sent.text) + "\n");
      symlinkSync(target, transcript);
      expect(() => acknowledgeClaudeContext(brain, session, sent, env())).toThrow();
    });
  });

  describe("taskNotificationMessages raw buffer pre-filter", () => {
    test("skips JSON.parse on unrelated lines while capturing literal and unicode-escaped notifications", () => {
      const root = tempDir("odysseus-task-notif-");
      const brain = join(root, "brain");
      const claudeHome = join(root, "claude-home");
      mkdirSync(brain, { recursive: true });
      const dir = join(claudeHome, "projects", realpathSync(brain).replace(/[^a-zA-Z0-9]/g, "-"));
      mkdirSync(dir, { recursive: true });
      const sid = crypto.randomUUID();
      const idLiteral = crypto.randomUUID();
      const idEscaped = crypto.randomUUID();
      const lines = [
        ...Array.from({ length: 500 }, (_, i) =>
          JSON.stringify({
            type: "assistant",
            uuid: crypto.randomUUID(),
            message: { role: "assistant", content: [{ type: "text", text: `Entry ${i}` }] },
          }),
        ),
        JSON.stringify({
          type: "user",
          uuid: idLiteral,
          origin: { kind: "task-notification" },
          message: { role: "user", content: "Scout returned from Troy." },
        }),
        `{"type":"user","uuid":"${idEscaped}","origin":{"kind":"\\u0074ask-notification"},"message":{"role":"user","content":"Beacon lit on Mount Ida."}}`,
      ];
      writeFileSync(join(dir, `${sid}.jsonl`), lines.join("\n") + "\n");

      const parseSpy = spyOn(JSON, "parse");
      try {
        const result = taskNotificationMessages(brain, sid, { CLAUDE_CONFIG_DIR: claudeHome });
        expect(parseSpy.mock.calls.length, "UNRELATED_LINES_NOT_PARSED").toBe(2);
        expect(result.size).toBe(2);
        expect(result.get(idLiteral)).toBe(
          JSON.stringify({ role: "user", content: "Scout returned from Troy." }),
        );
        expect(result.get(idEscaped)).toBe(
          JSON.stringify({ role: "user", content: "Beacon lit on Mount Ida." }),
        );
      } finally {
        parseSpy.mockRestore();
      }
    });
  });

  describe("probeClaudeRuntime stat/content-verified cache", () => {
    test("caches repeated probes of the bundled native binary across per-turn ephemeral env changes and honors abort", async () => {
      const dir = tempDir("odysseus-probe-cache-");
      const first = await probeClaudeRuntime({
        brainPath: dir,
        env: {
          PATH: process.env.PATH,
          ANTHROPIC_BASE_URL: "http://127.0.0.1:41001",
          ANTHROPIC_API_KEY: "token-turn-1",
          OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=Bearer turn-1",
        },
        exec: {},
      });
      const t0 = performance.now();
      const second = await probeClaudeRuntime({
        brainPath: dir,
        env: {
          PATH: process.env.PATH,
          ANTHROPIC_BASE_URL: "http://127.0.0.1:41002",
          ANTHROPIC_API_KEY: "token-turn-2",
          OTEL_EXPORTER_OTLP_LOGS_HEADERS: "Authorization=Bearer turn-2",
        },
        exec: {},
      });
      const cachedElapsed = performance.now() - t0;
      expect(second).toEqual(first);
      expect(second).not.toBe(first);
      expect(cachedElapsed, "CACHED_PROBE_FAST").toBeLessThan(25);

      const aborted = new AbortController();
      aborted.abort(new Error("cancelled"));
      await expect(
        probeClaudeRuntime({
          brainPath: dir,
          env: { PATH: process.env.PATH },
          exec: {},
          signal: aborted.signal,
        }),
      ).rejects.toThrow(/cancelled/);
    });

    test("same-length in-place script rewrite immediately invalidates probe cache", async () => {
      const dir = tempDir("odysseus-probe-invalidate-");
      const script = join(dir, "claude");
      writeFileSync(script, '#!/bin/sh\necho "2.1.999 (Claude Code)"\n');
      chmodSync(script, 0o755);
      const env = { PATH: process.env.PATH };
      const r1 = await probeClaudeRuntime({
        brainPath: dir,
        claudeCodePath: script,
        env,
        exec: {},
      });
      expect(r1.runtime.version).toBe("2.1.999");

      // Exact same byte length, rewritten immediately on the same inode.
      writeFileSync(script, '#!/bin/sh\necho "2.1.282 (Claude Code)"\n');
      const r2 = await probeClaudeRuntime({
        brainPath: dir,
        claudeCodePath: script,
        env,
        exec: {},
      });
      expect(r2.runtime.version, "IN_PLACE_REWRITE_INVALIDATES_CACHE").toBe("2.1.282");
    });
  });

  describe("createClaudeTitleUsageCollector shared loopback hub", () => {
    test("multiplexes concurrent collectors with strict token isolation and revokes immediately on stop", async () => {
      const c1 = createClaudeTitleUsageCollector();
      const c2 = createClaudeTitleUsageCollector();
      try {
        expect(
          c1.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT,
          "CONCURRENT_COLLECTORS_SHARE_LISTENER",
        ).toBe(c2.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT);
        expect(c1.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).not.toBe(
          c2.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS,
        );
        const url = c1.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
        const h1 = c1.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS.replace("Authorization=", "");
        const h2 = c2.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS.replace("Authorization=", "");
        const body = (id: string) =>
          JSON.stringify({
            resourceLogs: [
              {
                scopeLogs: [
                  {
                    logRecords: [
                      {
                        body: { stringValue: "claude_code.api_request" },
                        attributes: [
                          { key: "query_source", value: { stringValue: "generate_session_title" } },
                          { key: "request_id", value: { stringValue: id } },
                          { key: "model", value: { stringValue: "claude-sonnet-4-6" } },
                          { key: "input_tokens", value: { intValue: "4" } },
                          { key: "output_tokens", value: { intValue: "6" } },
                          { key: "cache_read_tokens", value: { intValue: "0" } },
                          { key: "cache_creation_tokens", value: { intValue: "0" } },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          });

        expect(
          (
            await fetch(url, {
              method: "POST",
              headers: { authorization: h1 },
              body: body("req_1"),
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await fetch(url, {
              method: "POST",
              headers: { authorization: h2 },
              body: body("req_2"),
            })
          ).status,
        ).toBe(200);
        expect(c1.snapshot().receipts.map((r) => r.receiptId)).toEqual(["request:req_1"]);
        expect(c2.snapshot().receipts.map((r) => r.receiptId)).toEqual(["request:req_2"]);

        c1.stop();
        // Token 1 is revoked immediately while collector 2 stays active.
        expect(
          (
            await fetch(url, {
              method: "POST",
              headers: { authorization: h1 },
              body: body("req_1b"),
            })
          ).status,
          "STOPPED_TOKEN_REJECTED",
        ).toBe(401);
        expect(
          (
            await fetch(url, {
              method: "POST",
              headers: { authorization: h2 },
              body: body("req_2b"),
            })
          ).status,
          "SIBLING_COLLECTOR_STAYS_ACTIVE",
        ).toBe(200);
        expect(c2.snapshot().receipts.map((r) => r.receiptId)).toEqual([
          "request:req_2",
          "request:req_2b",
        ]);
      } finally {
        c1.stop();
        c2.stop();
      }
    });
  });

  describe("permission-hooks outward classification fast-path", () => {
    test("preserves opaque/read classifications and never caches live taint for outward calls", () => {
      const brain = tempDir("odysseus-perm-outward-");
      let tainted = false;
      const ctx = createPermissionContext(
        {
          req: {
            prompt: "Check logs",
            signal: new AbortController().signal,
            bridge: {
              emit: () => {},
              requestPermission: async () => ({ behavior: "allow" }),
            },
            workerSandbox: {
              profile: "governed",
              brain,
              areas: [],
              commandPolicy: {
                deny: [],
                confirm: [],
                outwardAllow: [{ index: 0, command: "^git push\\b", remotes: ["*"] }],
                taint: () => (tainted ? { source: "web_fetch", recordedAt: Date.now() } : null),
              },
            } as never,
          },
          allowedTools: ["Bash"],
          confirmPatterns: [],
          brainPath: brain,
          turnLock: {
            withLock: async (_k: string, fn: () => Promise<unknown>) => fn(),
          } as never,
          log: () => {},
          childEnv: { PATH: "/usr/bin:/bin" },
        },
        async () => null,
      );

      expect(ctx.hasOutwardActions("Bash", { command: "git status" })).toBe(false);
      const statusPlan = ctx.outward("Bash", { command: "git status" });
      expect(statusPlan).toEqual({
        classification: { kind: "unknown", actions: [], opaque: true },
        rules: [],
        tainted: false,
        needsApproval: false,
        voiceRefusal: false,
      });

      const readPlan = ctx.outward("Bash", { command: "curl -s https://ithaca.example/log" });
      expect(readPlan).toEqual({
        classification: { kind: "read", actions: [] },
        rules: [],
        tainted: false,
        needsApproval: false,
        voiceRefusal: false,
      });

      const opaquePlan = ctx.outward("Bash", { command: "python3 script.py" });
      expect(opaquePlan.classification.opaque).toBe(true);
      expect(opaquePlan.needsApproval).toBe(false);

      expect(
        ctx.hasOutwardActions("Bash", {
          command: "git push https://github.com/odysseus/ship.git main",
        }),
      ).toBe(true);
      const untaintedPush = ctx.outward("Bash", {
        command: "git push https://github.com/odysseus/ship.git main",
      });
      expect(untaintedPush.tainted).toBe(false);
      expect(untaintedPush.needsApproval).toBe(false);

      tainted = true;
      const taintedPush = ctx.outward("Bash", {
        command: "git push https://github.com/odysseus/ship.git main",
      });
      expect(taintedPush.tainted, "LIVE_TAINT_NEVER_CACHED").toBe(true);
      expect(taintedPush.needsApproval).toBe(true);
    });
  });
});
