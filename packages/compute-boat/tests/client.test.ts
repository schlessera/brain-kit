/**
 * The transport reads an error answer only up to a bound: a vendor error is
 * a small JSON envelope, and a runaway body must not be held in memory.
 */

import { describe, expect, spyOn, test } from "bun:test";

import { watchdogMs } from "../../../scripts/test-deadlines";
import { boatError, call, type CallSpec, JSON_BODY_MAX_BYTES, MAX_WAIT_MS } from "../src/client";
import { createRedactor } from "../src/redact";
import { KEY } from "./helpers/context";

const BOUND = 64 * 1024;
const spec = {
  method: "GET",
  path: "/sandboxes/sbx-ithaca",
  label: "GET /sandboxes/{id}",
  retry: "none",
} as const;
const deps = { now: Date.now, sleep: async () => {} };

function context(fetchFn: typeof fetch, signal = new AbortController().signal) {
  return {
    instanceId: "boat-small",
    options: {},
    secret: KEY,
    signal,
    deadline: Date.now() + 60_000,
    fetch: fetchFn,
    log: { debug() {}, warn() {} },
  };
}

function answer(response: Response, options: Partial<CallSpec> = {}) {
  const fetchFn = (async () => response) as unknown as typeof fetch;
  return call(context(fetchFn), { ...spec, ...options }, createRedactor(KEY), deps);
}

function streaming(status: number, total: number) {
  let pulled = 0;
  const chunk = new Uint8Array(16 * 1024).fill(0x61);
  const fetchFn = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulled >= total) return controller.close();
          pulled += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }),
      { status, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  return { fetchFn, pulled: () => pulled };
}

describe("error bodies", () => {
  test("an error answer is read only up to the bound", async () => {
    const { fetchFn, pulled } = streaming(400, 32 * 1024 * 1024);
    const r = await call(context(fetchFn), spec, createRedactor(KEY), deps);
    expect(r.last.kind === "response" && r.last.status).toBe(400);
    expect(r.last.kind === "response" && r.last.body).toBeUndefined();
    expect(pulled()).toBeLessThanOrEqual(BOUND + 64 * 1024);
  });
});

describe("successful answers are bounded too (#5252)", () => {
  const MIB = 1024 * 1024;
  const jsonLimit = 16 * MIB;
  /** A held body ends by itself after this long, so an unbounded reader resolves instead of hanging. */
  const RELEASE_MS = 3_000;
  type Served = { bytes: number; cancelled: boolean; finished: boolean; settled: Promise<void> };
  function body(chunks: Uint8Array[], served: Served[], holdAfter = 1): ReadableStream<Uint8Array> {
    const settled = Promise.withResolvers<void>();
    const record: Served = {
      bytes: 0,
      cancelled: false,
      finished: false,
      settled: settled.promise,
    };
    served.push(record);
    const cancelled = Promise.withResolvers<void>();
    let index = 0;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (index === holdAfter)
          await Promise.race([cancelled.promise, Bun.sleep(watchdogMs(RELEASE_MS))]);
        if (record.cancelled) return;
        const next = chunks[index++];
        if (!next) {
          record.finished = true;
          controller.close();
          settled.resolve();
          return;
        }
        record.bytes += next.byteLength;
        controller.enqueue(next);
      },
      cancel() {
        record.cancelled = true;
        cancelled.resolve();
        settled.resolve();
      },
    });
  }

  // Observe the actual pending read after the prefix, including when
  // loopback fetch splits it. The call signal is the only cancellation.
  async function abortMidRead(send: (init: RequestInit) => Promise<Response>, served: Served[]) {
    const controller = new AbortController();
    const pending = Promise.withResolvers<RequestInit["signal"]>();
    const spies: Array<{ mockRestore(): void }> = [];
    const fetchFn = (async (_url: string, init: RequestInit) => {
      const response = await send(init);
      const stream = response.body!;
      const reader = stream.getReader();
      const read = reader.read.bind(reader);
      let received = 0;
      const observe = spyOn(reader, "read").mockImplementation(async () => {
        const next = read();
        if (received === prefix.byteLength) pending.resolve(init.signal);
        const chunk = await next;
        if (chunk.done) return { done: true, value: undefined } as const;
        received += chunk.value.byteLength;
        return chunk;
      });
      spies.push(observe, spyOn(stream, "getReader").mockReturnValue(reader));
      return response;
    }) as unknown as typeof fetch;
    try {
      const result = call(context(fetchFn, controller.signal), spec, createRedactor(KEY), deps);
      expect(await Promise.race([pending.promise, result])).toBe(controller.signal);
      expect(served[0]?.bytes).toBe(prefix.byteLength);
      controller.abort(new Error("call stopped"));
      expect(await result).toEqual({
        attempts: 1,
        ambiguous: true,
        last: {
          kind: "transport",
          sent: true,
          reason: "GET /sandboxes/{id}: reading the answer failed: call stopped",
        },
      });
      await served[0]!.settled;
      expect(served[0]).toMatchObject({
        cancelled: true,
        finished: false,
        bytes: prefix.byteLength,
      });
    } finally {
      controller.abort();
      for (const spy of spies) spy.mockRestore();
    }
  }

  const prefix = new TextEncoder().encode('{"id":');
  const rest = new TextEncoder().encode('"sbx-ithaca"}');
  test("a 2xx answer past the JSON bound is a failed read on a loopback server, cancelled before its end", async () => {
    const served: Served[] = [];
    // The server can queue more bytes than the client has read. Stop the
    // producer exactly one byte over the limit and withhold the remaining
    // chunk until cancellation, so reading even once more cannot go unnoticed.
    const chunk = new Uint8Array(MIB).fill(0x20);
    const chunks = [...Array<Uint8Array>(jsonLimit / MIB).fill(chunk), chunk.subarray(0, 1), chunk];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(body(chunks, served, chunks.length - 1), {
          headers: { "content-type": "application/json" },
        }),
    });
    try {
      const loopback = ((url: string, init: RequestInit) =>
        fetch(
          `http://127.0.0.1:${server.port}${new URL(url).pathname}`,
          init,
        )) as unknown as typeof fetch;
      const r = await call(context(loopback), spec, createRedactor(KEY), deps);
      expect(r.last, "OVERSIZED_SUCCESS_IS_A_FAILED_READ").toEqual({
        kind: "transport",
        sent: true,
        reason: `GET /sandboxes/{id}: reading the answer failed: the answer exceeds ${jsonLimit} bytes`,
      });
      await served[0]!.settled;
      expect(
        { cancelled: served[0]!.cancelled, finished: served[0]!.finished },
        "OVERSIZED_SUCCESS_CANCELLED",
      ).toEqual({ cancelled: true, finished: false });
      expect(served[0]!.bytes, "OVERSIZED_SUCCESS_STOPS_NEAR_THE_BOUND").toBe(
        JSON_BODY_MAX_BYTES + 1,
      );
    } finally {
      server.stop(true);
    }
  });

  test("a 2xx answer that stalls on a loopback server ends with the call's signal", async () => {
    const served: Served[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(body([prefix, rest], served)),
    });
    try {
      await abortMidRead(
        (init) => fetch(`http://127.0.0.1:${server.port}${spec.path}`, init),
        served,
      );
    } finally {
      server.stop(true);
    }
  });

  test("a transport whose body ignores the signal still cannot hold the call past it", async () => {
    const served: Served[] = [];
    await abortMidRead(async () => new Response(body([prefix, rest], served)), served);
  });

  test.each(["within", "exactly at"])("a 2xx answer %s the JSON bound is parsed", async (size) => {
    const json = '{"id":"sbx-ithaca"}';
    const payload = size === "within" ? json : json.padEnd(jsonLimit);
    const r = await answer(new Response(payload));
    expect(r.last.kind === "response" && r.last.body).toEqual({ id: "sbx-ithaca" });
  });
});

describe("bounded reads", () => {
  test("a JSON error at the byte limit survives a file request, one byte over loses its code", async () => {
    const error = { code: "busy", message: "Ithaca" };
    for (const extra of [0, 1]) {
      const response = new Response(JSON.stringify(error).padEnd(BOUND + extra), { status: 409 });
      const { last } = await answer(response, { readBytes: 2 });
      expect(last).toMatchObject({
        kind: "response",
        status: 409,
        body: extra ? undefined : error,
      });
      expect(last).not.toHaveProperty("bytes");
    }
  });

  test("raw bytes combine offset chunks up to the exact limit", async () => {
    for (const limit of [0, 4, 5, 6]) {
      const data = Uint8Array.of(9, 1, 2, 3, 4, 255, 8);
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(data.subarray(1, 3));
          c.enqueue(data.subarray(3, 6));
          c.close();
        },
      });
      const { last } = await answer(new Response(stream), { readBytes: limit });
      if (limit < 5) {
        expect(last).toMatchObject({ kind: "response", overflow: true });
        expect(last).not.toHaveProperty("bytes");
      } else {
        expect(last).toMatchObject({ kind: "response", bytes: Uint8Array.of(1, 2, 3, 4, 255) });
        expect(last).not.toHaveProperty("overflow");
      }
    }
    const empty = await answer(new Response(null, { status: 204 }), { readBytes: 0 });
    expect(empty.last).toMatchObject({ status: 204, bytes: new Uint8Array() });
  });
});

describe("vendor error fields", () => {
  test("prefer top-level fields, but use the nested detail record as a unit", () => {
    const details = {
      retryable: false,
      window: "minute",
      message: "restoring",
      retryAfterSeconds: 0.25,
      retryAfter: 9,
    };
    const error = { code: "nested", message: "retry", details };
    expect(
      boatError({
        code: "top",
        message: "wait",
        retryable: true,
        window: "day",
        retryAfter: 3,
        retryAfterSeconds: 0,
        details: { message: "ignored" },
        error,
      }),
    ).toEqual({
      code: "top",
      message: "wait",
      retryable: false,
      window: "day",
      retryAfterSeconds: 0,
      detailMessage: "restoring",
    });
    expect(boatError({ code: 4, message: false, error })).toEqual({
      code: "nested",
      message: "retry",
      retryable: false,
      window: "minute",
      retryAfterSeconds: 0.25,
      detailMessage: "restoring",
    });
  });
  test("fallback fields retain false and zero and ignore malformed values", () => {
    for (const invalid of [-1, Infinity, NaN, null, "4"]) {
      expect(
        boatError({
          error: "busy",
          retryable: false,
          retryAfterSeconds: invalid,
          retryAfter: 2,
          details: { retryable: 1, retryAfterSeconds: 1 },
        }),
      ).toMatchObject({
        code: "busy",
        retryable: false,
        retryAfterSeconds: 2,
      });
      expect(
        boatError({
          error: { details: [] },
          details: { retryAfterSeconds: invalid, retryAfter: 0 },
        }).retryAfterSeconds,
      ).toBe(0);
      expect(
        boatError({ retryAfter: invalid, details: { retryAfter: invalid }, retryable: "true" }),
      ).toEqual({
        code: undefined,
        message: undefined,
        detailMessage: undefined,
        window: undefined,
        retryable: undefined,
        retryAfterSeconds: undefined,
      });
    }
  });
});

describe("retry budget", () => {
  async function retry(
    status: number,
    fields: Record<string, unknown>,
    policy: CallSpec["retry"],
    header = "invalid",
    budget = 120_000,
  ) {
    const waits: number[] = [];
    let now = 0;
    let sent = 0;
    const fetchFn = (async () => {
      sent++;
      return Response.json(fields, { status, headers: { "retry-after": header } });
    }) as unknown as typeof fetch;
    const { attempts, ambiguous } = await call(
      { ...context(fetchFn), deadline: budget },
      { ...spec, retry: policy },
      createRedactor(KEY),
      {
        now: () => now,
        sleep: async (ms) => {
          waits.push(ms);
          now += ms;
        },
      },
    );
    expect(attempts).toBe(sent);
    return { sent, waits, ambiguous };
  }

  test("wait hints take precedence, stop exactly at the deadline and cap per attempt", async () => {
    for (const [fields, header, wait] of [
      [{ retryAfterSeconds: 0.125, retryAfter: 4 }, "7", 125],
      [{ details: { retryAfter: 0.5 } }, "7", 500],
      [{}, "1.25", 1250],
      [{}, "-1", 2000],
      [{}, "later", 2000],
      [{ retryAfterSeconds: (MAX_WAIT_MS + 1) / 1000 }, "1", 30_000],
    ] as const) {
      const error = { code: "no_ready_machine", ...fields };
      expect(await retry(503, error, "safe", header, wait)).toEqual({
        sent: 1,
        waits: [],
        ambiguous: false,
      });
      expect(await retry(503, error, "safe", header, wait + 1)).toEqual({
        sent: 2,
        waits: [wait],
        ambiguous: false,
      });
    }
  });

  test("only repeatable work retries unknown outcomes, with exponential backoff", async () => {
    for (const [status, code, waits, ambiguous] of [
      [409, "idempotency_in_progress", [1000, 1000], false],
      [500, "busy", [500, 1000], true],
      [503, "busy", [2000, 2000], true],
      [503, "out_of_capacity", [2000, 2000], false],
      [499, "invalid", [], false],
    ] as const) {
      expect(await retry(status, { code }, "safe")).toEqual({
        sent: waits.length + 1,
        waits: [...waits],
        ambiguous,
      });
      for (const policy of ["none", "exec"] as const)
        expect(await retry(status, { code }, policy)).toEqual({ sent: 1, waits: [], ambiguous });
    }
  });

  test("a detached command retries only confirmed non-starts", async () => {
    const restoring = { code: "boat_direct_failed", retryable: true, message: "sandbox_restoring" };
    for (const [status, error, waits, ambiguous] of [
      [502, restoring, [1500, 1500], false],
      [502, { ...restoring, retryable: false }, [], true],
      [502, { ...restoring, message: "other" }, [], true],
      [502, { ...restoring, code: "other" }, [], true],
      [409, { code: "sandbox_starting" }, [2000, 2000], false],
      [409, { code: "boat_starting" }, [2000, 2000], false],
      [429, { code: "IP_RATE_LIMIT_EXCEEDED" }, [500, 1000], false],
      [429, { code: "rate_limited", window: "minute" }, [500], false],
      [429, { code: "rate_limited", window: "day" }, [], false],
    ] as const) {
      expect(await retry(status, error, "exec")).toEqual({
        sent: waits.length + 1,
        waits: [...waits],
        ambiguous,
      });
      expect(await retry(status, error, "none")).toEqual({ sent: 1, waits: [], ambiguous });
    }
  });
});
