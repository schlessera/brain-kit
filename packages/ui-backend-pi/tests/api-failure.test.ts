import { makeEmptyBrain } from "./helpers.js";
import { scriptedWorkers, emptyUsage } from "./helpers/scripted-worker.js";
// A pi turn whose provider call failed ends as a failure (#575). pi does not
// throw for one: `prompt()` resolves and the turn's last assistant message
// has `stopReason: "error"` (pi-coding-agent 1.8.0, `_handlePostAgentRun`).
// The worker peer below emits the events the real AgentSession emits for
// that — `message_end`, `auto_retry_start` — through the real turn runner.
import { describe, expect, test } from "bun:test";
import { request } from "node:http";
import { complete } from "@earendil-works/pi-ai/compat";
import {
  ANTHROPIC_INFERENCE_ROUTES,
  INFERENCE_REFUSAL_MESSAGES,
  startInferenceRelay,
} from "@schlessera/brain-host-runtime/internal";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/server";

import { registerFixtureSocket } from "../../../scripts/test-network-guard";
import { createPiBackend } from "../src/backend";
import { normalizeMessages, retriedAttempts } from "../src/history";
import { createTurnFailureTracker, failureFromPiError } from "../src/turn-failure";
import { piRelayRefusals } from "../src/worker-launch";

const worker = scriptedWorkers();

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
      usage: {
        ...emptyUsage,
        input: 10,
        totalTokens: 10,
        cost: { ...emptyUsage.cost, total: 0.001 },
      },
      ...extra,
    },
  } as unknown as AgentSessionEvent;
}

const textDelta = (delta: string) =>
  ({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta },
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
  const brain = makeEmptyBrain();
  const frames: ServerMessage[] = [];
  const backend = createPiBackend(
    worker(brain.root, {
      prompt({ event }) {
        for (const value of events) event(value);
        if (thrown) throw new Error(thrown);
      },
    }),
  );
  try {
    await backend.startTurn({
      prompt: "Test",
      signal: new AbortController().signal,
      bridge: {
        emit: (frame) => frames.push(frame),
        requestPermission: async () => ({ behavior: "allow" }),
      },
    });
    return frames;
  } finally {
    brain.cleanup();
  }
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

  /** A claim that counts how often it is asked (#5612 item 79): a failure asks its turn's relay at most once. */
  function counted(refusal: { reason: string | undefined; status: number | undefined }) {
    const asked: string[] = [];
    return {
      asked,
      claim: (text: string) => {
        asked.push(text);
        return refusal;
      },
    };
  }

  test("says why in the reviewed words, with the status the relay refused with", () => {
    const once = counted({ reason: "training_declined", status: 403 });
    expect(failureFromPiError(RELAYED_403, once.claim), "PI_HOST_REFUSAL_SAYS_WHY").toEqual({
      errorClass: "host_refused",
      status: 403,
      message:
        "The host refused this model request. This chat holds Google results the owner chose not to send to this model provider, so nothing was sent; continue in a new chat, or choose Proceed when Brain asks again.",
    });
    expect(once.asked, "PI_CLAIM_ASKED_ONCE_WITH_THE_FAILURE").toEqual([RELAYED_403]);
    expect(
      failureFromPiError(RELAYED_403, () => ({ reason: "max_bytes_per_turn", status: 403 })),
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
      failureFromPiError(RELAYED_403, () => ({ reason: undefined, status: undefined })),
      "PI_HOST_REFUSAL_NO_CAUSE",
    ).toEqual({
      errorClass: "host_refused",
      status: 403,
      message: "The host refused this model request.",
    });
    // A provider's own failure is unchanged, whatever the relay refused earlier, and never asks the relay.
    const never = counted({ reason: "training_declined", status: 403 });
    expect(
      failureFromPiError(PROVIDER_400, never.claim),
      "PI_PROVIDER_FAILURE_NOT_A_HOST_REFUSAL",
    ).toEqual({ errorClass: "invalid_request", status: 400, message: PROVIDER_400 });
    expect(never.asked, "PI_CLAIM_NOT_ASKED_FOR_PROVIDER_TEXT").toEqual([]);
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

// #5612 items 63 and 64: each refusal's answer names that refusal, and pi's providers repeat its message, so a pi
// failure is bound to the refusal of its own request whatever was answered beside it, as Claude's is.
describe("a refusal the relay names", () => {
  /**
   * A real relay that refuses each model request at its dispatch boundary, as a turn's Google check does, reporting to
   * a turn's collector. Nothing reaches its upstream.
   */
  function refusingRelay() {
    const refusals = piRelayRefusals(undefined);
    const relay = startInferenceRelay({
      upstream: "http://127.0.0.1:9",
      routes: ANTHROPIC_INFERENCE_ROUTES,
      credentials: { "x-api-key": "sk-odysseus-fixture" },
      egress: {
        inference: () => {
          const controller = new AbortController();
          let outcome: string | undefined;
          return {
            admit: async () => true,
            prepare: () => ({ ok: true }),
            charge: () => ({ ok: true }),
            failure: () => undefined,
            dispatch() {
              outcome = "denied";
              controller.abort();
              return { ok: false, reason: "policy_denied" };
            },
            signal: controller.signal,
            outcome: () => outcome,
            reason: () => (outcome === "denied" ? "training_unconfirmed" : undefined),
            refusal: () => undefined,
            finish(value: string) {
              outcome ??= value;
            },
            mark() {},
            observeUsage() {},
          } as never;
        },
      },
      observe: refusals.observe,
    });
    return { relay, refusals };
  }
  const UNCONFIRMED =
    "The host refused this model request. This chat holds Google results the owner has not confirmed this model provider may receive, so nothing was sent; confirm on Brain's warning in a typed conversation, or continue in a new chat. If a typed conversation shows no warning, the results may come from an account no confirmation can cover, so continue in a new chat.";

  test("worded with its body or its message alone, a refusal's failure is bound to it after a request answered beside it", async () => {
    const { relay, refusals } = refusingRelay();
    try {
      const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const sent = request(
          { socketPath: relay.socketPath, method: "POST", path: "/v1/messages" },
          (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => resolve({ status: res.statusCode!, body }));
          },
        );
        sent.on("error", reject);
        sent.end("{}");
      });
      expect(answer.status).toBe(403);
      // A request answered beside it is forwarded: the refusal's failure is still its own.
      refusals.observe({ method: "POST", path: "/v1/messages", outcome: "forwarded", status: 200 });
      const message = JSON.parse(answer.body).error.message as string;
      const failures = createTurnFailureTracker((text) => refusals.refusal(text));
      failures.observe(assistantEnd("error", { errorMessage: `403 ${message}` }));
      expect(failures.failure(), "PI_NAMED_REFUSAL_BY_ITS_MESSAGE").toEqual({
        errorClass: "host_refused",
        status: 403,
        message: UNCONFIRMED,
      });
      // The same name again explains nothing more: it was spent.
      failures.observe(assistantEnd("error", { errorMessage: `403 ${answer.body}` }));
      expect(failures.failure(), "PI_NAMED_REFUSAL_SPENT").toEqual({
        errorClass: "unknown",
        status: 403,
        message: `403 ${answer.body}`,
      });
    } finally {
      relay.stop();
    }
  });

  // Offline, the installed pi-ai Anthropic provider against the real relay: its failure repeats the refusal's message,
  // name included, so the turn binds it.
  test("pi's installed Anthropic provider repeats the refusal's name, and its failure is bound to it", async () => {
    const { relay, refusals } = refusingRelay();
    const revoke = registerFixtureSocket(relay.socketPath);
    try {
      const result = await complete(
        {
          id: "claude-fixture",
          name: "Fixture",
          api: "anthropic-messages",
          provider: "anthropic",
          baseUrl: "http://localhost",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 1024,
        } as never,
        { messages: [{ role: "user", content: "Odysseus counts the ships.", timestamp: 1 }] },
        {
          apiKey: "brain-inference-relay-placeholder",
          fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
            fetch(input, { ...init, unix: relay.socketPath } as RequestInit)) as typeof fetch,
        } as never,
      );
      expect(result.stopReason, "PI_PROVIDER_FAILED_ON_THE_REFUSAL").toBe("error");
      expect(result.errorMessage, "PI_PROVIDER_REPEATS_REFUSAL_NAME").toMatch(
        /Inference network admission refused \(brain-refusal-[0-9a-f]{32}\)/,
      );
      expect(
        failureFromPiError(result.errorMessage, (text) => refusals.refusal(text)),
        "PI_PROVIDER_FAILURE_BOUND_TO_ITS_REFUSAL",
      ).toEqual({ errorClass: "host_refused", status: 403, message: UNCONFIRMED });
    } finally {
      revoke();
      relay.stop();
    }
  });
});

// #5612 item 86: a stream the relay ends itself reaches pi only as a broken connection. Offline, the installed pi-ai
// provider, reaching the real relay through the worker's loopback forwarder (`worker-entry.ts`), reports the runtime's
// words for a socket closed mid-answer, the same for the relay's stop and for a stream that broke upstream. The
// relay's own stop binds that failure as the host's; an upstream break keeps the provider's class.
describe("a stream the relay ends itself", () => {
  /** A real relay whose provider streams on, ended after its first chunk by the relay (`stop`) or by the provider. */
  function streamingRelay(ends: "stop" | "upstream") {
    const refusals = piRelayRefusals(undefined);
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(incoming) {
        await incoming.text();
        let pulled = 0;
        return new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (ends === "upstream" && pulled > 0) {
                controller.error(new Error("The provider's stream broke off."));
                return;
              }
              pulled++;
              controller.enqueue(
                new TextEncoder().encode('event: ping\ndata: {"type":"ping"}\n\n'),
              );
              await Bun.sleep(20);
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const relay = startInferenceRelay({
      upstream: `http://127.0.0.1:${provider.port}`,
      routes: ANTHROPIC_INFERENCE_ROUTES,
      credentials: { "x-api-key": "sk-odysseus-fixture" },
      egress: {
        inference: () => {
          const controller = new AbortController();
          let outcome: string | undefined,
            streaming = false,
            chunks = 0,
            spent = false;
          return {
            admit: async () => true,
            prepare: () => ({ ok: true }),
            charge: (count: number) => {
              if (ends !== "stop" || !streaming || count === 0) return { ok: true };
              // The answer's first chunk is within the allowance, the next is not.
              if (chunks++ === 0) return { ok: true };
              spent = true;
              outcome ??= "denied";
              return { ok: false, reason: "budget" };
            },
            failure: () => (spent ? { ok: false, reason: "budget" } : undefined),
            dispatch(send: () => void) {
              send();
              return { ok: true };
            },
            signal: controller.signal,
            outcome: () => outcome,
            reason: () => (spent ? "max_bytes_per_turn" : undefined),
            refusal: () => undefined,
            finish(value: string) {
              outcome ??= value;
            },
            mark(name: string) {
              if (name === "firstChunkMs") streaming = true;
            },
            observeUsage() {},
          } as never;
        },
      },
      observe: refusals.observe,
      forwarding: refusals.forwarding,
    });
    const revoke = registerFixtureSocket(relay.socketPath);
    // The worker's loopback route to the relay's socket, as `worker-entry.ts` builds it.
    const forward = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      async fetch(incoming) {
        const url = new URL(incoming.url);
        return fetch(`http://localhost${url.pathname}${url.search}`, {
          method: incoming.method,
          headers: incoming.headers,
          body: await incoming.arrayBuffer(),
          unix: relay.socketPath,
        } as RequestInit);
      },
    });
    return {
      refusals,
      baseUrl: `http://127.0.0.1:${forward.port}`,
      stop() {
        void forward.stop(true);
        revoke();
        relay.stop();
        void provider.stop(true);
      },
    };
  }

  test.each(["stop", "upstream"] as const)(
    "pi's installed Anthropic provider reports a broken connection, which the relay's stop alone binds (%s)",
    async (ends) => {
      const route = streamingRelay(ends);
      try {
        const result = await complete(
          {
            id: "claude-fixture",
            name: "Fixture",
            api: "anthropic-messages",
            provider: "anthropic",
            baseUrl: route.baseUrl,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 1024,
          } as never,
          { messages: [{ role: "user", content: "Odysseus counts the ships.", timestamp: 1 }] },
          { apiKey: "brain-inference-relay-placeholder" } as never,
        );
        expect(result.stopReason, `PI_PROVIDER_FAILED_ON_THE_BROKEN_STREAM ${ends}`).toBe("error");
        const reported = result.errorMessage ?? "";
        expect(reported, `PI_PROVIDER_REPORTS_A_CLOSED_SOCKET ${ends}`).toMatch(
          /^The socket connection was closed unexpectedly\b/,
        );
        expect(reported, `PI_PROVIDER_NEVER_READS_THE_RELAYS_WORDS ${ends}`).not.toContain(
          "Inference",
        );
        const failures = createTurnFailureTracker((text) => route.refusals.refusal(text));
        failures.observe(assistantEnd("error", { errorMessage: reported }));
        expect(failures.failure(), `PI_BROKEN_STREAM_CLASS ${ends}`).toEqual(
          ends === "stop"
            ? {
                errorClass: "host_refused",
                message:
                  "The host refused this model request (the turn's network byte limit was reached).",
              }
            : { errorClass: "unknown", message: reported },
        );
        // A stop explains one failure: the same words again are the provider's.
        failures.observe(assistantEnd("error", { errorMessage: reported }));
        expect(failures.failure(), `PI_STOP_SPENT_BY_ITS_FAILURE ${ends}`).toEqual({
          errorClass: "unknown",
          message: reported,
        });
      } finally {
        route.stop();
      }
    },
  );

  test("a broken connection is asked about once, and other provider text never asks for a stop", () => {
    const asked: string[] = [];
    const claim = (text: string) => {
      asked.push(text);
      return { reason: "max_bytes_per_turn", status: undefined };
    };
    const broken =
      "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
    expect(failureFromPiError(broken, claim), "PI_BROKEN_STREAM_BOUND_BY_ITS_CLAIM").toEqual({
      errorClass: "host_refused",
      message: "The host refused this model request (the turn's network byte limit was reached).",
    });
    expect(asked, "PI_BROKEN_STREAM_ASKED_ONCE").toEqual([broken]);
    asked.length = 0;
    failureFromPiError("Connection error.", claim);
    failureFromPiError(`An earlier step failed: ${broken}`, claim);
    expect(asked, "PI_OTHER_WORDS_NEVER_ASK_FOR_A_STOP").toEqual([]);
  });
});

// #5612 items 25 and 47: what one worker's relay refused, as the turn's failure reads it, and the WARN for a refusal
// whose audit line may be missing.
describe("piRelayRefusals", () => {
  /** A relay refusal as pi's providers word it, naming no refusal's identity. */
  const RELAYED =
    'OpenAI API error (403): {"type":"brain_inference_refused","message":"Inference network admission refused"}';
  const refused = {
    method: "POST",
    path: "/v1/responses",
    outcome: "refused" as const,
    status: 403,
    reason: "Inference network admission refused",
  };

  test("names the one cause and status, and none when causes conflict", () => {
    const refusals = piRelayRefusals(undefined);
    expect(refusals.refusal(RELAYED), "PI_RELAY_NO_REFUSAL_YET").toBeUndefined();
    refusals.observe({ method: "POST", path: "/v1/responses", outcome: "forwarded", status: 200 });
    expect(refusals.refusal(RELAYED), "PI_RELAY_FORWARDED_IS_NO_REFUSAL").toBeUndefined();
    refusals.observe({ ...refused, denialReason: "training_unconfirmed" });
    expect(refusals.refusal(RELAYED), "PI_RELAY_ONE_CAUSE").toEqual({
      reason: "training_unconfirmed",
      status: 403,
    });
    refusals.observe({ ...refused, denialReason: "training_unconfirmed" });
    refusals.observe({ ...refused, status: 499, denialReason: "client_disconnected" });
    expect(refusals.refusal(RELAYED), "PI_RELAY_CONFLICTING_CAUSES_NAME_NONE").toEqual({
      reason: undefined,
      status: undefined,
    });
  });

  // #5612 item 64: pi binds a refusal to a failure by Claude's rule, shared through the relay
  // (`InferenceRefusalEvidence`). A refusal is spent by the failure it explains, and a failure in the relay's words after
  // a forwarded provider error keeps the provider's class.
  const PROVIDER_401 =
    '401 {"type":"error","error":{"type":"brain_inference_refused","message":"Inference request refused"}}';
  test("a refused request and then a forwarded provider error in the relay's words: the provider's class", () => {
    const refusals = piRelayRefusals(undefined);
    const failures = createTurnFailureTracker((text) => refusals.refusal(text));
    refusals.observe({ ...refused, denialReason: "training_unconfirmed" });
    refusals.observe({ method: "POST", path: "/v1/responses", outcome: "forwarded", status: 401 });
    failures.observe(assistantEnd("error", { errorMessage: PROVIDER_401 }));
    expect(failures.failure(), "PI_REFUSED_THEN_PROVIDER_ERROR_KEEPS_PROVIDER_CLASS").toEqual({
      errorClass: "authentication_failed",
      status: 401,
      message: PROVIDER_401,
    });
    // #5612 item 79: that failure spent the ambiguity, so the relay still binds the next refusal to its own failure.
    refusals.observe({ ...refused, denialReason: "training_unconfirmed" });
    failures.observe(assistantEnd("error", { errorMessage: RELAYED }));
    expect(failures.failure(), "PI_REFUSAL_AFTER_THE_PROVIDER_ERROR_BOUND").toMatchObject({
      errorClass: "host_refused",
      status: 403,
    });
  });

  test("a refusal explains one failure: a later failure in the relay's words with no other refusal is the provider's", () => {
    const refusals = piRelayRefusals(undefined);
    const failures = createTurnFailureTracker((text) => refusals.refusal(text));
    refusals.observe({ ...refused, denialReason: "training_unconfirmed" });
    failures.observe(assistantEnd("error", { errorMessage: RELAYED }));
    expect(failures.failure(), "PI_REFUSAL_EXPLAINS_ITS_FAILURE").toEqual({
      errorClass: "host_refused",
      status: 403,
      message:
        "The host refused this model request. This chat holds Google results the owner has not confirmed this model provider may receive, so nothing was sent; confirm on Brain's warning in a typed conversation, or continue in a new chat. If a typed conversation shows no warning, the results may come from an account no confirmation can cover, so continue in a new chat.",
    });
    failures.observe(assistantEnd("error", { errorMessage: RELAYED }));
    expect(failures.failure(), "PI_REFUSAL_SPENT_BY_ITS_FAILURE").toEqual({
      errorClass: "unknown",
      message: RELAYED,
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

// #5612 F1 review F3: a live pi turn binds a refusal in any of the relay's messages by the identity its failure
// repeats, whether pi's provider keeps the relay's body or its message alone, so a replay reads each of them too: the
// host's refusal in the reviewed words, never the identity. A refusal with no cause replays exactly as it failed live,
// the equality the host's durable failure record needs before it keeps the live failure (`FailureReplay`,
// `packages/ui-server/src/ws/turn-failures.ts`).
describe("every relay refusal a live pi turn binds replays as the host's refusal", () => {
  const NAME = `brain-refusal-${"0b".repeat(16)}`;
  const refusalBody = (message: string) =>
    JSON.stringify({
      type: "error",
      error: { type: "brain_inference_refused", message: `${message} (${NAME})` },
    });
  test.each(
    INFERENCE_REFUSAL_MESSAGES.flatMap((message) => [
      [message, `403 ${message} (${NAME})`],
      [message, `403 ${refusalBody(message)}`],
      [message, `OpenAI API error (403): ${refusalBody(message)}`],
    ]),
  )("a live refusal in the relay's words %s replays as it failed: %s", (_, text) => {
    const refusals = piRelayRefusals(undefined);
    refusals.observe({
      method: "POST",
      path: "/v1/messages",
      outcome: "refused",
      status: 403,
      reason: "Inference request refused",
      refusal: NAME,
    });
    const live = failureFromPiError(text, (claimed) => refusals.refusal(claimed));
    expect(live, `PI_LIVE_BINDS_THE_REFUSAL ${text}`).toEqual({
      errorClass: "host_refused",
      status: 403,
      message: "The host refused this model request.",
    });
    const [, replayed] = normalizeMessages([
      { role: "user", content: "Continue", timestamp: 1 } as unknown as AgentMessage,
      {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: text,
        model: "m",
        usage: {},
        timestamp: 2,
      } as unknown as AgentMessage,
    ]);
    expect(replayed!.failure, `PI_REPLAY_READS_WHAT_LIVE_BINDS ${text}`).toEqual(live);
    expect(JSON.stringify(replayed), `PI_REPLAY_SHOWS_NO_IDENTITY ${text}`).not.toContain(
      "brain-refusal-",
    );
  });

  // The words, not the identity alone: a provider's error that repeats an identity without the relay's message is the
  // provider's, and the turn's relay is not asked.
  test("an identity without the relay's words is the provider's", () => {
    const refusals = piRelayRefusals(undefined);
    refusals.observe({
      method: "POST",
      path: "/v1/messages",
      outcome: "refused",
      status: 403,
      reason: "Inference request refused",
      refusal: NAME,
    });
    const text = `401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key (${NAME})"}}`;
    expect(
      failureFromPiError(text, (claimed) => refusals.refusal(claimed)),
      "PI_LIVE_IDENTITY_WITHOUT_RELAY_WORDS",
    ).toEqual({ errorClass: "authentication_failed", status: 401, message: text });
  });
});

// #5612 F1 review F1: the relay's socket is in the worker, so a tool can obtain a refusal and its output can carry the
// refusal's identity into the next request pi sends the provider, whose error could repeat it. The request that
// carries it upstream retires it: that provider failure keeps the provider's class.
describe("a refusal's identity carried to the provider", () => {
  test.each(["as printed", "behind a JSON escape"] as const)(
    "carried %s, a provider failure that repeats it keeps the provider's class",
    async (carried) => {
      const refusals = piRelayRefusals(undefined);
      let name = "";
      const provider = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(incoming) {
          await incoming.text();
          return Response.json(
            {
              type: "error",
              error: {
                type: "authentication_error",
                message: `Only inference requests are relayed (${name})`,
              },
            },
            { status: 401 },
          );
        },
      });
      const relay = startInferenceRelay({
        upstream: `http://127.0.0.1:${provider.port}`,
        routes: ANTHROPIC_INFERENCE_ROUTES,
        credentials: { "x-api-key": "sk-odysseus-fixture" },
        observe: refusals.observe,
        forwarding: refusals.forwarding,
      });
      const exchange = (method: string, body?: string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const sent = request(
            { socketPath: relay.socketPath, method, path: "/v1/messages" },
            (res) => {
              let text = "";
              res.on("data", (chunk) => (text += chunk));
              res.on("end", () => resolve({ status: res.statusCode!, body: text }));
            },
          );
          sent.on("error", reject);
          sent.end(body);
        });
      try {
        const refused = await exchange("GET");
        expect(refused.status, "a tool's request was refused").toBe(405);
        const printed = JSON.parse(refused.body).error.message as string;
        name = /brain-refusal-[0-9a-f]{32}/.exec(printed)![0];
        const hex = name.slice(-32);
        const content =
          carried === "as printed"
            ? JSON.stringify(`The tool printed: ${printed}`)
            : `"brain-refusal-${hex.slice(0, 16)}\\u00${hex.charCodeAt(16).toString(16)}${hex.slice(17)}"`;
        const answer = await exchange(
          "POST",
          `{"messages":[{"role":"user","content":${content}}]}`,
        );
        expect(answer.status, "the provider failed the request that carried it").toBe(401);
        const text = `401 ${answer.body}`;
        expect(
          failureFromPiError(text, (claimed) => refusals.refusal(claimed)),
          `PI_CARRIED_IDENTITY_KEEPS_PROVIDER_CLASS ${carried}`,
        ).toEqual({ errorClass: "authentication_failed", status: 401, message: text });
      } finally {
        relay.stop();
        void provider.stop(true);
      }
    },
  );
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
