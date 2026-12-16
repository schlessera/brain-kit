import { describe, expect, test } from "bun:test";
import { gridShape, spatialWork } from "../src/arcs.js";
import { nearestTrackPoint, trackCoverage } from "../src/spatial.js";
import { EARTH_RADIUS_M, normalizeTrack } from "../src/track.js";

const equator = (start: number, end: number) =>
  normalizeTrack([
    [
      { lat: 0, lon: start },
      { lat: 0, lon: end },
    ],
  ]);
// One degree on the documented 6,371,008.8 m sphere, calculated independently.
const degreeM = 111_195.08023353292;
describe("spherical track proximity", () => {
  test("closest point lies inside the segment, with an analytic great-circle distance", () => {
    const nearest = nearestTrackPoint(equator(-1, 1), { lat: 1, lon: 0 }, degreeM + 1);
    expect(nearest.distance.value).toBeCloseTo(degreeM, 6);
    expect(nearest.point!.lat).toBeCloseTo(0, 8);
    expect(nearest.point!.lon).toBeCloseTo(0, 8);
    expect(nearest.location!.fraction).toBeCloseTo(0.5, 8);
    expect(nearest.withinTolerance).toBe(true);
    expect(nearestTrackPoint(equator(-1, 1), { lat: 1, lon: 0 }, degreeM - 1).withinTolerance).toBe(
      false,
    );
  });

  test("reports the winning section and edge with the fraction measured from its start", () => {
    const track = normalizeTrack([
      [
        { lat: 5, lon: 3 },
        { lat: 6, lon: 3 },
      ],
      [
        { lat: 0, lon: -1 },
        { lat: 0, lon: 2 },
        { lat: 0, lon: 6 },
      ],
      [{ lat: -8, lon: 3 }],
    ]);
    const result = nearestTrackPoint(track, { lat: 1, lon: 3 }, 120_000);
    expect(result).toEqual({
      status: "ok",
      partial: false,
      unknown: [],
      counts: { input: 6, retained: 6, omitted: 0, segments: 3 },
      distance: { value: expect.closeTo(degreeM, 6), unit: "m" },
      point: { lat: expect.closeTo(0, 8), lon: expect.closeTo(3, 8) },
      location: { section: 1, index: 1, fraction: expect.closeTo(0.25, 8) },
      withinTolerance: true,
      method: {
        distance: "great_circle_segment",
        earthRadiusM: 6_371_008.8,
        toleranceM: 120_000,
        scope: "retained_geometry",
      },
    });
    result.counts.input = 0;
    expect(track.counts.input).toBe(6);
  });

  test("beyond either end the nearest point is the endpoint, not the extended arc", () => {
    const track = equator(2, 6);
    for (const [query, lon, fraction] of [
      [1, 2, 0],
      [7, 6, 1],
    ] as const) {
      const result = nearestTrackPoint(track, { lat: 0, lon: query }, 10);
      expect(result.location).toEqual({ section: 0, index: 0, fraction });
      expect(result.point).toEqual({ lat: 0, lon });
      expect(result.distance.value).toBeCloseTo(degreeM, 6);
      expect(result.withinTolerance).toBe(false);
    }
  });

  test("an isolated point can win over a line after recovery without joining the gap", () => {
    const track = normalizeTrack([
      [
        { lat: 0, lon: 0 },
        { lat: 0, lon: 1 },
        { lat: 91, lon: 1 },
        { lat: 3, lon: 4 },
      ],
    ]);
    expect(nearestTrackPoint(track, { lat: 3, lon: 4 }, 0)).toMatchObject({
      status: "partial",
      partial: true,
      unknown: [],
      distance: { value: 0, unit: "m" },
      withinTolerance: true,
      point: { lat: 3, lon: 4 },
      location: { section: 1, index: 0, fraction: 0 },
      counts: { input: 4, omitted: 1, retained: 3, segments: 2 },
    });
  });

  test("minor arcs cross the date line and the pole without planar shortcuts", () => {
    const dateline = nearestTrackPoint(equator(179, -179), { lat: 1, lon: 180 }, degreeM + 1);
    expect(dateline.distance.value).toBeCloseTo(degreeM, 6);
    expect(Math.abs(dateline.point!.lon)).toBeCloseTo(180, 8);
    const pole = nearestTrackPoint(
      normalizeTrack([
        [
          { lat: 80, lon: -90 },
          { lat: 80, lon: 90 },
        ],
      ]),
      { lat: 80, lon: 0 },
      2_000_000,
    );
    expect(pole.point!.lat).toBeCloseTo(90, 8);
  });

  test("gaps, repeated points and retained singletons are spatial evidence", () => {
    const track = normalizeTrack([
      [
        { lat: 0, lon: 0 },
        { lat: 0, lon: 0.001 },
      ],
      [
        { lat: 0, lon: 0.009 },
        { lat: 0, lon: 0.01 },
      ],
    ]);
    expect(nearestTrackPoint(track, { lat: 0, lon: 0.005 }, 1).distance.value).toBeCloseTo(
      0.004 * degreeM,
      6,
    );
    const singleton = nearestTrackPoint(
      normalizeTrack([[{ lat: 0, lon: 0 }]]),
      { lat: 0, lon: 0 },
      0,
    );
    expect(singleton.distance.value).toBe(0);
    expect(singleton.withinTolerance).toBe(true);
    expect(nearestTrackPoint(equator(0, 0), { lat: 0, lon: 0 }, 0).distance.value).toBe(0);
  });

  test("empty and ambiguous geometry give explicit unknown values", () => {
    expect(nearestTrackPoint(normalizeTrack([]), { lat: 0, lon: 0 }, 1)).toMatchObject({
      status: "unknown",
      partial: false,
      point: null,
      location: null,
      withinTolerance: null,
      distance: { value: null, unit: "m" },
      unknown: ["no_retained_geometry"],
    });
    expect(nearestTrackPoint(equator(0, 180), { lat: 1, lon: 0 }, 1)).toMatchObject({
      status: "unknown",
      point: null,
      location: null,
      withinTolerance: null,
      distance: { value: null, unit: "m" },
      unknown: ["ambiguous_antipodal_edge"],
    });
    expect(() => nearestTrackPoint(equator(0, 1), { lat: 91, lon: 0 }, 1)).toThrow("coordinates");
    for (const tolerance of [NaN, -1, Math.PI * EARTH_RADIUS_M + 1])
      expect(() => nearestTrackPoint(equator(0, 1), { lat: 0, lon: 0 }, tolerance)).toThrow(
        "Tolerance",
      );
  });

  test("four equatorial midpoints distinguish the estimate from both uncertainty bounds", () => {
    // At 5, 15, 25 and 35 m the distances from B are 0, 0, 5 and 15 m.
    // The 5 m half-step makes three intervals possible and none certain.
    const a = equator(0, 40 / degreeM),
      b = equator(0, 20 / degreeM);
    const result = trackCoverage(a, b, { toleranceM: 4, sampleSpacingM: 11 });
    expect(result).toEqual({
      status: "ok",
      partial: false,
      unknown: [],
      direction: "A_relative_to_B",
      counts: {
        a: { input: 2, retained: 2, omitted: 0, segments: 1 },
        b: { input: 2, retained: 2, omitted: 0, segments: 1 },
      },
      ratio: expect.closeTo(0.5, 8),
      coveredLength: { value: expect.closeTo(20, 8), unit: "m" },
      usableLength: { value: expect.closeTo(40, 8), unit: "m" },
      bounds: { minimumRatio: 0, maximumRatio: expect.closeTo(0.75, 8) },
      method: {
        distance: "great_circle_segment",
        earthRadiusM: 6_371_008.8,
        toleranceM: 4,
        sampleSpacingM: 11,
        estimator: "arc_length_midpoints",
        scope: "usable_sections_of_A",
        maxSamples: 100_000,
        maxComparisons: 5_000_000,
        samples: 4,
      },
    });
    result.counts.a.input = 0;
    result.counts.b.input = 0;
    expect([a.counts.input, b.counts.input]).toEqual([2, 2]);
  });

  test("default sample spacing floors, scales and caps with tolerance", () => {
    const a = equator(0, 9.95 / degreeM);
    for (const [toleranceM, spacing, samples] of [
      [0, 0.1, 100],
      [8, 2, 5],
      [40, 5, 2],
    ] as const) {
      const result = trackCoverage(a, a, { toleranceM });
      expect(result.method).toMatchObject({ sampleSpacingM: spacing, samples });
    }
  });

  test("a polar fallback rejects excessive comparisons before measuring any edge", () => {
    const polar = normalizeTrack([Array.from({ length: 102 }, () => ({ lat: 86, lon: 0 }))]);
    const before = spatialWork.comparisons;
    const result = trackCoverage(equator(0, 0.05), polar, { toleranceM: 2, sampleSpacingM: 0.1 });
    expect(result).toMatchObject({
      status: "unknown",
      unknown: ["analysis_limit_exceeded"],
      ratio: null,
      bounds: null,
      method: { samples: 0 },
    });
    expect(spatialWork.comparisons - before).toBe(0);
  });

  test("self and disjoint references have analytic covered lengths", () => {
    const a = equator(0, 0.01),
      self = trackCoverage(a, a, { toleranceM: 10, sampleSpacingM: 1 });
    expect(self.ratio).toBeCloseTo(1, 10);
    expect(self.usableLength.value).toBeCloseTo(degreeM * 0.01, 6);
    expect(self.coveredLength.value).toBeCloseTo(degreeM * 0.01, 6);
    expect(self.bounds!.minimumRatio).toBeCloseTo(1, 10);
    expect(trackCoverage(a, equator(1, 1.01), { toleranceM: 10 })).toMatchObject({
      status: "ok",
      ratio: 0,
      coveredLength: { value: 0, unit: "m" },
      bounds: { minimumRatio: 0, maximumRatio: 0 },
    });
  });

  test("coverage names its direction and returns bounds around the sampled estimate", () => {
    const a = equator(0, 0.02),
      b = equator(0, 0.01),
      result = trackCoverage(a, b, { toleranceM: 1, sampleSpacingM: 1 });
    expect(result.ratio!).toBeCloseTo(0.5, 2);
    expect(trackCoverage(b, a, { toleranceM: 1, sampleSpacingM: 1 }).ratio!).toBeGreaterThanOrEqual(
      0.99,
    );
    expect(result.direction).toBe("A_relative_to_B");
    expect(result.method).toMatchObject({
      toleranceM: 1,
      sampleSpacingM: 1,
      scope: "usable_sections_of_A",
    });
    expect(result.bounds!.minimumRatio).toBeLessThanOrEqual(result.ratio!);
    expect(result.bounds!.maximumRatio).toBeGreaterThanOrEqual(result.ratio!);
    // Analytic equatorial extension past B is exactly the tolerance (one metre).
    const truth = (degreeM * 0.01 + 1) / (degreeM * 0.02);
    expect(result.bounds!.minimumRatio).toBeLessThanOrEqual(truth);
    expect(result.bounds!.maximumRatio).toBeGreaterThanOrEqual(truth);
  });

  test("recovery remains partial and neither input's gaps are filled", () => {
    const a = normalizeTrack([
      [
        { lat: 0, lon: 0 },
        { lat: 0, lon: 0.001 },
        { lat: 91, lon: 0 },
        { lat: 0, lon: 0.009 },
        { lat: 0, lon: 0.01 },
      ],
    ]);
    const middle = equator(0.004, 0.006),
      result = trackCoverage(a, middle, { toleranceM: 1 });
    expect(result.ratio).toBe(0);
    expect(result).toMatchObject({
      status: "partial",
      partial: true,
      counts: { a: { input: 5, omitted: 1 } },
    });
    expect(result.usableLength.value).toBeCloseTo(0.002 * degreeM, 6);
    expect(trackCoverage(middle, a, { toleranceM: 1 })).toMatchObject({
      status: "partial",
      partial: true,
      ratio: 0,
      counts: {
        a: { input: 2, retained: 2, omitted: 0, segments: 1 },
        b: { input: 5, retained: 4, omitted: 1, segments: 2 },
      },
    });
    expect(nearestTrackPoint(a, { lat: 0, lon: 0 }, 1).status).toBe("partial");
  });

  test("comparison limits apply even when sample count is below its limit", () => {
    // Just over 5,000 samples, all with 1,000 candidates. One continuous
    // edge and 999 repeated fixes exercise the real grid and distance code
    // without projecting onto the same great circle five million times.
    const many = normalizeTrack(
      Array.from({ length: 1000 }, (_, i) => [
        { lat: 0, lon: 0 },
        { lat: 0, lon: i === 0 ? 0.000005 : 0 },
      ]),
    );
    const before = spatialWork.comparisons;
    expect(
      trackCoverage(equator(0, 0.000005), many, { toleranceM: 1, sampleSpacingM: 0.00011 }),
    ).toMatchObject({
      status: "unknown",
      ratio: null,
      coveredLength: { value: null },
      bounds: null,
      unknown: ["analysis_limit_exceeded"],
      method: { samples: 0, maxComparisons: 5_000_000 },
    });
    expect(gridShape.grid).toBe(true);
    expect(spatialWork.comparisons - before).toBe(5_000_000);
  });

  test("overlapping long sections all remain candidates below the comparison limit", () => {
    const many = normalizeTrack(
      Array.from({ length: 1000 }, () => [
        { lat: 0, lon: 0 },
        { lat: 0, lon: 0.005 },
      ]),
    );
    const before = spatialWork.comparisons;
    const result = trackCoverage(equator(0, 0.005), many, { toleranceM: 1, sampleSpacingM: 100 });
    expect(result.method.samples).toBe(6);
    expect(result.ratio).toBeCloseTo(1, 10);
    expect(spatialWork.comparisons - before).toBe(6000);
  });

  test("undefined coverage and bounded analysis never fabricate a percentage", () => {
    expect(trackCoverage(equator(0, 0), equator(0, 1), { toleranceM: 1 })).toMatchObject({
      ratio: null,
      unknown: ["A_has_no_positive_usable_length"],
    });
    expect(
      trackCoverage(equator(0, 1), normalizeTrack([]), { toleranceM: 10, sampleSpacingM: 100 }),
    ).toMatchObject({ ratio: null, unknown: ["B_has_no_usable_line"] });
    expect(
      trackCoverage(equator(0, 180), equator(0, 1), { toleranceM: 10, sampleSpacingM: 1_000 })
        .unknown,
    ).toContain("ambiguous_antipodal_edge");
    expect(
      trackCoverage(equator(0, 1), equator(0, 1), { toleranceM: 1, sampleSpacingM: 0.1 }),
    ).toMatchObject({ ratio: null, unknown: ["analysis_limit_exceeded"] });
    for (const spacing of [0, NaN, 1_001])
      expect(() =>
        trackCoverage(equator(0, 1), equator(0, 1), { toleranceM: 1, sampleSpacingM: spacing }),
      ).toThrow("spacing");
  });
});
