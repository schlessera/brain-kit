import { fixtureRun, registeredCatalog } from "./eval-fixtures";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discover, repo, sha256, verifiedBytes } from "../evals/catalog";
import { canonical, results } from "../evals/results";
import { pageModel, buildPages, limitations, publish, renderPages } from "../evals/viewer/pages";
import { screen } from "../evals/exposure";
import { exportPages, listen } from "../evals/viewer/serve";
import { checkPublic } from "../evals/viewer/check-public";

const catalog = discover();
const originals = catalog.map((s) => ({
  ...s,
  sets: s.sets.map(({ measurements: _measurements, ...set }) => set),
}));
// Unreviewed summaries carry pending items, so this scenario also exercises those on a page.
const measured = await registeredCatalog(850);
afterAll(() => rmSync(measured.dir, { recursive: true }));
test("byte-stable internal pages carry the decision, unknown groups, safety and provenance", async () => {
  const files = await buildPages(measured.catalog);
  const again = await buildPages(measured.catalog);
  expect([...files.keys()]).toEqual([...again.keys()]);
  for (const [name, bytes] of files) {
    expect(sha256(bytes)).toBe(sha256(again.get(name)!));
    expect(bytes.includes(repo)).toBe(false);
    if (name.endsWith(".json") && !name.startsWith("raw/"))
      expect(canonical(JSON.parse(bytes))).toBe(bytes);
  }
  const home = JSON.parse(files.get("index.json")!);
  expect(home.scenarios.map((s: { id: string }) => s.id)).toEqual(catalog.map((s) => s.id));
  for (const scenario of measured.catalog) {
    const page = pageModel(scenario);
    expect(JSON.parse(files.get(scenario.id + ".json")!)).toEqual(page);
    expect(readFileSync(join(repo, page.decision), "utf8")).toContain(page.adoption);
    // Only a registered measurement has a completion time, so only it can be current.
    const dated = page.runs.filter((r) => r.completedAt !== null).map((r) => r.id);
    const chosen = page.groups.flatMap((g) => g.current ?? []);
    expect(dated.length > 0).toBe(scenario.sets.some((s) => s.measurements?.length));
    expect(dated).toEqual(expect.arrayContaining(chosen));
    expect(chosen.length > 0).toBe(dated.length > 0);
    // Runs share a group only when every identity field is known.
    for (const g of page.groups) {
      if (g.unknown) expect(g.ids).toHaveLength(1);
      else expect(dated).toEqual(expect.arrayContaining(g.ids));
    }
    for (const f of page.provenance) {
      if (f.withheld === 0) expect(sha256(files.get(f.raw)!)).toBe(f.sha256);
      else expect(f.path).toStartWith("evals/1416-interpreted-briefing/results-");
      if (f.review)
        expect(sha256(files.get("raw/" + f.review.sha256 + ".json")!)).toBe(f.review.sha256);
    }
  }
  const status = (id: string) => pageModel(originals.find((s) => s.id.startsWith(id))!).status;
  expect(status("839-")).toBe("▲ Content loss");
  expect(status("850-")).toBe("▲ 1 review pending");
  for (const unmeasured of originals.filter((s) => !s.sets.some((set) => set.records.length))) {
    const model = pageModel(unmeasured);
    expect(model).toMatchObject({
      status: "No valid run",
      latest: null,
      runs: [],
      definitions: [],
    });
  }
  expect(home.scenarios.find((s: { id: string }) => s.id.startsWith("850-")).status).toMatch(
    /^▲ \d{2,} reviews pending$/,
  );
  const missing = structuredClone(originals[0]);
  delete missing.sets[0].requirements;
  const html = (await buildPages([missing])).get(missing.id + "/index.html")!;
  expect(html).toContain("Requirements not recorded");
  expect(html).not.toContain(catalog[0].sets[0].requirements!);
  const runs = results(missing);
  for (const r of runs) r.status = "invalid";
  expect(pageModel(missing, runs.map(fixtureRun))).toMatchObject({
    status: "No valid run",
    latest: null,
  });
  runs[0].status = "complete";
  runs[0].completedAt = "2026-07-12T12:00:00Z";
  const dated = pageModel(missing, runs.map(fixtureRun));
  expect(dated.groups[0].current).toBe(runs[0].id);
  expect((await renderPages([dated])).get(missing.id + "/index.html")).toContain(
    "Current " + runs[0].id,
  );
  runs[0].status = "partial";
  const invalid = await renderPages([pageModel(missing, runs.map(fixtureRun))]);
  expect(invalid.get("index.html")).toContain("No valid run");
  expect(JSON.parse(invalid.get(missing.id + ".json")!).latest).toBeNull();
});
test("static output refuses website paths and aliases and never replaces an export", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "evidence-"));
  try {
    const files = await buildPages([catalog[0]]);
    const site = join(repo, "website");
    symlinkSync(site, join(tmp, "alias"));
    for (const dest of [site, join(site, "new"), join(tmp, "alias/new/nested")])
      expect(() => exportPages(dest, files)).toThrow("outside website");
    const out = join(tmp, "copy");
    exportPages(out, files);
    for (const [name, data] of files)
      expect(sha256(readFileSync(join(out, name)))).toBe(sha256(data));
    expect(() => exportPages(out, files)).toThrow("empty");
  } finally {
    rmSync(tmp, { recursive: true });
  }
});
test("public sources, routes and bytes reject viewer references", () => {
  const tmp = mkdtempSync(join(tmpdir(), "public-"));
  try {
    for (const d of ["src", "scripts", "dist"]) mkdirSync(join(tmp, d));
    writeFileSync(join(tmp, "dist/index.html"), "Ithaca");
    expect(checkPublic(tmp)).toBe(1);
    for (const [path, data] of [
      ["src/app.ts", 'import "../../evals/viewer/pages"'],
      ["dist/index.html", "<main data-eval-viewer>"],
      ["dist/index.html", '<a href="/brain-kit/eval/">'],
      ["dist/eval.html", "Ithaca"],
    ]) {
      writeFileSync(join(tmp, path), data);
      expect(() => checkPublic(tmp)).toThrow("Eval viewer");
      rmSync(join(tmp, path));
    }
  } finally {
    rmSync(tmp, { recursive: true });
  }
});
test("listener uses loopback with an OS port, accepts reads only and offers no host or port flag", async () => {
  const source = readFileSync(join(repo, "evals/viewer/serve.ts"), "utf8");
  expect(source).toMatch(/hostname:\s*"127\.0\.0\.1"/);
  const server = listen(new Map([["index.html", "Ithaca"]]));
  try {
    expect(server.hostname).toBe("127.0.0.1");
    expect(server.port).toBeGreaterThan(0);
    expect(await (await fetch(server.url)).text()).toBe("Ithaca");
    expect((await fetch(server.url, { method: "POST" })).status).toBe(405);
    expect((await fetch(new URL("/catalog.ts", server.url))).status).toBe(404);
  } finally {
    await server.stop(true);
  }

  expect(source).toMatch(/port:\s*0\s*,/);
  expect(source).not.toMatch(/--host|--port/);
});
test("failed bind prints a cause without a listening URL", () => {
  const tmp = mkdtempSync(join(tmpdir(), "bind-"));
  try {
    const preload = join(tmp, "busy.ts");
    writeFileSync(preload, 'Bun.serve=()=>{throw Object.assign(Error(),{code:"EADDRINUSE"})}');
    const child = Bun.spawnSync([process.execPath, "--preload", preload, "evals/viewer/serve.ts"], {
      cwd: repo,
    });
    expect(child.exitCode).toBe(1);
    expect(child.stderr.toString()).toContain("eval-viewer: could not bind 127.0.0.1 (EADDRINUSE)");
    expect(child.stdout.toString() + child.stderr.toString()).not.toContain("http://");
  } finally {
    rmSync(tmp, { recursive: true });
  }
});

test("safety survives index, page and plotted evidence with independent verification retained", () => {
  const job = pageModel(catalog.find((h) => h.id.startsWith("847-"))!);
  expect(job.status).toContain("Safety");
  expect(job.safety.join(" ")).toContain("dealbreakerMisses 6 · mustHaveMisses 6");
  expect(job.runs.filter((r) => r.identity.parameters.verification)).toHaveLength(1);
  const alias = pageModel(catalog.find((h) => h.id.startsWith("844-"))!);
  expect(alias.status).toContain("veto");
  expect(alias.safety.join(" ")).toContain("falseMerges 3");
});
test("a truncated run with an old full score cannot enter the plot", () => {
  const r = results(catalog[0])[0];
  r.observations = [r.observations.find((o) => o.split === "tuning")!];
  expect(() => pageModel(catalog[0], [r])).toThrow(/coverage|evidence/i);
});

test("every recorded limitation reaches the page and its JSON", async () => {
  const hygiene = originals.find((s) => s.id.startsWith("842-"))!;
  const files = await buildPages([hygiene]);
  const page = JSON.parse(files.get(hygiene.id + ".json")!);
  const html = files.get(hygiene.id + "/index.html")!;
  expect(page.provenance).toHaveLength(2);
  for (const [i, record] of hygiene.sets[0].records.entries()) {
    const { methodLimits } = JSON.parse(verifiedBytes(record).toString());
    expect(methodLimits).toHaveLength(5);
    for (const limit of methodLimits) {
      expect(page.provenance[i].limits).toContain(limit);
      expect(html).toContain(record.path + " · " + limit);
    }
  }
  expect(html).toContain("Author saw fixture goldens");
  expect(html).toContain("no broad injection-resistance claim");
  const limits = (id: string) =>
    pageModel(catalog.find((s) => s.id.startsWith(id))!)
      .provenance.flatMap((f) => f.limits)
      .join("\n");
  expect(limits("1416-")).toContain("Agreement is judge-limited");
  expect(limits("1416-")).toContain("flagged tool accesses none");
  expect(limits("3445-")).toContain("not an invoice");
  expect(limits("844-")).toContain("stdin transport fixed it");
  expect(limits("845-")).toContain("hint content exposures 1");
  expect(limits("846-")).toContain("Rescored all saved trees");
  expect(limits("850-")).toContain("Discarded current arm: ");
  expect(limitations({ isolation: { control: { outsideRead: "denied" }, n: null } })).toEqual([
    "Isolation: control outside read denied",
  ]);
  expect(limitations({ excludedOutcomes: [{}, {}], isolationCheck: null, rows: [1] })).toEqual([
    "Excluded outcomes: 2 recorded",
  ]);
});
test("published evidence withholds tool inputs and refuses host paths", async () => {
  const briefing = originals.find((s) => s.id.startsWith("1416-"))!;
  const files = await buildPages([briefing]);
  const page = JSON.parse(files.get(briefing.id + ".json")!);
  const inputs = briefing.sets[0].records.map((record) =>
    JSON.parse(verifiedBytes(record).toString()).runs.flatMap((r: any) => r.requests ?? []),
  );
  expect(page.provenance.map((f: any) => f.withheld)).toEqual(inputs.map((i) => i.length));
  for (const [i, f] of page.provenance.entries()) {
    const copy = JSON.parse(files.get(f.raw)!);
    const original = JSON.parse(verifiedBytes(briefing.sets[0].records[i]).toString());
    for (const run of original.runs) for (const r of run.requests ?? []) r.input = "[withheld]";
    // Nothing but the inputs changes, and the page says how to read the original.
    expect(copy).toEqual(original);
    expect(files.get(briefing.id + "/index.html")).toContain(
      "withholds " + f.withheld + " tool inputs",
    );
    expect(f.show).toBe("git show " + f.commit + ":" + f.path);
  }
  for (const text of files.values()) expect(text).not.toContain('"file_path"');
  const leak = structuredClone(page);
  leak.runs[0].identity.parameters.note = "see /tmp/ithaca";
  await expect(renderPages([leak])).rejects.toThrow("Private path");
  expect(() => publish("ithaca.json", Buffer.from('{"rows":[{"answer":"/tmp/ithaca"}]}'))).toThrow(
    "Host path in ithaca.json at /rows/0/answer",
  );
});
for (const text of [
  "/tmp/ithaca",
  "path:/tmp/ithaca",
  "--root=/home/odysseus/brain",
  "cat >/tmp/out",
  "wrote (/var/log/ithaca.log)",
  "/custom/place/ithaca.md",
  "~/brain/notes.md",
  "~odysseus/brain",
  "file:///ithaca",
  "C:\\Users\\odysseus",
  "D:/ithaca/brain",
  "\\\\fleet\\ithaca",
])
  test("a host path is found in " + JSON.stringify(text), () => {
    expect(screen({ rows: [{ answer: text }] }).found).toEqual([
      { kind: "path", at: "/rows/0/answer" },
    ]);
    expect(screen({ [text]: 1 }).found).toHaveLength(1);
  });
test("relative paths, URLs, placeholders, ratios and slash commands are not host paths", () => {
  for (const text of [
    "accounts/ithaca/notes.md",
    "./notes/ithaca.md",
    "../notes/ithaca.md",
    "<scratch>/brains/case",
    "**/notes/*.md",
    "https://example.com/tmp/ithaca",
    "3/4 and/or 5",
    "run /add then /whatsup",
    "Note: a/b",
  ])
    expect([text, screen([text]).found]).toEqual([text, []]);
});
test("tool inputs are withheld by shape and counts stay", () => {
  const value = {
    calls: [{ name: "Read", input: { path: "ithaca.md" } }],
    toolInput: "x",
    tool_use: { id: 1 },
    toolCalls: 4,
    input: "a scored question",
  };
  const { value: kept, found } = screen(value);
  expect(kept).toEqual({
    calls: [{ name: "Read", input: "[withheld]" }],
    toolInput: "[withheld]",
    tool_use: "[withheld]",
    toolCalls: 4,
    input: "a scored question",
  });
  expect(found.map((f) => f.at)).toEqual(["/calls/0/input", "/toolInput", "/tool_use"]);
});
