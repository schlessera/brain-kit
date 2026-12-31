/** A matrix child runs just one repetition of the existing current arm. */
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { repo } from "./catalog";

export function currentRun(issue: number) {
  if (!process.argv.includes("--matrix-current")) return;
  const dir = realpathSync(process.env.EVAL_SCRATCH!);
  if (!relative(repo, dir).startsWith("../")) throw Error("External evaluation scratch required");
  const config = JSON.parse(readFileSync(join(dir, "invocation.json"), "utf8"));
  const { cell } = config;
  if (
    cell.issue !== issue ||
    !Number.isSafeInteger(cell.rep) ||
    cell.rep < 0 ||
    cell.target.model !== process.env.EVAL_CLAUDE_MODEL
  )
    throw Error("Mismatched current arm");
  const rep: number = cell.rep;
  return {
    rep,
    cli: [
      process.execPath,
      "--no-env-file",
      "--no-install",
      join(import.meta.dir, "subscription.ts"),
      "--invoke",
      dir,
    ],
    plan(cases: { id: string }[]) {
      const ids = cases.map((c) => c.id).sort();
      if (JSON.stringify(ids) !== JSON.stringify(config.cases))
        throw Error("Changed current-arm inventory");
      writeFileSync(join(dir, "cases.json"), JSON.stringify(ids), { flag: "wx" });
      if (config.plan) process.exit(0);
    },
    save(rows: unknown[], summary?: unknown) {
      writeFileSync(join(dir, "current.json"), JSON.stringify({ rows, summary }));
    },
  };
}
