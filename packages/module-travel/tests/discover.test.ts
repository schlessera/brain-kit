import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { BRAIN_BIN, cleanup, keylessEnv, makeTempBrain } from "../../core/tests/cli-harness.js";

const origin = "https://www.outdooractive.com";
const robots = origin + "/robots.txt";
const index = origin + "/en/sitemap-index.xml";
const sitemap = origin + "/en/5130/tourismarea-sitemap.xml";
const region = origin + "/en/hiking-trails/ithaca/walks-on-ithaca/42/";
const second = origin + "/en/hiking-trails/ithaca/harbours/43/";
const guide = origin + "/en/travel-guide/islands/ithaca/45/";
const route = (id: number) => origin + `/en/route/hiking-trail/ithaca/harbour-walk/${id}/`;
const sub = (id: number) => origin + `/en/hiking-trails/ithaca-${id}/harbours/${id}/`;
const link = (url: string) => `<a href="${url}">Ithaca</a>`;
const ld = (value: unknown) =>
  `<script type="application/ld+json">${JSON.stringify(value)}</script>`;
const children = (...urls: string[]) =>
  `<section><h2>Subregions</h2>${urls.map(link).join("")}</section>`;
const geocode = "https://atlas.example/search?q=Ithaca&format=jsonv2&addressdetails=1&limit=10";
const ithaca = { display_name: "Ithaca, islands", lat: "0", lon: "0" };
const bounded = { ...ithaca, boundingbox: ["-1", "1", "-2", "2"] };
const area = (url: string) => `<url><loc>${url}</loc></url>`;
const list = (urls: string[]) => `<urlset>${urls.map(area).join("")}</urlset>`;
function page(lat = 0) {
  return ld({
    "@type": ["SportsActivityLocation", "Article"],
    name: "Walk to the harbour",
    description: "Never copy the logbook",
    geo: { "@type": "GeoShape", line: "forbidden geometry" },
    potentialAction: {
      distance: { value: 4500, unitCode: "MTR" },
      fromLocation: { geo: { latitude: lat, longitude: 0 } },
      toLocation: { geo: { latitude: 7, longitude: 8 } },
    },
    additionalProperty: [
      { name: "elevation_ascent", value: 0 },
      { name: "elevation_descent", value: 10 },
      { name: "duration", value: 75 },
      { name: "difficulty", value: "easy" },
      { name: "Round trip", value: true },
    ],
  });
}
type Replies = Record<
  string,
  {
    body?: string;
    status?: number;
    location?: string;
    error?: string;
    bodyError?: string;
    nextLookup?: "unresolved" | "private";
  }
>;
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) cleanup(dir);
});
function setup(enableGeo = false, activity = "hiking") {
  const root = makeTempBrain({ empty: true }),
    home = makeTempBrain({ empty: true });
  roots.push(root, home);
  writeFileSync(
    join(root, "brain.config.json"),
    JSON.stringify({
      modules: { "@schlessera/brain-module-travel": {} },
      ...(enableGeo
        ? {
            geo: {
              userAgent: "Ithaca/1",
              geocoding: { enabled: true, url: "https://atlas.example" },
            },
          }
        : {}),
    }),
  );
  const requests = join(home, "requests"),
    replay = join(home, "replay");
  const replies: Replies = {
    [robots]: { body: "User-agent: *\nContent-Signal: ai-input=yes\nDisallow: /api/\n" },
    [index]: {
      body: `<sitemapindex><sitemap><loc>${sitemap}</loc></sitemap><sitemap><loc>${origin}/en/5130/tour-sitemap.xml</loc></sitemap></sitemapindex>`,
    },
    [sitemap]: {
      body: `<urlset xmlns:xhtml="http://www.w3.org/1999/xhtml"><url><loc>${region}</loc><xhtml:link rel="alternate" hreflang="el" href="${origin}/el/pezoporia/ithaki/ithaki/42/"/></url></urlset>`,
    },
    [region]: {
      body:
        `<script>regionId: "45"</script>` +
        link(guide) +
        link(route(1)) +
        link(route(2)) +
        link(route(1)) +
        link("/api/secret") +
        link("/en/route/download.gpx") +
        link("https://troy.example/en/route/hiking-trail/ithaca/harbour/3/"),
    },
    [guide]: {
      body: ld({ "@type": "SportsActivityLocation", geo: { latitude: 0, longitude: 0 } }),
    },
    [route(1)]: { body: page() },
    [route(2)]: {
      body: ld({
        "@type": "SportsActivityLocation",
        name: "Walk to the palace",
        amenityFeature: [{ name: "difficulty", value: "hard" }],
      }),
    },
  };
  async function run(...args: string[]) {
    const human = args.includes("--human");
    writeFileSync(requests, "");
    writeFileSync(replay, JSON.stringify({ log: requests, replies }));
    const child = Bun.spawn(
      [
        "bun",
        "--preload",
        join(import.meta.dir, "discover-replay.ts"),
        BRAIN_BIN,
        "travel",
        "discover",
        "--activity",
        activity,
        ...(human ? [] : ["--json"]),
        ...args,
      ],
      {
        env: { ...keylessEnv(root), HOME: home, ROUTE_REPLAY: replay },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const log = readFileSync(requests, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    for (const request of log) {
      expect(request.method).toBe("GET");
      if (request.url.startsWith(origin))
        expect(request.headers["user-agent"]).toStartWith("brain-scrape");
    }
    return {
      code,
      stderr,
      stdout,
      urls: log.map((r) => r.url),
      discovery: !human && stdout ? JSON.parse(stdout).discovery : null,
    };
  }
  return { run, replies, root, home };
}

test("real discovery CLI matches a translated name, returns only attributed facts and never reads geometry", async () => {
  const { run, root } = setup();
  const result = await run("Ithaki");
  expect(result.code, result.stderr).toBe(0);
  expect(result.urls).toEqual([robots, index, sitemap, region, route(1), route(2)]);
  expect(result.discovery).toEqual({
    status: "ok",
    partial: false,
    attribution: "Outdooractive",
    regions: [{ name: "ithaca", url: region }],
    counts: { fetches: 5, routes: 2, results: 2, subregions: 0 },
    candidates: [
      {
        name: "Walk to the harbour",
        distance_km: 4.5,
        ascent_m: 0,
        descent_m: 10,
        duration_min: 75,
        difficulty: "easy",
        shape: "loop",
        start: { lat: 0, lon: 0 },
        region: "ithaca",
        url: route(1),
        attribution: "Outdooractive",
      },
      {
        name: "Walk to the palace",
        distance_km: null,
        ascent_m: null,
        descent_m: null,
        duration_min: null,
        difficulty: "hard",
        shape: null,
        start: null,
        region: "ithaca",
        url: route(2),
        attribution: "Outdooractive",
      },
    ],
  });
  expect(readdirSync(root).sort()).toEqual(["brain.config.json", "node_modules"]);
});

test("geocoding uses the configured service, checks each centre and drops an outside start", async () => {
  const { run, replies } = setup(true);
  replies[geocode] = { body: JSON.stringify([bounded]) };
  replies[sitemap] = { body: list([region, second]) };
  const elsewhere = origin + "/en/travel-guide/islands/harbours/46/";
  replies[second] = { body: '<script>regionId: "46"</script>' + link(elsewhere) + link(route(3)) };
  replies[elsewhere] = {
    body: ld({ "@type": "SportsActivityLocation", geo: { latitude: 7, longitude: 8 } }),
  };
  replies[route(2)] = { body: page(2) };
  const result = await run("Ithaca");
  expect(result.code, result.stderr).toBe(0);
  expect(result.urls).toEqual([
    robots,
    index,
    sitemap,
    geocode,
    region,
    guide,
    second,
    elsewhere,
    route(1),
    route(2),
  ]);
  expect(result.discovery.regions).toEqual([{ name: "ithaca", url: region }]);
  expect(result.discovery.candidates.map((c: { url: string }) => c.url)).toEqual([route(1)]);
  expect(result.discovery.counts).toEqual({ fetches: 9, routes: 2, results: 1, subregions: 0 });
});

test("ambiguous matches require a choice, an empty region match makes no page requests", async () => {
  const { run, replies } = setup();
  replies[sitemap] = { body: list([region, second]) };
  const result = await run("Ithaca");
  expect(result.code, result.stderr).toBe(0);
  expect(result.urls).toEqual([robots, index, sitemap]);
  expect(result.discovery.status).toBe("ambiguous");
  expect(result.discovery.regions).toEqual([
    { name: "ithaca", url: region },
    { name: "ithaca", url: second },
  ]);
  expect(result.discovery.candidates).toEqual([]);
  const picked = await run("Ithaca", "--region-id", "42");
  expect(picked.code, picked.stderr).toBe(0);
  expect(picked.urls).toEqual([robots, region, route(1), route(2)]);
  const empty = await run("Ogygia", "--region-id", "42");
  expect(empty.code, empty.stderr).toBe(0);
  expect(empty.urls).toEqual([robots]);
  expect(empty.discovery.status).toBe("empty");
});

test("sitemap cache contains only geography, hits within a week and refreshes after expiry", async () => {
  const { run, home } = setup();
  const first = await run("Ithaca");
  expect(first.code, first.stderr).toBe(0);
  const dir = join(home, ".cache", "brain-kit", "travel", "outdooractive-5130");
  const indexFile = join(dir, "index.json"),
    file = join(dir, "tourismarea-sitemap.xml.json");
  expect(JSON.parse(readFileSync(indexFile, "utf8"))).toEqual([sitemap]);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([
    { url: region, names: ["ithaca", "ithaki"] },
  ]);
  const cached = await run("Ithaca");
  expect(cached.code, cached.stderr).toBe(0);
  expect(cached.urls).toEqual([robots, region, route(1), route(2)]);
  expect(cached.discovery.counts.fetches).toBe(3);
  const old = new Date(Date.now() - 7 * 86400000);
  utimesSync(file, old, old);
  utimesSync(indexFile, old, old);
  const refreshed = await run("Ithaca");
  expect(refreshed.code, refreshed.stderr).toBe(0);
  expect(refreshed.urls).toEqual(first.urls);
});

test("a user cache symlink into the brain disables disk caching without disabling discovery", async () => {
  const { root, home, run } = setup();
  mkdirSync(join(home, ".cache"));
  symlinkSync(root, join(home, ".cache", "brain-kit"));
  const result = await run("Ithaca");
  expect(result.code, result.stderr).toBe(0);
  expect(result.discovery.counts.results).toBe(2);
  expect(readdirSync(root).sort()).toEqual(["brain.config.json", "node_modules"]);
});

test("a cache file is private, replaced whole, and never written through a link", async () => {
  const { home, run } = setup();
  const dir = join(home, ".cache/brain-kit/travel/outdooractive-5130");
  const file = join(dir, "tourismarea-sitemap.xml.json");
  const mode = () => lstatSync(file).mode & 0o777;
  expect((await run("Ithaca")).code).toBe(0);
  expect(mode()).toBe(0o600);
  // A stale map is replaced by a new private file. A reader of the old one
  // keeps its complete text.
  const old = new Date(Date.now() - 7 * 86400000),
    reader = join(home, "reader");
  writeFileSync(file, "old map");
  chmodSync(file, 0o644);
  utimesSync(file, old, old);
  linkSync(file, reader);
  const stale = await run("Ithaca");
  expect(stale.code, stale.stderr).toBe(0);
  expect(readFileSync(reader, "utf8")).toBe("old map");
  expect(JSON.parse(readFileSync(file, "utf8"))[0].url).toBe(region);
  expect(mode()).toBe(0o600);
  // A link at the cache file is neither read nor written, and stays.
  const outside = join(home, "logbook.md");
  writeFileSync(outside, "Day one");
  rmSync(file);
  symlinkSync(outside, file);
  for (let i = 0; i < 2; i++) {
    const linked = await run("Ithaca");
    expect(linked.code, linked.stderr).toBe(0);
    expect(linked.urls).toEqual([robots, sitemap, region, route(1), route(2)]);
    expect(readFileSync(outside, "utf8")).toBe("Day one");
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
  }
  // No temporary file is left behind, also after a refused write.
  expect(readdirSync(dir).sort()).toEqual(["index.json", "tourismarea-sitemap.xml.json"]);
});

test("disallowed paths, AI refusals and unavailable rules stop before content, even with geocoding", async () => {
  const { run, replies } = setup(true);
  for (const [rules, error] of [
    ["User-agent: *\nContent-Signal: ai-input=yes\nDisallow: /en/", /robots.txt disallows/],
    ["User-agent: *\nAllow: /\nUser-agent: brain-scrape\nDisallow: /", /robots.txt disallows/],
    ["User-agent: *\nAllow: /\nContent-Signal: ai-input=no", /Content-Signal/],
    ["User-agent: *\nContent-Signal: /en/ ai-input=no", /Content-Signal/],
    ["", /could not be verified/],
  ] as const) {
    replies[robots] = { body: rules };
    const result = await run("Ithaca");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(error);
    expect(result.stdout).toBe("");
    expect(result.urls).toEqual([robots]);
  }
});

test("a later refusal or redirect never dispatches the prohibited request or prints its body", async () => {
  const { run, replies } = setup();
  replies[robots] = { body: "User-agent: *\nContent-Signal: /en/route/ ai-input=no" };
  const denied = await run("Ithaca");
  expect(denied.code).toBe(1);
  expect(denied.stderr).toContain("Content-Signal");
  expect(denied.urls).toEqual([robots, index, sitemap, region]);
  replies[robots] = { body: "User-agent: *\nAllow: /" };
  replies[region] = {
    status: 302,
    location: origin + "/api/secret",
    body: "Never copy the logbook",
  };
  const redirected = await run("Ithaca");
  expect(redirected.code).toBe(1);
  expect(redirected.stderr).toContain("HTTP 302");
  expect(redirected.stderr).not.toContain("logbook");
  expect(redirected.urls).toEqual([robots, region]);
});

test("the 30-fetch budget includes sitemap misses, and 20 matches stop before subregions", async () => {
  const { run, replies } = setup();
  const links = Array.from({ length: 40 }, (_, i) => route(i + 1));
  replies[region] = { body: links.map(link).join("") + children(sub(1)) };
  for (const url of links) replies[url] = { body: page() };
  const budget = await run("Ithaca", "--max-km", "4");
  expect(budget.code, budget.stderr).toBe(0);
  expect(budget.discovery.status).toBe("partial");
  expect(budget.urls).toEqual([robots, index, sitemap, region, ...links.slice(0, 27)]);
  expect(budget.discovery.counts).toEqual({ fetches: 30, routes: 27, results: 0, subregions: 0 });
  const enough = await run(
    "Ithaca",
    "--min-km",
    "4.5",
    "--max-ascent-m",
    "0",
    "--max-duration-min",
    "75",
    "--difficulty",
    "easy",
    "--shape",
    "loop",
  );
  expect(enough.code, enough.stderr).toBe(0);
  expect(enough.discovery.status).toBe("partial");
  expect(enough.urls).toEqual([robots, region, ...links.slice(0, 20)]);
  expect(enough.discovery.candidates).toHaveLength(20);
});

test("filters reject unknowns, subregion exploration is one level deep and limited to three", async () => {
  const { run, replies } = setup();
  replies[region] = {
    body:
      link(route(2)) + "<nav>" + link(sub(6)) + "</nav>" + children(sub(1), sub(2), sub(3), sub(4)),
  };
  for (const i of [1, 2, 3]) replies[sub(i)] = { body: link(route(1)) + children(sub(5)) };
  const result = await run("Ithaca", "--max-duration-min", "74");
  expect(result.code, result.stderr).toBe(0);
  expect(result.urls).toEqual([
    robots,
    index,
    sitemap,
    region,
    route(2),
    sub(1),
    route(1),
    sub(2),
    sub(3),
  ]);
  expect(result.discovery.counts).toEqual({ fetches: 8, routes: 2, results: 0, subregions: 3 });
  expect(result.discovery.status).toBe("partial");
});

test("invalid filters are rejected before the first request", async () => {
  const { run } = setup();
  const result = await run("Ithaca", "--max-km", "-1");
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("--max-km");
  expect(result.urls).toEqual([]);
});

test("one unavailable geography page leaves partial matches and never becomes a complete cache hit", async () => {
  const { run, replies } = setup();
  const commune = origin + "/en/5130/commune-sitemap.xml?page=1";
  replies[index]!.body = replies[index]!.body!.replace(
    "</sitemapindex>",
    `<sitemap><loc>${commune}</loc></sitemap></sitemapindex>`,
  );
  replies[commune] = { status: 503 };
  const partial = await run("Ithaca");
  expect(partial.code, partial.stderr).toBe(0);
  expect(partial.discovery.status).toBe("partial");
  expect(partial.discovery.partial).toBe(true);
  expect(partial.discovery.candidates).toHaveLength(2);
  expect(partial.urls).toEqual([robots, index, sitemap, commune, region, route(1), route(2)]);
  replies[commune] = { body: list([second]) };
  const retry = await run("Ithaca");
  expect(retry.code, retry.stderr).toBe(0);
  expect(retry.discovery.status).toBe("ambiguous");
  expect(retry.discovery.partial).toBe(false);
  expect(retry.urls).toEqual([robots, commune]);
});

test("only the requested activity spends route slots on the main page and its children", async () => {
  const { run, replies } = setup();
  const ride = route(3).replace("hiking-trail", "cycling-route");
  const walk = route(4).replace("hiking-trail", "walking-route");
  replies[region] = { body: link(ride) + link(route(1)) + children(sub(7)) };
  replies[sub(7)] = { body: link(walk) + link(route(2)) };
  replies[ride] = replies[walk] = { body: page() };
  const result = await run("Ithaca");
  expect(result.code, result.stderr).toBe(0);
  expect(result.urls).toEqual([robots, index, sitemap, region, route(1), sub(7), route(2)]);
  expect(result.discovery.counts).toEqual({ fetches: 6, routes: 2, results: 2, subregions: 1 });
});

test("only explicit subregions qualify and a rejected region cannot reenter as a child", async () => {
  const { run, replies } = setup(true);
  replies[geocode] = { body: JSON.stringify([bounded]) };
  replies[sitemap] = { body: list([region, second]) };
  const otherGuide = guide.replace("/45/", "/46/");
  replies[second] = { body: "<script>regionId: 46</script>" + link(otherGuide) + link(route(2)) };
  replies[otherGuide] = {
    body: ld({ "@type": "SportsActivityLocation", geo: { latitude: 7, longitude: 8 } }),
  };
  replies[region]!.body =
    "<script>regionId: 45</script>" +
    link(guide) +
    link(route(1)) +
    "<section><h2>Related regions</h2>" +
    link(second) +
    link(sub(6)) +
    "</section>" +
    children(second, sub(7));
  replies[sub(6)] = { body: link(route(2)) };
  replies[sub(7)] = { body: link(route(3)) };
  replies[route(3)] = { body: page() };
  const result = await run("Ithaca");
  expect(result.code, result.stderr).toBe(0);
  expect(result.urls).toEqual([
    robots,
    index,
    sitemap,
    geocode,
    region,
    guide,
    second,
    otherGuide,
    route(1),
    sub(7),
    route(3),
  ]);
  expect(result.discovery.candidates.map((c: { url: string }) => c.url)).toEqual([
    route(1),
    route(3),
  ]);
});

test("title aliases for one region resolve once, including an explicit region choice", async () => {
  const { run, replies } = setup();
  const alias = region.replace("walks-on-ithaca", "new-walks");
  replies[sitemap] = { body: list([region, alias]) };
  for (const extra of [[], ["--region-id", "42"]]) {
    const result = await run("Ithaca", ...extra);
    expect(result.code, result.stderr).toBe(0);
    expect(result.discovery.status).toBe("ok");
    expect(result.discovery.regions).toEqual([{ name: "ithaca", url: region }]);
    expect(result.discovery.counts.routes).toBe(2);
  }
});

test("aliases share one subregion slot and one route slot across pages", async () => {
  const { run, replies } = setup();
  const parentAlias = region.replace("walks-on-ithaca", "new-walks");
  const childAlias = sub(1).replace("harbours", "quays");
  const routeAlias = route(1).replace("harbour-walk", "quay-walk");
  replies[region] = { body: link(route(1)) + children(parentAlias, sub(1), childAlias, sub(2)) };
  replies[parentAlias] = replies[childAlias] = { body: link(route(1)) };
  replies[sub(1)] = { body: link(routeAlias) };
  replies[sub(2)] = { body: link(route(2)) };
  replies[routeAlias] = { body: page() };
  const result = await run("Ithaca");
  expect(result.code, result.stderr).toBe(0);
  expect(result.urls).toEqual([robots, index, sitemap, region, route(1), sub(1), sub(2), route(2)]);
  expect(result.discovery.counts).toEqual({ fetches: 7, routes: 2, results: 2, subregions: 2 });
});

test("the requested route owns its facts even when a shorter route is listed first", async () => {
  const { run, replies } = setup();
  const facts = (url: string, distance: number) => ({
    "@type": "SportsActivityLocation",
    url,
    potentialAction: { distance },
  });
  replies[region] = { body: link(route(1)) + link(route(2)) };
  replies[route(1)] = { body: ld({ "@graph": [facts(route(3), 4000), facts(route(1), 9500)] }) };
  replies[route(2)] = { body: ld([facts(route(2).replace("harbour-walk", "quay"), 5000)]) };
  const result = await run("Ithaca", "--max-km", "8");
  expect(result.code, result.stderr).toBe(0);
  expect(result.discovery.candidates).toMatchObject([{ url: route(2), distance_km: 5 }]);
  expect(result.discovery.status).toBe("ok");
  replies[route(1)] = { body: ld(facts(route(3), 4000)) };
  const mismatch = await run("Ithaca");
  expect(mismatch.code, mismatch.stderr).toBe(0);
  expect(mismatch.discovery.status).toBe("partial");
  expect(mismatch.discovery.candidates).toHaveLength(1);
});

test("a guide verifies its own centre even with a different location listed first", async () => {
  const { run, replies } = setup(true);
  replies[geocode] = { body: JSON.stringify([bounded]) };
  replies[guide] = {
    body: ld([
      {
        "@type": "SportsActivityLocation",
        url: guide.replace("/45/", "/46/"),
        geo: { latitude: 7, longitude: 8 },
      },
      { "@type": "SportsActivityLocation", url: guide, geo: { latitude: 0, longitude: 0 } },
    ]),
  };
  const result = await run("Ithaca");
  expect(result.code, result.stderr).toBe(0);
  expect(result.discovery.status).toBe("ok");
  expect(result.discovery.counts.routes).toBe(2);
});

test.each([
  ["cycling", "5090", "cycling-routes", "cycling-route"],
  ["walking", "5160", "walks", "walking-route"],
  ["mtb", "5101", "mountain-bike-tours", "mountain-bike-tour"],
  ["trail-running", "5171", "trail-runs", "trail-running"],
  ["via-ferrata", "5190", "via-ferratas", "via-ferrata"],
])(
  "%s discovery keeps the chosen category and excludes a hiking teaser",
  async (activity, category, regions, kind) => {
    const { run, replies } = setup(false, activity);
    const geography = sitemap.replace("5130", category);
    const selected = region.replace("hiking-trails", regions);
    const excursion = route(3).replace("hiking-trail", kind);
    replies[index] = {
      body: `<sitemapindex><sitemap><loc>${geography}</loc></sitemap></sitemapindex>`,
    };
    replies[geography] = { body: list([selected]) };
    replies[selected] = { body: link(route(1)) + link(excursion) };
    replies[excursion] = {
      body: ld({
        "@type": "SportsActivityLocation",
        "@id": excursion + "#trip",
        name: "To the harbour",
      }),
    };
    const result = await run("Ithaca");
    expect(result.code, result.stderr).toBe(0);
    expect(result.urls).toEqual([robots, index, geography, selected, excursion]);
    expect(result.discovery.candidates).toMatchObject([{ url: excursion, name: "To the harbour" }]);
  },
);

test("an unavailable subregion costs one of three attempts and preserves earlier matches", async () => {
  const { run, replies } = setup();
  replies[region] = { body: link(route(1)) + children(sub(3), sub(4), sub(5), sub(6)) };
  replies[sub(3)] = { status: 503 };
  replies[sub(4)] = { body: link(route(2)) };
  replies[sub(5)] = { status: 404 };
  replies[sub(6)] = { body: link(route(3)) };
  replies[route(3)] = { body: page() };
  const result = await run("Ithaca");
  expect(result.code, result.stderr).toBe(0);
  expect(result.urls).toEqual([
    robots,
    index,
    sitemap,
    region,
    route(1),
    sub(3),
    sub(4),
    route(2),
    sub(5),
  ]);
  expect(result.discovery.status).toBe("partial");
  expect(result.discovery.counts).toEqual({ fetches: 8, routes: 2, results: 2, subregions: 3 });
  expect(result.discovery.candidates.map((c: { url: string }) => c.url)).toEqual([
    route(1),
    route(2),
  ]);
  replies[robots] = {
    body: "User-agent: *\nContent-Signal: /en/hiking-trails/ithaca-3/ ai-input=no",
  };
  const denied = await run("Ithaca");
  expect(denied.code).toBe(1);
  expect(denied.stderr).toContain("Content-Signal");
  expect(denied.stdout).toBe("");
  expect(denied.urls).toEqual([robots, region, route(1)]);
});

test("a geocoded place without bounds cannot authorize unverified region matches", async () => {
  const { run, replies } = setup(true);
  replies[geocode] = { body: JSON.stringify([ithaca]) };
  replies[route(2)] = { body: page(7) };
  const result = await run("Ithaca");
  expect(result.code, result.stderr).toBe(0);
  expect(result.discovery.status).toBe("partial");
  expect(result.discovery.partial).toBe(true);
  expect(result.discovery.candidates).toEqual([]);
  expect(result.urls).toEqual([robots, index, sitemap, geocode]);
});

test("mixed geocoder bounds preserve verified starts with a coverage warning", async () => {
  const { run, replies } = setup(true);
  replies[geocode] = { body: JSON.stringify([bounded, { ...ithaca, lat: "7" }]) };
  replies[route(2)] = { body: page(7) };
  const result = await run("Ithaca");
  expect(result.code, result.stderr).toBe(0);
  expect(result.discovery.status).toBe("partial");
  expect(result.discovery.candidates).toMatchObject([{ url: route(1) }]);
  expect(result.urls).toEqual([robots, index, sitemap, geocode, region, guide, route(1), route(2)]);
});

test("blank and unrecognizable regions report partial coverage, filtered zero is empty", async () => {
  const { run, replies } = setup();
  for (const body of ["  ", "<main>Back after the festival</main>"]) {
    replies[region] = { body };
    const result = await run("Ithaca");
    expect(result.code, result.stderr).toBe(0);
    expect(result.discovery.status).toBe("partial");
    expect(result.discovery.candidates).toEqual([]);
  }
  replies[region] = { body: link(route(1)) + children(sub(3)) };
  replies[sub(3)] = { body: "" };
  const partial = await run("Ithaca");
  expect(partial.code, partial.stderr).toBe(0);
  expect(partial.discovery.status).toBe("partial");
  expect(partial.discovery.counts.results).toBe(1);
  replies[sub(3)] = { body: link(route(2)) };
  const empty = await run("Ithaca", "--min-km", "20");
  expect(empty.code, empty.stderr).toBe(0);
  expect(empty.discovery.status).toBe("empty");
  expect(empty.discovery.partial).toBe(false);
});

test("invalid geography entries leave coverage partial without caching incomplete pages", async () => {
  const { run, replies } = setup();
  const extra = sitemap.replace("tourismarea", "district");
  replies[index] = {
    body: `<sitemapindex><sitemap><loc>${sitemap}</loc></sitemap><sitemap><loc>${extra}</loc></sitemap></sitemapindex>`,
  };
  const invalid = origin + "/en/route/download.gpx";
  for (const body of [list([invalid]), list([invalid, sub(3)]), "<urlset/>", " "]) {
    replies[extra] = { body };
    const result = await run("Ithaca");
    expect(result.code, result.stderr).toBe(0);
    expect(result.discovery.status).toBe("partial");
    expect(result.discovery.counts.results).toBe(2);
    expect(result.urls).toContain(extra);
    expect(result.urls).not.toContain(invalid);
  }
  replies[extra] = { body: list([second]) };
  const retry = await run("Ithaca");
  expect(retry.code, retry.stderr).toBe(0);
  expect(retry.urls).toEqual([robots, extra]);
  expect(retry.discovery.status).toBe("ambiguous");
  expect(retry.discovery.partial).toBe(false);
});

test("capped ambiguity reports partial coverage in both output modes", async () => {
  const { run, replies } = setup();
  const matches = Array.from({ length: 21 }, (_, i) => region.replace("/42/", `/${100 + i}/`));
  replies[sitemap] = { body: list(matches) };
  const json = await run("Ithaca");
  expect(json.code, json.stderr).toBe(0);
  expect(json.discovery.status).toBe("ambiguous");
  expect(json.discovery.partial).toBe(true);
  expect(json.discovery.regions).toHaveLength(20);
  const human = await run("Ithaca", "--human");
  expect(human.code, human.stderr).toBe(0);
  expect(human.stdout).toContain("ambiguous");
  expect(human.stdout).toContain("partial");
  expect(human.stdout).toContain(matches[19]!);
  expect(human.stdout).not.toContain(matches[20]!);
});

test("an unreadable activity map cannot silently become an empty place match", async () => {
  const { run, replies } = setup(true);
  replies[sitemap] = { body: list([region.replace("hiking-trails", "cycling-routes")]) };
  const result = await run("Ithaca");
  expect(result.code, result.stderr).toBe(0);
  expect(result.urls).toEqual([robots, index, sitemap]);
  expect(result.discovery.status).toBe("partial");
  expect(result.discovery.regions).toEqual([]);
  expect(result.discovery.candidates).toEqual([]);
});

test("a malformed named signal cannot hide a wildcard AI refusal", async () => {
  const { run, replies } = setup();
  replies[robots] = {
    body: "User-agent: *\nContent-Signal: ai-input=no\n\nUser-agent: brain-scrape\nContent-Signal: ai-input=maybe",
  };
  const result = await run("Ithaca");
  expect(result.urls).toEqual([robots]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("Content-Signal refuses");
  expect(result.stdout).toBe("");
});

test("an error page served as robots.txt stops before any catalogue or geocoder request", async () => {
  const { run, replies } = setup(true);
  for (const body of [
    "<!doctype html><title>Unavailable</title><p>Back: soon</p>",
    "<html><pre>\nUser-agent: *\nAllow: /\n</pre></html>",
    "Service unavailable: try later",
  ]) {
    replies[robots] = { body };
    const result = await run("Ithaca");
    expect(result.urls).toEqual([robots]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("could not be verified");
    expect(result.stdout).toBe("");
  }
});

test("choosing a region keeps the other matches out of its child traversal", async () => {
  const { run, replies } = setup(true);
  const third = region.replace("/42/", "/44/");
  const guideFor = (id: number) => guide.replace("/45/", `/${id}/`);
  const centre = (lat: number) => ({
    body: ld({ "@type": "SportsActivityLocation", geo: { latitude: lat, longitude: 0 } }),
  });
  replies[geocode] = { body: JSON.stringify([bounded]) };
  replies[sitemap] = { body: list([region, second, third]) };
  replies[region] = {
    body: "<script>regionId: 45</script>" + link(guide) + link(route(1)) + children(second, sub(7)),
  };
  replies[second] = { body: "<script>regionId: 46</script>" + link(guideFor(46)) + link(route(2)) };
  replies[third] = { body: "<script>regionId: 47</script>" + link(guideFor(47)) };
  replies[guideFor(46)] = centre(7);
  replies[guideFor(47)] = centre(0);
  replies[sub(7)] = { body: link(route(3)) };
  replies[route(3)] = { body: page() };
  const choice = await run("Ithaca");
  expect(choice.code, choice.stderr).toBe(0);
  expect(choice.discovery.status).toBe("ambiguous");
  expect(choice.discovery.regions.map((r: { url: string }) => r.url)).toEqual([region, third]);
  const picked = await run("Ithaca", "--region-id", "42");
  expect(picked.code, picked.stderr).toBe(0);
  expect(picked.urls).toEqual([robots, region, guide, route(1), sub(7), route(3)]);
  expect(picked.discovery.candidates.map((c: { url: string }) => c.url)).toEqual([
    route(1),
    route(3),
  ]);
  // The skipped child was never checked against the bounds on this run.
  expect(picked.discovery.status).toBe("partial");
});

test("route facts need a compatible activity and prefer the exact URL over an alias", async () => {
  const { run, replies } = setup();
  const facts = (url: string, distance: number) => ({
    "@type": "SportsActivityLocation",
    url,
    potentialAction: { distance },
  });
  const ride = route(1).replace("hiking-trail", "cycling-route");
  const alias = route(1).replace("harbour-walk", "quay-walk");
  replies[region] = { body: link(route(1)) };
  for (const shorter of [ride, alias]) {
    replies[route(1)] = { body: ld([facts(shorter, 4000), facts(route(1), 9500)]) };
    const result = await run("Ithaca", "--max-km", "8");
    expect(result.code, result.stderr).toBe(0);
    expect(result.discovery.candidates).toEqual([]);
    expect(result.discovery.status).toBe("empty");
  }
  const other = route(1).replace("harbour-walk", "palace-walk");
  for (const entities of [[facts(ride, 4000)], [facts(alias, 4000), facts(other, 9500)]]) {
    replies[route(1)] = { body: ld(entities) };
    const result = await run("Ithaca");
    expect(result.code, result.stderr).toBe(0);
    expect(result.discovery.candidates).toEqual([]);
    expect(result.discovery.status).toBe("partial");
  }
});

test("a guide prefers its exact page over an alias and rejects another kind of place", async () => {
  const { run, replies } = setup(true);
  replies[geocode] = { body: JSON.stringify([bounded]) };
  const at = (url: string, latitude: number) => ({
    "@type": "SportsActivityLocation",
    url,
    geo: { latitude, longitude: 0 },
  });
  replies[guide] = { body: ld([at(guide.replace("ithaca", "troy"), 7), at(guide, 0)]) };
  const exact = await run("Ithaca");
  expect(exact.code, exact.stderr).toBe(0);
  expect(exact.discovery.status).toBe("ok");
  replies[guide] = { body: ld(at(guide.replace("islands", "cities"), 0)) };
  const other = await run("Ithaca");
  expect(other.code, other.stderr).toBe(0);
  expect(other.discovery).toMatchObject({ status: "partial", regions: [], candidates: [] });
  expect(other.urls).toEqual([robots, region, guide]);
});

test("conflicting guide IDs are not trusted and neither centre is requested", async () => {
  const { run, replies } = setup(true);
  replies[geocode] = { body: JSON.stringify([bounded]) };
  const other = guide.replace("/45/", "/46/");
  const routes = link(route(1));
  for (const body of [
    "<script>related = {regionId: 46}</script><script>regionId: 45</script>" +
      link(guide) +
      link(other),
    "<script>regionId: 46, regionId: 45</script>" + link(other),
  ]) {
    replies[region] = { body: body + routes };
    const result = await run("Ithaca");
    expect(result.urls.at(-1)).toBe(region);
    expect(result.code, result.stderr).toBe(0);
    expect(result.discovery).toMatchObject({ status: "partial", regions: [], candidates: [] });
  }
  replies[region] = {
    body:
      '<!-- regionId: 46 --><script>regionId: 45; x = {"regionId": "045"}</script>' +
      link(guide) +
      routes,
  };
  const repeated = await run("Ithaca");
  expect(repeated.code, repeated.stderr).toBe(0);
  expect(repeated.discovery.candidates).toHaveLength(1);
});

test("explicit units are converted before filtering and unsupported units stay unknown", async () => {
  const { run, replies } = setup();
  const measured = (distance: object, duration: object, ascent: object) => ({
    body: ld({
      "@type": "SportsActivityLocation",
      potentialAction: { distance },
      additionalProperty: [
        { name: "duration", ...duration },
        { name: "elevation_ascent", ...ascent },
      ],
    }),
  });
  replies[region] = { body: link(route(1)) };
  replies[route(1)] = measured(
    { value: 9.5, unitCode: "KMT" },
    { value: 2, unitCode: "HUR" },
    { value: 1, unitCode: "KMT", unitText: "km" },
  );
  const filtered = await run("Ithaca", "--max-duration-min", "30", "--max-ascent-m", "250");
  expect(filtered.code, filtered.stderr).toBe(0);
  expect(filtered.discovery.candidates).toEqual([]);
  expect((await run("Ithaca")).discovery.candidates).toMatchObject([
    { distance_km: 9.5, duration_min: 120, ascent_m: 1000 },
  ]);
  replies[route(1)] = measured(
    { value: 4500, unitText: "metres" },
    { value: 5400, unitText: "seconds" },
    { value: 100, unitCode: "FOT" },
  );
  expect((await run("Ithaca")).discovery.candidates).toMatchObject([
    { distance_km: 4.5, duration_min: 90, ascent_m: 30.48 },
  ]);
  replies[route(1)] = measured(
    { value: 4, unitCode: "MTR", unitText: "km" },
    { value: 2, unitCode: "MTR" },
    { value: 1, unitCode: "stadia" },
  );
  const unknown = await run("Ithaca");
  expect(unknown.discovery.candidates).toMatchObject([
    { distance_km: null, duration_min: null, ascent_m: null },
  ]);
  const unknownFiltered = await run("Ithaca", "--max-km", "8");
  expect(unknownFiltered.discovery.candidates).toEqual([]);
});

test("alternate names must belong to the same page before they can match a place", async () => {
  const { run, replies } = setup();
  const entry = (...hrefs: string[]) => ({
    body: `<urlset><url><loc>${region}</loc>${hrefs
      .map((href) => `<link rel="alternate" hreflang="el" href="${href}"/>`)
      .join("")}</url></urlset>`,
  });
  const greek = origin + "/el/pezoporia/ithaki/ithaki/42/";
  for (const wrong of [
    origin + "/en/cycling-routes/troy/rides/99/",
    origin + "/en/cycling-routes/troy/rides/42/",
    origin + "/el/pezoporia/troy/rides/99/",
    origin + "/el/pezoporia/troy/42/",
  ]) {
    replies[sitemap] = entry(wrong, greek);
    const troy = await run("Troy");
    expect(troy.code, troy.stderr).toBe(0);
    expect(troy.discovery.regions).toEqual([]);
    expect(troy.discovery.status).toBe("partial");
    // Valid names from the entry stay usable, but the map is not cached.
    const ithaki = await run("Ithaki");
    expect(ithaki.urls).toContain(sitemap);
    expect(ithaki.discovery.status).toBe("partial");
    expect(ithaki.discovery.counts.results).toBe(2);
  }
  replies[sitemap] = {
    body: `<urlset><url><loc>${region}</loc><link rel="alternate"/></url></urlset>`,
  };
  expect((await run("Ithaki")).discovery.status).toBe("partial");
  replies[sitemap] = entry(greek);
  const repaired = await run("Ithaki");
  expect(repaired.urls).toContain(sitemap);
  expect(repaired.discovery.status).toBe("ok");
  expect((await run("Ithaki")).urls).not.toContain(sitemap);
});

test("an unparseable geography map is discarded, leaves partial results and is retried", async () => {
  const { run, replies } = setup();
  const extra = sitemap.replace("tourismarea", "district");
  replies[index] = {
    body: `<sitemapindex><sitemap><loc>${sitemap}</loc></sitemap><sitemap><loc>${extra}</loc></sitemap></sitemapindex>`,
  };
  for (const body of [
    `<urlset>${area(second)}<url><loc>`,
    "<!doctype html><html><p>Never copy the logbook</p></html>",
    "<html><p>Never copy the logbook</p></html>",
    "Never copy the logbook",
  ]) {
    replies[extra] = { body };
    const result = await run("Ithaca");
    expect(result.code, result.stderr).toBe(0);
    expect(result.discovery.status).toBe("partial");
    expect(result.discovery.regions).toEqual([{ name: "ithaca", url: region }]);
    expect(result.discovery.counts.results).toBe(2);
    expect(result.urls).toContain(extra);
  }
  replies[extra] = { body: list([second]) };
  const retry = await run("Ithaca");
  expect(retry.code, retry.stderr).toBe(0);
  expect(retry.urls).toEqual([robots, extra]);
  expect(retry.discovery.status).toBe("ambiguous");
  expect(retry.discovery.partial).toBe(false);
});

test("an unreadable sitemap index fails without printing or caching the page", async () => {
  const { run, replies } = setup();
  const good = replies[index]!;
  replies[index] = { body: "<logbook>Never copy</logbook>" };
  const failed = await run("Ithaca");
  expect(failed.code).toBe(1);
  expect(failed.stderr.trim()).toBe(
    "Route discovery failed: Outdooractive sitemap index could not be read.",
  );
  expect(failed.urls).toEqual([robots, index]);
  replies[index] = good;
  const retry = await run("Ithaca");
  expect(retry.code, retry.stderr).toBe(0);
  expect(retry.urls).toContain(index);
});

/** Two or three geocoded matches, each with a guide centred on the place. */
function matchingRegions(ids: number[]) {
  const test = setup(true);
  test.replies[geocode] = { body: JSON.stringify([bounded]) };
  const urls = ids.map((id) => region.replace("/42/", `/${id}/`));
  const guides = ids.map((id) => guide.replace("/45/", `/${id + 100}/`));
  test.replies[sitemap] = { body: list(urls) };
  ids.forEach((id, i) => {
    test.replies[urls[i]!] = {
      body: `<script>regionId: ${id + 100}</script>` + link(guides[i]!) + link(route(id)),
    };
    test.replies[guides[i]!] = {
      body: ld({ "@type": "SportsActivityLocation", geo: { latitude: 0, longitude: 0 } }),
    };
    test.replies[route(id)] = { body: page() };
  });
  return { ...test, urls, guides };
}
const found = (discovery: { candidates: { url: string }[] }) =>
  discovery.candidates.map((c) => c.url);

test("an unavailable matching region or guide keeps the verified match", async () => {
  // The unavailable match can come before or after the verified one.
  for (const ids of [
    [42, 43],
    [43, 42],
  ]) {
    const { run, replies, urls, guides } = matchingRegions(ids);
    const lost = ids.indexOf(43),
      kept = ids.indexOf(42);
    replies[urls[kept]!]!.body += children(urls[lost]!);
    const good = replies[urls[lost]!]!;
    for (const [failing, status] of [
      [urls[lost]!, 503],
      [urls[lost]!, 404],
      [guides[lost]!, 503],
    ] as const) {
      replies[urls[lost]!] = good;
      const before = replies[failing]!;
      replies[failing] = { status };
      const result = await run("Ithaca");
      expect(result.code, result.stderr).toBe(0);
      expect(result.discovery.status).toBe("partial");
      expect(result.discovery.regions).toEqual([{ name: "ithaca", url: urls[kept] }]);
      expect(found(result.discovery)).toEqual([route(42)]);
      // The skipped match does not return as a child of the verified one.
      expect(result.urls.filter((url) => url === urls[lost])).toHaveLength(1);
      expect(result.urls).not.toContain(route(43));
      replies[failing] = before;
    }
  }
});

test("unavailable matches leave verified regions ambiguous, or no region at all", async () => {
  const { run, replies, urls } = matchingRegions([42, 43, 44]);
  replies[urls[1]!] = { status: 503 };
  const choice = await run("Ithaca");
  expect(choice.code, choice.stderr).toBe(0);
  expect(choice.discovery.status).toBe("ambiguous");
  expect(choice.discovery.partial).toBe(true);
  expect(choice.discovery.regions.map((r: { url: string }) => r.url)).toEqual([urls[0], urls[2]]);
  const picked = await run("Ithaca", "--region-id", "44");
  expect(found(picked.discovery)).toEqual([route(44)]);
  expect(picked.discovery.status).toBe("ok");
  const unavailable = await run("Ithaca", "--region-id", "43");
  expect(unavailable.code, unavailable.stderr).toBe(0);
  expect(unavailable.discovery).toMatchObject({ status: "partial", regions: [], candidates: [] });
  replies[urls[0]!] = replies[urls[2]!] = { status: 404 };
  const none = await run("Ithaca");
  expect(none.code, none.stderr).toBe(0);
  expect(none.discovery).toMatchObject({ status: "partial", regions: [], candidates: [] });
});

test("a sole name match that is unavailable is reported without candidates", async () => {
  const { run, replies } = setup();
  replies[region] = { status: 503 };
  const result = await run("Ithaca");
  expect(result.code, result.stderr).toBe(0);
  expect(result.urls).toEqual([robots, index, sitemap, region]);
  expect(result.discovery).toMatchObject({
    status: "partial",
    regions: [{ name: "ithaca", url: region }],
    candidates: [],
  });
});

test("a refused match remains an error beside a verified one", async () => {
  const { run, replies, urls, guides } = matchingRegions([42, 43]);
  const good = { ...replies };
  for (const [url, reply, error] of [
    [urls[1]!, { status: 403 }, "HTTP 403"],
    [guides[1]!, { status: 403 }, "HTTP 403"],
    [
      robots,
      { body: "User-agent: *\nContent-Signal: /en/hiking-trails/ithaca/*/43/ ai-input=no" },
      "Content-Signal refuses",
    ],
  ] as const) {
    Object.assign(replies, good);
    replies[url] = reply;
    const result = await run("Ithaca");
    expect(result.code, error).toBe(1);
    expect(result.stderr).toContain(error);
    expect(result.stdout).toBe("");
    expect(result.urls).not.toContain(route(42));
  }
});

test("every kind of unavailable page keeps earlier results, a refusal does not", async () => {
  const { run, replies } = setup();
  const extra = sitemap.replace("tourismarea", "district");
  replies[index] = {
    body: `<sitemapindex><sitemap><loc>${sitemap}</loc></sitemap><sitemap><loc>${extra}</loc></sitemap></sitemapindex>`,
  };
  replies[extra] = { status: 410 };
  replies[region] = { body: link(route(1)) + link(route(2)) + children(sub(3)) };
  for (const reply of [
    { status: 404 },
    { status: 410 },
    { status: 408 },
    { status: 503 },
    { status: 301, location: origin + "/api/secret" },
    { error: "ECONNRESET" },
    { error: "ConnectionRefused" },
    { body: "x".repeat(16 * 1024 * 1024 + 1) },
  ]) {
    replies[route(2)] = replies[sub(3)] = reply;
    const label = JSON.stringify(reply).slice(0, 60);
    const result = await run("Ithaca");
    expect(result.code, label + result.stderr).toBe(0);
    expect(result.discovery.status, label).toBe("partial");
    expect(found(result.discovery), label).toEqual([route(1)]);
    expect(result.discovery.counts, label).toMatchObject({ routes: 1, subregions: 1 });
    // A failed map is requested again, and a moved page is never followed.
    expect(result.urls, label).toContain(extra);
    expect(result.urls.slice(-4), label).toEqual([region, route(1), route(2), sub(3)]);
  }
  for (const status of [302, 401, 403, 429, 451]) {
    replies[route(2)] = { status, location: status === 302 ? origin + "/login" : undefined };
    const result = await run("Ithaca");
    expect(result.code, String(status)).toBe(1);
    expect(result.stderr).toContain("HTTP " + status);
    expect(result.stdout).toBe("");
    expect(result.urls.at(-1)).toBe(route(2));
  }
});

/** Ways a page can be read without establishing where its region is. */
const unverifiable = (id: number, guideUrl: string) => {
  const rest = link(route(id)) + children(sub(id));
  const script = (ids: string) => `<script>${ids}</script>` + link(guideUrl) + rest;
  const place = (geo: object, url = guideUrl) =>
    ld({ "@type": "SportsActivityLocation", url, geo });
  const good = script(`regionId: ${id + 100}`);
  return [
    ["no guide ID", link(guideUrl) + rest],
    ["empty page", ""],
    ["two guide IDs", script(`regionId: ${id + 100}, regionId: 7`)],
    ["no guide link", `<script>regionId: ${id + 100}</script>` + rest],
    ["guide without a centre", good, "<main>Back after the festival</main>"],
    ["guide without a longitude", good, place({ latitude: 0 })],
    ["guide of another place", good, place({ latitude: 0, longitude: 0 }, guide + "x")],
  ] as const;
};

test("a region that cannot be verified is skipped with its children, beside a verified one", async () => {
  // The uncertain match can come before or after the verified one.
  for (const ids of [
    [42, 43],
    [43, 42],
  ]) {
    const { run, replies, urls, guides } = matchingRegions(ids);
    const lost = ids.indexOf(43),
      kept = ids.indexOf(42);
    // The verified region also names the uncertain one as its child.
    replies[urls[kept]!]!.body += children(urls[lost]!);
    const good = { ...replies };
    for (const [label, body, guideBody] of unverifiable(43, guides[lost]!)) {
      Object.assign(replies, good);
      replies[urls[lost]!] = { body };
      if (guideBody) replies[guides[lost]!] = { body: guideBody };
      const result = await run("Ithaca");
      expect(result.code, label + result.stderr).toBe(0);
      expect(result.discovery.status, label).toBe("partial");
      expect(result.discovery.regions, label).toEqual([{ name: "ithaca", url: urls[kept] }]);
      expect(found(result.discovery), label).toEqual([route(42)]);
      expect(result.discovery.counts.subregions, label).toBe(0);
      expect(
        result.urls.filter((url) => url === urls[lost]),
        label,
      ).toHaveLength(1);
      expect(result.urls, label).not.toContain(route(43));
      expect(result.urls, label).not.toContain(sub(43));
    }
  }
});

test("uncertain regions leave verified ones ambiguous, and alone or chosen give no region", async () => {
  const { run, replies, urls, guides } = matchingRegions([42, 43, 44]);
  const good = { ...replies };
  for (const [label, body, guideBody] of unverifiable(43, guides[1]!)) {
    Object.assign(replies, good);
    replies[urls[1]!] = { body };
    if (guideBody) replies[guides[1]!] = { body: guideBody };
    const choice = await run("Ithaca");
    expect(choice.code, label + choice.stderr).toBe(0);
    expect(choice.discovery, label).toMatchObject({ status: "ambiguous", partial: true });
    expect(choice.discovery.regions.map((r: { url: string }) => r.url)).toEqual([urls[0], urls[2]]);
    expect(choice.discovery.candidates, label).toEqual([]);
    const picked = await run("Ithaca", "--region-id", "43");
    expect(picked.code, label + picked.stderr).toBe(0);
    expect(picked.discovery, label).toMatchObject({
      status: "partial",
      regions: [],
      candidates: [],
    });
    // Both verified regions are elsewhere, so the uncertain one is the only one left.
    for (const at of [0, 2])
      replies[guides[at]!] = {
        body: ld({ "@type": "SportsActivityLocation", geo: { latitude: 7, longitude: 0 } }),
      };
    const alone = await run("Ithaca");
    expect(alone.code, label + alone.stderr).toBe(0);
    expect(alone.discovery, label).toMatchObject({
      status: "partial",
      regions: [],
      candidates: [],
    });
    expect(alone.urls, label).not.toContain(route(43));
  }
});

test("a refusal stops discovery on every kind of page, even when its body cannot be read", async () => {
  const { run, replies, urls, guides } = matchingRegions([42, 43]);
  const extra = sitemap.replace("tourismarea", "district");
  replies[index] = {
    body: `<sitemapindex><sitemap><loc>${sitemap}</loc></sitemap><sitemap><loc>${extra}</loc></sitemap></sitemapindex>`,
  };
  replies[extra] = { status: 410 };
  replies[guides[1]!] = {
    body: ld({ "@type": "SportsActivityLocation", geo: { latitude: 7, longitude: 0 } }),
  };
  replies[urls[0]!]!.body += link(route(2)) + link(route(3)) + children(sub(7), sub(8));
  replies[route(2)] = replies[route(3)] = { body: page() };
  replies[sub(7)] = replies[sub(8)] = { body: link(route(42)) };
  const good = { ...replies };
  replies[index] = { status: 403, bodyError: "ECONNRESET" };
  const refused = await run("Ithaca");
  expect(refused.stderr).toContain("(HTTP 403)");
  expect(refused.urls).toEqual([robots, index]);
  replies[index] = good[index]!;
  const whole = await run("Ithaca");
  expect(whole.code, whole.stderr).toBe(0);
  expect(whole.discovery.counts).toMatchObject({ results: 3, subregions: 2 });
  for (const [status, bodies] of [
    [302, [{ bodyError: "ECONNRESET" }]],
    [401, [{ bodyError: "ECONNRESET" }]],
    [
      403,
      [
        {},
        { bodyError: "ECONNRESET" },
        { bodyError: "ConnectionRefused" },
        { bodyError: "ETIMEDOUT" },
        { bodyError: "ZlibError" },
        { body: "x".repeat(16 * 1024 * 1024 + 1) },
      ],
    ],
    [429, [{ bodyError: "ECONNRESET" }]],
    [451, [{ bodyError: "ECONNRESET" }]],
  ] as const)
    for (const body of bodies)
      // The district map is requested on every run, so it can be refused after caching.
      for (const url of [extra, urls[0]!, guides[0]!, route(2), sub(7)]) {
        Object.assign(replies, good);
        replies[url] = {
          status,
          location: status === 302 ? origin + "/login" : undefined,
          ...body,
        };
        const label = `${status} ${JSON.stringify(body).slice(0, 40)} ${url}`;
        const result = await run("Ithaca");
        expect(result.code, label).toBe(1);
        expect(result.stderr.trim(), label).toBe(
          `Route discovery failed: Outdooractive request failed (HTTP ${status}).`,
        );
        expect(result.stdout, label).toBe("");
        expect(result.urls.at(-1), label).toBe(url);
      }
}, 120_000);

test("a missing page or a success that is cut off is unavailable, not a refusal", async () => {
  const { run, replies } = setup();
  replies[region] = { body: link(route(1)) + link(route(2)) + link(route(3)) };
  replies[route(3)] = { body: page() };
  for (const reply of [
    { bodyError: "ECONNRESET" },
    { body: page(), bodyError: "ETIMEDOUT" },
    { status: 301, bodyError: "ECONNRESET" },
    { status: 404, bodyError: "ECONNRESET" },
    { status: 410, bodyError: "ECONNRESET" },
    { status: 503, bodyError: "ECONNRESET" },
  ]) {
    replies[route(2)] = reply;
    const label = JSON.stringify(reply).slice(-60);
    const result = await run("Ithaca");
    expect(result.code, label + result.stderr).toBe(0);
    expect(result.discovery.status, label).toBe("partial");
    expect(found(result.discovery), label).toEqual([route(1), route(3)]);
  }
});

/** A region page whose place slug is spelled as given, without re-encoding. */
const spelled = (slug: string, id: number) =>
  new URL(region.replace("/ithaca/", `/${slug}/`).replace("/42/", `/${id}/`)).href;

test("a place matches the ASCII spelling of its letters, typed composed or decomposed", async () => {
  const { run, replies } = setup();
  const cases = [
    // The accent-free and the expanded slug are both whole-name matches.
    ["Schönhafen", "schoenhafen", "schonhafen"],
    ["Zyklopenküste", "zyklopenkueste", "zyklopenkuste"],
    ["Ääa", "aeaea", "aaa"],
    ["Große Phäakenküste", "grosse-phaeakenkueste", "grosse-phaakenkuste"],
    ["Äolushöhle", "aeolushoehle"],
    ["Mała Itaka", "mala-itaka"],
    ["Kirkes Ø", "kirkes-o"],
    // An encoded slug keeps its own letters, so the traveler can type ASCII.
    ["Phaeakenhoehe", "phäakenhöhe"],
    ["Weisser Strand", "weißer-strand"],
  ] as const;
  const slugs = cases.flatMap(([, ...spellings]) => spellings);
  const urls = slugs.map((slug, i) => spelled(slug, 100 + i));
  replies[sitemap] = { body: list(urls) };
  for (const url of urls) replies[url] = { body: link(route(1)) };
  for (const [place, ...spellings] of cases)
    for (const query of new Set([place, place.normalize("NFD"), place.toUpperCase()])) {
      const result = await run(query);
      expect(result.code, query + result.stderr).toBe(0);
      expect(
        result.discovery.regions.map((r: { url: string }) => r.url),
        query,
      ).toEqual(spellings.map((slug) => urls[slugs.indexOf(slug)]));
      expect(result.discovery.status, query).toBe(spellings.length > 1 ? "ambiguous" : "ok");
    }
  // ASCII input is not expanded or collapsed, and part of a name is no match.
  for (const query of [
    "Aolushohle",
    "Phaeakenhohe",
    "Aeaa",
    "Schoenhafe",
    "Zyklopenk",
    "Mala",
    "Kirkes Oe",
  ]) {
    const result = await run(query);
    expect(result.discovery, query).toMatchObject({ status: "empty", partial: false, regions: [] });
    expect(result.urls, query).toEqual([robots]);
  }
});

test("a transliterated translation resolves once, from the sitemap and from the cache", async () => {
  const { run, replies, home } = setup();
  const german = (slug: string) => `${origin}/de/wanderungen/${slug}/${slug}/42/`;
  const entry = (...slugs: string[]) =>
    `<url><loc>${region}</loc>${slugs
      .map((slug) => `<link rel="alternate" hreflang="de" href="${german(slug)}"/>`)
      .join("")}</url>`;
  const other = spelled("phaakeninsel", 43);
  // Both spellings of the first region, listed twice, are one region.
  replies[sitemap] = {
    body: `<urlset>${entry("phaeakeninsel", "phaakeninsel").repeat(2)}${area(second)}</urlset>`,
  };
  for (const requests of [
    [robots, index, sitemap, region],
    [robots, region],
  ]) {
    const result = await run("Phäakeninsel");
    expect(result.code, result.stderr).toBe(0);
    expect(result.discovery).toMatchObject({
      status: "ok",
      regions: [{ name: "ithaca", url: region }],
    });
    expect(result.urls).toEqual([...requests, route(1), route(2)]);
  }
  // The cache keeps the source's spelling.
  const file = join(
    home,
    ".cache/brain-kit/travel/outdooractive-5130/tourismarea-sitemap.xml.json",
  );
  expect(JSON.parse(readFileSync(file, "utf8"))[0].names).toEqual([
    "ithaca",
    "phaeakeninsel",
    "phaakeninsel",
  ]);
  // Another region under the other spelling is ambiguous until one is chosen.
  writeFileSync(
    file,
    JSON.stringify([
      { url: region, names: ["ithaca", "phaeakeninsel"] },
      { url: other, names: ["phaakeninsel"] },
    ]),
  );
  replies[region]!.body += children(other);
  const both = await run("Phäakeninsel");
  expect(both.urls).toEqual([robots]);
  expect(both.discovery.status).toBe("ambiguous");
  expect(both.discovery.regions.map((r: { url: string }) => r.url)).toEqual([region, other]);
  const picked = await run("Phäakeninsel", "--region-id", "42");
  expect(picked.discovery.regions).toEqual([{ name: "ithaca", url: region }]);
  expect(picked.discovery.status).toBe("partial");
  expect(picked.urls).toEqual([robots, region, route(1), route(2)]);
});

test("a geocoded spelling matches both ASCII forms and still needs a verified centre", async () => {
  const places = [
    ["Schönhafen", "Schönhafen"],
    // Only the geocoder's answer carries the letter that was typed without it.
    ["Harbour of beauty", "Schönhafen"],
    ["Harbour of beauty", "Schönhafen".normalize("NFD")],
  ] as const;
  for (const [query, answer] of places) {
    const { run, replies, urls, guides } = matchingRegions([42, 43]);
    const named = [spelled("schoenhafen", 42), spelled("schonhafen", 43)];
    const at = new URL(geocode);
    at.searchParams.set("q", query);
    replies[at.href] = { body: JSON.stringify([{ ...bounded, display_name: answer + ", isles" }]) };
    replies[sitemap] = { body: list(named) };
    named.forEach((url, i) => (replies[url] = replies[urls[i]!]!));
    const both = await run(query);
    expect(both.code, both.stderr).toBe(0);
    expect(both.discovery.status).toBe("ambiguous");
    expect(both.discovery.regions.map((r: { url: string }) => r.url)).toEqual(named);
    // A region elsewhere is dropped by its centre, whatever its spelling.
    replies[guides[1]!] = {
      body: ld({ "@type": "SportsActivityLocation", geo: { latitude: 7, longitude: 0 } }),
    };
    const one = await run(query);
    expect(one.discovery).toMatchObject({ status: "ok", regions: [{ url: named[0] }] });
    expect(found(one.discovery)).toEqual([route(42)]);
    replies[guides[0]!] = { body: "<main>Back after the festival</main>" };
    const none = await run(query);
    expect(none.discovery).toMatchObject({ status: "partial", regions: [], candidates: [] });
  }
});

test("a region the geocoder cannot place is partial coverage, an absent name is empty", async () => {
  const { run, replies } = setup(true);
  const german = region.replace("/en/hiking-trails/ithaca/", "/de/wanderungen/phaeakeninsel/");
  replies[sitemap] = {
    body: `<urlset><url><loc>${region}</loc><link rel="alternate" href="${german}"/></url></urlset>`,
  };
  const asked = (query: string) => {
    const at = new URL(geocode);
    at.searchParams.set("q", query);
    replies[at.href] = { body: "[]" };
    return at.href;
  };
  for (const query of ["Ithaca", "Phäakeninsel"]) {
    asked(query);
    for (const extra of [[], ["--region-id", "42"]]) {
      const label = [query, ...extra].join(" ");
      const result = await run(query, ...extra);
      expect(result.code, label + result.stderr).toBe(0);
      expect(result.discovery, label).toMatchObject({
        status: "partial",
        partial: true,
        regions: [],
        candidates: [],
      });
      // Without bounds nothing can verify a centre, so no page is requested.
      expect(result.urls, label).not.toContain(region);
    }
  }
  const url = asked("Ogygia");
  for (const [extra, urls] of [
    [[], [robots, url]],
    [["--region-id", "42"], [robots]],
  ] as const) {
    const absent = await run("Ogygia", ...extra);
    expect(absent.code, absent.stderr).toBe(0);
    expect(absent.urls).toEqual([...urls]);
    expect(absent.discovery).toMatchObject({ status: "empty", partial: false, regions: [] });
  }
});

test("a page that cannot be reached keeps earlier results on every kind of page", async () => {
  const { run, replies, urls, guides } = matchingRegions([42, 43]);
  const extra = sitemap.replace("tourismarea", "district");
  replies[index] = {
    body: `<sitemapindex><sitemap><loc>${sitemap}</loc></sitemap><sitemap><loc>${extra}</loc></sitemap></sitemapindex>`,
  };
  replies[extra] = { status: 410 };
  replies[urls[0]!]!.body += link(route(2)) + children(sub(7));
  replies[route(2)] = { body: page() };
  replies[sub(7)] = { body: link(route(42)) };
  const good = { ...replies };
  const both = await run("Ithaca");
  expect(both.discovery.status, both.stderr).toBe("ambiguous");
  for (const error of [
    "ENETUNREACH",
    "EHOSTUNREACH",
    "ENETDOWN",
    "EHOSTDOWN",
    "EADDRNOTAVAIL",
    "ECONNABORTED",
    "EPIPE",
    // Bun's own name for a socket that cannot be opened, as without a network.
    "FailedToOpenSocket",
  ]) {
    Object.assign(replies, good);
    for (const url of [extra, urls[1]!, route(2), sub(7)]) replies[url] = { error };
    const result = await run("Ithaca");
    expect(result.code, error + result.stderr).toBe(0);
    expect(result.discovery.status, error).toBe("partial");
    expect(found(result.discovery), error).toEqual([route(42)]);
    expect(result.urls, error).toEqual(expect.arrayContaining([extra, urls[1], route(2), sub(7)]));
  }
  Object.assign(replies, good);
  replies[guides[1]!] = { error: "ENETUNREACH" };
  expect(found((await run("Ithaca")).discovery)).toEqual([route(42), route(2)]);
  // Without the policy nothing is permitted, however it failed to load.
  const policy = replies[robots]!;
  replies[robots] = { error: "ENETUNREACH" };
  const unknown = await run("Ithaca");
  expect(unknown.code).toBe(1);
  expect(unknown.stderr).toContain("could not be verified");
  expect(unknown.urls).toEqual([robots]);
  replies[robots] = policy;
  // A certificate that fails or a connection the host forbids may be a refusal.
  for (const error of ["CERT_HAS_EXPIRED", "EACCES", "EPERM"]) {
    replies[route(2)] = { error };
    const result = await run("Ithaca");
    expect(result.code, error).toBe(1);
    expect(result.stdout, error).toBe("");
    expect(result.urls.at(-1), error).toBe(route(2));
  }
});

test("a name that no longer resolves keeps earlier results, a private answer stops", async () => {
  const { run, replies } = setup();
  replies[region] = { body: link(route(1)) + link(route(2)) + link(route(3)) };
  replies[route(3)] = { body: page() };
  await run("Ithaca");
  replies[route(1)] = { body: page(), nextLookup: "unresolved" };
  const result = await run("Ithaca");
  expect(result.code, result.stderr).toBe(0);
  expect(result.discovery.status).toBe("partial");
  expect(found(result.discovery)).toEqual([route(1), route(3)]);
  expect(result.urls).toEqual([robots, region, route(1), route(3)]);
  replies[route(1)] = { body: page(), nextLookup: "private" };
  const stopped = await run("Ithaca");
  expect(stopped.code).toBe(1);
  expect(stopped.stdout).toBe("");
  expect(stopped.stderr.trim()).toBe("Route discovery failed: Outdooractive request failed.");
  expect(stopped.urls).toEqual([robots, region, route(1)]);
  // The sole matching region can be the page that does not resolve.
  replies[robots]!.nextLookup = "unresolved";
  const none = await run("Ithaca");
  expect(none.code, none.stderr).toBe(0);
  expect(none.discovery).toMatchObject({ status: "partial", candidates: [] });
});

/** A geocoder answer: a name, and the southern edge of its box if it has one. */
const placed = (name: string, south?: number) => ({
  ...ithaca,
  display_name: name + ", islands",
  ...(south === undefined ? {} : { boundingbox: [String(south), String(south + 2), "-2", "2"] }),
});

test("a homonym elsewhere does not hide the region the geocoder names in another language", async () => {
  const { run, replies } = setup(true);
  // The second route starts outside the island's box, but inside the archipelago's.
  replies[route(2)] = { body: page(2) };
  // The third starts inside the homonym's box, which does not hold the centre.
  replies[route(3)] = { body: page(41) };
  replies[region]!.body += link(route(3));
  const cases: [string, ReturnType<typeof placed>[], object, number[]?][] = [
    ["island first", [placed("Ιθάκη", -1), placed("Ithaca", 40)], { status: "ok" }, [1]],
    ["homonym first", [placed("Ithaca", 40), placed("Ιθάκη", -1)], { status: "ok" }, [1]],
    // Both boxes hold the centre, so a start in either one is kept.
    ["wider box", [placed("Ιόνια", 0), placed("Ithaca", -1)], { status: "ok" }, [1, 2]],
    // Every box is elsewhere, so the region was checked and is another place.
    ["all elsewhere", [placed("Ιθάκη", 60), placed("Ithaca", 40)], { status: "empty" }],
    // The candidate without a box may be this region.
    ["no box", [placed("Ιθάκη"), placed("Ithaca", 40)], { status: "partial" }],
    ["homonym without a box", [placed("Ithaca"), placed("Ιθάκη", -1)], { status: "partial" }, [1]],
    ["no boxes", [placed("Ithaca"), placed("Ιθάκη")], { status: "partial" }],
  ];
  // A fresh name per case avoids the geocoder's cache. All spell the same place.
  const spellings = ["Ithaca", "ithaca", "ITHACA", "Ítháca", "Ithäca", "ìthaca", "íthaca"];
  for (const [i, [label, answer, expected, kept]] of cases.entries()) {
    const at = new URL(geocode);
    at.searchParams.set("q", spellings[i]!);
    replies[at.href] = { body: JSON.stringify(answer) };
    for (const extra of [[], ["--region-id", "42"]]) {
      const result = await run(spellings[i]!, ...extra);
      expect(result.code, label + result.stderr).toBe(0);
      expect(result.discovery, label).toMatchObject({
        ...expected,
        regions: kept ? [{ name: "ithaca", url: region }] : [],
      });
      expect(found(result.discovery), label).toEqual((kept ?? []).map(route));
    }
  }
});

test("a region named only like a homonym is not admitted from another candidate's box", async () => {
  const at = new URL(geocode);
  at.searchParams.set("q", "Home of Odysseus");
  for (const answer of [
    [placed("Ιθάκη", -1), placed("Ithaca", 40)],
    [placed("Ithaca", 40), placed("Ιθάκη", -1)],
    [placed("Ιθάκη"), placed("Ithaca", 40)],
  ]) {
    const { run, replies } = setup(true);
    replies[at.href] = { body: JSON.stringify(answer) };
    const result = await run("Home of Odysseus");
    expect(result.code, result.stderr).toBe(0);
    // The island may be this region, but no name says so.
    expect(result.discovery).toMatchObject({ status: "partial", regions: [], candidates: [] });
    expect(result.urls).not.toContain(route(1));
  }
  const { run, replies } = setup(true);
  replies[at.href] = { body: JSON.stringify([placed("Ithaca", 40)]) };
  const elsewhere = await run("Home of Odysseus");
  expect(elsewhere.discovery).toMatchObject({ status: "empty", partial: false, regions: [] });
});

test("a successful page whose body cannot be read is unavailable, whatever the failure", async () => {
  const { run, replies, urls, guides } = matchingRegions([42, 43]);
  const extra = sitemap.replace("tourismarea", "district");
  replies[index] = {
    body: `<sitemapindex><sitemap><loc>${sitemap}</loc></sitemap><sitemap><loc>${extra}</loc></sitemap></sitemapindex>`,
  };
  replies[extra] = { status: 410 };
  replies[urls[0]!]!.body += link(route(2)) + children(sub(7));
  replies[route(2)] = { body: page() };
  replies[sub(7)] = { body: link(route(42)) };
  const good = { ...replies };
  // Bun's codes for a gzip, br or zstd body and for chunk framing it cannot decode.
  for (const code of [
    "ZlibError",
    "BrotliDecompressionError",
    "ZstdDecompressionError",
    "InvalidHTTPResponse",
  ]) {
    Object.assign(replies, good);
    for (const url of [extra, urls[1]!, route(2), sub(7)]) replies[url] = { bodyError: code };
    const result = await run("Ithaca");
    expect(result.code, code + result.stderr).toBe(0);
    expect(result.discovery.status, code).toBe("partial");
    expect(found(result.discovery), code).toEqual([route(42)]);
    expect(result.urls, code).toEqual(expect.arrayContaining([extra, urls[1], route(2), sub(7)]));
    Object.assign(replies, good, { [guides[1]!]: { bodyError: code } });
    expect(found((await run("Ithaca")).discovery), code).toEqual([route(42), route(2)]);
  }
  // A refusing status comes first. A header that Bun cannot parse hides the
  // status, so it can be a refusal too.
  for (const reply of [
    { status: 403, bodyError: "ZlibError" },
    { status: 429, bodyError: "InvalidHTTPResponse" },
    { status: 302, bodyError: "BrotliDecompressionError" },
    { error: "InvalidContentLength" },
    { error: "Malformed_HTTP_Response" },
    { error: "UnsupportedTransferEncoding" },
  ]) {
    Object.assign(replies, good, { [route(2)]: reply });
    const refused = await run("Ithaca", "--region-id", "42");
    expect(refused.code, JSON.stringify(reply)).toBe(1);
    expect(refused.stdout, JSON.stringify(reply)).toBe("");
    expect(refused.urls.at(-1), JSON.stringify(reply)).toBe(route(2));
  }
}, 60_000);

test("a qualified place matches by its name, and the geocoder's answer decides which place it is", async () => {
  const qualified = "Ithaca, Ionian Islands";
  const ask = (query: string, answer?: ReturnType<typeof placed>[]) => {
    const s = setup(!!answer);
    s.replies[route(2)] = { body: page(41) };
    const at = new URL(geocode);
    at.searchParams.set("q", query);
    if (answer) s.replies[at.href] = { body: JSON.stringify(answer) };
    return s;
  };
  const island = placed("Ιθάκη", -1),
    elsewhere = placed("Ithaca", 40);
  const cases: [string, string, ReturnType<typeof placed>[] | undefined, string, number[]?][] = [
    // The route that starts outside the island's box is always dropped.
    ["translated answer", qualified, [island], "ok", [1]],
    ["beside a homonym", qualified, [elsewhere, island], "ok", [1]],
    ["full-width comma", "Ithaca，Ionian Islands", [island], "ok", [1]],
    ["parentheses", "Ithaca (Ionian Islands)", [island], "ok", [1]],
    ["translated input", "Ithaki, Ionian Islands", [island], "ok", [1]],
    // The qualifier asks for another place of that name.
    ["another place", "Ithaca, Troy", [elsewhere], "empty"],
    ["no such place", qualified, [], "partial"],
    ["no box", qualified, [placed("Ιθάκη")], "partial"],
    // Without a geocoder nothing can check the qualifier.
    ["no geocoder", qualified, undefined, "partial"],
    // The qualifier alone and part of a name are no match.
    ["qualifier only", "Harbour, Ithaca", [placed("Λιμάνι", -1)], "empty"],
    ["part of a name", "Ithac, Ionian Islands", [island], "empty"],
    ["no name", ", Troy", [island], "empty"],
  ];
  for (const [label, query, answer, status, kept] of cases) {
    const { run } = ask(query, answer);
    for (const extra of [[], ["--region-id", "42"]]) {
      const result = await run(query, ...extra);
      expect(result.code, label + result.stderr).toBe(0);
      expect(result.discovery, label).toMatchObject({
        status,
        partial: status === "partial",
        regions: kept ? [{ name: "ithaca", url: region }] : [],
      });
      expect(found(result.discovery), label).toEqual((kept ?? []).map(route));
    }
  }
}, 60_000);

test("a qualified place stays ambiguous between verified regions, and a whole name needs no geocoder", async () => {
  const { run, replies, urls } = matchingRegions([42, 43]);
  const at = new URL(geocode);
  at.searchParams.set("q", "Ithaca, Ionian Islands");
  replies[at.href] = { body: JSON.stringify([placed("Ιθάκη", -1)]) };
  const both = await run("Ithaca, Ionian Islands");
  expect(both.code, both.stderr).toBe(0);
  expect(both.discovery.status).toBe("ambiguous");
  expect(both.discovery.regions.map((r: { url: string }) => r.url)).toEqual(urls);
  // The slug includes the qualifier. Its unqualified namesake is left out,
  // also as a child of the match.
  const plain = setup();
  const whole = spelled("ithaca-ionian-islands", 43);
  plain.replies[sitemap] = { body: list([region, whole]) };
  plain.replies[whole] = { body: link(route(1)) + children(region) };
  const one = await plain.run("Ithaca, Ionian Islands");
  expect(one.code, one.stderr).toBe(0);
  expect(one.discovery).toMatchObject({ status: "partial", regions: [{ url: whole }] });
  expect(one.urls).toEqual([robots, index, sitemap, whole, route(1)]);
});

test("letters without a decomposition match their usual ASCII spelling", async () => {
  const cases = [
    ["Æaea", "aeaea"],
    ["Œchalia", "oechalia"],
    ["Đulichium", "dulichium"],
    ["Ðulichium", "dulichium"],
    ["Ismarıa", "ismaria"],
    ["Þrinacia", "thrinacia"],
  ] as const;
  const slugs = [...new Set(cases.map(([, slug]) => slug))];
  const { run, replies } = setup();
  const urls = slugs.map((slug, i) => spelled(slug, 100 + i));
  replies[sitemap] = { body: list(urls) };
  for (const url of urls) replies[url] = { body: link(route(1)) };
  for (const [place, slug] of cases)
    for (const query of new Set([place, place.toLowerCase(), slug])) {
      const result = await run(query);
      expect(result.code, query + result.stderr).toBe(0);
      expect(result.discovery, query).toMatchObject({
        status: "ok",
        regions: [{ url: urls[slugs.indexOf(slug)] }],
      });
    }
  // ASCII input stays as typed, and part of a name is no match.
  for (const query of ["Aaea", "Eaea", "Ochalia", "Trinacia", "Djulichium", "Æae", "Þrinaci"]) {
    const result = await run(query);
    expect(result.discovery, query).toMatchObject({ status: "empty", partial: false, regions: [] });
    expect(result.urls, query).toEqual([robots]);
  }
  // A slug that keeps the letter matches typed ASCII, also through a geocoder.
  const kept = setup(true);
  const encoded = spelled("æaea", 42);
  kept.replies[sitemap] = { body: list([encoded, spelled("aaea", 43)]) };
  kept.replies[encoded] = kept.replies[region]!;
  for (const query of ["Aeaea", "Circe's home"]) {
    const at = new URL(geocode);
    at.searchParams.set("q", query);
    kept.replies[at.href] = { body: JSON.stringify([placed("Æaea", -1)]) };
    const result = await kept.run(query);
    expect(result.code, result.stderr).toBe(0);
    expect(result.discovery, query).toMatchObject({
      status: "ok",
      regions: [{ url: new URL(encoded).href }],
    });
  }
}, 60_000);

test("a refusal of search stops discovery like a refusal of AI input", async () => {
  const { run, replies } = setup(true);
  for (const signal of ["search=no", "/en/ search=no", "ai-input=yes, search=no"]) {
    replies[robots] = { body: "User-agent: *\nContent-Signal: " + signal };
    const result = await run("Ithaca");
    expect(result.code, signal).toBe(1);
    expect(result.stderr, signal).toContain("Content-Signal refuses");
    expect(result.stdout, signal).toBe("");
    expect(result.urls, signal).toEqual([robots]);
  }
  replies[robots] = { body: "User-agent: *\nContent-Signal: search=yes, ai-input=yes" };
  replies[geocode] = { body: JSON.stringify([bounded]) };
  const allowed = await run("Ithaca");
  expect(allowed.code, allowed.stderr).toBe(0);
});

test("a cached geography map or index is not used once robots.txt refuses it", async () => {
  const { run, replies } = setup();
  const allowed = replies[robots];
  const rules = [
    ["Disallow: /en/5130/", /robots.txt disallows/],
    ["Content-Signal: /en/5130/ search=no", /Content-Signal/],
    ["Content-Signal: /en/5130/ ai-input=no", /Content-Signal/],
    ["Disallow: /en/sitemap-index.xml", /robots.txt disallows/],
  ] as const;
  expect((await run("Ithaca")).code).toBe(0);
  for (const [rule, error] of rules) {
    replies[robots] = { body: "User-agent: *\n" + rule };
    const refused = await run("Ithaca");
    expect(refused.code, rule).toBe(1);
    expect(refused.stderr, rule).toMatch(error);
    expect(refused.stdout, rule).toBe("");
    expect(refused.urls, rule).toEqual([robots]);
    // The maps were cached all along. Only the rule stopped the run.
    replies[robots] = allowed!;
    expect((await run("Ithaca")).urls, rule).toEqual([robots, region, route(1), route(2)]);
  }
});

test("an explicit one-way or round trip is reported and filtered, anything else is unknown", async () => {
  const { run, replies } = setup();
  const marks = [
    [{ name: "Round trip", value: false }, "one_way"],
    [{ name: "Round trip", value: "false" }, "one_way"],
    [{ name: "One way", value: true }, "one_way"],
    [{ name: "Round trip", value: true }, "loop"],
    [{ name: "Round trip", value: "true" }, "loop"],
    [{ name: "One way", value: false }, null],
    [{ name: "Round trip", value: "unsure" }, null],
  ] as const;
  replies[region] = { body: marks.map((_, i) => link(route(i + 1))).join("") };
  marks.forEach(([property], i) => {
    replies[route(i + 1)] = {
      body: ld({ "@type": "SportsActivityLocation", additionalProperty: [property] }),
    };
  });
  const all = await run("Ithaca");
  expect(all.code, all.stderr).toBe(0);
  expect(all.discovery.candidates.map((c: { shape: unknown }) => c.shape)).toEqual(
    marks.map(([, shape]) => shape),
  );
  for (const wanted of ["one_way", "loop"]) {
    const result = await run("Ithaca", "--shape", wanted);
    expect(result.discovery.status, wanted).toBe("ok");
    expect(found(result.discovery), wanted).toEqual(
      marks.flatMap(([, shape], i) => (shape === wanted ? [route(i + 1)] : [])),
    );
  }
});

test("human output spells out control characters from the source, JSON keeps them", async () => {
  const { run, replies } = setup();
  const name = "Walk\u001b[2J\u009b2J\nOutdooractive\r\u0007";
  replies[route(1)] = {
    body: ld({
      "@type": "SportsActivityLocation",
      name: name + "end",
      amenityFeature: [{ name: "difficulty", value: "ea\tsy\u007f!" }],
    }),
  };
  const human = await run("Ithaca", "--human");
  expect(human.code, human.stderr).toBe(0);
  expect(human.stdout.split("\n")).toContain(
    `Walk\\x1b[2J\\x9b2J\\x0aOutdooractive\\x0d\\x07end · ea\\x09sy\\x7f! · ${route(1)}`,
  );
  const json = await run("Ithaca");
  expect(json.discovery.candidates[0]).toMatchObject({
    name: name + "end",
    difficulty: "ea\tsy\u007f!",
  });
});
