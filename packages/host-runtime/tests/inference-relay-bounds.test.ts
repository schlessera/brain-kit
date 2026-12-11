/**
 * The inference relay's host-memory and secrecy bounds, at parity with the
 * provider relay (#5250): concurrent requests, aggregate held request bytes,
 * the upload deadline, credential scrubbing, an unawaited dispatch, a
 * dispatch refusal's bounded wait for its record and a startup failure.
 * Real relay sockets in front of loopback fixtures.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { request } from "node:http";
import {
  ANTHROPIC_INFERENCE_ROUTES,
  INFERENCE_REQUEST_UPLOAD_MS,
  MAX_INFERENCE_BUFFERED_BYTES,
  MAX_INFERENCE_CONCURRENT_REQUESTS,
  recordingSettled,
  startInferenceRelay,
  type InferenceRelay,
  type InferenceRelayEvent,
} from "../src/server/inference-relay";
import { startProviderRelay } from "../src/server/provider-relay";
import { refusalRecordClock } from "../../../tests/helpers/refusal-record-clock";
import { until } from "../../../tests/helpers/until";

const KEY = "sk-odysseus-server-held-0123456789";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function upstreamServer(fetch: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch });
  cleanups.push(() => {
    void server.stop(true);
  });
  return server;
}
function relayTo(
  origin: string,
  extra: Partial<Parameters<typeof startInferenceRelay>[0]> = {},
): InferenceRelay {
  const relay = startInferenceRelay({
    upstream: origin,
    routes: ANTHROPIC_INFERENCE_ROUTES,
    credentials: { "x-api-key": KEY },
    ...extra,
  });
  cleanups.push(() => relay.stop());
  return relay;
}
type Answer = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
};
/** Whether `pending` has settled yet, read synchronously. */
function settles(pending: Promise<unknown>): () => boolean {
  let settled = false;
  void pending.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return () => settled;
}
function send(
  socketPath: string,
  body: string | Buffer = "{}",
  headers: Record<string, string | number> = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method: "POST",
        path: "/v1/messages",
        headers: { "content-length": Buffer.byteLength(body), ...headers },
      },
      (res) => {
        let text = "";
        res
          .setEncoding("utf8")
          .on("data", (chunk) => {
            text += chunk;
          })
          .on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }))
          .on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

test("more concurrent inference requests than the cap are refused as busy, and a finished stream frees its place", async () => {
  let open = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const upstream = upstreamServer(() => {
    open++;
    return new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode("event: message_start\ndata: {}\n\n"));
          await gate;
          controller.enqueue(new TextEncoder().encode("event: message_stop\ndata: {}\n\n"));
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const events: InferenceRelayEvent[] = [];
  const relay = relayTo(upstream.url.origin, { observe: (event) => events.push(event) });
  try {
    const inflight = Array.from({ length: MAX_INFERENCE_CONCURRENT_REQUESTS }, () =>
      send(relay.socketPath),
    );
    await until(
      () => open === MAX_INFERENCE_CONCURRENT_REQUESTS,
      () => `${open} streams open`,
    );
    const pending = send(relay.socketPath),
      settled = settles(pending);
    await until(
      () => settled() || open > MAX_INFERENCE_CONCURRENT_REQUESTS,
      "the over-cap request to settle or reach upstream",
    );
    expect(open, "INFERENCE_RELAY_CAPS_CONCURRENT_REQUESTS").toBe(
      MAX_INFERENCE_CONCURRENT_REQUESTS,
    );
    const busy = await pending;
    expect(busy.status).toBe(503);
    expect(JSON.parse(busy.body).error).toEqual({
      type: "brain_inference_refused",
      message: `Inference relay busy (${events.find((event) => event.outcome === "refused")?.refusal})`,
    });
    // Forwarded events of the streams already open may land after it under load.
    expect(events.filter((event) => event.outcome === "refused")).toMatchObject([
      { status: 503, denialReason: "relay_busy" },
    ]);
    // #5612 item 79: a second request over the cap is refused under a name of its own.
    const again = await send(relay.socketPath);
    expect(again.status).toBe(503);
    const named = events
      .filter((event) => event.outcome === "refused")
      .map((event) => event.refusal);
    expect(new Set(named).size, "BUSY_REFUSALS_NAMED_APART").toBe(2);
    expect(JSON.parse(again.body).error.message).toBe(`Inference relay busy (${named[1]})`);
    release();
    for (const answer of await Promise.all(inflight)) expect(answer.status).toBe(200);
    expect((await send(relay.socketPath)).status, "FINISHED_STREAMS_FREE_THEIR_PLACES").toBe(200);
  } finally {
    release();
  }
});

test("request bytes held across requests are capped in aggregate before anything is forwarded", async () => {
  let forwarded = 0,
    resolved = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const upstream = upstreamServer(async (request) => {
    await request.arrayBuffer();
    forwarded++;
    return Response.json({ ok: true });
  });
  // Credentials resolve after the whole body is held, so each request keeps its bytes until the gate opens.
  const relay = relayTo(upstream.url.origin, {
    credentials: async () => {
      resolved++;
      await gate;
      return { "x-api-key": KEY };
    },
  });
  const body = Buffer.alloc(MAX_INFERENCE_BUFFERED_BYTES / 2 - 1024 * 1024, 0x61);
  try {
    const held = [send(relay.socketPath, body), send(relay.socketPath, body)];
    await until(() => resolved === 2, "two bodies held", 30_000);
    const pending = send(relay.socketPath, body),
      settled = settles(pending);
    await until(
      () => settled() || resolved > 2,
      "the over-cap body to settle or resolve credentials",
      30_000,
    );
    expect(resolved, "INFERENCE_RELAY_CAPS_AGGREGATE_HELD_BYTES").toBe(2);
    expect((await pending).status).toBe(503);
    release();
    for (const answer of await Promise.all(held)) expect(answer.status).toBe(200);
    expect(forwarded).toBe(2);
    expect(
      (await send(relay.socketPath, body)).status,
      "FORWARDED_BODIES_RELEASE_THEIR_BYTES",
    ).toBe(200);
  } finally {
    release();
  }
}, 60_000);

test("a request body that does not arrive before the upload deadline is refused with 408", async () => {
  const upstream = upstreamServer(() => Response.json({ ok: true }));
  const deadline = new AbortController(),
    timeout = AbortSignal.timeout.bind(AbortSignal);
  const spy = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    ms === INFERENCE_REQUEST_UPLOAD_MS ? deadline.signal : timeout(ms),
  );
  cleanups.push(() => spy.mockRestore());
  const events: InferenceRelayEvent[] = [];
  const relay = relayTo(upstream.url.origin, { observe: (event) => events.push(event) });
  const answer = new Promise<Answer>((resolve, reject) => {
    const req = request(
      {
        socketPath: relay.socketPath,
        method: "POST",
        path: "/v1/messages",
        headers: { "content-length": 1024 },
      },
      (res) => {
        let text = "";
        res
          .setEncoding("utf8")
          .on("data", (chunk) => {
            text += chunk;
          })
          .on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
      },
    );
    req.on("error", reject);
    req.write('{"model":');
  });
  await until(
    () => spy.mock.calls.some(([ms]) => ms === INFERENCE_REQUEST_UPLOAD_MS),
    "the upload deadline to start",
  );
  deadline.abort();
  const late = await answer;
  expect(late.status, "INFERENCE_UPLOAD_DEADLINE_REFUSES").toBe(408);
  expect(JSON.parse(late.body).error.message).toBe(
    `Inference request body did not arrive in time (${events.at(-1)?.refusal})`,
  );
  expect(events.at(-1)).toMatchObject({
    outcome: "refused",
    status: 408,
    denialReason: "upload_timeout",
  });
});

for (const credential of [{ "x-api-key": KEY }, { authorization: `Bearer ${KEY}` }] as Record<
  string,
  string
>[])
  test(`a credential an upstream echoes never reaches the worker (${Object.keys(credential)[0]})`, async () => {
    const echoed = `{"error":{"message":"invalid key ${KEY}"}}`;
    const upstream = upstreamServer(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const bytes = new TextEncoder().encode(echoed),
                split = echoed.indexOf(KEY) + 7;
              controller.enqueue(bytes.subarray(0, split));
              controller.enqueue(bytes.subarray(split));
              controller.close();
            },
          }),
          {
            status: 401,
            headers: {
              "content-type": "application/json",
              "x-debug-key": KEY,
              "request-id": "req_ithaca",
            },
          },
        ),
    );
    const relay = relayTo(upstream.url.origin, { credentials: credential });
    const answer = await send(relay.socketPath);
    expect(answer.status).toBe(401);
    expect(answer.body, "INFERENCE_BODY_SCRUBS_A_SPLIT_CREDENTIAL").toBe(
      '{"error":{"message":"invalid key [redacted]"}}',
    );
    expect(
      answer.headers["x-debug-key"],
      "INFERENCE_HEADER_CARRYING_A_CREDENTIAL_IS_DROPPED",
    ).toBeUndefined();
    expect(answer.headers["request-id"]).toBe("req_ithaca");
  });

test("a server-held header the caller proves public is kept in the answer, and is a secret by default (#5284)", async () => {
  const echoed = `{"input":{"overwrite":true}} ${KEY}`;
  const upstream = upstreamServer(
    () => new Response(echoed, { headers: { "x-echo-stream": "true" } }),
  );
  const credentials = { "x-api-key": KEY, "x-stream": "true" };
  const kept = await send(
    relayTo(upstream.url.origin, { credentials, publicHeader: (name) => name === "x-stream" })
      .socketPath,
  );
  expect(kept.body, "INFERENCE_RELAY_KEEPS_A_PUBLIC_HEADER_VALUE").toBe(
    '{"input":{"overwrite":true}} [redacted]',
  );
  expect(kept.headers["x-echo-stream"]).toBe("true");
  const scrubbed = await send(relayTo(upstream.url.origin, { credentials }).socketPath);
  expect(scrubbed.body, "INFERENCE_RELAY_SCRUBS_EVERY_HEADER_BY_DEFAULT").toBe(
    '{"input":{"overwrite":[redacted]}} [redacted]',
  );
  expect(scrubbed.headers["x-echo-stream"]).toBeUndefined();
});

test("a scrubbed stream still delivers each event as it arrives", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const upstream = upstreamServer(
    () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("event: message_start\ndata: {}\n\n"));
            await gate;
            controller.enqueue(new TextEncoder().encode("event: message_stop\ndata: {}\n\n"));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const relay = relayTo(upstream.url.origin);
  try {
    let first = "";
    const req = request(
      {
        socketPath: relay.socketPath,
        method: "POST",
        path: "/v1/messages",
        headers: { "content-length": 2 },
      },
      (res) => {
        res.setEncoding("utf8").on("data", (chunk) => {
          first += chunk;
        });
      },
    );
    req.on("error", () => {});
    req.end("{}");
    const whole = "event: message_start\ndata: {}\n\n";
    // The second event waits on the gate, so the first must arrive whole on its own.
    await until(() => first === whole, "the first event").catch(() => {});
    expect(first, "SCRUBBER_HOLDS_NO_EVENT_TAIL").toBe(whole);
  } finally {
    release();
  }
});

test("a refusal at the dispatch boundary is answered only once what it recorded settles (#5612 item 22)", async () => {
  const upstream = upstreamServer(() => Response.json({ usage: { input_tokens: 1 } }));
  const controller = new AbortController();
  let outcome: string | undefined, commit!: () => void;
  // The refusal's own record, as the turn's dispatch check hands it over: committed only when the test says so.
  const line = new Promise<void>((resolve) => {
    commit = resolve;
  });
  const operation: Record<string, unknown> = {
    async admit() {
      return true;
    },
    prepare() {
      return { ok: true };
    },
    charge() {
      return { ok: true };
    },
    failure() {
      return undefined;
    },
    dispatch() {
      operation.pendingRecording = function* () {
        yield line;
      };
      outcome ??= "denied";
      // As the host's own refusal does: finishing the operation aborts its signal (#5612 review F1).
      controller.abort();
      return { ok: false, reason: "policy_denied" };
    },
    signal: controller.signal,
    outcome() {
      return outcome as never;
    },
    reason() {
      return outcome === "denied" ? "training_unconfirmed" : undefined;
    },
    refusal() {
      return undefined;
    },
    finish(value: string) {
      outcome ??= value;
    },
    mark() {},
    observeUsage() {},
  };
  const relay = relayTo(upstream.url.origin, {
    egress: { inference: () => operation as never },
  });
  const answer = send(relay.socketPath);
  const answered = settles(answer);
  await until(() => outcome === "denied");
  await Bun.sleep(50);
  expect(answered(), "DISPATCH_REFUSAL_WAITS_FOR_ITS_RECORD").toBe(false);
  commit();
  expect((await answer).status, "DISPATCH_REFUSAL_ANSWERED_AFTER_RECORD").toBe(403);
});

test("a dispatch refusal whose record fails is still answered as refused (#5612 item 22)", async () => {
  const upstream = upstreamServer(() => Response.json({ usage: { input_tokens: 1 } }));
  const controller = new AbortController();
  let outcome: string | undefined;
  const operation: Record<string, unknown> = {
    async admit() {
      return true;
    },
    prepare() {
      return { ok: true };
    },
    charge() {
      return { ok: true };
    },
    failure() {
      return undefined;
    },
    dispatch() {
      operation.pendingRecording = function* () {
        yield Promise.reject(new Error("the loom ledger is full"));
      };
      outcome ??= "denied";
      return { ok: false, reason: "policy_denied" };
    },
    signal: controller.signal,
    outcome() {
      return outcome as never;
    },
    reason() {
      return outcome === "denied" ? "training_unconfirmed" : undefined;
    },
    refusal() {
      return undefined;
    },
    finish(value: string) {
      outcome ??= value;
    },
    mark() {},
    observeUsage() {},
  };
  const relay = relayTo(upstream.url.origin, {
    egress: { inference: () => operation as never },
  });
  expect(
    (await send(relay.socketPath)).status,
    "DISPATCH_REFUSAL_RECORD_FAILURE_STILL_REFUSED",
  ).toBe(403);
});

/**
 * Operations the host refuses at the dispatch boundary, as a turn's retained-history check does: each refusal aborts
 * its operation's signal, as finishing it does, and hands over `line(n)`, the n-th refusal's record (from 1).
 */
function refusingAtDispatch(line: (n: number) => Promise<void>) {
  let dispatched = 0;
  return {
    dispatched: () => dispatched,
    inference: () => {
      const controller = new AbortController();
      let outcome: string | undefined;
      const operation: Record<string, unknown> = {
        async admit() {
          return true;
        },
        prepare() {
          return { ok: true };
        },
        charge() {
          return { ok: true };
        },
        failure() {
          return undefined;
        },
        dispatch() {
          const record = line(++dispatched);
          operation.pendingRecording = function* () {
            yield record;
          };
          outcome ??= "denied";
          controller.abort();
          return { ok: false, reason: "policy_denied" };
        },
        signal: controller.signal,
        outcome() {
          return outcome as never;
        },
        reason() {
          return outcome === "denied" ? "training_unconfirmed" : undefined;
        },
        refusal() {
          return undefined;
        },
        finish(value: string) {
          outcome ??= value;
        },
        mark() {},
        observeUsage() {},
      };
      return operation as never;
    },
  };
}
/** `send`, with a way to drop the connection before its answer comes. */
function open(socketPath: string): { answer: Promise<Answer>; cancel(): void } {
  let req!: ReturnType<typeof request>;
  const answer = new Promise<Answer>((resolve, reject) => {
    req = request(
      { socketPath, method: "POST", path: "/v1/messages", headers: { "content-length": 2 } },
      (res) => {
        let text = "";
        res
          .setEncoding("utf8")
          .on("data", (chunk) => {
            text += chunk;
          })
          .on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }))
          .on("error", reject);
      },
    );
    req.on("error", reject);
    req.end("{}");
  });
  answer.catch(() => {});
  return { answer, cancel: () => req.destroy() };
}
/** Whether `condition` comes to hold within the wait's watchdog, as a value a labelled assertion checks. */
async function within(condition: () => boolean): Promise<boolean> {
  try {
    await until(condition, "the condition");
    return true;
  } catch {
    return false;
  }
}

test("a dispatch refusal whose record never settles is answered at the wait's bound, says so, and frees its place (#5612 review F1)", async () => {
  const upstream = upstreamServer(() => Response.json({ usage: { input_tokens: 1 } }));
  // Each wait's own bound, on controlled time: the product promises 30 seconds.
  const clock = refusalRecordClock(30_000);
  cleanups.push(() => clock.restore());
  // Every place's refusal hands over a record that never settles; the request after them, one already made.
  const full = MAX_INFERENCE_CONCURRENT_REQUESTS;
  const refusing = refusingAtDispatch((n) =>
    n <= full ? new Promise<void>(() => {}) : Promise.resolve(),
  );
  const events: InferenceRelayEvent[] = [];
  const relay = relayTo(upstream.url.origin, {
    egress: { inference: refusing.inference },
    observe: (event) => events.push(event),
  });
  const body = JSON.stringify({ messages: [{ role: "user", content: "Penelope's loom" }] });
  const stalled = Array.from({ length: full }, () => send(relay.socketPath, body));
  const answered = stalled.map(settles);
  await until(() => refusing.dispatched() === full, "every refusal waiting for its record");
  // Each waiting refusal holds its place until its wait ends.
  expect((await send(relay.socketPath)).status, "STALLED_REFUSALS_HOLD_THEIR_PLACES").toBe(503);
  expect(
    answered.some((done) => done()),
    "STALLED_REFUSAL_WAITS_UNTIL_ITS_BOUND",
  ).toBe(false);
  expect(clock.live, "STALLED_REFUSAL_WAIT_IS_BOUNDED").toBe(full);
  clock.advance(29_999);
  await Bun.sleep(20);
  expect(
    answered.some((done) => done()),
    "STALLED_REFUSAL_STILL_WAITS_JUST_BEFORE_ITS_BOUND",
  ).toBe(false);
  clock.advance(1);
  expect(
    await within(() => answered.every((done) => done())),
    "STALLED_REFUSAL_ANSWERED_AT_ITS_BOUND",
  ).toBe(true);
  expect(
    (await Promise.all(stalled)).map((answer) => answer.status),
    "STALLED_REFUSAL_STAYS_REFUSED",
  ).toEqual(Array.from({ length: full }, () => 403));
  const unsettled = events.filter((event) => event.recording === "unsettled");
  expect(unsettled, "STALLED_REFUSAL_REPORTED_UNSETTLED").toHaveLength(full);
  expect(unsettled[0], "STALLED_REFUSAL_REPORT_NAMES_THE_REQUEST").toEqual({
    method: "POST",
    path: "/v1/messages",
    outcome: "refused",
    status: 403,
    reason: "Inference network admission refused",
    denialReason: "training_unconfirmed",
    recording: "unsettled",
    refusal: expect.stringMatching(/^brain-refusal-[0-9a-f]{32}$/),
  });
  expect(JSON.stringify(events), "STALLED_REFUSAL_REPORT_HOLDS_NO_CONTENT").not.toContain(
    "Penelope",
  );
  // Their places are free: the next request reaches its own dispatch, and its record, already made, is not unsettled.
  const next = await send(relay.socketPath);
  expect([next.status, refusing.dispatched()], "STALLED_REFUSAL_FREES_ITS_PLACE").toEqual([
    403,
    full + 1,
  ]);
  expect(events.at(-1)?.recording, "SETTLED_REFUSAL_NOT_REPORTED_UNSETTLED").toBeUndefined();
});

test("a dispatch refusal's wait for its record ends when its request is cancelled, and frees its place (#5612 review F1)", async () => {
  const upstream = upstreamServer(() => Response.json({ usage: { input_tokens: 1 } }));
  const full = MAX_INFERENCE_CONCURRENT_REQUESTS;
  const refusing = refusingAtDispatch((n) =>
    n <= full ? new Promise<void>(() => {}) : Promise.resolve(),
  );
  const events: InferenceRelayEvent[] = [];
  const relay = relayTo(upstream.url.origin, {
    egress: { inference: refusing.inference },
    observe: (event) => events.push(event),
  });
  const stalled = Array.from({ length: full }, () => open(relay.socketPath));
  await until(() => refusing.dispatched() === full, "every refusal waiting for its record");
  expect((await send(relay.socketPath)).status, "CANCELLED_REFUSALS_HELD_THEIR_PLACES").toBe(503);
  for (const request of stalled) request.cancel();
  // Long before the wait's own bound: the cancellation alone ends each wait.
  expect(
    await within(() => events.filter((event) => event.recording === "unsettled").length === full),
    "CANCELLED_REFUSAL_WAIT_ENDS",
  ).toBe(true);
  const next = await send(relay.socketPath);
  expect([next.status, refusing.dispatched()], "CANCELLED_REFUSAL_FREES_ITS_PLACE").toEqual([
    403,
    full + 1,
  ]);
});

test("a relay that stops ends a dispatch refusal's wait for its record (#5612 review F1)", async () => {
  const upstream = upstreamServer(() => Response.json({ usage: { input_tokens: 1 } }));
  const refusing = refusingAtDispatch(() => new Promise<void>(() => {}));
  const events: InferenceRelayEvent[] = [];
  const relay = relayTo(upstream.url.origin, {
    egress: { inference: refusing.inference },
    observe: (event) => events.push(event),
  });
  void send(relay.socketPath).catch(() => {});
  await until(() => refusing.dispatched() === 1, "the refusal waiting for its record");
  relay.stop();
  expect(
    await within(() => events.some((event) => event.recording === "unsettled")),
    "STOPPED_RELAY_ENDS_REFUSAL_WAIT",
  ).toBe(true);
});

test("a dispatch refusal's wait for its record leaves no timer behind once answered (#5612 C1 review F1's class)", async () => {
  const upstream = upstreamServer(() => Response.json({ usage: { input_tokens: 1 } }));
  const clock = refusalRecordClock(30_000);
  cleanups.push(() => clock.restore());
  const refusing = refusingAtDispatch(() => Promise.resolve());
  const events: InferenceRelayEvent[] = [];
  const relay = relayTo(upstream.url.origin, {
    egress: { inference: refusing.inference },
    observe: (event) => events.push(event),
  });
  const answers = await Promise.all(Array.from({ length: 3 }, () => send(relay.socketPath)));
  expect(
    answers.map((answer) => answer.status),
    "RECORDED_DISPATCH_REFUSALS_ANSWERED",
  ).toEqual([403, 403, 403]);
  expect(clock.armed, "RECORDED_DISPATCH_REFUSAL_WAITS_WERE_BOUNDED").toBe(3);
  expect(clock.live, "RECORDED_DISPATCH_REFUSAL_LEAVES_NO_TIMER").toBe(0);
  expect(
    events.filter((event) => event.recording === "unsettled"),
    "RECORDED_DISPATCH_REFUSAL_NOT_UNSETTLED",
  ).toEqual([]);
});

test("a record already settled counts even when its request has ended (#5612 C1 review F3's class)", async () => {
  const records = (...pending: Promise<void>[]) => ({
    *pendingRecording() {
      yield* pending;
    },
  });
  const failed = Promise.reject(new Error("audit store closed"));
  failed.catch(() => {});
  const ended = AbortSignal.abort();
  expect(
    await recordingSettled(records(Promise.resolve()), ended),
    "SETTLED_RECORD_COUNTS_AFTER_ITS_REQUEST_ENDED",
  ).toBe(true);
  expect(
    await recordingSettled(records(Promise.resolve(), failed), ended),
    "FAILED_RECORD_COUNTS_AS_SETTLED_AFTER_ITS_REQUEST_ENDED",
  ).toBe(true);
  expect(
    await recordingSettled(records(Promise.resolve(), new Promise<void>(() => {})), ended),
    "PENDING_RECORD_UNSETTLED_AFTER_ITS_REQUEST_ENDED",
  ).toBe(false);
  expect(await recordingSettled(undefined, ended), "NO_RECORD_SETTLED").toBe(true);
});

test("a dispatch that fails after its send leaves no unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  cleanups.push(() => {
    process.off("unhandledRejection", onUnhandled);
  });
  // An upstream that never answers, so the send is still pending when the dispatch fails.
  const upstream = upstreamServer(() => new Promise<Response>(() => {}));
  const controller = new AbortController();
  let outcome: string | undefined;
  const relay = relayTo(upstream.url.origin, {
    egress: {
      inference() {
        return {
          async admit() {
            return true;
          },
          prepare() {
            return { ok: true };
          },
          charge() {
            return { ok: true };
          },
          failure() {
            return undefined;
          },
          dispatch(sendNow: () => void) {
            sendNow();
            controller.abort(new Error("Egress transport could not start"));
            throw new Error("Egress transport could not start");
          },
          signal: controller.signal,
          outcome() {
            return outcome as never;
          },
          reason() {
            return undefined;
          },
          refusal() {
            return undefined;
          },
          finish(value: string) {
            outcome ??= value;
          },
          mark() {},
          observeUsage() {},
        } as never;
      },
    },
  });
  const answer = await send(relay.socketPath);
  expect(answer.status).toBeGreaterThanOrEqual(400);
  await Bun.sleep(50);
  expect(unhandled, "UNAWAITED_DISPATCH_REJECTION_IS_HANDLED").toEqual([]);
});

test.each(["inference", "provider"] as const)(
  "a %s relay whose socket cannot be secured removes its directory",
  (kind) => {
    const made: string[] = [],
      mkdtemp = fs.mkdtempSync.bind(fs) as (prefix: string) => string,
      chmod = fs.chmodSync.bind(fs);
    const dirs = spyOn(fs, "mkdtempSync").mockImplementation(((prefix: string) => {
      const dir = mkdtemp(prefix);
      made.push(dir);
      return dir;
    }) as never);
    const modes = spyOn(fs, "chmodSync").mockImplementation((path, mode) => {
      if (String(path).endsWith("relay.sock"))
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      chmod(path, mode);
    });
    cleanups.push(() => {
      dirs.mockRestore();
      modes.mockRestore();
    });
    const start = () =>
      kind === "inference"
        ? startInferenceRelay({
            upstream: "http://127.0.0.1:9",
            routes: ANTHROPIC_INFERENCE_ROUTES,
            credentials: { "x-api-key": KEY },
          })
        : startProviderRelay({ credential: () => KEY });
    expect(start).toThrow("EPERM");
    expect(made).toHaveLength(1);
    expect(fs.existsSync(made[0]!), "FAILED_STARTUP_REMOVES_ITS_SOCKET_DIRECTORY").toBe(false);
  },
);

test("the shared scrubber redacts a credential split at every offset and holds only a possible match's start", async () => {
  const { keyScrubber } = await import("../src/server/relay-response");
  const text = new TextEncoder().encode(`Ithaca ${KEY} Troy ${KEY}`),
    decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  for (let split = 0; split <= text.byteLength; split++) {
    const scrub = keyScrubber(KEY);
    const out =
      decode(scrub(text.subarray(0, split), false)) +
      decode(scrub(text.subarray(split), false)) +
      decode(scrub(new Uint8Array(0), true));
    expect(out, `SCRUBBER_REDACTS_SPLIT_AT_${split}`).toBe("Ithaca [redacted] Troy [redacted]");
  }
  const scrub = keyScrubber(KEY);
  expect(
    decode(scrub(new TextEncoder().encode("Ithaca sk-ody"), false)),
    "SCRUBBER_HOLDS_A_KEY_PREFIX",
  ).toBe("Ithaca ");
  expect(
    decode(scrub(new TextEncoder().encode("Troy"), false)),
    "SCRUBBER_RELEASES_A_BROKEN_PREFIX",
  ).toBe("sk-odyTroy");
});
