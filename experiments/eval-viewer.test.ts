import { fixtureRun } from "./eval-fixtures";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { discover, repo, sha256 } from "../evals/catalog";
import { canonical, results } from "../evals/results";
import { pageModel, buildPages, renderPages } from "../evals/viewer/pages";
import { exportPages, listen } from "../evals/viewer/serve";
import { checkPublic } from "../evals/viewer/check-public";

const catalog = discover();
test("byte-stable internal pages carry the decision, unknown groups, safety and provenance", async () => {
  const files = await buildPages();
  const again = await buildPages();
  expect([...files.keys()]).toEqual([...again.keys()]);
  for (const [name, bytes] of files) {
    expect(sha256(bytes)).toBe(sha256(again.get(name)!));
    expect(bytes.includes(repo)).toBe(false);
    if (name.endsWith(".json") && !name.startsWith("raw/"))
      expect(canonical(JSON.parse(bytes))).toBe(bytes);
  }
  const home = JSON.parse(files.get("index.json")!);
  expect(home.scenarios.map((s: { id: string }) => s.id)).toEqual(catalog.map((s) => s.id));
  for (const scenario of catalog) {
    const page = pageModel(scenario);
    expect(JSON.parse(files.get(scenario.id + ".json")!)).toEqual(page);
    expect(readFileSync(join(repo, page.decision), "utf8")).toContain(page.adoption);
    expect(page.groups.every((g) => g.unknown && g.ids.length === 1 && !g.current)).toBe(true);
    for (const f of page.provenance) {
      expect(sha256(files.get(f.raw)!)).toBe(f.sha256);
      if (f.review)
        expect(sha256(files.get("raw/" + f.review.sha256 + ".json")!)).toBe(f.review.sha256);
    }
  }
  expect(home.scenarios[0].status).toBe("▲ Content loss");
  expect(home.scenarios.find((s: { id: string }) => s.id.startsWith("850-")).status).toBe(
    "▲ 1 review pending",
  );
  const missing = structuredClone(catalog[0]);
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
