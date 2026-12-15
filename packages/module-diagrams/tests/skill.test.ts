import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { makeTempBrain, runCli, cleanup } from "../../core/tests/cli-harness.js";
import { runCliInProcess } from "../../core/tests/cli-in-process-runner.js";

// The bin covers process startup and stdio once per source. Exercise the
// remaining files serially through the same CLI with an unchanged config.
async function checkExample(root: string, source: string, name: string, spawn: boolean) {
  writeFileSync(join(root, "worked.diagram.yaml"), source);
  const run = spawn ? runCli : runCliInProcess;
  const result = await run(root, ["diagram", "check", "worked.diagram.yaml", "--json"]);
  expect(result.code, name + result.stderr + result.stdout).toBe(0);
  const output = JSON.parse(result.stdout);
  expect(output, name).toEqual({
    schema_version: 1,
    valid: true,
    type: expect.any(String),
    errors: [],
    warnings: [],
  });
  return output.type as string;
}

const fixture = () => {
  const root = makeTempBrain({ empty: true });
  writeFileSync(
    join(root, "brain.config.ts"),
    'import {defineConfig} from "@schlessera/brain";export default defineConfig({modules:{"@schlessera/brain-module-diagrams":{}}});\n',
  );
  return root;
};
test("enabled diagrams materializes its authoring skill and passes real module lint", async () => {
  const root = fixture();
  try {
    const enabled = await runCli(root, ["module", "enable", "diagrams", "--json"]);
    expect(enabled.code, enabled.stderr).toBe(0);
    const skill = join(root, ".agents/skills/diagram/SKILL.md");
    expect(existsSync(skill), "DIAGRAM_AUTHORING_SKILL_MATERIALIZED").toBe(true);
    const lint = await runCli(root, ["module", "lint", "diagrams", "--json"]);
    expect(lint.code, lint.stderr).toBe(0);
    expect(JSON.parse(lint.stdout).findings).toEqual([]);
    const instructions = ["CLAUDE.md", "AGENTS.md"]
      .filter((file) => existsSync(join(root, file)))
      .map((file) => readFileSync(join(root, file), "utf8"))
      .join("\n");
    expect(instructions, "DIAGRAM_WORKFLOW_IN_GENERATED_CONTEXT").toContain("diagram");
    expect(instructions).toContain("Mermaid");
  } finally {
    cleanup(root);
  }
});
test("the skill's own worked diagram fences pass the real keyless check CLI", async () => {
  const path = new URL("../skills/diagram/SKILL.md", import.meta.url);
  expect(existsSync(path), "WORKED_SKILL_SOURCE_EXISTS").toBe(true);
  const source = readFileSync(path, "utf8"),
    examples = [...source.matchAll(/```diagram\n([\s\S]*?)\n```/g)].map((match) => match[1]!);
  const root = fixture();
  try {
    const types = [];
    for (const [index, example] of examples.entries()) {
      types.push(await checkExample(root, example, `WORKED_FENCE_${index}`, index === 0));
    }
    expect(types.sort(), "WORKED_FENCE_TYPES").toEqual(["architecture", "sequence"]);
  } finally {
    cleanup(root);
  }
});

test("all on-demand type references resolve and their shipped examples pass the check CLI", async () => {
  const start = resolve(import.meta.dir, "../skills/diagram/SKILL.md"),
    seen = new Set<string>(),
    examples = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const link = match[1]!.split("#")[0]!;
      if (!link || /^[a-z]+:/i.test(link)) continue;
      const target = resolve(dirname(file), link);
      expect(existsSync(target), `SHIPPED_SKILL_REFERENCE ${link}`).toBe(true);
      if (target.endsWith(".md")) visit(target);
      else if (target.endsWith(".diagram.yaml")) examples.add(target);
    }
  };
  visit(start);
  const directory = resolve(dirname(start), "references/examples");
  const names = [...examples]
    .map((path) =>
      relative(directory, path)
        .split(sep)
        .join("/")
        .replace(/\.diagram\.yaml$/, ""),
    )
    .sort();
  expect(names, "SHIPPED_EXAMPLES").toEqual([
    "architecture",
    "architecture-containment",
    "dependency",
    "er",
    "flowchart",
    "gantt",
    "positional/flywheel",
    "positional/funnel",
    "positional/layer-stack",
    "positional/loop",
    "positional/pyramid",
    "positional/quadrant",
    "positional/venn",
    "sequence",
    "state-machine",
    "swimlane",
    "timeline",
    "tree",
  ]);
  const root = fixture();
  try {
    for (const name of names) {
      const source = readFileSync(join(directory, name + ".diagram.yaml"), "utf8");
      const type =
        name === "architecture-containment" ? "architecture" : name.replace(/^positional\//, "");
      expect(
        await checkExample(root, source, name, name === "architecture"),
        `SHIPPED_TYPE ${name}`,
      ).toBe(type);
    }
  } finally {
    cleanup(root);
  }
}, 30000);
