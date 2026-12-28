import { savePiSession } from "../src/session-storage";
import { scriptedWorkers } from "./helpers/scripted-worker.js";
import * as sessions from "../src/worker-session.js";
import { expect, spyOn, test } from "bun:test";
import type { ThinkingLevel } from "@schlessera/brain-ui-sdk/protocol";
import { createPiBackend } from "../src/backend.js";
import { makeEmptyBrain } from "./helpers.js";
import { makeMockBridge } from "./mock-bridge.js";

const worker = scriptedWorkers();

test("Pi sets effort before each prompt and restores current defaults on same-backend and reopened resumes", async () => {
  const brain = makeEmptyBrain();
  const persistence: (boolean | undefined)[] = [];
  const open = sessions.openPiWorkerSession;
  const observe = spyOn(sessions, "openPiWorkerSession").mockImplementation(async (...args) => {
    const opened = await open(...args);
    const set = opened.session.setThinkingLevel!;
    opened.session.setThinkingLevel = (level, options) => {
      persistence.push(options?.persist);
      set(level, options);
    };
    return opened;
  });
  let defaultLevel: ThinkingLevel = "medium";
  const prompted: (string | undefined)[] = [],
    resumed: boolean[] = [];
  const options = {
    ...worker(brain.root, {
      ready: () => ({ thinkingLevel: "high", levels: ["off", "low", "medium", "high"] }),
      prompt({ init, thinkingLevel, snapshot }) {
        resumed.push(init.resume);
        prompted.push(thinkingLevel);
        snapshot();
      },
    }),
    profiles: () => [{ id: "test", label: "Test", model: "test", thinkingLevel: defaultLevel }],
  };
  try {
    const backend = createPiBackend(options);
    const mock = makeMockBridge();
    const req = {
      prompt: "hello",
      profileId: "test",
      signal: new AbortController().signal,
      bridge: mock.bridge,
    };
    await backend.startTurn({ ...req, thinkingLevel: "max" });
    const sessionId = mock.emitted.find((frame) => frame.type === "session_info")!.sessionId;
    await backend.startTurn({ ...req, sessionId });
    defaultLevel = "low";
    await createPiBackend(options).startTurn({ ...req, sessionId });
    expect(prompted).toEqual(["high", "medium", "low"]);
    expect(resumed).toEqual([false, true, true]);
    expect(persistence).toEqual([false, false, false]);
    expect(mock.emitted.find((frame) => frame.type === "session_info")).toMatchObject({
      thinkingLevel: "max",
      effectiveThinkingLevel: "high",
    });
  } finally {
    observe.mockRestore();
    brain.cleanup();
  }
});

test("a resume without profileId resets from the actual model's current profile", async () => {
  const brain = makeEmptyBrain();
  let saved: ThinkingLevel = "low";
  const prompted: (string | undefined)[] = [];
  const options = worker(brain.root, {
    ready: () => ({
      model: { id: "second-model", provider: "test" },
      thinkingLevel: "high",
      levels: ["off", "low", "medium", "high"],
    }),
    prompt({ thinkingLevel }) {
      prompted.push(thinkingLevel);
    },
  });
  const sessionId = "11111111-1111-4111-8111-111111111111";
  savePiSession(options.sessionDir, sessionId, [
    {
      type: "session",
      version: 3,
      id: sessionId,
      cwd: brain.root,
      timestamp: "2026-07-12T00:00:00.000Z",
    },
  ]);
  const backend = createPiBackend({
    ...options,
    profiles: () => [
      { id: "first", label: "First", vendor: "test", model: "first-model", thinkingLevel: "high" },
      {
        id: "second",
        label: "Second",
        vendor: "test",
        model: "second-model",
        thinkingLevel: saved,
      },
    ],
  });
  const { bridge } = makeMockBridge();
  const req = {
    sessionId,
    prompt: "hello",
    signal: new AbortController().signal,
    bridge,
  };
  try {
    await backend.startTurn({ ...req, thinkingLevel: "max" });
    await backend.startTurn(req);
    saved = "medium";
    await backend.startTurn(req);
    expect(prompted).toEqual(["high", "low", "medium"]);
  } finally {
    brain.cleanup();
  }
});
