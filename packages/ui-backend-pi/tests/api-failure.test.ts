// A pi turn whose provider call failed ends as a failure (#575). pi does not
// throw for one: `prompt()` resolves and the turn's last assistant message
// has `stopReason: "error"` (pi-coding-agent 1.8.0, `_handlePostAgentRun`).
// The fake session below emits the events the real AgentSession emits for
// that — `message_end`, `auto_retry_start` — through the real turn runner.
import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/server";

import { createPiBackend, type PiSessionLike } from "../src/backend";
import { normalizeMessages, retriedAttempts } from "../src/history";
import { failureFromPiError } from "../src/turn-failure";
import { piRelayRefusals } from "../src/worker-launch";

const PROVIDER_400 =
  '400 {"type":"error","error":{"type":"invalid_request_error","message":"model: unsupported-model-id"}}';

function assistantEnd(stopReason: string, extra: Record<string, unknown> = {}): AgentSessionEvent {
  return {
    type: "message_end",
    message: {
      role: "assistant",
      model: "claude-opus-5-5",
      content: [],
      stopReason,
      usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
      ...extra,
    },
  } as unknown as AgentSessionEvent;
}

const textDelta = (delta: string) =>
  ({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta, contentIndex: 0 },
  }) as unknown as AgentSessionEvent;

const retryStart = (attempt: number, errorMessage: string) =>
  ({
    type: "auto_retry_start",
    attempt,
    maxAttempts: 3,
    delayMs: 2000,
    errorMessage,
  }) as AgentSessionEvent;

async function runTurn(events: AgentSessionEvent[], thrown?: string): Promise<ServerMessage[]> {
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const session: PiSessionLike = {
    sessionId: "pi-575",
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async prompt() {
      for (const event of events) for (const listener of listeners) listener(event);
      if (thrown) throw new Error(thrown);
    },
    async abort() {},
    getSessionStats: () => ({ cost: 0 }),
    dispose() {},
  };
  const frames: ServerMessage[] = [];
  const backend = createPiBackend({
    brainPath: "/brain",
    sessionFactory: { newSession: async () => session, openSession: async () => session },
  });
  await backend.startTurn({
    prompt: "Test",
    signal: new AbortController().signal,
    bridge: {
      emit: (frame) => frames.push(frame),
      requestPermission: async () => ({ behavior: "allow" }),
    },
  });
  return frames;
}

function terminal(frames: ServerMessage[]) {
  const last = frames.at(-1);
  if (last?.type !== "result") throw new Error(`last frame is ${last?.type}`);
  expect(frames.filter((frame) => frame.type === "result")).toHaveLength(1);
  return last;
}

const failureFrames = (frames: ServerMessage[]) =>
  frames.filter((frame) => (frame as { failure?: unknown }).failure !== undefined);

describe("a pi provider failure ends the turn as a failure", () => {
  test("an answer that ended on an error is a failed turn, with the status its text opens with", async () => {
    const frames = await runTurn([assistantEnd("error", { errorMessage: PROVIDER_400 })]);
    const result = terminal(frames);
    expect(result.outcome).toBe("error");
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({
      errorClass: "invalid_request",
      status: 400,
      message: PROVIDER_400,
    });
    expect(failureFrames(frames)).toHaveLength(1);
    // The failed answer's usage is counted once, like any answer's.
    expect(result.usage?.inputTokens).toBe(10);
  });

  test("retries are shown while the turn runs, then the final failure ends it", async () => {
    const frames = await runTurn([
      assistantEnd("error", { errorMessage: "429 rate limited" }),
      retryStart(1, "429 rate limited"),
      assistantEnd("error", { errorMessage: "429 rate limited" }),
      retryStart(2, "429 rate limited"),
      assistantEnd("error", { errorMessage: "429 rate limited" }),
    ]);
    const retries = frames.filter((frame) => frame.type === "status" && frame.retry);
    expect(retries.map((frame) => frame.type === "status" && frame.detail)).toEqual([
      "Retrying (attempt 1 of 3) in 2s after rate_limit, HTTP 429",
      "Retrying (attempt 2 of 3) in 2s after rate_limit, HTTP 429",
    ]);
    const result = terminal(frames);
    expect(frames.indexOf(retries[1]!)).toBeLessThan(frames.indexOf(result));
    expect(result.failure).toEqual({
      errorClass: "rate_limit",
      status: 429,
      message: "429 rate limited",
      attempts: 2,
    });
    expect(result.failure?.resetsAt).toBeUndefined();
    // Three answers, each counted once.
    expect(result.usage?.inputTokens).toBe(30);
  });

  test("the terminal observation is pi's last reported attempt, not a count of events", async () => {
    const result = terminal(
      await runTurn([
        retryStart(1, "429 rate limited"),
        retryStart(3, "429 rate limited"),
        assistantEnd("error", { errorMessage: "429 rate limited" }),
      ]),
    );
    expect(result.failure?.attempts).toBe(3);
    expect(result.failure?.resetsAt).toBeUndefined();
  });

  test("a runtime throw after retries retains the observed attempt count", async () => {
    const result = terminal(
      await runTurn(
        [retryStart(1, "429 rate limited"), retryStart(2, "429 rate limited")],
        "429 rate limited",
      ),
    );
    expect(result.failure?.attempts).toBe(2);
    expect(result.failure?.resetsAt).toBeUndefined();
  });

  test("a retry that then answers is a success with no failure", async () => {
    const frames = await runTurn([
      assistantEnd("error", { errorMessage: "529 overloaded" }),
      retryStart(1, "529 overloaded"),
      textDelta("Done."),
      assistantEnd("stop"),
    ]);
    const result = terminal(frames);
    expect(result.outcome).toBe("success");
    expect(result.failure).toBeUndefined();
  });

  test("a partial answer before the failure is still streamed", async () => {
    const frames = await runTurn([
      textDelta("Half an "),
      assistantEnd("error", { errorMessage: "connection reset" }),
    ]);
    expect(frames.flatMap((frame) => (frame.type === "text_delta" ? [frame.text] : []))).toEqual([
      "Half an ",
    ]);
    const result = terminal(frames);
    // No status in the text: none is claimed.
    expect(result.failure).toEqual({ errorClass: "unknown", message: "connection reset" });
  });
});

describe("failureFromPiError", () => {
  test("reads only a leading status, and only statuses whose meaning is fixed", () => {
    expect(failureFromPiError("401 invalid x-api-key")).toEqual({
      errorClass: "authentication_failed",
      status: 401,
      message: "401 invalid x-api-key",
    });
    expect(failureFromPiError("403: forbidden")).toEqual({
      errorClass: "unknown",
      status: 403,
      message: "403: forbidden",
    });
    expect(failureFromPiError("upstream said 500 once")).toEqual({
      errorClass: "unknown",
      message: "upstream said 500 once",
    });
    expect(failureFromPiError(undefined)).toEqual({
      errorClass: "unknown",
      message: "The model call failed.",
    });
  });
});

// #5612 item 25: pi's providers keep the relay's refusal body in their text. The host relay's own refusal is
// `host_refused`, in the host's words: why, from the one cause the turn's relay observed, and its status.
describe("a refusal by the host inference relay", () => {
  const RELAYED_403 =
    'OpenAI API error (403): {"type":"brain_inference_refused","message":"Inference network admission refused"}';

  test("says why in the reviewed words, with the status the relay refused with", () => {
    expect(
      failureFromPiError(RELAYED_403, { reason: "training_declined", status: 403 }),
      "PI_HOST_REFUSAL_SAYS_WHY",
    ).toEqual({
      errorClass: "host_refused",
      status: 403,
      message:
        "The host refused this model request. This chat holds Google results the owner chose not to send to this model provider, so nothing was sent; continue in a new chat, or choose Proceed when Brain asks again.",
    });
    expect(
      failureFromPiError(RELAYED_403, { reason: "max_bytes_per_turn", status: 403 }),
      "PI_HOST_REFUSAL_NAMES_A_HOST_CAUSE",
    ).toEqual({
      errorClass: "host_refused",
      status: 403,
      message: "The host refused this model request (the turn's network byte limit was reached).",
    });
  });

  test("claims no finer cause from causes that conflict, and keeps the status the text names", () => {
    // The relay refused, with causes and statuses that conflict: the status is the one pi's text names.
    expect(
      failureFromPiError(RELAYED_403, { reason: undefined, status: undefined }),
      "PI_HOST_REFUSAL_NO_CAUSE",
    ).toEqual({
      errorClass: "host_refused",
      status: 403,
      message: "The host refused this model request.",
    });
    // A provider's own failure is unchanged, whatever the relay refused earlier.
    expect(
      failureFromPiError(PROVIDER_400, { reason: "training_declined", status: 403 }),
      "PI_PROVIDER_FAILURE_NOT_A_HOST_REFUSAL",
    ).toEqual({ errorClass: "invalid_request", status: 400, message: PROVIDER_400 });
  });

  // #5612 review F3: the relay's marker is text a provider can return too. A live turn's failure is the host's
  // refusal only when the turn's relay observed one; the marker alone keeps today's handling.
  test("is the host's refusal only when the turn's relay observed one, never from the text alone", () => {
    expect(
      failureFromPiError(RELAYED_403),
      "PI_MARKER_WITHOUT_OBSERVATION_NOT_HOST_REFUSED",
    ).toEqual({ errorClass: "unknown", message: RELAYED_403 });
    const leading = `403 ${RELAYED_403.slice(RELAYED_403.indexOf("{"))}`;
    expect(failureFromPiError(leading), "PI_LEADING_MARKER_WITHOUT_OBSERVATION").toEqual({
      errorClass: "unknown",
      status: 403,
      message: leading,
    });
  });

  test("ends a turn whose answer carries the relay's text but no observed refusal as before, through the turn runner", async () => {
    const frames = await runTurn([assistantEnd("error", { errorMessage: RELAYED_403 })]);
    expect(terminal(frames).failure, "PI_TURN_MARKER_WITHOUT_OBSERVATION").toEqual({
      errorClass: "unknown",
      message: RELAYED_403,
    });
  });

  // A replay has no observation: pi's session keeps only the text. It reads the relay's text alone and claims no
  // finer cause (wire.md), with the status the text names.
  test("replays a failure that carries the relay's text as the host's refusal, naming no cause", () => {
    const user = { role: "user", content: "Test", timestamp: 1 } as unknown as AgentMessage;
    const refused = {
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: RELAYED_403,
      model: "m",
      usage: {},
      timestamp: 2,
    } as unknown as AgentMessage;
    expect(normalizeMessages([user, refused])[1]!.failure, "PI_REPLAY_HOST_REFUSED").toEqual({
      errorClass: "host_refused",
      status: 403,
      message: "The host refused this model request.",
    });
  });
});

// #5612 items 25 and 47: what one worker's relay refused, as the turn's failure reads it, and the WARN for a refusal
// whose audit line may be missing.
describe("piRelayRefusals", () => {
  const refused = {
    method: "POST",
    path: "/v1/responses",
    outcome: "refused" as const,
    status: 403,
    reason: "Inference network admission refused",
  };

  test("names the one cause and status, and none when causes conflict", () => {
    const refusals = piRelayRefusals(undefined);
    expect(refusals.refusal(), "PI_RELAY_NO_REFUSAL_YET").toBeUndefined();
    refusals.observe({ method: "POST", path: "/v1/responses", outcome: "forwarded", status: 200 });
    expect(refusals.refusal(), "PI_RELAY_FORWARDED_IS_NO_REFUSAL").toBeUndefined();
    refusals.observe({ ...refused, denialReason: "training_unconfirmed" });
    expect(refusals.refusal(), "PI_RELAY_ONE_CAUSE").toEqual({
      reason: "training_unconfirmed",
      status: 403,
    });
    refusals.observe({ ...refused, status: 499, denialReason: "client_disconnected" });
    expect(refusals.refusal(), "PI_RELAY_CONFLICTING_CAUSES_NAME_NONE").toEqual({
      reason: undefined,
      status: undefined,
    });
  });

  test("logs a refusal whose recording is unsettled once per cause at WARN, with no relay text", () => {
    const logs: { level: string; message: string; attrs: unknown }[] = [];
    const refusals = piRelayRefusals((level, message, attrs) =>
      logs.push({ level, message, attrs }),
    );
    refusals.observe({ ...refused, denialReason: "training_declined" });
    expect(logs, "PI_UNSETTLED_SETTLED_REFUSAL_NOT_LOGGED").toEqual([]);
    refusals.observe({ ...refused, denialReason: "training_unconfirmed", recording: "unsettled" });
    refusals.observe({ ...refused, denialReason: "training_unconfirmed", recording: "unsettled" });
    refusals.observe({ ...refused, recording: "unsettled" });
    expect(logs, "PI_UNSETTLED_REFUSAL_LOGGED_ONCE_PER_CAUSE").toEqual([
      {
        level: "warn",
        message:
          "A model request was refused (training_unconfirmed) before its audit line was recorded; the audit line may be missing.",
        attrs: { reason: "training_unconfirmed" },
      },
      {
        level: "warn",
        message:
          "A model request was refused (unknown) before its audit line was recorded; the audit line may be missing.",
        attrs: { reason: "unknown" },
      },
    ]);
    expect(JSON.stringify(logs), "PI_UNSETTLED_REFUSAL_LOG_HOLDS_NO_RELAY_TEXT").not.toContain(
      "Inference network admission refused",
    );
  });
});

describe("pi history keeps the failure", () => {
  const user = { role: "user", content: "Test", timestamp: 1 } as unknown as AgentMessage;
  const failed = {
    role: "assistant",
    content: [{ type: "text", text: "Partial" }],
    stopReason: "error",
    errorMessage: PROVIDER_400,
    model: "m",
    usage: {},
    timestamp: 2,
  } as unknown as AgentMessage;

  test("an answer that ended on an error replays with its failure and its partial text", () => {
    const [, answer] = normalizeMessages([user, failed]);
    expect(answer!.content).toBe("Partial");
    expect(answer!.failure).toEqual({
      errorClass: "invalid_request",
      status: 400,
      message: PROVIDER_400,
    });
  });

  test("an attempt pi retried is not replayed as a failure", () => {
    const entry = (id: string, message: AgentMessage) =>
      ({ type: "message", id, parentId: null, timestamp: "t", message }) as unknown as SessionEntry;
    const answered = {
      ...(failed as object),
      stopReason: "stop",
      errorMessage: undefined,
    } as unknown as AgentMessage;
    const branch = [
      entry("u", user),
      entry("a1", failed),
      {
        type: "context_edit",
        id: "e1",
        parentId: "a1",
        timestamp: "t",
        targetId: "a1",
        replacement: null,
      } as unknown as SessionEntry,
      entry("a2", answered),
    ];
    expect([...retriedAttempts(branch)]).toEqual(["a1"]);
  });
});
