import { afterAll, describe, expect, jest, spyOn, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { geoConfigSchema } from "../src/config.js";
import { GeoTransport, type GeoRuntimeOptions } from "../src/server/io.js";
import { tryAdmissionLock } from "../src/server/admission-lock.js";
import { fileURLToPath } from "node:url";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { registeredResponseDeadline } from "./helpers/registered-response-deadline.js";

// Concurrent cases never share a directory. Keep each root until its last user finishes.
const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function setup(
  fetchImpl: GeoRuntimeOptions["fetchImpl"],
  options: Record<string, unknown> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "brain-geo-io-"));
  roots.push(root);
  const config = geoConfigSchema.parse({
    userAgent: "brain-geo-fixture/1.0",
    cacheDir: root,
    minimumIntervalMs: 0,
    ...options,
  });
  return {
    root,
    config,
    io: new GeoTransport(config, { fetchImpl, admissionDir: join(root, "admission") }),
  };
}
const decode = (raw: unknown): { places: string[] } => {
  if (
    typeof raw !== "object" ||
    raw === null ||
    !("places" in raw) ||
    !Array.isArray(raw.places) ||
    !raw.places.every((x) => typeof x === "string")
  )
    throw new Error("Invalid fixture.");
  return { places: raw.places };
};
const endpoint = "https://geo.example.invalid";
const ask = (
  io: GeoTransport,
  q = "one",
  service: "nominatim" | "overpass" | "osrm" = "nominatim",
) => io.request(service, endpoint, endpoint + "/search?q=" + q, {}, decode);
/** The admission lock path for `endpoint` under `root`'s admission directory. */
const lockPath = async (root: string) =>
  join(
    root,
    "admission",
    (await readdir(join(root, "admission"))).find((x) => x.endsWith(".lock.db"))!,
  );
/** Whether another connection could take admission now. Never removes anything. */
async function admissionFree(root: string): Promise<boolean> {
  const lock = await tryAdmissionLock(await lockPath(root));
  lock?.release();
  return lock !== undefined;
}

describe("shared geo request admission and cache", () => {
  test("a separate client reads a nonempty disk cache with its actual fetch age", async () => {
    let requests = 0;
    const { root, config, io } = await setup(async () => {
      requests++;
      return Response.json({ places: ["Ithaca"] });
    });
    const first = await ask(io),
      second = await ask(
        new GeoTransport(config, {
          fetchImpl: async () => {
            throw new Error("Cache must answer");
          },
          admissionDir: join(root, "admission"),
        }),
      );
    expect(first).toMatchObject({
      value: { places: ["Ithaca"] },
      error: null,
      source: {
        kind: "service",
        service: "nominatim",
        endpoint,
        fromCache: false,
        requestSent: true,
        cacheAgeMs: 0,
      },
    });
    expect(second.value).toEqual(first.value);
    expect(second.source).toMatchObject({
      fromCache: true,
      requestSent: false,
      fetchedAt: first.source.fetchedAt,
    });
    expect(second.source.cacheAgeMs!).toBeGreaterThanOrEqual(0);
    expect(requests).toBe(1);
  });

  test("a genuine empty response caches while transient failures remain retryable", async () => {
    let requests = 0;
    const { io } = await setup(async () => {
      requests++;
      return requests === 1 ? new Response("down", { status: 503 }) : Response.json({ places: [] });
    });
    expect(await ask(io)).toMatchObject({
      value: null,
      error: { code: "http", httpStatus: 503 },
      source: { fromCache: false, requestSent: true, fetchedAt: null, cacheAgeMs: null },
    });
    expect((await ask(io)).value).toEqual({ places: [] });
    expect((await ask(io)).source.fromCache).toBe(true);
    expect(requests).toBe(2);
  });

  test("cache keys separate services, endpoints, URLs, methods, bodies, agents and datasets", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl: NonNullable<GeoRuntimeOptions["fetchImpl"]> = async (url, init) => {
      calls.push({ url, init });
      return Response.json({ places: ["Ithaca " + calls.length] });
    };
    const { root, config, io } = await setup(fetchImpl);
    const other = new GeoTransport(
      { ...config, userAgent: "brain-geo-alternate/1.0" },
      { fetchImpl, admissionDir: join(root, "admission") },
    );
    const url = endpoint + "/search",
      init = { method: "POST", body: "q=Ithaca", headers: { "X-Map-Layer": "coast" } };
    const requests = [
      () => io.request("nominatim", endpoint, url, init, decode),
      () => io.request("osrm", endpoint, url, init, decode),
      () => io.request("nominatim", endpoint + "/v2", url, init, decode),
      () => io.request("nominatim", endpoint, url + "/v2", init, decode),
      () => io.request("nominatim", endpoint, url, { ...init, method: "PUT" }, decode),
      () => io.request("nominatim", endpoint, url, { ...init, body: "q=Troy" }, decode),
      () => other.request("nominatim", endpoint, url, init, decode),
      () => io.request("nominatim", endpoint, url, init, decode, [], "alternate"),
    ];
    for (const fromCache of [false, true]) {
      for (const [i, send] of requests.entries()) {
        expect(await send()).toMatchObject({
          value: { places: ["Ithaca " + (i + 1)] },
          error: null,
          source: { fromCache, requestSent: !fromCache },
        });
      }
    }
    expect(calls).toHaveLength(8);
    expect(calls[0]).toMatchObject({
      url,
      init: { method: "POST", body: "q=Ithaca", redirect: "manual" },
    });
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("Accept")).toBe("application/json");
    expect(headers.get("User-Agent")).toBe("brain-geo-fixture/1.0");
    expect(headers.get("X-Map-Layer")).toBe("coast");
  });

  test.serial(
    "fresh cache preserves its payload and age until the exact TTL boundary",
    async () => {
      let requests = 0;
      const { io } = await setup(async () => Response.json({ places: [String(++requests)] }), {
        cacheTtlMs: 60_000,
      });
      const now = new Date("2026-07-12T12:00:00Z");
      jest.useFakeTimers({ now });
      try {
        const first = await ask(io);
        expect(first.source.fetchedAt).toBe("2026-07-12T12:00:00.000Z");
        first.value!.places[0] = "changed";
        jest.advanceTimersByTime(59_999);
        expect(await ask(io)).toMatchObject({
          value: { places: ["1"] },
          error: null,
          source: {
            fromCache: true,
            requestSent: false,
            cacheAgeMs: 59_999,
            fetchedAt: "2026-07-12T12:00:00.000Z",
          },
        });
        jest.advanceTimersByTime(1);
        expect(await ask(io)).toMatchObject({
          value: { places: ["2"] },
          error: null,
          source: {
            fromCache: false,
            requestSent: true,
            cacheAgeMs: 0,
            fetchedAt: "2026-07-12T12:01:00.000Z",
          },
        });
        expect(requests).toBe(2);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  test("expired, future-dated and malformed cache entries cannot answer as fresh evidence", async () => {
    let requests = 0;
    const { root, io } = await setup(
      async () => {
        requests++;
        return Response.json({ places: ["Ithaca"] });
      },
      { cacheTtlMs: 60_000 },
    );
    await ask(io);
    const cachePath = join(root, "responses", (await readdir(join(root, "responses")))[0]!);
    for (const cached of [
      { version: 2, fetchedAt: Date.now(), payload: { places: ["unsupported"] } },
      { version: 1, fetchedAt: String(Date.now()), payload: { places: ["string timestamp"] } },
      { version: 1, fetchedAt: Date.now() - 60_001, payload: { places: ["stale"] } },
      { version: 1, fetchedAt: Date.now() + 60_000, payload: { places: ["future"] } },
      { version: 1, fetchedAt: Date.now(), payload: { wrong: "shape" } },
    ]) {
      await writeFile(cachePath, JSON.stringify(cached));
      expect(await ask(io)).toMatchObject({
        value: { places: ["Ithaca"] },
        source: { fromCache: false, requestSent: true },
      });
    }
    expect(requests).toBe(6);
  });

  test("HTTP admission denial persists across clients and is distinct from no match", async () => {
    let requests = 0;
    const { root, config, io } = await setup(async () => {
      requests++;
      return new Response("busy", { status: 429, headers: { "Retry-After": "60" } });
    });
    const first = await ask(io);
    expect(first.error).toMatchObject({ code: "admission_denied", httpStatus: 429 });
    const second = await ask(
      new GeoTransport(config, {
        fetchImpl: async () => {
          requests++;
          return Response.json({ places: ["Should not request"] });
        },
        admissionDir: join(root, "admission"),
      }),
      "two",
    );
    expect(second.error).toMatchObject({ code: "admission_denied" });
    expect(second.source.requestSent).toBe(false);
    expect(second.value).toBeNull();
    expect(requests).toBe(1);
  });

  test.serial("cooldown uses Retry-After across paths and reopens exactly at expiry", async () => {
    const now = new Date("2026-07-12T12:00:00Z");
    jest.useFakeTimers({ now });
    try {
      for (const [retry, ms] of [
        ["7", 7_000],
        ["Sun, 12 Jul 2026 12:00:05 GMT", 5_000],
        ["0", 1_000],
        ["bad", 60_000],
        [null, 60_000],
      ] as const) {
        jest.setSystemTime(now);
        const sent: string[] = [];
        const { io } = await setup(async (url) => {
          sent.push(url);
          return sent.length === 1
            ? new Response("busy", {
                status: 429,
                headers: retry === null ? {} : { "Retry-After": retry },
              })
            : Response.json({ places: ["Ithaca"] });
        });
        expect(await ask(io)).toMatchObject({
          value: null,
          error: { code: "admission_denied", httpStatus: 429, retryAfterMs: ms },
          source: { requestSent: true },
        });
        const path = endpoint + "/other";
        const retryPath = () => io.request("osrm", path, path, {}, decode);
        jest.advanceTimersByTime(ms - 1);
        expect(await retryPath()).toMatchObject({
          value: null,
          error: { code: "admission_denied", retryAfterMs: 1 },
          source: { requestSent: false, fromCache: false },
        });
        const other = "https://other.example.invalid";
        expect((await io.request("osrm", other, other, {}, decode)).value).toEqual({
          places: ["Ithaca"],
        });
        jest.advanceTimersByTime(1);
        expect(await retryPath()).toMatchObject({
          value: { places: ["Ithaca"] },
          error: null,
          source: { requestSent: true },
        });
        expect(sent).toEqual([endpoint + "/search?q=one", other, path]);
      }
    } finally {
      jest.useRealTimers();
    }
  });

  test.serial(
    "a floor beyond the wait budget refuses before dispatch and reports the remaining wait",
    async () => {
      let requests = 0;
      const { io } = await setup(async () => Response.json({ places: [String(++requests)] }), {
        minimumIntervalMs: 1_000,
        admissionWaitMs: 100,
      });
      // Pin the admission clock only. A regression that wrongly waits must still settle.
      let now = Date.parse("2026-07-12T12:00:00Z");
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      try {
        expect((await ask(io)).error).toBeNull();
        now += 899;
        expect(await ask(io, "two")).toMatchObject({
          value: null,
          error: { code: "admission_timeout", retryAfterMs: 101 },
          source: { requestSent: false },
        });
        now += 101;
        expect((await ask(io, "two")).value).toEqual({ places: ["2"] });
        expect(requests).toBe(2);
      } finally {
        clock.mockRestore();
      }
    },
  );

  test("Overpass 504 means resource admission; an OSRM 504 remains a genuine upstream failure", async () => {
    const overpass = await setup(async () => new Response("resource admission", { status: 504 }));
    expect((await ask(overpass.io, "one", "overpass")).error!.code).toBe("admission_denied");
    const osrm = await setup(async () => new Response("upstream timeout", { status: 504 }));
    expect((await ask(osrm.io, "one", "osrm")).error).toMatchObject({
      code: "http",
      httpStatus: 504,
    });
  });

  // Keep the actual public pacing windows and process boundaries. Each
  // scenario uses a different admission directory, so the waits can overlap.
  test.concurrent("separate processes share one connection and the aggregate public allowance", async () => {
    const root = await mkdtemp(join(tmpdir(), "brain-geo-process-"));
    roots.push(root);
    const worker = fileURLToPath(new URL("./fixtures/admission-worker.ts", import.meta.url));
    const children = ["one", "two"].map((id) =>
      Bun.spawn([process.execPath, worker, root, id], { stdout: "pipe", stderr: "pipe" }),
    );
    const results = await Promise.all(
      children.map((child) =>
        Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]),
      ),
    );
    for (const [status, out, err] of results) {
      expect({ status, err }).toEqual({ status: 0, err: "" });
      expect(JSON.parse(out)).toMatchObject({
        value: { places: ["Ithaca"] },
        source: { fromCache: false, requestSent: true },
        error: null,
      });
    }
    const events = (await readFile(join(root, "events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { id: string; stage: string; at: number });
    const starts = events.filter((e) => e.stage === "start"),
      ends = events.filter((e) => e.stage === "end");
    expect(starts.map((e) => e.id).sort()).toEqual(["one", "two"]);
    expect(events.map((e) => e.stage)).toEqual(["start", "end", "start", "end"]);
    expect(ends.map((e) => e.id)).toEqual(starts.map((e) => e.id));
    expect(starts[1]!.at).toBeGreaterThanOrEqual(ends[0]!.at);
    expect(starts[1]!.at - starts[0]!.at).toBeGreaterThanOrEqual(1_000);
  });

  test.concurrent("the public floor cannot be lowered and applies between actual dispatch times", async () => {
    const starts: number[] = [],
      { io } = await setup(async () => {
        starts.push(Date.now());
        return Response.json({ places: ["Ithaca"] });
      });
    const url = "https://nominatim.openstreetmap.org";
    const results = await Promise.all(
      ["one", "two", "three"].map((q) =>
        io.request("nominatim", url, url + "/search?q=" + q, {}, decode),
      ),
    );
    expect(results.map((r) => r.error)).toEqual([null, null, null]);
    expect(starts).toHaveLength(3);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(1_000);
    expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(1_000);
  });

  test.concurrent("one connection covers FOSSGIS routing and Overpass endpoint aliases", async () => {
    let active = 0,
      peak = 0;
    const starts: number[] = [],
      { io } = await setup(async () => {
        starts.push(Date.now());
        active++;
        peak = Math.max(peak, active);
        await Bun.sleep(30);
        active--;
        return Response.json({ places: ["Ithaca"] });
      });
    const endpoints = [
      "https://routing.openstreetmap.de/routed-foot/route/v1",
      "https://overpass-api.de/api/interpreter",
      "https://lz4.overpass-api.de/api/interpreter",
      "https://gall.openstreetmap.de/api/interpreter",
      "https://lambert.openstreetmap.de/api/interpreter",
    ];
    const results = await Promise.all(
      endpoints.map((url, i) => io.request(i === 0 ? "osrm" : "overpass", url, url, {}, decode)),
    );
    expect(results.map((r) => r.error)).toEqual([null, null, null, null, null]);
    expect(starts).toHaveLength(5);
    expect(peak).toBe(1);
    for (let i = 1; i < starts.length; i++)
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(1_000);
  });

  test("a live owner keeps admission closed within the budget, and its release reopens it (#5252)", async () => {
    let requests = 0;
    const { root, io } = await setup(
      async () => {
        requests++;
        return Response.json({ places: ["Ithaca"] });
      },
      { admissionWaitMs: 100 },
    );
    await ask(io);
    const owner = (await tryAdmissionLock(await lockPath(root)))!;
    expect(owner, "OWNER_TAKES_ADMISSION").toBeDefined();
    try {
      expect(await ask(io)).toMatchObject({
        value: { places: ["Ithaca"] },
        source: { fromCache: true, requestSent: false },
      });
      const result = await ask(io, "other");
      expect(result.error, "LIVE_OWNER_HOLDS_ADMISSION").toMatchObject({
        code: "admission_timeout",
        message: "Geo request admission is busy; no request sent.",
      });
      expect(result.source.requestSent).toBe(false);
      expect(requests).toBe(1);
    } finally {
      owner.release();
    }
    expect((await ask(io, "other")).error, "RELEASED_OWNER_REOPENS_ADMISSION").toBeNull();
    expect(requests).toBe(2);
  });

  test.serial(
    "a rate floor that could not be persisted keeps admission closed until it passes, then reopens (#5252)",
    async () => {
      const floorMs = 600;
      let requests = 0;
      let dispatchedAt = 0;
      const { root, io } = await setup(
        async () => {
          dispatchedAt = Date.now();
          requests++;
          return Response.json({ places: ["Ithaca"] });
        },
        { minimumIntervalMs: floorMs, admissionWaitMs: 100 },
      );
      const instrumented = io as unknown as {
        writeAtomic(path: string, value: unknown): Promise<void>;
      };
      const persist = instrumented.writeAtomic.bind(io);
      let writes = 0;
      instrumented.writeAtomic = async (path, value) => {
        if (++writes === 2) {
          jest.advanceTimersByTime(25);
          throw new Error("Fixture post-dispatch state failure");
        }
        // The first write can take longer than the old test's 50 ms margin.
        jest.advanceTimersByTime(125);
        await persist(path, value);
      };
      jest.useFakeTimers({ now: new Date("2026-07-12T12:00:00Z") });
      try {
        expect((await ask(io)).error, "UNPERSISTED_FLOOR_REPORTED").toMatchObject({
          code: "cache_unavailable",
          message:
            "Geo rate state could not be persisted; admission stays closed until the rate floor passes.",
        });
        expect(requests).toBe(1);
        // Probe the real lock on both sides of the floor, measured from dispatch.
        jest.advanceTimersByTime(dispatchedAt + floorMs - 1 - Date.now());
        expect(await admissionFree(root), "UNPERSISTED_FLOOR_HOLDS_ADMISSION").toBe(false);
        jest.advanceTimersByTime(1);
        expect(await admissionFree(root), "UNPERSISTED_FLOOR_RELEASES_ADMISSION").toBe(true);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  test("invalid or library-only User-Agent refuses before dispatch", async () => {
    let requests = 0;
    for (const userAgent of [
      "",
      "   ",
      "undici",
      "node/24",
      "Bun/1",
      "fetch",
      "python-requests/2",
    ]) {
      const { io } = await setup(
        async () => {
          requests++;
          return Response.json({ places: ["Ithaca"] });
        },
        { userAgent },
      );
      expect((await ask(io)).error).toMatchObject({ code: "configuration" });
    }
    expect(requests).toBe(0);
  });

  test("the byte cap spans chunks and releases a rejected reader before an exact-size retry", async () => {
    const limit = 5 * 1024 * 1024;
    const payload = Buffer.from(JSON.stringify({ places: ["Ιθάκη"] }));
    const padding = Buffer.alloc(limit - payload.length, 32);
    let requests = 0,
      cancellations = 0;
    const signals: AbortSignal[] = [];
    const { io, root } = await setup(async (_url, init) => {
      signals.push(init.signal!);
      const oversized = ++requests === 1;
      // Split a multibyte character across chunks. The first reply also
      // exceeds the cap by one whitespace byte, but remains valid JSON.
      const cut = payload.indexOf(0xce) + 1;
      return new Response(
        new ReadableStream<Uint8Array>(
          {
            start(controller) {
              controller.enqueue(payload.subarray(0, cut));
              controller.enqueue(payload.subarray(cut));
              controller.enqueue(padding);
              if (oversized) controller.enqueue(new Uint8Array([32]));
              else controller.close();
            },
            pull(controller) {
              controller.close();
            },
            cancel() {
              cancellations++;
            },
          },
          { highWaterMark: 0 },
        ),
      );
    });
    expect(await ask(io)).toMatchObject({
      value: null,
      error: { code: "response_limit", message: "Geo response exceeds 5 MiB." },
      source: { requestSent: true, fromCache: false, fetchedAt: null },
    });
    expect(signals[0]!.aborted).toBe(true);
    expect(cancellations).toBe(1);
    expect(await admissionFree(root)).toBe(true);
    expect(await readdir(root)).not.toContain("responses");
    expect(await ask(io)).toMatchObject({
      error: null,
      value: { places: ["Ιθάκη"] },
      source: { fromCache: false },
    });
    expect(signals[1]!.aborted).toBe(false);
    expect(await ask(io)).toMatchObject({
      value: { places: ["Ιθάκη"] },
      source: { fromCache: true, requestSent: false },
    });
    expect(requests).toBe(2);
  });

  test("empty bodies, failed fetches and malformed replies are distinct retryable failures", async () => {
    let requests = 0;
    const { io, root } = await setup(async () => {
      switch (++requests) {
        case 1:
          return new Response(null);
        case 2:
          throw new Error("offline");
        case 3:
          return new Response("{");
        default:
          return Response.json({ places: ["Ithaca"] });
      }
    });
    for (const [code, message] of [
      ["bad_response", "Geo service returned an empty response body."],
      ["network", "Geo request failed before a valid response."],
      ["bad_response", "Geo service returned malformed or unsupported data."],
    ]) {
      expect(await ask(io)).toMatchObject({
        value: null,
        error: { code, message },
        source: { requestSent: true, fromCache: false, fetchedAt: null },
      });
      expect(await admissionFree(root)).toBe(true);
      expect(await readdir(root)).not.toContain("responses");
    }
    expect(await ask(io)).toMatchObject({
      value: { places: ["Ithaca"] },
      error: null,
      source: { fromCache: false },
    });
    expect(requests).toBe(4);
  });

  // Classification must reach its body guard, even after slow real admission
  // persistence. The deliberately short timeout belongs to the stalled case.
  for (const admissionDelayMs of [0, 150]) {
    for (const subject of [
      { name: "malformed JSON", body: "{", code: "bad_response" },
      { name: "wrong-shape JSON", body: JSON.stringify({ wrong: "shape" }), code: "bad_response" },
      { name: "oversized body", body: "x".repeat(5 * 1024 * 1024 + 1), code: "response_limit" },
    ] as const) {
      test.concurrent(`${subject.name} keeps its classification after ${admissionDelayMs}ms admission persistence`, async () => {
        const requests: string[] = [],
          writes: string[] = [];
        const { io, root } = await setup(
          async (url) => {
            requests.push(url);
            return new Response(subject.body);
          },
          { timeoutMs: 5_000 },
        );
        // Instance-local observation of the existing private writer, retaining
        // its fsync/rename. No mock persistence or production injection seam.
        const instrumented = io as unknown as {
          writeAtomic(path: string, value: unknown): Promise<void>;
        };
        const persist = instrumented.writeAtomic.bind(io);
        let delayedWriteCompleted = false;
        instrumented.writeAtomic = async (path, value) => {
          writes.push(path);
          if (writes.length === 2) await Bun.sleep(admissionDelayMs);
          await persist(path, value);
          if (writes.length === 2) delayedWriteCompleted = true;
        };
        const result = await ask(io);
        expect(result.error?.code).toBe(subject.code);
        expect(result.value).toBeNull();
        expect(result.source).toMatchObject({ requestSent: true, fromCache: false });
        expect(requests).toEqual([endpoint + "/search?q=one"]);
        expect(writes).toHaveLength(2);
        expect(writes[1]).toBe(writes[0]);
        expect(delayedWriteCompleted).toBe(true);
        const admission = JSON.parse(await readFile(writes[1]!, "utf8"));
        expect(admission.nextStart).toBeGreaterThan(0);
        expect(admission.blockedUntil).toBe(0);
        expect(await admissionFree(root)).toBe(true);
        expect(await readdir(root)).not.toContain("responses");
      });
    }
  }

  // A response can exist while durable admission I/O still owns the request.
  // Keep that lifecycle separate from the stalled reader subject below.
  for (const failure of ["timeout", "persistence"] as const) {
    for (const delivery of ["before abort", "after settlement"] as const) {
      test.serial(
        `an unclaimed body delivered ${delivery} is cancelled after ${failure}`,
        async () => {
          const timeoutMs = 500;
          const requests: string[] = [],
            writes: string[] = [];
          let signal!: AbortSignal, body!: ReadableStream<Uint8Array>;
          let streamController!: ReadableStreamDefaultController<Uint8Array>;
          let deliver!: (response: Response) => void, response!: Response;
          let cancelled = false,
            bodyReads = 0,
            readerAcquisitions = 0;
          const cancellation = Promise.withResolvers<void>();
          const bytes = new TextEncoder().encode("{");
          const { io, root } = await setup(
            async (url, init) => {
              requests.push(url);
              signal = init.signal!;
              body = new ReadableStream<Uint8Array>(
                {
                  start(controller) {
                    streamController = controller;
                    controller.enqueue(bytes);
                  },
                  pull() {
                    bodyReads++;
                  },
                  cancel() {
                    cancelled = true;
                    cancellation.resolve();
                  },
                },
                { highWaterMark: 0 },
              );
              const acquire = body.getReader.bind(body);
              body.getReader = (() => {
                readerAcquisitions++;
                return acquire();
              }) as typeof body.getReader;
              response = new Response(body);
              if (delivery === "before abort") return response;
              return new Promise<Response>((resolve) => {
                deliver = resolve;
              });
            },
            { timeoutMs },
          );
          const instrumented = io as unknown as {
            writeAtomic(path: string, value: unknown): Promise<void>;
          };
          const persist = instrumented.writeAtomic.bind(io);
          const writing = Promise.withResolvers<void>();
          const writeGate = Promise.withResolvers<void>();
          const onAbort = () => writeGate.resolve();
          instrumented.writeAtomic = async (path, value) => {
            writes.push(path);
            if (writes.length === 2 && failure === "timeout") {
              // Pause the real second write until the registered deadline fires.
              writing.resolve();
              signal.addEventListener("abort", onAbort, { once: true });
              if (signal.aborted) writeGate.resolve();
              await writeGate.promise;
            }
            await persist(path, value);
            if (writes.length === 2 && failure === "persistence")
              throw new Error("Fixture post-write failure");
          };
          const deadline = failure === "timeout" ? registeredResponseDeadline(timeoutMs) : null;
          const pending = ask(io);
          let watchdog: ReturnType<typeof setTimeout> | undefined;
          const budget = new Promise<false>((resolve) => {
            watchdog = setTimeout(() => resolve(false), watchdogMs(6_500));
          });
          try {
            if (deadline) {
              expect(
                await Promise.race([
                  writing.promise.then(() => true),
                  pending.then(() => false),
                  budget,
                ]),
              ).toBe(true);
              deadline.advanceTo(499);
              expect(signal.aborted).toBe(false);
              expect(cancelled).toBe(false);
              deadline.advanceTo(500);
              expect(signal.aborted).toBe(true);
            }
            const result = await Promise.race([pending, budget]);
            deadline?.assertCleared();
            expect(result !== false && result.error?.code).toBe(
              failure === "timeout" ? "timeout" : "cache_unavailable",
            );
            if (delivery === "after settlement") {
              deliver(response);
              await Promise.race([cancellation.promise, budget]);
            }
            expect(cancelled).toBe(true);
            expect(signal.aborted).toBe(true);
            expect(readerAcquisitions).toBe(0);
            expect(bodyReads).toBe(0);
            expect(body.locked).toBe(false);
            // Cancellation really closes the queued nonempty stream.
            const reader = body.getReader();
            try {
              expect(await reader.read()).toEqual({ done: true, value: undefined });
            } finally {
              reader.releaseLock();
            }

            expect(requests).toEqual([endpoint + "/search?q=one"]);
            expect(result !== false && result.value).toBeNull();
            expect(result !== false && result.source).toMatchObject({
              requestSent: true,
              fromCache: false,
            });
            expect(writes).toHaveLength(2);
            expect(writes[1]).toBe(writes[0]);
            const admission = JSON.parse(await readFile(writes[1]!, "utf8"));
            expect(admission.nextStart).toBeGreaterThan(0);
            expect(admission.blockedUntil).toBe(0);
            // With no rate floor to wait out, a persistence failure releases admission too.
            expect(await admissionFree(root)).toBe(true);
            expect(await readdir(root)).not.toContain("responses");
          } finally {
            deadline?.restore();
            clearTimeout(watchdog);
            signal?.removeEventListener("abort", onAbort);
            writeGate.resolve();
            if (delivery === "after settlement") deliver(response);
            try {
              streamController.close();
            } catch {
              /* Already cancelled. */
            }
            await pending;
          }
        },
      );
    }
  }

  test.serial(
    "a stalled nonempty body times out, cancels its reader and does not cache",
    async () => {
      const timeoutMs = 500;
      const requests: string[] = [];
      let cancelled = false,
        bodyReads = 0,
        settled = false,
        signal!: AbortSignal;
      let acknowledgeRead!: () => void, acknowledgePersistence!: () => void;
      const bodyRead = new Promise<void>((resolve) => {
        acknowledgeRead = resolve;
      });
      const durable = new Promise<void>((resolve) => {
        acknowledgePersistence = resolve;
      });
      let streamController!: ReadableStreamDefaultController<Uint8Array>;
      const bytes = new TextEncoder().encode("{");
      const { io, root } = await setup(
        async (url, init) => {
          requests.push(url);
          signal = init.signal!;
          return new Response(
            new ReadableStream<Uint8Array>(
              {
                start(controller) {
                  streamController = controller;
                  controller.enqueue(bytes);
                },
                pull() {
                  bodyReads++;
                  acknowledgeRead();
                },
                cancel() {
                  cancelled = true;
                },
              },
              { highWaterMark: 0 },
            ),
          );
        },
        { timeoutMs },
      );
      const instrumented = io as unknown as {
        writeAtomic(path: string, value: unknown): Promise<void>;
      };
      const persist = instrumented.writeAtomic.bind(io);
      const writes: string[] = [];
      instrumented.writeAtomic = async (path, value) => {
        writes.push(path);
        await persist(path, value);
        if (writes.length === 2) acknowledgePersistence();
      };
      // Control only the actual registered transport callback. Admission and its
      // fsync/rename stay real; neither the clock start nor its budget changes.
      const nativeSet = setTimeout,
        nativeClear = clearTimeout;
      const deadline = registeredResponseDeadline();
      let pending: ReturnType<typeof ask> | undefined;
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      try {
        const budget = new Promise<false>((resolve) => {
          watchdog = nativeSet(() => resolve(false), watchdogMs(6_500));
        });
        pending = ask(io);
        void pending.then(() => {
          settled = true;
        });
        expect(
          await Promise.race([Promise.all([durable, bodyRead]).then(() => true), budget]),
        ).toBe(true);
        expect(writes).toHaveLength(2);
        expect(writes[1]).toBe(writes[0]);
        const admission = JSON.parse(await readFile(writes[1]!, "utf8"));
        expect(admission.nextStart).toBeGreaterThan(0);
        expect(admission.blockedUntil).toBe(0);
        expect(bodyReads).toBeGreaterThan(0);
        deadline.advanceTo(499);
        await Promise.resolve();
        expect(signal.aborted).toBe(false);
        expect(settled).toBe(false);
        expect(cancelled).toBe(false);
        deadline.advanceTo(500);
        const result = await Promise.race([pending, budget]);
        expect(result !== false && result.error?.code).toBe("timeout");
        expect(cancelled).toBe(true);
        expect(signal.aborted).toBe(true);
        expect(bodyReads).toBeGreaterThan(0);
        deadline.assertCleared();
        expect(requests).toEqual([endpoint + "/search?q=one"]);
        expect(result !== false && result.value).toBeNull();
        expect(result !== false && result.source).toMatchObject({
          requestSent: true,
          fromCache: false,
        });
        expect(await admissionFree(root)).toBe(true);
        expect(await readdir(root)).not.toContain("responses");
      } finally {
        nativeClear(watchdog);
        // Restore every global descriptor even if request cleanup itself fails.
        deadline.restore();
        try {
          streamController?.close();
        } catch {
          /* Already cancelled. */
        }
        await pending;
      }
    },
  );
});

describe("a crashed admission owner (#5252)", () => {
  const holder = fileURLToPath(new URL("./fixtures/admission-holder.mjs", import.meta.url));
  for (const runtime of ["bun", "node"] as const) {
    test(`a ${runtime} owner killed with SIGKILL leaves admission to the next process, with no file removed`, async () => {
      const root = await mkdtemp(join(tmpdir(), "brain-geo-crash-"));
      roots.push(root);
      let executable = process.execPath,
        entry = fileURLToPath(new URL("../src/server/io.ts", import.meta.url));
      if (runtime === "node") {
        const node = Bun.which("node");
        if (!node) throw new Error("The Node admission proof requires node");
        executable = node;
        const built = await Bun.build({
          entrypoints: [entry],
          target: "node",
          format: "esm",
          outdir: join(root, "node-build"),
          external: ["bun:sqlite"],
        });
        expect(built.success, built.logs.map(String).join("\n")).toBe(true);
        entry = built.outputs[0]!.path;
      }
      const owner = Bun.spawn(
        [executable, holder, entry, join(root, "admission"), join(root, "owner-cache")],
        { stdout: "pipe", stderr: "pipe" },
      );
      try {
        const reader = owner.stdout.getReader();
        let seen = "";
        while (!seen.includes("holding")) {
          const chunk = await reader.read();
          if (chunk.done)
            throw new Error(
              `Owner exited before holding admission: ${await new Response(owner.stderr).text()}`,
            );
          seen += new TextDecoder().decode(chunk.value);
        }
        reader.releaseLock();
        let requests = 0;
        const next = (admissionWaitMs: number) =>
          new GeoTransport(
            geoConfigSchema.parse({
              userAgent: "brain-geo-fixture/1.0",
              cacheDir: join(root, "next-cache"),
              minimumIntervalMs: 0,
              admissionWaitMs,
            }),
            {
              admissionDir: join(root, "admission"),
              fetchImpl: async () => {
                requests++;
                return Response.json({ places: ["Ithaca"] });
              },
            },
          );
        expect(
          (await ask(next(100), "while-held")).error?.code,
          `${runtime}_OWNER_HOLDS_ADMISSION`,
        ).toBe("admission_timeout");
        // The lock (`.lock.db`; `.lock` before #5252) and the state file. SQLite manages its own `-journal`.
        const before = (await readdir(join(root, "admission"))).filter((name) =>
          /\.(?:lock|lock\.db|json)$/.test(name),
        );
        expect(before, `${runtime}_OWNER_LEFT_LOCK_AND_STATE`).toHaveLength(2);
        owner.kill("SIGKILL");
        await owner.exited;
        expect(owner.signalCode, `${runtime}_OWNER_KILLED`).toBe("SIGKILL");
        const result = await ask(next(2_000), "after-crash");
        expect(result.error, `${runtime}_CRASHED_OWNER_RECLAIMED`).toBeNull();
        expect(result.source.requestSent).toBe(true);
        expect(requests).toBe(1);
        const after = await readdir(join(root, "admission"));
        expect(
          before.filter((name) => !after.includes(name)),
          `${runtime}_NO_FILE_REMOVED`,
        ).toEqual([]);
      } finally {
        owner.kill("SIGKILL");
        await owner.exited;
      }
    });
  }
});
