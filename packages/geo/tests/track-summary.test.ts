import { describe, expect, test } from "bun:test";
import { normalizeTrack, parseTrackGpx, summarizeTrack } from "../src/track.js";
const gpx = (sections: string[]) =>
  `<gpx version="1.1"><trk>${sections.map((s) => `<trkseg>${s}</trkseg>`).join("")}</trk></gpx>`;
const pt = (lon: number, elevation: number | null, time: string | null) =>
  `<trkpt lat="0" lon="${lon}">${elevation === null ? "" : `<ele>${elevation}</ele>`}${time === null ? "" : `<time>2026-07-12T${time}Z</time>`}</trkpt>`;
const source = { kind: "file" as const, path: "routes/ithaca.gpx" };

describe("shared track summaries", () => {
  test("bounds and copied endpoints include isolated fixes while measurements use only lines", () => {
    const input = normalizeTrack([
      [{ lat: -3, lon: 8 }],
      [
        { lat: 0, lon: 1, elevation_m: -4, time: "2026-07-12T00:00:00Z" },
        { lat: 0, lon: 1.001, elevation_m: 7, time: "2026-07-12T00:00:01.250Z" },
      ],
      [{ lat: 6, lon: -9 }],
    ]);
    const origin = {
      ...source,
      recordingClaim: { text: "Ithaca voyage", verified: false as const },
    };
    const result = summarizeTrack(input, origin);
    expect(result.bounds).toEqual([-9, -3, 8, 6]);
    expect(result.start).toEqual({ lat: -3, lon: 8, elevation_m: null, time: null });
    expect(result.end).toEqual({ lat: 6, lon: -9, elevation_m: null, time: null });
    expect(result.geometry).toEqual(input.segments);
    expect(result.source).toEqual(origin);
    expect(result.shape).toBe("one_way");
    expect(result.measurements).toEqual({
      distance: { value: expect.closeTo(111.195080233533, 7), unit: "m", scope: "usable_sections" },
      ascent: { value: 11, unit: "m", scope: "usable_sections" },
      descent: { value: 0, unit: "m", scope: "usable_sections" },
      altitudeMin: { value: -4, unit: "m", scope: "usable_sections" },
      altitudeMax: { value: 7, unit: "m", scope: "usable_sections" },
      elapsed: { value: 1.25, unit: "s", scope: "usable_sections" },
      movingTime: { value: null, unit: "s", scope: "usable_sections" },
    });
    expect(result.unknown).toEqual([{ field: "movingTime", reason: "estimator_not_in_scope" }]);
    expect(result.method).toEqual({
      distance: "great_circle",
      earthRadiusM: 6_371_008.8,
      elevation: "three_point_median_3m_hysteresis",
      elapsed: "segment_last_minus_first_with_pauses",
      movingTime: "unavailable",
    });
    result.start!.lat = 30;
    result.end!.lon = 30;
    result.source.recordingClaim!.text = "Updated";
    expect(input.segments[0]![0]!.lat).toBe(-3);
    expect(input.segments[2]![0]!.lon).toBe(-9);
    expect(origin.recordingClaim.text).toBe("Ithaca voyage");
  });

  test("elevation changes accumulate from the last accepted height at the three metre boundary", () => {
    const input = normalizeTrack([
      [0, 2, 3, 7, 5, 4, 2].map((elevation_m, i) => ({ lat: 0, lon: i / 1000, elevation_m })),
    ]);
    // The median removes the isolated peak at seven. The two-metre steps
    // above three do not reset the reference, nor does the final one below it.
    const { measurements } = summarizeTrack(input, source);
    expect(measurements.ascent.value).toBe(3);
    expect(measurements.descent.value).toBe(0);
    expect(measurements.altitudeMax.value).toBe(7);
  });

  test("elapsed retains pauses inside sections and excludes original gaps", () => {
    const track = parseTrackGpx(
      gpx([
        pt(0, 0, "00:00:00") + pt(0, 0, "00:10:00") + pt(0.001, 10, "00:11:00"),
        pt(1, 1000, "02:00:00") + pt(1.001, 1010, "02:01:00"),
      ]),
    );
    const summary = summarizeTrack(track, source);
    expect(summary.measurements.elapsed).toEqual({
      value: 720,
      unit: "s",
      scope: "usable_sections",
    });
    expect(summary.measurements.movingTime.value).toBeNull();
    expect(summary.unknown).toContainEqual({
      field: "movingTime",
      reason: "estimator_not_in_scope",
    });
    expect(summary.source).toEqual(source);
    expect(summary.measurements.distance.value).toBeCloseTo(222.39, 2);
  });

  test("distance measures each continuous section without connecting the gap", () => {
    const result = summarizeTrack(
      parseTrackGpx(
        gpx([pt(0, 0, null) + pt(0.001, 0, null), pt(1, 0, null) + pt(1.001, 0, null)]),
      ),
      source,
    );
    expect(result.measurements.distance.value).toBeCloseTo(222.39, 2);
  });

  test("ascent and descent share the median and hysteresis baseline", () => {
    const track = parseTrackGpx(
      gpx([[0, 10, 0, 20, 20, 10, 0].map((e, i) => pt(i / 1000, e, null)).join("")]),
    );
    const summary = summarizeTrack(track, source);
    expect(summary.measurements.ascent.value).toBe(20);
    expect(summary.measurements.descent.value).toBe(20);
    expect(summary.measurements.altitudeMin.value).toBe(0);
    expect(summary.measurements.altitudeMax.value).toBe(20);
  });

  test("recovered measurements stay scoped to usable sections without crossing the omission", () => {
    const track = parseTrackGpx(
      gpx([
        pt(0, 10, "00:00:00") +
          pt(0.001, 20, "00:01:00") +
          '<trkpt lat="91" lon="0"/>' +
          pt(1, 1000, "02:00:00") +
          pt(1.001, 990, "02:01:00"),
      ]),
    );
    const original = structuredClone(track);
    const summary = summarizeTrack(track, source);
    expect(summary).toMatchObject({
      status: "partial",
      partial: true,
      counts: { input: 5, retained: 4, omitted: 1, segments: 2 },
    });
    expect(summary.measurements.ascent.value).toBe(10);
    expect(summary.measurements.descent.value).toBe(10);
    expect(summary.measurements.elapsed.value).toBe(120);
    expect(summary.unknown).toContainEqual({ field: "shape", reason: "disconnected_sections" });
    expect(summary.warnings).toEqual([
      "1 invalid point(s) omitted; gaps preserved; values cover usable sections only.",
    ]);
    summary.counts.retained = 0;
    summary.warnings.length = 0;
    summary.geometry[0]![0]!.lon = 42;
    expect(track).toEqual(original);
  });

  test("known zeros remain distinct from missing and decreasing optional metadata", () => {
    const zero = summarizeTrack(
      parseTrackGpx(gpx([pt(0, 0, "00:00:00") + pt(0, 0, "00:00:00")])),
      source,
    );
    for (const field of ["distance", "ascent", "descent", "altitudeMin", "altitudeMax"] as const) {
      expect(zero.measurements[field], field).toEqual({
        value: 0,
        unit: "m",
        scope: "usable_sections",
      });
    }
    expect(zero.measurements.elapsed.value).toBe(0);
    expect(zero.unknown).toEqual([{ field: "movingTime", reason: "estimator_not_in_scope" }]);
    for (const [time, reason] of [
      [null, "timestamp_missing_or_invalid"],
      ["00:00:00", "timestamps_decrease"],
    ] as const) {
      const result = summarizeTrack(
        parseTrackGpx(gpx([pt(0, null, "00:01:00") + pt(0.001, 0, time)])),
        source,
      );
      expect(result.measurements.elapsed.value).toBeNull();
      expect(result.unknown).toContainEqual({ field: "elapsed", reason });
      for (const field of ["ascent", "descent", "altitudeMin", "altitudeMax"] as const) {
        expect(result.measurements[field].value, field).toBeNull();
        expect(result.unknown).toContainEqual({ field, reason: "elevation_missing_or_invalid" });
      }
    }
  });

  test("empty geometry carries reasons for every absent spatial value", () => {
    const result = summarizeTrack(parseTrackGpx(gpx(['<trkpt lat="91" lon="0"/>'])), source);
    expect(result.bounds).toBeNull();
    expect(result.start).toBeNull();
    expect(result.end).toBeNull();
    for (const field of ["bounds", "start", "end"])
      expect(result.unknown).toContainEqual({ field, reason: "no_valid_points" });
    expect(result.unknown).toContainEqual({ field: "shape", reason: "no_usable_line" });
  });

  test("no-line evidence does not report zero distance as a successful empty track", () => {
    const result = summarizeTrack(parseTrackGpx(gpx([pt(0, 10, null)])), source);
    expect(result.measurements.distance.value).toBeNull();
    expect(result.unknown).toContainEqual({ field: "distance", reason: "no_usable_line" });
    expect(result.start).toMatchObject({ lat: 0, lon: 0 });
    expect(result.geometry).toEqual([[{ lat: 0, lon: 0, elevation_m: 10, time: null }]]);
    for (const field of ["ascent", "descent", "altitudeMin", "altitudeMax", "elapsed"] as const) {
      expect(result.measurements[field].value, field).toBeNull();
      expect(result.unknown).toContainEqual({ field, reason: "no_usable_line" });
    }
    expect(result.status).toBe("no_line");
  });
});
