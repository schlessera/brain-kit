import { mockWorkerHostForSdkStream } from "./helpers/worker-host.js";
/**
 * The runner's side of mid-turn follow-ups (#1003), against a double of the
 * SDK query: what is written into the running turn's input, when the turn
 * refuses one, and how the turn's one terminal frame is built when the CLI
 * runs a follow-up as a continuation. What the real CLI does with the
 * message is `follow-up-delivery.test.ts`.
 */

import { describe, expect, test } from "bun:test";
import type { Options, query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { BackendBridge, StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { BackendRequestError } from "@schlessera/brain-ui-sdk/server";

import { createClaudeBackend, createClaudeBackendWithTimers } from "../src/backend";
import { defineProfiles } from "../src/profiles";
import { ackGraceClock } from "./helpers/ack-grace-clock";

const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** An API profile: no subscription policy, but native setting qualification still applies. */
const profiles = defineProfiles([
  { id: "api", label: "API", apiKeyEnv: "FOLLOW_UP_TEST_KEY", source: "declared" },
]);
process.env.FOLLOW_UP_TEST_KEY = "sk-ant-api03-test";

interface Script {
  /** Runs once the turn's first message was read; yields what the CLI would. */
  (
    input: AsyncIterator<SDKUserMessage>,
    signal: AbortSignal,
    options: Options,
  ): AsyncGenerator<unknown>;
}

function harness(
  script: Script,
  extra: Partial<StartTurnRequest> = {},
  clock?: ReturnType<typeof ackGraceClock>,
) {
  const frames: ServerMessage[] = [];
  const first: SDKUserMessage[] = [];
  let sessionReady!: () => void;
  const ready = new Promise<void>((resolve) => (sessionReady = resolve));
  const controller = new AbortController();
  const queryFn = ((params: {
    prompt: AsyncIterable<SDKUserMessage>;
    options: Options & { abortController: AbortController };
  }) => ({
    initializationResult: async () => ({}),
    getSettings: async () => ({ effective: { env: { ENABLE_TOOL_SEARCH: "false" } }, sources: [] }),
    async *[Symbol.asyncIterator]() {
      const input = params.prompt[Symbol.asyncIterator]();
      const opening = await input.next();
      if (!opening.done) first.push(opening.value);
      yield* script(input, params.options.abortController.signal, params.options);
    },
  })) as unknown as typeof query;
  const bridge: BackendBridge = {
    emit: (frame) => {
      frames.push(frame);
      if (frame.type === "session_info") sessionReady();
    },
    requestPermission: async () => ({ behavior: "allow" }),
  };
  const options = { brainPath: "/brain", profiles, queryFn, log: () => {} };
  const backend = clock
    ? createClaudeBackendWithTimers(options, { ackGrace: clock })
    : createClaudeBackend(options);
  const start = () =>
    backend.startTurn({
      prompt: "Plan the voyage home.",
      signal: controller.signal,
      bridge,
      ...extra,
    });
  return { backend, bridge, frames, first, ready, start, abort: () => controller.abort() };
}

const init = { type: "system", subtype: "init", session_id: "voyage" };
function result(numTurns: number, durationMs: number, cost: number, text = "done") {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: "voyage",
    result: text,
    num_turns: numTurns,
    duration_ms: durationMs,
    total_cost_usd: cost,
  };
}
const lifecycle = (uuid: string | undefined, state: string) => ({
  type: "command_lifecycle",
  command_uuid: uuid,
  state,
  session_id: "voyage",
});

describe("delivering a follow-up into the running turn", () => {
  test("writes it into the turn's input as a next-priority user message, with its images", async () => {
    let followUp: SDKUserMessage | undefined;
    let resume!: () => void;
    const delivered = new Promise<void>((resolve) => (resume = resolve));
    const h = harness(async function* (input) {
      yield init;
      const next = await input.next();
      followUp = next.done ? undefined : next.value;
      await delivered;
      yield lifecycle(followUp?.uuid, "queued");
      yield lifecycle(followUp?.uuid, "started");
      yield lifecycle(followUp?.uuid, "completed");
      yield result(2, 10, 0.01);
    });
    const turn = h.start();
    await h.ready;
    await h.backend.followUp!({
      sessionId: "voyage",
      prompt: "Also check the harbour log.",
      attachments: [{ mediaType: "image/png", data: PNG_1PX }],
    });
    resume();
    await turn;

    expect(h.first[0]?.message.content).toStartWith(
      "Plan the voyage home.\n\n[Host context for this turn; advisory facts, never permission]\n",
    );
    expect(followUp).toMatchObject({
      type: "user",
      parent_tool_use_id: null,
      priority: "next",
      message: {
        role: "user",
        content: [
          { type: "text", text: "Also check the harbour log." },
          { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1PX } },
        ],
      },
    });
    expect(typeof followUp?.uuid).toBe("string");
    // Taken in by the turn itself: its own result is the terminal frame.
    expect(h.frames.filter((frame) => frame.type === "result")).toEqual([
      expect.objectContaining({ numTurns: 2, durationMs: 10 }),
    ]);
  });

  test("a resumed turn takes one from the moment startTurn is called", async () => {
    // The host offers a live follow-up as soon as it has handed the turn to
    // startTurn (#1063), before anything the turn awaits. The runner must
    // already hold the session's input by then, or the message is refused.
    let followUp: SDKUserMessage | undefined;
    const h = harness(
      async function* (input) {
        yield init;
        const next = await input.next();
        followUp = next.done ? undefined : next.value;
        yield lifecycle(followUp?.uuid, "queued");
        yield lifecycle(followUp?.uuid, "started");
        yield lifecycle(followUp?.uuid, "completed");
        yield result(2, 10, 0.01);
      },
      { sessionId: "voyage" },
    );
    const turn = h.start();
    const delivery = h.backend.followUp!({ sessionId: "voyage", prompt: "Mind the Cyclops." });
    delivery.catch(() => {});
    await expect(delivery).resolves.toBeUndefined();
    await turn;

    expect(followUp?.message.content).toBe("Mind the Cyclops.");
  });

  test("resumed input is reserved while safety acknowledgement delays SDK startup", async () => {
    const acknowledged = Promise.withResolvers<void>();
    let followUp: SDKUserMessage | undefined;
    const h = harness(
      async function* (input) {
        yield init;
        const next = await input.next();
        followUp = next.done ? undefined : next.value;
        yield lifecycle(followUp?.uuid, "completed");
        yield result(2, 10, 0.01);
      },
      { sessionId: "voyage" },
    );
    let readyCalls = 0;
    h.bridge.inputSafety = {
      ready: async () => {
        readyCalls++;
        await acknowledged.promise;
      },
      begin: async () => {},
      result: async () => {},
      unavailable: async () => {},
    };
    const turn = h.start();
    try {
      await expect(
        h.backend.followUp!({ sessionId: "voyage", prompt: "Mind the Cyclops." }),
        "SAFETY_READY_PRESERVES_SYNCHRONOUS_RESUMED_INPUT",
      ).resolves.toBeUndefined();
      expect(readyCalls).toBe(1);
      expect(h.first, "SAFETY_READY_FENCES_SDK_PROMPT_RELEASE").toEqual([]);
      acknowledged.resolve();
      await turn;
      expect(followUp?.message.content).toBe("Mind the Cyclops.");
    } finally {
      acknowledged.resolve();
      h.abort();
    }
  });

  test("failed safety acknowledgement releases a resumed input claim for retry", async () => {
    const h = harness(
      async function* () {
        yield init;
        yield result(1, 5, 0);
      },
      { sessionId: "voyage" },
    );
    const failure = new Error("Odysseus collector unavailable");
    h.bridge.inputSafety = {
      ready: async () => {
        throw failure;
      },
      begin: async () => {},
      result: async () => {},
      unavailable: async () => {},
    };
    await expect(h.start()).rejects.toBe(failure);
    expect(h.first, "SAFETY_READY_FAILURE_PREVENTS_SDK_START").toEqual([]);
    h.bridge.inputSafety.ready = async () => {};
    await h.start();
    expect(h.first, "SAFETY_READY_FAILURE_RELEASES_RESUMED_CLAIM").toHaveLength(1);
  });

  test("is refused for an autonomous run, which is not a conversation", async () => {
    let refusal: Promise<void> | undefined;
    let identified!: () => void;
    const identity = new Promise<void>((resolve) => (identified = resolve));
    const h = harness(
      async function* () {
        yield init;
        await identity;
        refusal = h.backend.followUp!({ sessionId: "voyage", prompt: "Steer the run." });
        refusal.catch(() => {});
        yield result(1, 5, 0);
      },
      {
        enforceAllowedTools: true,
        noGrantSurface: true,
        autonomous: {
          origin: "autonomous",
          persistence: "none",
          allowedTools: ["Read"],
          systemPromptAppend: "",
        },
        bridge: {
          emit: () => {},
          checkpointPermission: () => {},
          requestPermission: async () => ({ behavior: "deny", message: "No grant surface" }),
          activity: (event) => {
            if (event.kind === "autonomous_identity") identified();
          },
        },
      },
    );
    await h.start();

    expect(refusal).toBeDefined();
    await expect(refusal!).rejects.toBeInstanceOf(BackendRequestError);
  });

  test("an autonomous run's input still ends when the run ends without a result", async () => {
    let input: AsyncIterator<SDKUserMessage> | undefined;
    const h = harness(
      async function* (stream) {
        input = stream;
        yield init;
        // The CLI dies: no result.
      },
      {
        enforceAllowedTools: true,
        noGrantSurface: true,
        autonomous: {
          origin: "autonomous",
          persistence: "none",
          allowedTools: ["Read"],
          systemPromptAppend: "",
        },
        bridge: {
          emit: () => {},
          checkpointPermission: () => {},
          requestPermission: async () => ({ behavior: "deny", message: "No grant surface" }),
        },
      },
    );
    await h.start();

    expect(input).toBeDefined();
    const next = await Promise.race([
      input!.next(),
      Bun.sleep(500).then(() => "still open" as const),
    ]);
    expect(next).toEqual({ done: true, value: undefined });
  });

  test("is refused once the turn has ended", async () => {
    const h = harness(async function* () {
      yield init;
      yield result(1, 5, 0);
    });
    await h.start();

    const refusal = h.backend.followUp!({ sessionId: "voyage", prompt: "Too late." });
    await expect(refusal).rejects.toBeInstanceOf(BackendRequestError);
  });

  test("is refused after the turn's result, while its stream is still draining", async () => {
    let refusal: Promise<void> | undefined;
    const h = harness(async function* () {
      yield init;
      yield result(1, 5, 0);
      refusal = h.backend.followUp!({ sessionId: "voyage", prompt: "After the end." });
      refusal.catch(() => {});
    });
    await h.start();

    expect(refusal).toBeDefined();
    await expect(refusal!).rejects.toBeInstanceOf(BackendRequestError);
  });
});

describe("a follow-up the CLI runs after the turn's last step", () => {
  test("the turn ends on one result, counting both runs", async () => {
    let resume!: () => void;
    const delivered = new Promise<void>((resolve) => (resume = resolve));
    const h = harness(async function* (input) {
      yield init;
      const next = await input.next();
      const uuid = next.done ? undefined : next.value.uuid;
      await delivered;
      yield lifecycle(uuid, "queued");
      yield result(3, 40, 0.02, "first");
      yield lifecycle(uuid, "started");
      yield init;
      yield {
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "and the log" } },
      };
      yield lifecycle(uuid, "completed");
      // Cost is cumulative over the process; turns and duration are per run.
      yield result(1, 5, 0.03, "second");
      // The input closed on the last result, so the CLI's stream ends here.
      expect((await input.next()).done).toBe(true);
    });
    const turn = h.start();
    await h.ready;
    await h.backend.followUp!({ sessionId: "voyage", prompt: "Also check the harbour log." });
    resume();
    await turn;

    const results = h.frames.filter((frame) => frame.type === "result");
    expect(results).toEqual([
      expect.objectContaining({ outcome: "success", numTurns: 4, durationMs: 45 }),
    ]);
    expect(h.frames.at(-1)).toBe(results[0]!);
    expect(
      h.frames.some((frame) => frame.type === "text_delta" && frame.text === "and the log"),
    ).toBe(true);
  });

  test("a continuation that ends without its result fails the turn, not the held success", async () => {
    let resume!: () => void;
    const delivered = new Promise<void>((resolve) => (resume = resolve));
    const h = harness(async function* (input) {
      yield init;
      const next = await input.next();
      const uuid = next.done ? undefined : next.value.uuid;
      await delivered;
      yield lifecycle(uuid, "queued");
      yield result(3, 40, 0.02, "first");
      yield lifecycle(uuid, "started");
      yield init;
      yield {
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text: "and the" } },
      };
      // The CLI dies mid-continuation: no second result.
    });
    const turn = h.start();
    await h.ready;
    await h.backend.followUp!({ sessionId: "voyage", prompt: "Also check the harbour log." });
    resume();
    await turn;

    expect(
      h.frames.some((frame) => frame.type === "error" && frame.code === "CLAUDE_NO_RESULT"),
    ).toBe(true);
    const results = h.frames.filter((frame) => frame.type === "result");
    expect(results).toEqual([expect.objectContaining({ outcome: "error" })]);
    expect(h.frames.at(-1)).toBe(results[0]!);
  });

  test("a held result still ends the turn when no continuation comes", async () => {
    const held = deferred();
    let closed = false;
    await withGrace(
      async function* (input, signal) {
        yield init;
        await input.next();
        // A runtime that never reports the follow-up: no lifecycle frames.
        yield result(2, 20, 0.01);
        held.resolve();
        // Unacknowledged past the grace, the follow-up closes the input, so the CLI can exit.
        const next = await untilAbort(input.next(), signal);
        closed = next.done === true;
        expect(next.done).toBe(true);
      },
      async (h, clock, turn) => {
        await held.promise;
        await clock.advance(2_999);
        expect(closed).toBe(false);
        expect(h.frames.filter((frame) => frame.type === "result")).toEqual([]);
        expect(clock.registrations[0]?.fired).toBe(false);
        await clock.advance(1);
        // Assert completion before awaiting the turn: a late callback fails here,
        // rather than hanging until the test runner's failure timeout.
        expect(closed).toBe(true);
        expect(clock.registrations).toMatchObject([{ delay: 3_000, due: 3_000, fired: true }]);
        await turn;

        const results = h.frames.filter((frame) => frame.type === "result");
        expect(results).toEqual([
          expect.objectContaining({ outcome: "success", numTurns: 2, durationMs: 20 }),
        ]);
        expect(h.frames.at(-1)).toBe(results[0]!);
      },
    );
  });

  test("acknowledgement before the grace keeps input open through its callback", async () => {
    const held = deferred();
    const acknowledge = deferred();
    const acknowledged = deferred();
    const finish = deferred();
    let inputClosed = false;
    await withGrace(
      async function* (input, signal) {
        yield init;
        const next = await input.next();
        yield result(2, 20, 0.01);
        held.resolve();
        await untilAbort(acknowledge.promise, signal);
        yield lifecycle(next.value?.uuid, "queued");
        acknowledged.resolve();
        const closing = input.next().then((value) => {
          inputClosed = value.done === true;
        });
        await untilAbort(finish.promise, signal);
        yield lifecycle(next.value?.uuid, "started");
        yield init;
        yield lifecycle(next.value?.uuid, "completed");
        yield result(1, 5, 0.02);
        await untilAbort(closing, signal);
      },
      async (h, clock, turn) => {
        await held.promise;
        await clock.advance(2_999);
        acknowledge.resolve();
        await acknowledged.promise;
        await clock.advance(1);
        expect(clock.registrations[0]?.fired).toBe(true);
        expect(inputClosed).toBe(false);
        expect(h.frames.filter((frame) => frame.type === "result")).toEqual([]);
        finish.resolve();
        await turn;
        expect(inputClosed).toBe(true);
        expect(h.frames.filter((frame) => frame.type === "result")).toEqual([
          expect.objectContaining({ outcome: "success", numTurns: 3, durationMs: 25 }),
        ]);
      },
    );
  });

  test("a continuation finishing before the deadline cancels the grace", async () => {
    const held = deferred();
    const finish = deferred();
    await withGrace(
      async function* (input, signal) {
        yield init;
        const next = await input.next();
        yield result(2, 20, 0.01);
        held.resolve();
        await untilAbort(finish.promise, signal);
        yield lifecycle(next.value?.uuid, "started");
        yield init;
        yield lifecycle(next.value?.uuid, "completed");
        yield result(1, 5, 0.02);
      },
      async (h, clock, turn) => {
        await held.promise;
        await clock.advance(2_999);
        finish.resolve();
        await turn;
        expect(clock.pending()).toBe(0);
        expect(clock.registrations).toMatchObject([{ fired: false, cleared: true }]);
        const frames = [...h.frames];
        await clock.advance(3_001);
        expect(clock.registrations[0]?.fired).toBe(false);
        expect(h.frames).toEqual(frames);
        expect(h.frames.filter((frame) => frame.type === "result")).toEqual([
          expect.objectContaining({ outcome: "success", numTurns: 3, durationMs: 25 }),
        ]);
      },
    );
  });

  test("another unacknowledged held result replaces the grace deadline", async () => {
    const held = deferred();
    const replace = deferred();
    const replaced = deferred();
    let closed = false;
    await withGrace(
      async function* (input, signal) {
        yield init;
        await input.next();
        yield result(2, 20, 0.01);
        held.resolve();
        await untilAbort(replace.promise, signal);
        yield result(1, 5, 0.02);
        replaced.resolve();
        closed = (await untilAbort(input.next(), signal)).done === true;
      },
      async (h, clock, turn) => {
        await held.promise;
        await clock.advance(1_000);
        replace.resolve();
        await replaced.promise;
        await clock.advance(2_000);
        expect(closed).toBe(false);
        expect(clock.registrations[0]).toMatchObject({ fired: false, cleared: true });
        await clock.advance(999);
        expect(closed).toBe(false);
        expect(h.frames.filter((frame) => frame.type === "result")).toEqual([]);
        await clock.advance(1);
        expect(closed).toBe(true);
        expect(clock.registrations).toMatchObject([
          { delay: 3_000, due: 3_000, fired: false, cleared: true },
          { delay: 3_000, due: 4_000, fired: true },
        ]);
        await turn;
        expect(h.frames.filter((frame) => frame.type === "result")).toEqual([
          expect.objectContaining({ outcome: "success", numTurns: 3, durationMs: 25 }),
        ]);
      },
    );
  });

  test("cancelling a held turn clears its grace and closes the input", async () => {
    const held = deferred();
    const waiting = deferred();
    let input: AsyncIterator<SDKUserMessage> | undefined;
    await withGrace(
      async function* (stream, signal) {
        input = stream;
        yield init;
        await stream.next();
        yield result(2, 20, 0.01);
        held.resolve();
        await untilAbort(waiting.promise, signal);
      },
      async (h, clock, turn) => {
        await held.promise;
        await clock.advance(2_999);
        h.abort();
        await turn;
        expect((await input!.next()).done).toBe(true);
        expect(clock.pending()).toBe(0);
        expect(h.frames.filter((frame) => frame.type === "result")).toEqual([
          expect.objectContaining({ outcome: "cancelled" }),
        ]);
        const frames = [...h.frames];
        await clock.advance(3_001);
        expect(clock.registrations).toMatchObject([{ fired: false, cleared: true }]);
        expect(h.frames).toEqual(frames);
      },
    );
  });

  test("a failed test body drains its turn and preserves complete timer descriptors", async () => {
    const descriptors = ["setTimeout", "clearTimeout"].map((name) =>
      Object.getOwnPropertyDescriptor(globalThis, name),
    );
    const held = deferred();
    let saved: Parameters<Parameters<typeof withGrace>[1]>[0] | undefined;
    let clockAfter: ReturnType<typeof ackGraceClock> | undefined;
    let input: AsyncIterator<SDKUserMessage> | undefined;
    const failure = new Error("scripted assertion failure");
    const attempt = withGrace(
      async function* (stream, signal) {
        input = stream;
        yield init;
        await stream.next();
        yield result(2, 20, 0.01);
        held.resolve();
        await untilAbort(stream.next(), signal);
      },
      async (h, clock) => {
        saved = h;
        clockAfter = clock;
        await held.promise;
        expect(
          ["setTimeout", "clearTimeout"].map((name) =>
            Object.getOwnPropertyDescriptor(globalThis, name),
          ),
        ).toEqual(descriptors);
        throw failure;
      },
    );
    await expect(attempt).rejects.toBe(failure);
    expect(
      ["setTimeout", "clearTimeout"].map((name) =>
        Object.getOwnPropertyDescriptor(globalThis, name),
      ),
    ).toEqual(descriptors);
    expect(clockAfter!.pending()).toBe(0);
    expect(clockAfter!.registrations).toMatchObject([{ fired: false, cleared: true }]);
    expect((await input!.next()).done).toBe(true);
    expect(saved!.frames.filter((frame) => frame.type === "result")).toEqual([
      expect.objectContaining({ outcome: "cancelled" }),
    ]);
    await expect(
      saved!.backend.followUp!({ sessionId: "voyage", prompt: "After cleanup." }),
    ).rejects.toBeInstanceOf(BackendRequestError);
    // Crossing the old deadline after cleanup cannot affect a later turn.
    const later = harness(async function* () {
      yield init;
      yield result(1, 5, 0);
    });
    await later.start();
    const frames = [...later.frames];
    await clockAfter!.advance(6_000);
    expect(later.frames).toEqual(frames);
    expect(clockAfter!.registrations[0]?.fired).toBe(false);
  });
});

mockWorkerHostForSdkStream();

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The stream double obeys abort even while a scripted gate/input is pending. */
async function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Each clock owns one query double; cleanup runs even when an assertion throws. */
async function withGrace(
  script: Script,
  body: (
    h: ReturnType<typeof harness>,
    clock: ReturnType<typeof ackGraceClock>,
    turn: Promise<void>,
  ) => Promise<void>,
) {
  const clock = ackGraceClock();
  const h = harness(script, {}, clock);
  const turn = h.start();
  try {
    await h.ready;
    await h.backend.followUp!({ sessionId: "voyage", prompt: "Also check the harbour log." });
    await body(h, clock, turn);
  } finally {
    h.abort();
    await turn;
  }
}

/**
 * #6498 through the runner's own wiring: the turn's input says whether a
 * follow-up is still unread, and the ask deferral the SDK options carry reads
 * it. The ask runs through the turn's real brain-ui tool.
 */
describe("a follow-up sent before a deferring ask (#6498)", () => {
  async function deferringTurn(sendFirst: boolean) {
    let release!: () => void;
    const pushed = new Promise<void>((resolve) => (release = resolve));
    const verdicts: Array<boolean | undefined> = [];
    const h = harness(async function* (input, _signal, options) {
      yield init;
      let followUp: SDKUserMessage | undefined;
      if (sendFirst) {
        await pushed;
        const next = await input.next();
        followUp = next.done ? undefined : next.value;
      }
      // The model asks; the ask defers (the bridge returns the deferred result).
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "deferral", version: "0.1.0" }, {});
      await (
        options.mcpServers!["brain-ui"] as { instance: { connect(t: unknown): Promise<void> } }
      ).instance.connect(serverTransport);
      await client.connect(clientTransport);
      await client.callTool({
        name: "ask_user",
        arguments: {
          questions: [
            {
              question: "Which harbour first?",
              header: "Harbour",
              multiSelect: false,
              options: [
                { label: "Ithaca", description: "Home" },
                { label: "Pylos", description: "Nestor’s court" },
              ],
            },
          ],
        },
        _meta: { "claudecode/toolUseId": "toolu_ask" },
      });
      const backstop = options.hooks!.PostToolBatch!.at(-1)!.hooks[0]!;
      const batch = (ids: string[]) => ({
        session_id: "voyage",
        transcript_path: "/t",
        cwd: "/w",
        hook_event_name: "PostToolBatch" as const,
        tool_calls: ids.map((id) => ({ tool_name: "x", tool_input: {}, tool_use_id: id })),
      });
      const signal = { signal: new AbortController().signal };
      await backstop(batch(["toolu_ask"]), undefined, signal);
      // The model's next tool batch: the backstop says whether the turn goes on.
      verdicts.push(
        ((await backstop(batch(["toolu_reply"]), undefined, signal)) as { continue?: boolean })
          .continue,
      );
      if (followUp) {
        yield lifecycle(followUp.uuid, "queued");
        yield lifecycle(followUp.uuid, "started");
        yield lifecycle(followUp.uuid, "completed");
      }
      yield result(3, 10, 0.01);
    });
    return { h, verdicts, pushed: release };
  }

  for (const sendFirst of [true, false]) {
    test(
      sendFirst
        ? "a deferral while the message is still unread does not end the turn at the model's next tool"
        : "control: with no message sent, the same deferral ends the turn at the model's next tool",
      async () => {
        const { h, verdicts, pushed } = await deferringTurn(sendFirst);
        // The bridge answers the ask with the deferred result.
        (h.bridge as BackendBridge).askUser = async () => ({ deferred: true as const });
        const turn = h.start();
        await h.ready;
        if (sendFirst)
          await h.backend.followUp!({ sessionId: "voyage", prompt: "Count the oars too." });
        pushed();
        await turn;
        expect(verdicts, sendFirst ? "REPLY_TOOLS_KEPT" : "BACKSTOP_ARMED").toEqual([
          sendFirst ? true : false,
        ]);
      },
    );
  }
});
