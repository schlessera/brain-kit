/**
 * The ws web slice (#3685): only Pi's governed and strict interactive turns
 * get `webAccess`, and the scope it hands the broker is the turn's own.
 */
import { afterEach, expect, test } from "bun:test";
import type { GoogleToolsTurn } from "../src/google/host.js";
import * as training from "../src/google/training.js";
import type { WebBroker, WebCallScope } from "../src/web-tools/broker.js";
import { createWebAccess } from "../src/ws/bridge-capabilities/web.js";
import { hostRefusal } from "../../ui-backend-claude/src/host-refusal.js";
import { refusalRecordClock } from "../../../tests/helpers/refusal-record-clock.js";
import { until } from "../../../tests/helpers/until";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
/** One turn of the event loop: whatever was already due has run, and no time has passed. */
const turnOfLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

function slice(overrides: Record<string, unknown> = {}, collected: string | null = "s-ithaca") {
  const scopes: WebCallScope[] = [];
  const broker = {
    call: async (scope: WebCallScope, call: { tool: string }) => {
      scopes.push(scope);
      return { ok: true, tool: call.tool, text: "" };
    },
  } as unknown as WebBroker;
  const ctx = {
    host: { webTools: broker },
    turn: { sessionId: null },
    turnId: "t-voyage",
    principalId: "p-penelope",
    signal: new AbortController().signal,
    backendId: "pi",
    workerProfile: { origin: "interactive", actualProfile: "strict" },
    work: undefined,
    current: () => true,
    recordingAvailable: () => true,
    ...overrides,
  };
  return {
    scopes,
    web: createWebAccess(ctx as never, { collectedSessionId: collected }, {
      policy: { hash: "rev-7", policy: { providers: [] } },
    } as never),
  };
}

test("the slice exists only for Pi's turns, typed or voice, on a host with a broker", () => {
  expect(slice().web.webAccess, "WEB_SLICE_PI").toBeFunction();
  expect(slice({ backendId: "claude" }).web.webAccess, "WEB_SLICE_NOT_CLAUDE").toBeUndefined();
  expect(slice({ work: { posture: "voice" } }).web.webAccess, "WEB_SLICE_VOICE_TOO").toBeFunction();
  expect(slice({ host: {} }).web.webAccess, "WEB_SLICE_NEEDS_BROKER").toBeUndefined();
});

test("the scope is the turn's, and a turn without a profile or session is refused", async () => {
  const { web, scopes } = slice();
  await web.webAccess!({
    tool: "web_search",
    input: { query: "Odysseus", principalId: "p-antinous" },
    toolCallId: "call-1",
  });
  expect(scopes, "WEB_SLICE_SCOPE_FROM_TURN").toEqual([
    {
      principalId: "p-penelope",
      sessionId: "s-ithaca",
      turnId: "t-voyage",
      toolCallId: "call-1",
      profile: "strict",
      policyRevision: "rev-7",
    },
  ]);
  for (const [label, made] of [
    ["profile", slice({ workerProfile: undefined })],
    ["session", slice({}, null)],
  ] as const) {
    expect(
      await made.web.webAccess!({
        tool: "web_search",
        input: { query: "Odysseus" },
        toolCallId: "call-2",
      }),
      `WEB_SLICE_NEEDS_${label}`,
    ).toMatchObject({ ok: false, error: { code: "unavailable" } });
    expect(made.scopes).toEqual([]);
  }
});

// #5612 items 17 and 21: a lent web model's request that the turn's Google check refuses says why in the same reviewed
// words a refused Claude model request does, never the bare refusal code.
test("a refused lent web model request says why in the words a refused model request uses", async () => {
  const REFUSED =
    'API Error: 403 {"type":"error","error":{"type":"brain_inference_refused","message":"Inference request refused"}}';
  for (const reason of [
    "training_unconfirmed",
    "training_declined",
    "training_recipient_unknown",
    "training_record_unavailable",
    "inference_admission_unavailable",
  ]) {
    const refusals: unknown[] = [];
    const broker = {
      call: async (
        _scope: WebCallScope,
        call: { tool: string },
        _signal: AbortSignal,
        _live: () => boolean,
        authority: { inference(): Promise<unknown>; inferenceHolds(): unknown },
      ) => {
        refusals.push(await authority.inference(), authority.inferenceHolds());
        return { ok: true, tool: call.tool, text: "" };
      },
    } as unknown as WebBroker;
    const gate = { admit: async () => reason, holds: () => reason };
    const web = createWebAccess(
      {
        host: { webTools: broker, googleHistory: {} },
        turn: { sessionId: null },
        turnId: "t-voyage",
        principalId: "p-penelope",
        signal: new AbortController().signal,
        backendId: "pi",
        workerProfile: { origin: "interactive", actualProfile: "strict" },
        current: () => true,
        recordingAvailable: () => true,
      } as never,
      { collectedSessionId: "s-ithaca" },
      { policy: { hash: "rev-7", policy: { providers: [] } } } as never,
      undefined,
      () => gate,
    );
    await web.webAccess!({ tool: "web_search", input: { query: "Ithaca" }, toolCallId: "call-1" });
    const sentence = hostRefusal(REFUSED, 403, reason)!.message.replace(
      "The host refused this model request. ",
      "",
    );
    // The code itself is the host's (#5612 item 58): its egress record and relay event name it, never the message.
    expect(refusals, `WEB_MODEL_REFUSAL_SAYS_WHY ${reason}`).toEqual([
      {
        code: "policy_denied",
        message: `The host refused the web search's model request. ${sentence}`,
        reason,
      },
      {
        code: "policy_denied",
        message: `The host refused the web search's model request. ${sentence}`,
        reason,
      },
    ]);
    expect(sentence.includes(reason), `WEB_MODEL_REFUSAL_NAMES_NO_CODE ${reason}`).toBe(false);
  }
});

// #5612 item 46: the lent web model's admission takes the turn's own check, so its refusal waits for its audit line
// at most the same 30 seconds, and no longer than the turn, and is still answered in the refusal's reviewed words.
// #5612 item 53: its request's own signal ends that wait too, and one answered first is reported through `unsettled`,
// which its relay's refusal event carries, as well as in the host's log.
test("a lent web model's refusal at admission whose audit line never settles is answered at 30 seconds, or when its turn or its request ends (#5612 items 46 and 53)", async () => {
  // The product's timing the contract promises, as a literal (part C1's review F4).
  const clock = refusalRecordClock(30_000);
  cleanups.push(() => clock.restore());
  const reports: string[] = [];
  const history = training.createGoogleHistoryAdmission({
    gate: {
      retained: async () => ({
        code: "policy_denied",
        reason: "training_unconfirmed",
        message: "Penelope's loom is not confirmed for this provider.",
      }),
      holds: () => null,
    },
    accounts: () => ["odysseus@example.com"],
    // The refusal's audit line is a write that never settles.
    audit: () => new Promise<void>(() => {}),
    report: (message) => {
      reports.push(message);
    },
  });
  /** A lent web model request of a turn ending with `turnEnds`, as the broker's route admits it. */
  const lent = async (turnEnds: AbortSignal, request = new AbortController().signal) => {
    let unsettled = 0;
    const turn = {
      turnId: "t-voyage",
      principalId: "p-penelope",
      sessionId: () => "s-ithaca",
      signal: turnEnds,
      posture: "interactive",
      policy: () => null,
      routing: async () => "recipient_unproven" as const,
      tainted: () => true,
    } as GoogleToolsTurn;
    // The turn's gate, as `googleHistoryGate` (`prepareRelayedEgress`) builds the one the lent model is handed.
    const gate = {
      admit: async (signal?: AbortSignal, unsettled?: () => void) => {
        const refusal = await history.admit(turn, ["s-ithaca"], { signal, unsettled });
        return refusal ? (refusal.reason ?? refusal.code) : null;
      },
      holds: () => null,
    };
    let inference: Promise<unknown> | undefined;
    const broker = {
      call: async (
        _scope: WebCallScope,
        call: { tool: string },
        _signal: AbortSignal,
        _live: () => boolean,
        authority: { inference(signal?: AbortSignal, unsettled?: () => void): Promise<unknown> },
      ) => {
        inference = authority.inference(request, () => unsettled++);
        return { ok: true, tool: call.tool, text: "" };
      },
    } as unknown as WebBroker;
    const web = createWebAccess(
      {
        host: { webTools: broker, googleHistory: history },
        turn: { sessionId: null },
        turnId: "t-voyage",
        principalId: "p-penelope",
        signal: turnEnds,
        backendId: "pi",
        workerProfile: { origin: "interactive", actualProfile: "strict" },
        current: () => true,
        recordingAvailable: () => true,
      } as never,
      { collectedSessionId: "s-ithaca" },
      { policy: { hash: "rev-7", policy: { providers: [] } } } as never,
      undefined,
      () => gate,
    );
    await web.webAccess!({ tool: "web_search", input: { query: "Ithaca" }, toolCallId: "call-1" });
    let answered = false;
    void inference!.then(() => {
      answered = true;
    });
    return { inference: inference!, answered: () => answered, unsettled: () => unsettled };
  };
  const answeredWithin = (answered: () => boolean) =>
    until(answered, "the refusal answered").then(
      () => true,
      () => false,
    );
  const first = await lent(new AbortController().signal);
  await turnOfLoop();
  expect(first.answered(), "WEB_MODEL_REFUSAL_WAITS_FOR_ITS_LINE").toBe(false);
  expect(clock.live, "WEB_MODEL_REFUSAL_WAIT_IS_BOUNDED").toBe(1);
  clock.advance(29_999);
  await turnOfLoop();
  expect(first.answered(), "WEB_MODEL_REFUSAL_PENDING_BEFORE_30_SECONDS").toBe(false);
  clock.advance(1);
  expect(await answeredWithin(first.answered), "WEB_MODEL_REFUSAL_ANSWERED_AT_30_SECONDS").toBe(
    true,
  );
  expect(await first.inference, "WEB_MODEL_REFUSAL_STILL_SAYS_WHY").toMatchObject({
    code: "policy_denied",
    message: expect.stringContaining("The host refused the web search's model request."),
  });
  // The turn's end ends the wait long before its bound.
  const turnEnds = new AbortController();
  const second = await lent(turnEnds.signal);
  await turnOfLoop();
  expect(second.answered(), "WEB_MODEL_REFUSAL_WAITS_UNTIL_ITS_TURN_ENDS").toBe(false);
  turnEnds.abort();
  expect(await answeredWithin(second.answered), "WEB_MODEL_REFUSAL_ENDS_WITH_ITS_TURN").toBe(true);
  expect(clock.live, "WEB_MODEL_ENDED_WAIT_CLEARS_ITS_BOUND").toBe(0);
  // Its own request's end ends the wait too, while its turn runs on (#5612 item 53).
  const request = new AbortController();
  const third = await lent(new AbortController().signal, request.signal);
  await turnOfLoop();
  expect(third.answered(), "WEB_MODEL_REFUSAL_WAITS_UNTIL_ITS_REQUEST_ENDS").toBe(false);
  request.abort();
  expect(await answeredWithin(third.answered), "WEB_MODEL_REFUSAL_ENDS_WITH_ITS_REQUEST").toBe(
    true,
  );
  expect(clock.live, "WEB_MODEL_REQUEST_ENDED_WAIT_CLEARS_ITS_BOUND").toBe(0);
  // Each refusal answered first is reported to its caller, for its relay's event, and in the host's log.
  expect(
    [first.unsettled(), second.unsettled(), third.unsettled()],
    "WEB_MODEL_UNSETTLED_REPORTED_TO_ITS_RELAY",
  ).toEqual([1, 1, 1]);
  expect(
    reports.filter((message) => message.includes("before its Google audit line")),
    "WEB_MODEL_UNSETTLED_LOGGED",
  ).toHaveLength(3);
});
