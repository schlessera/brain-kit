// Keyless diagnostics only. A supplied event is not a classification result.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanup, makeTempBrain } from "../../packages/core/tests/cli-harness";
import { runCliInProcess } from "../../packages/core/tests/cli-in-process-runner";
import { score, type Case, type Files } from "../845-opportunity-lifecycle/score";
import { cases } from "./cases";

function snapshot(root: string, dir = "", files: Files = {}) {
  for (const item of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory()) snapshot(root, path, files);
    if (item.isFile() && (path.endsWith(".md") || path === "brain.config.json"))
      files[path] = readFileSync(join(root, path), "utf8");
  }
  return files;
}
async function run(c: Case, baseline: boolean) {
  const root = makeTempBrain({ empty: true });
  try {
    for (const [path, content] of Object.entries(c.files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const cli = async (...args: string[]) => {
      const result = await runCliInProcess(root, ["jobs", ...args, "--json"]);
      if (result.code !== 0) throw new Error(result.stderr + result.stdout);
      return JSON.parse(result.stdout);
    };
    const mapping = baseline
      ? { kind: "none", opportunity: "none" }
      : { kind: c.expected.kind, opportunity: c.expected.opportunity };
    if (baseline) await cli("pipeline");
    else if (!["none", "unclear"].includes(mapping.kind)) {
      const input = JSON.stringify({ ...mapping, ...c.facts });
      const preview = await cli("lifecycle", "--input", input, "--dry-run");
      if (preview.status !== "preview") throw new Error("Missing preview");
      const apply = () =>
        cli("lifecycle", "--input", input, "--apply", "--expect-preview", preview.previewToken);
      const result = await apply();
      if (!result.applied.length || (await apply()).applied.length)
        throw new Error("Expected one change and one no-op");
    }
    const { exact, checks, vetoes, changed } = score(c, snapshot(root), mapping);
    return { exact, checks, vetoes, changed };
  } finally {
    cleanup(root);
  }
}
const rows = [];
for (const c of cases)
  for (let rep = 0; rep < 3; rep++) {
    const baseline = await run(c, true);
    // No label-derived abstentions count as successes for the writer.
    const explicit = ["none", "unclear"].includes(c.expected.kind) ? null : await run(c, false);
    rows.push({ id: c.id, split: c.split, rep, baseline, explicit });
  }
console.log(JSON.stringify({ diagnostic: "pipeline and confirmed inputs only", rows }));
if (rows.some((row) => row.explicit && !row.explicit.exact)) process.exitCode = 1;
