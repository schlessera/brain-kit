import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyedLock, type StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { createPiBackend } from "../src/backend.js";
import { expectNoRunningTurn, scriptedWorkers, workerTools } from "./helpers/scripted-worker.js";

const worker = scriptedWorkers();

for (const yieldAfterMs of [undefined, 7_000]) {
  test(`Pi shared worker lock checkpoints at ${yieldAfterMs ?? 20_000} ms, drains the cancelled writer before admitting interactive work`, async () => {
    const root = mkdtempSync(join(tmpdir(), "brain-pi-yield-"));
    const path = "harbor.md",
      target = join(root, path);
    const callbacks = new Map<number, { at: number; fn: () => void }>();
    let time = 0,
      sequence = 0;
    const lock = createKeyedLock({
      now: () => time,
      setTimeout: (fn, ms) => {
        const id = ++sequence;
        callbacks.set(id, { at: time + ms, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id) => {
        callbacks.delete(id as unknown as number);
      },
    });
    const held = Promise.withResolvers<void>(),
      queued = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>(),
      drain = Promise.withResolvers<void>();
    const acquire = lock.acquire.bind(lock);
    lock.acquire = (key, options) => {
      const waiting = lock.locked;
      const grant = acquire(key, options);
      if (waiting) queued.resolve();
      return grant;
    };
    const events: string[] = [],
      results: ServerMessage[] = [];
    const prompted: string[] = [],
      autonomousIds: string[] = [],
      disposed: string[] = [];
    let writer: Promise<void> | undefined, foregroundId: string | undefined;
    const autonomousInput = { path, content: "Odysseus 1" };
    const backend = createPiBackend(
      worker(root, {
        async prompt(turn) {
          prompted.push(turn.init.sessionId);
          const autonomous = Boolean(turn.init.env.autonomous);
          if (autonomous) autonomousIds.push(turn.init.sessionId);
          else foregroundId = turn.init.sessionId;
          const first = autonomous && !writer;
          const aborted = Promise.withResolvers<void>(),
            refused = Promise.withResolvers<void>();
          if (first)
            turn.signal.addEventListener(
              "abort",
              () => {
                events.push("abort");
                aborted.resolve();
              },
              { once: true },
            );
          const { tools, admit } = workerTools({
            ...turn,
            async request(method, name, id, input) {
              if (method === "fileObservation") events.push(String(input.phase));
              if (method === "lock")
                events.push(autonomous ? "background lock" : "foreground lock");
              if (method !== "unlock" || !first) return turn.request(method, name, id, input);
              // The file has been written. Pause its final RPC while the interactive worker queues.
              held.resolve();
              await aborted.promise;
              try {
                return await turn.request(method, name, id, input);
              } finally {
                // The SDK may finish its prompt before the tool unwinds. Keep the
                // worker alive until the cancelled call actually leaves withKey.
                refused.resolve();
                await drain.promise;
              }
            },
          });
          const input = autonomous ? autonomousInput : { path, content: "Odysseus 2" };
          const decision = await admit({ toolName: "write_file", toolCallId: "call", input });
          if (decision?.block) {
            events.push(decision.reason!);
            return;
          }
          const tool = tools.find((t) => t.name === "write_file")!;
          const work = tool.execute("call", input, turn.signal, undefined, {} as never);
          if (first) {
            writer = work.then(
              () => {
                events.push("unexpected unlock");
              },
              (error) => {
                events.push(error.message);
              },
            );
            await Promise.race([writer, refused.promise]);
          } else {
            await work;
            events.push(autonomous ? "recovered" : "interactive");
          }
        },
        stop() {
          stopped.resolve();
          return writer;
        },
        onDispose(id) {
          disposed.push(id);
        },
      }),
    );
    const hostAbort = new AbortController();
    const request: StartTurnRequest = {
      prompt: "Odysseus",
      signal: hostAbort.signal,
      workerLock: lock,
      workerSandbox: {
        profile: "governed",
        brain: root,
        restricted: false,
        areas: [],
        scratchAliasesRemoved: [],
      },
      bridge: {
        emit: (frame) => {
          if (frame.type === "result") results.push(frame);
        },
        checkpointPermission() {},
        requestPermission: async () => ({ behavior: "deny", message: "No grant surface" }),
      },
    };
    const background: StartTurnRequest = {
      ...request,
      enforceAllowedTools: true,
      noGrantSurface: true,
      autonomous: {
        origin: "autonomous",
        persistence: "none",
        allowedTools: ["write_file"],
        systemPromptAppend: "",
        yieldAfterMs,
        onYield: (key) => {
          events.push("checkpoint " + key);
        },
      },
    };
    const autonomous = backend.startTurn(background);
    let foreground: Promise<void> | undefined;
    try {
      await Promise.race([held.promise, autonomous]);
      expect(events).toEqual(["background lock"]);
      expect(readFileSync(target, "utf8")).toBe("Odysseus 1");
      foreground = backend.startTurn(request);
      await Promise.race([queued.promise, foreground]);
      const threshold = yieldAfterMs ?? 20_000;
      expect(
        [...callbacks.values()].map((timer) => timer.at).sort((a, b) => a - b),
        "HOST_SHARED_LOCK_YIELD_AND_TIMEOUT",
      ).toEqual([threshold, 30_000]);
      time = threshold;
      for (const [id, timer] of callbacks)
        if (timer.at <= time) {
          callbacks.delete(id);
          timer.fn();
        }
      await Promise.race([stopped.promise, autonomous, foreground]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(events).toEqual([
        "background lock",
        "foreground lock",
        "checkpoint path:" + target,
        "abort",
      ]);
      expect(results).toEqual([]);
      expect(disposed, "ACTIVE_WRITER_STILL_OWNS_SESSION").toEqual([]);
      expect(lock.heldKeys).toEqual(["path:" + target]);
      expect(readFileSync(target, "utf8")).toBe("Odysseus 1");
      drain.resolve();
      await Promise.all([autonomous, foreground]);
      expect(events.slice(4)).toEqual([
        "Pi worker RPC refused: turn is inactive, cancelled or revoked.",
        "write_check",
        "write_end",
        "interactive",
      ]);
      expect(results).toHaveLength(2);
      expect(disposed.toSorted(), "BOTH_WORKER_SESSIONS_DISPOSED").toEqual(prompted.toSorted());
      expect(autonomousIds).toHaveLength(1);
      expect(results).toContainEqual(
        expect.objectContaining({ sessionId: autonomousIds[0], outcome: "cancelled" }),
      );
      expect(results).toContainEqual(
        expect.objectContaining({ sessionId: foregroundId, outcome: "success" }),
      );
      expect(lock.locked).toBe(false);
      expect(callbacks.size).toBe(0);
      expect(readFileSync(target, "utf8")).toBe("Odysseus 2");
      await expectNoRunningTurn(backend, foregroundId!, "FOREGROUND_SESSION_NOT_RETAINED");
      await expectNoRunningTurn(backend, autonomousIds[0]!, "YIELDED_SESSION_NOT_RETAINED");
      await backend.startTurn({
        ...background,
        autonomous: {
          ...background.autonomous!,
          completedToolCalls: [{ toolName: "write_file", input: autonomousInput }],
        },
      });
      expect(events.at(-1)).toContain("already completed before yielding");
      expect(readFileSync(target, "utf8")).toBe("Odysseus 2");
      expect(autonomousIds).toHaveLength(2);
      await expectNoRunningTurn(backend, autonomousIds[1]!, "SKIPPED_REPLAY_SESSION_NOT_RETAINED");
      await backend.startTurn({
        ...background,
        autonomous: { ...background.autonomous!, completedToolCalls: [] },
      });
      expect(events.slice(-2)).toEqual(["background lock", "recovered"]);
      expect(disposed.toSorted(), "REPLAY_SESSIONS_DISPOSED").toEqual(prompted.toSorted());
      expect(readFileSync(target, "utf8")).toBe("Odysseus 1");
      expect(autonomousIds).toHaveLength(3);
      expect(new Set(prompted).size).toBe(4);
      await expectNoRunningTurn(backend, autonomousIds[2]!, "RECOVERED_SESSION_NOT_RETAINED");
    } finally {
      drain.resolve();
      hostAbort.abort();
      await Promise.allSettled([autonomous, foreground]);
      rmSync(root, { recursive: true, force: true });
    }
  });
}
