import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { dirname, join, posix } from "path";
import { cleanup, makeTempBrain, runCli } from "../../core/tests/cli-harness.js";
import { readGeneratedRegion } from "../../core/src/lib/generated-regions.js";
import { runCliInProcess } from "../../core/tests/cli-in-process-runner.js";
import { buildTaxonomy, parseFrontmatter } from "@schlessera/brain/module";
import { applyTravelSync, planTravelSync } from "../src/sync.js";
import { taggedPhoto } from "./photo-fixtures.js";

const SPEAKING = "@schlessera/brain-module-speaking";
const TRAVEL = "@schlessera/brain-module-travel";
const GPX = join(import.meta.dir, "fixtures/routes/odysseus.gpx");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) cleanup(root);
});

function write(root: string, path: string, source: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), source);
}
const read = (root: string, path: string): string => readFileSync(join(root, path), "utf8");
function brain(modules: Record<string, unknown> = { [TRAVEL]: {} }): string {
  const root = makeTempBrain({ empty: true });
  roots.push(root);
  write(root, "brain.config.json", JSON.stringify({ modules }, null, 2) + "\n");
  return root;
}
/** Every brain file except Git, index state and the harness's dependency link, with its bytes. */
function snapshot(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(join(root, dir))) {
      const path = dir ? `${dir}/${name}` : name;
      if ([".git", ".brain", ".brain-index", "node_modules"].includes(name)) continue;
      if (lstatSync(join(root, path)).isDirectory()) walk(path);
      else files.set(path, readFileSync(join(root, path)).toString("base64"));
    }
  };
  walk("");
  return files;
}
const doc = (frontmatter: string, body = ""): string =>
  `---\n${frontmatter}\ncreated: 2026-07-12\nupdated: 2026-07-12\ntags: [travel]\n---\n${body}`;
const region = (root: string, path: string, name: string): string | null =>
  readGeneratedRegion(read(root, path), name);
const registries = ["trips/_index.md", "places/_index.md"];
async function expectSync(
  root: string,
  files: string[],
  { check = false, spawn = false } = {},
): Promise<void> {
  const run = spawn ? runCli : runCliInProcess;
  const result = await run(root, ["travel", "sync", ...(check ? ["--check"] : []), "--json"]);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(check && files.length ? 1 : 0);
  expect(result.stdout.trim()).not.toBe("");
  expect(JSON.parse(result.stdout)).toEqual({ sync: { check, files } });
}

/** With `linked`, Ithaca and its headland also reference trips/headland.md#first themselves. */
function places(root: string, linked = false): void {
  const reference = "\nvisits:\n  - {document: trips/headland.md, visit: first}";
  write(
    root,
    "places/ithaca.md",
    doc(`type: place\ntitle: Ithaca\nplace_kind: country${linked ? reference : ""}`),
  );
  write(
    root,
    "places/ithaca/headland.md",
    doc(
      `type: place\ntitle: Headland\nplace_kind: spot\nparent_place: places/ithaca.md\ncoordinates: {lat: 38.37, lon: 20.72}${linked ? `${reference}\n  - {document: trips/headland.md, visit: first}\nvisit_count: 99\nfirst_visit: 1900-01-01` : ""}`,
    ),
  );
  write(root, "places/scheria.md", doc("type: place\ntitle: Scheria\nplace_kind: country"));
  write(
    root,
    "places/scheria/palace.md",
    doc(
      "type: place\ntitle: Palace of Alcinous\nplace_kind: spot\nparent_place: places/scheria.md\ncoordinates: null",
    ),
  );
}

describe("travel sync", () => {
  test("migration, journey, proposal, imported assets, visits, dismissal and sync form one deterministic flow", async () => {
    const party = [
      { name: "Odysseus" },
      { name: "Penelope", role: "partner", requirementsDoc: "people/penelope.md" },
    ];
    const root = brain({ [SPEAKING]: { travelParty: party }, [TRAVEL]: {} });

    // 1. Upgrade a speaking-only party into travel.
    const migrated = await runCli(root, ["travel", "migrate", "--json"]);
    expect(migrated.code).toBe(0);
    expect(JSON.parse(migrated.stdout).migration.changed).toBe(true);
    expect(JSON.parse(read(root, "brain.config.json")).modules[TRAVEL].travelParty).toEqual(party);

    // 2. A conference links its journey; the journey records its visit and place.
    write(root, "people/penelope.md", doc("type: note\ntitle: Penelope"));
    write(
      root,
      "conferences/scheria-games-2026/status.md",
      doc(
        "type: conference\ntitle: Scheria games 2026",
        "## Travel\n\n[[travel/scheria/itinerary]]\n",
      ),
    );
    write(
      root,
      "travel/scheria/itinerary.md",
      doc(
        "type: travel\ntitle: Voyage to Scheria\nplaces: [places/scheria/palace.md]\nvisits:\n  - {id: games, date: 2026-07-12, party: [Odysseus]}",
        "[[conferences/scheria-games-2026/status]]\n",
      ),
    );
    places(root);

    // 3. Propose two trips with alternative routes; nothing is visited yet.
    write(root, "recordings/odysseus.gpx", readFileSync(GPX));
    const route = await runCli(root, [
      "travel",
      "route",
      "recordings/odysseus.gpx",
      "--to",
      "trips/routes",
      "--name",
      "North path",
      "--json",
    ]);
    expect(route.code).toBe(0);
    const imported = JSON.parse(route.stdout).route;
    expect(imported.gpx).toBe("trips/routes/north-path.gpx");
    expect(imported.distance_km).toBe(0.333585);
    expect(imported.ascent_m).toBe(20);
    const routes = `routes:\n  - {label: north-path, source: own plan, kind: planned, gpx: routes/north-path.gpx, distance_km: ${imported.distance_km}, ascent_m: ${imported.ascent_m}, primary: true}\n  - {label: coast, source: official, kind: reference, url: "https://example.org/ithaca/coast"}`;
    const proposed = doc(
      `type: trip\ntitle: Ithaca headland\ntrip_status: proposed\nplaces: [places/ithaca/headland.md]\n${routes}`,
      "A walk to the headland.\n",
    );
    write(root, "trips/headland.md", proposed);
    write(
      root,
      "trips/cyclops-cave.md",
      doc("type: trip\ntitle: Cyclops cave\ntrip_status: proposed\nplaces: [places/ithaca.md]"),
    );
    await expectSync(root, registries, { spawn: true });
    expect(region(root, "trips/_index.md", "travel-trips")).toContain(
      `### Proposed\n\n| Trip | Primary route | Distance (km) | Ascent (m) | Places |\n|---|---|---|---|---|\n| [Cyclops cave](cyclops-cave.md) | — | — | — | [Ithaca](../places/ithaca.md) |\n| [Ithaca headland](headland.md) | north-path | ${imported.distance_km} | ${imported.ascent_m} | [Headland](../places/ithaca/headland.md) |\n`,
    );

    // 4. Human prose around the region belongs to its author.
    const created = read(root, "trips/_index.md");
    expect(created).toContain("## Choosing rules");
    const prose =
      created.replace(
        "## Choosing rules\n\n",
        "## Choosing rules\n\n- Flat routes when recovering.\n\n",
      ) + "\nNotes kept by hand.\n";
    write(root, "trips/_index.md", prose);

    // 5. Record two visits with a reduced photo, a cover and a recording; dismiss the cave.
    write(root, "camera/IMG_0001.jpg", await taggedPhoto());
    const photo = await runCli(root, [
      "travel",
      "photo",
      "camera/IMG_0001.jpg",
      "--to",
      "trips/photos",
      "--name",
      "Headland",
      "--json",
    ]);
    expect(photo.code).toBe(0);
    const output = JSON.parse(photo.stdout).photo.files[0].output as string;
    const relativePhoto = posix.relative("trips", output);
    expect(relativePhoto).toBe("photos/2026-07-15-headland.jpg");
    const done = doc(
      `type: trip\ntitle: Ithaca headland\ntrip_status: done\nplaces: [places/ithaca/headland.md]\n${routes}\nvisits:\n  - {id: first, date: 2026-06-01, party: [Odysseus, Penelope], route: north-path, track: routes/north-path.gpx, actual: {distance_km: ${imported.distance_km}, ascent_m: null, duration_s: null}, verdict: Steep but worth it, photos: [${relativePhoto}], places: [places/ithaca/headland.md]}\n  - {id: second, date: 2027-04-02, party: [Odysseus], route: coast, verdict: Flat and easy}\ncover: ${relativePhoto}`,
      "A walk to the headland.\n",
    );
    write(root, "trips/headland.md", done);
    write(
      root,
      "trips/cyclops-cave.md",
      doc("type: trip\ntitle: Cyclops cave\ntrip_status: dismissed\nplaces: [places/ithaca.md]"),
    );
    places(root, true);
    const validation = await runCli(root, ["travel", "validate", "--json"]);
    expect(validation.code).toBe(0);
    expect(JSON.parse(validation.stdout).validation).toEqual({ valid: true, files: 7, issues: [] });

    await expectSync(root, registries);
    const trips = read(root, "trips/_index.md");
    const [before, after] = prose.split(
      /<!-- brain:generated:travel-trips -->[\s\S]*<!-- \/brain:generated:travel-trips -->/,
    );
    const head = before.replace(/^updated: .*$/m, trips.match(/^updated: .*$/m)![0]);
    expect(trips.slice(0, head.length)).toBe(head);
    expect(trips.slice(trips.length - after.length)).toBe(after);
    expect(after).toBe("\n\nNotes kept by hand.\n");
    expect(region(root, "trips/_index.md", "travel-trips")).toBe(
      [
        "_Generated from each trip's frontmatter by `brain travel sync`. Edit the trips, not these tables._",
        "",
        "### Done",
        "",
        "| Trip | Visits | First | Last | Primary route | Distance (km) | Ascent (m) | Places |",
        "|---|---|---|---|---|---|---|---|",
        `| [Ithaca headland](headland.md) | 2 | 2026-06-01 | 2027-04-02 | north-path | ${imported.distance_km} | ${imported.ascent_m} | [Headland](../places/ithaca/headland.md) |`,
        "",
        "### Proposed",
        "",
        "_None._",
        "",
        "### Dismissed",
        "",
        "| Trip | Visits |",
        "|---|---|",
        "| [Cyclops cave](cyclops-cave.md) | 0 |",
      ].join("\n"),
    );

    // Ithaca's own reference, the headland's duplicate references and the trip's
    // place link all name trips/headland.md#first: one visit, counted once.
    expect(region(root, "places/_index.md", "travel-places")).toBe(
      [
        "_Generated from canonical journey, trip and place records by `brain travel sync`. Edit those records, not these tables._",
        "",
        "### Countries visited",
        "",
        "Each country counts its own visits and those of the places within it, once per visit.",
        "",
        "| Country | Visits | First | Last |",
        "|---|---|---|---|",
        "| [Ithaca](ithaca.md) | 2 | 2026-06-01 | 2027-04-02 |",
        "| [Scheria](scheria.md) | 1 | 2026-07-12 | 2026-07-12 |",
        "",
        "### Places",
        "",
        "Visits are each place's own canonical visits; dates stay unknown when any of its visits is undated.",
        "",
        "| Place | Kind | Within | Visits | First | Last | Coordinates |",
        "|---|---|---|---|---|---|---|",
        "| [Ithaca](ithaca.md) | country | — | 1 | 2026-06-01 | 2026-06-01 | unknown |",
        "| [Headland](ithaca/headland.md) | spot | [Ithaca](ithaca.md) | 2 | 2026-06-01 | 2027-04-02 | 38.37, 20.72 |",
        "| [Scheria](scheria.md) | country | — | 0 | unknown | unknown | unknown |",
        "| [Palace of Alcinous](scheria/palace.md) | spot | [Scheria](scheria.md) | 1 | 2026-07-12 | 2026-07-12 | unknown |",
        "",
        "### By year",
        "",
        "#### 2027",
        "",
        "| Place | Visits |",
        "|---|---|",
        "| [Headland](ithaca/headland.md) | 1 |",
        "",
        "#### 2026",
        "",
        "| Place | Visits |",
        "|---|---|",
        "| [Ithaca](ithaca.md) | 1 |",
        "| [Headland](ithaca/headland.md) | 1 |",
        "| [Palace of Alcinous](scheria/palace.md) | 1 |",
      ].join("\n"),
    );

    // 6. An unchanged brain syncs to zero diff, and --check agrees.
    const settled = snapshot(root);
    expect(read(root, "trips/headland.md")).toBe(done);
    expect(readFileSync(join(root, "recordings/odysseus.gpx"))).toEqual(readFileSync(GPX));
    // Give both files a known old timestamp, even on coarse filesystems.
    const past = new Date("2026-07-12T00:00:00Z");
    for (const path of registries) utimesSync(join(root, path), past, past);
    const mtimes = () => registries.map((path) => lstatSync(join(root, path)).mtimeMs);
    const written = mtimes();
    await expectSync(root, []);
    expect(mtimes()).toEqual(written);
    await expectSync(root, [], { check: true, spawn: true });
    expect(mtimes()).toEqual(written);
    expect(snapshot(root)).toEqual(settled);

    // 7. Core sees every link, including speaking's link to its journey.
    const core = await runCli(root, ["validate", "--json"]);
    expect(core.code).toBe(0);
    const issues = JSON.parse(core.stdout).issues as {
      file: string;
      level: string;
      message: string;
    }[];
    expect(issues.filter((issue) => issue.level === "error")).toEqual([]);
    expect(issues.filter((issue) => /link/i.test(issue.message))).toEqual([]);
  });

  test("an undated visit keeps bounds unknown and lists the place under an unknown year", async () => {
    const root = brain();
    write(
      root,
      "places/ithaca.md",
      doc("type: place\ntitle: Ithaca\nplace_kind: country\ncoordinates: {lat: 0, lon: 0}"),
    );
    write(
      root,
      "trips/shore.md",
      doc(
        "type: trip\ntitle: Shore\ntrip_status: done\nplaces: [places/ithaca.md]\nvisits:\n  - {id: dated, date: 2026-07-12}\n  - {id: undated, date: null}\n  - {id: omitted}",
      ),
    );
    await expectSync(root, registries);
    expect(region(root, "trips/_index.md", "travel-trips")).toContain(
      "| [Shore](shore.md) | 3 | unknown | unknown | — | — | — | [Ithaca](../places/ithaca.md) |",
    );
    const placesRegion = region(root, "places/_index.md", "travel-places")!;
    expect(placesRegion).toContain("| [Ithaca](ithaca.md) | 3 | unknown | unknown |\n");
    expect(placesRegion).toContain(
      "| [Ithaca](ithaca.md) | country | — | 3 | unknown | unknown | 0, 0 |",
    );
    expect(placesRegion).toContain(
      "#### 2026\n\n| Place | Visits |\n|---|---|\n| [Ithaca](ithaca.md) | 1 |\n\n#### Unknown date\n\n| Place | Visits |\n|---|---|\n| [Ithaca](ithaca.md) | 2 |",
    );
  });

  test("an invalid record fails clearly and writes no registry", async () => {
    const root = brain();
    write(root, "trips/_index.md", "---\ntype: index\ntitle: Trips\n---\nHand-written.\n");
    write(
      root,
      "trips/shore.md",
      doc(
        "type: trip\ntitle: Shore\ntrip_status: done\nvisits:\n  - {id: first, date: 2026-07-12, route: missing}",
      ),
    );
    const before = snapshot(root);
    const result = await runCli(root, ["travel", "sync", "--json"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("trips/shore.md: Visit first names an unknown route: missing");
    expect(result.stderr).toContain("nothing written");
    expect(existsSync(join(root, "places/_index.md"))).toBe(false);
    expect(snapshot(root)).toEqual(before);
  });

  test("malformed markers in one registry leave both registries untouched", async () => {
    const root = brain();
    places(root);
    write(
      root,
      "trips/headland.md",
      doc(
        "type: trip\ntitle: Headland\ntrip_status: done\nvisits:\n  - {id: first, date: 2026-07-12}",
      ),
    );
    write(
      root,
      "places/_index.md",
      "---\ntype: index\ntitle: Places\n---\n<!-- brain:generated:travel-places -->\n<!-- brain:generated:travel-places -->\n",
    );
    const before = snapshot(root);
    const result = await runCliInProcess(root, ["travel", "sync"]);
    expect(result.stdout).toBe("");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      'places/_index.md: generated region "travel-places" has malformed markers: 2 opening and 0 closing line(s)',
    );
    expect(existsSync(join(root, "trips/_index.md"))).toBe(false);
    expect(snapshot(root)).toEqual(before);
  });

  test("--check lists stale registries, writes nothing and exits 1", async () => {
    const root = brain();
    write(root, "trips/shore.md", doc("type: trip\ntitle: Shore\ntrip_status: proposed"));
    const before = snapshot(root);
    await expectSync(root, registries, { check: true, spawn: true });
    expect(snapshot(root)).toEqual(before);
    await expectSync(root, registries);
    await expectSync(root, [], { check: true });
  });

  test("a symlinked registry is refused without writing through it", async () => {
    const root = brain();
    write(root, "trips/shore.md", doc("type: trip\ntitle: Shore\ntrip_status: proposed"));
    write(root, "notes/rules.md", "---\ntype: note\ntitle: Rules\n---\nMine.\n");
    symlinkSync("../notes/rules.md", join(root, "trips/_index.md"));
    const before = snapshot(root);
    const result = await runCliInProcess(root, ["travel", "sync"]);
    expect(result.stdout).toBe("");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "trips/_index.md: Registry is a symlink; refusing to write through it",
    );
    expect(read(root, "notes/rules.md")).toBe("---\ntype: note\ntitle: Rules\n---\nMine.\n");
    expect(existsSync(join(root, "places/_index.md"))).toBe(false);
    expect(snapshot(root)).toEqual(before);
  });

  test("trip and place types sharing a directory are refused before any write", async () => {
    const root = brain();
    const config = {
      modules: { [TRAVEL]: {} },
      taxonomy: {
        types: {
          trip: { dir: "outings", match: ["outings/trips"] },
          place: { dir: "outings", match: ["outings/places"] },
        },
      },
    };
    write(root, "brain.config.json", JSON.stringify(config));
    write(root, "outings/trips/shore.md", doc("type: trip\ntitle: Shore\ntrip_status: proposed"));
    const result = await runCli(root, ["travel", "sync"]);
    expect(result.stderr).toContain(
      "outings/_index.md: Trips and places share one registry directory",
    );
    expect(result.code).toBe(1);
    expect(existsSync(join(root, "outings/_index.md"))).toBe(false);
  });

  test("link destinations survive parentheses and spaces in paths", async () => {
    const root = brain();
    write(
      root,
      "trips/shore (north).md",
      doc("type: trip\ntitle: Shore [north]\ntrip_status: proposed"),
    );
    await expectSync(root, registries);
    expect(region(root, "trips/_index.md", "travel-trips")).toContain(
      "| [Shore \\[north\\]](shore%20%28north%29.md) | — | — | — | — |",
    );
  });

  test("sync refuses an unknown flag without writing", async () => {
    const root = brain();
    write(root, "trips/shore.md", doc("type: trip\ntitle: Shore\ntrip_status: proposed"));
    const before = snapshot(root);
    const result = await runCliInProcess(root, ["travel", "sync", "--bogus"]);
    expect(result.stdout).toBe("");
    expect(snapshot(root)).toEqual(before);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Unknown travel argument.");
    expect(existsSync(join(root, "trips/_index.md"))).toBe(false);
  });
});

test("human sync reports only the stale registry and preserves the other one", async () => {
  const root = brain();
  await expectSync(root, registries);
  write(root, "places/ithaca.md", doc("type: place\ntitle: Ithaca\nplace_kind: country"));
  const before = snapshot(root);
  await expectSync(root, ["places/_index.md"], { check: true });
  const human = async (stdout: string, code: number, ...args: string[]) => {
    const result = await runCliInProcess(root, ["travel", "sync", "--human", ...args]);
    expect(result).toMatchObject({ code, stdout, stderr: "" });
  };
  await human("  stale  places/_index.md\n", 1, "--check");
  expect(snapshot(root)).toEqual(before);
  await human("  wrote  places/_index.md\n", 0);
  expect(region(root, "places/_index.md", "travel-places")).toContain("[Ithaca](ithaca.md)");
  expect(snapshot(root).get("trips/_index.md")).toBe(before.get("trips/_index.md"));
  await human("Travel registries are current.\n", 0);
});

const asOf = "2026-07-12";
const plan = (root: string, date = asOf) => planTravelSync(root, buildTaxonomy({}), date);

test("plans both new indexes without writing and refreshes only stale content", () => {
  const root = brain();
  const before = snapshot(root);
  const initial = plan(root, "2026-07-11");
  expect(snapshot(root)).toEqual(before);
  expect(initial.issues).toEqual([]);
  expect(initial.files.map(({ path, created, raw }) => ({ path, created, raw }))).toEqual(
    registries.map((path) => ({ path, created: true, raw: null })),
  );
  expect(applyTravelSync(root, initial)).toEqual(registries);
  const trips = read(root, "trips/_index.md");
  const places = read(root, "places/_index.md");
  for (const [source, title, summary] of [
    [trips, "Trips", "Day trips: done, proposed and dismissed"],
    [places, "Places", "Visited countries, cities, towns and spots"],
  ]) {
    expect(parseFrontmatter(source).data).toMatchObject({
      type: "index",
      title,
      created: new Date("2026-07-11"),
      updated: new Date("2026-07-11"),
      tags: ["index", "travel", title.toLowerCase()],
      status: "active",
      relevance: "primary",
      summary: expect.stringContaining(summary),
    });
    expect(source).toContain(`\n# ${title}\n`);
  }
  expect(trips).toContain("## Choosing rules");
  expect(places).not.toContain("## Choosing rules");
  expect(region(root, "places/_index.md", "travel-places")).toEndWith("### By year\n\n_None._");
  write(root, "trips/shore.md", doc("type: trip\ntitle: Shore\ntrip_status: proposed"));
  const update = plan(root);
  expect(update.issues).toEqual([]);
  expect(update.files).toEqual([
    {
      path: "trips/_index.md",
      created: false,
      raw: trips,
      next: expect.stringContaining("[Shore](shore.md)"),
    },
    { path: "places/_index.md", created: false, raw: places, next: null },
  ]);
  expect(applyTravelSync(root, update)).toEqual(["trips/_index.md"]);
  expect(update.files[0].next).toBe(read(root, "trips/_index.md"));
  expect(read(root, "trips/_index.md")).toContain("created: 2026-07-11\nupdated: 2026-07-12");
  expect(read(root, "places/_index.md")).toBe(places);
  expect(applyTravelSync(root, plan(root))).toEqual([]);
});

for (const change of ["created", "edited", "removed", "replaced with a symlink"]) {
  test(`refuses both writes when the second index is ${change} after planning`, () => {
    const root = brain();
    const path = "places/_index.md";
    const original = "---\ntype: index\ntitle: Places\n---\nHand-written.\n";
    if (change !== "created") write(root, path, original);
    const pending = plan(root);
    expect(pending.issues).toEqual([]);
    expect(pending.files.filter((file) => file.next !== null).map((file) => file.path)).toEqual(
      registries,
    );
    if (change === "removed") unlinkSync(join(root, path));
    else if (change === "replaced with a symlink") {
      // Same bytes, so a content comparison alone cannot detect this swap.
      write(root, "places/other.md", original);
      unlinkSync(join(root, path));
      symlinkSync("other.md", join(root, path));
    } else write(root, path, original + "New notes.\n");
    const before = snapshot(root);
    expect(() => applyTravelSync(root, pending)).toThrow(
      "places/_index.md changed during sync; nothing written",
    );
    expect(snapshot(root)).toEqual(before);
    if (change === "replaced with a symlink")
      expect(lstatSync(join(root, path)).isSymbolicLink()).toBe(true);
  });
}
