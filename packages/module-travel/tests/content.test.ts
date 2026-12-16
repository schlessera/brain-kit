import { describe, expect, test } from "bun:test";
import { ZodError } from "zod";
import { parseTravelDocument } from "../src/content.js";

function trip(fields: string): string {
  return `---\ntype: trip\ntitle: Ithaca headland\ntrip_status: done\n${fields}\n---\nOdysseus returns to the same headland.\n`;
}

describe("canonical travel content", () => {
  test("preserves legacy journeys and unknown visit dates without inventing coordinates", () => {
    const legacy = parseTravelDocument(
      "---\ntype: travel\ntitle: Homecoming\nstatus: active\n---\n[[travel/ithaca/itinerary]]\n",
    );
    expect(legacy).toEqual({ type: "travel", title: "Homecoming", status: "active" });
    const document = parseTravelDocument(
      trip("visits:\n  - id: homecoming\n    date: null\n    party: [Odysseus, Penelope]"),
    );
    if (document.type !== "trip") throw new Error("Expected a parsed trip");
    expect(document.visits).toEqual([
      { id: "homecoming", date: null, party: ["Odysseus", "Penelope"] },
    ]);
    expect(document).not.toHaveProperty("coordinates");
  });

  test("rejects duplicate visit identities while allowing two visits on an unknown date", () => {
    const repeated = "visits:\n  - id: first\n    date: null\n  - id: first\n    date: null";
    expect(() => parseTravelDocument(trip(repeated))).toThrow(/duplicate.*visit/i);
    const distinct = parseTravelDocument(
      trip(repeated.replace(/id: first(?=\n    date: null$)/, "id: second")),
    );
    expect(distinct.visits).toEqual([
      { id: "first", date: null },
      { id: "second", date: null },
    ]);
  });

  test("requires exactly one primary route when routes are recorded", () => {
    const source = trip(
      "visits: [{id: homecoming}]\nroutes:\n  - {label: north, source: own plan, kind: planned}\n  - {label: south, source: own recording, kind: recorded}",
    );
    expect(() => parseTravelDocument(source)).toThrow(/primary/i);
    expect(
      parseTravelDocument(source.replace("kind: planned", "kind: planned, primary: true")).routes,
    ).toEqual([
      { label: "north", source: "own plan", kind: "planned", primary: true },
      { label: "south", source: "own recording", kind: "recorded" },
    ]);
    expect(() =>
      parseTravelDocument(
        source
          .replaceAll("kind: planned", "kind: planned, primary: true")
          .replace("kind: recorded", "kind: recorded, primary: true"),
      ),
    ).toThrow(/primary/i);
  });

  test("rejects a done trip without a visit and an invalid trip status", () => {
    expect(() => parseTravelDocument(trip("visits: []"))).toThrow(/visit/i);
    rejectField(
      trip("visits: [{id: homecoming}]").replace("trip_status: done", "trip_status: booked"),
      "trip_status",
    );
  });

  test("accepts unknown coordinates and the real origin but rejects invalid ranges", () => {
    const source = "---\ntype: place\ntitle: Ithaca\nplace_kind: spot\ncoordinates: null\n---\n";
    expect(parseTravelDocument(source).coordinates).toBeNull();
    expect(
      parseTravelDocument(source.replace("coordinates: null", "coordinates: {lat: 0, lon: 0}"))
        .coordinates,
    ).toEqual({ lat: 0, lon: 0 });
    rejectField(
      source.replace("coordinates: null", "coordinates: {lat: 91, lon: 0}"),
      "coordinates.lat",
    );
  });

  test("normalizes real YAML dates while rejecting nonexistent calendar days", () => {
    const source = trip("visits: [{id: homecoming, date: 2024-02-29}]");
    const data = parseTravelDocument(source);
    if (data.type !== "trip") throw new Error("Expected a parsed trip");
    expect(data.visits![0]!.date).toBe("2024-02-29");
    expect(() => parseTravelDocument(source.replace("2024-02-29", '"2026-02-30"'))).toThrow(
      /calendar/i,
    );
    expect(() => parseTravelDocument(source.replace("2024-02-29", "2026-02-30"))).toThrow(
      /calendar/i,
    );
  });
});

function rejectField(source: string, field: string): void {
  let paths: string[] = [];
  try {
    parseTravelDocument(source);
  } catch (error) {
    if (!(error instanceof ZodError)) throw error;
    paths = error.issues.map((issue) => issue.path.join("."));
  }
  expect([...new Set(paths)]).toEqual([field]);
}

const record = (data: object) => `---\n${JSON.stringify(data)}\n---\n`;
const route = { label: "coast", kind: "reference", primary: true } as const;
const outing = {
  type: "trip",
  title: "Headland",
  trip_status: "done",
  visits: [{ id: "first" }],
} as const;
const place = { type: "place", title: "Ithaca", place_kind: "country" } as const;

describe("travel field validation", () => {
  for (const [field, value] of Object.entries({
    label: "",
    source: "",
    kind: "suggested",
    primary: "yes",
    distance_km: -1,
    ascent_m: -1,
  })) {
    test(`rejects invalid route ${field}`, () => {
      rejectField(
        record({ ...outing, routes: [{ ...route, [field]: value }] }),
        `routes.0.${field}`,
      );
    });
  }
  for (const [reason, fields, path] of [
    ["non-web URL", { url: "ftp://example.org/coast" }, "url"],
    ["incomplete URL", { url: "https://" }, "url"],
    ["empty asset", { gpx: "" }, "gpx"],
    ["absolute asset", { gpx: "/coast.gpx" }, "gpx"],
    ["home asset", { gpx: "~/coast.gpx" }, "gpx"],
    ["backslash asset", { gpx: "routes\\coast.gpx" }, "gpx"],
    ["control character", { gpx: "coast\ngpx" }, "gpx"],
  ] as const) {
    test(`rejects route with ${reason}`, () => {
      rejectField(record({ ...outing, routes: [{ ...route, ...fields }] }), `routes.0.${path}`);
    });
  }

  for (const [field, value] of Object.entries({
    id: "First",
    party: [1],
    route: "",
    track: "/track.gpx",
    verdict: 42,
    photos: ["~/photo.jpg"],
    places: ["places/ithaca"],
  })) {
    test(`rejects invalid visit ${field}`, () => {
      const index = Array.isArray(value) ? ".0" : "";
      rejectField(
        record({ ...outing, visits: [{ id: "first", [field]: value }] }),
        `visits.0.${field}${index}`,
      );
    });
  }
  for (const field of ["distance_km", "ascent_m", "duration_s"]) {
    test(`rejects negative and nonnumeric actual ${field}`, () => {
      for (const value of [-1, "0"]) {
        rejectField(
          record({ ...outing, visits: [{ id: "first", actual: { [field]: value } }] }),
          `visits.0.actual.${field}`,
        );
      }
    });
  }
  for (const [field, value] of Object.entries({
    title: "",
    place_kind: "island",
    parent_place: "places/ithaca.txt",
    first_visit: "2026-02-29",
    last_visit: "yesterday",
    visit_count: 1.5,
  })) {
    test(`rejects invalid place ${field}`, () =>
      rejectField(record({ ...place, [field]: value }), field));
  }
  test("requires strict coordinate and visit reference pairs", () => {
    rejectField(record({ ...place, coordinates: { lat: 0, lon: 0, altitude: 0 } }), "coordinates");
    const reference = { document: "trips/coast.md", visit: "first" };
    rejectField(record({ ...place, visits: [{ ...reference, date: null }] }), "visits.0");
    rejectField(
      record({ ...place, visits: [{ ...reference, visit: "-first" }] }),
      "visits.0.visit",
    );
    rejectField(
      record({ ...place, visits: [{ ...reference, document: "trips/coast" }] }),
      "visits.0.document",
    );
    rejectField(record({ ...place, visit_count: -1 }), "visit_count");
  });
  test("includes both coordinate limits and rejects values outside them", () => {
    for (const sign of [-1, 1]) {
      const coordinates = { lat: sign * 90, lon: sign * 180 };
      expect(parseTravelDocument(record({ ...place, coordinates }))).toEqual({
        ...place,
        coordinates,
      });
      rejectField(
        record({ ...place, coordinates: { ...coordinates, lat: sign * 91 } }),
        "coordinates.lat",
      );
      rejectField(
        record({ ...place, coordinates: { ...coordinates, lon: sign * 181 } }),
        "coordinates.lon",
      );
    }
  });
  test("checks title, place paths and cover on the owning document", () => {
    rejectField(record({ ...outing, title: "" }), "title");
    rejectField(record({ ...outing, places: ["places/ithaca"] }), "places.0");
    rejectField(record({ ...outing, cover: "/cover.jpg" }), "cover");
  });
  test("distinguishes duplicate routes from unknown visit routes", () => {
    expect(() =>
      parseTravelDocument(record({ ...outing, routes: [route, { ...route, primary: false }] })),
    ).toThrow("Duplicate route label");
    expect(() =>
      parseTravelDocument(
        record({ ...outing, routes: [route], visits: [{ id: "first", route: "north" }] }),
      ),
    ).toThrow("Visit first names an unknown route: north");
  });
  test("retains extensions, zero measurements and explicitly unknown fields", () => {
    const source = {
      ...outing,
      season: "summer",
      routes: [
        {
          ...route,
          url: "http://example.org/coast",
          source: null,
          distance_km: 0,
          ascent_m: null,
          surface: "sand",
        },
      ],
      visits: [
        {
          id: "day-1",
          route: "coast",
          actual: { distance_km: null, ascent_m: 0, duration_s: 0, stops: 2 },
          tide: "high",
        },
        { id: "2", party: null, route: null, actual: null },
      ],
    };
    expect(parseTravelDocument(record(source))).toEqual(source);
    const island = {
      ...place,
      parent_place: null,
      visit_count: 0,
      first_visit: null,
      last_visit: null,
      region: "Ionian",
    };
    expect(parseTravelDocument(record(island))).toEqual(island);
  });
});
