import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { GeoConfigInput, RoutingDataset, RoutingMode } from "../src/config.js";
import { tryAdmissionLock } from "../src/server/admission-lock.js";
import { GeoClient } from "../src/server/client.js";
import type { GeoRuntimeOptions } from "../src/server/io.js";
import { stalledPrimary, timeoutError } from "./helpers/stalled-primary.js";

// Concurrent fallback cases own distinct roots. Keep each alive until its last replay.
const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function setup(
  fetchImpl: GeoRuntimeOptions["fetchImpl"],
  routing: GeoConfigInput["routing"],
  extra: GeoConfigInput = {},
) {
  const root = await mkdtemp(join(tmpdir(), "brain-geo-route-"));
  roots.push(root);
  const runtime = { fetchImpl, admissionDir: join(root, "admission") };
  return {
    geo: new GeoClient(
      {
        userAgent: "brain-geo-fixture/1.0",
        cacheDir: root,
        minimumIntervalMs: 0,
        routing,
        ...extra,
      },
      runtime,
    ),
    runtime,
  };
}
async function client(
  fetchImpl: GeoRuntimeOptions["fetchImpl"],
  routing: GeoConfigInput["routing"],
  extra: GeoConfigInput = {},
) {
  return (await setup(fetchImpl, routing, extra)).geo;
}
const points = [
  { lat: 38.36, lon: 20.71 },
  { lat: 38.37, lon: 20.72 },
];
const dataset = (mode: RoutingMode): RoutingDataset => ({
  url: `https://route.example.invalid/${mode}/route/v1`,
  profile: "driving",
  preparedMode: mode,
  dataset: `fixture prepared ${mode}`,
  verification: `Recorded fixture prepared with the ${mode} routing dataset.`,
});
const reply = {
  code: "Ok",
  waypoints: [
    { location: [20.711, 38.361], name: "First stop", distance: 10 },
    { location: [20.721, 38.371], name: "Last stop", distance: 15 },
  ],
  routes: [
    {
      geometry: {
        type: "LineString",
        coordinates: [
          [20.711, 38.361],
          [20.716, 38.366],
          [20.721, 38.371],
        ],
      },
      distance: 1_667,
      duration: 60,
      legs: [{ distance: 1_667, duration: 60 }],
    },
  ],
};
const eligible = { enabled: true, noncommercialLightUse: true };
const footDemo = "https://routing.openstreetmap.de/routed-foot/route/v1";
const footUrls = [dataset("foot").url, footDemo].map(
  (endpoint) =>
    endpoint +
    "/driving/20.71,38.36;20.72,38.37?geometries=geojson&overview=full&steps=false&alternatives=false",
);

/**
 * Instance-local latency observation; retain the real fsync/rename writer.
 * Kept real time (#3332): the second admission write runs after dispatch, while
 * the transport's real deadline timer is armed, so the latency itself is the
 * stimulus. A barrier would order the steps but spend none of that deadline.
 */
function delayAdmissionWrites(geo: GeoClient, delayMs: number, admissionDir: string) {
  const instrumented = (
    geo as unknown as { transport: { writeAtomic(path: string, value: unknown): Promise<void> } }
  ).transport;
  const original = instrumented.writeAtomic;
  const writes = new Map<string, number>(),
    delayed: string[] = [];
  instrumented.writeAtomic = async (path, value) => {
    const count = (writes.get(path) ?? 0) + 1;
    writes.set(path, count);
    const admission = dirname(path) === admissionDir;
    if (admission && count === 2) await Bun.sleep(delayMs);
    await original.call(instrumented, path, value);
    if (admission && count === 2) delayed.push(path);
  };
  return {
    writes,
    delayed,
    restore() {
      instrumented.writeAtomic = original;
    },
  };
}

describe("configured OSRM routing and explicit demo fallback", () => {
  test("configured primary wins, preserves requested/snapped stops and reports the actual dataset", async () => {
    const urls: string[] = [],
      primary = dataset("foot");
    const geo = await client(
      async (url) => {
        urls.push(url);
        return Response.json(reply);
      },
      { endpoints: { foot: primary }, demo: eligible },
    );
    const result = await geo.route(points, "foot");
    expect(result).toMatchObject({
      status: "ok",
      error: null,
      request: { mode: "foot", points },
      value: {
        kind: "calculated",
        unknown: [],
        method: {
          distance: "provider_route_network",
          duration: "provider_estimate",
          geometry: "provider_geojson_full",
        },
      },
      attribution: [
        {
          text: "© OpenStreetMap contributors (ODbL)",
          url: "https://www.openstreetmap.org/copyright",
        },
      ],
    });
    expect(result.warnings).toEqual([expect.stringContaining("planning estimates")]);
    expect(result.value!.geometry).toEqual([
      [
        { lat: 38.361, lon: 20.711, time: null, elevation_m: null },
        { lat: 38.366, lon: 20.716, time: null, elevation_m: null },
        { lat: 38.371, lon: 20.721, time: null, elevation_m: null },
      ],
    ]);
    expect(result.value!.waypoints).toEqual([
      {
        requested: points[0],
        snapped: { lat: 38.361, lon: 20.711 },
        name: "First stop",
        snapDistanceM: 10,
      },
      {
        requested: points[1],
        snapped: { lat: 38.371, lon: 20.721 },
        name: "Last stop",
        snapDistanceM: 15,
      },
    ]);
    expect(result.value!.measurements).toEqual({
      distance: { value: 1_667, unit: "m" },
      duration: { value: 60, unit: "s" },
    });
    expect(result.source).toMatchObject({
      endpoint: primary.url,
      service: "osrm",
      fromCache: false,
      transfer: { data: "coordinates", sent: true },
      dataset: {
        name: primary.dataset,
        preparedMode: "foot",
        profile: "driving",
        verification: primary.verification,
      },
      fallback: { used: false, reason: null, primaryEndpoint: primary.url },
    });
    expect(result.attempts).toEqual([
      { endpoint: primary.url, fromCache: false, requestSent: true, error: null },
    ]);
    expect(new URL(urls[0]!).pathname).toBe("/foot/route/v1/driving/20.71,38.36;20.72,38.37");
    expect(Object.fromEntries(new URL(urls[0]!).searchParams)).toEqual({
      geometries: "geojson",
      overview: "full",
      steps: "false",
      alternatives: "false",
    });
    const cached = await geo.route(points, "foot");
    expect(cached.value).toEqual(result.value);
    expect(cached.attempts).toEqual([
      { endpoint: primary.url, fromCache: true, requestSent: false, error: null },
    ]);
    expect(cached.source).toMatchObject({
      fromCache: true,
      dataset: { preparedMode: "foot" },
      fallback: { used: false },
      transfer: { sent: false },
    });
    expect(urls).toHaveLength(1);
  });

  test("legs follow requested stops and keep zero, absent and invalid measurements distinct", async () => {
    const stops = [points[0]!, { lat: 38.365, lon: 20.715 }, points[1]!];
    const first = {
      ...reply.routes[0],
      distance: -1,
      duration: "120",
      legs: [{ distance: 0, duration: -1 }, { duration: 0 }],
    };
    const alternative = { ...first, distance: 250, duration: 100 };
    const geo = await client(
      async () =>
        Response.json({
          code: "Ok",
          waypoints: [reply.waypoints[0], { location: [20.716, 38.366] }, reply.waypoints[1]],
          routes: [first, alternative, alternative],
        }),
      { endpoints: { car: dataset("car") } },
    );
    const result = await geo.route(stops, "car");
    expect(result.status).toBe("partial");
    const route = result.value!;
    expect(route.legs).toEqual([
      { index: 0, from: stops[0], to: stops[1], distanceM: 0, durationS: null },
      { index: 1, from: stops[1], to: stops[2], distanceM: null, durationS: 0 },
    ]);
    expect(route.waypoints[1]).toEqual({
      requested: stops[1],
      snapped: { lat: 38.366, lon: 20.716 },
      name: "",
      snapDistanceM: null,
    });
    expect(route.measurements).toEqual({
      distance: { value: null, unit: "m" },
      duration: { value: null, unit: "s" },
    });
    expect(route.unknown.map((u) => u.field).sort()).toEqual([
      "distance",
      "duration",
      "legs.0.durationS",
      "legs.1.distanceM",
      "waypoints.1.snapDistanceM",
    ]);
    for (const entry of route.unknown) expect(entry.reason).toBe("provider_missing_or_invalid");
    route.legs[0]!.to.lat = 0;
    route.legs[1]!.from.lon = 0;
    route.waypoints[1]!.requested.lat = 1;
    expect(result.request.points).toEqual(stops);
  });

  test("malformed route shapes are rejected and never cached over a valid retry", async () => {
    const route = reply.routes[0]!;
    const badReplies = [
      { routes: [] },
      { routes: Array(4).fill(route) },
      { routes: [{ ...route, legs: [] }] },
      { routes: [{ ...route, legs: [...route.legs, ...route.legs] }] },
      { routes: [{ ...route, geometry: { ...route.geometry, type: "Polygon" } }] },
      { routes: [{ ...route, geometry: { ...route.geometry, coordinates: [[0, 0]] } }] },
      { waypoints: reply.waypoints.slice(1) },
      { waypoints: [reply.waypoints[0], { location: [0, 91] }] },
      { waypoints: [reply.waypoints[0], { location: [0, 0], distance: -1 }] },
    ];
    let requests = 0;
    const geo = await client(async () => Response.json({ ...reply, ...badReplies[requests++] }), {
      endpoints: { car: dataset("car") },
    });
    for (const bad of badReplies) {
      expect(await geo.route(points, "car"), JSON.stringify(bad)).toMatchObject({
        status: "error",
        error: { code: "bad_response" },
        value: null,
        source: { fromCache: false, requestSent: true },
      });
    }
    expect(await geo.route(points, "car")).toMatchObject({
      status: "ok",
      source: { fromCache: false },
    });
    expect(requests).toBe(badReplies.length + 1);
  });

  test("disabled demo emits zero public traffic after a genuine primary failure", async () => {
    const urls: string[] = [];
    const geo = await client(
      async (url) => {
        urls.push(url);
        throw new Error("offline");
      },
      { endpoints: { car: dataset("car") }, demo: { enabled: false, noncommercialLightUse: true } },
    );
    const result = await geo.route(points, "car");
    expect(result.error).toMatchObject({ code: "network" });
    expect(urls).toHaveLength(1);
    expect(result.attempts).toHaveLength(1);
    expect(new URL(urls[0]!).hostname).toBe("route.example.invalid");
  });

  test("eligible bounded fallback and its cached result retain source, cause and transfer attempts", async () => {
    const urls: string[] = [];
    const geo = await client(
      async (url) => {
        urls.push(url);
        return new URL(url).hostname === "route.example.invalid"
          ? new Response("down", { status: 503 })
          : Response.json(reply);
      },
      { endpoints: { bike: dataset("bike") }, demo: eligible },
    );
    const result = await geo.route(points, "bike");
    expect(result.value!.geometry[0]).toHaveLength(3);
    expect(result.source).toMatchObject({
      endpoint: "https://routing.openstreetmap.de/routed-bike/route/v1",
      dataset: { preparedMode: "bike", profile: "driving" },
      fallback: { used: true, reason: "http", primaryEndpoint: dataset("bike").url },
      transfer: { sent: true },
    });
    expect(result.attempts).toHaveLength(2);
    expect(result.attribution.map((a) => a.url)).toEqual([
      "https://www.openstreetmap.org/copyright",
      "https://www.openstreetmap.org/fixthemap",
      "https://www.fossgis.de/arbeitsgruppen/osm-server/nutzungsbedingungen/",
    ]);
    expect(result.warnings).toContainEqual(expect.stringContaining("no availability"));
    expect(result.warnings).toContainEqual(expect.stringContaining("demo fallback"));
    const cached = await geo.route(points, "bike");
    expect(cached.source).toMatchObject({
      fromCache: true,
      fallback: { used: true },
      dataset: { preparedMode: "bike" },
      transfer: { sent: false },
    });
    expect(cached.attempts.map((a) => a.requestSent)).toEqual([true, false]);
    expect(cached.source!.fetchedAt).toBe(result.source!.fetchedAt);
    expect(urls.filter((u) => new URL(u).hostname === "routing.openstreetmap.de")).toHaveLength(1);
  });

  test("verified car, foot and bike presets select distinct prepared endpoints with the same URL profile", async () => {
    for (const mode of ["car", "foot", "bike"] as const) {
      const urls: string[] = [];
      const geo = await client(
        async (url) => {
          urls.push(url);
          return Response.json(reply);
        },
        { demo: eligible },
      );
      const result = await geo.route(points, mode);
      expect(result.value!.geometry[0]).toHaveLength(3);
      expect(new URL(urls[0]!).pathname).toBe(
        `/routed-${mode}/route/v1/driving/20.71,38.36;20.72,38.37`,
      );
      expect(result.source!.dataset).toMatchObject({
        preparedMode: mode,
        name: "FOSSGIS " + mode,
        profile: "driving",
      });
      expect(result.source!.endpoint).toBe(
        "https://routing.openstreetmap.de/routed-" + mode + "/route/v1",
      );
      expect(result.source!.fallback).toMatchObject({
        used: true,
        reason: "primary_not_configured",
        primaryEndpoint: null,
      });
    }
  });

  test("missing capability, mismatched prepared mode and ineligible demo give no fabricated route or request", async () => {
    let requests = 0;
    for (const [routing, mode, code] of [
      [{}, "foot", "disabled"],
      [{ endpoints: { car: dataset("car") } }, "foot", "capability"],
      [{ endpoints: { foot: dataset("car") }, demo: eligible }, "foot", "capability"],
      [{ demo: { enabled: true, noncommercialLightUse: false } }, "foot", "ineligible"],
      [
        {
          endpoints: {
            foot: {
              ...dataset("foot"),
              url: "https://routing.openstreetmap.de/routed-car/route/v1",
            },
          },
          demo: eligible,
        },
        "foot",
        "capability",
      ],
      [
        {
          endpoints: {
            foot: {
              ...dataset("foot"),
              url: "https://routing.openstreetmap.de/routed-foot/route/v1",
              profile: "foot",
            },
          },
          demo: eligible,
        },
        "foot",
        "capability",
      ],
      [
        {
          endpoints: {
            foot: {
              ...dataset("foot"),
              url: "https://routing.openstreetmap.de/routed-foot/route/v1",
            },
          },
        },
        "foot",
        "ineligible",
      ],
    ] as const) {
      const geo = await client(async () => {
        requests++;
        return Response.json(reply);
      }, routing);
      const result = await geo.route(points, mode);
      expect(result).toMatchObject({
        status: code === "disabled" ? "disabled" : "error",
        error: { code },
        value: null,
        attempts: [],
        source: null,
      });
    }
    expect(requests).toBe(0);
  });

  test("no-route differs from no-segment, invalid input and disabled dataset; only genuine no-route caches", async () => {
    for (const [serviceCode, code] of [
      ["NoRoute", null],
      ["NoSegment", "no_segment"],
      ["InvalidQuery", "input"],
      ["DisabledDataset", "capability"],
    ] as const) {
      let requests = 0;
      const geo = await client(
        async () => {
          requests++;
          return Response.json({ code: serviceCode }, { status: 400 });
        },
        { endpoints: { car: dataset("car") } },
      );
      const result = await geo.route(points, "car");
      if (code === null) {
        expect(result).toMatchObject({ status: "no_route", value: null, error: null });
        expect((await geo.route(points, "car")).source!.fromCache).toBe(true);
        expect(requests).toBe(1);
      } else {
        expect(result.error).toMatchObject({ code, serviceCode });
        await geo.route(points, "car");
        expect(requests).toBe(2);
      }
    }
  });

  test("input, unsupported services and missing segments never authorize a public retry", async () => {
    for (const [serviceCode, code] of [
      ["InvalidValue", "input"],
      ["InvalidQuery", "input"],
      ["InvalidUrl", "input"],
      ["TooBig", "input"],
      ["InvalidService", "capability"],
      ["InvalidVersion", "capability"],
      ["NotImplemented", "capability"],
      ["NoSegment", "no_segment"],
    ] as const) {
      const urls: string[] = [];
      const geo = await client(
        async (url) => {
          urls.push(url);
          return Response.json({ code: serviceCode }, { status: 404 });
        },
        { endpoints: { foot: dataset("foot") }, demo: eligible },
      );
      const result = await geo.route(points, "foot");
      expect(urls).toEqual([footUrls[0]!]);
      expect(result).toMatchObject({
        status: "error",
        value: null,
        error: { code, serviceCode, httpStatus: 404 },
        source: { endpoint: dataset("foot").url, fallback: { used: false } },
        attempts: [{ error: { code, serviceCode } }],
      });
    }
  });

  test("an ineligible fallback discloses the failed primary without sending points again", async () => {
    const urls: string[] = [];
    const primary = dataset("foot");
    const geo = await client(
      async (url) => {
        urls.push(url);
        return new Response("down", { status: 408 });
      },
      { endpoints: { foot: primary }, demo: { enabled: true, noncommercialLightUse: false } },
    );
    const result = await geo.route(points, "foot");
    expect(urls).toEqual([footUrls[0]!]);
    expect(result).toMatchObject({
      status: "error",
      error: { code: "ineligible" },
      value: null,
      source: { endpoint: primary.url, transfer: { data: "coordinates", sent: true } },
      attempts: [{ endpoint: primary.url, error: { code: "http", httpStatus: 408 } }],
    });
    expect(result.warnings).toEqual([expect.stringContaining("fallback is ineligible")]);
  });

  test("admission/denial and no-route never escape to another service, even with cached demo data", async () => {
    for (const status of [401, 403, 429]) {
      const urls: string[] = [];
      const geo = await client(
        async (url) => {
          urls.push(url);
          return new Response("denied", { status });
        },
        { endpoints: { car: dataset("car") }, demo: eligible },
      );
      expect((await geo.route(points, "car")).error).toMatchObject({
        code: "admission_denied",
        httpStatus: status,
      });
      expect(urls).toHaveLength(1);
    }
    const urls: string[] = [];
    const geo = await client(
      async (url) => {
        urls.push(url);
        return Response.json({ code: "NoRoute" });
      },
      { endpoints: { car: dataset("car") }, demo: eligible },
    );
    expect((await geo.route(points, "car")).status).toBe("no_route");
    expect(urls).toHaveLength(1);
    const calls: string[] = [];
    let primaryCalls = 0;
    const cachedDemo = await client(
      async (url) => {
        calls.push(url);
        if (new URL(url).hostname === "route.example.invalid")
          return new Response("primary unavailable/denied", {
            status: ++primaryCalls === 1 ? 503 : 429,
          });
        return Response.json(reply);
      },
      { endpoints: { bike: dataset("bike") }, demo: eligible },
    );
    const seeded = await cachedDemo.route(points, "bike");
    expect(seeded.value!.geometry[0]).toHaveLength(3);
    expect(seeded.source!.fallback.used).toBe(true);
    expect((await cachedDemo.route(points, "bike")).error).toMatchObject({
      code: "admission_denied",
    });
    expect(calls).toHaveLength(3);
    expect(calls.filter((u) => new URL(u).hostname === "routing.openstreetmap.de")).toHaveLength(1);
  });

  test("missing duration remains unknown while real zero distances and durations remain zero", async () => {
    const zero = structuredClone(reply);
    zero.routes[0]!.distance = 0;
    zero.routes[0]!.duration = 0;
    zero.routes[0]!.legs[0] = { distance: 0, duration: 0 };
    const known = await client(async () => Response.json(zero), {
      endpoints: { car: dataset("car") },
    });
    expect((await known.route(points, "car")).value!.measurements).toEqual({
      distance: { value: 0, unit: "m" },
      duration: { value: 0, unit: "s" },
    });
    const unknown = await client(
      async () => Response.json({ ...reply, routes: [{ ...reply.routes[0], duration: null }] }),
      { endpoints: { car: dataset("car") } },
    );
    const result = await unknown.route(points, "car");
    expect(result.status).toBe("partial");
    expect(result.value!.measurements.duration.value).toBeNull();
    expect(result.value!.unknown).toContainEqual({
      field: "duration",
      reason: "provider_missing_or_invalid",
    });
  });

  // Immediate replies prove classification even with slow real persistence.
  // Only the separate stalled request below proves the transport deadline.
  for (const admissionDelayMs of [0, 150]) {
    for (const failure of [
      {
        name: "malformed geometry",
        code: "bad_response",
        reason: "bad_response",
        serviceCode: undefined,
        response: () =>
          Response.json({
            ...reply,
            routes: [
              {
                ...reply.routes[0],
                geometry: {
                  type: "LineString",
                  coordinates: [
                    [0, 91],
                    [0, 0],
                  ],
                },
              },
            ],
          }),
      },
      {
        name: "DisabledDataset",
        code: "capability",
        reason: "DisabledDataset",
        serviceCode: "DisabledDataset",
        response: () => Response.json({ code: "DisabledDataset" }, { status: 400 }),
      },
    ] as const)
      test.concurrent(`${failure.name} keeps classification and exactly one matching fallback after ${admissionDelayMs}ms persistence`, async () => {
        const urls: string[] = [],
          primary = dataset("foot");
        const { geo, runtime } = await setup(
          async (url) => {
            urls.push(url);
            return new URL(url).hostname === "route.example.invalid"
              ? failure.response()
              : Response.json(reply);
          },
          { endpoints: { foot: primary }, demo: eligible },
          { timeoutMs: 5_000 },
        );
        const persistence = delayAdmissionWrites(geo, admissionDelayMs, runtime.admissionDir);
        try {
          const result = await geo.route(points, "foot");
          expect(result.attempts[0]?.error?.code, "OSRM_PRIMARY_CLASSIFICATION").toBe(failure.code);
          expect(result.attempts[0]?.error?.serviceCode).toBe(failure.serviceCode);
          expect(result.value, "OSRM_CLASSIFIED_NONEMPTY_FALLBACK").not.toBeNull();
          expect(result.value!.geometry[0]).toHaveLength(3);
          expect(
            result.value!.geometry.map((section) => section.map((p) => [p.lon, p.lat])),
          ).toEqual([reply.routes[0]!.geometry.coordinates]);
          expect(urls).toHaveLength(2);
          expect(urls, "OSRM_ORDERED_EXACTLY_ONCE_FALLBACK").toEqual(footUrls);
          expect(
            result.attempts.map((a) => ({
              endpoint: a.endpoint,
              fromCache: a.fromCache,
              requestSent: a.requestSent,
            })),
          ).toEqual([
            { endpoint: primary.url, fromCache: false, requestSent: true },
            { endpoint: footDemo, fromCache: false, requestSent: true },
          ]);
          expect(result.attempts[1]!.error).toBeNull();
          expect(result.error).toBeNull();
          expect(result.source).toMatchObject({
            endpoint: footDemo,
            fromCache: false,
            dataset: { preparedMode: "foot", profile: "driving" },
            fallback: { used: true, primaryEndpoint: primary.url, reason: failure.reason },
            transfer: { data: "coordinates", sent: true },
          });
          expect(persistence.delayed, "OSRM_REAL_ADMISSION_WRITES_COMPLETED").toHaveLength(2);
          for (const path of persistence.delayed) {
            expect(persistence.writes.get(path)).toBe(2);
            expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ blockedUntil: 0 });
          }
          const files = await readdir(runtime.admissionDir);
          expect(files.filter((name) => name.endsWith(".lock"))).toEqual([]);
          const locks = files.filter((name) => name.endsWith(".lock.db"));
          expect(locks).toHaveLength(2);
          for (const file of locks) {
            const lock = await tryAdmissionLock(join(runtime.admissionDir, file));
            lock?.release();
            expect(lock).toBeDefined();
          }
        } finally {
          persistence.restore();
        }
      });
  }

  for (const stallFallback of [false, true]) {
    const title = stallFallback
      ? "a stalled OSRM demo has its own deadline and reports both timeouts"
      : "a genuinely stalled primary observes abort and one matching fallback settles within a bounded watchdog";
    test.serial(title, async () => {
      const primary = dataset("foot");
      const stall = stalledPrimary("OSRM", stallFallback ? undefined : () => Response.json(reply));
      const geo = await client(
        stall.fetchImpl,
        { endpoints: { foot: primary }, demo: eligible },
        { timeoutMs: stall.timeoutMs },
      );
      const result = await stall.run(() => geo.route(points, "foot"));
      expect(
        stall.requests.map((r) => r.url),
        "OSRM_TIMEOUT_EXACTLY_ONCE_ENDPOINT_ORDER",
      ).toEqual(footUrls);
      expect(result.request, "OSRM_TIMEOUT_REQUEST").toEqual({ mode: "foot", points });
      expect(result.attempts, "OSRM_TIMEOUT_ATTEMPTS").toEqual([
        { endpoint: primary.url, fromCache: false, requestSent: true, error: timeoutError },
        {
          endpoint: footDemo,
          fromCache: false,
          requestSent: true,
          error: stallFallback ? timeoutError : null,
        },
      ]);
      expect(result.source, "OSRM_TIMEOUT_SOURCE").toMatchObject({
        service: "osrm",
        endpoint: footDemo,
        fromCache: false,
        dataset: { preparedMode: "foot", profile: "driving" },
        fallback: { used: true, reason: "timeout", primaryEndpoint: primary.url },
        transfer: { data: "coordinates", sent: true },
      });
      if (stallFallback) {
        expect(result, "OSRM_TIMEOUT_EXHAUSTED").toMatchObject({
          status: "error",
          error: timeoutError,
          value: null,
          attribution: [],
        });
        return;
      }
      expect(result, "OSRM_TIMEOUT_RECOVERED").toMatchObject({ status: "ok", error: null });
      expect(result.warnings, "OSRM_TIMEOUT_DISCLOSURE").toContain(
        "Using the explicitly enabled FOSSGIS demo fallback.",
      );
      expect(result.value, "OSRM_TIMEOUT_NONEMPTY_FALLBACK").not.toBeNull();
      expect(result.value!.geometry[0]).toHaveLength(3);
      expect(
        result.value!.geometry.map((section) => section.map((p) => [p.lon, p.lat])),
        "OSRM_TIMEOUT_GEOMETRY",
      ).toEqual([reply.routes[0]!.geometry.coordinates]);
    });
  }

  test("a failing demo used as the configured endpoint is not retried as its own fallback", async () => {
    let requests = 0;
    const geo = await client(
      async () => {
        requests++;
        return new Response("down", { status: 503 });
      },
      {
        endpoints: {
          foot: {
            ...dataset("foot"),
            url: "https://routing.openstreetmap.de/routed-foot/route/v1",
          },
        },
        demo: eligible,
      },
    );
    expect((await geo.route(points, "foot")).error).toMatchObject({
      code: "http",
      httpStatus: 503,
    });
    expect(requests).toBe(1);
  });

  test("failure of both primary and demo stops after two attempts with no fabricated geometry", async () => {
    const urls: string[] = [];
    const geo = await client(
      async (url) => {
        urls.push(url);
        return Response.json({ code: "Unexpected" });
      },
      { endpoints: { foot: dataset("foot") }, demo: eligible },
    );
    const result = await geo.route(points, "foot");
    expect(urls).toHaveLength(2);
    expect(result.attempts).toHaveLength(2);
    expect(result.error).toMatchObject({ code: "bad_response" });
    expect(result.value).toBeNull();
    expect(result.request.points).toEqual(points);
  });

  test("changing a prepared dataset's identity cannot relabel an old cached route", async () => {
    const root = await mkdtemp(join(tmpdir(), "brain-geo-dataset-"));
    roots.push(root);
    let requests = 0;
    const runtime = {
      admissionDir: join(root, "admission"),
      fetchImpl: async () => {
        requests++;
        return Response.json(reply);
      },
    };
    for (const name of ["prepared foot dataset one", "prepared foot dataset two"]) {
      const geo = new GeoClient(
        {
          userAgent: "brain-geo-fixture/1.0",
          cacheDir: root,
          minimumIntervalMs: 0,
          routing: { endpoints: { foot: { ...dataset("foot"), dataset: name } } },
        },
        runtime,
      );
      expect((await geo.route(points, "foot")).source).toMatchObject({
        fromCache: false,
        dataset: { name },
      });
    }
    expect(requests).toBe(2);
  });

  test("invalid requested coordinates and size refuse before transferring any points", async () => {
    let requests = 0;
    const geo = await client(
      async () => {
        requests++;
        return Response.json(reply);
      },
      { endpoints: { car: dataset("car") }, demo: eligible },
    );
    for (const input of [
      [],
      [points[0]!],
      Array.from({ length: 101 }, () => points[0]!),
      [{ lat: 91, lon: 0 }, points[1]!],
    ]) {
      expect((await geo.route(input, "car")).error).toMatchObject({ code: "input" });
    }
    expect(requests).toBe(0);
  });

  test("a caller changing its input while the primary waits cannot change fallback coordinates", async () => {
    const input = structuredClone(points),
      urls: string[] = [];
    const geo = await client(
      async (url) => {
        urls.push(url);
        if (new URL(url).hostname === "route.example.invalid") {
          input[0]!.lon = 42;
          return new Response("unavailable", { status: 503 });
        }
        return Response.json(reply);
      },
      { endpoints: { foot: dataset("foot") }, demo: eligible },
    );
    const result = await geo.route(input, "foot");
    expect(new URL(urls[1]!).pathname).toBe(
      "/routed-foot/route/v1/driving/20.71,38.36;20.72,38.37",
    );
    expect(result.request.points).toEqual(points);
  });
});
