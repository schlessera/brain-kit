import { usageEvents } from "./helpers/usage-events.js";
import { mockWorkerHostForSdkStream } from "./helpers/worker-host.js";
// A turn whose model call failed ends on a terminal frame that says so, with
// the failure's class, its status where the runtime stated one, and its text
// (#575). Every case runs the real turn runner and stream adapter against a
// recorded-shape SDK sequence (tests/fixtures/api-failures.ts); nothing here
// needs a key or the network.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import type { Options, SDKMessage, query } from "@anthropic-ai/claude-agent-sdk";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { SUBSCRIPTION_AUTH_INSTRUCTIONS } from "@schlessera/brain-ui-sdk/server";

import { createClaudeBackend } from "../src/backend";
import { defineProfiles } from "../src/profiles";
import { USAGE_LIMIT_PREFIXES } from "../src/usage-limit";
import { StreamAdapter } from "../src/stream-adapter";
import {
  INVALID_TOKEN_TEXT,
  NOT_LOGGED_IN_TEXT,
  OVERLOADED_TEXT,
  PARTIAL_ANSWER,
  ERROR_RESULT_THROW,
  SESSION,
  UNSUPPORTED_MODEL_TEXT,
  answered,
  assistantErrorOnly,
  invalidOAuthToken,
  notLoggedIn,
  overloadedMidAnswer,
  unsupportedModel,
  unsupportedModelError,
} from "./fixtures/api-failures";

/** A placeholder key the keyed profile reads; the replayed runtime never sends it. */
const KEY_ENV = "API_FAILURE_TEST_KEY";

const temps: string[] = [];
afterEach(() => {
  delete process.env[KEY_ENV];
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function replay(sequence: SDKMessage[], thenThrow?: string): typeof query {
  return ((_params: { options?: Options }) =>
    (async function* () {
      yield* sequence;
      if (thenThrow) throw new Error(thenThrow);
    })()) as unknown as typeof query;
}

async function runTurn(
  sequence: SDKMessage[],
  billing?: "api",
  thenThrow?: string,
): Promise<ServerMessage[]> {
  const brainPath = mkdtempSync(join(tmpdir(), "api-failure-"));
  temps.push(brainPath);
  const backend = createClaudeBackend({
    brainPath,
    queryFn: replay(sequence, thenThrow),
    ...(billing
      ? {
          profiles: defineProfiles([
            { id: "keyed", label: "Keyed", model: "claude-opus-5-5", apiKeyEnv: KEY_ENV },
          ]),
        }
      : {}),
  });
  if (billing) process.env[KEY_ENV] = "placeholder";
  const frames: ServerMessage[] = [];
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

/** Every frame that carries a failure, whatever its type. */
const failureFrames = (frames: ServerMessage[]) =>
  frames.filter((frame) => (frame as { failure?: unknown }).failure !== undefined);

function terminal(frames: ServerMessage[]) {
  const last = frames.at(-1);
  expect(last?.type).toBe("result");
  if (last?.type !== "result") throw new Error("no terminal result");
  expect(frames.filter((frame) => frame.type === "result")).toHaveLength(1);
  return last;
}

describe("a failed model call ends the turn as a failure", () => {
  test("a success result with is_error reports the class, status and text, once", async () => {
    const frames = await runTurn(unsupportedModel);
    const result = terminal(frames);
    expect(result.outcome).toBe("error");
    expect(result.isError).toBe(true);
    expect(result.outcomeDetail).toBe("api_error");
    expect(result.failure).toEqual({
      errorClass: "invalid_request",
      status: 400,
      message: UNSUPPORTED_MODEL_TEXT,
    });
    expect(failureFrames(frames)).toHaveLength(1);
    // The runtime's error text is the failure, not something the model said.
    expect(frames.filter((frame) => frame.type === "text_delta")).toHaveLength(0);
  });

  test("the SDK throwing after its error result, as recorded, adds no frame", async () => {
    const frames = await runTurn(unsupportedModel, undefined, ERROR_RESULT_THROW);
    const result = terminal(frames);
    expect(result.failure).toEqual({
      errorClass: "invalid_request",
      status: 400,
      message: UNSUPPORTED_MODEL_TEXT,
    });
    expect(frames.filter((frame) => frame.type === "error")).toHaveLength(0);
    expect(failureFrames(frames)).toHaveLength(1);
  });

  test("an auth failure after retries: retries shown live, then the subscription's instruction", async () => {
    const frames = await runTurn(invalidOAuthToken);
    const retries = frames.filter((frame) => frame.type === "status" && frame.retry);
    expect(retries.map((frame) => frame.type === "status" && frame.retry)).toEqual([
      {
        attempt: 1,
        maxAttempts: 10,
        delayMs: 500,
        errorClass: "authentication_failed",
        status: 401,
      },
      {
        attempt: 2,
        maxAttempts: 10,
        delayMs: 1000,
        errorClass: "authentication_failed",
        status: 401,
      },
    ]);
    expect(retries[0]?.type === "status" && retries[0].detail).toBe(
      "Retrying (attempt 1 of 10) in 500ms after authentication_failed, HTTP 401",
    );
    const result = terminal(frames);
    // The retries come before the terminal frame, never after it.
    expect(frames.indexOf(retries[1]!)).toBeLessThan(frames.indexOf(result));
    expect(result.failure).toEqual({
      errorClass: "authentication_failed",
      status: 401,
      message: INVALID_TOKEN_TEXT,
      authAction: "relogin",
      attempts: 2,
    });
    expect(failureFrames(frames)).toHaveLength(1);
  });

  test("a synthetic usage-limit stop overrides success with or without the error field", async () => {
    const text = "You've hit your weekly limit · resets July 12";
    for (const error of [undefined, "rate_limit"]) {
      const assistant = {
        type: "assistant",
        session_id: SESSION,
        parent_tool_use_id: null,
        error,
        message: { model: "<synthetic>", content: [{ type: "text", text }] },
      } as SDKMessage;
      const event = {
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", resetsAt: 1_790_848_800 },
      } as SDKMessage;
      const frames = await runTurn([event, assistant, answered.at(-1)!]);
      const result = terminal(frames);
      expect(result.outcome).toBe("error");
      expect(result.isError).toBe(true);
      expect(result.failure).toEqual({
        errorClass: "rate_limit",
        message: text,
        resetsAt: 1_790_848_800_000,
      });
      expect(frames.filter((frame) => frame.type === "text_delta")).toEqual([]);
      expect(failureFrames(frames)).toHaveLength(1);
    }
  });

  test("every usage prefix fails live, including truncated streams and is_error results", async () => {
    for (const text of USAGE_LIMIT_PREFIXES) {
      const assistant = {
        type: "assistant",
        session_id: SESSION,
        message: { model: "<synthetic>", content: [{ type: "text", text }] },
      } as SDKMessage;
      for (const ending of [
        [],
        [answered.at(-1)!],
        [{ ...answered.at(-1)!, is_error: true } as SDKMessage],
      ]) {
        const result = terminal(await runTurn([assistant, ...ending]));
        expect(result.outcome).toBe("error");
        expect(result.failure).toEqual({ errorClass: "rate_limit", message: text });
      }
    }
  });

  test("usage warnings, ordinary answers, child limits and aborted requests keep success", async () => {
    for (const [model, text, parent] of [
      ["<synthetic>", "You've used 90% of your limit", null],
      ["<synthetic>", "You're close to your limit", null],
      ["<synthetic>", "You're now using extra usage", null],
      ["<synthetic>", "No response requested.", null],
      ["<synthetic>", "API Error: Request was aborted.", null],
      ["claude-opus-5-5", "You've hit your weekly limit", null],
      ["<synthetic>", "You've hit your weekly limit", "child-tool"],
    ]) {
      const assistant = {
        type: "assistant",
        session_id: SESSION,
        parent_tool_use_id: parent,
        message: { model, content: [{ type: "text", text }] },
      } as SDKMessage;
      const result = terminal(await runTurn([assistant, answered.at(-1)!]));
      expect(result.outcome).toBe("success");
      expect(result.failure).toBeUndefined();
    }
  });

  test("a usage-limit failure invents no reset from warnings or invalid observations", async () => {
    for (const info of [
      { status: "allowed", resetsAt: 1_790_848_800 },
      { status: "allowed_warning", resetsAt: 1_790_848_800 },
      { status: "rejected" },
      { status: "rejected", resetsAt: -1 },
      { status: "rejected", resetsAt: "1790848800" },
    ]) {
      const text = "You've hit your weekly limit";
      const assistant = {
        type: "assistant",
        session_id: SESSION,
        message: { model: "<synthetic>", content: [{ type: "text", text }] },
      } as SDKMessage;
      const event = { type: "rate_limit_event", rate_limit_info: info } as SDKMessage;
      const result = terminal(await runTurn([assistant, event, answered.at(-1)!]));
      expect(result.failure).toEqual({ errorClass: "rate_limit", message: text });
    }
  });

  test("a rejected subscription limit keeps its reported reset as epoch milliseconds", async () => {
    const seconds = 1_790_848_800;
    const event = {
      type: "rate_limit_event",
      session_id: SESSION,
      rate_limit_info: { status: "rejected", resetsAt: seconds },
    } as unknown as SDKMessage;
    const result = terminal(await runTurn([event, ...assistantErrorOnly]));
    expect(result.failure?.resetsAt).toBe(seconds * 1000);
    expect(result.failure?.attempts).toBeUndefined();
  });

  test("a rejected reset and retries remain on the SDK result when observed after the assistant error", async () => {
    const adapter = new StreamAdapter();
    adapter.adapt(invalidOAuthToken[3]!);
    adapter.adapt(invalidOAuthToken[1]!);
    adapter.adapt(invalidOAuthToken[1]!); // Count reported retries, even when numbering restarts.
    adapter.adapt({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: 1_790_848_800 },
    } as SDKMessage);
    const result = terminal(adapter.adapt(invalidOAuthToken.at(-1)!));
    expect(result.failure?.attempts).toBe(2);
    expect(result.failure?.resetsAt).toBe(1_790_848_800_000);
  });

  test("a resumed backend does not carry observations into its next turn", async () => {
    const brainPath = mkdtempSync(join(tmpdir(), "retry-observations-"));
    temps.push(brainPath);
    const sequences = [
      [
        {
          type: "rate_limit_event",
          rate_limit_info: { status: "rejected", resetsAt: 1_790_848_800 },
        },
        ...invalidOAuthToken,
      ],
      notLoggedIn,
      answered,
    ];
    const queryFn = (() =>
      (async function* () {
        yield* sequences.shift()!;
      })()) as unknown as typeof query;
    const backend = createClaudeBackend({ brainPath, queryFn });
    const failures = [];
    for (let i = 0; i < 3; i++) {
      const frames: ServerMessage[] = [];
      await backend.startTurn({
        prompt: "Test",
        ...(i ? { sessionId: SESSION } : {}),
        signal: new AbortController().signal,
        bridge: {
          emit: (frame) => frames.push(frame),
          requestPermission: async () => ({ behavior: "allow" }),
        },
      });
      failures.push(terminal(frames).failure);
    }
    expect(failures[0]?.attempts).toBe(2);
    expect(failures[0]?.resetsAt).toBe(1_790_848_800_000);
    expect(failures[1]?.message).toBe(NOT_LOGGED_IN_TEXT);
    expect(failures[1]?.attempts).toBeUndefined();
    expect(failures[1]?.resetsAt).toBeUndefined();
    expect(failures[2]).toBeUndefined();
  });

  test("allowed or unreadable reset observations never invent a cooldown", async () => {
    for (const info of [
      { status: "allowed", resetsAt: 1_790_848_800 },
      { status: "allowed_warning", resetsAt: 1_790_848_800 },
      { status: "rejected" },
      { status: "rejected", resetsAt: "1790848800" },
      { status: "rejected", resetsAt: -1 },
      { status: "rejected", resetsAt: Number.MAX_SAFE_INTEGER },
    ]) {
      const event = {
        type: "rate_limit_event",
        session_id: SESSION,
        rate_limit_info: info,
      } as unknown as SDKMessage;
      const result = terminal(await runTurn([event, ...assistantErrorOnly]));
      expect(result.failure?.message).toBe("API Error: 429 Rate limited.");
      expect(result.failure?.resetsAt).toBeUndefined();
    }
  });

  test("retry observations survive a truncated stream and are absent on a later turn", async () => {
    const result = terminal(await runTurn([...invalidOAuthToken.slice(0, -1)]));
    expect(result.failure?.attempts).toBe(2);
    expect(terminal(await runTurn(notLoggedIn)).failure?.attempts).toBeUndefined();
    expect(terminal(await runTurn(answered)).failure).toBeUndefined();
  });

  test("no credential at all: no status is invented", async () => {
    const result = terminal(await runTurn(notLoggedIn));
    expect(result.failure).toEqual({
      errorClass: "authentication_failed",
      message: NOT_LOGGED_IN_TEXT,
      authAction: "relogin",
    });
    expect("status" in result.failure!).toBe(false);
  });

  test("a profile billing its own key gets no subscription instruction", async () => {
    const result = terminal(await runTurn(invalidOAuthToken, "api"));
    expect(result.failure?.errorClass).toBe("authentication_failed");
    expect(result.failure?.authAction).toBeUndefined();
  });

  test("a partial answer survives; the status comes from the result; usage comes from its completed responses once", async () => {
    const frames = await runTurn([
      ...overloadedMidAnswer.slice(0, -1),
      ...usageEvents(SESSION, "claude-sonnet-4-6", 12, 4),
      overloadedMidAnswer.at(-1)!,
    ]);
    expect(
      frames
        .filter((frame) => frame.type === "text_delta")
        .map((frame) => frame.type === "text_delta" && frame.text),
    ).toEqual([PARTIAL_ANSWER]);
    const result = terminal(frames);
    expect(result.failure).toEqual({
      errorClass: "server_error",
      status: 529,
      message: OVERLOADED_TEXT,
    });
    expect(result.costUsd).toBeUndefined();
    expect(result.usage?.inputTokens).toBe(12);
    expect(result.usage?.outputTokens).toBe(4);
    expect(frames.filter((frame) => frame.type === "result" && frame.usage)).toHaveLength(1);
  });

  test("an API-error message with no result still reaches the terminal frame", async () => {
    const frames = await runTurn(assistantErrorOnly);
    const result = terminal(frames);
    expect(result.outcome).toBe("error");
    expect(result.failure).toEqual({
      errorClass: "rate_limit",
      status: 429,
      message: "API Error: 429 Rate limited.",
    });
    expect(failureFrames(frames)).toHaveLength(1);
  });

  test("an answered turn carries no failure", async () => {
    const result = terminal(await runTurn(answered));
    expect(result.outcome).toBe("success");
    expect(result.failure).toBeUndefined();
  });
});

describe("host inference refusals", () => {
  test("a known host cause is included, and an unknown cause is not invented", () => {
    for (const [reason, detail] of [
      ["safety_changed", " (safety changed during admission)"],
      ["unrecognized", ""],
    ]) {
      const adapter = new StreamAdapter(undefined, {
        subscriptionAuth: true,
        claimRelayRefusal: () => ({ reason }),
      });
      adapter.adapt({
        ...(unsupportedModelError as object),
        error: "authentication_failed",
        message: {
          content: [
            {
              type: "text",
              text: 'API Error: 403 {"type":"error","error":{"type":"brain_inference_refused","message":"Inference request refused"}}',
            },
          ],
        },
      } as SDKMessage);
      expect(adapter.pendingFailure()).toEqual({
        errorClass: "host_refused",
        status: 403,
        message: `The host refused this model request${detail}.`,
      });
    }
  });

  // #5612 item 17: a model request refused because the chat holds Google results says why, in the reviewed words the
  // lent web model's refusal shares.
  test("a Google training refusal says why, one reviewed sentence per reason", () => {
    const why: Record<string, string> = {
      training_unconfirmed:
        "This chat holds Google results the owner has not confirmed this model provider may receive, so nothing was sent; confirm on Brain's warning in a typed conversation, or continue in a new chat. If a typed conversation shows no warning, the results may come from an account no confirmation can cover, so continue in a new chat.",
      training_declined:
        "This chat holds Google results the owner chose not to send to this model provider, so nothing was sent; continue in a new chat, or choose Proceed when Brain asks again.",
      training_recipient_unknown:
        "This chat holds Google results, and the host could not tell which model provider this request would reach, so nothing was sent; try again, or continue in a new chat.",
      training_record_unavailable:
        "This chat may hold Google results, and the host could not read its record of them or the owner's confirmations, so nothing was sent; try again.",
      inference_admission_unavailable:
        "The host could not check whether this request carries Google results this chat holds, so nothing was sent; try again.",
    };
    for (const [reason, sentence] of Object.entries(why)) {
      const adapter = new StreamAdapter(undefined, {
        subscriptionAuth: true,
        claimRelayRefusal: () => ({ reason }),
      });
      adapter.adapt({
        ...(unsupportedModelError as object),
        error: "authentication_failed",
        message: {
          content: [
            {
              type: "text",
              text: 'API Error: 403 {"type":"error","error":{"type":"brain_inference_refused","message":"Inference request refused"}}',
            },
          ],
        },
      } as SDKMessage);
      expect(adapter.pendingFailure(), `HOST_REFUSAL_SAYS_WHY ${reason}`).toEqual({
        errorClass: "host_refused",
        status: 403,
        message: `The host refused this model request. ${sentence}`,
      });
    }
  });

  // #5612 item 50: the relay's refusal text is text a provider can return too. A live turn's failure is the host's
  // refusal only when the turn's own relay observed refusing a request; the text alone keeps the provider's handling,
  // its auth failure reported as one.
  test("a runtime error that only reads as the relay's refusal, with no refusal its relay observed, is the provider's", () => {
    const texts = [
      'API Error: 403 {"type":"error","error":{"type":"brain_inference_refused","message":"Inference request refused"}}',
      "Failed to authenticate. API Error: 403 Inference network admission refused",
      "API Error: 499 Inference request cancelled",
      "Inference egress limit exceeded",
    ];
    for (const text of texts)
      for (const [label, options] of [
        ["no relay", {}],
        ["a relay that refused nothing", { claimRelayRefusal: () => undefined }],
      ] as const) {
        const activity: unknown[] = [];
        const adapter = new StreamAdapter((event) => activity.push(event), {
          subscriptionAuth: true,
          ...options,
        });
        adapter.adapt({
          ...(unsupportedModelError as object),
          error: "authentication_failed",
          message: { content: [{ type: "text", text }] },
        } as SDKMessage);
        expect(
          adapter.pendingFailure()?.errorClass,
          `LIVE_RELAY_TEXT_WITHOUT_EVIDENCE_KEEPS_PROVIDER_CLASS ${label}: ${text}`,
        ).toBe("authentication_failed");
        expect(
          adapter.pendingFailure()?.message,
          `LIVE_RELAY_TEXT_WITHOUT_EVIDENCE_KEEPS_PROVIDER_TEXT ${label}: ${text}`,
        ).toBe(text);
        expect(activity, `LIVE_RELAY_TEXT_WITHOUT_EVIDENCE_REPORTS_AUTH ${label}: ${text}`).toEqual(
          [{ kind: "auth_failure", errorClass: "authentication_failed", message: text }],
        );
      }
  });

  // The relay's observation alone is no refusal either: the runtime's error must be the relay's own text.
  test("a relay refusal does not make another runtime error the host's", () => {
    let claims = 0;
    const adapter = new StreamAdapter(undefined, {
      subscriptionAuth: true,
      claimRelayRefusal: () => {
        claims++;
        return { reason: "safety_changed" };
      },
    });
    adapter.adapt({
      ...(unsupportedModelError as object),
      error: "authentication_failed",
      message: { content: [{ type: "text", text: INVALID_TOKEN_TEXT }] },
    } as SDKMessage);
    expect(adapter.pendingFailure()?.errorClass, "RELAY_EVIDENCE_NEEDS_RELAY_TEXT").toBe(
      "authentication_failed",
    );
    // #5612 item 55: the relay's refusal is spent only on a failure in its words.
    expect(claims, "RELAY_EVIDENCE_NOT_SPENT_ON_PROVIDER_TEXT").toBe(0);
  });

  // #5612 item 55: a refusal explains one failure. The API-error message and the result that ends the turn on it are
  // that one failure: the relay is asked once, and both name the host's refusal.
  test("one failure asks the relay once, and its result keeps the answer its message got", () => {
    let claims = 0;
    const adapter = new StreamAdapter(undefined, {
      subscriptionAuth: true,
      claimRelayRefusal: () =>
        claims++ === 0 ? { reason: "training_record_unavailable" } : undefined,
    });
    const text =
      'API Error: 403 {"type":"error","error":{"type":"brain_inference_refused","message":"Inference request refused"}}';
    adapter.adapt({
      ...(unsupportedModelError as object),
      error: "authentication_failed",
      message: { content: [{ type: "text", text }] },
    } as SDKMessage);
    const result = terminal(
      adapter.adapt({
        ...answered.at(-1)!,
        is_error: true,
        result: text,
        api_error_status: 403,
      } as SDKMessage),
    );
    expect(claims, "ONE_FAILURE_CLAIMS_ONCE").toBe(1);
    expect(result.failure?.errorClass, "ONE_FAILURE_RESULT_KEEPS_HOST_REFUSAL").toBe(
      "host_refused",
    );
    expect(result.failure, "ONE_FAILURE_RESULT_MATCHES_MESSAGE").toEqual(adapter.pendingFailure()!);
  });

  // #5612 item 55: a failure the relay cannot attribute keeps the provider's classification, and a refusal observed
  // after it is no evidence for it: neither its message nor its result asks the relay again.
  test("a failure the relay cannot attribute asks once, and its result stays the provider's", () => {
    let claims = 0;
    const activity: unknown[] = [];
    const adapter = new StreamAdapter((event) => activity.push(event), {
      subscriptionAuth: true,
      claimRelayRefusal: () => (claims++ === 0 ? undefined : { reason: "training_unconfirmed" }),
    });
    const text =
      'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"brain_inference_refused","message":"Inference request refused"}}';
    adapter.adapt({
      ...(unsupportedModelError as object),
      error: "authentication_failed",
      message: { content: [{ type: "text", text }] },
    } as SDKMessage);
    const result = terminal(
      adapter.adapt({
        ...answered.at(-1)!,
        is_error: true,
        result: text,
        api_error_status: 401,
      } as SDKMessage),
    );
    expect(claims, "UNATTRIBUTED_FAILURE_CLAIMS_ONCE").toBe(1);
    expect(result.failure?.errorClass, "UNATTRIBUTED_RESULT_KEEPS_PROVIDER_CLASS").toBe(
      "authentication_failed",
    );
    expect(
      activity.filter((event) => (event as { kind: string }).kind === "auth_failure"),
      "UNATTRIBUTED_FAILURE_REPORTS_AUTH_ONCE",
    ).toEqual([{ kind: "auth_failure", errorClass: "authentication_failed", message: text }]);
  });

  // #5612 item 55: a result with no API-error message before it is the one failure the relay is asked about.
  test("a result in the relay's words with no message before it asks the relay once", () => {
    let claims = 0;
    const adapter = new StreamAdapter(undefined, {
      subscriptionAuth: true,
      claimRelayRefusal: () => {
        claims++;
        return { reason: undefined };
      },
    });
    const result = terminal(
      adapter.adapt({
        ...answered.at(-1)!,
        is_error: true,
        result: "API Error: 403 Inference request refused",
        api_error_status: 403,
      } as SDKMessage),
    );
    expect(claims, "RESULT_ONLY_CLAIMS_ONCE").toBe(1);
    expect(result.failure, "RESULT_ONLY_HOST_REFUSAL").toEqual({
      errorClass: "host_refused",
      status: 403,
      message: "The host refused this model request.",
    });
  });

  test.each([403, 499])(
    "relay %i overrides the runtime auth class without auth activity",
    (status) => {
      const activity: unknown[] = [];
      const adapter = new StreamAdapter((event) => activity.push(event), {
        subscriptionAuth: true,
        // The turn's relay refused a request (#5612 item 50), with no cause it could name.
        claimRelayRefusal: () => ({ reason: undefined }),
      });
      adapter.adapt({
        ...(unsupportedModelError as object),
        error: "authentication_failed",
        message: {
          model: "<synthetic>",
          content: [
            {
              type: "text",
              text: `Failed to authenticate. API Error: ${status} Inference network admission refused`,
            },
          ],
        },
      } as SDKMessage);
      expect(adapter.pendingFailure()).toEqual({
        errorClass: "host_refused",
        status,
        message: "The host refused this model request.",
      });
      expect(activity).toEqual([]);
      const result = terminal(adapter.adapt({ ...answered.at(-1)!, is_error: true } as SDKMessage));
      expect(result.failure).toEqual(adapter.pendingFailure()!);
    },
  );
});

describe("StreamAdapter failure detection", () => {
  const result = (fields: Record<string, unknown>) =>
    ({
      type: "result",
      session_id: SESSION,
      duration_ms: 1,
      num_turns: 1,
      modelUsage: {},
      ...fields,
    }) as unknown as SDKMessage;

  test("an error subtype with no API error before it carries no failure", () => {
    const out = new StreamAdapter().adapt(
      result({ subtype: "error_max_turns", is_error: true, total_cost_usd: 0 }),
    );
    const frame = out.find((f) => f.type === "result");
    expect(frame?.type === "result" && frame.outcomeDetail).toBe("max_turns");
    expect(frame?.type === "result" && frame.failure).toBeUndefined();
  });

  test("an error subtype after an API error carries that failure", () => {
    const adapter = new StreamAdapter();
    adapter.adapt(unsupportedModelError);
    const out = adapter.adapt(
      result({ subtype: "error_during_execution", is_error: true, errors: [] }),
    );
    const frame = out.find((f) => f.type === "result");
    expect(frame?.type === "result" && frame.failure).toEqual({
      errorClass: "invalid_request",
      status: 400,
      message: UNSUPPORTED_MODEL_TEXT,
    });
  });

  test("a result with is_error and no API-error message before it: class unknown, text from the result", () => {
    const out = new StreamAdapter().adapt(
      result({
        subtype: "success",
        is_error: true,
        result: "API Error: 500 boom",
        api_error_status: 500,
        total_cost_usd: 0,
      }),
    );
    const frame = out.find((f) => f.type === "result");
    expect(frame?.type === "result" && frame.failure).toEqual({
      errorClass: "unknown",
      status: 500,
      message: "API Error: 500 boom",
    });
  });

  test("an account failure gets check_account, never a new token", () => {
    const adapter = new StreamAdapter(undefined, { subscriptionAuth: true });
    adapter.adapt({
      ...(unsupportedModelError as object),
      error: "billing_error",
    } as unknown as SDKMessage);
    const out = adapter.adapt(
      result({
        subtype: "success",
        is_error: true,
        result: "x",
        api_error_status: 402,
        total_cost_usd: 0,
      }),
    );
    const frame = out.find((f) => f.type === "result");
    expect(frame?.type === "result" && frame.failure?.authAction).toBe("check_account");
    expect(SUBSCRIPTION_AUTH_INSTRUCTIONS.check_account).not.toContain("setup-token");
  });

  test("a subagent's API error is the parent's to handle", () => {
    const adapter = new StreamAdapter();
    adapter.adapt({
      ...(unsupportedModelError as object),
      parent_tool_use_id: "agent-1",
    } as unknown as SDKMessage);
    expect(adapter.pendingFailure()).toBeNull();
  });

  test("a retry with no HTTP response states no status", () => {
    const out = new StreamAdapter().adapt({
      type: "system",
      subtype: "api_retry",
      session_id: SESSION,
      attempt: 1,
      max_retries: 3,
      retry_delay_ms: 2500,
      error_status: null,
      error: "server_error",
    } as unknown as SDKMessage);
    expect(out).toEqual([
      {
        type: "status",
        status: "thinking",
        detail: "Retrying (attempt 1 of 3) in 2.5s after server_error",
        retry: { attempt: 1, maxAttempts: 3, delayMs: 2500, errorClass: "server_error" },
      },
    ]);
  });
});

mockWorkerHostForSdkStream();
