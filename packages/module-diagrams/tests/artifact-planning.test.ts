import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../tests/helpers/temp.js";
import { buildDiagrams, exportDiagram } from "../src/export-cli.js";
import { originGroup } from "./fixtures/origin-group.js";

const temp = tempDirs();
const source = JSON.stringify(originGroup);
const usage = "Usage: brain diagram export";
const input = "raft.diagram.yaml";

for (const [name, args, message] of [
  ["missing input", [], usage],
  ["two inputs", [input, input], usage],
  ["unknown option", [input, "--other", "dark"], "Unknown or repeated option '--other'"],
  [
    "duplicate theme",
    [input, "--theme", "dark", "--theme", "light"],
    "Unknown or repeated option '--theme'",
  ],
  ["missing value", [input, "--format"], "--format requires a value"],
  ["option as value", [input, "--out", "--theme", "light"], "--out requires a value"],
  [
    "invalid format",
    [input, "--theme", "dark", "--format", "gif"],
    "Unknown diagram theme or artifact format",
  ],
  [
    "mismatched suffix",
    [input, "--out", "raft.pdf"],
    "Output extension must match the artifact format",
  ],
  ["source replacement", ["raft.svg", "--out", "raft.svg"], "The source cannot be replaced"],
] as const) {
  test(`export refuses ${name} without writing an artifact`, async () => {
    const root = temp("ithaca-");
    const file = args[0] ?? input;
    writeFileSync(join(root, file), source);
    expect(await exportDiagram([...args], root)).toEqual({
      schema_version: 1,
      ok: false,
      input: args[0] ?? "",
      output: null,
      theme: "print",
      format: "svg",
      bytes: 0,
      warnings: [],
      errors: [{ code: "export", path: "$", message: expect.stringContaining(message) }],
    });
    expect(readdirSync(root)).toEqual([file]);
    expect(readFileSync(join(root, file), "utf8")).toBe(source);
  });
}

for (const [file, output] of [
  ["raft.diagram.yml", "raft.print.svg"],
  ["raft.DIAGRAM.YAML", "raft.print.svg"],
  ["raft.plan.yaml", "raft.plan.print.svg"],
  ["raft", "raft.print.svg"],
] as const) {
  test(`default export of ${file} writes a print SVG`, async () => {
    const root = temp("ithaca-");
    writeFileSync(join(root, file), source);
    const result = await exportDiagram([file], root);
    expect(result).toMatchObject({ ok: true, input: file, theme: "print", format: "svg", output });
    const svg = readFileSync(join(root, output), "utf8");
    expect(svg.includes('data-theme="print"')).toBe(true);
    expect(result.bytes).toBe(Buffer.byteLength(svg));
    expect(readdirSync(root).sort()).toEqual([file, output].sort());
  });
}

test("export reports validation findings and preserves an existing destination", async () => {
  const root = temp("ithaca-");
  writeFileSync(join(root, input), "schema_version: 1\ntype: unknown");
  writeFileSync(join(root, "raft.svg"), "Original");
  const result = await exportDiagram([input, "--out", "raft.svg", "--theme", "light"], root);
  expect(result).toMatchObject({ ok: false, theme: "light", bytes: 0, output: null });
  expect(result.errors).toEqual([
    { code: "schema", path: "$.type", message: expect.stringContaining("discriminator") },
  ]);
  expect(readFileSync(join(root, "raft.svg"), "utf8")).toBe("Original");
});

const block = (text: string) => "```diagram\n" + text + "\n```";
const raft = JSON.stringify({ ...originGroup, id: "raft" });
const crew = JSON.stringify({ ...originGroup, id: "crew", desc: 'Crew & "raft" <ready>' });
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

test("build pairs quoted and listed diagrams beside the document and ignores examples", async () => {
  const root = temp("ithaca-");
  const dir = join(root, "voyage");
  mkdirSync(dir);
  const input = "voyage/dispatch.md";
  const markdown = [
    "````markdown\n" + block(raft) + "\n````",
    block(raft).replace(/^/gm, "> "),
    "- " + block(crew).replace(/\n/g, "\n  "),
    block(source),
  ].join("\n\n");
  writeFileSync(join(root, input), markdown);
  const result = await buildDiagrams([input], root);
  expect(result.ok, JSON.stringify(result.errors)).toBe(true);
  expect(result.warnings).toEqual([
    {
      code: "missing_id",
      path: "voyage/dispatch.md:15",
      message: "Fence has no id; no derived pair was built",
    },
  ]);
  const files = ["raft.light.svg", "raft.dark.svg", "crew.light.svg", "crew.dark.svg"];
  expect(result.written).toEqual(files.map((file) => `voyage/${file}`));
  expect(readdirSync(dir).sort()).toEqual(["dispatch.md", ...files].sort());
  expect(readFileSync(join(root, input), "utf8")).toBe(markdown);
  expect(result.figures).toEqual([
    {
      id: "raft",
      light: "voyage/raft.light.svg",
      dark: "voyage/raft.dark.svg",
      source_sha256: digest(raft),
      picture:
        '<picture><source media="(prefers-color-scheme: dark)" srcset="raft.dark.svg"><img src="raft.light.svg" alt="Odysseus prepares the raft."></picture>',
    },
    {
      id: "crew",
      light: "voyage/crew.light.svg",
      dark: "voyage/crew.dark.svg",
      source_sha256: digest(crew),
      picture:
        '<picture><source media="(prefers-color-scheme: dark)" srcset="crew.dark.svg"><img src="crew.light.svg" alt="Crew &amp; &quot;raft&quot; &lt;ready&gt;"></picture>',
    },
  ]);
});

for (const [name, last, error] of [
  [
    "duplicate",
    raft,
    { code: "duplicate_id", path: "dispatch.md:5", message: "Repeated diagram id 'raft'" },
  ],
  [
    "invalid",
    "schema_version: 1\ntype: unknown",
    {
      code: "schema",
      path: "dispatch.md:5:$.type",
      message: expect.stringContaining("discriminator"),
    },
  ],
  [
    "unowned",
    crew,
    { code: "build", path: "$", message: "Refusing to replace an unrelated SVG: crew.dark.svg" },
  ],
] as const) {
  test(`a later ${name} diagram prevents all earlier writes`, async () => {
    const root = temp("ithaca-");
    const markdown = block(raft) + "\n\n" + block(last);
    writeFileSync(join(root, "dispatch.md"), markdown);
    writeFileSync(join(root, "crew.dark.svg"), "Original");
    const result = await buildDiagrams(["dispatch.md"], root);
    expect(result).toEqual({
      schema_version: 1,
      ok: false,
      input: "dispatch.md",
      figures: [],
      written: [],
      warnings: [],
      errors: [error],
    });
    expect(readdirSync(root).sort()).toEqual(["crew.dark.svg", "dispatch.md"]);
    expect(readFileSync(join(root, "crew.dark.svg"), "utf8")).toBe("Original");
    expect(readFileSync(join(root, "dispatch.md"), "utf8")).toBe(markdown);
  });
}
