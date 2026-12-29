/**
 * How the installed native runtime reports a host relay refusal (#5612 item 63). The caller denies all external
 * network and binds a scratch directory at the worker's egress directory. A real relay serves the runtime there. The
 * turn's options come from the production assembly; only the launcher is replaced. Each turn has evidence of its own,
 * as each production turn's relay does. By the mode the caller names:
 *
 * - `identity`: the turn's first model request is forwarded to a loopback provider that fails it (529, overloaded),
 *   and the runtime's retry is refused at the relay's dispatch boundary, as a turn's Google check refuses one: with a
 *   provider error forwarded before it, only the identity the runtime's failure repeats can bind that failure to the
 *   refusal (#5612 F1 review). The resumed turn's requests are forwarded and answered.
 * - `stop` (#5612 item 77): every model request is forwarded, and the relay itself ends each answer's stream after its
 *   first chunk: the first for its byte allowance, every later one for a change in the turn's safety (#5612 item 87),
 *   so the turn's failure shows which attempt's stop it is bound to. The runtime reads a broken connection, retries and
 *   falls back to a request that does not stream, which the relay ends too. Each answer carries the provider's
 *   `request-id`, which the runtime does not report with a lost connection (#5612 item 86).
 * - `mixed` (#5612 item 87): the provider breaks the first answer's stream itself, and the relay ends every later one,
 *   as in `stop`: an upstream break before the relay's stops keeps the lost connection the provider's.
 * - `helper` (#5612 item 78): the caller gives the runtime managed settings that name an `apiKeyHelper` that fails,
 *   and the relay refuses every model request at its dispatch boundary.
 *
 * `stop`, `mixed` and `helper` lower the runtime's retries (`CLAUDE_CODE_MAX_RETRIES`), which change how often it
 * retries and not how it words or binds the failure: with its default ten retries and their backoff, one `stop` turn
 * takes about three minutes, past any test's watchdog (#5612 item 87).
 */
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ANTHROPIC_INFERENCE_ROUTES,
  InferenceRefusalEvidence,
  WORKER_EGRESS_DIR,
  startInferenceRelay,
  type InferenceRelayEvent,
} from "@schlessera/brain-host-runtime/internal";
import { createClaudeSdkTurn } from "../../src/sdk-options.js";
import { StreamAdapter } from "../../src/stream-adapter.js";
import { nativeModelReply } from "../helpers/native-model-reply.js";

const scratch = process.argv[2]!;
const mode = (process.argv[3] ?? "identity") as "identity" | "stop" | "mixed" | "helper";
/** What the provider received, by turn. */
const sent: { refused: string[]; resumed: string[] } = { refused: [], resumed: [] };
let current: keyof typeof sent = "refused";
let failedOnce = false;
let answers = 0;
const provider = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const body = await request.text();
    sent[current].push(body);
    // The relay ends each answer after its first chunk: the provider streams on, except where it breaks the first.
    if (mode === "stop" || mode === "mixed") {
      const answer = ++answers;
      const chunk = new TextEncoder().encode(`event: ping\ndata: {"type":"ping"}\n\n`);
      let pulled = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (mode === "mixed" && answer === 1 && pulled > 0) {
              controller.error(new Error("The provider's stream broke off."));
              return;
            }
            pulled++;
            controller.enqueue(chunk);
            await Bun.sleep(20);
          },
        }),
        {
          headers: {
            "content-type": body.includes('"stream":true') ? "text/event-stream" : "application/json",
            "request-id": `req_ithaca${String(answer).padStart(4, "0")}`,
          },
        },
      );
    }
    // The turn's first model request fails at the provider: an error forwarded before the refusal.
    if (!failedOnce) {
      failedOnce = true;
      return Response.json(
        { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
        { status: 529 },
      );
    }
    if (!body.includes('"stream":true'))
      return Response.json({
        id: "msg_ithaca",
        type: "message",
        role: "assistant",
        model: "claude-probe",
        content: [{ type: "text", text: "Done." }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    return nativeModelReply();
  },
});

/**
 * One request's admission: the second model request, the runtime's retry of the one the provider failed, is refused at
 * dispatch, as a turn's Google check refuses one.
 */
let dispatches = 0;
let operations = 0;
function operation() {
  const controller = new AbortController();
  let outcome: string | undefined;
  /**
   * `stop` and `mixed`: the answer's first chunk is within the turn's allowance and the next is not, the first
   * request's for its byte budget, every later one's for a change in the turn's safety. `mixed` leaves the first, which
   * the provider breaks, alone.
   */
  const attempt = ++operations;
  const stops = mode === "stop" || (mode === "mixed" && attempt > 1);
  const cause = attempt === 1 ? ("budget" as const) : ("safety_changed" as const);
  let streaming = false,
    chunks = 0,
    spent = false;
  return {
    async admit() {
      return true;
    },
    prepare: () => ({ ok: true }),
    charge(count: number) {
      if (!stops || !streaming || count === 0) return { ok: true };
      if (chunks++ === 0) return { ok: true };
      spent = true;
      outcome ??= "denied";
      return { ok: false, reason: cause };
    },
    failure: () => (spent ? { ok: false, reason: cause } : undefined),
    dispatch(send: () => void) {
      if (mode === "helper" || (mode === "identity" && ++dispatches === 2)) {
        outcome = "denied";
        controller.abort();
        return { ok: false, reason: "policy_denied" };
      }
      send();
      return { ok: true };
    },
    signal: controller.signal,
    outcome: () => outcome,
    reason: () =>
      outcome !== "denied"
        ? undefined
        : spent
          ? cause === "budget"
            ? "max_bytes_per_turn"
            : "safety_changed"
          : "training_unconfirmed",
    refusal: () => undefined,
    finish(value: string) {
      outcome ??= value;
    },
    mark(name: string) {
      if (name === "firstChunkMs") streaming = true;
    },
    observeUsage() {},
  };
}

const events: InferenceRelayEvent[] = [];
/** The running turn's evidence: each turn has its own, as each production turn's relay does. */
let evidence = new InferenceRefusalEvidence();
const relay = startInferenceRelay({
  upstream: `http://127.0.0.1:${provider.port}`,
  routes: ANTHROPIC_INFERENCE_ROUTES,
  credentials: { "x-api-key": "sk-odysseus-fixture" },
  egress: { inference: () => operation() as never },
  observe: (event) => {
    events.push(event);
    evidence.observe(event);
  },
  forwarding: (request) => evidence.forwarding(request),
});
// The relay's socket lives on another mount than the bound egress directory, so it is reached through a link.
symlinkSync(relay.socketPath, join(WORKER_EGRESS_DIR, "inference.sock"));

const brainPath = join(scratch, "ithaca"),
  home = join(scratch, "home");
mkdirSync(brainPath, { recursive: true });
mkdirSync(home);
// SDK prompt storage belongs to this probe as well as its native child.
process.env.HOME = home;
process.env.CLAUDE_CONFIG_DIR = home;

/** One turn of the production assembly, resuming `sessionId` when given; its messages and its adapter's failure. */
async function turn(sessionId?: string) {
  evidence = new InferenceRefusalEvidence();
  current = sessionId ? "resumed" : "refused";
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), 45_000);
  const sdkTurn = createClaudeSdkTurn({
    backend: { brainPath },
    req: {
      prompt: "Odysseus counts the ships at Ithaca.",
      signal: abortController.signal,
      turnBudgetMs: 30_000,
      ...(sessionId ? { sessionId } : {}),
      bridge: {
        emit() {},
        checkpointPermission() {},
        async requestPermission() {
          return { behavior: "allow" };
        },
      },
    } as never,
    hostInference: { proxyDir: WORKER_EGRESS_DIR },
    turnEnvironment: { HOME: home, CLAUDE_CONFIG_DIR: home, PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
    profile: {
      id: "claude",
      label: "Claude",
      model: "claude-haiku-4-5",
      billing: "subscription",
      requiredEnvKeys: [],
      buildEnv: () => ({}),
    },
    abortController,
    allowedTools: [],
    confirmPatterns: [],
    turnLock: { acquire: () => undefined, release: () => undefined } as never,
    log() {},
  });
  // The turn's failure as a live turn classifies it, bound by this turn's evidence.
  const turnEvidence = evidence;
  const adapter = new StreamAdapter(undefined, {
    subscriptionAuth: true,
    claimRelayRefusal: (text, requestId) => {
      const refusal = turnEvidence.claim(text, requestId);
      return refusal ? { reason: refusal.reason } : undefined;
    },
    claimRelayStop: () => {
      const stop = turnEvidence.claimStop();
      return stop ? { reason: stop.reason } : undefined;
    },
  });
  const messages: SDKMessage[] = [];
  try {
    for await (const message of query({
      prompt: sdkTurn.prompt,
      options: {
        ...sdkTurn.options,
        maxTurns: 2,
        spawnClaudeCodeProcess: (input) =>
          spawn(input.command, input.args, {
            cwd: input.cwd,
            env: mode === "identity" ? input.env : { ...input.env, CLAUDE_CODE_MAX_RETRIES: "1" },
            signal: input.signal,
            stdio: ["pipe", "pipe", "pipe"],
          }),
      },
    })) {
      messages.push(message);
      adapter.adapt(message);
    }
  } catch {
    // The SDK throws after an error result, as recorded (#575); the messages before it are the turn.
  } finally {
    clearTimeout(timer);
  }
  return { messages, failure: adapter.pendingFailure() };
}

const refused = await turn();
const session = refused.messages.find((message) => message.type === "system")?.session_id;
const resumed = mode === "identity" ? await turn(session) : { messages: [] };
relay.stop();
void provider.stop(true);

const apiErrors = (messages: SDKMessage[]) =>
  messages.flatMap((message) =>
    message.type === "assistant" && message.error
      ? [
          {
            error: message.error,
            text: message.message.content
              .map((block) => (block.type === "text" ? block.text : ""))
              .join(""),
            ...(message.request_id !== undefined ? { requestId: message.request_id } : {}),
          },
        ]
      : [],
  );
writeFileSync(
  join(scratch, "result.json"),
  JSON.stringify({
    events,
    refused: {
      apiErrors: apiErrors(refused.messages),
      retries: refused.messages.filter(
        (message) => message.type === "system" && message.subtype === "api_retry",
      ).length,
      failure: refused.failure,
    },
    resumed: {
      result: resumed.messages.find((message) => message.type === "result"),
      apiErrors: apiErrors(resumed.messages),
    },
    sent,
  }),
);
