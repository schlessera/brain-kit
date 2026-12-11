/**
 * Which pi profiles can cross the restricted envelope (#676). The runtime
 * proof is `tests/autonomous-containment.test.ts`; these are the refusals and
 * the selection that never reach a worker.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { request } from "node:http";
import * as internal from "@schlessera/brain-host-runtime/internal";
import { INFERENCE_PLACEHOLDER } from "@schlessera/brain-host-runtime/internal";
import { piAutonomousEnvelope } from "../src/autonomous-envelope.js";
import { failureFromPiError } from "../src/turn-failure.js";
import { piRelayRefusals } from "../src/worker-launch.js";

const anthropic = {
  provider: "anthropic",
  id: "claude-sonnet-4-6",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
} as Model<any>;
const dirs: string[] = [];
const stops: Array<() => void> = [];
const saved = {
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  ODYSSEUS_PI_KEY: process.env.ODYSSEUS_PI_KEY,
};
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [name, value] of Object.entries(saved))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});
function agentDir(files: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-autonomous-envelope-"));
  dirs.push(dir);
  for (const [name, value] of Object.entries(files))
    writeFileSync(join(dir, name), JSON.stringify(value));
  return dir;
}

/** One request to a relay socket: its status and body. */
function exchange(socketPath: string, method: string, body?: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const sent = request({ socketPath, method, path: "/v1/messages" }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode!, body: text }));
    });
    sent.on("error", reject);
    sent.end(body);
  });
}

describe("pi autonomous envelope", () => {
  // #5612 item 76: the restricted relay keeps the turn's refusal evidence, as the main pi relay does: its refusal binds
  // the failure that names it, and a request it sends that carries an identity upstream retires it.
  test("the restricted relay's refusal binds the turn's failure, and a request carrying it upstream retires it", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-odysseus-real";
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(incoming) {
        await incoming.text();
        return new Response("{}", { headers: { "content-type": "application/json" } });
      },
    });
    stops.push(() => void provider.stop(true));
    const refusals = piRelayRefusals(undefined);
    const { relay } = piAutonomousEnvelope(
      anthropic,
      agentDir({
        "models.json": {
          providers: { anthropic: { baseUrl: `http://127.0.0.1:${provider.port}` } },
        },
      }),
      undefined,
      refusals,
    );
    stops.push(relay.stop);
    const claim = (text: string) => refusals.refusal(text);
    const first = await exchange(relay.socketPath, "GET");
    expect(first.status).toBe(405);
    const named = `405 ${JSON.parse(first.body).error.message}`;
    expect(failureFromPiError(named, claim), "PI_RESTRICTED_RELAY_BINDS_ITS_REFUSAL").toEqual({
      errorClass: "host_refused",
      status: 405,
      message: "The host refused this model request.",
    });
    const second = await exchange(relay.socketPath, "GET");
    const carried = JSON.parse(second.body).error.message as string;
    expect(
      (await exchange(relay.socketPath, "POST", JSON.stringify({ messages: [carried] }))).status,
      "a request carrying the refusal was forwarded",
    ).toBe(200);
    expect(
      failureFromPiError(`405 ${carried}`, claim),
      "PI_RESTRICTED_RELAY_RETIRES_A_CARRIED_IDENTITY",
    ).toEqual({ errorClass: "unknown", status: 405, message: `405 ${carried}` });
  });

  test("an API key from the server environment stays in the relay; the worker gets a placeholder and the base path", () => {
    process.env.ANTHROPIC_API_KEY = "sk-odysseus-real";
    const { relay, inference } = piAutonomousEnvelope(anthropic, agentDir());
    stops.push(relay.stop);
    expect(inference).toEqual({
      provider: "anthropic",
      basePath: "",
      placeholder: INFERENCE_PLACEHOLDER,
    });
    expect(JSON.stringify(inference)).not.toContain("sk-odysseus-real");
  });

  test("a provider override selects the upstream; a $NAME key reads the server environment", () => {
    delete process.env.ANTHROPIC_API_KEY;
    // An ambient OpenAI key would answer before the override's key.
    delete process.env.OPENAI_API_KEY;
    process.env.ODYSSEUS_PI_KEY = "sk-odysseus-override";
    const openai = {
      provider: "openai",
      id: "gpt-odysseus",
      api: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
    } as Model<any>;
    const start = spyOn(internal, "startInferenceRelay");
    try {
      const { relay, inference } = piAutonomousEnvelope(
        openai,
        agentDir({
          "models.json": {
            providers: {
              openai: { baseUrl: "https://gateway.example/ithaca/v1", apiKey: "$ODYSSEUS_PI_KEY" },
            },
          },
        }),
      );
      stops.push(relay.stop);
      expect(inference.basePath).toBe("/ithaca/v1");
      expect(start).toHaveBeenCalledTimes(1);
      expect(start.mock.calls[0]![0]).toMatchObject({
        upstream: "https://gateway.example/ithaca/v1",
        credentials: { authorization: "Bearer sk-odysseus-override" },
      });
    } finally {
      start.mockRestore();
    }
  });

  test.each([
    [
      "an unsupported provider API",
      { ...anthropic, api: "google-generative-ai" },
      {},
      "do not support the google-generative-ai",
    ],
    [
      "a stored OAuth login",
      anthropic,
      { "auth.json": { anthropic: { type: "oauth", access: "a", refresh: "r", expires: 1 } } },
      "stored OAuth login",
    ],
    [
      "a command-sourced key",
      anthropic,
      { "auth.json": { anthropic: { type: "api_key", key: "!cat ~/.secret" } } },
      "command-sourced",
    ],
    ["no key at all", anthropic, {}, "has no API key"],
    [
      "an Anthropic OAuth token",
      anthropic,
      { "auth.json": { anthropic: { type: "api_key", key: "sk-ant-oat-odysseus" } } },
      "OAuth token cannot cross",
    ],
    ["no declared model", undefined, {}, "declared vendor/model"],
  ] as const)("refuses %s before any relay or worker", (_name, model, files, message) => {
    delete process.env.ANTHROPIC_API_KEY;
    expect(() => piAutonomousEnvelope(model as Model<any> | undefined, agentDir(files))).toThrow(
      message,
    );
  });
});
