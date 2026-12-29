import { expect, test } from "bun:test";
import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
test("each retained scenario owns a manifest", () => {
  const homes = readdirSync(join(root, "evals"), { withFileTypes: true }).filter(
    (d) => d.isDirectory() && !["cases", "viewer", ".viewer-export"].includes(d.name),
  );
  expect(
    homes
      .filter((d) => !existsSync(join(root, "evals", d.name, "manifest.json")))
      .map((d) => d.name),
  ).toEqual([]);
});

import { archivedBytes, discover, indexMarkdown, sha256 } from "../evals/catalog";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

test("the index and inventory cover all original cases and results including requalification", () => {
  const catalog = discover();
  expect(indexMarkdown(catalog)).toBe(readFileSync(join(root, "evals/INDEX.md"), "utf8"));
  const sets = catalog.flatMap((x) => x.sets);
  const records = sets.flatMap((x) => x.records);
  const cases = new Set(sets.flatMap((x) => x.cases.map((c) => c.path)));
  for (const f of new Bun.Glob("evals/*/*.json").scanSync({ cwd: root })) {
    if (f.endsWith("/manifest.json")) continue;
    if (f.includes("/results-")) expect(records.filter((r) => r.path === f)).toHaveLength(1);
    else expect(cases.has(f)).toBe(true);
  }
  expect(sets.find((s) => s.issue === 3452)?.cases[0].path).toBe(
    "packages/core/tests/fixtures/propagation-cases.json",
  );
  expect(
    sets.find((s) => s.issue === 4090)?.records.every((r) => r.path.includes("results-4090-")),
  ).toBe(true);
});

test("a missing reference, duplicate result or altered case fails at its scenario", () => {
  const dir = mkdtempSync(join(tmpdir(), "catalog-"));
  try {
    const s = discover()[0];
    const file = join(dir, "evals", s.id, "manifest.json");
    const set = s.sets[0];
    for (const p of [
      s.decision,
      "evals/" + s.id + "/README.md",
      set.harness,
      ...set.tests,
      ...[...set.cases, ...set.records].map((c) => c.path),
    ])
      cpSync(join(root, p), join(dir, p));
    const save = () => writeFileSync(file, JSON.stringify(s));
    set.records.push(set.records[0]);
    save();
    expect(() => discover(dir)).toThrow(/Duplicate record/);
    set.records.pop();
    save();
    writeFileSync(join(dir, set.cases[0].path), "{}");
    expect(() => discover(dir)).toThrow(/checksum mismatch/);
    rmSync(join(dir, set.harness));
    expect(() => discover(dir)).toThrow(set.harness);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publication and exact bytes must be verifiable before retiring local evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "archive-"));
  try {
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: dir });
      if (result.exitCode !== 0) throw Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git("init", "-q");
    const file = discover()[0].sets[0].records[0];
    cpSync(join(root, file.path), join(dir, file.path));
    git("add", "-f", file.path);
    git(
      "-c",
      "user.name=Odysseus",
      "-c",
      "user.email=odysseus@example.invalid",
      "commit",
      "-qm",
      "archive",
    );
    const pin = git("rev-parse", "HEAD");
    expect(() => archivedBytes(file, pin, dir)).toThrow(/publication/);
    git("update-ref", "refs/remotes/origin/archive/measurements", pin);
    expect(() => archivedBytes(file, "HEAD", dir)).toThrow(/exact/);
    expect(() => archivedBytes({ ...file, sha256: sha256("changed") }, pin, dir)).toThrow(
      /checksum/,
    );
    expect(archivedBytes(file, pin, dir)).toEqual(readFileSync(join(dir, file.path)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
