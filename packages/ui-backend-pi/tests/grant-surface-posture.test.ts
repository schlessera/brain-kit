import { scriptedWorkers } from "./helpers/scripted-worker.js";
/**
 * A turn that declares `noGrantSurface` without `enforceAllowedTools` is
 * refused (#173).
 *
 * pi has none of the runtime shortcuts that make the unpaired declaration
 * unreachable on the Claude backend — every tool call passes its tool_call
 * gate — so here the pairing is not what makes the refusal happen. It is
 * refused anyway, with the same error, so one rule describes the declaration
 * whichever backend a posture runs on and a posture proven on pi does not
 * break when moved to Claude.
 */

import { describe, expect, test } from "bun:test";

import {
  BackendRequestError,
  FastOutputUnavailableError,
  type BackendBridge,
  type StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";

import { createPiBackend } from "../src/backend";
import { makeEmptyBrain } from "./helpers";

const worker = scriptedWorkers();

async function runTurn(
  posture: Pick<
    StartTurnRequest,
    "enforceAllowedTools" | "noGrantSurface" | "posture" | "outputSpeed"
  >,
): Promise<{ outcome: Promise<void>; frames: ServerMessage[]; sessions: () => number }> {
  const brain = makeEmptyBrain();
  let opened = 0;
  const backend = createPiBackend(
    worker(brain.root, {
      async launch() {
        opened++;
      },
    }),
  );
  const frames: ServerMessage[] = [];
  const bridge: BackendBridge = {
    emit: (m) => frames.push(m),
    requestPermission: async () => ({ behavior: "deny", message: "No." }),
  };
  const outcome = backend
    .startTurn({ prompt: "hi", signal: new AbortController().signal, bridge, ...posture })
    .finally(() => brain.cleanup());
  // Settle either way before the caller inspects frames.
  await outcome.catch(() => {});
  return { outcome, frames, sessions: () => opened };
}

/** The turn ran and succeeded: not merely resolved (a failed turn resolves too). */
function expectSucceeded(frames: ServerMessage[]): void {
  expect(frames.filter((f) => f.type === "error")).toEqual([]);
  expect(frames.find((f) => f.type === "result")).toMatchObject({
    outcome: "success",
    isError: false,
  });
}

describe("pi: noGrantSurface without enforceAllowedTools", () => {
  async function expectUnpairedRefusal(outcome: Promise<void>) {
    await expect(outcome).rejects.toBeInstanceOf(BackendRequestError);
    await expect(outcome).rejects.toThrow(
      "A turn that declares noGrantSurface must also declare enforceAllowedTools.",
    );
  }

  test("declared alone, startTurn rejects with BackendRequestError before a session exists", async () => {
    const turn = await runTurn({ noGrantSurface: true });

    await expectUnpairedRefusal(turn.outcome);
    expect(turn.frames).toHaveLength(0);
    expect(turn.sessions()).toBe(0);
  });

  test("an explicit enforceAllowedTools: false is refused the same way", async () => {
    const turn = await runTurn({ noGrantSurface: true, enforceAllowedTools: false });

    await expectUnpairedRefusal(turn.outcome);
    expect(turn.frames).toHaveLength(0);
    expect(turn.sessions()).toBe(0);
  });

  test("declaring both runs the turn", async () => {
    const turn = await runTurn({ noGrantSurface: true, enforceAllowedTools: true });

    await expect(turn.outcome).resolves.toBeUndefined();
    expectSucceeded(turn.frames);
  });

  test("declaring neither runs the turn", async () => {
    const turn = await runTurn({});

    await expect(turn.outcome).resolves.toBeUndefined();
    expectSucceeded(turn.frames);
  });

  test("enforceAllowedTools alone runs the turn", async () => {
    const turn = await runTurn({ enforceAllowedTools: true });

    await expect(turn.outcome).resolves.toBeUndefined();
    expectSucceeded(turn.frames);
  });

  for (const [title, cold] of [
    ["a cold resume is refused before anything is opened for it", true],
    ["a saved session refuses invalid posture before launch and remains resumable", false],
  ] as const) {
    test(title, async () => {
      const brain = makeEmptyBrain();
      try {
        let launches = 0;
        let savedPrompt: string | undefined;
        let resumedEntries: unknown[] | undefined;
        const options = worker(brain.root, {
          async launch() {
            launches++;
          },
          ready(init) {
            if (init.resume) resumedEntries = init.entries;
          },
          prompt({ init, text, snapshot }) {
            if (!init.resume) savedPrompt = text;
            snapshot();
          },
        });
        const frames: ServerMessage[] = [];
        const bridge: BackendBridge = {
          emit: (m) => frames.push(m),
          requestPermission: async () => ({ behavior: "deny", message: "No." }),
        };
        // Save through the worker pipe so a fresh backend must load the transcript from disk.
        const writer = createPiBackend(options);
        await writer.startTurn({
          prompt: "Return to Ithaca",
          signal: new AbortController().signal,
          bridge,
        });
        expectSucceeded(frames);
        expect(savedPrompt).toMatch(/^Return to Ithaca\n/);
        expect(launches).toBe(1);
        const sessionId = frames.find((f) => f.type === "session_info")!.sessionId;
        frames.length = 0;

        const backend = cold ? createPiBackend(options) : writer;
        const resume = (
          posture: Pick<StartTurnRequest, "enforceAllowedTools" | "noGrantSurface">,
        ) =>
          backend.startTurn({
            prompt: "Continue the voyage",
            sessionId,
            signal: new AbortController().signal,
            bridge,
            ...posture,
          });
        await expectUnpairedRefusal(resume({ noGrantSurface: true }));
        expect(launches).toBe(1);
        expect(frames).toHaveLength(0);

        await resume({ noGrantSurface: true, enforceAllowedTools: true });
        expectSucceeded(frames);
        expect(launches).toBe(2);
        expect(frames.find((f) => f.type === "session_info")).toMatchObject({
          sessionId,
          isNew: false,
        });
        // The saved message includes the host context originally sent to the worker.
        expect(resumedEntries).toMatchObject([
          { type: "session", id: sessionId },
          { type: "message", message: { role: "user", content: savedPrompt } },
        ]);
      } finally {
        brain.cleanup();
      }
    });
  }
});

describe("pi: the voice posture (#957)", () => {
  test("a voice-posture turn is refused before a session exists: pi declares no voice allowlist", async () => {
    const turn = await runTurn({
      posture: "voice",
      enforceAllowedTools: true,
      noGrantSurface: true,
    });

    await expect(turn.outcome).rejects.toBeInstanceOf(BackendRequestError);
    await expect(turn.outcome).rejects.toThrow(/no voice tool posture/);
    expect(turn.frames).toHaveLength(0);
    expect(turn.sessions()).toBe(0);
  });

  test("a voice posture without the enforced no-grant pair is refused by the shared rule", async () => {
    const turn = await runTurn({ posture: "voice", enforceAllowedTools: true });

    await expect(turn.outcome).rejects.toThrow(
      /voice-posture turn must declare enforceAllowedTools and noGrantSurface/,
    );
    expect(turn.sessions()).toBe(0);
  });
});

// #4310: pi has no fast output mode; a fast session is refused by name, never
// run at standard speed, and a standard session runs as before.
describe("pi: a session's output speed", () => {
  test("a fast session is refused before a session exists", async () => {
    const turn = await runTurn({ outputSpeed: "fast" });
    await expect(turn.outcome).rejects.toBeInstanceOf(FastOutputUnavailableError);
    await expect(turn.outcome).rejects.toThrow(
      "fast_output_unavailable: the pi backend has no fast output mode",
    );
    expect(turn.frames).toHaveLength(0);
    expect(turn.sessions()).toBe(0);
  });

  test("a standard session runs", async () => {
    const turn = await runTurn({ outputSpeed: "standard" });
    await expect(turn.outcome).resolves.toBeUndefined();
    expectSucceeded(turn.frames);
  });
});
