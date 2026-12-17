/**
 * #5690: a tool whose result is the host relay's refusal (WebFetch's own model
 * call, say) carries the host's account on its `tool_result` frame, only when
 * the turn's relay recorded a refusal while the call was in progress. The
 * result text itself is never rewritten, and the same text with no matching
 * relay record (a fetched page that repeats it) carries nothing.
 */
import { expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { InferenceRelayEvent } from "@schlessera/brain-host-runtime/internal";
import { hostRefusalMessage } from "@schlessera/brain-ui-sdk/server";
import { RelayRefusalLog } from "../src/relay-refusal-log";
import { StreamAdapter } from "../src/stream-adapter";

const asMsg = (m: unknown) => m as SDKMessage;
/** The Claude runtime's words for a relay refusal, as WebFetch returned them. */
const RUNTIME_REFUSAL =
  "Failed to authenticate. API Error: 403 Inference network admission refused";
const IDENTITY_A = `brain-refusal-${"a".repeat(32)}`;
const IDENTITY_B = `brain-refusal-${"b".repeat(32)}`;

/** A relay refusal as the relay reports it: a cancelled turn's is 499 and cancelled, any other 403 and refused. */
function refused(denialReason: string, refusal?: string): InferenceRelayEvent {
  const cancelled = denialReason === "turn_cancelled";
  return {
    method: "POST",
    path: "/v1/messages",
    outcome: "refused",
    status: cancelled ? 499 : 403,
    reason: cancelled ? "Inference request cancelled" : "Inference network admission refused",
    denialReason,
    ...(refusal ? { refusal } : {}),
  } as InferenceRelayEvent;
}

/** A WebFetch call through one adapter whose relay log is `log`; `during` runs while the call is in progress. */
function webFetch(log: RelayRefusalLog, output: string, during: () => void = () => {}) {
  const adapter = new StreamAdapter(undefined, {
    relayRefusalDuring: (since, text, alone) => log.during(since, text, alone),
  });
  adapter.adapt(
    asMsg({
      type: "stream_event",
      event: {
        type: "content_block_start",
        content_block: {
          type: "tool_use",
          id: "fetch-ithaca",
          name: "WebFetch",
        },
      },
    }),
  );
  adapter.adapt(
    asMsg({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "fetch-ithaca",
            name: "WebFetch",
            input: { url: "https://ithaca.example/harbour" },
          },
        ],
      },
    }),
  );
  during();
  const native = {
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "fetch-ithaca",
          content: output,
          is_error: true,
        },
      ],
    },
  };
  const before = JSON.stringify(native);
  const frames = adapter.adapt(asMsg(native));
  expect(JSON.stringify(native), "NATIVE_RESULT_UNTOUCHED").toBe(before);
  const result = frames.find((frame) => frame.type === "tool_result");
  if (result?.type !== "tool_result") throw new Error("no tool_result frame");
  return result;
}

test("a WebFetch result that is the relay's refusal, during a turn whose relay refused, carries the host's account", () => {
  const log = new RelayRefusalLog();
  const result = webFetch(log, RUNTIME_REFUSAL, () => log.observe(refused("safety_changed")));
  expect(result.output, "RESULT_TEXT_BYTE_IDENTICAL").toBe(RUNTIME_REFUSAL);
  expect(result.hostRefusal, "TOOL_RESULT_CARRIES_HOST_REFUSAL").toBe(
    hostRefusalMessage("safety_changed"),
  );
  expect(result.hostRefusal).toBe(
    "The host refused this model request (safety changed during admission).",
  );
});

test("the same result text with no relay refusal record carries no marker", () => {
  const log = new RelayRefusalLog();
  const result = webFetch(log, RUNTIME_REFUSAL);
  expect(result.output).toBe(RUNTIME_REFUSAL);
  expect(result.hostRefusal, "PAGE_TEXT_ALONE_BINDS_NOTHING").toBeUndefined();
});

test("a refusal the relay answered before the call started does not bind its result", () => {
  const log = new RelayRefusalLog();
  log.observe(refused("safety_changed"), performance.now() - 60_000);
  expect(
    webFetch(log, RUNTIME_REFUSAL).hostRefusal,
    "OUTSIDE_WINDOW_BINDS_NOTHING",
  ).toBeUndefined();
});

test("a result naming a refusal's identity binds only that refusal", () => {
  const named = `API Error: 499 Inference request cancelled (${IDENTITY_A})`;
  const other = new RelayRefusalLog();
  expect(
    webFetch(other, named, () => other.observe(refused("turn_cancelled", IDENTITY_B))).hostRefusal,
    "OTHER_IDENTITY_BINDS_NOTHING",
  ).toBeUndefined();
  const own = new RelayRefusalLog();
  expect(
    webFetch(own, named, () => own.observe(refused("turn_cancelled", IDENTITY_A))).hostRefusal,
  ).toBe(hostRefusalMessage("turn_cancelled"));
});

test("a result that is not in the relay's words carries no marker, whatever the relay refused", () => {
  const log = new RelayRefusalLog();
  const result = webFetch(log, "The harbour master is away until Tuesday.", () =>
    log.observe(refused("turn_cancelled")),
  );
  expect(result.hostRefusal).toBeUndefined();
});

test("refusals with different causes in the window bind the result without naming a cause", () => {
  const log = new RelayRefusalLog();
  const result = webFetch(log, RUNTIME_REFUSAL, () => {
    log.observe(refused("destination_not_allowed"));
    log.observe(refused("safety_changed"));
  });
  expect(result.hostRefusal).toBe("The host refused this model request.");
});

// Review F1 on #6403 (F2 there): an unnamed result binds only a refusal whose own status and message it repeats, so a
// page that says "403 … admission refused" is not bound to the turn's 499 cancellation.
test("a result whose status and message contradict the relay's refusal carries no marker", () => {
  const log = new RelayRefusalLog();
  const result = webFetch(log, RUNTIME_REFUSAL, () => log.observe(refused("turn_cancelled")));
  expect(result.hostRefusal, "CONTRADICTING_REFUSAL_BINDS_NOTHING").toBeUndefined();
  const otherMessage = new RelayRefusalLog();
  expect(
    webFetch(otherMessage, "Inference network admission refused", () =>
      otherMessage.observe(refused("turn_cancelled")),
    ).hostRefusal,
    "CONTRADICTING_MESSAGE_BINDS_NOTHING",
  ).toBeUndefined();
  const otherStatus = new RelayRefusalLog();
  expect(
    webFetch(otherStatus, "API Error: 500 Inference network admission refused", () =>
      otherStatus.observe(refused("safety_changed")),
    ).hostRefusal,
    "CONTRADICTING_STATUS_BINDS_NOTHING",
  ).toBeUndefined();
  const cancelled = new RelayRefusalLog();
  expect(
    webFetch(cancelled, "API Error: 499 Inference request cancelled", () =>
      cancelled.observe(refused("turn_cancelled")),
    ).hostRefusal,
    "MATCHING_REFUSAL_BINDS",
  ).toBe(hostRefusalMessage("turn_cancelled"));
});

// Review round 2 on #6403: a named refusal still has to be repeated in its own words, and a result naming two
// refusals binds neither.
test("a named result binds only a refusal it repeats in its own words, and two names bind none", () => {
  const contradicting = new RelayRefusalLog();
  expect(
    webFetch(
      contradicting,
      `API Error: 403 Inference network admission refused (${IDENTITY_A})`,
      () => contradicting.observe(refused("turn_cancelled", IDENTITY_A)),
    ).hostRefusal,
    "NAMED_CONTRADICTION_BINDS_NOTHING",
  ).toBeUndefined();
  const both = new RelayRefusalLog();
  expect(
    webFetch(
      both,
      `API Error: 499 Inference request cancelled (${IDENTITY_A}) (${IDENTITY_B})`,
      () => {
        both.observe(refused("turn_cancelled", IDENTITY_A));
        both.observe(refused("turn_cancelled", IDENTITY_B));
      },
    ).hostRefusal,
    "TWO_NAMES_BIND_NOTHING",
  ).toBeUndefined();
});

// Review round 3 on #6403: with two calls in progress, a result that names no refusal could be either's, so it binds
// nothing; a named one still binds its own.
test("a refusal answered while two calls were in progress binds only a result that names it", () => {
  const log = new RelayRefusalLog();
  const adapter = new StreamAdapter(undefined, {
    relayRefusalDuring: (since, text, alone) => log.during(since, text, alone),
  });
  for (const [id, name] of [
    ["fetch-ithaca", "WebFetch"],
    ["bash-ithaca", "Bash"],
  ])
    adapter.adapt(
      asMsg({
        type: "stream_event",
        event: { type: "content_block_start", content_block: { type: "tool_use", id, name } },
      }),
    );
  log.observe(refused("safety_changed", IDENTITY_A));
  const result = (id: string, content: string) => {
    const frame = adapter
      .adapt(
        asMsg({
          type: "user",
          message: {
            content: [{ type: "tool_result", tool_use_id: id, content, is_error: false }],
          },
        }),
      )
      .find((f) => f.type === "tool_result");
    if (frame?.type !== "tool_result") throw new Error("no tool_result frame");
    return frame;
  };
  expect(
    result("bash-ithaca", RUNTIME_REFUSAL).hostRefusal,
    "CONCURRENT_UNNAMED_BINDS_NOTHING",
  ).toBeUndefined();
  expect(
    result("fetch-ithaca", `API Error: 403 Inference network admission refused (${IDENTITY_A})`)
      .hostRefusal,
    "NAMED_STILL_BINDS",
  ).toBe(hostRefusalMessage("safety_changed"));
});

// Review round 4 on #6403: a refusal for want of a usable credential is a real sign-in failure, so its result keeps
// the runtime's words and carries no host marker.
test("a credential refusal binds no tool result", () => {
  const log = new RelayRefusalLog();
  const result = webFetch(
    log,
    "Failed to authenticate. API Error: 502 Inference credentials unavailable",
    () =>
      log.observe({
        method: "POST",
        path: "/v1/messages",
        outcome: "refused",
        status: 502,
        reason: "Inference credentials unavailable",
        refusal: IDENTITY_A,
      } as InferenceRelayEvent),
  );
  expect(result.hostRefusal, "CREDENTIAL_REFUSAL_KEEPS_RUNTIME_WORDS").toBeUndefined();
});
