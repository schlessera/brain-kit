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
    // #5612 item 79: 128 random bits each, so two differ in most of their digits; a counter differs in one or two.
    const [a, b] = identities.map((identity) => identity!.slice(-32));
    expect(
      [...a!].filter((digit, at) => digit !== b![at]).length,
      "RELAY_REFUSAL_IDENTITIES_UNPREDICTABLE",
    ).toBeGreaterThanOrEqual(16);
    // #5612 item 78: the answer's request identifier is its identity, which the installed Claude runtime reports with
    // the failure even where it rewords the message.
    expect(
      [first.headers["request-id"], second.headers["request-id"]],
      "RELAY_REFUSAL_REQUEST_ID_NAMES_ITS_IDENTITY",
    ).toEqual(identities);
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

  // #5612 item 87: 128 random bits each, so many identities share no run of leading digits past the fixed prefix and
  // stand in no arithmetic relation; a counter, however its bits are dressed, shares its high digits and steps by a
  // small amount.
  test("many refusal identities share no leading digits and no arithmetic step", async () => {
    const events: InferenceRelayEvent[] = [];
    const r = relay((event) => events.push(event));
    for (let n = 0; n < 64; n++) await send(r.socketPath, "GET", "/v1/messages");
    const digits = events.map((event) => event.refusal!.slice("brain-refusal-".length));
    expect(new Set(digits).size, "RELAY_IDENTITIES_ALL_DISTINCT").toBe(64);
    let longestShared = 0;
    for (const [at, a] of digits.entries())
      for (const b of digits.slice(at + 1)) {
        let shared = 0;
        while (shared < 32 && a[shared] === b[shared]) shared++;
        longestShared = Math.max(longestShared, shared);
      }
    // Two of 64 random identities share 8 leading digits with a chance below one in two million.
    expect(longestShared, "RELAY_IDENTITIES_SHARE_NO_LEADING_DIGITS").toBeLessThan(8);
    const values = digits.map((hex) => BigInt(`0x${hex}`));
    const steps = values.slice(1).map((value, at) => value - values[at]!);
    const smallest = steps.reduce((least, step) => {
      const size = step < 0n ? -step : step;
      return size < least ? size : least;
    }, 1n << 128n);
    // Two random identities in a row differ by less than 2^96 with a chance below one in a billion.
    expect(smallest >= 1n << 96n, "RELAY_IDENTITIES_NO_ARITHMETIC_STEP").toBe(true);
    expect(new Set(steps).size, "RELAY_IDENTITIES_NO_CONSTANT_STEP").toBe(steps.length);
  });

  /** An upstream whose answer streams one chunk after its headers, then holds until `then` says how it ends. */
  function breakingUpstream(status = 200) {
    // Each `end` breaks the answers open now; an answer opened after it holds until the next.
    let settle!: (how: "error") => void;
    let ending = new Promise<"error">((resolve) => {
      settle = resolve;
    });
    const end = (how: "error") => {
      const now = settle;
      ending = new Promise<"error">((resolve) => {
        settle = resolve;
      });
      now(how);
    };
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
          { status, headers: { "content-type": "text/event-stream" } },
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

  // #5612 item 79: whatever status the answer's headers carried.
  test("an answer with an error status whose stream fails after its headers is reported failed too", async () => {
    const upstreamBreaks = breakingUpstream(500);
    try {
      const stream = await openStream(upstreamBreaks.relay.socketPath);
      upstreamBreaks.end("error");
      expect(await stream.ended, "the client saw the stream break off").toBe("aborted");
      expect(upstreamBreaks.events, "RELAY_REPORTS_STREAM_FAILURE_AFTER_AN_ERROR_STATUS").toEqual([
        { method: "POST", path: "/v1/messages", outcome: "forwarded", status: 500 },
        {
          method: "POST",
          path: "/v1/messages",
          outcome: "failed",
          status: 500,
          reason: "Inference response interrupted",
        },
      ]);
    } finally {
      upstreamBreaks.stop();
    }
  });

  // #5612 item 87: whatever status the answer's headers carried, not only 200 and 500.
  test.each([201, 429])(
    "an answer with status %i whose stream fails after its headers is reported failed with it",
    async (status) => {
      const upstreamBreaks = breakingUpstream(status);
      try {
        const stream = await openStream(upstreamBreaks.relay.socketPath);
        upstreamBreaks.end("error");
        expect(await stream.ended, "the client saw the stream break off").toBe("aborted");
        expect(upstreamBreaks.events, `RELAY_REPORTS_STREAM_FAILURE_WITH_STATUS ${status}`).toEqual(
          [
            { method: "POST", path: "/v1/messages", outcome: "forwarded", status },
            {
              method: "POST",
              path: "/v1/messages",
              outcome: "failed",
              status,
              reason: "Inference response interrupted",
            },
          ],
        );
      } finally {
        upstreamBreaks.stop();
      }
    },
  );

  // #5612 item 86: the runtime gives a failure no identity of its attempt, so the relay says which forwarded requests'
  // answers streamed beside another's: the one forwarded while another streamed, and the one it streamed beside, from
  // then on. A request forwarded once both have ended streamed alone.
  test("requests whose answers stream at once are each marked overlapped; one that streams alone is not", async () => {
    const upstreamBreaks = breakingUpstream();
    try {
      const first = await openStream(upstreamBreaks.relay.socketPath);
      const second = await openStream(upstreamBreaks.relay.socketPath);
      upstreamBreaks.end("error");
      expect([await first.ended, await second.ended]).toEqual(["aborted", "aborted"]);
      expect(upstreamBreaks.events, "RELAY_MARKS_OVERLAPPING_REQUESTS").toEqual([
        { method: "POST", path: "/v1/messages", outcome: "forwarded", status: 200 },
        {
          method: "POST",
          path: "/v1/messages",
          outcome: "forwarded",
          status: 200,
          overlapped: true,
        },
        ...Array.from({ length: 2 }, (): InferenceRelayEvent => ({
          method: "POST",
          path: "/v1/messages",
          outcome: "failed",
          status: 200,
          reason: "Inference response interrupted",
          overlapped: true,
        })),
      ]);
      upstreamBreaks.events.length = 0;
      const alone = await openStream(upstreamBreaks.relay.socketPath);
      upstreamBreaks.end("error");
      expect(await alone.ended).toBe("aborted");
      expect(upstreamBreaks.events, "RELAY_LEAVES_A_LONE_REQUEST_UNMARKED").toEqual([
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
    // A stream that breaks upstream beside it is still reported (#5612 item 79): only the cancel reports nothing.
    const upstreamBreaks = breakingUpstream();
    try {
      const stream = await openStream(upstreamHolds.relay.socketPath);
      stream.destroy();
      await upstreamHolds.cancel;
      // The relay cancelled the upstream once its client went away; let anything it reports next arrive.
      await new Promise((resolve) => setImmediate(resolve));
      expect(upstreamHolds.events, "RELAY_CLIENT_CANCEL_NOT_FAILED").toEqual([
        { method: "POST", path: "/v1/messages", outcome: "forwarded", status: 200 },
      ]);
      const broken = await openStream(upstreamBreaks.relay.socketPath);
      upstreamBreaks.end("error");
      expect(await broken.ended).toBe("aborted");
      expect(
        upstreamBreaks.events.map((event) => event.outcome),
        "RELAY_CLIENT_CANCEL_CONTROL_FAILURE_REPORTED",
      ).toEqual(["forwarded", "failed"]);
    } finally {
      upstreamHolds.end("error");
      upstreamHolds.stop();
      upstreamBreaks.stop();
    }
  });

  // #5612 item 77: a stream the relay ends itself (here its byte budget, met by the answer's second chunk) is the host's
  // stop: its `failed` event names it as a refused request is named, with its cause, both host-only.
  test("a stream the relay ends itself is reported failed with a refusal's identity and its cause", async () => {
    let next!: () => void;
    const held = new Promise<void>((resolve) => (next = resolve));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        await req.text();
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode("event: message_start\n\n"));
              await held;
              controller.enqueue(new TextEncoder().encode("event: content_block_start\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    let spent = false;
    const operation = () => {
      const controller = new AbortController();
      let outcome: string | undefined;
      const failure = () => (spent ? ({ ok: false, reason: "budget" } as const) : undefined);
      return {
        admit: async () => true,
        prepare: () => ({ ok: true }),
        charge: (count: number) => (spent && count > 0 ? failure()! : { ok: true }),
        failure,
        dispatch(send: () => void) {
          send();
          return { ok: true };
        },
        signal: controller.signal,
        outcome: () => outcome,
        reason: () => (spent ? "max_bytes_per_turn" : undefined),
        refusal: () => undefined,
        finish(value: string) {
          outcome ??= value;
        },
        mark() {},
        observeUsage() {},
      };
    };
    const events: InferenceRelayEvent[] = [];
    const started = startInferenceRelay({
      upstream: `http://127.0.0.1:${server.port}`,
      routes: ANTHROPIC_INFERENCE_ROUTES,
      credentials: { "x-api-key": KEY },
      egress: { inference: () => operation() as never },
      observe: (event) => events.push(event),
    });
    relays.push(started);
    try {
      const stream = await openStream(started.socketPath);
      spent = true;
      next();
      expect(await stream.ended, "the client saw the stream break off").toBe("aborted");
      expect(events, "RELAY_NAMES_ITS_OWN_STOP").toEqual([
        { method: "POST", path: "/v1/messages", outcome: "forwarded", status: 200 },
        {
          method: "POST",
          path: "/v1/messages",
          outcome: "failed",
          status: 200,
          reason: "Inference egress limit exceeded",
          denialReason: "max_bytes_per_turn",
          refusal: expect.stringMatching(/^brain-refusal-[0-9a-f]{32}$/),
        },
      ]);
    } finally {
      void server.stop(true);
    }
  });

  // #5612 item 87: a stop for a lost recording is named with its cause too, not only one for the byte budget (the
  // matrix in `relay-failure-causes.test.ts` names each typed charge cause).
  test("a stream the relay ends because what it records was lost is named with that cause", async () => {
    let next!: () => void;
    const held = new Promise<void>((resolve) => (next = resolve));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        await req.text();
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode("event: message_start\n\n"));
              await held;
              controller.enqueue(new TextEncoder().encode("event: content_block_start\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    let lost = false;
    const operation = () => {
      const controller = new AbortController();
      let outcome: string | undefined;
      return {
        admit: async () => true,
        prepare: () => ({ ok: true }),
        charge: () => ({ ok: true }),
        failure: () => undefined,
        pendingRecording: () => (lost ? [Promise.reject(new Error("audit store gone"))] : []),
        dispatch(send: () => void) {
          send();
          return { ok: true };
        },
        signal: controller.signal,
        outcome: () => outcome,
        reason: () => (outcome === "denied" ? "egress_unavailable" : undefined),
        refusal: () => undefined,
        finish(value: string) {
          outcome ??= value;
        },
        mark() {},
        observeUsage() {},
      };
    };
    const events: InferenceRelayEvent[] = [];
    const started = startInferenceRelay({
      upstream: `http://127.0.0.1:${server.port}`,
      routes: ANTHROPIC_INFERENCE_ROUTES,
      credentials: { "x-api-key": KEY },
      egress: { inference: () => operation() as never },
      observe: (event) => events.push(event),
    });
    relays.push(started);
    try {
      const stream = await openStream(started.socketPath);
      lost = true;
      next();
      expect(await stream.ended, "the client saw the stream break off").toBe("aborted");
      expect(events, "RELAY_NAMES_ITS_RECORDING_STOP").toEqual([
        { method: "POST", path: "/v1/messages", outcome: "forwarded", status: 200 },
        {
          method: "POST",
          path: "/v1/messages",
          outcome: "failed",
          status: 200,
          reason: "Inference network admission refused",
          denialReason: "egress_unavailable",
          refusal: expect.stringMatching(/^brain-refusal-[0-9a-f]{32}$/),
        },
      ]);
    } finally {
      void server.stop(true);
    }
  });

  /** A relay whose refusals and sent requests feed one turn's evidence, as each backend's does. */
  function evidenceRelay() {
    const evidence = new InferenceRefusalEvidence();
    const started = startInferenceRelay({
      upstream: `http://127.0.0.1:${upstream.port}`,
      routes: ANTHROPIC_INFERENCE_ROUTES,
      credentials: { "x-api-key": KEY },
      observe: (event) => evidence.observe(event),
      forwarding: (sent) => evidence.forwarding(sent),
    });
    relays.push(started);
    return { relay: started, evidence };
  }
  /** One refusal's identity, read from the answer a worker's tool would print. */
  const refusalName = (answer: { body: string }) =>
    /brain-refusal-[0-9a-f]{32}/.exec(JSON.parse(answer.body).error.message)![0];
  /** A provider's error that repeats `name` in the relay's words, as the runtime would report it. */
  const repeated = (name: string) =>
    `Failed to authenticate. API Error: 401 Only inference requests are relayed (${name})`;
  /**
   * The digits of `name` with a middle one as a JSON escape (`\u00NN`) or a percent escape (`%NN`): escaping the first
   * would leave the whole run in the raw bytes whenever it is a decimal digit (`\u0036` ends with `6`).
   */
  const escapedMiddleDigit = (name: string, escape: (code: string) => string) => {
    const hex = name.slice(-32);
    return `${hex.slice(0, 16)}${escape(hex.charCodeAt(16).toString(16))}${hex.slice(17)}`;
  };
  const CARRIERS = {
    "its body as sent": (name: string) => ({
      path: "/v1/messages",
      headers: {},
      body: JSON.stringify({
        messages: [{ role: "user", content: `The tool printed: ${repeated(name)}` }],
      }),
    }),
    "its body in capitals": (name: string) => ({
      path: "/v1/messages",
      headers: {},
      body: JSON.stringify({ messages: [{ role: "user", content: name.toUpperCase() }] }),
    }),
    "its body behind a JSON escape": (name: string) => ({
      path: "/v1/messages",
      headers: {},
      body: `{"messages":[{"role":"user","content":"brain-refusal-${escapedMiddleDigit(name, (code) => `\\u00${code}`)}"}]}`,
    }),
    "a JSON key behind an escape": (name: string) => ({
      path: "/v1/messages",
      headers: {},
      body: `{"metadata":{"${escapedMiddleDigit(name, (code) => `\\u00${code}`)}":"Ithaca"}}`,
    }),
    "its query, percent-encoded": (name: string) => ({
      path: `/v1/messages?note=${escapedMiddleDigit(name, (code) => `%${code}`)}`,
      headers: {},
      body: "{}",
    }),
    "a header": (name: string) => ({
      path: "/v1/messages",
      headers: { "anthropic-beta": name },
      body: "{}",
    }),
  } as const;

  // #5612 F1 review F1: the relay's socket is in the worker, so a tool can obtain a refusal, and its output can carry
  // the refusal's identity into the next request the runtime sends the provider, whose error could repeat it. A
  // request that carries an identity upstream retires it, before it is sent: a failure that repeats it afterwards is
  // the provider's. The refusals it does not carry stay the failures' they explain.
  test.each(Object.keys(CARRIERS) as (keyof typeof CARRIERS)[])(
    "a refusal's identity a sent request carries in %s is retired; one it does not carry is kept",
    async (carrier) => {
      const { relay: r, evidence } = evidenceRelay();
      const carried = refusalName(await send(r.socketPath, "GET", "/v1/messages"));
      const kept = refusalName(await send(r.socketPath, "GET", "/v1/messages"));
      const sent = CARRIERS[carrier](carried);
      expect(
        (await send(r.socketPath, "POST", sent.path, sent.headers, sent.body)).status,
        "the request that carries it was forwarded",
      ).toBe(200);
      expect(seen.map((request) => request.body)).toEqual([sent.body]);
      expect(
        evidence.claim(repeated(carried)),
        `EXPOSED_IDENTITY_RETIRED ${carrier}`,
      ).toBeUndefined();
      expect(evidence.claim(repeated(kept)), `UNEXPOSED_IDENTITY_KEPT ${carrier}`).toEqual({
        reason: undefined,
        status: 405,
      });
    },
  );

  // The provider may decode a body the relay cannot read as JSON (compressed, say), so such a body could carry any
  // identity: it retires them all, and their failures keep the provider's class.
  test("a sent body that is not JSON retires every unspent identity", async () => {
    const { relay: r, evidence } = evidenceRelay();
    const first = refusalName(await send(r.socketPath, "GET", "/v1/messages"));
    const second = refusalName(await send(r.socketPath, "GET", "/v1/messages"));
    expect(
      (await send(r.socketPath, "POST", "/v1/messages", {}, "Odysseus, not JSON")).status,
    ).toBe(200);
    expect(
      [evidence.claim(repeated(first)), evidence.claim(repeated(second))],
      "EXPOSURE_UNREADABLE_BODY_RETIRES_ALL",
    ).toEqual([undefined, undefined]);
  });

  test("the relay hands its hook each request it sends, before sending it, without the server's credential", async () => {
    const handed: { head: string; body: string; upstreamSeen: number }[] = [];
    const r = startInferenceRelay({
      upstream: `http://127.0.0.1:${upstream.port}`,
      routes: ANTHROPIC_INFERENCE_ROUTES,
      credentials: { "x-api-key": KEY },
      forwarding: (sent) => {
        handed.push({
          head: sent.head,
          body: new TextDecoder().decode(sent.body),
          upstreamSeen: seen.length,
        });
        throw new Error("A hook that fails fails nothing.");
      },
    });
    relays.push(r);
    expect((await send(r.socketPath, "GET", "/v1/messages")).status).toBe(405);
    expect(
      (
        await send(
          r.socketPath,
          "POST",
          "/v1/messages?beta=true",
          { "anthropic-version": "2023-06-01", "x-api-key": "sk-odysseus-worker-placeholder" },
          '{"model":"claude-fixture"}',
        )
      ).status,
      "FORWARDING_HOOK_FAILURE_FAILS_NOTHING",
    ).toBe(200);
    expect(handed, "FORWARDING_HOOK_SEES_WHAT_IS_SENT").toEqual([
      {
        head: expect.stringMatching(/^POST \/v1\/messages\?beta=true\n/),
        body: '{"model":"claude-fixture"}',
        upstreamSeen: 0,
      },
    ]);
    expect(handed[0]!.head, "FORWARDING_HOOK_SEES_WORKER_HEADERS").toContain(
      "anthropic-version: 2023-06-01",
    );
    expect(handed[0]!.head, "FORWARDING_HOOK_SEES_NO_CREDENTIAL").not.toContain(KEY);
    expect(handed[0]!.head, "FORWARDING_HOOK_SEES_NO_WORKER_CREDENTIAL").not.toContain(
      "sk-odysseus-worker-placeholder",
    );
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

  // #5612 F1 review F2: a provider's error answer keeps a failure that names no refusal ambiguous for the turn, as part
  // E1 kept it: a later answer, a 2xx included, may be another request's, so it retires nothing. Only a failure that
  // names no refusal spends the ambiguity; a failure that names its refusal is bound whatever was forwarded.
  test("a provider error keeps an unnamed failure ambiguous past a later 2xx answer, until such a failure spends it", () => {
    const evidence = new InferenceRefusalEvidence();
    // A: forwarded, its provider answered 401, and its failure is not reported yet.
    evidence.observe(forwarded(401));
    // B: another request, answered 2xx.
    evidence.observe(forwarded(200));
    // C: refused.
    evidence.observe(refused(identity(1), "training_unconfirmed"));
    expect(
      evidence.claim(text()),
      "EVIDENCE_PROVIDER_ERROR_OUTLASTS_A_LATER_ANSWER",
    ).toBeUndefined();
    expect(
      evidence.claim(text(identity(1))),
      "EVIDENCE_NAMED_REFUSAL_PAST_A_PROVIDER_ERROR",
    ).toEqual({ reason: "training_unconfirmed", status: 403 });
    // A's failure spent the ambiguity: a refusal after it explains the next failure that names none.
    evidence.observe(refused(undefined, "training_declined"));
    expect(evidence.claim(text()), "EVIDENCE_AMBIGUITY_SPENT_BY_AN_UNNAMED_FAILURE").toEqual({
      reason: "training_declined",
      status: 403,
    });
    // A refusal retires no ambiguity either.
    evidence.observe(forwarded(529));
    evidence.observe(refused(undefined, "relay_busy", 503));
    evidence.observe(refused(undefined, "relay_busy", 503));
    expect(evidence.claim(text()), "EVIDENCE_REFUSAL_DOES_NOT_RETIRE").toBeUndefined();
  });

  test("a failure that names its refusal leaves a provider error's ambiguity to the failure that names none", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(forwarded(401));
    evidence.observe(refused(identity(1), "training_unconfirmed"));
    expect(evidence.claim(text(identity(1)))).toEqual({
      reason: "training_unconfirmed",
      status: 403,
    });
    evidence.observe(refused(undefined, "training_declined"));
    expect(evidence.claim(text()), "EVIDENCE_NAMED_CLAIM_LEAVES_AMBIGUITY").toBeUndefined();
    evidence.observe(refused(undefined, "training_declined"));
    expect(evidence.claim(text()), "EVIDENCE_AMBIGUITY_SPENT_ONCE").toEqual({
      reason: "training_declined",
      status: 403,
    });
  });

  test("a stream that failed after its headers keeps an unnamed failure ambiguous past a later 2xx answer", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(forwarded(200));
    evidence.observe(failed);
    evidence.observe(forwarded(200));
    evidence.observe(refused(undefined, "training_unconfirmed"));
    expect(
      evidence.claim(text()),
      "EVIDENCE_FAILED_STREAM_OUTLASTS_A_LATER_ANSWER",
    ).toBeUndefined();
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

  // #5612 F1 review F1: what a request carries in its head, read as the provider may read it.
  test("a sent request's head carries an identity percent-encoded or in capitals", () => {
    const encoded = identity(0xa1).slice(-32);
    for (const head of [
      `POST /v1/messages?note=${encoded.slice(0, 16)}%${encoded.charCodeAt(16).toString(16)}${encoded.slice(17)}`,
      `POST /v1/messages\nanthropic-beta: ${identity(0xa1).toUpperCase()}`,
      // Decoding would read `%00` as one character: the digits are carried as sent all the same.
      `POST /v1/messages?note=%${encoded.toUpperCase()}`,
    ]) {
      const evidence = new InferenceRefusalEvidence();
      evidence.observe(refused(identity(0xa1), "training_unconfirmed"));
      evidence.forwarding({ head, body: new TextEncoder().encode("{}") });
      expect(evidence.claim(text(identity(0xa1))), `EVIDENCE_HEAD_CARRIES ${head}`).toBeUndefined();
    }
  });

  test("a sent body carries an identity whose digits a JSON number holds, which parsing rounds", () => {
    const decimal = "brain-refusal-12345678901234567890123456789012";
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(refused(decimal, "training_unconfirmed"));
    evidence.forwarding({
      head: "POST /v1/messages",
      body: new TextEncoder().encode(`{"seed":${decimal.slice(-32)}}`),
    });
    expect(evidence.claim(text(decimal)), "EVIDENCE_BODY_NUMBER_CARRIES").toBeUndefined();
  });

  test("it holds a bounded number of unspent refusals, forgetting the oldest", () => {
    const evidence = new InferenceRefusalEvidence();
    for (let n = 1; n <= 257; n++) evidence.observe(refused(identity(n), "relay_busy", 503));
    expect(evidence.claim(text(identity(1))), "EVIDENCE_OLDEST_FORGOTTEN").toBeUndefined();
    expect(evidence.claim(text(identity(2))), "EVIDENCE_NEWER_KEPT").toEqual({
      reason: "relay_busy",
      status: 503,
    });
    // #5612 item 79: forgotten by order too, so an unnamed failure names only the refusals still held.
    const ordered = new InferenceRefusalEvidence();
    ordered.observe(refused(identity(1), "training_unconfirmed"));
    for (let n = 2; n <= 257; n++) ordered.observe(refused(identity(n), "relay_busy", 503));
    expect(ordered.claim(text()), "EVIDENCE_OLDEST_FORGOTTEN_BY_ORDER").toEqual({
      reason: "relay_busy",
      status: 503,
    });
  });

  // #5612 item 78: the installed Claude runtime rewords a relay refusal where a host's managed `apiKeyHelper` failed,
  // but reports the answer's `request-id`, the refusal's identity, as the failure's request identifier.
  test("a failure the runtime reports with a refusal's identity as its request identifier is that refusal's, once", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(refused(identity(1), "training_unconfirmed"));
    evidence.observe(forwarded(500));
    const reworded = "The runtime reworded this failure.";
    expect(evidence.claim(reworded, identity(1)), "EVIDENCE_REQUEST_ID_NAMES_ITS_REFUSAL").toEqual({
      reason: "training_unconfirmed",
      status: 403,
    });
    expect(evidence.claim(reworded, identity(1)), "EVIDENCE_REQUEST_ID_SPENT").toBeUndefined();
    evidence.observe(refused(identity(2), "training_unconfirmed"));
    evidence.observe(refused(identity(3), "training_unconfirmed"));
    expect(
      evidence.claim(text(identity(2)), identity(3)),
      "EVIDENCE_TEXT_AND_REQUEST_ID_NAMING_TWO",
    ).toBeUndefined();
    expect(
      evidence.claim(text(identity(2)), identity(2)),
      "EVIDENCE_TEXT_AND_REQUEST_ID_AGREE",
    ).toEqual({ reason: "training_unconfirmed", status: 403 });
  });
});

// #5612 item 77: a stream the relay ended itself reaches its runtime only as a broken connection, so it binds only a
// failure the runtime reports as one, by order; a stream that failed upstream is the provider's.
describe("InferenceRefusalEvidence and the relay's own stops", () => {
  const identity = (n: number) => `brain-refusal-${n.toString(16).padStart(32, "0")}`;
  const forwarded = (status: number): InferenceRelayEvent => ({
    method: "POST",
    path: "/v1/messages",
    outcome: "forwarded",
    status,
  });
  const stopped = (refusal: string, denialReason = "max_bytes_per_turn"): InferenceRelayEvent => ({
    method: "POST",
    path: "/v1/messages",
    outcome: "failed",
    status: 200,
    reason: "Inference egress limit exceeded",
    denialReason,
    refusal,
  });
  const brokeUpstream: InferenceRelayEvent = {
    method: "POST",
    path: "/v1/messages",
    outcome: "failed",
    status: 200,
    reason: "Inference response interrupted",
  };
  const refusedUnnamed: InferenceRelayEvent = {
    method: "POST",
    path: "/v1/messages",
    outcome: "refused",
    status: 403,
    reason: "Inference request refused",
    denialReason: "training_unconfirmed",
  };
  const words = "Failed to authenticate. API Error: 403 Inference request refused";

  test("a lost connection after the relay's stop is that stop's, once", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(forwarded(200));
    evidence.observe(stopped(identity(1)));
    expect(evidence.claimStop(), "EVIDENCE_STOP_BINDS_A_LOST_CONNECTION").toEqual({
      reason: "max_bytes_per_turn",
      status: undefined,
    });
    expect(evidence.claimStop(), "EVIDENCE_STOP_SPENT").toBeUndefined();
  });

  test("a stop is no refusal in the relay's words, by name or by order, and no provider failure", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(forwarded(200));
    evidence.observe(stopped(identity(1)));
    expect(evidence.claim(`${words} (${identity(1)})`), "EVIDENCE_STOP_NOT_NAMED").toBeUndefined();
    evidence.observe(forwarded(200));
    evidence.observe(stopped(identity(2)));
    evidence.observe(refusedUnnamed);
    // The stop does not make the refusal's failure ambiguous, and is not that failure's.
    expect(evidence.claim(words), "EVIDENCE_STOP_NOT_A_PROVIDER_FAILURE").toEqual({
      reason: "training_unconfirmed",
      status: 403,
    });
  });

  test("a stream that failed upstream binds no lost connection, and makes a stop's ambiguous", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(forwarded(200));
    evidence.observe(brokeUpstream);
    expect(evidence.claimStop(), "EVIDENCE_UPSTREAM_FAILURE_BINDS_NO_STOP").toBeUndefined();
    evidence.observe(forwarded(200));
    evidence.observe(brokeUpstream);
    evidence.observe(forwarded(200));
    evidence.observe(stopped(identity(1)));
    expect(
      evidence.claimStop(),
      "EVIDENCE_STOP_AMBIGUOUS_AFTER_AN_UPSTREAM_FAILURE",
    ).toBeUndefined();
  });

  test("a stop before a later forwarded request explains nothing, as a refusal before one does not", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(forwarded(200));
    evidence.observe(stopped(identity(1)));
    evidence.observe(forwarded(200));
    expect(evidence.claimStop(), "EVIDENCE_STOP_BEFORE_A_RETRY_FORGOTTEN").toBeUndefined();
    evidence.observe(stopped(identity(2), "egress_unavailable"));
    expect(evidence.claimStop(), "EVIDENCE_STOP_OF_THE_RETRY").toEqual({
      reason: "egress_unavailable",
      status: undefined,
    });
  });

  // #5612 item 87: an upstream failure's ambiguity, once a lost connection spends it, leaves the next stop to bind.
  test("a stop after an upstream failure's ambiguity was spent binds the next lost connection", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(forwarded(200));
    evidence.observe(brokeUpstream);
    expect(evidence.claimStop(), "EVIDENCE_UPSTREAM_FAILURE_SPENDS_ITS_AMBIGUITY").toBeUndefined();
    evidence.observe(forwarded(200));
    evidence.observe(stopped(identity(1), "safety_changed"));
    expect(evidence.claimStop(), "EVIDENCE_STOP_BINDS_ONCE_THE_AMBIGUITY_IS_SPENT").toEqual({
      reason: "safety_changed",
      status: undefined,
    });
    expect(evidence.claimStop(), "EVIDENCE_STOP_NOT_SPENT_TWICE").toBeUndefined();
  });
});

// #5612 item 86: the runtime gives no failure an identity of its attempt (`relay-refusal-identity.test.ts`), so while two
// forwarded requests' answers stream at once, either one's failure may be reported for the other. A failure of a request
// that overlapped another binds nothing, and keeps the next failure that names nothing ambiguous until a failure that
// names nothing spends it, one each: an unrelated failure does not clear the ambiguity another's still-pending report
// relies on.
describe("InferenceRefusalEvidence across overlapping requests", () => {
  const identity = (n: number) => `brain-refusal-${n.toString(16).padStart(32, "0")}`;
  const forwarded = (status: number, overlapped = false): InferenceRelayEvent => ({
    method: "POST",
    path: "/v1/messages",
    outcome: "forwarded",
    status,
    ...(overlapped ? { overlapped: true } : {}),
  });
  const stopped = (
    refusal: string,
    overlapped = false,
    denialReason = "max_bytes_per_turn",
  ): InferenceRelayEvent => ({
    method: "POST",
    path: "/v1/messages",
    outcome: "failed",
    status: 200,
    reason: "Inference egress limit exceeded",
    denialReason,
    refusal,
    ...(overlapped ? { overlapped: true } : {}),
  });
  const brokeUpstream = (overlapped = false): InferenceRelayEvent => ({
    method: "POST",
    path: "/v1/messages",
    outcome: "failed",
    status: 200,
    reason: "Inference response interrupted",
    ...(overlapped ? { overlapped: true } : {}),
  });
  const refusedUnnamed: InferenceRelayEvent = {
    method: "POST",
    path: "/v1/messages",
    outcome: "refused",
    status: 403,
    reason: "Inference request refused",
    denialReason: "training_unconfirmed",
  };
  const words = "Failed to authenticate. API Error: 403 Inference request refused";

  test("a stop of a request that streamed beside another binds no lost connection", () => {
    const evidence = new InferenceRefusalEvidence();
    // A streams; B is forwarded beside it; A is stopped, then B.
    evidence.observe(forwarded(200));
    evidence.observe(forwarded(200, true));
    evidence.observe(stopped(identity(1), true));
    evidence.observe(stopped(identity(2), true, "safety_changed"));
    expect(evidence.claimStop(), "EVIDENCE_OVERLAPPED_STOP_BINDS_NOTHING").toBeUndefined();
    expect(evidence.claimStop(), "EVIDENCE_OTHER_OVERLAPPED_STOP_BINDS_NOTHING").toBeUndefined();
    // Both reports spent what the overlap left: a stop of a request that streamed alone binds again.
    evidence.observe(forwarded(200));
    evidence.observe(stopped(identity(3)));
    expect(evidence.claimStop(), "EVIDENCE_STOP_BINDS_AFTER_THE_OVERLAP_IS_SPENT").toEqual({
      reason: "max_bytes_per_turn",
      status: undefined,
    });
  });

  test("an unrelated failure does not clear the ambiguity an overlapped upstream failure's later report relies on", () => {
    const evidence = new InferenceRefusalEvidence();
    // A and B stream at once, and both break upstream; B's failure is reported first.
    evidence.observe(forwarded(200));
    evidence.observe(forwarded(200, true));
    evidence.observe(brokeUpstream(true));
    evidence.observe(brokeUpstream(true));
    expect(
      evidence.claimStop(),
      "EVIDENCE_OVERLAPPED_UPSTREAM_FAILURE_BINDS_NOTHING",
    ).toBeUndefined();
    // C streams alone and the relay stops it before A's report arrives: A's lost connection is not C's stop.
    evidence.observe(forwarded(200));
    evidence.observe(stopped(identity(1)));
    expect(evidence.claimStop(), "EVIDENCE_PENDING_FAILURE_KEEPS_ITS_AMBIGUITY").toBeUndefined();
    // Each report spent one: the next stop of a request that streamed alone binds.
    evidence.observe(forwarded(200));
    evidence.observe(stopped(identity(2), false, "safety_changed"));
    expect(evidence.claimStop(), "EVIDENCE_OVERLAP_AMBIGUITY_RECOVERS").toEqual({
      reason: "safety_changed",
      status: undefined,
    });
  });

  test("provider error answers that streamed beside another keep failures in the relay's words ambiguous, one each", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(forwarded(200));
    evidence.observe(forwarded(529, true));
    evidence.observe(forwarded(529, true));
    evidence.observe(refusedUnnamed);
    expect(evidence.claim(words), "EVIDENCE_OVERLAPPED_PROVIDER_ERROR_AMBIGUOUS").toBeUndefined();
    evidence.observe(refusedUnnamed);
    expect(evidence.claim(words), "EVIDENCE_EACH_OVERLAPPED_PROVIDER_ERROR_COUNTS").toBeUndefined();
    evidence.observe(refusedUnnamed);
    expect(evidence.claim(words), "EVIDENCE_OVERLAPPED_PROVIDER_ERRORS_SPENT").toEqual({
      reason: "training_unconfirmed",
      status: 403,
    });
  });

  test("a refusal named by its identity binds whatever streamed beside it, and spends no overlap", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(forwarded(200));
    evidence.observe(forwarded(200, true));
    evidence.observe(stopped(identity(1), true));
    evidence.observe({ ...refusedUnnamed, refusal: identity(2) });
    expect(evidence.claim(`${words} (${identity(2)})`), "EVIDENCE_NAMED_PAST_AN_OVERLAP").toEqual({
      reason: "training_unconfirmed",
      status: 403,
    });
    evidence.observe(forwarded(200));
    evidence.observe(stopped(identity(3)));
    expect(evidence.claimStop(), "EVIDENCE_NAMED_CLAIM_LEAVES_THE_OVERLAP").toBeUndefined();
  });

  // Requests that never streamed at once are bound as before (`EVIDENCE_STOP_OF_THE_RETRY`).
  test("a runtime's retries, one after another, leave the last attempt's stop to bind", () => {
    const evidence = new InferenceRefusalEvidence();
    evidence.observe(forwarded(200));
    evidence.observe(stopped(identity(1)));
    evidence.observe(forwarded(200));
    evidence.observe(stopped(identity(2), false, "safety_changed"));
    expect(evidence.claimStop(), "EVIDENCE_SEQUENTIAL_RETRY_BINDS_THE_LAST_STOP").toEqual({
      reason: "safety_changed",
      status: undefined,
    });
  });
});

afterAll(() => {
  void upstream.stop(true);
});
