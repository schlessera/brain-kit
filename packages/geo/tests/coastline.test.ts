import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clipLine,
  closeAgainstViewport,
  detailFor,
  prepare,
  prepareLand,
  signedArea,
  simplify,
  stitch,
  toleranceMetres,
  type BBox,
  type CoastlineRequest,
  type Coord,
} from "../src/coastline.js";
import { GeoClient } from "../src/server/client.js";
import { fetchCoastline } from "../src/server/coastline.js";
import {
  prepare as sdkPrepare,
  prepareLand as sdkPrepareLand,
  fetchCoastline as sdkFetch,
} from "../../ui-sdk/src/server/coastline.js";
import type { GeoConfigInput } from "../src/config.js";
import type { GeoRuntimeOptions } from "../src/server/io.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const endpoint = "https://coast.example.invalid/api/interpreter";
const request: CoastlineRequest = {
  bbox: [15.6, 38.2, 15.8, 38.32],
  widthPx: 330,
  detail: "streets",
};
const coastline: Coord[][] = [
  [
    [15.62, 38.21],
    [15.65, 38.24],
    [15.7, 38.3],
  ],
];
const ways = (lines = coastline) => ({
  elements: lines.map((line) => ({
    type: "way",
    geometry: line.map(([lon, lat]) => ({ lat, lon })),
  })),
});
async function setup(fetchImpl: GeoRuntimeOptions["fetchImpl"], extra: GeoConfigInput = {}) {
  const root = await mkdtemp(join(tmpdir(), "brain-geo-coast-"));
  roots.push(root);
  const config: GeoConfigInput = {
    userAgent: "brain-geo-fixture/1.0",
    cacheDir: root,
    minimumIntervalMs: 0,
    overpass: { enabled: true, endpoints: [endpoint] },
    ...extra,
  };
  const runtime = { fetchImpl, admissionDir: join(root, "admission") };
  return { config, runtime, geo: new GeoClient(config, runtime) };
}

describe("shared coastline client and SDK compatibility", () => {
  test("the SDK exports the actual shared implementation and every layer retains fetch/cache evidence", async () => {
    expect(sdkPrepare).toBe(prepare);
    expect(sdkPrepareLand).toBe(prepareLand);
    expect(sdkFetch).toBe(fetchCoastline);
    const roads: Coord[][] = [
      [
        [15.61, 38.26],
        [15.77, 38.26],
      ],
    ];
    const streets: Coord[][] = [
      [
        [15.73, 38.21],
        [15.73, 38.29],
      ],
    ];
    const bodies: string[] = [];
    const { geo, config, runtime } = await setup(
      async (_url, init) => {
        const body = new URLSearchParams(String(init.body)).get("data")!;
        bodies.push(body);
        return Response.json(
          ways(
            body.includes("motorway") ? roads : body.includes("residential") ? streets : coastline,
          ),
        );
      },
      { timeoutMs: 5_001 },
    );
    const result = await geo.coastline(request);
    const expected = {
      coastline,
      roads,
      streets,
      land: [],
      detail: "streets" as const,
      partial: false,
      toleranceM: 53,
      attribution: "© OpenStreetMap contributors",
    };
    expect(result.value).toEqual(expected);
    expect(result).toMatchObject({
      status: "ok",
      error: null,
      warnings: [],
      attribution: [
        {
          text: "© OpenStreetMap contributors (ODbL)",
          url: "https://www.openstreetmap.org/copyright",
        },
      ],
    });
    expect(result.queries.map((q) => q.layer)).toEqual(["coastline", "roads", "streets"]);
    expect(result.queries.map((q) => q.result.value?.lines)).toEqual([coastline, roads, streets]);
    const selectors = [
      '["natural"="coastline"]',
      '["highway"~"^(motorway|trunk|primary|secondary)$"]',
      '["highway"~"^(tertiary|unclassified|residential|living_street|pedestrian)$"]',
    ];
    expect(bodies).toEqual(
      selectors.map(
        (selector) =>
          `[out:json][timeout:6][maxsize:33554432];way${selector}(38.20000,15.60000,38.32000,15.80000);out geom;`,
      ),
    );
    const cached = await new GeoClient(config, runtime).coastline(request);
    expect(cached.value).toEqual(expected);
    expect(cached.queries.map((q) => q.layer)).toEqual(["coastline", "roads", "streets"]);
    for (const [i, query] of result.queries.entries()) {
      expect(query.result).toMatchObject({
        status: "ok",
        error: null,
        source: { endpoint, fromCache: false, transfer: { sent: true, data: "query_geometry" } },
        attempts: [{ endpoint, requestSent: true, fromCache: false, error: null }],
      });
      expect(cached.queries[i]!.result).toMatchObject({
        source: {
          endpoint,
          fromCache: true,
          transfer: { sent: false, data: "query_geometry" },
          fetchedAt: query.result.source!.fetchedAt,
        },
        attempts: [{ endpoint, requestSent: false, fromCache: true, error: null }],
      });
    }
    expect(bodies).toHaveLength(3);
  });

  test("automatic layers change at eight and forty metres per pixel and cache empty replies", async () => {
    // At the equator 0.1 degrees spans 11,132 m.
    for (const [widthPx, toleranceM, detail, layers] of [
      [1392, 8, "streets", ["coastline", "roads", "streets"]],
      [1237, 9, "roads", ["coastline", "roads"]],
      [278, 40, "roads", ["coastline", "roads"]],
      [272, 41, "coast", ["coastline"]],
    ] as const) {
      let requests = 0;
      const { geo } = await setup(async () => {
        requests++;
        return Response.json({ elements: [] });
      });
      const view: CoastlineRequest = { bbox: [0, -1, 0.1, 1], widthPx };
      const result = await geo.coastline(view);
      expect(result).toMatchObject({
        status: "no_match",
        error: null,
        value: {
          toleranceM,
          detail,
          partial: false,
          coastline: [],
          roads: [],
          streets: [],
          land: [],
        },
      });
      expect(result.queries.map((q) => q.layer)).toEqual([...layers]);
      const cached = await geo.coastline(view);
      expect(cached.status).toBe("no_match");
      expect(cached.queries.map((q) => q.result.source?.fromCache)).toEqual(layers.map(() => true));
      expect(requests).toBe(layers.length);
    }
  });

  test("a failed coast can leave usable roads and a distinct fallback source for streets", async () => {
    const fallback = "https://alternate.example.invalid/api/interpreter";
    const urls: string[] = [];
    const { geo } = await setup(
      async (url, init) => {
        urls.push(url);
        const body = new URLSearchParams(String(init.body)).get("data")!;
        if (body.includes("coastline") || (body.includes("residential") && url === endpoint))
          return new Response("down", { status: 503 });
        return Response.json(ways());
      },
      { overpass: { enabled: true, endpoints: [endpoint, fallback] } },
    );
    const result = await geo.coastline(request);
    expect(urls).toEqual([endpoint, fallback, endpoint, endpoint, fallback]);
    expect(result).toMatchObject({
      status: "partial",
      error: null,
      value: { coastline: [], roads: coastline, streets: coastline, partial: true },
      source: {
        endpoint: fallback,
        fallback: { used: true, reason: "http", primaryEndpoint: endpoint },
      },
    });
    expect(
      result.queries.map((q) => [q.layer, q.result.status, q.result.source?.endpoint]),
    ).toEqual([
      ["coastline", "error", fallback],
      ["roads", "ok", endpoint],
      ["streets", "ok", fallback],
    ]);
    expect(result.queries[2]!.result.attempts).toMatchObject([
      { endpoint, error: { code: "http", httpStatus: 503 } },
      { endpoint: fallback, error: null },
    ]);
    expect(result.warnings).toContainEqual(expect.stringContaining("Overpass fallback"));
    expect(result.warnings).toContainEqual(expect.stringContaining("geometry is partial"));
  });

  test("the legacy wrapper keeps its exact geometry shape and canonical endpoint/cache settings", async () => {
    const urls: string[] = [];
    const { geo, config, runtime } = await setup(async (url) => {
      urls.push(url);
      return Response.json(ways());
    });
    const result = await geo.coastline({ ...request, detail: "coast" });
    const legacy = await sdkFetch(
      { ...request, detail: "coast" },
      {
        enabled: true,
        url: "https://unused.example.invalid",
        userAgent: "unused",
        geo: config,
        fetchImpl: runtime.fetchImpl,
        admissionDir: runtime.admissionDir,
      },
    );
    expect(legacy).toStrictEqual({
      coastline,
      roads: [],
      streets: [],
      land: [],
      detail: "coast",
      partial: false,
      toleranceM: 53,
      attribution: "© OpenStreetMap contributors",
    });
    expect(legacy).toEqual(result.value!);

    expect(urls).toEqual([endpoint]);
    const disabled = await sdkFetch(request, {
      enabled: false,
      url: endpoint,
      userAgent: "unused",
      geo: config,
      fetchImpl: runtime.fetchImpl,
    });
    expect(disabled).toEqual({
      attribution: "© OpenStreetMap contributors",
      coastline: [],
      roads: [],
      streets: [],
      land: [],
      detail: "coast",
      partial: false,
      toleranceM: 0,
    });
    expect(urls).toEqual([endpoint]);
  });

  test("a genuine failed layer retains good coastline and permits later layers without a fabricated complete result", async () => {
    let count = 0;
    const { geo } = await setup(async () => {
      count++;
      return count === 2 ? new Response("down", { status: 503 }) : Response.json(ways());
    });
    const result = await geo.coastline(request);
    expect(result.value!.coastline).toHaveLength(1);
    expect(result.value!.streets).toHaveLength(1);
    expect(result.value!.roads).toEqual([]);
    expect(result).toMatchObject({ status: "partial", value: { partial: true }, error: null });
    expect(result.queries[1]!.result.error).toMatchObject({ code: "http", httpStatus: 503 });
    expect(count).toBe(3);
    const retry = await geo.coastline(request);
    expect(retry).toMatchObject({
      status: "ok",
      error: null,
      value: { partial: false, roads: coastline },
    });
    expect(retry.queries.map((q) => q.result.source?.fromCache)).toEqual([true, false, true]);
    expect(count).toBe(4);
  });

  test("admission denial stops all later layers and retains earlier geometry with its own source", async () => {
    let count = 0;
    const { geo } = await setup(async () => {
      count++;
      return count === 1
        ? Response.json(ways())
        : new Response("resource refusal", { status: 504 });
    });
    const result = await geo.coastline(request);
    expect(count).toBe(2);
    expect(result.value!.coastline).toHaveLength(1);
    expect(result).toMatchObject({
      status: "partial",
      value: { roads: [], streets: [], partial: true },
    });
    expect(result.queries.map((q) => q.layer)).toEqual(["coastline", "roads"]);
    expect(result.queries[1]!.result.error).toMatchObject({ code: "admission_denied" });
    expect(result.source!.fetchedAt).toBe(result.queries[0]!.result.source!.fetchedAt);
  });

  test("JSON resource refusal stops layers and repeats, while mixed malformed ways remain partial", async () => {
    let count = 0;
    const { geo } = await setup(async () => {
      count++;
      return Response.json({ elements: [], remark: "runtime error: Query run out of memory" });
    });
    expect(await geo.coastline(request)).toMatchObject({
      value: null,
      error: { code: "admission_denied" },
    });
    expect(count).toBe(1);
    expect(await geo.coastline(request)).toMatchObject({
      value: null,
      error: { code: "admission_denied" },
    });
    expect(count).toBe(1);
    const { geo: partial } = await setup(async () =>
      Response.json({
        elements: [
          ...ways().elements,
          { ...ways().elements[0], type: "node" },
          { type: "way", geometry: [{ lat: 38.2, lon: 15.7 }] },
          {
            type: "way",
            geometry: [
              { lat: "38.2", lon: 15.7 },
              { lat: 38.3, lon: 15.7 },
            ],
          },
          {
            type: "way",
            geometry: [
              { lat: 91, lon: 0 },
              { lat: 0, lon: 0 },
            ],
          },
        ],
      }),
    );
    const result = await partial.coastline({ ...request, detail: "coast" });
    expect(result.value!.coastline).toHaveLength(1);
    expect(result).toMatchObject({ status: "partial", value: { partial: true } });
    expect(result.queries[0]!.result).toMatchObject({
      status: "partial",
      counts: { input: 5, retained: 1, omitted: 4 },
      value: { lines: coastline, input: 5, omitted: 4 },
    });
    const cached = await partial.coastline({ ...request, detail: "coast" });
    expect(cached.queries[0]!.result).toMatchObject({
      status: "partial",
      counts: { input: 5, retained: 1, omitted: 4 },
      source: { fromCache: true },
    });
  });

  test("wide or invalid background requests never dispatch and do not alter the original bounds", async () => {
    let count = 0;
    const { geo } = await setup(async () => {
      count++;
      return Response.json(ways());
    });
    const wide: CoastlineRequest = { bbox: [0, 0, 6, 1], widthPx: 330 },
      original = JSON.stringify(wide);
    expect(await geo.coastline(wide)).toMatchObject({ value: null, error: { code: "input" } });
    expect(await geo.coastline({ bbox: [0, -91, 1, 1], widthPx: 330 })).toMatchObject({
      error: { code: "input" },
    });
    expect(await geo.coastline({ ...request, widthPx: 0 })).toMatchObject({
      error: { code: "input" },
    });
    for (const bbox of [
      [1, 0, 1, 1],
      [0, 1, 1, 1],
      [2, 0, 1, 1],
      [0, 2, 1, 1],
      [0, 0, 1, 5.001],
      [-181, 0, -179, 1],
      [179, 0, 181, 1],
      [0, 89, 1, 91],
    ] as const) {
      expect(await geo.coastline({ ...request, bbox: [...bbox] })).toMatchObject({
        status: "error",
        error: { code: "input" },
        value: null,
        source: null,
        queries: [],
      });
    }
    expect(await geo.coastline({ ...request, widthPx: 16_385 })).toMatchObject({
      error: { code: "input" },
      queries: [],
    });
    expect(count).toBe(0);
    expect(JSON.stringify(wide)).toBe(original);
    expect(
      await geo.coastline({ bbox: [15, 36, 20, 41], widthPx: 16_384, detail: "coast" }),
    ).toMatchObject({ status: "ok", value: { coastline } });
    expect(count).toBe(1);
  });

  test("all malformed geometry is an error and the legacy wrapper still returns empty partial paths", async () => {
    const { geo, config, runtime } = await setup(async () =>
      Response.json({
        elements: [
          {
            type: "way",
            geometry: [
              { lat: 91, lon: 0 },
              { lat: 0, lon: 0 },
            ],
          },
        ],
      }),
    );
    expect(await geo.coastline({ ...request, detail: "coast" })).toMatchObject({
      value: null,
      error: { code: "bad_response" },
    });
    expect(
      await fetchCoastline(
        { ...request, detail: "coast" },
        {
          enabled: true,
          url: endpoint,
          userAgent: "brain-geo-fixture/1.0",
          geo: config,
          fetchImpl: runtime.fetchImpl,
          admissionDir: runtime.admissionDir,
        },
      ),
    ).toEqual({
      coastline: [],
      land: [],
      roads: [],
      streets: [],
      detail: "coast",
      toleranceM: 53,
      attribution: "© OpenStreetMap contributors",
      partial: true,
    });
  });

  test("way and vertex limits count malformed entries without accepting or caching oversized geometry", async () => {
    for (const [elements, message] of [
      [Array(10_001).fill(ways().elements[0]), "Background reply exceeds 10,000 ways."],
      [
        [{ type: "way", geometry: Array(200_001).fill({ lat: 0, lon: "x" }) }],
        "Background reply exceeds 200,000 vertices.",
      ],
      [
        [{ type: "way", geometry: Array(200_001).fill({ lat: 0, lon: 0 }) }],
        "Background reply exceeds 200,000 vertices.",
      ],
      [
        [{ type: "way", geometry: Array(200_001).fill({ lat: 91, lon: 0 }) }],
        "Background reply exceeds 200,000 vertices.",
      ],
    ] as const) {
      let requests = 0;
      const { geo } = await setup(async () =>
        Response.json(++requests === 1 ? { elements } : ways()),
      );
      const view = { ...request, detail: "coast" } as const;
      expect(await geo.coastline(view)).toMatchObject({
        status: "error",
        value: null,
        error: { code: "response_limit", message, httpStatus: 200 },
      });
      expect(await geo.coastline(view)).toMatchObject({
        status: "ok",
        value: { coastline },
        source: { fromCache: false },
      });
      expect(requests).toBe(2);
    }
  });

  test("exactly ten thousand ways are accepted before clipping", async () => {
    const outside = ways([
      [
        [0, 0],
        [1, 1],
      ],
    ]).elements[0]!;
    const { geo } = await setup(async () =>
      Response.json({ elements: [...Array(9_999).fill(outside), ...ways().elements] }),
    );
    const result = await geo.coastline({ ...request, detail: "coast" });
    expect(result).toMatchObject({ status: "ok", error: null, value: { coastline } });
    expect(result.queries[0]!.result.value?.input).toBe(10_000);
  });

  test("malformed vertex structures count toward the limit before response validation", async () => {
    // Stay below the byte limit. No element alone exceeds the vertex budget.
    const malformed = { type: "node", geometry: Array(199_997).fill(null) };
    let requests = 0;
    const { geo } = await setup(async () =>
      Response.json({
        elements: [
          malformed,
          ...ways().elements,
          ...(++requests === 1 ? [{ type: "way", geometry: [null] }] : []),
        ],
      }),
    );
    const view = { ...request, detail: "coast" } as const;
    expect(await geo.coastline(view)).toMatchObject({
      value: null,
      error: {
        code: "response_limit",
        message: "Background reply exceeds 200,000 vertices.",
        httpStatus: 200,
      },
    });
    const boundary = await geo.coastline(view);
    expect(boundary).toMatchObject({
      status: "partial",
      value: { coastline },
      source: { fromCache: false },
    });
    expect(boundary.queries[0]!.result.counts).toEqual({ input: 2, retained: 1, omitted: 1 });
    expect(requests).toBe(2);
  });
});

describe("coastline geometry at drawing boundaries", () => {
  const line = (...points: Coord[]) => points;
  const view: CoastlineRequest = { bbox: [0, 0, 4, 4], widthPx: 400 };

  test("a high-latitude viewport selects detail by midpoint scale and rounds at the pixel boundary", () => {
    // At 60 degrees a degree of longitude is half its equatorial length.
    const box: BBox = [-1, 58, 1, 62];
    expect(toleranceMetres(box, 1_000)).toBe(111);
    expect(toleranceMetres(box, 1_200)).toBe(93);
    expect(toleranceMetres(box, 0)).toBe(111_320);
    expect(toleranceMetres([0, 0, 0.00001, 1], 1_000)).toBe(1);
    expect(detailFor(box, 13_915)).toBe("streets");
    expect(detailFor(box, 12_370)).toBe("roads");
    expect(detailFor(box, 2_783)).toBe("roads");
    expect(detailFor(box, 2_715)).toBe("coast");
  });

  test("diagonal re-entry splits the stroke at interpolated corners without joining across water", () => {
    // Each diagonal is clipped at both ends. The excursion is outside the north edge.
    const diagonal = line([-2, -1], [6, 3], [6, 5], [-2, 1]);
    expect(clipLine(diagonal, view.bbox)).toEqual([line([0, 0], [4, 2]), line([4, 4], [0, 2])]);
    expect(clipLine(line([2, 6], [2, -2]), view.bbox)).toEqual([line([2, 4], [2, 0])]);
    expect(clipLine(line([0, 1], [0, 3], [4, 3], [4, 1]), view.bbox)).toEqual([
      line([0, 1], [0, 3], [4, 3], [4, 1]),
    ]);
    expect(clipLine(line([-2, 1], [-1, 3]), view.bbox)).toEqual([]);
    expect(clipLine(line([1, 5], [3, 5]), view.bbox)).toEqual([]);
    expect(clipLine(line([1, 3], [5, 3], [1, 1]), view.bbox)).toEqual([
      line([1, 3], [4, 3]),
      line([4, 2.5], [1, 1]),
    ]);
  });

  test("simplification clamps to both endpoints and scales the same bend differently by latitude", () => {
    const bend = line([0, 0], [0.0015, 1], [0, 2]);
    expect(simplify(structuredClone(bend), 111, 0)).toEqual(bend);
    expect(simplify(bend, 111, 60)).toEqual(line([0, 0], [0, 2]));
    expect(simplify(line([0, 0], [0.006, 1], [0, 2]), 111, 89)).toEqual(
      line([0, 0], [0.006, 1], [0, 2]),
    );
    const past = line([0, 0], [-1, 0], [2, 0], [1, 0]);
    expect(simplify(structuredClone(past), 111, 0)).toEqual(past);
    const loop = line([1, 1], [2, 1], [1, 1]);
    expect(simplify(structuredClone(loop), 111, 0)).toEqual(loop);
    const zigzag = line([0, 0], [1, 1], [2, 0], [3, 2], [4, 0], [5, 1], [6, 0]);
    expect(simplify(structuredClone(zigzag), 111, 0)).toEqual(zigzag);
  });

  test("preparation clips before rounding and keeps only visible bends at the requested width", () => {
    const lines: Coord[][] = [
      line([-1, 1.12346], [1.12346, 1.12789], [3, 1.12346], [5, 1.12346]),
      line([1, 5], [3, 5]),
    ];
    const original = structuredClone(lines);
    expect(prepare(lines, view)).toEqual([line([0, 1.1255], [4, 1.1235])]);
    expect(prepare(lines, { ...view, widthPx: 4_000 })).toEqual([
      line([0, 1.1255], [1.1235, 1.1279], [3, 1.1235], [4, 1.1235]),
    ]);
    expect(lines).toEqual(original);
  });

  test("unordered pieces retain direction, exact seams and separate open and closed paths", () => {
    const ways: Coord[][] = [
      line([1, 2], [2, 2]),
      line([2, 2], [3, 2]),
      line([0, 2], [1, 2]),
      line([3.0000004, 2], [4, 2]),
      line([4, 3], [4, 2]),
      line([1, 0], [2, 0]),
      line([1, 1], [1, 0]),
      line([2, 0], [1, 1]),
      line([1, 3], [2, 3], [1, 3]),
    ];
    const original = structuredClone(ways);
    expect(stitch(ways)).toEqual({
      chains: [
        line([0, 2], [1, 2], [2, 2], [3, 2]),
        line([3.0000004, 2], [4, 2]),
        line([4, 3], [4, 2]),
        line([1, 3], [2, 3], [1, 3]),
      ],
      rings: [line([1, 0], [2, 0], [1, 1], [1, 0])],
    });
    expect(ways).toEqual(original);
  });

  test("closed islands stay whole across the viewport edge while subpixel and distant rings drop", () => {
    const island = line([-1, 1], [1, 1], [1, 3], [-1, 3], [-1, 1]);
    const narrow = line([2, 1], [2.001, 1], [2, 2], [2, 1]);
    const flat = line([2, 3], [3, 3], [3, 3.001], [2, 3]);
    const tiny = line([1, 1], [1.001, 1], [1, 1.001], [1, 1]);
    const offsets = line([-4, 0], [5, 0], [0, -4], [0, 5]);
    const away: Coord[][] = offsets.map(([x, y]) => [
      [x, y],
      [x + 1, y],
      [x, y + 1],
      [x, y],
    ]);
    expect(prepareLand([island, narrow, flat, tiny, ...away], view)).toEqual([
      island,
      narrow,
      flat,
    ]);
    expect(prepareLand([tiny], { ...view, widthPx: 8_000 })).toEqual([tiny]);
  });

  test("oriented shores close along the land side, including a strip crossing two edges", () => {
    const north = line([1, -1], [1, 5]),
      south = line([3, 5], [3, -1]);
    const westBank = line([1, 0], [1, 4], [0, 4], [0, 0], [1, 0]);
    const eastBank = line([3, 4], [3, 0], [4, 0], [4, 4], [3, 4]);
    expect(closeAgainstViewport([north, south], view)).toEqual([westBank, eastBank]);
    expect(closeAgainstViewport([north.toReversed(), south.toReversed()], view)).toEqual([
      line([1, 4], [1, 0], [3, 0], [3, 4], [1, 4]),
    ]);
    expect(closeAgainstViewport([line([0, 1], [2, 1]), line([2, 2], [4, 2])], view)).toEqual([]);
    expect(signedArea(westBank)).toBe(4);
    expect(signedArea(eastBank.toReversed())).toBe(-4);
  });

  test("the twentieth eligible road vertex decides mainland fill and an exact tie keeps it", () => {
    const shore = line([2, -1], [2, 5]);
    const island = line([3, 1], [3.5, 1], [3.5, 2], [3, 2], [3, 1]);
    const mainland = line([2, 0], [2, 4], [0, 4], [0, 0], [2, 0]);
    const sample = (inside: number, outside: number, ignored: Coord[] = []) =>
      prepareLand([island, shore], view, {
        onLand: [[...Array(inside).fill([1, 1]), ...Array(outside).fill([3, 3]), ...ignored]],
      });
    expect(sample(0, 19)).toEqual([island, mainland]);
    expect(sample(9, 11)).toEqual([island]);
    expect(sample(10, 10)).toEqual([island, mainland]);
    expect(sample(0, 19, line([3.25, 1.5], [-1, 2], [5, 2], [1, -1], [1, 5]))).toEqual([
      island,
      mainland,
    ]);
  });
});
