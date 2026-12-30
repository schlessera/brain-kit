import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { gitResult } from "../scripts/lib/git";

export const repo = join(import.meta.dir, "..");
export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}

const label = z.string().trim().min(1);
const path = z.string().regex(/^(?:[\w-]+\/)+[\w.-]+$/);
const input = z.strictObject({ path, sha256: z.string().regex(/^[a-f0-9]{64}$/) });
const result = input.extend({ commit: z.string().regex(/^[a-f0-9]{40}$/) });
export const reviewPin = input.extend({ judge: label });
const recorded = result.extend({ review: reviewPin.optional() });
const manifest = z.strictObject({
  id: z.string().regex(/^\d+-[a-z0-9-]+$/),
  title: label,
  purpose: label,
  decision: path,
  adoption: label,
  limits: label,
  sets: z
    .array(
      z.strictObject({
        issue: z.number().int().positive(),
        harness: path,
        invocation: label.optional(),
        requirements: label.optional(),
        cases: z.array(input).min(1),
        tests: z.array(path).min(1),
        records: z.array(recorded),
        measurements: z.array(result).optional(),
      }),
    )
    .min(1),
});
export type Scenario = z.infer<typeof manifest>;
export type Evidence = z.infer<typeof result>;

export function verifiedBytes(file: z.infer<typeof input>, root = repo) {
  const bytes = readFileSync(join(root, file.path));
  if (sha256(bytes) !== file.sha256) throw Error(`Evidence checksum mismatch: ${file.path}`);
  return bytes;
}

/**
 * Each recording commit must hold exactly the pinned bytes at the pinned path, or
 * its `git show` reference is false. Returns false when this checkout cannot tell:
 * an export without Git, or a shallow or partial clone that lacks the commit.
 */
export function verifiedCommits(files: Evidence[], root = repo): boolean {
  const git = (args: string[], input?: string) =>
    gitResult(root, args, {
      trim: true,
      allow: [0, 1, 128],
      input,
      env: { GIT_NO_LAZY_FETCH: "1" },
    });
  if (!Bun.which("git")) return false;
  const top = git(["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || realpathSync(top.stdout) !== realpathSync(root)) return false;
  if (!files.length) return true;
  const partial = git(["config", "--get", "extensions.partialclone"]).code === 0;
  const shallow = git(["rev-parse", "--is-shallow-repository"]).stdout !== "false";
  const names = files.flatMap((f) => [f.commit + "^{commit}", f.commit + ":" + f.path]);
  const found = git(["cat-file", "--batch-check"], names.join("\n") + "\n").stdout.split("\n");
  let complete = true;
  for (const [index, file] of files.entries()) {
    const commit = found[2 * index];
    const [oid, type] = found[2 * index + 1].split(" ");
    const known = / commit \d+$/.test(commit);
    if (known ? partial && type === "missing" : partial || shallow) {
      complete = false;
      continue;
    }
    if (!known) throw Error(`Unknown recording commit: ${file.commit} for ${file.path}`);
    const bytes = verifiedBytes(file, root);
    const expected = createHash(oid.length === 64 ? "sha256" : "sha1")
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest("hex");
    if (type !== "blob" || oid !== expected)
      throw Error(`Recording commit does not hold the pinned bytes: ${file.commit}:${file.path}`);
  }
  return complete;
}

export function discover(root = repo): Scenario[] {
  const issues = new Set<number>();
  const homes = readdirSync(join(root, "evals"), { withFileTypes: true })
    .filter((d) => d.isDirectory() && !["cases", "viewer", ".viewer-export"].includes(d.name))
    .map((d) => d.name)
    .sort();
  if (!homes.length) throw Error("No eval scenarios");
  const entries = homes
    .map((home) => {
      const dir = "evals/" + home + "/";
      const file = dir + "manifest.json";
      try {
        const entry = manifest.parse(JSON.parse(readFileSync(join(root, file), "utf8")));
        if (entry.id !== home || !home.startsWith(entry.sets[0].issue + "-"))
          throw Error(`Unexpected scenario identity ${entry.id}`);
        const paths = new Set<string>();
        function check(p: string, prefix: string, suffix: string) {
          if (!p.startsWith(prefix) || !p.endsWith(suffix) || !statSync(join(root, p)).isFile())
            throw Error(`Invalid reference ${p}`);
        }
        check(dir + "README.md", dir, ".md");
        check(entry.decision, "docs/decisions/", ".md");
        for (const set of entry.sets) {
          if (issues.has(set.issue)) throw Error(`Duplicate issue #${set.issue}`);
          issues.add(set.issue);
          check(set.harness, dir, ".ts");
          for (const test of set.tests) check(test, "experiments/", ".test.ts");
          for (const item of set.cases) verifiedBytes(item, root);
          for (const item of set.measurements ?? []) {
            check(item.path, dir + "measurement-", ".json");
            if (paths.has(item.path)) throw Error("Duplicate measurement " + item.path);
            paths.add(item.path);
            verifiedBytes(item, root);
          }
          for (const item of set.records) {
            check(item.path, dir + "results-", ".json");
            if (paths.has(item.path)) throw Error(`Duplicate record ${item.path}`);
            paths.add(item.path);
            verifiedBytes(item, root);
            if (item.review) {
              check(item.review.path, dir + "review-", ".json");
              if (paths.has(item.review.path)) throw Error("Duplicate review " + item.review.path);
              paths.add(item.review.path);
              verifiedBytes(item.review, root);
            }
          }
        }
        return entry;
      } catch (error) {
        throw Error(`${file}: ${error}`, { cause: error });
      }
    })
    .sort((a, b) => a.sets[0].issue - b.sets[0].issue);
  verifiedCommits(
    entries.flatMap((s) => s.sets.flatMap(evidence)),
    root,
  );
  return entries;
}

export function evidence(set: Scenario["sets"][number]): z.infer<typeof recorded>[] {
  return [...set.records, ...(set.measurements ?? [])];
}
export function indexMarkdown(entries: Scenario[]) {
  return [
    "# Scenario index",
    "",
    "Generated by `bun evals/catalog.ts` from the scenario manifests.",
    "",
    "| Scenario | Case sets | Recorded files | Evidence |",
    "| --- | --- | ---: | --- |",
    ...entries.map(
      (s) =>
        `| [${s.title}](${s.id}/README.md) | ${s.sets.map((x) => "#" + x.issue).join(", ")} | ${s.sets.flatMap(evidence).length} | [Manifest](${s.id}/manifest.json) · [Decision](../${s.decision}) |`,
    ),
    "",
  ].join("\n");
}

// Only a published, pinned archive with identical bytes can replace a local reference.
// This check performs no network, history or working-tree writes.
export function archivedBytes(file: z.infer<typeof recorded>, archiveCommit: string, root = repo) {
  recorded.parse(file);
  if (!/^[a-f0-9]{40}$/.test(archiveCommit)) throw Error("Pin an exact archive commit");
  const check = Bun.spawnSync(
    [
      "git",
      "merge-base",
      "--is-ancestor",
      archiveCommit,
      "refs/remotes/origin/archive/measurements",
    ],
    { cwd: root },
  );
  if (check.exitCode !== 0) throw Error("Archive publication unverified. Retain local evidence.");
  function read(pin: z.infer<typeof input>) {
    const bytes = Bun.spawnSync(["git", "show", archiveCommit + ":" + pin.path], { cwd: root });
    if (bytes.exitCode !== 0 || sha256(bytes.stdout) !== pin.sha256)
      throw Error(`Archive checksum mismatch: ${pin.path}. Retain local evidence.`);
    return bytes.stdout;
  }
  if (file.review) read(file.review);
  return read(file);
}

if (import.meta.main) {
  const entries = discover();
  // Registration regenerates the index here. It needs the history that proves its pins.
  if (!verifiedCommits(entries.flatMap((s) => s.sets.flatMap(evidence))))
    throw Error("Recording commits need the complete Git history. Fetch it before registering.");
  if (Bun.argv[2] === "--archive") {
    const file = entries
      .flatMap((s) => s.sets.flatMap(evidence))
      .find((r) => r.path === Bun.argv[3]);
    if (!file) throw Error("Expected a manifest result path");
    archivedBytes(file, Bun.argv[4]);
    console.log("Verified", file.path, file.sha256, Bun.argv[4]);
  } else
    console.log(
      Bun.argv[2] === "--json" ? JSON.stringify(entries) : indexMarkdown(entries).trimEnd(),
    );
}
