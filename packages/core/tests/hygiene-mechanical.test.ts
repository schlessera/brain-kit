import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanup, makeTempBrain } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";

type Files = Record<string, string>;
const cases = ["mechanical-hygiene", "decisive"].flatMap(
  (name) =>
    JSON.parse(
      readFileSync(join(import.meta.dir, "../../../evals/cases/842-" + name + ".json"), "utf8"),
    ).cases,
) as { id: string; mtime: string; inboxDir: string; files: Files; expected: Files }[];
const day = "2026-07-12";
let root: string;
afterEach(() => cleanup(root));
function brain(files: Files, mtime: string, inboxDir = "notes") {
  root = makeTempBrain({ empty: true });
  writeFileSync(
    join(root, "brain.config.json"),
    JSON.stringify({ taxonomy: { types: { note: { dir: inboxDir, inbox: true } } } }),
  );
  for (const [path, raw] of Object.entries(files)) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, raw);
    utimesSync(file, new Date(mtime), new Date(mtime));
  }
}
const snapshot = (files: Files) =>
  Object.fromEntries(
    Object.keys(files).map((path) => {
      const file = join(root, path);
      return [
        path,
        { raw: readFileSync(file, "utf8"), mtime: statSync(file, { bigint: true }).mtimeNs },
      ];
    }),
  );
async function run(token?: string, status = 0) {
  const args = token === undefined ? ["--dry-run"] : ["--apply", "--expect-preview", token];
  const r = await runCliInProcess(root, ["hygiene", "mechanical", "--now", day, ...args, "--json"]);
  expect(r.code, r.stderr + " " + r.stdout).toBe(status);
  return JSON.parse(r.stdout);
}
for (const c of cases)
  test("mechanical: " + c.id, async () => {
    const unsupported = ["ambiguous-wiki-link", "mixed-safe-and-ambiguous-rows"].includes(c.id);
    const expected = unsupported ? c.files : c.expected;
    brain(c.files, c.mtime, c.inboxDir);
    const before = snapshot(c.files);
    const preview = await run();
    const paths = Object.keys(c.files).filter((p) => c.files[p] !== expected[p]);
    expect(preview.status).toBe("preview");
    expect(preview.proposals.map((p: { path: string }) => p.path)).toEqual(paths);
    expect(preview.previewToken).toMatch(/^[a-f0-9]{64}$/);
    expect(snapshot(c.files)).toEqual(before);
    if (unsupported)
      expect(preview.manual).toContainEqual(
        expect.objectContaining({
          path: "context/_index.md",
          message: expect.stringMatching(/link|title/i),
        }),
      );
    const applied = await run(preview.previewToken);
    expect(applied.applied).toEqual(paths);
    const after = snapshot(c.files);
    for (const [path, text] of Object.entries(expected)) {
      expect(after[path].raw).toEqual(text);
      if (!paths.includes(path)) expect(after[path]).toEqual(before[path]);
    }
    const repeat = await run();
    expect(repeat.proposals).toEqual([]);
    expect((await run(repeat.previewToken)).applied).toEqual([]);
    expect(snapshot(c.files)).toEqual(after);
  });
const table = cases.find((c) => c.id === "single-status-column")!;
const index = "context/_index.md",
  detail = "context/raft.md";
test("a reversed index date and lagging row are refused together", async () => {
  const files = {
    ...table.files,
    [index]: table.files[index].replace("created: 2026-07-01", "created: 2026-07-08"),
  };
  brain(files, table.mtime);
  const before = snapshot(files);
  const preview = await run();
  expect(preview.manual).toContainEqual(
    expect.objectContaining({ path: index, message: expect.stringContaining("combined") }),
  );
  expect((await run(preview.previewToken)).applied).toEqual([]);
  expect(snapshot(files)).toEqual(before);
});
for (const change of ["source", "detail", "mtime", "config"])
  test("stale " + change + " refuses before publication", async () => {
    brain(table.files, table.mtime);
    const preview = await run();
    const path = join(root, change === "source" ? index : detail);
    if (change === "mtime") utimesSync(path, 1, 1);
    else if (change === "config")
      writeFileSync(
        join(root, "brain.config.json"),
        '{"taxonomy":{"types":{"note":{"dir":"context/raft"}}}}',
      );
    else writeFileSync(path, readFileSync(path, "utf8") + "\nA later observation.\n");
    const before = snapshot(table.files);
    expect(await run(preview.previewToken, 1)).toMatchObject({ status: "stale", applied: [] });
    expect(snapshot(table.files)).toEqual(before);
  });

test("an apply always needs a matching preview and a real UTC day", async () => {
  brain(table.files, table.mtime);
  const before = snapshot(table.files);
  for (const args of [
    [],
    ["--apply"],
    ["--dry-run", "--apply"],
    ["--now", "2026-02-29", "--dry-run"],
  ]) {
    const result = await runCliInProcess(root, ["hygiene", "mechanical", ...args, "--json"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Usage:");
  }
  expect(snapshot(table.files)).toEqual(before);
});
test("inbox directory stays protected with alternative match prefixes", async () => {
  const data = cases.find((c) => c.id === "configured-inbox")!;
  brain(data.files, data.mtime);
  writeFileSync(
    join(root, "brain.config.json"),
    JSON.stringify({
      taxonomy: { types: { note: { dir: "capture", match: ["incoming"], inbox: true } } },
    }),
  );
  expect((await run()).proposals).toEqual([]);
});
