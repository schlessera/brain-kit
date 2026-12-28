import { afterEach, expect, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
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
type Replies = Record<string, { body?: string; status?: number; location?: string }>;
const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) cleanup(dir);
});
function setup(geocode = false) {
  const root = makeTempBrain({ empty: true }),
    home = makeTempBrain({ empty: true });
  roots.push(root, home);
  writeFileSync(
    join(root, "brain.config.json"),
    JSON.stringify({
      modules: { "@schlessera/brain-module-travel": {} },
      ...(geocode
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
        "hiking",
        "--json",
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
      discovery: stdout ? JSON.parse(stdout).discovery : null,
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
  const geocode = "https://atlas.example/search?q=Ithaca&format=jsonv2&addressdetails=1&limit=10";
  replies[geocode] = {
    body: JSON.stringify([
      { display_name: "Ithaca, islands", lat: "0", lon: "0", boundingbox: ["-1", "1", "-2", "2"] },
    ]),
  };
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
  replies[region] = { body: links.map(link).join("") + link(sub(1)) };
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
      link(route(2)) +
      "<nav>" +
      link(sub(6)) +
      "</nav>" +
      [1, 2, 3, 4].map((i) => link(sub(i))).join(""),
  };
  for (const i of [1, 2, 3]) replies[sub(i)] = { body: link(route(1)) + link(sub(5)) };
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
