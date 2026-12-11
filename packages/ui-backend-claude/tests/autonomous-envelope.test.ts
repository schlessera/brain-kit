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
import type { BackendActivityEvent, ServerMessage } from "@schlessera/brain-ui-sdk/server";
import { createClaudeBackend } from "../src/backend.js";
import { createClaudeSdkTurn } from "../src/sdk-options.js";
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

  /** One request to the turn's relay socket; resolves with its status once its body has ended. */
  const send = (socketPath: string, method: string, path: string) =>
    new Promise<number>((resolve, reject) => {
      const sent = request({ socketPath, path, method }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode!));
        res.on("error", reject);
      });
      sent.on("error", reject);
      sent.end(method === "POST" ? "{}" : undefined);
    });

  /**
   * Runs one autonomous turn whose fake runtime calls `requests` against the relay, then reports `text` as its
   * top-level API error with the runtime's auth class, and ends on the error result.
   */
  async function autonomousTurn(
    upstream: string,
    requests: (socket: string) => Promise<void>,
    text: string,
    status: number,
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
        yield {
          type: "assistant",
          session_id: session,
          parent_tool_use_id: null,
          error: "authentication_failed",
          message: {
            id: "msg-5612",
            type: "message",
            role: "assistant",
            model: "<synthetic>",
            content: [{ type: "text", text }],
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
          api_error_status: status,
          result: text,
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
  // words. Whichever outcome the relay observed first, the runtime's error cannot be attributed to the refusal, so it
  // keeps the provider's classification.
  test.each(["refused first", "forwarded first"] as const)(
    "two concurrent requests, one refused and one a provider's auth failure (%s): the provider's classification",
    async (order) => {
      let release!: () => void;
      const until = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Refused first: the provider holds its answer until the refusal is answered. Forwarded first: it answers its
      // headers at once, so the relay observes it forwarded, and holds its body until the refusal is answered.
      const upstream = provider({ at: order === "refused first" ? "headers" : "body", until });
      const text = `Failed to authenticate. API Error: 401 ${IMPERSONATED}`;
      const { failure, auth } = await autonomousTurn(
        upstream.url,
        async (socket) => {
          const forwarded = send(socket, "POST", "/v1/messages");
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
          // Forwarded first: give the relay the provider's headers before the other request is refused.
          if (order === "forwarded first") await new Promise((resolve) => setTimeout(resolve, 50));
          expect(
            await send(socket, "GET", "/v1/messages"),
            "the concurrent request was refused",
          ).toBe(405);
          release();
          expect(await forwarded, "the forwarded request failed at the provider").toBe(401);
        },
        text,
        401,
      );
      expect(failure?.errorClass, `CONCURRENT_KEEPS_PROVIDER_CLASS ${order}`).toBe(
        "authentication_failed",
      );
      expect(auth, `CONCURRENT_KEEPS_AUTH_ACTIVITY ${order}`).toEqual([
        { kind: "auth_failure", errorClass: "authentication_failed", message: text },
      ]);
    },
  );
});
