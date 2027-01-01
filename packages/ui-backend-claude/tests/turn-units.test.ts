/**
 * Direct tests for the units split out of the Claude backend's startTurn
 * (#1360): the turn's terminal state, its runtime and limit reporting, the
 * host inference relay's transport qualification, the prompt gate's check
 * and the stream loop. The whole-turn behaviour stays covered by the
 * backend contract and characterization suites.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { until } from "../../../tests/helpers/until.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import {
  EgressAdmissionRefused,
  startEgressProxy,
} from "../../host-runtime/src/server/egress-proxy";
import type { Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  BackendActivityEvent,
  ServerMessage,
  StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";
import { WorkerHostError } from "@schlessera/brain-host-runtime";
import {
  WorkerPrivateStateError,
  type WorkerLimitReport,
} from "@schlessera/brain-host-runtime/internal";

import { DEFAULT_PROFILES, defineProfiles, type InferenceProfile } from "../src/profiles";
import { StreamAdapter } from "../src/stream-adapter";
import { createTurnInput } from "../src/turn-input";
import {
  TurnInferenceRelay,
  hostLoginFile,
  relayAdapterOptions,
  sameRoute,
} from "../src/turn-inference-relay";
import { promptGateCheck } from "../src/turn-prompt-gate";
import { WorkerLimitReporter, reportTurnRuntime } from "../src/turn-reporting";
import { runTurnStream, type TurnStreamInputs } from "../src/turn-stream";
import {
  TurnFailureEscape,
  TurnFrames,
  TurnTerminal,
  thrownTurnFailure,
  type ResultFrame,
} from "../src/turn-terminal";

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "turn-units-"));
  temps.push(dir);
  return dir;
}

function bridge() {
  const frames: ServerMessage[] = [];
  const activity: BackendActivityEvent[] = [];
  return {
    frames,
    activity,
    bridge: {
      emit: (msg: ServerMessage) => frames.push(msg),
      activity: (event: BackendActivityEvent) => activity.push(event),
    } as unknown as StartTurnRequest["bridge"],
  };
}

function terminalFixture(sessionId: string | null = "s1") {
  const sink = bridge();
  const host = new AbortController();
  const abortController = new AbortController();
  const frames = new TurnFrames(sink.bridge, sessionId);
  const terminal = new TurnTerminal({
    frames,
    hostSignal: host.signal,
    abortController,
    startedAt: Date.now(),
    pendingFailure: () => null,
  });
  return { ...sink, host, abortController, frames: sink.frames, scoped: frames, terminal };
}

const result = (extra: Partial<ResultFrame> = {}): ResultFrame =>
  ({
    type: "result",
    sessionId: "s1",
    outcome: "success",
    durationMs: 5,
    numTurns: 1,
    isError: false,
    ...extra,
  }) as ResultFrame;

describe("TurnFrames", () => {
  test("scopes frames once the session is known and attaches the state room to a result", () => {
    const sink = bridge();
    const frames = new TurnFrames(sink.bridge, null);
    frames.stateRoom = () => ({ observed: true }) as never;
    frames.emit({ type: "status", status: "thinking" } as ServerMessage);
    frames.sessionId = "s1";
    frames.emit(result());
    frames.emit(
      result({
        failure: { errorClass: "session_too_large", message: "x" },
      } as Partial<ResultFrame>),
    );
    expect(sink.frames[0]).toEqual({ type: "status", status: "thinking" } as ServerMessage);
    expect(sink.frames[1]).toMatchObject({ sessionId: "s1", stateRoom: { observed: true } });
    expect(sink.frames[2]).not.toHaveProperty("stateRoom");
  });
});

describe("TurnTerminal", () => {
  test("a held result is released once, only after the worker has finished", async () => {
    const { terminal, frames } = terminalFixture();
    const order: string[] = [];
    terminal.worker = {
      finishWorker: async () => {
        order.push("finished");
      },
    };
    terminal.hold(result());
    expect(terminal.sawResult).toBe(true);
    const releasing = terminal.release();
    expect(frames).toHaveLength(0);
    await releasing;
    order.push(`emitted:${frames.length}`);
    await terminal.release();
    expect(order).toEqual(["finished", "emitted:1"]);
    expect(frames).toEqual([result()]);
  });

  test("a cancellation during the worker's exit keeps the accounting but drops error fields", async () => {
    const { terminal, frames, host } = terminalFixture();
    terminal.worker = {
      finishWorker: async () => {
        host.abort();
      },
    };
    terminal.hold(
      result({
        outcome: "error",
        isError: true,
        failure: { errorClass: "api_error", message: "x" },
      } as Partial<ResultFrame>),
    );
    await terminal.release();
    expect(frames).toEqual([
      { type: "status", status: "cancelled", sessionId: "s1" },
      {
        type: "result",
        sessionId: "s1",
        outcome: "cancelled",
        durationMs: 5,
        numTurns: 1,
        isError: false,
      },
    ] as ServerMessage[]);
  });

  test("a refusal's own internal abort is not a cancellation", () => {
    const { terminal, abortController } = terminalFixture();
    terminal.refused = { code: "CLAUDE_AUTH", message: "no" };
    expect(terminal.withhold()).toBe(false);
    expect(terminal.withheld).toBe(true);
    expect(abortController.signal.aborted).toBe(true);
    expect(terminal.wasCancelled()).toBe(false);
  });

  test("without a session the generated terminal is a bare error", async () => {
    const { terminal, frames } = terminalFixture(null);
    await terminal.emitGenerated("error");
    await terminal.emitGenerated("error");
    expect(frames).toEqual([
      {
        type: "error",
        code: "CLAUDE_ERROR",
        message: "Turn failed before the session was established",
      },
    ] as ServerMessage[]);
  });

  test("with a session a refusal is a diagnostic error followed by a result carrying its failure", async () => {
    const { terminal, frames } = terminalFixture();
    const failure = { errorClass: "subscription_required", message: "sub" } as const;
    terminal.refused = { code: "CLAUDE_AUTH", message: "sub", failure };
    await terminal.endUnfinished(() => {
      throw new Error("fallback must not run for a refusal");
    });
    expect(frames[0]).toEqual({
      type: "error",
      code: "CLAUDE_AUTH",
      message: "sub",
      sessionId: "s1",
    } as ServerMessage);
    expect(frames[1]).toMatchObject({
      type: "result",
      outcome: "error",
      isError: true,
      numTurns: 0,
      failure,
    });
  });

  test("an unfinished turn the host aborted ends cancelled, before any worker state failure", async () => {
    const { terminal, frames, abortController } = terminalFixture();
    terminal.worker = {
      workerFailure: () => ({ errorClass: "worker_state_exceeded", message: "full" }),
    };
    abortController.abort();
    await terminal.endUnfinished(() => ({}));
    expect(frames.map((frame) => (frame.type === "result" ? frame.outcome : frame.type))).toEqual([
      "status",
      "cancelled",
    ]);
  });

  test("a worker state failure names an unfinished turn", async () => {
    const { terminal, frames } = terminalFixture();
    terminal.worker = {
      workerFailure: () => ({ errorClass: "worker_state_exceeded", message: "full" }),
    };
    await terminal.endUnfinished(() => {
      throw new Error("fallback must not run for a worker refusal");
    });
    expect(frames.at(-1)).toMatchObject({
      outcome: "error",
      failure: { errorClass: "worker_state_exceeded" },
    });
  });

  test("a full worker state turns a successful result into its named failure", () => {
    const { terminal, frames } = terminalFixture();
    terminal.worker = {
      workerFailure: () => ({ errorClass: "worker_state_exceeded", message: "full" }),
    };
    expect(terminal.unsaved(result())).toMatchObject({
      outcome: "error",
      isError: true,
      failure: { errorClass: "worker_state_exceeded" },
    });
    expect(frames).toEqual([
      { type: "error", code: "CLAUDE_ERROR", message: "full", sessionId: "s1" } as ServerMessage,
    ]);
  });

  test("a failure after the result was seen is swallowed and the result released", async () => {
    const { terminal, frames } = terminalFixture();
    terminal.hold(result());
    await terminal.fail(new Error("late"), {
      failure: async () => {
        throw new Error("not consulted");
      },
    });
    expect(frames).toEqual([result()]);
  });

  test("a turn whose worker a host limit ended fails with that limit named, not the thrown error", async () => {
    const { terminal, frames } = terminalFixture();
    const failure = { errorClass: "worker_resource_limit", message: "memory limit" } as const;
    await terminal.fail(new Error("process exited"), {
      failure: async () => ({ code: "WORKER_RESOURCE_LIMIT", message: "memory limit", failure }),
    });
    expect(frames).toEqual([
      { type: "error", code: "WORKER_RESOURCE_LIMIT", message: "memory limit", sessionId: "s1" },
      expect.objectContaining({ type: "result", outcome: "error", failure }),
    ] as ServerMessage[]);
  });

  test("a thrown worker host error names the turn; anything else is a diagnostic", async () => {
    expect(thrownTurnFailure(new Error("boom"))).toEqual({
      diagnostic: { code: "CLAUDE_ERROR", message: "boom" },
    });
    // A launch refused for host private state (#4301), also through the launch-cleanup wrapper's cause.
    const exposed = new WorkerPrivateStateError(
      "private_state_exposed",
      "turn journal is reachable at /opt/aeolus",
    );
    for (const err of [
      exposed,
      Object.assign(new Error("maintenance_worker_launch_cleanup_pending"), { cause: exposed }),
    ])
      expect(thrownTurnFailure(err), "CLAUDE_PRIVATE_STATE_EXPOSED").toEqual({
        refusal: {
          code: "PRIVATE_STATE_EXPOSED",
          message: exposed.message,
          failure: { errorClass: "private_state_exposed", message: exposed.message },
        },
      });
    for (const reason of ["private_state_in_brain", "database_in_brain"] as const)
      expect(
        thrownTurnFailure(new WorkerPrivateStateError(reason, "Ogygia")).refusal,
        "CLAUDE_PRIVATE_STATE_IN_BRAIN",
      ).toEqual({
        code: reason.toUpperCase(),
        message: "Ogygia",
        failure: { errorClass: reason, message: "Ogygia" },
      });
    const hostError = new WorkerHostError("no host");
    const named = thrownTurnFailure(hostError);
    expect(named.refusal).toEqual({
      code: "CLAUDE_ERROR",
      message: hostError.message,
      failure: { errorClass: hostError.errorClass, message: hostError.message },
    });
    const { terminal, frames } = terminalFixture();
    await terminal.fail(new Error("boom"), { failure: async () => null });
    expect(frames).toEqual([
      { type: "error", code: "CLAUDE_ERROR", message: "boom", sessionId: "s1" },
      expect.objectContaining({ type: "result", outcome: "error" }),
    ] as ServerMessage[]);
  });
});

describe("turn reporting", () => {
  test("each limit hit is reported once; a fatal one becomes the turn's failure", async () => {
    const activity: BackendActivityEvent[] = [];
    const limits = new WorkerLimitReporter((event) => activity.push(event));
    expect(await limits.failure()).toBeNull();
    const hit = { resource: "memory", limit: 1, observed: 2 };
    const report = { hits: [hit], fatal: false } as unknown as WorkerLimitReport;
    limits.limits = {
      current: () => report,
      settled: async () => ({ ...report, fatal: true }) as WorkerLimitReport,
    };
    limits.reportCurrent();
    limits.reportCurrent();
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({ kind: "resource_limit", limits: [hit], fatal: false });
    expect(await limits.failure()).toMatchObject({
      code: "WORKER_RESOURCE_LIMIT",
      failure: { errorClass: "worker_resource_limit" },
    });
    expect(activity.at(-1)).toMatchObject({ kind: "resource_limit", fatal: true });
  });

  test("a profile without its own credential that ran on an API key is a policy violation", () => {
    const activity: BackendActivityEvent[] = [];
    const logs: string[] = [];
    reportTurnRuntime(
      {
        profile: { id: "p", billing: "subscription" } as InferenceProfile,
        log: (_level, message) => logs.push(message),
        reportActivity: (event) => activity.push(event),
      },
      "2.0.0",
      "ANTHROPIC_API_KEY",
      undefined,
    );
    expect(logs).toEqual(["billing policy violated"]);
    expect(activity[0]).toMatchObject({
      kind: "runtime_observed",
      billing: "api",
      policy: "subscription",
      policyViolation: "a profile without its own credential ran on an API credential",
    });
  });
});

describe("TurnInferenceRelay", () => {
  // #5690 review round 8: the options a turn wires from its relay carry the refusals it observed to a tool result's
  // marker, through the relay's own observer, as `runAdmittedTurn` wires them.
  test("a turn's relay marks a tool result that repeats a refusal it answered during the call", () => {
    const relay = new TurnInferenceRelay({
      req: {} as StartTurnRequest,
      profile: DEFAULT_PROFILES[0]!,
      turnEnvironment: { CLAUDE_CONFIG_DIR: tempDir() },
      brainPath: tempDir(),
    });
    const adapter = new StreamAdapter(
      undefined,
      relayAdapterOptions(() => relay),
    );
    adapter.adapt({
      type: "stream_event",
      event: {
        type: "content_block_start",
        content_block: { type: "tool_use", id: "fetch-ithaca", name: "WebFetch" },
      },
    } as unknown as SDKMessage);
    relay.observe({
      method: "POST",
      path: "/v1/messages",
      outcome: "refused",
      status: 403,
      reason: "Inference network admission refused",
      denialReason: "safety_changed",
      refusal: `brain-refusal-${"5a".repeat(16)}`,
    });
    const frame = adapter
      .adapt({
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "fetch-ithaca",
              content: "Failed to authenticate. API Error: 403 Inference network admission refused",
              is_error: true,
            },
          ],
        },
      } as unknown as SDKMessage)
      .find((f) => f.type === "tool_result");
    expect(
      frame?.type === "tool_result" && frame.hostRefusal,
      "RELAY_WIRING_MARKS_TOOL_RESULT",
    ).toBe("The host refused this model request (safety changed during admission).");
  });

  /** A failure in the relay's words that names no refusal: bound by order (#5612 items 55 and 63). */
  const UNNAMED = "Failed to authenticate. API Error: 403 Inference request refused";

  // #5612 item 77: a stream the relay ends itself binds only a failure the runtime words as a lost connection; any
  // other wording of a failure after it stays the provider's, and leaves the stop to the failure it explains.
  test("the relay's own stop binds the runtime's lost connection, and no failure in other words", () => {
    const relay = new TurnInferenceRelay({
      req: {} as StartTurnRequest,
      profile: DEFAULT_PROFILES[0]!,
      turnEnvironment: { CLAUDE_CONFIG_DIR: tempDir() },
      brainPath: tempDir(),
    });
    relay.observe({ method: "POST", path: "/v1/messages", outcome: "forwarded", status: 200 });
    relay.observe({
      method: "POST",
      path: "/v1/messages",
      outcome: "failed",
      status: 200,
      reason: "Inference egress limit exceeded",
      denialReason: "max_bytes_per_turn",
      refusal: `brain-refusal-${"4d".repeat(16)}`,
    });
    const failureFor = (error: string, text: string) => {
      const adapter = new StreamAdapter(undefined, {
        subscriptionAuth: true,
        claimRelayRefusal: (claimed, requestId) => relay.claimRefusal(claimed, requestId),
        claimRelayStop: () => relay.claimStop(),
      });
      adapter.adapt({
        type: "assistant",
        error,
        message: { content: [{ type: "text", text }] },
      } as SDKMessage);
      return adapter.pendingFailure();
    };
    const overloaded = "API Error: 529 Overloaded";
    expect(failureFor("overloaded", overloaded), "STOP_BINDS_NO_OTHER_WORDING").toEqual({
      errorClass: "overloaded",
      status: 529,
      message: overloaded,
    });
    const lost =
      "API Error: Connection to the API was lost (ECONNRESET). This is usually temporary, try again.";
    expect(failureFor("server_error", lost), "STOP_BINDS_THE_LOST_CONNECTION").toEqual({
      errorClass: "host_refused",
      message: "The host refused this model request (the turn's network byte limit was reached).",
    });
    // #5612 item 87: the stop is spent by the failure it explained; a second lost connection is the provider's.
    expect(failureFor("server_error", lost), "STOP_SPENT_BY_ITS_LOST_CONNECTION").toEqual({
      errorClass: "server_error",
      message: lost,
    });
  });

  // #5612 item 63: each refusal's answer names that refusal and no cause, and the runtime repeats the name in the
  // failure it reports (`relay-refusal-identity.test.ts`), so a failure reported after later refusals still says why
  // its own request was refused.
  test("the concrete host denial names each refusal in its answer, never its cause, and binds each failure to its own", async () => {
    let epoch = "initial",
      explicitRefusal = false;
    const egress = await startEgressProxy({
      mode: "record",
      allow: [],
      deny: [],
      outwardHosts: [],
      maxBytes: 10000,
      admissionSafety: {
        read: () => ({
          evidenceRevision: "1",
          trustRevision: "1",
          authorityEpoch: epoch,
          scope: "turn",
          policyHash: null,
          restricted: false,
          recordingAvailable: true,
          authorityCurrent: true,
        }),
        subscribe: () => () => {},
      },
      admitted: () => {
        if (explicitRefusal) throw new EgressAdmissionRefused();
        epoch = "changed";
      },
      observe: () => {},
    });
    const relay = new TurnInferenceRelay({
      req: { workerSandbox: { egress } } as unknown as StartTurnRequest,
      profile: DEFAULT_PROFILES[0]!,
      turnEnvironment: { CLAUDE_CONFIG_DIR: tempDir() },
      brainPath: tempDir(),
    });
    try {
      relay.start();
      const send = () =>
        new Promise<{ status: number; message: string }>((resolve, reject) => {
          const req = request(
            {
              socketPath: join(egress.dir, "inference.sock"),
              path: "/v1/messages",
              method: "POST",
            },
            (res) => {
              let body = "";
              res.on("data", (chunk) => {
                body += chunk;
              });
              res.on("end", () => {
                const parsed = JSON.parse(body);
                expect(parsed.type).toBe("error");
                expect(Object.keys(parsed.error).sort()).toEqual(["message", "type"]);
                expect(parsed.error.type).toBe("brain_inference_refused");
                resolve({ status: res.statusCode!, message: parsed.error.message });
              });
              res.on("error", reject);
            },
          );
          req.on("error", reject);
          req.end("{}");
        });
      /** The runtime's failure for one refusal, as the installed runtime words it. */
      const failureFor = (refusal: { status: number; message: string }) => {
        const adapter = new StreamAdapter(undefined, {
          subscriptionAuth: true,
          claimRelayRefusal: (text) => relay.claimRefusal(text),
        });
        adapter.adapt({
          type: "assistant",
          error: "authentication_failed",
          message: {
            content: [
              {
                type: "text",
                text: `Failed to authenticate. API Error: ${refusal.status} ${refusal.message}`,
              },
            ],
          },
        } as SDKMessage);
        return adapter.pendingFailure();
      };
      const NAMED = /^Inference network admission refused \(brain-refusal-[0-9a-f]{32}\)$/;
      const first = await send();
      expect(first.status).toBe(403);
      expect(first.message, "RELAY_REFUSAL_ANSWER_NAMES_ITS_REFUSAL").toMatch(NAMED);
      expect(failureFor(first)).toEqual({
        errorClass: "host_refused",
        status: 403,
        message: "The host refused this model request (safety changed during admission).",
      });
      // That failure spent its refusal (#5612 item 55): the relay holds no evidence for another.
      expect(
        relay.claimRefusal(`Failed to authenticate. API Error: 403 ${first.message}`),
        "RELAY_REFUSAL_SPENT_BY_ITS_FAILURE",
      ).toBeUndefined();
      // Two more refusals, for two causes, arrive before the runtime reports the earlier one: each failure still
      // names its own refusal, and so its own cause.
      epoch = "initial";
      const second = await send();
      explicitRefusal = true;
      const third = await send();
      expect([second.message, third.message], "RELAY_REFUSAL_ANSWERS_NAME_NO_CAUSE").toEqual([
        expect.stringMatching(NAMED),
        expect.stringMatching(NAMED),
      ]);
      expect(second.message, "RELAY_REFUSAL_IDENTITIES_DISTINCT").not.toBe(third.message);
      const thirdFailure = failureFor(third);
      expect(failureFor(second), "DELAYED_FAILURE_NAMES_ITS_OWN_CAUSE").toEqual({
        errorClass: "host_refused",
        status: 403,
        message: "The host refused this model request (safety changed during admission).",
      });
      expect(thirdFailure, "LATER_FAILURE_NAMES_ITS_OWN_CAUSE").toEqual({
        errorClass: "host_refused",
        status: 403,
        message: "The host refused this model request (the host did not admit this connection).",
      });
    } finally {
      relay.stop();
      relay.unlink();
      egress.stop();
    }
  });

  // #5612 item 47: a refusal answered before its audit line settled reaches the backend's log once per cause, by its
  // code alone; a settled refusal and a forwarded request log nothing.
  test("a refusal whose recording is unsettled is logged once per cause at WARN, with no backend text", () => {
    const logs: { level: string; message: string; attrs: unknown }[] = [];
    const relay = new TurnInferenceRelay({
      req: {} as StartTurnRequest,
      profile: DEFAULT_PROFILES[0]!,
      turnEnvironment: undefined,
      brainPath: tempDir(),
      log: (level, message, attrs) => logs.push({ level, message, attrs }),
    });
    const refused = {
      method: "POST",
      path: "/v1/messages",
      outcome: "refused" as const,
      status: 403,
      reason: "Inference network admission refused",
    };
    relay.observe({ ...refused, denialReason: "training_declined" });
    relay.observe({ method: "POST", path: "/v1/messages", outcome: "forwarded", status: 200 });
    expect(logs, "UNSETTLED_SETTLED_REFUSAL_NOT_LOGGED").toEqual([]);
    relay.observe({ ...refused, denialReason: "training_unconfirmed", recording: "unsettled" });
    relay.observe({ ...refused, denialReason: "training_unconfirmed", recording: "unsettled" });
    relay.observe({ ...refused, recording: "unsettled" });
    expect(logs, "UNSETTLED_REFUSAL_LOGGED_ONCE_PER_CAUSE").toEqual([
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
    expect(JSON.stringify(logs), "UNSETTLED_REFUSAL_LOG_HOLDS_NO_RELAY_TEXT").not.toContain(
      "Inference network admission refused",
    );
    // Distinct causes name none on the turn's failure, which is still the host's refusal (#5612 item 50).
    expect(relay.claimRefusal(UNNAMED), "RELAY_REFUSAL_OBSERVED_NAMES_NO_CAUSE").toEqual({
      reason: undefined,
    });
  });

  // #5612 item 55: a refusal is evidence for the failure of the request it refused, and is spent by that failure. A
  // request forwarded after it is the newest, so the runtime error reported next can be its own; and a provider's
  // error answer forwarded since the last failure cannot be told apart from a refusal beside it.
  test("relay evidence binds to the request it refused, not to the turn", () => {
    const relay = new TurnInferenceRelay({
      req: {} as StartTurnRequest,
      profile: DEFAULT_PROFILES[0]!,
      turnEnvironment: undefined,
      brainPath: tempDir(),
    });
    const refused = (denialReason?: string) =>
      relay.observe({
        method: "POST",
        path: "/v1/messages",
        outcome: "refused",
        status: 403,
        reason: "Inference request refused",
        ...(denialReason ? { denialReason } : {}),
      });
    const forwarded = (status: number) =>
      relay.observe({ method: "POST", path: "/v1/messages", outcome: "forwarded", status });
    expect(relay.claimRefusal(UNNAMED), "EVIDENCE_NONE_BEFORE_ANY").toBeUndefined();
    // A request answered, then one refused: the refusal explains the next failure, once.
    forwarded(200);
    refused("training_unconfirmed");
    expect(relay.claimRefusal(UNNAMED), "EVIDENCE_BOUND_TO_ITS_FAILURE").toEqual({
      reason: "training_unconfirmed",
    });
    expect(relay.claimRefusal(UNNAMED), "EVIDENCE_SPENT_BY_ITS_FAILURE").toBeUndefined();
    // Refused, then a request forwarded: the forwarded request is the newer one.
    refused("training_unconfirmed");
    forwarded(401);
    expect(relay.claimRefusal(UNNAMED), "EVIDENCE_CLEARED_BY_A_LATER_FORWARD").toBeUndefined();
    refused("training_unconfirmed");
    forwarded(200);
    expect(relay.claimRefusal(UNNAMED), "EVIDENCE_CLEARED_BY_A_LATER_ANSWER").toBeUndefined();
    // A provider's error answer, then a refusal: either can be the failure reported next.
    forwarded(529);
    refused("relay_busy");
    expect(
      relay.claimRefusal(UNNAMED),
      "EVIDENCE_AMBIGUOUS_BESIDE_A_PROVIDER_FAILURE",
    ).toBeUndefined();
    // That failure spent the ambiguity too: a refusal after it explains the next one.
    refused("training_declined");
    expect(relay.claimRefusal(UNNAMED), "EVIDENCE_AFTER_AN_AMBIGUOUS_FAILURE").toEqual({
      reason: "training_declined",
    });
    // Retries the relay refused each time are one failure's evidence; distinct causes name none.
    refused("relay_busy");
    refused("relay_busy");
    expect(relay.claimRefusal(UNNAMED), "EVIDENCE_RETRIES_ONE_CAUSE").toEqual({
      reason: "relay_busy",
    });
    refused("relay_busy");
    refused("training_unconfirmed");
    expect(relay.claimRefusal(UNNAMED), "EVIDENCE_DISTINCT_CAUSES_NAME_NONE").toEqual({
      reason: undefined,
    });
  });

  function relayFor(env: Record<string, string | undefined> = {}) {
    const config = tempDir();
    const req = { workerSandbox: { egress: { dir: tempDir() } } } as unknown as StartTurnRequest;
    const profile = { ...DEFAULT_PROFILES[0]!, billing: "subscription" } as InferenceProfile;
    return new TurnInferenceRelay({
      req,
      profile,
      turnEnvironment: { CLAUDE_CONFIG_DIR: config, ...env },
      brainPath: tempDir(),
    });
  }
  const qualified = (baseUrl: string) => ({
    sources: [{ source: "flagSettings", settings: { env: { ANTHROPIC_BASE_URL: baseUrl } } }],
    effective: { env: { ANTHROPIC_BASE_URL: baseUrl } },
  });

  test("a turn without prepared egress runs no relay", () => {
    const relay = new TurnInferenceRelay({
      req: {} as StartTurnRequest,
      profile: DEFAULT_PROFILES[0]!,
      turnEnvironment: undefined,
      brainPath: tempDir(),
    });
    expect(relay.egress).toBeUndefined();
    expect(relay.hostLogin).toBeUndefined();
    relay.start();
    expect(relay.stop()).toBeUndefined();
  });

  test("qualifies only the relay's own route, and authorizes nothing before that", () => {
    const relay = relayFor();
    expect(relay.selectedUpstream).toBe("https://api.anthropic.com");
    expect(relay.qualify(undefined, true, undefined)).toBe(
      "the native inference settings sources are not qualified for this prepared transport",
    );
    expect(relay.qualify({ sources: [{ source: "userSettings" }] }, true, undefined)).toBe(
      "the native inference settings sources are not qualified for this prepared transport",
    );
    expect(relay.qualify(qualified("https://elsewhere.example"), true, undefined)).toBe(
      "the native inference source selects a destination not qualified for this prepared transport",
    );
    expect(relay.qualify({ sources: [], effective: { env: {} } }, true, undefined)).toBe(
      "native settings refused the prepared inference transport",
    );
    expect(relay.qualify(qualified(relay.baseUrl), true, undefined)).toBeUndefined();
  });

  test("managed discovery overrides and unreadable effective pins are refused before relay authorization", () => {
    for (const observed of ["true", undefined]) {
      const relay = relayFor(),
        report = qualified(relay.baseUrl);
      Object.assign(report.effective.env, { ENABLE_TOOL_SEARCH: observed });
      expect(relay.qualify(report, true, { ENABLE_TOOL_SEARCH: "false" })).toBe(
        "native settings refused the retained tool-search selection",
      );
    }
    const relay = relayFor(),
      report = qualified(relay.baseUrl);
    Object.assign(report.effective.env, { ENABLE_TOOL_SEARCH: "false" });
    expect(relay.qualify(report, true, { ENABLE_TOOL_SEARCH: "false" })).toBeUndefined();
  });

  test("an unlisted custom origin is refused before the host login", () => {
    const relay = relayFor({ ANTHROPIC_BASE_URL: "https://gateway.example/v1" });
    expect(relay.qualify(qualified(relay.baseUrl), true, undefined)).toBe(
      "the selected inference origin is not authorized to receive the host Claude login; list its exact origin in BRAIN_UI_CLAUDE_OAUTH_ORIGINS",
    );
  });

  test("changed native route inputs refuse the transport first", () => {
    const relay = relayFor();
    relay.routeInputs = {
      assertUnchanged: () => {
        throw new Error("changed");
      },
      close: async () => {},
    } as never;
    expect(relay.qualify(qualified(relay.baseUrl), true, undefined)).toBe(
      "native inference settings changed during startup",
    );
  });

  test("a route comparison ignores trailing slashes but nothing else", () => {
    expect(sameRoute("https://gateway.example/v1/", "https://gateway.example/v1")).toBe(true);
    expect(sameRoute("https://user@gateway.example/v1", "https://gateway.example/v1")).toBe(false);
    expect(sameRoute("https://gateway.example/v2", "https://gateway.example/v1")).toBe(false);
    expect(hostLoginFile(tempDir(), tempDir())).toEqual({ mask: [], inBrain: false });
  });

  // #5573: the class the relay reports is the class of the credential the profile sends, header by header:
  // an Anthropic login token is a subscription credential wherever it travels, any other credential is a key.
  // Fictional values only; each is read from a variable the profile names.
  /** A turn proxy's operation that admits everything: these tests are about the credential, not the budget. */
  function admittingEgress() {
    const operation = {
      signal: new AbortController().signal,
      admit: async () => true,
      charge: () => ({ ok: true }),
      prepare: () => ({ ok: true }),
      dispatch: (send: () => void) => {
        send();
        return { ok: true };
      },
      failure: () => undefined,
      finish: () => {},
      mark: () => {},
      observeUsage: () => {},
      pendingRecording: () => [],
      reason: () => undefined,
    };
    return { dir: tempDir(), inference: () => operation };
  }
  /** A loopback upstream that records the credential headers of each request it receives. */
  function credentialUpstream() {
    const seen: { authorization: string | null; apiKey: string | null }[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(incoming) {
        seen.push({
          authorization: incoming.headers.get("authorization"),
          apiKey: incoming.headers.get("x-api-key"),
        });
        await incoming.arrayBuffer();
        return Response.json({ type: "message", usage: { input_tokens: 1, output_tokens: 1 } });
      },
    });
    return { seen, origin: server.url.origin, stop: () => server.stop(true) };
  }
  /** What the worker's CLI would do: one Messages request through the relay's socket. Resolves the relay's status. */
  function sendThrough(dir: string): Promise<number> {
    const body = Buffer.from(
      JSON.stringify({
        model: "claude-haiku-4-5",
        messages: [{ role: "user", content: "Ithaca?" }],
      }),
    );
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          socketPath: join(dir, "inference.sock"),
          method: "POST",
          path: "/v1/messages",
          headers: {
            "content-type": "application/json",
            "content-length": String(body.byteLength),
          },
        },
        (incoming) => {
          incoming.resume();
          incoming.on("end", () => resolve(incoming.statusCode ?? 0)).on("error", reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  }
  const PROFILE_LOGIN = "sk-ant-oat01-odysseus-profile-login";
  function profileRelay(declared: { authToken?: string; apiKey?: string }, upstream: string) {
    const names = { authToken: "ITHACA_CLAUDE_BEARER", apiKey: "ITHACA_CLAUDE_KEY" } as const;
    const previous = { authToken: process.env[names.authToken], apiKey: process.env[names.apiKey] };
    const reports: { origin: string; billing: string | null }[] = [];
    try {
      for (const field of ["authToken", "apiKey"] as const) {
        if (declared[field] === undefined) delete process.env[names[field]];
        else process.env[names[field]] = declared[field];
      }
      const [profile] = defineProfiles([
        {
          id: "ithaca-gateway",
          label: "Ithaca gateway",
          ...(declared.authToken !== undefined ? { authTokenEnv: names.authToken } : {}),
          ...(declared.apiKey !== undefined ? { apiKeyEnv: names.apiKey } : {}),
        },
      ]);
      const egress = admittingEgress();
      const req = {
        workerSandbox: { egress },
        inferenceRelayOrigin: (origin: string, billing: string | null) => {
          reports.push({ origin, billing });
        },
      } as unknown as StartTurnRequest;
      return {
        reports,
        egress,
        relay: new TurnInferenceRelay({
          req,
          profile: profile!,
          turnEnvironment: { CLAUDE_CONFIG_DIR: tempDir(), ANTHROPIC_BASE_URL: upstream },
          brainPath: tempDir(),
        }),
      };
    } finally {
      for (const field of ["authToken", "apiKey"] as const) {
        if (previous[field] === undefined) delete process.env[names[field]];
        else process.env[names[field]] = previous[field];
      }
    }
  }

  // The relay is asked for its credential by a real request, so what is reported is checked against what is sent.
  test("a login token a profile sends through ANTHROPIC_AUTH_TOKEN is reported and sent as a subscription, another bearer as API (#5573)", async () => {
    for (const [token, billing, label, sent] of [
      [
        PROFILE_LOGIN,
        "subscription",
        "CLAUDE_RELAY_AUTH_TOKEN_LOGIN_IS_SUBSCRIPTION",
        "CLAUDE_RELAY_SENDS_THE_PROFILE_LOGIN",
      ],
      [
        "ithaca-gateway-bearer",
        "api",
        "CLAUDE_RELAY_AUTH_TOKEN_KEY_IS_API",
        "CLAUDE_RELAY_SENDS_THE_PROFILE_BEARER",
      ],
    ] as const) {
      const upstream = credentialUpstream();
      const { relay, reports, egress } = profileRelay({ authToken: token }, upstream.origin);
      try {
        relay.start();
        expect(reports, label).toEqual([{ origin: upstream.origin, billing }]);
        expect(
          relay.qualify(qualified(relay.baseUrl), true, undefined),
          "the relay may hand out its credential",
        ).toBeUndefined();
        expect(await sendThrough(egress.dir), "the request is forwarded").toBe(200);
        expect(upstream.seen, sent).toEqual([{ authorization: `Bearer ${token}`, apiKey: null }]);
      } finally {
        relay.stop();
        relay.unlink();
        upstream.stop();
      }
    }
  });

  // #5612 F1 review F1: an ordinary turn's relay hands its evidence each request it sends, so a refusal's identity a
  // tool's output carries to the provider is retired before the provider can repeat it; a refusal it does not carry
  // still explains its own failure.
  test("an ordinary turn's relay retires a refusal identity a sent request carries, and keeps the others", async () => {
    const upstream = credentialUpstream();
    const { relay, egress } = profileRelay({ apiKey: "ithaca-gateway-key" }, upstream.origin);
    const exchange = (method: string, body?: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const outgoing = request(
          { socketPath: join(egress.dir, "inference.sock"), method, path: "/v1/messages" },
          (incoming) => {
            let text = "";
            incoming.on("data", (chunk) => (text += chunk));
            incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, body: text }));
            incoming.on("error", reject);
          },
        );
        outgoing.on("error", reject);
        outgoing.end(body);
      });
    const nameOf = (answer: { body: string }) =>
      /brain-refusal-[0-9a-f]{32}/.exec(JSON.parse(answer.body).error.message)![0];
    const repeated = (name: string) =>
      `Failed to authenticate. API Error: 401 Only inference requests are relayed (${name})`;
    try {
      relay.start();
      expect(relay.qualify(qualified(relay.baseUrl), true, undefined)).toBeUndefined();
      const carried = nameOf(await exchange("GET"));
      const kept = nameOf(await exchange("GET"));
      const sent = await exchange(
        "POST",
        JSON.stringify({ messages: [{ role: "user", content: `The tool printed: ${carried}` }] }),
      );
      expect(sent.status, "the request that carries it was forwarded").toBe(200);
      expect(upstream.seen, "the provider received it").toHaveLength(1);
      expect(relay.claimRefusal(repeated(carried)), "TURN_RELAY_RETIRES_CARRIED_IDENTITY").toBe(
        undefined,
      );
      expect(relay.claimRefusal(repeated(kept)), "TURN_RELAY_KEEPS_UNCARRIED_IDENTITY").toEqual({
        reason: undefined,
      });
    } finally {
      relay.stop();
      relay.unlink();
      upstream.stop();
    }
  });

  // #5573 review F3: no class is no training recipient, not a refused turn. Ordinary inference runs as configured.
  test("a profile that would send a login token and an API key together has no class: the turn runs and reports none (#5573)", async () => {
    const upstream = credentialUpstream();
    try {
      const outcome = (() => {
        try {
          return profileRelay(
            { authToken: PROFILE_LOGIN, apiKey: "ithaca-gateway-key" },
            upstream.origin,
          );
        } catch (error) {
          return error;
        }
      })();
      expect(outcome, "CLAUDE_RELAY_MIXED_CLASS_RUNS").not.toBeInstanceOf(Error);
      const { relay, reports, egress } = outcome as ReturnType<typeof profileRelay>;
      try {
        relay.start();
        expect(reports, "CLAUDE_RELAY_MIXED_CLASS_REPORTS_NO_CLASS").toEqual([
          { origin: upstream.origin, billing: null },
        ]);
        expect(
          relay.qualify(qualified(relay.baseUrl), true, undefined),
          "the relay may hand out its credential",
        ).toBeUndefined();
        expect(await sendThrough(egress.dir), "CLAUDE_RELAY_MIXED_CLASS_RUNS_INFERENCE").toBe(200);
        expect(upstream.seen, "the request carries the credential as configured").toEqual([
          { authorization: `Bearer ${PROFILE_LOGIN}`, apiKey: "ithaca-gateway-key" },
        ]);
      } finally {
        relay.stop();
        relay.unlink();
      }
    } finally {
      upstream.stop();
    }
  });
});

describe("promptGateCheck", () => {
  function gate(overrides: { account?: unknown; initialize?: () => Promise<unknown> } = {}) {
    const { terminal, abortController } = terminalFixture();
    const activity: BackendActivityEvent[] = [];
    const reported: unknown[] = [];
    const check = promptGateCheck({
      queryHandle: Promise.resolve({} as Query),
      initialize: (overrides.initialize ?? (async () => ({ account: overrides.account }))) as never,
      sdkTurn: { subscriptionOnly: true },
      relay: undefined,
      terminal,
      runtimeRequirements: [],
      phase: "start before prompt release",
      abortController,
      profileId: "default",
      log: () => {},
      reportActivity: (event) => activity.push(event),
      reportRuntime: (...args) => reported.push(args),
    });
    return { check, terminal, abortController, activity, reported };
  }

  test("direct API turns also withhold the prompt when effective discovery is clamped or unreadable", async () => {
    for (const observed of ["true", undefined, "false"]) {
      const { terminal, abortController } = terminalFixture();
      const query = {
        async getSettings() {
          return { effective: { env: { ENABLE_TOOL_SEARCH: observed } } };
        },
      } as unknown as Query;
      const check = promptGateCheck({
        queryHandle: Promise.resolve(query),
        initialize: async () => ({}) as never,
        sdkTurn: { subscriptionOnly: false, pinnedSettingsEnv: { ENABLE_TOOL_SEARCH: "false" } },
        relay: undefined,
        terminal,
        runtimeRequirements: [],
        phase: "start",
        abortController,
        profileId: "fixture",
        log() {},
        reportActivity() {},
        reportRuntime() {},
      });
      expect(await check()).toBe(observed === "false");
      expect(terminal.withheld).toBe(observed !== "false");
    }
  });

  test("a subscription turn the CLI would bill elsewhere is refused and withheld", async () => {
    const { check, terminal, abortController, activity, reported } = gate({ account: undefined });
    expect(await check()).toBe(false);
    expect(terminal.refused).toMatchObject({
      code: "CLAUDE_AUTH",
      failure: { errorClass: "subscription_required" },
    });
    expect(terminal.withheld).toBe(true);
    expect(abortController.signal.aborted).toBe(true);
    expect(activity).toMatchObject([{ kind: "auth_failure", errorClass: "subscription_required" }]);
    expect(reported).toHaveLength(1);
  });

  test("a handshake failure refuses the turn, unless the host cancelled it", async () => {
    const failed = gate({
      initialize: async () => {
        throw new Error("no handshake");
      },
    });
    expect(await failed.check()).toBe(false);
    expect(failed.terminal.refused?.message).toContain(
      "Claude Code did not complete its handshake: no handshake",
    );

    const cancelled = gate({
      initialize: async () => {
        cancelled.abortController.abort();
        throw new Error("aborted");
      },
    });
    expect(await cancelled.check()).toBe(false);
    expect(cancelled.terminal.refused).toBeNull();
    expect(cancelled.terminal.withheld).toBe(true);
  });
});

describe("runTurnStream", () => {
  function streamOf(messages: unknown[], thrown?: Error): AsyncIterable<SDKMessage> {
    return (async function* () {
      for (const message of messages) yield message as SDKMessage;
      if (thrown) throw thrown;
    })();
  }
  function run(
    messages: unknown[],
    options: {
      thrown?: Error;
      sessionId?: string;
      frames?: ServerMessage[];
      outputSpeed?: "fast" | "standard";
      /** A new relayed session's first prompt, and the stubbed SDK's untyped title request (#5694). */
      title?: { prompt: string; generate?: unknown; logged?: string[] };
      input?: ReturnType<typeof createTurnInput>;
    } = {},
  ) {
    const sink = bridge();
    const abortController = new AbortController();
    const frames = new TurnFrames(sink.bridge, options.sessionId ?? null);
    const terminal = new TurnTerminal({
      frames,
      hostSignal: new AbortController().signal,
      abortController,
      startedAt: Date.now(),
      pendingFailure: () => null,
    });
    const adopted: string[] = [];
    const inputs: TurnStreamInputs = {
      stream: Object.assign(
        streamOf(messages, options.thrown),
        options.title?.generate !== undefined
          ? { generateSessionTitle: options.title.generate }
          : {},
      ),
      input: options.input ?? createTurnInput("hello"),
      adapter: new StreamAdapter(undefined, { subscriptionAuth: true }),
      frames,
      terminal,
      req: { sessionId: options.sessionId },
      backendId: "claude",
      profileId: "default",
      account: Promise.resolve(undefined),
      reportActivity: () => {},
      reportRuntime: () => {},
      runtimeRequirements: [],
      probedVersion: undefined,
      turnLock: {
        acquireForTool: async () => ({ ok: true }),
        releaseForTool: () => {},
        close: () => {},
      },
      limits: new WorkerLimitReporter(() => {}),
      observeAnswerText: undefined,
      abortController,
      ackGrace: {},
      adoptSessionId: (id) => adopted.push(id),
      ...(options.outputSpeed ? { outputSpeed: options.outputSpeed } : {}),
      ...(options.title
        ? {
            sessionTitle: {
              prompt: options.title.prompt,
              log: (_level: string, message: string) => options.title!.logged?.push(message),
            },
          }
        : {}),
    };
    return { done: runTurnStream(inputs), frames: sink.frames, adopted, terminal };
  }
  const sdkResult = {
    type: "result",
    subtype: "success",
    session_id: "s1",
    total_cost_usd: 0.01,
    duration_ms: 5,
    num_turns: 1,
    is_error: false,
    result: "ok",
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
  };

  test("a new relayed session asks for its title at init and keeps its input open until the title settles (#5694)", async () => {
    const calls: Array<[string, unknown]> = [];
    let answer!: () => void;
    const input = createTurnInput("Odysseus checks the harbour notice.");
    const turn = run([{ type: "system", subtype: "init", session_id: "s1" }, sdkResult], {
      input,
      title: {
        prompt: "Odysseus checks the harbour notice.",
        generate: (description: string, options: unknown) => {
          calls.push([description, options]);
          return new Promise<string>((resolve) => {
            answer = () => resolve("Harbour notice check");
          });
        },
      },
    });
    await until(() => calls.length === 1, "title requested");
    expect(calls, "PERSISTED_AS_AI_TITLE").toEqual([
      ["Odysseus checks the harbour notice.", { persist: true }],
    ]);
    await Bun.sleep(20);
    expect(input.closed, "INPUT_OPEN_WHILE_TITLE_PENDING").toBe(false);
    answer();
    await turn.done;
    expect(input.closed).toBe(true);
    expect(turn.frames.filter((frame) => frame.type === "result")).toHaveLength(1);
  });

  for (const [label, generate] of [
    ["is absent", undefined],
    [
      "throws",
      () => {
        throw new Error("Harbour closed");
      },
    ],
    ["rejects", () => Promise.reject(new Error("Harbour closed"))],
  ] as const) {
    test(`a turn whose title request ${label} completes normally and logs it (#5694)`, async () => {
      const logged: string[] = [];
      const turn = run([{ type: "system", subtype: "init", session_id: "s1" }, sdkResult], {
        title: { prompt: "Odysseus checks the harbour notice.", generate, logged },
      });
      await turn.done;
      expect(turn.frames.at(-1), "TURN_COMPLETES").toMatchObject({ type: "result" });
      expect(turn.terminal.sawResult).toBe(true);
      expect(logged, "FAILURE_LOGGED_ONCE").toHaveLength(1);
    });
  }

  test("announces a new session, adopts its id and ends on exactly one result", async () => {
    const turn = run([
      { type: "system", subtype: "init", session_id: "s1" },
      sdkResult,
      { ...sdkResult, duration_ms: 9 },
    ]);
    await turn.done;
    expect(turn.adopted).toEqual(["s1"]);
    expect(turn.frames[0]).toMatchObject({ type: "session_info", sessionId: "s1", isNew: true });
    expect(turn.frames.filter((frame) => frame.type === "result")).toHaveLength(1);
    expect(turn.frames.at(-1)).toMatchObject({ type: "result", durationMs: 5 });
  });

  // #4310 F7: a fast turn that the runtime dropped to standard speed is never a plain success.
  test("a fast turn that fell back to standard speed is reported as fast_output_unavailable, keeping its usage", async () => {
    const assistant = (speed: string) => ({
      type: "assistant",
      session_id: "s1",
      parent_tool_use_id: null,
      message: {
        id: "m1",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: "Odysseus sails." }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1, speed },
      },
    });
    const init = { type: "system", subtype: "init", session_id: "s1" };
    for (const [label, messages] of [
      ["standard response", [init, assistant("standard"), { ...sdkResult, fast_mode_state: "on" }]],
      ["cooldown result", [init, assistant("fast"), { ...sdkResult, fast_mode_state: "cooldown" }]],
    ] as const) {
      const turn = run([...messages], { outputSpeed: "fast" });
      await turn.done;
      const result = turn.frames.find((frame) => frame.type === "result");
      expect(result, `FAST_FALLBACK_${label}_NOT_SUCCESS`).toMatchObject({
        outcome: "error",
        isError: true,
        failure: { errorClass: "fast_output_unavailable" },
      });
    }
    const served = run([init, assistant("fast"), { ...sdkResult, fast_mode_state: "on" }], {
      outputSpeed: "fast",
    });
    await served.done;
    expect(
      served.frames.find((frame) => frame.type === "result"),
      "FAST_SERVED_IS_SUCCESS",
    ).toMatchObject({ outcome: "success" });
    const standard = run([init, assistant("standard"), { ...sdkResult, fast_mode_state: "off" }], {
      outputSpeed: "standard",
    });
    await standard.done;
    expect(
      standard.frames.find((frame) => frame.type === "result"),
      "STANDARD_SESSION_UNCHANGED",
    ).toMatchObject({ outcome: "success" });
  });

  // #4310 (ruling 2026-11-27): the runtime's provider policy refusing a direct
  // fast turn at startup is named fast_output_unavailable, not a failed handshake.
  test("a provider-policy startup refusal of a fast turn is named fast_output_unavailable", async () => {
    const refusal = {
      ...sdkResult,
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Ithaca's provider is not allowed."],
      startup_failure_reason: "provider_not_allowed",
    };
    const turn = run([{ type: "system", subtype: "init", session_id: "s1" }, refusal], {
      outputSpeed: "fast",
    });
    await turn.done;
    const result = { ...turn.frames.find((frame) => frame.type === "result") } as {
      failure?: { errorClass?: string; message?: string };
    };
    expect(result.failure?.errorClass, "PROVIDER_REFUSAL_NAMED").toBe("fast_output_unavailable");
    expect(result.failure?.message, "PROVIDER_REFUSAL_REASON").toContain(
      "first-party provider policy",
    );
    expect(
      turn.terminal.refused?.failure?.errorClass,
      "PROVIDER_REFUSAL_OUTRANKS_HANDSHAKE_FAILURE",
    ).toBe("fast_output_unavailable");
  });

  test("a stream that ends without a result fails the turn", async () => {
    const turn = run([{ type: "system", subtype: "init", session_id: "s1" }]);
    await turn.done;
    expect(turn.frames.slice(-2)).toMatchObject([
      { type: "error", code: "CLAUDE_NO_RESULT" },
      { type: "result", outcome: "error" },
    ]);
  });

  test("a stream that throws is failed in place; one that throws after its result keeps it", async () => {
    const thrown = run([{ type: "system", subtype: "init", session_id: "s1" }], {
      thrown: new Error("broken pipe"),
    });
    await thrown.done;
    expect(thrown.frames.slice(-2)).toMatchObject([
      { type: "error", message: "broken pipe" },
      { type: "result", outcome: "error" },
    ]);

    const late = run([{ type: "system", subtype: "init", session_id: "s1" }, sdkResult], {
      thrown: new Error("late"),
    });
    await late.done;
    expect(late.frames.at(-1)).toMatchObject({ type: "result", outcome: "success" });
    expect(late.frames.some((frame) => frame.type === "error")).toBe(false);
  });

  test("a failure of the failure handling escapes once, marked", async () => {
    const turn = run([], { thrown: new Error("broken") });
    turn.terminal.fail = async () => {
      throw new Error("handler failed");
    };
    const escaped = await turn.done.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(escaped).toBeInstanceOf(TurnFailureEscape);
    expect((escaped as TurnFailureEscape).cause).toEqual(new Error("handler failed"));
  });
});
