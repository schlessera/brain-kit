/**
 * The restricted worker's one route out (#676): a real relay socket in front
 * of a loopback fixture upstream. Requests travel over the Unix socket with
 * node:http, as a worker's would; nothing leaves loopback.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { request } from "node:http";
import {
  ANTHROPIC_INFERENCE_ROUTES,
  InferenceRefusalEvidence,
  MAX_INFERENCE_REQUEST_BYTES,
  startInferenceRelay,
  type InferenceRelay,
  type InferenceRelayEvent,
} from "../src/server/inference-relay";

const KEY = "sk-odysseus-server-held";
const seen: Array<{ method: string; path: string; headers: Record<string, string>; body: string }> =
  [];
const upstream: ReturnType<typeof Bun.serve> = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req): Promise<Response> {
    const url = new URL(req.url);
    seen.push({
      method: req.method,
      path: url.pathname + url.search,
      headers: Object.fromEntries(req.headers),
      body: await req.text(),
    });
    if (url.pathname === "/v1/messages/count_tokens")
      return Response.redirect(`http://127.0.0.1:${upstream.port}/elsewhere`, 307);
    return new Response("event: message_stop\ndata: {}\n\n", {
      headers: { "content-type": "text/event-stream", "set-cookie": "session=odysseus" },
    });
  },
});
const relays: InferenceRelay[] = [];
afterEach(() => {
  for (const relay of relays.splice(0)) relay.stop();
  seen.length = 0;
});

function relay(observe?: (event: InferenceRelayEvent) => void): InferenceRelay {
  const started = startInferenceRelay({
    upstream: `http://127.0.0.1:${upstream.port}`,
    routes: ANTHROPIC_INFERENCE_ROUTES,
    credentials: { "x-api-key": KEY },
    ...(observe ? { observe } : {}),
  });
  relays.push(started);
  return started;
}

function send(
  socketPath: string,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body = "",
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method,
        path,
        headers: { ...headers, ...(body ? { "content-length": Buffer.byteLength(body) } : {}) },
      },
      (res) => {
        let text = "";
        res
          .setEncoding("utf8")
          .on("data", (chunk) => {
            text += chunk;
          })
          .on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }))
          .on("aborted", () => reject(new Error("response socket closed mid-body")))
          .on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("inference relay", () => {
  test("startup receipt precedes credential resolution and cannot fail the observed request", async () => {
    const order: string[] = [];
    const r = startInferenceRelay({
      upstream: `http://127.0.0.1:${upstream.port}`,
      routes: ANTHROPIC_INFERENCE_ROUTES,
      received: (path) => {
        order.push(`received:${path}`);
        throw new Error("Timing sink unavailable");
      },
      credentials: async () => {
        order.push("credentials");
        return { "x-api-key": KEY };
      },
    });
    relays.push(r);
    expect((await send(r.socketPath, "POST", "/v1/files", {}, "{}")).status).toBe(403);
    expect((await send(r.socketPath, "POST", "/v1/messages", {}, "{}")).status).toBe(200);
    expect(order, "STARTUP_RECEIPT_BEFORE_UPSTREAM_WORK").toEqual([
      "received:/v1/messages",
      "credentials",
    ]);
  });
  test("refuses to start toward any origin but the recipient its turn was admitted for (#2695)", async () => {
    const at = `http://127.0.0.1:${upstream.port}`;
    expect(
      () =>
        startInferenceRelay({
          upstream: `${at}/v1`,
          routes: ANTHROPIC_INFERENCE_ROUTES,
          credentials: { "x-api-key": KEY },
          recipientOrigin: "https://api.anthropic.com",
        }),
      "RELAY_REFUSES_A_NON_ADMITTED_RECIPIENT",
    ).toThrow("is not the recipient this turn was admitted for");
    const admitted = startInferenceRelay({
      upstream: `${at}/`,
      routes: ANTHROPIC_INFERENCE_ROUTES,
      credentials: { "x-api-key": KEY },
      recipientOrigin: at,
    });
    relays.push(admitted);
    expect(
      (await send(admitted.socketPath, "POST", "/v1/messages", {}, "{}")).status,
      "RELAY_CARRIES_THE_ADMITTED_RECIPIENT",
    ).toBe(200);
  });

  test("resolves current host credentials for every dispatch without forwarding worker identity or stale credentials", async () => {
    let token = "odysseus-first-login";
    let calls = 0;
    const r = startInferenceRelay({
      upstream: `http://127.0.0.1:${upstream.port}`,
      routes: ANTHROPIC_INFERENCE_ROUTES,
      credentials: async (signal) => {
        expect(signal.aborted).toBe(false);
        calls++;
        return { authorization: `Bearer ${token}` };
      },
    });
    relays.push(r);
    expect((await send(r.socketPath, "POST", "/v1/files", {}, "{}")).status).toBe(403);
    expect(calls).toBe(0);
    expect(
      (
        await send(
          r.socketPath,
          "POST",
          "/v1/messages",
          { authorization: "Bearer worker", "x-api-key": "worker" },
          "{}",
        )
      ).status,
    ).toBe(200);
    token = "odysseus-changed-login";
    expect(
      (
        await send(
          r.socketPath,
          "POST",
          "/v1/messages",
          { authorization: "Bearer worker", "x-api-key": "worker" },
          "{}",
        )
      ).status,
    ).toBe(200);
    expect(calls).toBe(2);
    expect(seen.map((item) => item.headers.authorization)).toEqual([
      "Bearer odysseus-first-login",
      "Bearer odysseus-changed-login",
    ]);
    expect(seen.map((item) => item.headers["x-api-key"] as string | undefined)).toEqual([
      undefined,
      undefined,
    ]);
  });

  test("credential resolution failures and invalid headers never reach upstream or disclose host secrets", async () => {
    const events: InferenceRelayEvent[] = [];
    let invalid = false;
    const r = startInferenceRelay({
      upstream: `http://127.0.0.1:${upstream.port}`,
      routes: ANTHROPIC_INFERENCE_ROUTES,
      credentials: async () => {
        if (invalid) return { authorization: `Bearer ${KEY}\r\nx-evil: ${KEY}` };
        throw new Error(`Host path /odysseus/private/${KEY}`);
      },
      observe: (event) => events.push(event),
    });
    relays.push(r);
    for (const badHeader of [false, true]) {
      invalid = badHeader;
      const response = await send(r.socketPath, "POST", "/v1/messages", {}, "{}");
      expect(response.status).toBe(502);
      expect(response.body).not.toContain(KEY);
      expect(response.body).toContain("Inference credentials unavailable");
    }
    expect(seen).toEqual([]);
    expect(JSON.stringify(events)).not.toContain(KEY);
  });

  test("client cancellation aborts the actual pending credential resolver before any upstream request", async () => {
    let entered!: () => void, cancelled!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const aborted = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    const r = startInferenceRelay({
      upstream: `http://127.0.0.1:${upstream.port}`,
      routes: ANTHROPIC_INFERENCE_ROUTES,
      credentials: (signal) =>
        new Promise((_resolve, reject) => {
          entered();
          signal.addEventListener(
            "abort",
            () => {
              cancelled();
              reject(new Error(KEY));
            },
            { once: true },
          );
        }),
    });
    relays.push(r);
    const req = request({ socketPath: r.socketPath, method: "POST", path: "/v1/messages" });
    req.on("error", () => {});
    req.end("{}");
    await started;
    req.destroy();
    await aborted;
    expect(seen).toEqual([]);
  });

  test("forwards an inference POST with the server's credential and none of the worker's", async () => {
    const events: InferenceRelayEvent[] = [];
    const r = relay((event) => events.push(event));
    const res = await send(
      r.socketPath,
      "POST",
      "/v1/messages?beta=true",
      {
        "x-api-key": "worker-placeholder",
        authorization: "Bearer stolen",
        cookie: "c=1",
        "x-forwarded-for": "10.0.0.1",
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      '{"model":"odysseus"}',
    );
    expect(res.status).toBe(200);
    expect(res.body).toContain("message_stop");
    expect(res.headers["set-cookie"], "upstream cookies stay in the relay").toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: "POST",
      path: "/v1/messages?beta=true",
      body: '{"model":"odysseus"}',
    });
    expect(seen[0]!.headers["x-api-key"], "CREDENTIAL_REPLACED").toBe(KEY);
    for (const name of ["authorization", "cookie", "x-forwarded-for"])
      expect(seen[0]!.headers[name], name).toBeUndefined();
    expect(seen[0]!.headers["anthropic-version"]).toBe("2023-06-01");
    expect(events).toEqual([
      { method: "POST", path: "/v1/messages", outcome: "forwarded", status: 200 },
    ]);
  });

  test.each([
    ["GET", "/v1/messages", 405],
    ["POST", "/v1/files", 403],
    ["POST", "/v1/messages/batches", 403],
    ["POST", "/v1/messages/../../v1/files", 403],
    ["POST", "/V1/MESSAGES", 403],
  ])("refuses %s %s without reaching the upstream", async (method, path, status) => {
    const r = relay();
    const res = await send(r.socketPath, method, path, {}, method === "POST" ? "{}" : "");
    expect(res.status).toBe(status);
    expect(JSON.parse(res.body).error.type).toBe("brain_inference_refused");
    expect(seen, "RELAY_REFUSED_BEFORE_UPSTREAM").toEqual([]);
  });

  test("never follows an upstream redirect", async () => {
    const r = relay();
    const res = await send(r.socketPath, "POST", "/v1/messages/count_tokens", {}, "{}");
    expect(res.status, "REDIRECT_REFUSED").toBe(502);
    expect(seen.map((s) => s.path)).toEqual(["/v1/messages/count_tokens"]);
  });

  test("a stream that idles longer than Bun's default idle timeout still arrives whole (#3441)", async () => {
    // A model writing one large tool input can send nothing for over 10s.
    // Kept real time: the timeout under test is Bun's native socket idle timer
    // (10 s by default), which no JavaScript clock advances. 15 s outlasts it
    // by 5 s.
    const paused = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: () => {
        let pulls = 0;
        return new Response(
          new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (pulls++ === 0) {
                controller.enqueue(new TextEncoder().encode("event: message_start\ndata: {}\n\n"));
                return;
              }
              await Bun.sleep(15_000);
              controller.enqueue(new TextEncoder().encode("event: message_stop\ndata: {}\n\n"));
              controller.close();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    try {
      const r = startInferenceRelay({
        upstream: `http://127.0.0.1:${paused.port}`,
        routes: ANTHROPIC_INFERENCE_ROUTES,
        credentials: { "x-api-key": KEY },
      });
      relays.push(r);
      const res = await send(r.socketPath, "POST", "/v1/messages", {}, "{}");
      expect(res.status).toBe(200);
      expect(res.body, "RELAY_KEEPS_AN_IDLE_STREAM_OPEN").toBe(
        "event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n\n",
      );
    } finally {
      void paused.stop(true);
    }
  }, 28_000);

  test("refuses an oversized body before forwarding", async () => {
    const r = relay();
    const res = await send(r.socketPath, "POST", "/v1/messages", {
      "content-length": String(MAX_INFERENCE_REQUEST_BYTES + 1),
    });
    expect(res.status).toBe(413);
    expect(seen).toEqual([]);
  });

  test("socket and directory are private to the server user and removed on stop", () => {
    const r = relay();
    expect(statSync(r.dir).mode & 0o777).toBe(0o700);
    expect(statSync(r.socketPath).mode & 0o777).toBe(0o600);
    r.stop();
    expect(existsSync(r.dir)).toBe(false);
  });

  test.each([
    ["ftp://127.0.0.1/", "http(s)"],
    ["https://user:secret@api.example/", "must not carry credentials"],
    ["https://api.example/?key=1", "must not carry credentials"],
  ])("refuses upstream %s", (upstreamUrl, message) => {
    expect(() =>
      startInferenceRelay({
        upstream: upstreamUrl,
        routes: ["/v1/messages"],
        credentials: { "x-api-key": KEY },
      }),
    ).toThrow(message);
  });

  test("refuses a credential header that could split a request", () => {
    expect(() =>
      startInferenceRelay({
        upstream: "https://api.example",
        routes: ["/v1/messages"],
        credentials: { "x-api-key": "a\r\nx-evil: 1" },
      }),
    ).toThrow("Invalid relay credential header");
  });
});

// #5612 item 63: a refusal's answer names that refusal, so the failure a runtime reports in its words can be bound to
// it; and an answer whose stream fails after its headers is reported, since its status did not show the failure.
describe("what the relay tells its turn about each request", () => {
  test("each refusal's answer ends its message with that refusal's identity, which its event carries, and no cause", async () => {
    const events: InferenceRelayEvent[] = [];
    const r = relay((event) => events.push(event));
    const first = await send(r.socketPath, "GET", "/v1/messages");
    const second = await send(r.socketPath, "GET", "/v1/messages");
    expect([first.status, second.status]).toEqual([405, 405]);
    const identities = events.map((event) => event.refusal);
    expect(
      identities.every((identity) => /^brain-refusal-[0-9a-f]{32}$/.test(identity ?? "")),
      "RELAY_REFUSAL_IDENTITY_FORMAT",
    ).toBe(true);
    expect(new Set(identities).size, "RELAY_REFUSAL_IDENTITIES_DISTINCT").toBe(2);
    expect(
      [JSON.parse(first.body), JSON.parse(second.body)],
      "RELAY_REFUSAL_MESSAGE_NAMES_ITS_IDENTITY",
    ).toEqual(
      identities.map((identity) => ({
        type: "error",
        error: {
          type: "brain_inference_refused",
          message: `Only inference requests are relayed (${identity})`,
        },
      })),
    );
    expect(
      events.map((event) => ({ ...event, refusal: undefined })),
      "RELAY_REFUSAL_EVENTS",
    ).toEqual(
      Array.from({ length: 2 }, () => ({
        method: "GET",
        path: "/v1/messages",
        outcome: "refused",
        status: 405,
        reason: "Only inference requests are relayed",
        refusal: undefined,
      })),
    );
  });

  /** An upstream whose answer streams one chunk after its headers, then holds until `then` says how it ends. */
  function breakingUpstream() {
    let end!: (how: "error") => void;
    const ending = new Promise<"error">((resolve) => {
      end = resolve;
    });
    let cancelled!: () => void;
    const cancel = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        await req.text();
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode("event: message_start\n\n"));
              await ending;
              controller.error(new Error("The fixture's stream broke off."));
            },
            cancel() {
              cancelled();
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const events: InferenceRelayEvent[] = [];
    const started = startInferenceRelay({
      upstream: `http://127.0.0.1:${server.port}`,
      routes: ANTHROPIC_INFERENCE_ROUTES,
      credentials: { "x-api-key": KEY },
      observe: (event) => events.push(event),
    });
    relays.push(started);
    return { relay: started, events, end, cancel, stop: () => server.stop(true) };
  }

  /** A POST whose answer is read until its first chunk; `ended` settles with how the body finished. */
  function openStream(socketPath: string) {
    return new Promise<{ ended: Promise<"end" | "aborted">; destroy: () => void }>(
      (resolve, reject) => {
        const req = request(
          { socketPath, method: "POST", path: "/v1/messages", headers: { "content-length": 2 } },
          (res) => {
            const ended = new Promise<"end" | "aborted">((done) => {
              res.on("end", () => done("end"));
              res.on("aborted", () => done("aborted"));
              res.on("error", () => done("aborted"));
            });
            res.once("data", () => resolve({ ended, destroy: () => req.destroy() }));
          },
        );
        req.on("error", () => {});
        req.end("{}");
        setTimeout(() => reject(new Error("no first chunk")), 10_000).unref();
      },
    );
  }

  test("an answer whose stream fails after its headers is reported failed, once, after it was forwarded", async () => {
    const upstreamBreaks = breakingUpstream();
    try {
      const stream = await openStream(upstreamBreaks.relay.socketPath);
      upstreamBreaks.end("error");
      expect(await stream.ended, "the client saw the stream break off").toBe("aborted");
      expect(upstreamBreaks.events, "RELAY_REPORTS_STREAM_FAILURE").toEqual([
        { method: "POST", path: "/v1/messages", outcome: "forwarded", status: 200 },
        {
          method: "POST",
          path: "/v1/messages",
          outcome: "failed",
          status: 200,
          reason: "Inference response interrupted",
        },
      ]);
    } finally {
      upstreamBreaks.stop();
    }
  });

  test("a client that cancels its own stream reports no failure", async () => {
    const upstreamHolds = breakingUpstream();
    try {
      const stream = await openStream(upstreamHolds.relay.socketPath);
      stream.destroy();
      await upstreamHolds.cancel;
      // The relay cancelled the upstream once its client went away; let anything it reports next arrive.
      await new Promise((resolve) => setImmediate(resolve));
      expect(upstreamHolds.events, "RELAY_CLIENT_CANCEL_NOT_FAILED").toEqual([
        { method: "POST", path: "/v1/messages", outcome: "forwarded", status: 200 },
      ]);
    } finally {
      upstreamHolds.end("error");
      upstreamHolds.stop();
    }
  });
});

// #5612 items 63 and 64: the rule both backends bind a runtime's failure to a refusal by.
describe("InferenceRefusalEvidence", () => {
  const identity = (n: number) => `brain-refusal-${n.toString(16).padStart(32, "0")}`;
  const refused = (refusal?: string, denialReason?: string, status = 403): InferenceRelayEvent => ({
    method: "POST",
    path: "/v1/messages",
    outcome: "refused",
    status,
    reason: "Inference request refused",
    ...(denialReason ? { denialReason } : {}),
    ...(refusal ? { refusal } : {}),
  });
  const forwarded = (status: number): InferenceRelayEvent => ({
    method: "POST",
    path: "/v1/messages",
    outcome: "forwarded",
    status,
  });
  const failed: InferenceRelayEvent = {
    method: "POST",
    path: "/v1/messages",
    outcome: "failed",
    status: 200,
  };
  /** The runtime's failure as the installed Claude runtime words a refusal, naming `refusal` when given. */
  const text = (refusal?: string) =>
    `Failed to authenticate. API Error: 403 Inference request refused${refusal ? ` (${refusal})` : ""}`;

  test("a failure that names a refusal is that refusal's, whatever was forwarded beside it, once", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(refused(identity(1), "training_unconfirmed"));
    evidence.observe(forwarded(200));
    evidence.observe(forwarded(401));
    evidence.observe(failed);
    expect(evidence.claim(text(identity(1))), "EVIDENCE_IDENTITY_BINDS_PAST_FORWARDED").toEqual({
      reason: "training_unconfirmed",
      status: 403,
    });
    expect(evidence.claim(text(identity(1))), "EVIDENCE_IDENTITY_SPENT").toBeUndefined();
  });

  test("a failure that names a refusal never answered, or two, binds nothing and spends nothing", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(refused(identity(1), "training_unconfirmed"));
    evidence.observe(refused(identity(2), "relay_busy", 503));
    expect(evidence.claim(text(identity(3))), "EVIDENCE_UNKNOWN_IDENTITY_NOTHING").toBeUndefined();
    expect(
      evidence.claim(`${text(identity(1))} ${identity(2)}`),
      "EVIDENCE_TWO_IDENTITIES_NOTHING",
    ).toBeUndefined();
    expect(evidence.claim(text(identity(2))), "EVIDENCE_NOTHING_SPENT_BY_AN_UNBOUND_NAME").toEqual({
      reason: "relay_busy",
      status: 503,
    });
  });

  test("a refusal spent by name leaves the order rule, and one spent by order can no longer be named", () => {
    const named = new InferenceRefusalEvidence();
    named.observe(refused(identity(1), "training_unconfirmed"));
    expect(named.claim(text(identity(1)))).toEqual({ reason: "training_unconfirmed", status: 403 });
    expect(named.claim(text()), "EVIDENCE_IDENTITY_CLAIM_LEAVES_ORDER_WINDOW").toBeUndefined();
    const ordered = new InferenceRefusalEvidence();
    ordered.observe(refused(identity(1), "training_unconfirmed"));
    expect(ordered.claim(text())).toEqual({ reason: "training_unconfirmed", status: 403 });
    expect(
      ordered.claim(text(identity(1))),
      "EVIDENCE_ORDER_CLAIM_SPENDS_IDENTITY",
    ).toBeUndefined();
  });

  test("a failure that names no refusal is bound by order, and a provider failure since makes it ambiguous", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(refused(undefined, "training_unconfirmed"));
    evidence.observe(forwarded(200));
    expect(evidence.claim(text()), "EVIDENCE_ORDER_CLEARED_BY_A_LATER_FORWARD").toBeUndefined();
    evidence.observe(forwarded(529));
    evidence.observe(refused(undefined, "relay_busy", 503));
    evidence.observe(refused(undefined, "relay_busy", 503));
    expect(evidence.claim(text()), "EVIDENCE_PROVIDER_ERROR_AMBIGUOUS").toBeUndefined();
    // That failure spent the ambiguity: a refusal after it explains the next one.
    evidence.observe(refused(undefined, "training_declined"));
    expect(evidence.claim(text()), "EVIDENCE_AFTER_AN_AMBIGUOUS_FAILURE").toEqual({
      reason: "training_declined",
      status: 403,
    });
    // Distinct causes and statuses name none.
    evidence.observe(refused(undefined, "relay_busy", 503));
    evidence.observe(refused(undefined, "training_unconfirmed"));
    expect(evidence.claim(text()), "EVIDENCE_DISTINCT_CAUSES_NAME_NONE").toEqual({
      reason: undefined,
      status: undefined,
    });
  });

  test("the next forwarded request retires a provider error's ambiguity; a refusal does not", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(forwarded(529));
    evidence.observe(refused(undefined, "relay_busy", 503));
    evidence.observe(refused(undefined, "relay_busy", 503));
    expect(evidence.claim(text()), "EVIDENCE_REFUSAL_DOES_NOT_RETIRE").toBeUndefined();
    evidence.observe(forwarded(529));
    evidence.observe(forwarded(200));
    evidence.observe(refused(undefined, "training_unconfirmed"));
    expect(evidence.claim(text()), "EVIDENCE_NEXT_FORWARD_RETIRES_AMBIGUITY").toEqual({
      reason: "training_unconfirmed",
      status: 403,
    });
  });

  test("a forwarded stream that failed after its headers makes an unnamed failure ambiguous, not a named one", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(forwarded(200));
    evidence.observe(refused(identity(1), "training_unconfirmed"));
    evidence.observe(failed);
    expect(evidence.claim(text()), "EVIDENCE_STREAM_FAILURE_AMBIGUOUS").toBeUndefined();
    expect(evidence.claim(text(identity(1))), "EVIDENCE_STREAM_FAILURE_KEEPS_IDENTITY").toEqual({
      reason: "training_unconfirmed",
      status: 403,
    });
  });

  test("it holds a bounded number of unspent refusals, forgetting the oldest", () => {
    const evidence = new InferenceRefusalEvidence();
    for (let n = 1; n <= 257; n++) evidence.observe(refused(identity(n), "relay_busy", 503));
    expect(evidence.claim(text(identity(1))), "EVIDENCE_OLDEST_FORGOTTEN").toBeUndefined();
    expect(evidence.claim(text(identity(2))), "EVIDENCE_NEWER_KEPT").toEqual({
      reason: "relay_busy",
      status: 503,
    });
  });
});

afterAll(() => {
  void upstream.stop(true);
});
