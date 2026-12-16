import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tempDirs } from "../../../tests/helpers/temp";
import {
  readTravelCorpus,
  summarizeAllPlaceVisits,
  summarizePlaceVisits,
  type TravelCorpus,
  type TravelDocument,
} from "../src/content.js";
import { renderPlaces, renderTrips } from "../src/sync.js";

const tempDir = tempDirs();
const country = "places/ithaca.md";
const town = "places/harbour.md";
const spot = "places/beach.md";
const trip = "trips/shore.md";
const journey = "travel/return.md";

function corpusFrom(files: Record<string, string>) {
  const root = tempDir("travel-");
  for (const [path, fields] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), `---\ntitle: Ithaca\n${fields}\n---\n`);
  }
  return readTravelCorpus(root);
}

test("reports each broken place, visit and asset on its owning file", () => {
  const { issues } = corpusFrom({
    [country]: `type: place
place_kind: country
visits:
  - {document: trips/missing.md, visit: first}
  - {document: places/ithaca.md, visit: first}
  - {document: trips/shore.md, visit: second}`,
    [town]: "type: place\nplace_kind: town\nparent_place: places/missing.md",
    [trip]: `type: trip
trip_status: done
places: [trips/shore.md]
cover: cover.jpg
routes: [{label: coast, kind: planned, primary: true, gpx: coast.gpx}]
visits:
  - id: first
    track: track.gpx
    photos: [photo.jpg, .]
    places: [places/cave.md]`,
  });
  const expected = [
    [country, "Unknown visit reference: trips/missing.md#first"],
    [country, "Unknown visit reference: places/ithaca.md#first"],
    [country, "Unknown visit reference: trips/shore.md#second"],
    [town, "Unknown place reference: places/missing.md"],
    [trip, "Unknown place reference: trips/shore.md"],
    [trip, "Unknown place reference: places/cave.md"],
    [trip, "Missing or escaping asset reference: ."],
    ...["cover.jpg", "coast.gpx", "track.gpx", "photo.jpg"].map((name) => [
      trip,
      `Missing asset reference: ${name}`,
    ]),
  ].map(([file, message]) => ({ file, message, level: "error" }));
  expect(issues).toHaveLength(expected.length);
  expect(issues).toEqual(expect.arrayContaining(expected));
});

test("reports invalid parent kinds and every member of a place cycle", () => {
  const { issues } = corpusFrom({
    [country]: "type: place\nplace_kind: country\nparent_place: places/harbour.md",
    [town]: "type: place\nplace_kind: town\nparent_place: places/ithaca.md",
    [spot]: "type: place\nplace_kind: spot",
    "places/cave.md": "type: place\nplace_kind: spot\nparent_place: places/beach.md",
    "places/port.md": "type: place\nplace_kind: city\nparent_place: places/cave.md",
    "places/city.md": "type: place\nplace_kind: city",
    "places/quay.md": "type: place\nplace_kind: town\nparent_place: places/city.md",
    "places/centre.md": "type: place\nplace_kind: city\nparent_place: places/city.md",
  });
  const hierarchy = "Place hierarchy must run from country to city/town to spot";
  const cycle = "Place hierarchy contains a cycle";
  expect(issues.map(({ file, message }) => [file, message]).sort()).toEqual(
    [
      [country, hierarchy],
      [country, cycle],
      [town, cycle],
      ["places/cave.md", hierarchy],
      ["places/port.md", hierarchy],
      ["places/quay.md", hierarchy],
      ["places/centre.md", hierarchy],
    ].sort(),
  );
});

// Deliberately reverse file and visit order. The same id on another document
// is a different event, but a second link to one event adds no visit.
function voyage(): TravelCorpus {
  return {
    issues: [],
    documents: new Map<string, TravelDocument>([
      [
        trip,
        {
          type: "trip",
          title: "Shore",
          trip_status: "done",
          places: [town],
          visits: [
            { id: "second", date: "2025-06-01", places: [town, spot] },
            { id: "first", date: "2026-07-12", places: [spot] },
          ],
        },
      ],
      [
        journey,
        {
          type: "travel",
          title: "Return",
          visits: [{ id: "first", date: "2026-01-01", places: [spot] }, { id: "lost" }],
        },
      ],
      [
        country,
        {
          type: "place",
          title: "Ithaca",
          place_kind: "country",
          visits: [
            { document: journey, visit: "lost" },
            { document: trip, visit: "first" },
          ],
        },
      ],
      [town, { type: "place", title: "Harbour", place_kind: "town", parent_place: country }],
      [
        spot,
        {
          type: "place",
          title: "Beach",
          place_kind: "spot",
          parent_place: town,
          coordinates: { lat: 0, lon: -1 },
          visits: [
            { document: trip, visit: "second" },
            { document: trip, visit: "second" },
          ],
          visit_count: 99,
          first_visit: null,
          last_visit: null,
        },
      ],
      ["places/scheria.md", { type: "place", title: "Scheria", place_kind: "country" }],
    ]),
  };
}

test("individual and bulk histories retain canonical identities and requested order", () => {
  const corpus = voyage();
  const first = { document: trip, visit: "first", date: "2026-07-12" };
  const second = { document: trip, visit: "second", date: "2025-06-01" };
  const expected = [
    {
      path: town,
      visit_count: 2,
      first_visit: second.date,
      last_visit: first.date,
      visits: [first, second],
    },
    {
      path: spot,
      visit_count: 3,
      first_visit: second.date,
      last_visit: first.date,
      visits: [{ document: journey, visit: "first", date: "2026-01-01" }, first, second],
    },
    {
      path: country,
      visit_count: 2,
      first_visit: null,
      last_visit: null,
      visits: [{ document: journey, visit: "lost", date: null }, first],
    },
  ];
  const paths = expected.map(({ path }) => path);
  expect(paths.map((path) => summarizePlaceVisits(corpus, path))).toEqual(expected);
  expect([...summarizeAllPlaceVisits(corpus, paths)]).toEqual(
    expected.map((row) => [row.path, row]),
  );
});

test("neither history API accepts a journey as a place", () => {
  const corpus = voyage();
  expect(() => summarizePlaceVisits(corpus, journey)).toThrow(`Not a place: ${journey}`);
  expect(() => summarizeAllPlaceVisits(corpus, [town, journey])).toThrow(`Not a place: ${journey}`);
});

test("country rollups deduplicate through towns while year tables keep local counts", () => {
  const rendered = renderPlaces(voyage(), "places/_index.md");
  expect(
    rendered.split("\n").filter((line) => line.startsWith("| [") || line.startsWith("#### ")),
  ).toEqual([
    "| [Ithaca](ithaca.md) | 4 | unknown | unknown |",
    "| [Beach](beach.md) | spot | [Harbour](harbour.md) | 3 | 2025-06-01 | 2026-07-12 | 0, -1 |",
    "| [Harbour](harbour.md) | town | [Ithaca](ithaca.md) | 2 | 2025-06-01 | 2026-07-12 | unknown |",
    "| [Ithaca](ithaca.md) | country | — | 2 | unknown | unknown | unknown |",
    "| [Scheria](scheria.md) | country | — | 0 | unknown | unknown | unknown |",
    "#### 2026",
    "| [Beach](beach.md) | 2 |",
    "| [Harbour](harbour.md) | 1 |",
    "| [Ithaca](ithaca.md) | 1 |",
    "#### 2025",
    "| [Beach](beach.md) | 1 |",
    "| [Harbour](harbour.md) | 1 |",
    "#### Unknown date",
    "| [Ithaca](ithaca.md) | 1 |",
  ]);
});

test("trip rows sort paths, merge place links and show only primary route metrics", () => {
  const corpus = voyage();
  const shore = corpus.documents.get(trip);
  if (shore?.type !== "trip") throw new Error("Missing shore trip");
  shore.visits?.reverse(); // Newest first in the document, oldest first in the table.
  corpus.documents.set("trips/Cliff (east).md", {
    type: "trip",
    title: "Cliff [east]",
    trip_status: "done",
    visits: [{ id: "first" }, { id: "second", date: "2026-07-12" }],
    routes: [
      { label: "north", kind: "planned", ascent_m: 10 },
      { label: "coast|east", kind: "recorded", primary: true, distance_km: 0, ascent_m: null },
    ],
  });
  corpus.documents.set("trips/port.md", {
    type: "trip",
    title: "Port",
    trip_status: "proposed",
    places: [town],
    routes: [{ label: "town", kind: "planned", primary: true, distance_km: 2, ascent_m: 30 }],
  });
  corpus.documents.set("trips/cave.md", {
    type: "trip",
    title: "Cave",
    trip_status: "dismissed",
    visits: [{ id: "first" }],
  });
  expect(
    renderTrips(corpus, "trips/_index.md")
      .split("\n")
      .filter((line) => line.startsWith("| [") || line.startsWith("### ")),
  ).toEqual([
    "### Done",
    "| [Cliff \\[east\\]](Cliff%20%28east%29.md) | 2 | unknown | unknown | coast\\|east | 0 | unknown | — |",
    "| [Shore](shore.md) | 2 | 2025-06-01 | 2026-07-12 | — | — | — | [Beach](../places/beach.md), [Harbour](../places/harbour.md) |",
    "### Proposed",
    "| [Port](port.md) | town | 2 | 30 | [Harbour](../places/harbour.md) |",
    "### Dismissed",
    "| [Cave](cave.md) | 1 |",
  ]);
});
