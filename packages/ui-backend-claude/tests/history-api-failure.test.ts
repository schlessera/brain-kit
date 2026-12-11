// A turn that ended on an API error replays as a failure on its assistant
// message, not as prose (#575). The transcript is read through the real
// `buildSessionHistory`, fed what the SDK's transcript reader returns: the
// entry's `message` only, its `isApiErrorMessage` and `error` fields dropped.
import { describe, expect, test } from "bun:test";
import type {
  getSessionMessages,
  SDKMessage,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  INFERENCE_REFUSAL_MESSAGES,
  InferenceRefusalEvidence,
} from "@schlessera/brain-host-runtime/internal";
import { StreamAdapter } from "../src/stream-adapter";

import {
  USAGE_LIMIT_ERROR_PREFIXES,
  USAGE_WARNING_PREFIXES,
  USAGE_TRANSITION_PREFIXES,
  ORG_POLICY_LIMIT_PREFIXES,
} from "@anthropic-ai/claude-agent-sdk";
import { USAGE_LIMIT_PREFIXES } from "../src/usage-limit";
import { nativeMessageIdentity } from "@schlessera/brain-ui-sdk/internal";
import { buildSessionHistory } from "../src/history";
import {
  INVALID_TOKEN_TEXT,
  NOT_LOGGED_IN_TEXT,
  OVERLOADED_TEXT,
  PARTIAL_ANSWER,
  SESSION,
  UNSUPPORTED_MODEL_TEXT,
  answerEntry,
  syntheticEntry,
  userTurn,
} from "./fixtures/api-failures";

const read = (entries: SessionMessage[]) =>
  buildSessionHistory(
    SESSION,
    (async () => entries) as unknown as typeof getSessionMessages,
    import.meta.dir,
  );

const REFUSAL_NAME = `brain-refusal-${"0a".repeat(16)}`;
/**
 * A live turn's failure for the runtime's API error `text`, its relay having refused with that identity (and
 * `denialReason`, when given): the classification the turn's terminal frame carries.
 */
function liveFailure(text: string, denialReason?: string) {
  const evidence = new InferenceRefusalEvidence();
  evidence.observe({
    method: "POST",
    path: "/v1/messages",
    outcome: "refused",
    status: 403,
    reason: "Inference request refused",
    ...(denialReason ? { denialReason } : {}),
    refusal: REFUSAL_NAME,
  });
  const adapter = new StreamAdapter(undefined, {
    subscriptionAuth: true,
    claimRelayRefusal: (claimed) => {
      const refusal = evidence.claim(claimed);
      return refusal ? { reason: refusal.reason } : undefined;
    },
  });
  adapter.adapt({
    type: "assistant",
    error: "authentication_failed",
    message: { content: [{ type: "text", text }] },
  } as SDKMessage);
  return adapter.pendingFailure();
}

describe("an API error replays as the turn's failure", () => {
  test("bare retained relay refusal text names the host without inventing a status or cause", async () => {
    const [, answer] = await read([
      userTurn("Continue"),
      syntheticEntry("Inference network admission refused"),
    ]);
    expect(answer!.failure).toEqual({
      errorClass: "host_refused",
      message: "The host refused this model request.",
    });
  });
  test.each([403, 499])(
    "a relay %i replays as host refusal without a login instruction",
    async (status) => {
      const [, answer] = await read([
        userTurn("Continue"),
        syntheticEntry(
          `${status === 403 ? "Failed to authenticate. " : ""}API Error: ${status} Inference network admission refused`,
        ),
      ]);
      expect(answer!.failure).toEqual({
        errorClass: "host_refused",
        status,
        message: "The host refused this model request.",
      });
      expect(answer!.content).toBe("");
    },
  );
  // #5612 item 63: since the relay names each refusal in its answer, the runtime's retained text ends with that name.
  // A replay keeps nothing the relay observed, so it reads the words alone, as before, and names no cause.
  test("retained relay refusal text that names its refusal replays as the host's refusal, naming no cause", async () => {
    const [, answer] = await read([
      userTurn("Continue"),
      syntheticEntry(
        `Failed to authenticate. API Error: 403 Inference network admission refused (brain-refusal-${"0a".repeat(16)})`,
      ),
    ]);
    expect(answer!.failure, "REPLAY_NAMED_REFUSAL_HOST_REFUSED").toEqual({
      errorClass: "host_refused",
      status: 403,
      message: "The host refused this model request.",
    });
  });
  // #5612 F1 review F3: a live turn binds a refusal in any of the relay's messages by the identity its failure repeats,
  // so a replay reads each of them too: the host's refusal in the reviewed words, never the identity. A refusal with no
  // cause replays exactly as it failed live, the equality the host's durable failure record needs before it keeps the
  // live failure (`FailureReplay`, `packages/ui-server/src/ws/turn-failures.ts`); one with a cause replays naming none.
  test.each(
    INFERENCE_REFUSAL_MESSAGES.flatMap((message) => [
      [message, `Failed to authenticate. API Error: 403 ${message} (${REFUSAL_NAME})`, 403],
      [message, `API Error: 503 ${message} (${REFUSAL_NAME})`, 503],
    ]),
  )("a live refusal in the relay's words %s replays as it failed: %s", async (_, text, status) => {
    const failed = liveFailure(text);
    expect(failed, `LIVE_BINDS_THE_REFUSAL ${text}`).toEqual({
      errorClass: "host_refused",
      status,
      message: "The host refused this model request.",
    });
    const [, answer] = await read([userTurn("Continue"), syntheticEntry(text)]);
    expect(answer!.failure, `REPLAY_READS_WHAT_LIVE_BINDS ${text}`).toEqual(failed!);
    expect(JSON.stringify(answer), `REPLAY_SHOWS_NO_IDENTITY ${text}`).not.toContain(
      "brain-refusal-",
    );
  });
  // The words, not the identity alone: a provider's error that repeats an identity without the relay's message is the
  // provider's, live and on replay, and its relay is not asked.
  test("an identity without the relay's words is the provider's, live and on replay", async () => {
    const text = `Failed to authenticate. API Error: 401 invalid x-api-key (${REFUSAL_NAME})`;
    expect(liveFailure(text)?.errorClass, "LIVE_IDENTITY_WITHOUT_RELAY_WORDS").toBe(
      "authentication_failed",
    );
    const [, answer] = await read([userTurn("Continue"), syntheticEntry(text)]);
    expect(answer!.failure?.errorClass, "REPLAY_IDENTITY_WITHOUT_RELAY_WORDS").toBe(
      "authentication_failed",
    );
  });
  test("a live refusal with a cause replays as the host's refusal naming none, and no identity", async () => {
    const text = `Failed to authenticate. API Error: 403 Inference network admission refused (${REFUSAL_NAME})`;
    expect(liveFailure(text, "training_unconfirmed")?.message, "LIVE_NAMES_ITS_CAUSE").toMatch(
      /^The host refused this model request\. This chat holds Google results/,
    );
    const [, answer] = await read([userTurn("Continue"), syntheticEntry(text)]);
    expect(answer!.failure, "REPLAY_WITH_A_CAUSE_NAMES_NONE").toEqual({
      errorClass: "host_refused",
      status: 403,
      message: "The host refused this model request.",
    });
  });
  test("the unsupported-model turn: an empty answer that failed, with the status its text states", async () => {
    const entries = [userTurn("Test"), syntheticEntry(UNSUPPORTED_MODEL_TEXT)];
    const history = await read(entries);
    // The failed answer names the entry that wrote its failure, host-only (#5612 item 91): it never serializes.
    expect(nativeMessageIdentity(history[1]!), "FAILED_ANSWER_NAMES_ITS_ENTRY").toBe(
      entries[1]!.uuid,
    );
    expect(JSON.parse(JSON.stringify(history))).toEqual([
      { role: "user", content: "Test", toolCalls: [] },
      {
        role: "assistant",
        content: "",
        toolCalls: [],
        parts: [],
        // The transcript keeps no class, so none is claimed.
        failure: { errorClass: "unknown", status: 400, message: UNSUPPORTED_MODEL_TEXT },
      },
    ]);
  });

  test("a partial answer stays the content, and the failure lands on the same message", async () => {
    const history = await read([
      userTurn("Find it"),
      answerEntry(PARTIAL_ANSWER),
      syntheticEntry(OVERLOADED_TEXT),
    ]);
    expect(history).toHaveLength(2);
    const answer = history[1]!;
    expect(answer.content).toBe(PARTIAL_ANSWER);
    expect(answer.parts).toEqual([{ kind: "text", text: PARTIAL_ANSWER }]);
    expect(answer.failure).toEqual({ errorClass: "unknown", message: OVERLOADED_TEXT });
  });

  test("the subscription's auth failures keep the relogin instruction", async () => {
    const [, invalid] = await read([userTurn("hi"), syntheticEntry(INVALID_TOKEN_TEXT)]);
    expect(invalid!.failure).toEqual({
      errorClass: "authentication_failed",
      status: 401,
      message: INVALID_TOKEN_TEXT,
      authAction: "relogin",
    });
    const [, missing] = await read([userTurn("hi"), syntheticEntry(NOT_LOGGED_IN_TEXT)]);
    expect(missing!.failure).toEqual({
      errorClass: "authentication_failed",
      message: NOT_LOGGED_IN_TEXT,
      authAction: "relogin",
    });
  });

  test("a rejected API key is an auth failure without the subscription's instruction", async () => {
    const [, keyed] = await read([
      userTurn("hi"),
      syntheticEntry("Invalid API key · Fix external API key"),
    ]);
    expect(keyed!.failure).toEqual({
      errorClass: "authentication_failed",
      message: "Invalid API key · Fix external API key",
    });
  });

  test("a synthetic weekly usage-limit stop replays as a rate_limit failure", async () => {
    const text = "You've hit your weekly limit · resets July 12";
    const [, message] = await read([userTurn("Continue the plan"), syntheticEntry(text)]);
    expect(message!.failure).toEqual({ errorClass: "rate_limit", message: text });
    expect(message!.content).toBe("");
    expect(message!.parts).toEqual([]);
  });

  test("vendored usage-limit prefixes match the installed SDK and all replay as failures", async () => {
    expect(USAGE_LIMIT_PREFIXES).toEqual(USAGE_LIMIT_ERROR_PREFIXES);
    for (const prefix of USAGE_LIMIT_PREFIXES) {
      const [, message] = await read([userTurn("Continue"), syntheticEntry(prefix)]);
      expect(message!.failure).toEqual({ errorClass: "rate_limit", message: prefix });
      expect(message!.content).toBe("");
      const [, answer] = await read([userTurn("Explain"), answerEntry(prefix)]);
      expect(answer!.failure).toBeUndefined();
      expect(answer!.content).toBe(prefix);
    }
  });

  test("usage warnings, transitions and org-policy notices remain text", async () => {
    for (const text of [
      ...USAGE_WARNING_PREFIXES,
      ...USAGE_TRANSITION_PREFIXES,
      ...ORG_POLICY_LIMIT_PREFIXES,
    ]) {
      const [, message] = await read([userTurn("Continue"), syntheticEntry(text)]);
      expect(message!.failure).toBeUndefined();
      expect(message!.content).toBe(text);
    }
  });

  // #3356: what the runtime writes when a turn stopped is a status for that
  // turn, never the agent's words, and only an aborted request names a cause.
  test("the runtime's stop notices replay as a runtime notice, not as the agent's text", async () => {
    for (const [text, cause] of [
      ["No response requested.", "unspecified"],
      ["API Error: Request was aborted.", "aborted"],
    ] as const) {
      const [, message] = await read([userTurn("hi"), syntheticEntry(text)]);
      expect(message!.failure).toBeUndefined();
      expect(message!.content).toBe("");
      expect(message!.parts).toEqual([]);
      expect(message!.runtimeNotice).toEqual({ cause, message: text });
    }
  });

  test("a stop notice after a partial answer keeps that answer and lands on its message", async () => {
    const history = await read([
      userTurn("Find it"),
      answerEntry(PARTIAL_ANSWER),
      syntheticEntry("No response requested."),
    ]);
    expect(history).toHaveLength(2);
    expect(history[1]!.content).toBe(PARTIAL_ANSWER);
    expect(history[1]!.parts).toEqual([{ kind: "text", text: PARTIAL_ANSWER }]);
    expect(history[1]!.runtimeNotice).toEqual({
      cause: "unspecified",
      message: "No response requested.",
    });
  });

  test("the same stop observed again is one notice, and a failure stays the fuller account", async () => {
    const repeated = await read([
      userTurn("hi"),
      syntheticEntry("No response requested."),
      syntheticEntry("No response requested."),
    ]);
    expect(repeated).toHaveLength(2);
    expect(repeated[1]!.content).toBe("");
    expect(repeated[1]!.runtimeNotice).toEqual({
      cause: "unspecified",
      message: "No response requested.",
    });
    const failed = await read([
      userTurn("hi"),
      syntheticEntry(OVERLOADED_TEXT),
      syntheticEntry("No response requested."),
    ]);
    expect(failed).toHaveLength(2);
    expect(failed[1]!.failure).toEqual({ errorClass: "unknown", message: OVERLOADED_TEXT });
    expect(failed[1]!.runtimeNotice).toBeUndefined();
  });

  test("the model or the user quoting a stop notice is their own text", async () => {
    for (const text of ["No response requested.", "API Error: Request was aborted."]) {
      const [user, answer] = await read([userTurn(text), answerEntry(text)]);
      expect(user!.content).toBe(text);
      expect(answer!.content).toBe(text);
      expect(answer!.runtimeNotice).toBeUndefined();
    }
  });

  test("a 499 cancelled request stays a classified failure, not a notice", async () => {
    const text = "API Error: 499 Inference request cancelled";
    const [, message] = await read([userTurn("hi"), syntheticEntry(text)]);
    expect(message!.failure).toEqual({
      errorClass: "host_refused",
      status: 499,
      message: "The host refused this model request.",
    });
    expect(message!.runtimeNotice).toBeUndefined();
    expect(message!.content).toBe("");
  });

  test("a model's answer that talks about an API error is not a failure", async () => {
    const [, message] = await read([
      userTurn("What does 400 mean?"),
      answerEntry("API Error: 400 means a bad request."),
    ]);
    expect(message!.failure).toBeUndefined();
    expect(message!.content).toBe("API Error: 400 means a bad request.");
  });
});
