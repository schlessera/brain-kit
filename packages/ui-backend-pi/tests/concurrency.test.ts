/**
 * Parallel-session + native-followUp behaviour for the pi backend (no LLM).
 *
 * These drive createPiBackend through controllable worker pipes, exercising the rev-2 startTurn contract:
 *   (a) two sessions stream concurrently, frames demux by sessionId
 *   (b) a second turn on a RUNNING session rejects BackendBusyError, and the
 *       session is usable again once that turn drains
 *   (c) followUp() injects into the running turn (streamingBehavior "followUp")
 *       and rejects BackendRequestError when the session isn't running
 *   (d) the shared WriteLock serializes mutating tool executions; reads bypass it
 *   (e) each session's curated tools see THEIR OWN turn bridge (per-session bind)
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

import { until } from "../../../tests/helpers/until";
import {
  expectNoRunningTurn,
  scriptedWorkers,
  textDelta,
  workerTools,
  type WorkerScript,
} from "./helpers/scripted-worker.js";
import {
  BackendBusyError,
  BackendRequestError,
  createKeyedLock,
  type BackendBridge,
} from "@schlessera/brain-ui-sdk/server";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { GIT_LOCK_KEY } from "@schlessera/brain-ui-sdk/internal";

import { createPiBackend } from "../src/backend";
import { createBrainAccess } from "../src/brain-access";
import { createBrainTools, toolLockFromKeyed } from "../src/tools";
import { createTurnContext } from "../src/turn-context";
import { makeEmptyBrain, resultText } from "./helpers";
import { makeMockBridge } from "./mock-bridge";

const worker = scriptedWorkers();

const CTX = {} as never;
const settle = () => new Promise((r) => setTimeout(r, 15));
/** A bridge whose frames land in a shared array (so tests demux by sessionId). */
function sharedBridge(frames: ServerMessage[]): BackendBridge {
  return {
    emit: (m) => frames.push(m),
    requestPermission: async () => ({ behavior: "allow" }),
  };
}

describe("pi backend — parallel sessions", () => {
  test("(a) two sessions stream concurrently; frames demux by sessionId", async () => {
    const brain = makeEmptyBrain();
    const frames: ServerMessage[] = [];
    const streams = new Map<string, Parameters<NonNullable<WorkerScript["prompt"]>>[0]>();
    const finish = Promise.withResolvers<void>();
    const backend = createPiBackend(
      worker(brain.root, {
        async prompt(turn) {
          streams.set(turn.text[0]!, turn);
          await finish.promise;
        },
      }),
    );
    const turns = ["a", "b"].map((prompt) =>
      backend.startTurn({
        prompt,
        signal: new AbortController().signal,
        bridge: sharedBridge(frames),
      }),
    );
    try {
      await until(() => streams.size === 2);
      const a = streams.get("a")!,
        b = streams.get("b")!;
      expect(a.init.sessionId).not.toBe(b.init.sessionId);
      for (const [turn, text] of [
        [a, "a1"],
        [b, "b1"],
        [a, "a2"],
        [b, "b2"],
      ] as const) {
        turn.event(textDelta(text));
        await until(() =>
          frames.some((frame) => frame.type === "text_delta" && frame.text === text),
        );
      }
      finish.resolve();
      await Promise.all(turns);
      const ids = [a.init.sessionId, b.init.sessionId];
      expect(
        frames.filter((f) => f.type === "text_delta").map((f) => [f.sessionId, f.text]),
      ).toEqual([
        [ids[0], "a1"],
        [ids[1], "b1"],
        [ids[0], "a2"],
        [ids[1], "b2"],
      ]);
      for (const type of ["session_info", "result"] as const)
        expect(frames.flatMap((f) => (f.type === type ? [f.sessionId] : [])).sort()).toEqual(
          [...ids].sort(),
        );
    } finally {
      finish.resolve();
      await Promise.allSettled(turns);
      brain.cleanup();
    }
  });

  test("(b, c) a running session rejects a rival, queues follow-up and reopens after disposal", async () => {
    const brain = makeEmptyBrain();
    const controller = new AbortController();
    const followUps: unknown[] = [];
    const started = Promise.withResolvers<string>();
    const opened: boolean[] = [];
    const cleanup: string[] = [];
    const backend = createPiBackend(
      worker(brain.root, {
        async prompt({ init, signal, snapshot }) {
          opened.push(init.resume);
          snapshot();
          started.resolve(init.sessionId);
          if (!init.resume)
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
        },
        followUp(text, opts) {
          followUps.push([text, opts?.streamingBehavior]);
        },
        stop() {
          cleanup.push("stop");
        },
        onDispose(id, resume) {
          cleanup.push(`dispose ${resume ? "resume" : "new"} ${id}`);
        },
      }),
    );
    const first = makeMockBridge();
    const active = backend.startTurn({
      prompt: "start",
      signal: controller.signal,
      bridge: first.bridge,
    });
    try {
      const sessionId = await started.promise;
      expect(first.emitted.find((f) => f.type === "session_info")?.sessionId).toBe(sessionId);
      const next = makeMockBridge();
      const request = {
        sessionId,
        prompt: "resume",
        signal: new AbortController().signal,
        bridge: next.bridge,
      };
      await expect(backend.startTurn(request)).rejects.toBeInstanceOf(BackendBusyError);
      expect(next.emitted).toHaveLength(0);
      await backend.followUp!({ sessionId, prompt: "more please" });
      await expect(backend.followUp!({ sessionId: "nope", prompt: "x" })).rejects.toBeInstanceOf(
        BackendRequestError,
      );
      expect(followUps).toEqual([["more please", "followUp"]]);
      expect(cleanup).toEqual([]);
      controller.abort();
      await active;
      expect(first.emitted.filter((f) => f.type === "result")).toEqual([
        expect.objectContaining({ sessionId, outcome: "cancelled" }),
      ]);
      expect(cleanup, "CANCELLED_TURN_DISPOSES_SESSION_AFTER_STOP").toEqual([
        "stop",
        `dispose new ${sessionId}`,
      ]);
      await expectNoRunningTurn(backend, sessionId, "CANCELLED_SESSION_NOT_RETAINED");
      await backend.startTurn(request);
      expect(next.emitted.filter((f) => f.type === "result")).toEqual([
        expect.objectContaining({ sessionId, outcome: "success" }),
      ]);
      expect(opened).toEqual([false, true]);
      expect(cleanup, "RESUMED_TURN_DISPOSES_ITS_OWN_SESSION_AFTER_STOP").toEqual([
        "stop",
        `dispose new ${sessionId}`,
        "stop",
        `dispose resume ${sessionId}`,
      ]);
      await expectNoRunningTurn(backend, sessionId, "RESUMED_SESSION_NOT_RETAINED");
    } finally {
      controller.abort();
      await active;
      brain.cleanup();
    }
  });
});

describe("pi backend — shared working-tree safety", () => {
  test("(d) keyed lock: same-path writes serialize; different paths, reads and plain bash run free", async () => {
    const brain = makeEmptyBrain();
    try {
      writeFileSync(join(brain.root, "seed.md"), "hello read", "utf-8");
      const keyed = createKeyedLock();
      const lock = toolLockFromKeyed(keyed);
      const access = createBrainAccess(brain.root);

      const turnA = createTurnContext();
      turnA.bridge = makeMockBridge().bridge; // allow
      const toolsA = Object.fromEntries(
        createBrainTools({ brain: access, turn: turnA, lock, directWrites: true }).map((t) => [
          t.name,
          t,
        ]),
      );
      const turnB = createTurnContext();
      turnB.bridge = makeMockBridge().bridge; // allow
      const toolsB = Object.fromEntries(
        createBrainTools({ brain: access, turn: turnB, lock, directWrites: true }).map((t) => [
          t.name,
          t,
        ]),
      );

      // Hold the CONTESTED file's key so writes targeting it park.
      const release = await keyed.acquire(`path:${join(brain.root, "same.md")}`);

      const aWrite = toolsA.write_file.execute(
        "a",
        { path: "same.md", content: "A" },
        undefined,
        undefined,
        CTX,
      );
      await settle();
      // Blocked on the held key — the file does not exist yet.
      expect(existsSync(join(brain.root, "same.md"))).toBe(false);

      // A write to a DIFFERENT path completes while the key is held.
      await toolsB.write_file.execute(
        "b",
        { path: "other.md", content: "B" },
        undefined,
        undefined,
        CTX,
      );
      expect(readFileSync(join(brain.root, "other.md"), "utf-8")).toBe("B");

      // A read tool completes (reads never take a lock).
      const readRes = await toolsB.read_file.execute(
        "r",
        { path: "seed.md" },
        undefined,
        undefined,
        CTX,
      );
      expect(resultText(readRes)).toContain("hello read");

      // A non-git bash command completes (no contention class → no lock).
      const bashRes = await toolsB.bash.execute(
        "sh",
        { command: "echo parallel-ok" },
        undefined,
        undefined,
        CTX,
      );
      expect(resultText(bashRes)).toContain("parallel-ok");

      // Release; the parked same-path write drains.
      release();
      await aWrite;
      expect(readFileSync(join(brain.root, "same.md"), "utf-8")).toBe("A");
    } finally {
      brain.cleanup();
    }
  });

  test("(d2) git-mutating bash serializes on the repo-git key", async () => {
    const brain = makeEmptyBrain();
    try {
      const keyed = createKeyedLock();
      const lock = toolLockFromKeyed(keyed);
      const access = createBrainAccess(brain.root);
      const turn = createTurnContext();
      turn.bridge = makeMockBridge().bridge;
      const tools = Object.fromEntries(
        createBrainTools({ brain: access, turn, lock }).map((t) => [t.name, t]),
      );

      const release = await keyed.acquire(GIT_LOCK_KEY);
      const gitCall = tools.bash.execute(
        "g",
        { command: "git add -A; touch git-ran" },
        undefined,
        undefined,
        CTX,
      );
      await settle();
      // Parked on the repo-git key: nothing has run.
      expect(existsSync(join(brain.root, "git-ran"))).toBe(false);

      // A non-git command is unaffected.
      const echo = await tools.bash.execute(
        "e",
        { command: "echo free" },
        undefined,
        undefined,
        CTX,
      );
      expect(resultText(echo)).toContain("free");

      release();
      await gitCall;
      expect(existsSync(join(brain.root, "git-ran"))).toBe(true);
    } finally {
      brain.cleanup();
    }
  });

  test("(e) each session's tools see their own turn bridge", async () => {
    const brain = makeEmptyBrain();
    try {
      // Barrier: both sessions must be mid-prompt (both bridges bound) before
      // either runs its tool, so a shared context would misroute deterministically.
      let arrived = 0;
      let releaseBoth!: () => void;
      const bothStarted = new Promise<void>((r) => (releaseBoth = r));

      const specs = [
        { id: "A", path: "a.md", content: "AAA" },
        { id: "B", path: "b.md", content: "BBB" },
      ];

      const answers = new Map<string, unknown>();
      const receipts = new Map<string, unknown>();
      const submitted = new Map<string, unknown>();
      const backend = createPiBackend(
        worker(brain.root, {
          async prompt(turn) {
            const spec = specs.find((s) => s.id.toLowerCase() === turn.text[0])!;
            if (++arrived === 2) releaseBoth();
            await bothStarted;
            const { execute } = workerTools(turn);
            const input = {
              questions: [
                {
                  question: "Write " + spec.path + "?",
                  header: "Write",
                  options: [
                    { label: "Yes", description: "proceed" },
                    { label: "No", description: "stop" },
                  ],
                  multiSelect: false,
                },
              ],
            };
            const ask = await execute("ask_user", spec.id, input);
            answers.set(spec.id, JSON.parse(resultText(ask)));
            const write = await execute("write_file", "write-" + spec.id, {
              path: spec.path,
              content: spec.content,
            });
            receipts.set(spec.id, JSON.parse(resultText(write)));
          },
        }),
      );
      function bridge(path: string) {
        const mock = makeMockBridge({ askUser: { answers: { Write: "Yes" } } });
        mock.bridge.applyBrain = async (input, callId) => {
          submitted.set(path, { input, callId });
          if (input.operation !== "write" || input.path !== path)
            throw new Error("Write on wrong bridge");
          writeFileSync(join(brain.root, path), input.content);
          return { ok: true, message: "saved", changes: [] };
        };
        return mock;
      }
      const bridgeA = bridge("a.md"),
        bridgeB = bridge("b.md");
      await Promise.all([
        backend.startTurn({
          prompt: "a",
          signal: new AbortController().signal,
          bridge: bridgeA.bridge,
        }),
        backend.startTurn({
          prompt: "b",
          signal: new AbortController().signal,
          bridge: bridgeB.bridge,
        }),
      ]);

      for (const { id, path, content } of specs) {
        expect(answers.get(id), "WORKER_QUESTION_RESULT").toMatchObject({
          answers: { Write: "Yes" },
        });
        expect(submitted.get(path), "WORKER_ROUTED_WRITE").toEqual({
          input: { operation: "write", path, content, expectedBaseHash: null },
          callId: "write-" + id,
        });
        expect(receipts.get(id), "WORKER_WRITE_RESULT").toEqual({
          ok: true,
          message: "saved",
          changes: [],
        });
      }
      // Each turn's ask_user surfaced on its OWN bridge only.
      expect(bridgeA.askUserCalls).toHaveLength(1);
      expect(bridgeA.askUserCalls[0].requestId).toBe("A");
      expect(bridgeB.askUserCalls).toHaveLength(1);
      expect(bridgeB.askUserCalls[0].requestId).toBe("B");
      expect(readFileSync(join(brain.root, "a.md"), "utf-8")).toBe("AAA");
      expect(readFileSync(join(brain.root, "b.md"), "utf-8")).toBe("BBB");
    } finally {
      brain.cleanup();
    }
  });
});
