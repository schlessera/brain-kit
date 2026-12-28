import { createSessionPool } from "../src/session-pool.js";
import { createSessionRuntime } from "../src/session-runtime.js";
import { createPiTurnRunner } from "../src/turn-runner.js";
import { savePiSession } from "../src/session-storage";
import { scriptedWorkers } from "./helpers/scripted-worker.js";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { createPiBackend } from "../src/backend.js";

const worker = scriptedWorkers();

const sessionId = "11111111-1111-4111-8111-111111111111";

function saveSession(sessionDir: string, brain: string) {
  savePiSession(sessionDir, sessionId, [
    {
      type: "session",
      version: 3,
      id: sessionId,
      cwd: brain,
      timestamp: "2026-07-12T00:00:00.000Z",
    },
  ]);
}

for (const existingIdentity of [false, true]) {
  test(`native acquisition cancellation preserves the terminal contract (${existingIdentity ? "resume" : "new"})`, async () => {
    const brain = mkdtempSync("/tmp/odysseus-pi-acquisition-");
    const launching = Promise.withResolvers<void>(),
      released = Promise.withResolvers<void>();
    const controller = new AbortController(),
      frames: ServerMessage[] = [];
    let disposed = 0,
      prompted = 0;
    const options = worker(brain, {
      async launch() {
        launching.resolve();
        await released.promise;
      },
      prompt() {
        prompted++;
      },
      stop() {
        disposed++;
      },
    });
    if (existingIdentity) saveSession(options.sessionDir, brain);
    const backend = createPiBackend(options);
    try {
      const turn = backend.startTurn({
        prompt: "Return to Ithaca",
        signal: controller.signal,
        ...(existingIdentity ? { sessionId: sessionId } : {}),
        bridge: {
          emit: (frame) => {
            frames.push(frame);
          },
          requestPermission: async () => ({ behavior: "deny", message: "Odysseus fixture" }),
        },
      });
      await launching.promise;
      controller.abort();
      released.resolve();
      await expect(turn, "CANCELLED_ACQUISITION_SETTLES_NORMALLY").resolves.toBeUndefined();
      expect(prompted, "CANCELLED_ACQUISITION_NEVER_PROMPTS").toBe(0);
      expect(disposed, "CANCELLED_ACQUISITION_STOPS_LAUNCHING_WORKER").toBe(1);
      expect(frames, "CANCELLED_ACQUISITION_HAS_ONE_TERMINAL").toHaveLength(1);
      expect(frames[0]).toMatchObject(
        existingIdentity
          ? { type: "result", sessionId: sessionId, outcome: "cancelled", isError: false }
          : { type: "error", code: "agent_error" },
      );
    } finally {
      released.resolve();
      rmSync(brain, { recursive: true, force: true });
    }
  });

  test(`cancellation after worker acquisition releases the session before the terminal (${existingIdentity ? "resume" : "new"})`, async () => {
    const brain = mkdtempSync("/tmp/odysseus-pi-acquisition-");
    const controller = new AbortController();
    const events: string[] = [];
    const frames: ServerMessage[] = [];
    const options = worker(brain, {
      ready(init) {
        events.push(init.resume ? "resume" : "new");
      },
      prompt() {
        events.push("prompt");
      },
      stop() {
        events.push("stop");
      },
    });
    try {
      if (existingIdentity) saveSession(options.sessionDir, brain);
      const runtime = createSessionRuntime({ backend: options, sessionDir: options.sessionDir });
      // Cross the real ready handshake and remove the initialization listener
      // before cancelling, while the pool is still waiting for its entry.
      async function cancelOnReturn(acquisition: ReturnType<typeof runtime.newSession>) {
        const entry = await acquisition;
        const { session } = entry;
        const abort = session.abort.bind(session);
        const dispose = session.dispose.bind(session);
        session.abort = async () => {
          await abort();
          events.push("released");
        };
        session.dispose = () => {
          dispose();
          events.push("disposed");
        };
        controller.abort();
        return entry;
      }
      const pool = createSessionPool({
        newSession: (...args) => cancelOnReturn(runtime.newSession(...args)),
        openSession: (...args) => cancelOnReturn(runtime.openSession(...args)),
      });
      const startTurn = createPiTurnRunner(pool, options);
      await startTurn({
        prompt: "Return to Ithaca",
        signal: controller.signal,
        ...(existingIdentity ? { sessionId } : {}),
        bridge: {
          emit(frame) {
            events.push(frame.type);
            frames.push(frame);
          },
          requestPermission: async () => ({ behavior: "deny", message: "Odysseus fixture" }),
        },
      });
      expect(events, "CANCELLED_ACQUISITION_NEVER_PROMPTS").not.toContain("prompt");
      expect(events, "CANCELLED_ACQUISITION_RELEASES_LATE_SESSION").toEqual([
        existingIdentity ? "resume" : "new",
        "stop",
        "released",
        "disposed",
        existingIdentity ? "result" : "error",
      ]);
      expect(pool.sessions.size).toBe(0);
      expect(frames).toEqual([
        existingIdentity
          ? {
              type: "result",
              sessionId,
              outcome: "cancelled",
              isError: false,
              numTurns: 0,
              durationMs: expect.any(Number),
            }
          : {
              type: "error",
              code: "agent_error",
              message: "The turn was cancelled before a session was acquired.",
            },
      ]);
    } finally {
      rmSync(brain, { recursive: true, force: true });
    }
  });
}

test("cancellation does not hide an unrelated acquisition failure", async () => {
  const brain = mkdtempSync("/tmp/odysseus-pi-acquisition-");
  const controller = new AbortController(),
    frames: ServerMessage[] = [];
  const failure = new Error("Odysseus runtime preparation failed");
  const factory = async () => {
    controller.abort();
    throw failure;
  };
  try {
    const backend = createPiBackend(worker(brain, { launch: factory }));
    await expect(
      backend.startTurn({
        prompt: "Return to Ithaca",
        signal: controller.signal,
        bridge: {
          emit: (frame) => {
            frames.push(frame);
          },
          requestPermission: async () => ({ behavior: "deny", message: "Odysseus fixture" }),
        },
      }),
    ).rejects.toBe(failure);
    expect(frames).toEqual([]);
  } finally {
    rmSync(brain, { recursive: true, force: true });
  }
});
