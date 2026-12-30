/**
 * The type checker reads TypeScript files. An import inside a Python string, a
 * shell script or a Markdown example is text to it, so a name can leave an entry
 * and strand them (#2529: a runner's embedded program and a published example).
 *
 * This holds every such import of a workspace package to the checked-in
 * `api-report/`, which `tests/api-surface.test.ts` keeps equal to the sources.
 * Records of the past are left alone: changelogs, decisions, plans, and the
 * `// Before` half of a migration example.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "fs";
import { join, resolve } from "path";

const ROOT = resolve(import.meta.dir, "..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

/** Every entry of every package, with the names it exports. */
function entryNames(): Map<string, Set<string>> {
  const entries = new Map<string, Set<string>>();
  for (const report of readdirSync(join(ROOT, "api-report"))) {
    const dir = report.replace(/\.txt$/, "");
    const { name } = JSON.parse(read(`packages/${dir}/package.json`)) as { name: string };
    let names = new Set<string>();
    for (const line of read(`api-report/${report}`).split("\n")) {
      const entry = /^export "\.([^"]*)"/.exec(line);
      if (entry) entries.set(name + entry[1], (names = new Set()));
      const exported = /^  (?:type )?([\w$]+)$/.exec(line)?.[1];
      if (exported) names.add(exported);
    }
  }
  return entries;
}

const HISTORY = [
  /(?:^|\/)CHANGELOG\.md$/,
  /^\.changeset\//,
  /^docs\/(?:decisions|plans|investigations|process\/evidence)\//,
];

function textFiles(): string[] {
  const listed = Bun.spawnSync(
    ["git", "ls-files", "-z", "*.md", "*.py", "*.sh", "*.mjs", "*.cjs", "*.js"],
    { cwd: ROOT },
  );
  expect(listed.exitCode).toBe(0);
  return listed.stdout
    .toString()
    .split("\0")
    .filter((file) => file && existsSync(join(ROOT, file)))
    .filter((file) => !HISTORY.some((pattern) => pattern.test(file)));
}

interface Imported {
  name: string;
  from: string;
}

/** The named imports of workspace packages in a text, escaped quotes included. */
function workspaceImports(text: string): Imported[] {
  const current = text.replace(/^\/\/ Before\n[\s\S]*?(?=^\/\/ After$)/gm, "");
  const found: Imported[] = [];
  for (const [, names, from] of current.matchAll(
    /\b(?:import|export)\s+(?:type\s+)?(?:\w+\s*,\s*)?\{([^{}]*)\}\s*from\s*\\?["'](@schlessera\/[\w./-]+)\\?["']/g,
  ))
    for (const part of names!.replace(/\/\/.*$/gm, "").split(",")) {
      const name = part
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0]!;
      if (/^[\w$]+$/.test(name)) found.push({ name, from: from! });
    }
  return found;
}

const entries = entryNames();
const stale = (text: string) =>
  workspaceImports(text)
    .filter(({ name, from }) => !entries.get(from)?.has(name))
    .map(({ name, from }) => `${name} from ${from}`);

describe("imports the type checker cannot see", () => {
  test("each names something its entry exports", () => {
    const bad: string[] = [];
    let checked = 0;
    for (const file of textFiles()) {
      const text = read(file);
      checked += workspaceImports(text).length;
      for (const found of stale(text)) bad.push(`${file}: ${found}`);
    }
    expect(bad, "EMBEDDED_IMPORT_NAMES_A_LIVE_EXPORT").toEqual([]);
    expect(checked).toBeGreaterThan(50);
  });

  test("the scan reads strings and lists, and skips only the Before half", () => {
    const from = "@schlessera/brain-ui-sdk/server";
    expect(stale(`code='import {SHOW_BLOCK_DESCRIPTION} from "${from}";'`)).toEqual([
      `SHOW_BLOCK_DESCRIPTION from ${from}`,
    ]);
    expect(
      stale(`import {\n  type AgentBackend,\n  type ServerMessage as Frame,\n}\n  from "${from}";`),
    ).toEqual([`ServerMessage from ${from}`]);
    expect(stale(`import { defineModule } from "@schlessera/brain-gone";`)).toHaveLength(1);
    const migration = (before: string, after: string) =>
      `// Before\nimport { ${before} } from "${from}";\n\n// After\nimport { ${after} } from "${from}";\n`;
    expect(stale(migration("ServerMessage", "AgentBackend"))).toEqual([]);
    expect(stale(migration("AgentBackend", "ServerMessage"))).toHaveLength(1);
  });

  test("the published speech client is the one the contract suite runs", () => {
    const blocks = [...read("docs/extending/speech.md").matchAll(/^```ts\n([\s\S]*?)^```$/gm)];
    const example = blocks
      .map((block) => block[1]!)
      .filter((text) => /class \w+ implements AsrClient/.test(text));
    expect(example).toEqual([read("packages/ui-react/tests/fixtures/external-speech-client.ts")]);
  });
});

describe("the live contract places a protocol name on its one entry (#2529)", () => {
  test("no document says another SDK entry repeats the protocol or the tool contracts", () => {
    const claims = textFiles()
      .filter((file) => file.endsWith(".md"))
      .flatMap((file) =>
        [
          ...read(file)
            .replace(/\s+/g, " ")
            .matchAll(
              /\/(?:protocol|tool-contracts)`(?: \(and (?:the|`)[^)]*\)|, `\.?\/(?:client|server)`[^.:;]*)/g,
            ),
        ].map((match) => `${file}: ${match[0]}`),
      );
    expect(claims, "PROTOCOL_HAS_ONE_ENTRY").toEqual([]);
  });
});
