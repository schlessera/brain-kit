/**
 * The options an autonomous Claude turn is built with (#676). The runtime
 * proof is `tests/autonomous-containment.test.ts`; this pins the assembly the
 * proof exercises, including the refusals that never reach a worker.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKMessage, query } from "@anthropic-ai/claude-agent-sdk";
import {
  INFERENCE_PLACEHOLDER,
  WORKER_INFERENCE_SOCKET,
  type InferenceRelayEvent,
} from "@schlessera/brain-host-runtime/internal";
import type { BackendActivityEvent } from "@schlessera/brain-ui-sdk/server";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { createClaudeBackend } from "../src/backend.js";
import { createClaudeSdkTurn } from "../src/sdk-options.js";
import { TurnInferenceRelay } from "../src/turn-inference-relay.js";
import { mockWorkerHostForSdkStream } from "./helpers/worker-host.js";

const brains: string[] = [];
const finishers: Array<() => Promise<void>> = [];
const credentialKeys = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;
const previousCredentials = new Map<string, string | undefined>();
// The relay-directory assertions diff the temp directory before and after a
// turn. Other test processes create relays in the shared one at the same
// time, so this file gets a temp directory of its own (#4250).
const sharedTmpdir = process.env.TMPDIR;
let privateTmpdir = "";
beforeAll(() => {
  privateTmpdir = mkdtempSync(join(tmpdir(), "claude-autonomous-tmp-"));
  chmodSync(privateTmpdir, 0o755);
  process.env.TMPDIR = privateTmpdir;
});
afterAll(() => {
  if (sharedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = sharedTmpdir;
  rmSync(privateTmpdir, { recursive: true, force: true });
});
beforeEach(() => {
  for (const key of credentialKeys) previousCredentials.set(key, process.env[key]);
});
afterEach(async () => {
  try {
    for (const finish of finishers.splice(0)) await finish();
  } finally {
    try {
      for (const brain of brains.splice(0)) rmSync(brain, { recursive: true, force: true });
    } finally {
      for (const [key, value] of previousCredentials) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      previousCredentials.clear();
    }
  }
});

function ambientCredential(key: string) {
  for (const name of credentialKeys) delete process.env[name];
  if (key !== "none") process.env[key] = "sk-odysseus-fixture";
}

function turn(
  profile: { billing?: "api" | "subscription"; env: Record<string, string> },
  allowedTools = ["Bash", "mcp__brain-ui__show_block"],
  containment: "restricted" | "none" = "restricted",
  workerProviderMasks?: { folders: string[]; index: string },
  relayObserve?: (event: InferenceRelayEvent) => void,
) {
  const brain = mkdtempSync(join(tmpdir(), "claude-autonomous-envelope-"));
  brains.push(brain);
  const sdkTurn = createClaudeSdkTurn({
    backend: { brainPath: brain } as never,
    req: {
      prompt: "Odysseus triage",
      signal: new AbortController().signal,
      enforceAllowedTools: true,
      noGrantSurface: true,
      bridge: {
        emit: () => {},
        checkpointPermission: () => {},
        requestPermission: async () => ({ behavior: "deny", message: "no" }),
      },
      autonomous: {
        origin: "autonomous",
        persistence: "none",
        ...(containment === "restricted" ? { containment } : {}),
        allowedTools,
        systemPromptAppend: "Server snapshot.",
      },
      ...(workerProviderMasks ? { workerProviderMasks } : {}),
    } as never,
    profile: {
      id: "fixture",
      label: "Fixture",
      requiredEnvKeys: [],
      billing: profile.billing,
      // Override admitted host credentials before applying this fixture's own.
      buildEnv: () => ({
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
        CLAUDE_CODE_OAUTH_TOKEN: "",
        ...profile.env,
      }),
    } as never,
    abortController: new AbortController(),
    allowedTools,
    confirmPatterns: [],
    turnLock: { acquire: () => undefined, release: () => undefined } as never,
    log: () => undefined,
    ...(relayObserve ? { relayObserve } : {}),
  });
  finishers.push(sdkTurn.finishWorker);
  return sdkTurn;
}

describe("autonomous Claude envelope", () => {
  test("no ambient settings or MCP server; instructions are the server snapshot", () => {
    const { options } = turn({ billing: "api", env: { ANTHROPIC_API_KEY: "sk-odysseus-real" } });
    expect(options.settingSources).toEqual([]);
    expect(options.strictMcpConfig).toBe(true);
    // Membership is enforced, not hidden: an out-of-roster call must escalate.
    expect(options.tools).toBeUndefined();
    expect(options.persistSession).toBe(false);
    expect(Object.keys(options.mcpServers ?? {})).toEqual(["brain-ui"]);
    // The sandbox note is rendered by the server from the worker's mounts (#1626), and the
    // resource-limit note from the launch's own limits (#1660), never from content.
    expect(options.systemPrompt).toEqual([
      expect.stringContaining("brain-kit autonomous instructions v1"),
      expect.stringMatching(/This is a restricted \(autonomous\) turn[\s\S]*Limits in this turn:/),
      "__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__",
    ]);
  });

  test("the restricted worker reads the runtime-state note rendered from its allowance (#1625)", () => {
    const { options } = turn({ billing: "api", env: { ANTHROPIC_API_KEY: "sk-odysseus-real" } });
    expect((options.systemPrompt as string[]).join("\n")).toContain("- **Runtime state: 64 MiB.**");
  });

  test("host-admitted provider masks join the restricted sandbox its mounts and note come from (#2691)", () => {
    const plain = (
      turn({ billing: "api", env: { ANTHROPIC_API_KEY: "sk-odysseus-real" } }).options
        .systemPrompt as string[]
    ).join("\n");
    expect(plain).not.toContain("Provider policy hides");
    const masked = turn(
      { billing: "api", env: { ANTHROPIC_API_KEY: "sk-odysseus-real" } },
      undefined,
      "restricted",
      // tmp-path: names the private-index location a mask points at; nothing is created there
      { folders: ["me"], index: join(tmpdir(), "brain-private-index-odysseus") },
    );
    expect(
      (masked.options.systemPrompt as string[]).join("\n"),
      "RESTRICTED_NOTE_NAMES_THE_MASKS",
    ).toContain("Provider policy hides `me/` from this turn: it reads as empty");
  });

  test("the worker environment holds a placeholder and the relay route, never the credential or host variables", () => {
    const previous = process.env.ODYSSEUS_HOST_ONLY;
    process.env.ODYSSEUS_HOST_ONLY = "host-only";
    try {
      const { options, pinnedSettingsEnv } = turn({
        billing: "api",
        env: { ANTHROPIC_API_KEY: "sk-odysseus-real", ANTHROPIC_BASE_URL: "https://api.example" },
      });
      const env = options.env as Record<string, string>;
      expect(env.ANTHROPIC_API_KEY).toBe(INFERENCE_PLACEHOLDER);
      expect(env.ANTHROPIC_UNIX_SOCKET).toBe(WORKER_INFERENCE_SOCKET);
      expect(env.ANTHROPIC_BASE_URL).toBe("http://localhost");
      expect(JSON.stringify(env)).not.toContain("sk-odysseus-real");
      expect(JSON.stringify(env)).not.toContain("api.example");
      expect(env.ODYSSEUS_HOST_ONLY).toBeUndefined();
      expect(env.HOME).toBeUndefined();
      // Flag settings pin the same route, so no settings tier can reroute it.
      expect(options.settings).toMatchObject({ apiKeyHelper: "", env: pinnedSettingsEnv });
    } finally {
      if (previous === undefined) delete process.env.ODYSSEUS_HOST_ONLY;
      else process.env.ODYSSEUS_HOST_ONLY = previous;
    }
  });

  test("a subscription turn crosses only with an explicit OAuth token, held by the relay", () => {
    const { options } = turn({ env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-odysseus" } });
    const env = options.env as Record<string, string>;
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(INFERENCE_PLACEHOLDER);
    expect(env.ANTHROPIC_API_KEY).toBe("");
  });

  const relayDirs = () => {
    expect(tmpdir(), "relays are counted in this file's own temp directory").toBe(privateTmpdir);
    return new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("brain-inference-")));
  };

  test.each(["none", ...credentialKeys])(
    "an API profile without a credential refuses before a relay or worker exists (ambient %s)",
    (key) => {
      ambientCredential(key);
      const before = relayDirs();
      expect(() => turn({ billing: "api", env: {} })).toThrow("has no inference credential");
      expect([...relayDirs()].filter((name) => !before.has(name))).toEqual([]);
    },
  );

  test.each(["none", ...credentialKeys])(
    "a subscription profile without a token refuses before a relay or worker exists (ambient %s)",
    (key) => {
      ambientCredential(key);
      const before = relayDirs();
      expect(() => turn({ env: {} })).toThrow("need CLAUDE_CODE_OAUTH_TOKEN");
      expect([...relayDirs()].filter((name) => !before.has(name))).toEqual([]);
    },
  );

  // #5696: a run that persists nothing has no earlier system prompt to keep, so
  // both a restricted autonomous run and a handoff summary launch with the
  // runtime's token countdown off, in the environment and the flag settings.
  test.each(["restricted", "none"] as const)(
    "a nonpersistent %s run launches with the token countdown pinned off",
    (containment) => {
      const { options } = turn(
        { billing: "api", env: { ANTHROPIC_API_KEY: "sk-odysseus-real" } },
        [],
        containment,
      );
      expect(options.persistSession).toBe(false);
      expect(
        [
          (options.env as Record<string, string>).CLAUDE_CODE_TOTAL_TOKENS_REMINDER,
          (options.settings as { env?: Record<string, string> }).env
            ?.CLAUDE_CODE_TOTAL_TOKENS_REMINDER,
        ],
        "NONPERSISTENT_RUN_PINS_COUNTDOWN_OFF",
      ).toEqual(["off", "off"]);
    },
  );

  test("a nonpersistent turn without restricted containment, such as a handoff summary, is unchanged", () => {
    const { options } = turn({ env: {} }, [], "none");
    expect(options.settingSources).toEqual(["project"]);
    expect(options.strictMcpConfig).toBeUndefined();
    expect(options.persistSession).toBe(false);
    expect((options.env as Record<string, string>).ANTHROPIC_UNIX_SOCKET).toBe("");
  });

  // #5612 item 50: a live turn's failure is the host's refusal only with its relay's evidence, so a restricted turn's
  // relay reports each request it refuses to the turn's observer.
  test("the restricted relay reports each refusal to the turn's observer", async () => {
    const before = relayDirs();
    const events: InferenceRelayEvent[] = [];
    turn(
      { billing: "api", env: { ANTHROPIC_API_KEY: "sk-odysseus-real" } },
      undefined,
      "restricted",
      undefined,
      (event) => events.push(event),
    );
    const created = [...relayDirs()].filter((name) => !before.has(name));
    expect(created).toHaveLength(1);
    const status = await new Promise<number>((resolve, reject) => {
      const sent = request(
        {
          // tmp-path: the socket of the relay production created under its own mkdtemp directory in tmpdir()
          socketPath: join(tmpdir(), created[0]!, "relay.sock"),
          path: "/v1/not-an-inference-route",
          method: "POST",
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode!));
          res.on("error", reject);
        },
      );
      sent.on("error", reject);
      sent.end("{}");
    });
    expect(status, "AUTONOMOUS_RELAY_REFUSED").toBe(403);
    expect(
      events.map((event) => event.outcome),
      "AUTONOMOUS_RELAY_REFUSAL_OBSERVED",
    ).toEqual(["refused"]);
  });

  test("finishing the turn stops its relay", async () => {
    const before = relayDirs();
    const sdkTurn = turn({ billing: "api", env: { ANTHROPIC_API_KEY: "sk-odysseus-real" } });
    const created = [...relayDirs()].filter((name) => !before.has(name));
    expect(created).toHaveLength(1);
    await sdkTurn.finishWorker();
    // tmp-path: asserts production removed the mkdtemp relay directory it created under tmpdir()
    expect(existsSync(join(tmpdir(), created[0]!))).toBe(false);
  });
});

/**
 * #5612 items 55 and 57: a restricted autonomous turn driven through the runner (`turn-runner.ts`), whose relay is the
 * envelope's. The fake runtime sends its requests to that relay's own socket and then reports the failure the way the
 * runtime words one; the turn's terminal failure and its auth activity show whose failure the turn named.
 */
describe("the runner binds its relay's refusal to the request it refused", () => {
  mockWorkerHostForSdkStream();

  /** The relay's refusal body: text a provider can return too (#5612 item 50). */
  const relayBody = (message: string) =>
    JSON.stringify({ type: "error", error: { type: "brain_inference_refused", message } });
  /** A provider's 401 that impersonates the relay's refusal body. */
  const IMPERSONATED = relayBody("Inference request refused");

  /**
   * One request to the turn's relay socket; resolves once its answer's headers have arrived, which the relay sends
   * only after reporting the request forwarded or refused. `ended` settles with its body: its text, or null when the
   * body broke off.
   */
  const open = (socketPath: string, method: string, path: string, body = "{}") =>
    new Promise<{ status: number; ended: Promise<string | null> }>((resolve, reject) => {
      const sent = request({ socketPath, path, method }, (res) => {
        let body = "";
        const ended = new Promise<string | null>((done) => {
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => done(body));
          res.on("aborted", () => done(null));
          res.on("error", () => done(null));
        });
        resolve({ status: res.statusCode!, ended });
      });
      sent.on("error", reject);
      sent.end(method === "POST" ? body : undefined);
    });
  /** One request to the turn's relay socket; resolves with its status and body once its body has ended. */
  const exchange = async (socketPath: string, method: string, path: string, body?: string) => {
    const answer = await open(socketPath, method, path, body);
    return { status: answer.status, body: (await answer.ended) ?? "" };
  };
  const send = async (socketPath: string, method: string, path: string) =>
    (await exchange(socketPath, method, path)).status;
  /**
   * What the relay's outcomes for this file's turns were, in the order the runner forwarded them to the turn's relay
   * (#5612 item 65): the test's own ordering is then checked, not assumed.
   */
  function relayOutcomes(): InferenceRelayEvent["outcome"][] {
    const seen: InferenceRelayEvent["outcome"][] = [];
    const original = Object.getOwnPropertyDescriptor(TurnInferenceRelay.prototype, "observe")!;
    Object.defineProperty(TurnInferenceRelay.prototype, "observe", {
      ...original,
      value(this: TurnInferenceRelay, event: InferenceRelayEvent) {
        seen.push(event.outcome);
        return (original.value as TurnInferenceRelay["observe"]).call(this, event);
      },
    });
    finishers.push(async () => {
      Object.defineProperty(TurnInferenceRelay.prototype, "observe", original);
    });
    return seen;
  }

  /**
   * Runs one autonomous turn whose fake runtime calls `requests` against the relay, then reports `text` as its
   * top-level API error with the runtime's auth class (or `reportedAs.error`) and the request identifier
   * `reportedAs.requestId`, when given, and ends on the error result.
   */
  async function autonomousTurn(
    upstream: string,
    requests: (socket: string) => Promise<void>,
    text: string | (() => string),
    status: number | undefined,
    reportedAs: { error?: string; requestId?: () => string } = {},
  ) {
    const brain = mkdtempSync(join(tmpdir(), "claude-autonomous-evidence-"));
    brains.push(brain);
    const before = new Set(
      readdirSync(tmpdir()).filter((name) => name.startsWith("brain-inference-")),
    );
    const frames: ServerMessage[] = [];
    const activity: BackendActivityEvent[] = [];
    const session = "00000000-0000-4000-8000-000000005612";
    const queryFn = (() =>
      (async function* () {
        yield { type: "system", subtype: "init", session_id: session } as unknown as SDKMessage;
        const created = readdirSync(tmpdir()).filter(
          (name) => name.startsWith("brain-inference-") && !before.has(name),
        );
        expect(created, "RUNNER_TURN_HAS_ITS_ENVELOPE_RELAY").toHaveLength(1);
        // tmp-path: the socket of the relay production created under its own mkdtemp directory in tmpdir()
        await requests(join(tmpdir(), created[0]!, "relay.sock"));
        const reported = typeof text === "function" ? text() : text;
        yield {
          type: "assistant",
          session_id: session,
          parent_tool_use_id: null,
          error: reportedAs.error ?? "authentication_failed",
          ...(reportedAs.requestId ? { request_id: reportedAs.requestId() } : {}),
          message: {
            id: "msg-5612",
            type: "message",
            role: "assistant",
            model: "<synthetic>",
            content: [{ type: "text", text: reported }],
            stop_reason: "stop_sequence",
            stop_sequence: "",
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        } as unknown as SDKMessage;
        yield {
          type: "result",
          subtype: "success",
          session_id: session,
          is_error: true,
          ...(status !== undefined ? { api_error_status: status } : {}),
          result: reported,
          duration_ms: 1,
          duration_api_ms: 1,
          num_turns: 1,
          stop_reason: "stop_sequence",
          total_cost_usd: 0,
          usage: { input_tokens: 0, output_tokens: 0 },
          modelUsage: {},
          permission_denials: [],
        } as unknown as SDKMessage;
      })()) as unknown as typeof query;
    const backend = createClaudeBackend({
      brainPath: brain,
      queryFn,
      log() {},
      profiles: [
        {
          id: "fixture",
          label: "Fixture",
          billing: "api",
          requiredEnvKeys: [],
          buildEnv: () => ({
            ANTHROPIC_API_KEY: "sk-odysseus-fixture",
            ANTHROPIC_AUTH_TOKEN: "",
            CLAUDE_CODE_OAUTH_TOKEN: "",
            ANTHROPIC_BASE_URL: upstream,
          }),
        },
      ],
    });
    await backend.startTurn({
      prompt: "Odysseus counts the ships.",
      signal: new AbortController().signal,
      enforceAllowedTools: true,
      noGrantSurface: true,
      autonomous: {
        origin: "autonomous",
        persistence: "none",
        containment: "restricted",
        allowedTools: [],
        systemPromptAppend: "Server snapshot.",
      },
      bridge: {
        checkpointPermission() {},
        emit: (frame) => frames.push(frame),
        activity: (event) => activity.push(event),
        async requestPermission() {
          return { behavior: "deny", message: "The fixture cannot grant." };
        },
      },
    });
    const results = frames.filter((frame) => frame.type === "result");
    expect(results, JSON.stringify(frames)).toHaveLength(1);
    return {
      failure: (
        results[0] as { failure?: { errorClass: string; status?: number; message: string } }
      ).failure,
      auth: activity.filter((event) => event.kind === "auth_failure"),
    };
  }

  /**
   * A loopback provider whose `/v1/messages` answers 401 with the relay-shaped body. `hold` keeps its answer back
   * until it settles: before the headers (`headers`) or after them, before the body ends (`body`).
   */
  function provider(hold?: { at: "headers" | "body"; until: Promise<void> }) {
    let answered = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        await req.text();
        answered++;
        if (hold?.at === "headers") await hold.until;
        const bytes = new TextEncoder().encode(IMPERSONATED);
        const body =
          hold?.at === "body"
            ? new ReadableStream<Uint8Array>({
                async start(controller) {
                  controller.enqueue(bytes.subarray(0, 1));
                  await hold.until;
                  controller.enqueue(bytes.subarray(1));
                  controller.close();
                },
              })
            : bytes;
        return new Response(body, { status: 401, headers: { "content-type": "application/json" } });
      },
    });
    finishers.push(async () => {
      server.stop(true);
    });
    return { url: `http://127.0.0.1:${server.port}`, answered: () => answered };
  }

  // Item 57: only the runner forwards its envelope relay's events to the turn's evidence; a relay refusal the turn's
  // relay observed makes the runtime's relay-shaped error the host's refusal, with no auth activity.
  test("a refusal its relay observed makes the turn's failure the host's refusal", async () => {
    const upstream = provider();
    const body = relayBody("This path is not an authorized inference route");
    const { failure, auth } = await autonomousTurn(
      upstream.url,
      async (socket) => {
        expect(await send(socket, "POST", "/v1/not-an-inference-route")).toBe(403);
      },
      `Failed to authenticate. API Error: 403 ${body}`,
      403,
    );
    expect(failure, "RUNNER_FORWARDS_RELAY_EVIDENCE").toEqual({
      errorClass: "host_refused",
      status: 403,
      message: "The host refused this model request.",
    });
    expect(auth, "RUNNER_HOST_REFUSAL_NO_AUTH_ACTIVITY").toEqual([]);
  });

  // Item 55: a refusal is evidence for the request it refused, not for the turn. A later request the relay forwarded,
  // whose provider answered 401 in the relay's words, is the provider's failure, its auth activity kept.
  test("a refused request and then a forwarded one: the provider's auth failure stays the provider's", async () => {
    const upstream = provider();
    const text = `Failed to authenticate. API Error: 401 ${IMPERSONATED}`;
    const { failure, auth } = await autonomousTurn(
      upstream.url,
      async (socket) => {
        expect(await send(socket, "GET", "/v1/messages"), "the first request was refused").toBe(
          405,
        );
        expect(await send(socket, "POST", "/v1/messages"), "the second was forwarded").toBe(401);
      },
      text,
      401,
    );
    expect(upstream.answered(), "the provider answered the forwarded request").toBe(1);
    expect(failure?.errorClass, "REFUSED_THEN_FORWARDED_KEEPS_PROVIDER_CLASS").toBe(
      "authentication_failed",
    );
    expect(failure?.message, "REFUSED_THEN_FORWARDED_KEEPS_PROVIDER_TEXT").toBe(text);
    expect(auth, "REFUSED_THEN_FORWARDED_KEEPS_AUTH_ACTIVITY").toEqual([
      { kind: "auth_failure", errorClass: "authentication_failed", message: text },
    ]);
  });

  // Item 55: two requests in flight at once, one refused and one forwarded to a provider that fails it in the relay's
  // words, which names no refusal. Whichever outcome the relay observed first, the runtime's error cannot be attributed
  // to the refusal, so it keeps the provider's classification. Item 65: the order is made by what the client has seen,
  // never by a sleep, and the relay is shown to have observed it.
  test.each(["refused first", "forwarded first"] as const)(
    "two concurrent requests, one refused and one a provider's auth failure (%s): the provider's classification",
    async (order) => {
      const outcomes = relayOutcomes();
      let release!: () => void;
      const until = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Refused first: the provider holds its answer until the refusal is answered. Forwarded first: it answers its
      // headers at once, which the relay sends on only after observing them, and holds its body until the refusal.
      const upstream = provider({ at: order === "refused first" ? "headers" : "body", until });
      const text = `Failed to authenticate. API Error: 401 ${IMPERSONATED}`;
      const { failure, auth } = await autonomousTurn(
        upstream.url,
        async (socket) => {
          const forwarded = open(socket, "POST", "/v1/messages");
          if (order === "forwarded first") {
            expect((await forwarded).status, "the forwarded request's headers arrived").toBe(401);
          } else {
            await new Promise<void>((resolve, reject) => {
              const started = Date.now();
              const wait = () =>
                upstream.answered() > 0
                  ? resolve()
                  : Date.now() - started > 10_000
                    ? reject(new Error("the provider never received the forwarded request"))
                    : setTimeout(wait, 5);
              wait();
            });
          }
          expect(
            await send(socket, "GET", "/v1/messages"),
            "the concurrent request was refused",
          ).toBe(405);
          release();
          const answer = await forwarded;
          expect(answer.status, "the forwarded request failed at the provider").toBe(401);
          expect(await answer.ended, "the provider's body arrived whole").toBe(IMPERSONATED);
        },
        text,
        401,
      );
      expect(outcomes, `CONCURRENT_RELAY_ORDER ${order}`).toEqual(
        order === "refused first" ? ["refused", "forwarded"] : ["forwarded", "refused"],
      );
      expect(failure?.errorClass, `CONCURRENT_KEEPS_PROVIDER_CLASS ${order}`).toBe(
        "authentication_failed",
      );
      expect(auth, `CONCURRENT_KEEPS_AUTH_ACTIVITY ${order}`).toEqual([
        { kind: "auth_failure", errorClass: "authentication_failed", message: text },
      ]);
    },
  );

  /**
   * A loopback provider whose `/v1/messages` answers each request with the next of `answers`, in the order they
   * arrive.
   */
  function scriptedProvider(answers: Array<() => Response | Promise<Response>>) {
    let next = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        await req.text();
        const answer = answers[next++];
        if (!answer) return new Response("unexpected request", { status: 500 });
        return await answer();
      },
    });
    finishers.push(async () => {
      server.stop(true);
    });
    return { url: `http://127.0.0.1:${server.port}`, answered: () => next };
  }
  const answered = () =>
    Response.json({
      id: "msg_ithaca",
      type: "message",
      role: "assistant",
      model: "claude-fixture",
      content: [{ type: "text", text: "The ships are counted." }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  /** The relay's refusal answer as a runtime that keeps the body words it (pi's providers do; #5612 item 25). */
  const reportedRefusal = (refusal: { status: number; body: string }) =>
    `Failed to authenticate. API Error: ${refusal.status} ${refusal.body}`;

  // #5612 item 63, first gap: a request answered 2xx after a refusal no longer erases it. The refusal's answer names
  // it, the runtime repeats that name, and the failure is that refusal's whatever was forwarded beside it: worded with
  // the relay's body, or with its message alone, as the installed runtime words it (`relay-refusal-identity.test.ts`),
  // here one that is not among the relay's fixed messages.
  test.each(["its body", "its message"] as const)(
    "a refusal and then a request answered 2xx: the refusal's failure, worded with %s, stays the host's refusal",
    async (worded) => {
      const outcomes = relayOutcomes();
      const upstream = scriptedProvider([answered]);
      let refused = { status: 0, body: "" };
      const { failure, auth } = await autonomousTurn(
        upstream.url,
        async (socket) => {
          refused = await exchange(socket, "GET", "/v1/messages");
          expect(refused.status, "the first request was refused").toBe(405);
          expect(await send(socket, "POST", "/v1/messages"), "the second was answered").toBe(200);
        },
        () =>
          worded === "its body"
            ? reportedRefusal(refused)
            : `Failed to authenticate. API Error: 405 ${JSON.parse(refused.body).error.message}`,
        405,
      );
      expect(outcomes, `REFUSED_THEN_ANSWERED_ORDER ${worded}`).toEqual(["refused", "forwarded"]);
      expect(failure, `REFUSAL_SURVIVES_A_LATER_ANSWER ${worded}`).toEqual({
        errorClass: "host_refused",
        status: 405,
        message: "The host refused this model request.",
      });
      expect(auth, `REFUSAL_SURVIVES_A_LATER_ANSWER_NO_AUTH_ACTIVITY ${worded}`).toEqual([]);
    },
  );

  // #5612 item 63, second gap: a provider error the runtime retried and recovered from no longer hides a later refusal
  // whose failure names it. A failure in the relay's words that names none stays ambiguous for the turn (#5612 F1
  // review F2): the 2xx answer may be another request's, not the failed one's retry, so the provider's class stands.
  test.each(["names its refusal", "names no refusal"] as const)(
    "a provider error, its recovery and then a refusal: the failure that %s",
    async (named) => {
      const outcomes = relayOutcomes();
      const upstream = scriptedProvider([
        () =>
          Response.json(
            { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
            { status: 529 },
          ),
        answered,
      ]);
      let refused = { status: 0, body: "" };
      const { failure, auth } = await autonomousTurn(
        upstream.url,
        async (socket) => {
          expect(await send(socket, "POST", "/v1/messages"), "the provider failed").toBe(529);
          expect(await send(socket, "POST", "/v1/messages"), "the retry recovered").toBe(200);
          refused = await exchange(socket, "GET", "/v1/messages");
          expect(refused.status, "the next request was refused").toBe(405);
        },
        () =>
          named === "names its refusal"
            ? reportedRefusal(refused)
            : `Failed to authenticate. API Error: 405 ${relayBody("Only inference requests are relayed")}`,
        405,
      );
      expect(outcomes, `RECOVERED_THEN_REFUSED_ORDER ${named}`).toEqual([
        "forwarded",
        "forwarded",
        "refused",
      ]);
      if (named === "names its refusal") {
        expect(failure, "REFUSAL_AFTER_A_RECOVERED_PROVIDER_ERROR").toEqual({
          errorClass: "host_refused",
          status: 405,
          message: "The host refused this model request.",
        });
        expect(auth, "REFUSAL_AFTER_A_RECOVERED_PROVIDER_ERROR_NO_AUTH").toEqual([]);
      } else {
        const text = `Failed to authenticate. API Error: 405 ${relayBody("Only inference requests are relayed")}`;
        expect(failure, "UNNAMED_FAILURE_AFTER_A_PROVIDER_ERROR_KEEPS_PROVIDER_CLASS").toEqual({
          errorClass: "authentication_failed",
          status: 405,
          message: text,
        });
        expect(auth, "UNNAMED_FAILURE_AFTER_A_PROVIDER_ERROR_KEEPS_AUTH_ACTIVITY").toEqual([
          { kind: "auth_failure", errorClass: "authentication_failed", message: text },
        ]);
      }
    },
  );

  // #5612 F1 review F1: the relay's socket is in the worker, so a tool can obtain a refusal, and its output can carry
  // the refusal's identity into the next request the runtime sends the provider, whose error could repeat it. The
  // request that carries it upstream retires it, as printed or behind a JSON escape the provider decodes: that
  // provider failure keeps the provider's class and its auth activity.
  test.each(["as printed", "behind a JSON escape"] as const)(
    "a refusal's identity a later request carries %s to the provider: a failure that repeats it is the provider's",
    async (carried) => {
      const outcomes = relayOutcomes();
      let name = "";
      const upstream = scriptedProvider([
        () =>
          Response.json(
            {
              type: "error",
              error: {
                type: "authentication_error",
                message: `Only inference requests are relayed (${name})`,
              },
            },
            { status: 401 },
          ),
      ]);
      let echoed = "";
      const { failure, auth } = await autonomousTurn(
        upstream.url,
        async (socket) => {
          const refused = await exchange(socket, "GET", "/v1/messages");
          expect(refused.status, "a tool's request was refused").toBe(405);
          const printed = JSON.parse(refused.body).error.message as string;
          name = /brain-refusal-[0-9a-f]{32}/.exec(printed)![0];
          const hex = name.slice(-32);
          const content =
            carried === "as printed"
              ? JSON.stringify(`The tool printed: ${printed}`)
              : `"brain-refusal-${hex.slice(0, 16)}\\u00${hex.charCodeAt(16).toString(16)}${hex.slice(17)}"`;
          const answer = await exchange(
            socket,
            "POST",
            "/v1/messages",
            `{"messages":[{"role":"user","content":${content}}]}`,
          );
          expect(answer.status, "the provider failed the request that carried it").toBe(401);
          echoed = JSON.parse(answer.body).error.message;
        },
        () => `Failed to authenticate. API Error: 401 ${echoed}`,
        401,
      );
      const text = `Failed to authenticate. API Error: 401 Only inference requests are relayed (${name})`;
      expect(outcomes, `CARRIED_IDENTITY_ORDER ${carried}`).toEqual(["refused", "forwarded"]);
      expect(failure, `CARRIED_IDENTITY_KEEPS_PROVIDER_CLASS ${carried}`).toEqual({
        errorClass: "authentication_failed",
        status: 401,
        message: text,
      });
      expect(auth, `CARRIED_IDENTITY_KEEPS_AUTH_ACTIVITY ${carried}`).toEqual([
        { kind: "auth_failure", errorClass: "authentication_failed", message: text },
      ]);
    },
  );

  // #5612 item 63, third gap: an answer whose stream fails after its 2xx headers is a provider failure the relay now
  // reports. A failure in the relay's words that names no refusal may be that one, so it keeps the provider's
  // classification rather than claiming a refusal answered while the stream was open.
  test("a stream that fails after its 2xx headers: a failure that names no refusal stays the provider's", async () => {
    const outcomes = relayOutcomes();
    let breakOff!: () => void;
    const broken = new Promise<void>((resolve) => {
      breakOff = resolve;
    });
    const upstream = scriptedProvider([
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode("event: message_start\n"));
              await broken;
              controller.error(new Error("The provider's stream broke off."));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    ]);
    const text = `Failed to authenticate. API Error: 401 ${IMPERSONATED}`;
    const { failure, auth } = await autonomousTurn(
      upstream.url,
      async (socket) => {
        const streaming = await open(socket, "POST", "/v1/messages");
        expect(streaming.status, "the stream's headers arrived").toBe(200);
        expect(await send(socket, "GET", "/v1/messages"), "a request refused beside it").toBe(405);
        breakOff();
        expect(await streaming.ended, "the stream broke off after its headers").toBeNull();
      },
      text,
      401,
    );
    expect(failure?.errorClass, "STREAM_FAILURE_KEEPS_PROVIDER_CLASS").toBe(
      "authentication_failed",
    );
    expect(auth, "STREAM_FAILURE_KEEPS_AUTH_ACTIVITY").toEqual([
      { kind: "auth_failure", errorClass: "authentication_failed", message: text },
    ]);
    expect(outcomes, "STREAM_FAILURE_ORDER").toEqual(["forwarded", "refused", "failed"]);
  });

  // #5612 item 78: a host whose managed `apiKeyHelper` failed has the installed runtime reword a relay refusal, keeping
  // neither its words nor its name, but it reports the answer's `request-id`, the refusal's identity, as the failure's
  // request identifier (`relay-refusal-identity.test.ts`). That binds it; a provider's own request identifier does not.
  // #5612 item 87: an identity of the refusal form this relay never answered binds nothing, though a refusal is unspent.
  test.each([
    "the refusal's identity",
    "a provider's request identifier",
    "an identity this relay never answered",
  ] as const)(
    "a refusal the runtime rewords, reported with %s as its request identifier",
    async (named) => {
      const upstream = scriptedProvider([answered]);
      let refusal = "";
      const text = "The runtime reworded this failure.";
      const { failure, auth } = await autonomousTurn(
        upstream.url,
        async (socket) => {
          const refused = await open(socket, "GET", "/v1/messages");
          expect(refused.status, "a request refused").toBe(405);
          refusal = /brain-refusal-[0-9a-f]{32}/.exec((await refused.ended) ?? "")![0];
          // Named by its identity, the refusal is bound past a request answered after it, where order binds none.
          // A provider's identifier is left where order would bind the refusal, were the relay asked.
          if (named === "the refusal's identity")
            expect(await send(socket, "POST", "/v1/messages"), "a request answered after it").toBe(
              200,
            );
        },
        text,
        403,
        {
          requestId: () =>
            named === "the refusal's identity"
              ? refusal
              : named === "an identity this relay never answered"
                ? `brain-refusal-${[...refusal.slice(-32)].reverse().join("")}`
                : "req_ithaca0000000000000000",
        },
      );
      if (named === "the refusal's identity") {
        expect(failure, "REWORDED_REFUSAL_BOUND_BY_ITS_REQUEST_ID").toEqual({
          errorClass: "host_refused",
          status: 403,
          message: "The host refused this model request.",
        });
        expect(auth, "REWORDED_REFUSAL_NO_AUTH_ACTIVITY").toEqual([]);
      } else {
        expect(failure, `PROVIDER_REQUEST_ID_KEEPS_PROVIDER_CLASS ${named}`).toEqual({
          errorClass: "authentication_failed",
          status: 403,
          message: text,
        });
        expect(auth, `PROVIDER_REQUEST_ID_KEEPS_AUTH_ACTIVITY ${named}`).toEqual([
          { kind: "auth_failure", errorClass: "authentication_failed", message: text },
        ]);
      }
    },
  );

  // #5612 item 77: a stream the relay ends itself (its byte budget, its recording or its admission) reaches the runtime
  // only as a broken connection, which the installed runtime words as a lost connection (`relay-refusal-identity.test.ts`).
  // That failure is the host's refusal when the relay's own stop is the one the turn's relay binds to it; a stream that
  // broke upstream keeps the provider's class. The restricted relay has no egress operation to stop a stream, so the
  // relay's report of this one is made its own stop where the runner hands it to the turn's relay; the relay's naming of
  // its own stops is `inference-relay.test.ts`'s.
  test.each(["the relay's own stop", "the provider's stream"] as const)(
    "a stream that broke after its headers, ended by %s: the runtime's lost connection",
    async (ended) => {
      const pristine = Object.getOwnPropertyDescriptor(TurnInferenceRelay.prototype, "observe")!;
      if (ended === "the relay's own stop") {
        const original = pristine;
        Object.defineProperty(TurnInferenceRelay.prototype, "observe", {
          ...original,
          value(this: TurnInferenceRelay, event: InferenceRelayEvent) {
            const stop =
              event.outcome === "failed"
                ? {
                    ...event,
                    reason: "Inference egress limit exceeded",
                    denialReason: "max_bytes_per_turn",
                    refusal: `brain-refusal-${"5a".repeat(16)}`,
                  }
                : event;
            return (original.value as TurnInferenceRelay["observe"]).call(this, stop);
          },
        });
        finishers.push(async () => {
          Object.defineProperty(TurnInferenceRelay.prototype, "observe", original);
        });
      }
      const outcomes = relayOutcomes();
      // Teardown runs in order, so the descriptor this test found is put back last.
      finishers.push(async () => {
        Object.defineProperty(TurnInferenceRelay.prototype, "observe", pristine);
      });
      let breakOff!: () => void;
      const broken = new Promise<void>((resolve) => {
        breakOff = resolve;
      });
      const upstream = scriptedProvider([
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                controller.enqueue(new TextEncoder().encode("event: message_start\n"));
                await broken;
                controller.error(new Error("The stream broke off."));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      ]);
      const text =
        "API Error: Connection to the API was lost (ECONNRESET). This is usually temporary, try again.";
      const { failure, auth } = await autonomousTurn(
        upstream.url,
        async (socket) => {
          const streaming = await open(socket, "POST", "/v1/messages");
          expect(streaming.status, "the stream's headers arrived").toBe(200);
          breakOff();
          expect(await streaming.ended, "the stream broke off after its headers").toBeNull();
        },
        text,
        undefined,
        { error: "server_error" },
      );
      expect(outcomes, `LOST_CONNECTION_ORDER ${ended}`).toEqual(["forwarded", "failed"]);
      expect(failure, `LOST_CONNECTION_CLASS ${ended}`).toEqual(
        ended === "the relay's own stop"
          ? {
              errorClass: "host_refused",
              message:
                "The host refused this model request (the turn's network byte limit was reached).",
            }
          : { errorClass: "server_error", message: text },
      );
      expect(auth, `LOST_CONNECTION_NO_AUTH_ACTIVITY ${ended}`).toEqual([]);
    },
  );

  // #5612 item 86: the installed runtime gives a lost connection no identity of its attempt
  // (`relay-refusal-identity.test.ts`), so while two forwarded answers stream at once the relay's stop of either may be
  // the other's failure: the lost connection keeps the provider's class, as an upstream break does.
  test("the relay's stop of a stream that streamed beside another: the lost connection stays the provider's", async () => {
    const original = Object.getOwnPropertyDescriptor(TurnInferenceRelay.prototype, "observe")!;
    const stops: InferenceRelayEvent[] = [];
    Object.defineProperty(TurnInferenceRelay.prototype, "observe", {
      ...original,
      value(this: TurnInferenceRelay, event: InferenceRelayEvent) {
        const stop =
          event.outcome === "failed"
            ? {
                ...event,
                reason: "Inference egress limit exceeded",
                denialReason: "max_bytes_per_turn",
                refusal: `brain-refusal-${(stops.length + 1).toString(16).padStart(2, "0").repeat(16)}`,
              }
            : event;
        if (stop.outcome === "failed") stops.push(stop);
        return (original.value as TurnInferenceRelay["observe"]).call(this, stop);
      },
    });
    finishers.push(async () => {
      Object.defineProperty(TurnInferenceRelay.prototype, "observe", original);
    });
    let breakOff!: () => void;
    const broken = new Promise<void>((resolve) => {
      breakOff = resolve;
    });
    const streamThatBreaks = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("event: message_start\n"));
            await broken;
            controller.error(new Error("The stream broke off."));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const upstream = scriptedProvider([streamThatBreaks, streamThatBreaks]);
    const text =
      "API Error: Connection to the API was lost (ECONNRESET). This is usually temporary, try again.";
    const { failure, auth } = await autonomousTurn(
      upstream.url,
      async (socket) => {
        const first = await open(socket, "POST", "/v1/messages");
        const second = await open(socket, "POST", "/v1/messages");
        expect([first.status, second.status], "both streams' headers arrived").toEqual([200, 200]);
        breakOff();
        expect([await first.ended, await second.ended], "both streams broke off").toEqual([
          null,
          null,
        ]);
      },
      text,
      undefined,
      { error: "server_error" },
    );
    expect(failure, "LOST_CONNECTION_BESIDE_ANOTHER_STREAM_KEEPS_PROVIDER_CLASS").toEqual({
      errorClass: "server_error",
      message: text,
    });
    expect(auth, "LOST_CONNECTION_BESIDE_ANOTHER_STREAM_NO_AUTH_ACTIVITY").toEqual([]);
    expect(
      stops.map((stop) => stop.overlapped),
      "OVERLAPPING_STOPS_MARKED_BY_THE_RELAY",
    ).toEqual([true, true]);
  });
});
