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

import {
  archivedBytes,
  discover,
  evidence,
  indexMarkdown,
  sha256,
  verifiedCommits,
} from "../evals/catalog";
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

test("the index and inventory cover all original cases and results including requalification", () => {
  const catalog = discover();
  expect(indexMarkdown(catalog)).toBe(readFileSync(join(root, "evals/INDEX.md"), "utf8"));
  const sets = catalog.flatMap((x) => x.sets);
  const records = sets.flatMap(evidence);
  const reviews = records.flatMap((r) => (r.review ? [r.review.path] : []));
  const cases = new Set(sets.flatMap((x) => x.cases.map((c) => c.path)));
  for (const f of new Bun.Glob("evals/*/*.json").scanSync({ cwd: root })) {
    if (f.endsWith("/manifest.json")) continue;
    if (f.includes("/results-") || f.includes("/measurement-"))
      expect(records.filter((r) => r.path === f)).toHaveLength(1);
    else if (f.includes("/review-")) expect(reviews.filter((path) => path === f)).toHaveLength(1);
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
    delete set.measurements;
    for (const p of [
      s.decision,
      "evals/" + s.id + "/README.md",
      set.harness,
      ...set.tests,
      ...[...set.cases, ...set.records].map((c) => c.path),
      ...set.records.flatMap((r) => (r.review ? [r.review.path] : [])),
    ])
      cpSync(join(root, p), join(dir, p));
    const save = () => writeFileSync(file, JSON.stringify(s));
    set.records.push(set.records[0]);
    save();
    expect(() => discover(dir)).toThrow(/Duplicate record/);
    set.records.pop();
    save();
    const review = set.records.find((r) => r.review)!.review!;
    writeFileSync(join(dir, review.path), "{}");
    expect(() => discover(dir)).toThrow(review.path);
    cpSync(join(root, review.path), join(dir, review.path));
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
    const file = discover()[0].sets[0].records.find((r) => r.review)!;
    const review = file.review!;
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
    expect(() => archivedBytes(file, pin, dir)).toThrow(review.path);
    cpSync(join(root, review.path), join(dir, review.path));
    git("add", "-f", review.path);
    git(
      "-c",
      "user.name=Odysseus",
      "-c",
      "user.email=odysseus@example.invalid",
      "commit",
      "-qm",
      "review",
    );
    const complete = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/archive/measurements", complete);
    expect(() => archivedBytes(file, "HEAD", dir)).toThrow(/exact/);
    expect(() => archivedBytes({ ...file, sha256: sha256("changed") }, complete, dir)).toThrow(
      /checksum/,
    );
    expect(() =>
      archivedBytes({ ...file, review: { ...review, sha256: sha256("changed") } }, complete, dir),
    ).toThrow(review.path);
    expect(archivedBytes(file, complete, dir)).toEqual(readFileSync(join(dir, file.path)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a recording commit must hold the pinned bytes wherever its history is available", () => {
  const dir = mkdtempSync(join(tmpdir(), "recorded-"));
  try {
    const origin = join(dir, "origin"),
      shallow = join(dir, "shallow");
    const git = (cwd: string, ...args: string[]) => {
      const identity = ["-c", "user.name=Odysseus", "-c", "user.email=odysseus@example.invalid"];
      const result = Bun.spawnSync(["git", ...identity, ...args], { cwd });
      if (result.exitCode !== 0) throw Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    const scenario = discover().find((h) => h.id.startsWith("3452-"))!;
    const set = scenario.sets[0],
      [record] = set.records;
    delete set.measurements;
    for (const p of [
      scenario.decision,
      "evals/" + scenario.id + "/README.md",
      set.harness,
      ...set.tests,
      ...[...set.cases, ...set.records].map((c) => c.path),
    ])
      cpSync(join(root, p), join(origin, p));
    const manifest = join(origin, "evals", scenario.id, "manifest.json");
    const save = () => writeFileSync(manifest, JSON.stringify(scenario));
    git(dir, "init", "-q", origin);
    git(origin, "commit", "-qm", "before", "--allow-empty");
    const before = git(origin, "rev-parse", "HEAD");
    const original = readFileSync(join(origin, record.path));
    writeFileSync(join(origin, record.path), "{}");
    git(origin, "add", "-f", ".");
    git(origin, "commit", "-qm", "draft");
    const draft = git(origin, "rev-parse", "HEAD");
    writeFileSync(join(origin, record.path), original);
    git(origin, "commit", "-qam", "result");
    record.commit = git(origin, "rev-parse", "HEAD");
    save();
    expect(discover(origin)).toEqual([scenario]);
    expect(verifiedCommits(set.records, origin)).toBe(true);
    for (const [commit, error] of [
      ["a".repeat(40), "Unknown recording commit"],
      [before, "does not hold the pinned bytes"],
      [draft, "does not hold the pinned bytes"],
    ]) {
      record.commit = commit;
      save();
      expect(() => discover(origin)).toThrow(error);
      // The same rule covers a newly registered measurement.
      const measured = { ...scenario, sets: [{ ...set, records: [], measurements: [record] }] };
      expect(() => verifiedCommits(measured.sets.flatMap(evidence), origin)).toThrow(error);
    }
    record.commit = draft;
    save();
    git(dir, "clone", "-q", "--depth=1", "file://" + origin, shallow);
    writeFileSync(join(shallow, "evals", scenario.id, "manifest.json"), readFileSync(manifest));
    expect(discover(shallow)).toEqual([scenario]);
    expect(verifiedCommits(set.records, shallow)).toBe(false);
    renameSync(join(origin, ".git"), join(dir, "history"));
    expect(discover(origin)).toEqual([scenario]);
    expect(verifiedCommits(set.records, origin)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
