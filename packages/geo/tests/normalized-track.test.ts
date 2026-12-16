import { describe, expect, test } from "bun:test";
import { normalizeTrack, parseTrackGpx, summarizeTrack } from "../src/track.js";

describe("normalized track adapters", () => {
  test("normalization shares GPX recovery, counts, omissions and unsimplified measurements", () => {
    const input = [
      [
        { lat: 0, lon: 0 },
        { lat: 0, lon: 0.001 },
        { lat: 91, lon: 0 },
        { lat: 0, lon: 1 },
        { lat: 0, lon: 1.001 },
      ],
      [
        { lat: 90, lon: 180 },
        { lat: 90, lon: 180 },
      ],
    ];
    const original = structuredClone(input);
    const fromXml = parseTrackGpx(
      `<gpx version="1.1"><trk>${input
        .map(
          (s) =>
            `<trkseg>${s.map((p) => `<trkpt lat="${p.lat}" lon="${p.lon}"/>`).join("")}</trkseg>`,
        )
        .join("")}</trk></gpx>`,
    );
    const track = normalizeTrack(input);
    expect(track).toEqual(fromXml);
    expect(track.counts).toEqual({ input: 7, retained: 6, omitted: 1, segments: 3 });
    expect(
      summarizeTrack(track, { kind: "file", path: "route.json" }).measurements.distance.value,
    ).toBeCloseTo(222.39, 2);
    track.segments[0]![0]!.lat = 42;
    expect(input).toEqual(original);
  });

  test("invalid numbers and missing coordinates report all reasons and preserve every gap", () => {
    const track = normalizeTrack([
      [
        { lat: 0, lon: 0 },
        { lat: NaN, lon: Infinity },
        { lat: 1, lon: 1 },
        { lat: undefined, lon: 181 },
        { lat: 2, lon: 2 },
        { lat: 2, lon: 2 },
      ],
    ]);
    expect(track.segments.map((s) => s.map((p) => p.lon))).toEqual([[0], [1], [2, 2]]);
    expect(track.omissions).toEqual([
      {
        index: 1,
        reason: "latitude_missing_or_invalid",
        reasons: ["latitude_missing_or_invalid", "longitude_missing_or_invalid"],
      },
      {
        index: 3,
        reason: "latitude_missing_or_invalid",
        reasons: ["latitude_missing_or_invalid", "longitude_out_of_range"],
      },
    ]);
    expect(track.status).toBe("partial");
    expect(normalizeTrack([[{ lat: "0", lon: 0 }]]).status).toBe("no_line");
  });

  test("consecutive omissions keep global indices across empty sections and isolated fixes", () => {
    const track = normalizeTrack([
      [],
      [
        { lat: -90, lon: -180 },
        { lat: -91, lon: 181 },
        { lat: 0, lon: "1" },
        { lat: 90, lon: 180 },
      ],
      [
        { lat: 1, lon: 2 },
        { lat: 3, lon: 4 },
        { lat: null, lon: 0 },
      ],
      [],
    ]);
    expect(track).toEqual({
      status: "partial",
      partial: true,
      kind: "track",
      counts: { input: 7, retained: 4, omitted: 3, segments: 3 },
      segments: [
        [{ lat: -90, lon: -180, elevation_m: null, time: null }],
        [{ lat: 90, lon: 180, elevation_m: null, time: null }],
        [
          { lat: 1, lon: 2, elevation_m: null, time: null },
          { lat: 3, lon: 4, elevation_m: null, time: null },
        ],
      ],
      omissions: [
        {
          index: 1,
          reason: "latitude_out_of_range",
          reasons: ["latitude_out_of_range", "longitude_out_of_range"],
        },
        {
          index: 2,
          reason: "longitude_missing_or_invalid",
          reasons: ["longitude_missing_or_invalid"],
        },
        {
          index: 6,
          reason: "latitude_missing_or_invalid",
          reasons: ["latitude_missing_or_invalid"],
        },
      ],
      warnings: ["3 invalid point(s) omitted; gaps preserved; values cover usable sections only."],
    });
  });

  test("metadata is optional and unknown while a genuine zero remains valid", () => {
    const track = normalizeTrack(
      [
        [
          { lat: 0, lon: 0, elevation_m: 0, time: "2026-07-12T12:00:00+02:00" },
          { lat: 0, lon: 0, elevation_m: "0", time: "yesterday" },
        ],
      ],
      "route",
    );
    expect(track.segments[0]).toEqual([
      { lat: 0, lon: 0, elevation_m: 0, time: "2026-07-12T10:00:00.000Z" },
      { lat: 0, lon: 0, elevation_m: null, time: null },
    ]);
    expect(track.warnings.toSorted()).toEqual([
      "Invalid elevations are treated as unknown.",
      "Invalid timestamps are treated as unknown.",
    ]);
    expect(track.partial).toBe(false);
    expect(track.status).toBe("ok");
    expect(track.kind).toBe("route");
  });

  test("resource limits count omitted points", () => {
    expect(() =>
      normalizeTrack([Array.from({ length: 200_001 }, () => ({ lat: 91, lon: 0 }))]),
    ).toThrow("200,000");
  });

  test("empty-section resource limits and malformed structures reject", () => {
    expect(() => normalizeTrack(Array.from({ length: 200_001 }, () => []))).toThrow("sections");
    for (const [input, message] of [
      [null, "Expected normalized track sections"],
      [[null], "Each normalized track section must be an array"],
      [[[null]], "Each normalized track point must be an object"],
      [[[[]]], "Each normalized track point must be an object"],
    ] as const) {
      expect(() => normalizeTrack(input as never)).toThrow(message);
    }
    expect(normalizeTrack([])).toMatchObject({
      status: "no_line",
      counts: { input: 0, retained: 0, omitted: 0, segments: 0 },
    });
  });
});
