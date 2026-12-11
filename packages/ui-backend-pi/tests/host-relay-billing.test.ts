/**
 * The billing class a pi relay reports is the class of the credential each
 * request actually sends (#5573): after configured header precedence, from
 * each resolution, never from a credential type captured when the relay
 * started. A request whose class differs from the reported one is refused at
 * the relay. A credential whose class cannot be decided has none: the turn
 * runs, and the host names no Google training recipient for it.
 *
 * Through `preparePiHostInference` and pi's own credential store and auth
 * resolver over a private agent directory. Offline: the upstream is a
 * loopback server listed for the provider, and every credential is fictional.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  piWebModelAccess,
  preparePiHostInference,
  type PiHostInference,
} from "../src/host-inference.js";
import { piRelayRefusals, piTurnWebModel } from "../src/worker-launch.js";

/** Fictional Anthropic login and keys: none of them is a real credential. */
const LOGIN = "sk-ant-oat01-odysseus-host-login";
const KEY = "sk-ant-api03-odysseus-host-key";
const ENV_KEY = "sk-ant-api03-odysseus-environment-key";
const MODEL = "claude-haiku-4-5";

let root: string, agentDir: string, brain: string;
let upstream: ReturnType<typeof Bun.serve>;
/** What the upstream received: each request's credential headers. */
let seen: { authorization: string | null; apiKey: string | null }[];
let saved: Record<string, string | undefined>;
const prepared: PiHostInference[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "odysseus-pi-billing-"));
  agentDir = join(root, "agent");
  brain = join(root, "brain");
  mkdirSync(agentDir);
  mkdirSync(brain);
  seen = [];
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      seen.push({
        authorization: request.headers.get("authorization"),
        apiKey: request.headers.get("x-api-key"),
      });
      await request.arrayBuffer();
      return Response.json({ type: "message", usage: { input_tokens: 1, output_tokens: 1 } });
    },
  });
  // Hermetic: no ambient Anthropic credential reaches pi's resolver, and only the loopback origin is listed.
  saved = {};
  for (const name of Object.keys(process.env)
    .filter((name) => name.startsWith("ANTHROPIC_"))
    .concat(["ITHACA_BEARER_KEY", "BRAIN_UI_PI_CREDENTIAL_ORIGINS"])) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  process.env.BRAIN_UI_PI_CREDENTIAL_ORIGINS = `anthropic=${upstream.url.origin}`;
});

afterEach(() => {
  for (const relay of prepared.splice(0)) relay.stop();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  upstream.stop(true);
  rmSync(root, { recursive: true, force: true });
});

/** pi's agent files: the stored credential, and the provider's entry routed to the loopback upstream. */
function agentFiles(options: {
  auth?: Record<string, unknown>;
  headers?: Record<string, string>;
}): void {
  rmSync(join(agentDir, "auth.json"), { force: true });
  if (options.auth)
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: options.auth }), {
      mode: 0o600,
    });
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        anthropic: {
          baseUrl: upstream.url.origin,
          ...(options.headers ? { headers: options.headers } : {}),
        },
      },
    }),
  );
}
const storedLogin = {
  type: "oauth",
  access: LOGIN,
  refresh: "odysseus-refresh",
  expires: Date.now() + 3_600_000,
};

/** A turn proxy's operation that admits everything: these tests are about the credential, not the budget. */
function egress(
  overrides: Record<string, unknown> = {},
): Parameters<typeof preparePiHostInference>[0]["egress"] {
  const dir = mkdtempSync(join(root, "egress-"));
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
    ...overrides,
  };
  return { dir, inference: () => operation } as never;
}

/** What the worker's pi would do: one request through the relay socket. Resolves the relay's status. */
function send(relay: PiHostInference, dir: string): Promise<number> {
  return sendVia(join(dir, "inference.sock"), relay.worker.basePath);
}

/** One request through the relay listening on `socketPath`, under `basePath`. Resolves the relay's status. */
function sendVia(socketPath: string, basePath: string): Promise<number> {
  const body = Buffer.from(
    JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "Ithaca?" }] }),
  );
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        socketPath,
        method: "POST",
        path: `${basePath}/v1/messages`,
        headers: { "content-type": "application/json", "content-length": String(body.byteLength) },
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

/** The egress directory a prepared relay linked its socket into. */
async function prepareWithDir(): Promise<{ relay: PiHostInference; dir: string }> {
  const route = egress();
  const relay = await preparePiHostInference({
    provider: "anthropic",
    modelId: MODEL,
    agentDir,
    brainPath: brain,
    egress: route,
    environment: {},
  });
  prepared.push(relay);
  return { relay, dir: (route as { dir: string }).dir };
}

// #5612 F1 review F1: the turn's refusal evidence sees each request the relay sends, before it is sent, so it can
// retire a refusal identity the request carries to the provider. It never sees the credential.
test("the prepared relay hands the turn's evidence each request it sends, without the credential", async () => {
  agentFiles({ auth: { type: "api_key", key: KEY } });
  const route = egress();
  const handed: { head: string; body: string; sent: number }[] = [];
  const relay = await preparePiHostInference({
    provider: "anthropic",
    modelId: MODEL,
    agentDir,
    brainPath: brain,
    egress: route,
    environment: {},
    forwarding: (request) =>
      handed.push({
        head: request.head,
        body: new TextDecoder().decode(request.body),
        sent: seen.length,
      }),
  });
  prepared.push(relay);
  expect(await send(relay, (route as { dir: string }).dir)).toBe(200);
  expect(handed, "PI_RELAY_HANDS_ITS_EVIDENCE_EACH_SENT_REQUEST").toEqual([
    {
      head: expect.stringMatching(/^POST \S*\/v1\/messages\n/),
      body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "Ithaca?" }] }),
      sent: 0,
    },
  ]);
  expect(handed[0]!.head, "PI_RELAY_HANDS_NO_CREDENTIAL").not.toContain(KEY);
  expect(seen, "the request was sent with the credential").toEqual([
    { authorization: null, apiKey: KEY },
  ]);
});

test("a login supplied only as a header (ANTHROPIC_AUTH_TOKEN) is reported and sent as a subscription (#5573)", async () => {
  agentFiles({});
  process.env.ANTHROPIC_AUTH_TOKEN = LOGIN;
  const { relay, dir } = await prepareWithDir();
  expect(relay.billing, "PI_RELAY_HEADER_LOGIN_IS_SUBSCRIPTION").toBe("subscription");
  // #5587: the worker's pi builds the request shape from the key it holds, so it holds a login's.
  expect(relay.worker.credential, "PI_RELAY_HEADER_LOGIN_WORKER_HOLDS_A_LOGIN_PLACEHOLDER").toEqual(
    {
      type: "api_key",
      key: expect.stringMatching(/^sk-ant-oat01-.*brain-inference-relay-placeholder/),
    },
  );
  expect(await send(relay, dir)).toBe(200);
  expect(seen, "PI_RELAY_SENDS_THE_HEADER_LOGIN").toEqual([
    { authorization: `Bearer ${LOGIN}`, apiKey: null },
  ]);
});

test("a stored login and an API key, stored or sent as a header, keep the placeholders of their own shape (#5587)", async () => {
  agentFiles({ auth: storedLogin });
  const login = (await prepareWithDir()).relay;
  expect(login.worker.credential, "PI_RELAY_STORED_LOGIN_KEEPS_ITS_PLACEHOLDER").toEqual({
    type: "oauth",
    access: expect.stringMatching(/^sk-ant-oat01-.*brain-inference-relay-placeholder/),
    refresh: expect.not.stringContaining("odysseus"),
    expires: expect.any(Number),
  });
  agentFiles({ auth: { type: "api_key", key: KEY } });
  const key = (await prepareWithDir()).relay;
  expect(key.billing, "the stored key is API").toBe("api");
  expect(key.worker.credential, "PI_RELAY_STORED_KEY_KEEPS_ITS_PLACEHOLDER").toEqual({
    type: "api_key",
    key: expect.not.stringContaining("sk-ant-oat"),
  });
  agentFiles({});
  process.env.ANTHROPIC_AUTH_TOKEN = KEY;
  const header = (await prepareWithDir()).relay;
  expect(header.billing, "the header key is API").toBe("api");
  expect(header.worker.credential, "PI_RELAY_HEADER_KEY_KEEPS_ITS_PLACEHOLDER").toEqual({
    type: "api_key",
    key: expect.not.stringContaining("sk-ant-oat"),
  });
});

test("a stored login whose configured bearer overrides it with an API key is reported and sent as API (#5573)", async () => {
  agentFiles({ auth: storedLogin, headers: { authorization: "Bearer $ITHACA_BEARER_KEY" } });
  process.env.ITHACA_BEARER_KEY = KEY;
  const { relay, dir } = await prepareWithDir();
  expect(relay.billing, "PI_RELAY_BEARER_OVERRIDE_IS_API").toBe("api");
  expect(await send(relay, dir)).toBe(200);
  expect(seen, "PI_RELAY_SENDS_THE_OVERRIDING_KEY").toEqual([
    { authorization: `Bearer ${KEY}`, apiKey: null },
  ]);
});

test("a login replaced by a stored API key during the turn is refused, never sent under the login's class (#5573)", async () => {
  agentFiles({ auth: storedLogin });
  const { relay, dir } = await prepareWithDir();
  expect(relay.billing, "the turn reports the login").toBe("subscription");
  expect(await send(relay, dir)).toBe(200);
  // The owner stores an API key for the provider while the turn runs.
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify({ anthropic: { type: "api_key", key: KEY } }),
    { mode: 0o600 },
  );
  const status = await send(relay, dir);
  expect(
    seen.map((request) => request.authorization),
    "PI_RELAY_ROTATION_TO_KEY_REFUSED",
  ).toEqual([`Bearer ${LOGIN}`]);
  expect(status, "the relay refuses the request").not.toBe(200);
});

test("a login removed during the turn, which exposes an environment key, is refused (#5573)", async () => {
  agentFiles({ auth: storedLogin });
  process.env.ANTHROPIC_API_KEY = ENV_KEY;
  const { relay, dir } = await prepareWithDir();
  expect(relay.billing, "the stored login wins over the environment key").toBe("subscription");
  expect(await send(relay, dir)).toBe(200);
  rmSync(join(agentDir, "auth.json"));
  const status = await send(relay, dir);
  expect(
    seen.map((request) => request.authorization ?? request.apiKey),
    "PI_RELAY_ROTATION_TO_ENV_KEY_REFUSED",
  ).toEqual([`Bearer ${LOGIN}`]);
  expect(status, "the relay refuses the request").not.toBe(200);
});

test("a header-only credential whose class changes during the turn is refused, though its shape does not (#5573)", async () => {
  agentFiles({});
  process.env.ANTHROPIC_AUTH_TOKEN = LOGIN;
  const { relay, dir } = await prepareWithDir();
  expect(relay.billing, "the turn reports the header login").toBe("subscription");
  expect(await send(relay, dir)).toBe(200);
  // The same header now carries a key: the request keeps its shape, not its class.
  process.env.ANTHROPIC_AUTH_TOKEN = KEY;
  const status = await send(relay, dir);
  expect(
    seen.map((request) => request.authorization),
    "PI_RELAY_CLASS_CHANGE_REFUSED",
  ).toEqual([`Bearer ${LOGIN}`]);
  expect(status, "the relay refuses the request").not.toBe(200);
});

// #5573 review F3: no class is no training recipient, not a refused turn. Ordinary inference runs as configured.
test("a credential that would send a login and an API key together has no class: the turn runs and reports none (#5573)", async () => {
  agentFiles({ auth: storedLogin, headers: { "x-api-key": "$ITHACA_BEARER_KEY" } });
  process.env.ITHACA_BEARER_KEY = KEY;
  const outcome = await prepareWithDir().then(
    (prepared) => prepared,
    (error: unknown) => error,
  );
  expect(outcome, "PI_RELAY_MIXED_CLASS_RUNS").not.toBeInstanceOf(Error);
  const { relay, dir } = outcome as { relay: PiHostInference; dir: string };
  expect(relay.billing, "PI_RELAY_MIXED_CLASS_HAS_NO_CLASS").toBeNull();
  expect(await send(relay, dir), "PI_RELAY_MIXED_CLASS_RUNS_INFERENCE").toBe(200);
  expect(seen, "the request carries the credential as configured").toEqual([
    { authorization: `Bearer ${LOGIN}`, apiKey: KEY },
  ]);
  // The web model is bound to the same report: no class.
  const open = (billing: "subscription" | null) =>
    piWebModelAccess({
      provider: "anthropic",
      modelId: MODEL,
      agentDir,
      brainPath: brain,
      primary: { origin: upstream.url.origin, billing },
      environment: {},
    })
      .open(egress() as never, undefined)
      .then(
        (lent) => {
          lent.stop();
          return "opened";
        },
        (error: unknown) => String(error),
      );
  expect(await open(null), "PI_WEB_MODEL_NO_CLASS_BINDS_TO_NO_CLASS").toBe("opened");
  expect(await open("subscription"), "PI_WEB_MODEL_NO_CLASS_IS_NOT_A_LOGIN").toContain(
    "not the subscription credential",
  );
  // A web model whose credential now has a class is not the turn's unclassified one.
  agentFiles({ auth: storedLogin });
  expect(await open(null), "PI_WEB_MODEL_CLASS_IS_NOT_NO_CLASS").toContain(
    "not the unclassified credential",
  );
});

test("the web model's relay is bound to the class of what it sends, not of the credential's stored type (#5573)", async () => {
  // The turn's relay sends the configured API key, so it reports api; the stored login never goes out.
  agentFiles({ auth: storedLogin, headers: { authorization: "Bearer $ITHACA_BEARER_KEY" } });
  process.env.ITHACA_BEARER_KEY = KEY;
  const open = (billing: "api" | "subscription") =>
    piWebModelAccess({
      provider: "anthropic",
      modelId: MODEL,
      agentDir,
      brainPath: brain,
      primary: { origin: upstream.url.origin, billing },
      environment: {},
    })
      .open(egress() as never, undefined)
      .then(
        (lent) => {
          lent.stop();
          return "opened";
        },
        (error: unknown) => String(error),
      );
  expect(await open("subscription"), "PI_WEB_MODEL_CLASS_IS_WHAT_IT_SENDS").toContain(
    "not the subscription credential",
  );
  expect(await open("api"), "the web model opens for the class it sends").toBe("opened");
});

/**
 * A turn proxy's operation whose dispatch check refuses as the turn's Google check does (`training_unconfirmed`), and
 * whose audit line for that refusal cannot be listed: the relay answers it refused with its recording unsettled.
 */
function unsettledRefusalEgress(): Parameters<typeof preparePiHostInference>[0]["egress"] {
  // Set by each refused dispatch, and taken by the wait that follows it: the next request's own waits list nothing.
  let refused = false;
  return egress({
    dispatch: () => {
      refused = true;
      return { ok: false, reason: "policy_denied" };
    },
    pendingRecording: () => {
      if (!refused) return [];
      refused = false;
      throw new Error("The audit line cannot be listed.");
    },
    reason: () => "training_unconfirmed",
  });
}

/** A failure in the relay's words that names no refusal, as a turn's failure would ask the turn's collector. */
const RELAY_WORDS =
  '403 {"type":"error","error":{"type":"brain_inference_refused","message":"Inference request refused"}}';

// #5612 review F6: the turn's model lent to pi's web search runs on its own relay. A refusal it answers before its
// audit line settled is logged at WARN like the turn relay's own, once per cause for the turn, by its code alone.
test("the web model's relay logs a refusal answered with its audit line unsettled, once per cause for the turn (#5612)", async () => {
  agentFiles({ auth: storedLogin });
  const logs: { level: string; message: string; attrs: unknown }[] = [];
  const refusals = piRelayRefusals((level, message, attrs) => logs.push({ level, message, attrs }));
  const named: (string | undefined)[] = [];
  const route = unsettledRefusalEgress();
  const socket = join((route as unknown as { dir: string }).dir, "inference.sock");
  const lent = await piWebModelAccess({
    provider: "anthropic",
    modelId: MODEL,
    agentDir,
    brainPath: brain,
    primary: { origin: upstream.url.origin, billing: "subscription" },
    environment: {},
    observe: (event) => {
      if (event.outcome === "refused") named.push(event.refusal);
      refusals.unsettled(event);
    },
  }).open(route as never, undefined);
  try {
    expect(await sendVia(socket, lent.grant.basePath), "PI_WEB_MODEL_UNSETTLED_REFUSED").toBe(403);
    expect(seen, "PI_WEB_MODEL_UNSETTLED_SENDS_NOTHING").toEqual([]);
    expect(logs, "PI_WEB_MODEL_UNSETTLED_WARNS").toEqual([
      {
        level: "warn",
        message:
          "A model request was refused (training_unconfirmed) before its audit line was recorded; the audit line may be missing.",
        attrs: { reason: "training_unconfirmed" },
      },
    ]);
    // A second refusal for the same cause in the same turn is not logged again.
    expect(await sendVia(socket, lent.grant.basePath)).toBe(403);
    expect(logs.length, "PI_WEB_MODEL_UNSETTLED_ONCE_PER_TURN").toBe(1);
    // #5612 item 79: each of the lent relay's refusals is named apart.
    expect(named.length).toBe(2);
    expect(new Set(named).size, "PI_WEB_MODEL_REFUSALS_NAMED_APART").toBe(2);
    // The web search's refusal is not the turn's own: it names no cause of the turn's failure.
    expect(
      refusals.refusal(RELAY_WORDS),
      "PI_WEB_MODEL_REFUSAL_NAMES_NO_TURN_CAUSE",
    ).toBeUndefined();
  } finally {
    lent.stop();
  }
});

// #5612 review F6, as a worker's admission builds it: the turn's lent web model reports to the turn's own collector.
test("the turn's lent web model logs its relay's unsettled refusals through the turn's collector (#5612)", async () => {
  agentFiles({ auth: storedLogin });
  const { relay } = await prepareWithDir();
  const logs: { level: string; message: string }[] = [];
  const refusals = piRelayRefusals((level, message) => logs.push({ level, message }));
  const named: (string | undefined)[] = [];
  const turnModel = (hostInference: PiHostInference | undefined) =>
    piTurnWebModel({
      hostInference,
      relayedModel: { provider: "anthropic", id: MODEL },
      agentDir,
      brainPath: brain,
      relayRefusals: {
        unsettled: (event) => {
          if (event.outcome === "refused") named.push(event.refusal);
          refusals.unsettled(event);
        },
      },
      environment: () => ({}),
    });
  expect(turnModel(undefined), "PI_TURN_WEB_MODEL_NEEDS_THE_TURN_RELAY").toBeUndefined();
  const route = unsettledRefusalEgress();
  const socket = join((route as unknown as { dir: string }).dir, "inference.sock");
  const lent = await turnModel(relay)!.open(route as never, undefined);
  try {
    expect(await sendVia(socket, lent.grant.basePath), "PI_TURN_WEB_MODEL_REFUSED").toBe(403);
    expect(await sendVia(socket, lent.grant.basePath)).toBe(403);
  } finally {
    lent.stop();
  }
  // #5612 item 79: each refusal is named apart.
  expect(new Set(named).size, "PI_TURN_WEB_MODEL_REFUSALS_NAMED_APART").toBe(2);
  expect(logs, "PI_TURN_WEB_MODEL_UNSETTLED_WARNS").toEqual([
    {
      level: "warn",
      message:
        "A model request was refused (training_unconfirmed) before its audit line was recorded; the audit line may be missing.",
    },
  ]);
  expect(refusals.refusal(RELAY_WORDS), "PI_TURN_WEB_MODEL_NAMES_NO_TURN_CAUSE").toBeUndefined();
});
