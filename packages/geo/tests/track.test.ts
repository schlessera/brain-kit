import { describe, expect, test } from "bun:test";
import {
  distanceM,
  parseGpx,
  parseTrackGpx,
  routeMetrics,
  trimRoute,
  quantizeRoute,
  writeGpx,
} from "../src/track.js";

const pt = (lat: string, lon: string, extra = "") =>
  `<trkpt lat="${lat}" lon="${lon}">${extra}</trkpt>`;
const gpx = (segments: string[]) =>
  `<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk>${segments.map((s) => `<trkseg>${s}</trkseg>`).join("")}</trk></gpx>`;
describe("shared GPX recovery", () => {
  test("recovery chooses a usable route over an isolated track and keeps both coordinate errors", () => {
    const source = `<gpx version="1.0" xmlns="http://www.topografix.com/GPX/1/0">
      <trk><trkseg>${pt("2", "3")}</trkseg></trk>
      <rte>
        <rtept lat="-90" lon="180"><ele><![CDATA[ -2.5 ]]></ele><time>2026-07-12T03:00:00+02:00</time></rtept>
        <rtept lat="+1.5" lon=".25"><ele>0</ele></rtept>
        <rtept lat="-91" lon="invalid"/>
        <rtept lat="0" lon="-180"><time>yesterday</time><ele>1e2</ele></rtept>
      </rte></gpx>`;
    expect(parseTrackGpx(source)).toEqual({
      kind: "route",
      status: "partial",
      partial: true,
      counts: { input: 4, retained: 3, omitted: 1, segments: 2 },
      segments: [
        [
          { lat: -90, lon: 180, elevation_m: -2.5, time: "2026-07-12T01:00:00.000Z" },
          { lat: 1.5, lon: 0.25, elevation_m: 0, time: null },
        ],
        [{ lat: 0, lon: -180, elevation_m: null, time: null }],
      ],
      omissions: [
        {
          index: 2,
          reason: "latitude_out_of_range",
          reasons: ["latitude_out_of_range", "longitude_missing_or_invalid"],
        },
      ],
      warnings: expect.arrayContaining([
        "Invalid elevations are treated as unknown.",
        "Invalid timestamps are treated as unknown.",
        "1 invalid point(s) omitted; gaps preserved; values cover usable sections only.",
      ]),
    });
  });

  test("a usable track wins over a route and only strict parsing drops its singleton", () => {
    const source = gpx([pt("1", "2"), pt("3", "4") + pt("5", "6")]).replace(
      "</gpx>",
      '<rte><rtept lat="7" lon="8"/><rtept lat="8" lon="9"/></rte></gpx>',
    );
    const track = parseTrackGpx(source);
    expect(track.kind).toBe("track");
    expect(track.segments.map((s) => s.map((p) => p.lon))).toEqual([[2], [4, 6]]);
    expect(track.warnings).toEqual([]);
    const strict = parseGpx(source);
    expect(strict.segments.map((s) => s.map((p) => p.lon))).toEqual([[4, 6]]);
    expect(strict.warnings).toEqual(["Empty/single-point segments are omitted."]);
  });

  test("an invalid coordinate splits two usable sections and reports the omission", () => {
    const source = gpx([
      pt("0", "0") + pt("0", "0.001") + pt("91", "0") + pt("0", "1") + pt("0", "1.001"),
    ]);
    const parsed = parseTrackGpx(source);
    expect(parsed).toMatchObject({
      status: "partial",
      partial: true,
      counts: { input: 5, retained: 4, omitted: 1, segments: 2 },
      omissions: [
        { index: 2, reason: "latitude_out_of_range", reasons: ["latitude_out_of_range"] },
      ],
      warnings: ["1 invalid point(s) omitted; gaps preserved; values cover usable sections only."],
    });
    expect(parsed.segments.map((s) => s.length)).toEqual([2, 2]);
    expect(routeMetrics(parsed.segments).distance_km).toBeCloseTo(0.22239, 6);
    expect(() => parseGpx(source)).toThrow(/coordinates/);
  });

  test("recovery never bridges omission gaps", () => {
    const parsed = parseTrackGpx(
      gpx([
        pt("0", "0") +
          pt("0", "0.001") +
          pt("91", "0") +
          pt("0", "181") +
          pt("0", "1") +
          pt("0", "1.001"),
      ]),
    );
    expect(parsed.omissions.map((o) => o.index)).toEqual([2, 3]);
    expect(parsed.segments.map((s) => s.map((p) => p.lon))).toEqual([
      [0, 0.001],
      [1, 1.001],
    ]);
    expect(routeMetrics(parsed.segments).distance_km).toBeCloseTo(0.22239, 6);
  });

  test("strict travel entry point still rejects invalid coordinates", () => {
    const source = gpx([pt("0", "0") + pt("91", "0") + pt("0", "0.001")]);
    expect(() => parseGpx(source)).toThrow(/coordinates/);
  });

  test("recovering geometry does not bridge elapsed or elevation measurements", () => {
    const meta = (e: number, t: string) => `<ele>${e}</ele><time>2026-07-12T${t}Z</time>`;
    const parsed = parseTrackGpx(
      gpx([
        pt("0", "0", meta(100, "00:00:00")) +
          pt("0", "0.001", meta(110, "00:01:00")) +
          pt("91", "0") +
          pt("0", "1", meta(1000, "01:00:00")) +
          pt("0", "1.001", meta(1010, "01:01:00")),
      ]),
    );
    expect(routeMetrics(parsed.segments)).toMatchObject({
      ascent_m: 20,
      recorded_duration_s: 120,
      shape: "unknown",
    });
    expect(parsed.partial).toBe(true);
  });

  test("valid isolated points remain available as evidence without a drawable line", () => {
    const parsed = parseTrackGpx(gpx([pt("0", "0") + pt("91", "0") + pt("90", "180")]));
    expect(parsed.segments.map((s) => s.map((p) => [p.lat, p.lon]))).toEqual([
      [[0, 0]],
      [[90, 180]],
    ]);
    expect(parsed).toMatchObject({
      status: "no_line",
      counts: { input: 3, retained: 2, omitted: 1, segments: 2 },
    });
  });

  test("recovery counts invalid points toward the resource limit", () => {
    const source = gpx([pt("91", "0").repeat(200_001)]);
    expect(() => parseTrackGpx(source)).toThrow(/200,000 points/);
  });

  test("recovery refuses oversized source bytes", () => {
    const source = gpx([pt("0", "0") + pt("0", "1")]) + " ".repeat(20 * 1024 * 1024);
    expect(() => parseTrackGpx(source)).toThrow(/20 MiB/);
  });

  test("recovery refuses doctypes even when no entity is referenced", () => {
    const source = '<!DOCTYPE gpx [<!ENTITY x "0">]>' + gpx([pt("0", "0") + pt("0", "1")]);
    expect(() => parseTrackGpx(source)).toThrow(/doctypes/);
  });

  test("foreign namespaces cannot inject points into recovered geometry", () => {
    const source = gpx([
      pt("0", "0") + '<x:trkpt xmlns:x="urn:foreign" lat="0" lon="179"/>' + pt("0", "0.001"),
    ]);
    const parsed = parseTrackGpx(source);
    expect(parsed.segments[0]!.map((p) => p.lon)).toEqual([0, 0.001]);
    expect(parsed.counts).toEqual({ input: 2, retained: 2, omitted: 0, segments: 1 });
  });

  test("invalid coordinates do not hide structurally duplicated fields", () => {
    const source = gpx([pt("91", "0", "<ele>0</ele><ele>1</ele>") + pt("0", "1")]);
    expect(() => parseTrackGpx(source)).toThrow(/Duplicate GPX point ele/);
  });

  test("wholly unusable geometry has a no-line outcome with exact evidence", () => {
    expect(parseTrackGpx(gpx([pt("NaN", "0") + pt("0", "181")]))).toMatchObject({
      status: "no_line",
      partial: true,
      segments: [],
      counts: { input: 2, retained: 0, omitted: 2, segments: 0 },
      omissions: [
        { index: 0, reason: "latitude_missing_or_invalid" },
        { index: 1, reason: "longitude_out_of_range" },
      ],
    });
  });

  test("valid zero, poles and repeated points survive with unknown optional data", () => {
    const parsed = parseTrackGpx(
      gpx([pt("0", "0") + pt("0", "0"), pt("90", "180") + pt("90", "180")]),
    );
    expect(parsed.segments.flat().map((p) => [p.lat, p.lon])).toEqual([
      [0, 0],
      [0, 0],
      [90, 180],
      [90, 180],
    ]);
    expect(parsed.counts).toEqual({ input: 4, retained: 4, omitted: 0, segments: 2 });
    expect(routeMetrics(parsed.segments)).toMatchObject({
      distance_km: 0,
      ascent_m: null,
      recorded_duration_s: null,
    });
  });

  test("recovery still rejects malformed, unsafe and nested input", () => {
    for (const [source, message] of [
      [gpx([pt("0", "0") + pt("0", "1")]).slice(0, -6), /unclosed tag/],
      ['<!DOCTYPE gpx [<!ENTITY x "0">]>' + gpx([pt("0", "0") + pt("0", "1")]), /doctypes/],
      [gpx(["<extensions>".repeat(129) + "</extensions>".repeat(129)]), /nesting exceeds 128/],
    ] as const) {
      expect(() => parseTrackGpx(source)).toThrow(message);
    }
  });
});

describe("route trimming and GPX export", () => {
  // Analytic equatorial arc length on the documented sphere.
  const degree = 111_195.08023353292;
  const point = (lon: number, elevation_m: number | null, time: string | null = null) => ({
    lat: 0,
    lon,
    elevation_m,
    time,
  });

  test("interpolates both cuts without charging the distance or time between sections", () => {
    const input = [
      [point(0, 0, "2026-07-12T00:00:00.000Z"), point(2, 20, "2026-07-12T00:00:08.000Z")],
      [point(10, 50, "2026-07-12T01:00:00.000Z"), point(12, 10, "2026-07-12T01:00:08.000Z")],
    ];
    const trimmed = trimRoute(input, degree / 2, degree);
    expect(quantizeRoute(trimmed)).toEqual([
      [point(0.5, 5, "2026-07-12T00:00:02.000Z"), point(2, 20, "2026-07-12T00:00:08.000Z")],
      [point(10, 50, "2026-07-12T01:00:00.000Z"), point(11, 30, "2026-07-12T01:00:04.000Z")],
    ]);
    expect(routeMetrics(trimmed)).toEqual({
      points: 4,
      segments: 2,
      distance_km: 277.987701,
      recorded_duration_s: 10,
      shape: "unknown",
      ascent_m: 15,
      altitude_min_m: expect.closeTo(5, 8),
      altitude_max_m: 50,
    });
    trimmed[0]![1]!.lon = 20;
    trimmed[1]![0]!.lon = 20;
    expect([input[0]![1]!.lon, input[1]![0]!.lon]).toEqual([2, 10]);
  });

  test("exact cuts keep the first and last fixes at a pause and copy interior points", () => {
    const input = [
      [point(0, 0), point(1, 1), point(1, 2), point(2, 3), point(3, 4), point(3, 5), point(4, 6)],
    ];
    // Set up a bit-exact cut at a recorded fix, avoiding a rounded metre constant.
    const edge = distanceM(input[0]![0]!, input[0]![1]!);
    const trimmed = trimRoute(input, edge, edge);
    expect(trimmed).toEqual([[point(1, 1), point(2, 3), point(3, 5)]]);
    trimmed[0]![1]!.lon = 40;
    const untrimmed = trimRoute(input, 0, 0);
    untrimmed[0]![0]!.lon = 50;
    expect(input[0]!.map((p) => p.lon)).toEqual([0, 1, 1, 2, 3, 3, 4]);
  });

  test("date-line interpolation follows the short arc and withholds unusable metadata", () => {
    const input = [
      [point(179, null, "2026-07-12T01:00:00.000Z"), point(-179, 5, "2026-07-12T00:00:00.000Z")],
    ];
    const [start, end] = trimRoute(input, degree / 2, degree / 2)[0]!;
    expect(start!.lon).toBeCloseTo(179.5, 8);
    expect(end!.lon).toBeCloseTo(-179.5, 8);
    expect([start!.elevation_m, start!.time, end!.elevation_m, end!.time]).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  test("quantization and GPX preserve segment boundaries and recompute bounds from retained fixes", () => {
    const input = [
      [
        {
          lat: 3.1234567886,
          lon: -4.9876543214,
          elevation_m: 1234.56789,
          time: "2026-07-12T01:00:00.000Z",
          note: "private note",
        },
        point(0, 0),
      ],
      [{ ...point(7, null), lat: -2 }, point(1, -2.12345)],
    ];
    const expected = [
      [
        {
          lat: 3.123456789,
          lon: -4.987654321,
          elevation_m: 1234.568,
          time: "2026-07-12T01:00:00.000Z",
        },
        point(0, 0),
      ],
      [{ ...point(7, null), lat: -2 }, point(1, -2.123)],
    ];
    const quantized = quantizeRoute(input);
    expect(quantized).toMatchObject(expected);
    const xml = writeGpx(quantized);
    expect(xml).toContain(
      '<bounds minlat="-2" minlon="-4.987654321" maxlat="3.123456789" maxlon="7"/>',
    );
    expect(xml).not.toContain("private note");
    expect(parseGpx(xml)).toEqual({ segments: expected, warnings: [] });
    expect(input[0]![0]!.elevation_m).toBe(1234.56789);
  });
});
