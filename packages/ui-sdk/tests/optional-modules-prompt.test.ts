import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildSystemPromptAppend } from "../src/server/system-prompt.js";

// #5705: the hosted prompt points at the catalogue in `brain module list --json`
// with one fixed line, the same for every brain and backend, naming no module.
const LINE =
  "- **Optional modules add capabilities.** Before improvising one this brain lacks, such as scraping video pages, run `brain module list --json`: its `catalogue` key lists the first-party modules not yet added here, each with its purpose and an `install` hint addressed to the owner. Report that hint to the owner; do not attempt the install yourself.";

const flat = (text: string) => text.replace(/\n\s*/g, " ");

const packagesDir = join(import.meta.dir, "../..");
const modulePackages = readdirSync(packagesDir)
  .filter((dir) => dir.startsWith("module-"))
  .map((dir) => JSON.parse(readFileSync(join(packagesDir, dir, "package.json"), "utf8")).name);

test("every hosted prompt carries the fixed optional-modules line", () => {
  const variants = [
    buildSystemPromptAppend(),
    buildSystemPromptAppend({ execution: { subagentTool: false, perTurnProcess: false } }),
    buildSystemPromptAppend({
      client: { formFactor: "desktop", camera: true },
      turnBudgetMs: 600_000,
      webTools: true,
    }),
  ];
  for (const prompt of variants) expect(flat(prompt), "MODULES_LINE_PRESENT").toContain(LINE);
});

test("the optional-modules line names no module", () => {
  expect(modulePackages.length).toBeGreaterThan(0);
  for (const name of [...modulePackages, "brain-module-", "brain video", "/watch"])
    expect(LINE, `MODULES_LINE_NAMES_${name}`).not.toContain(name);
});
