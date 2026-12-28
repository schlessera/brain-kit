/** Same-run report artifacts only. Never execute downloaded content. */
import { join } from "node:path";
import { scanText } from "./checks/check-leakage";
import { gh } from "./lib/gh";

function screen(name: string, text: string) {
  const finding = scanText(name, text)[0];
  if (finding) throw new Error(`Leakage finding in ${name} on line ${finding.line}`);
}

export async function deliverReports(
  dir: string,
  repo: string,
  issue: string,
  run: string,
  artifact: string,
  api = gh,
) {
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
    !/^\d+$/.test(issue) ||
    !/^\d+$/.test(run) ||
    !/^\d+$/.test(artifact)
  )
    throw new Error("Missing or invalid report destination");
  const pending = [];
  for (const name of ["weekly", "digest"]) {
    const json = Bun.file(join(dir, name + ".json")),
      md = Bun.file(join(dir, name + ".md"));
    if (name === "weekly" && !(await json.exists()) && !(await md.exists())) continue;
    const raw = await json.text(),
      markdown = await md.text();
    screen(name + ".json", raw);
    screen(name + ".md", markdown);
    const report = JSON.parse(raw);
    const end = report.window?.until;
    if (
      report.version !== 1 ||
      report.cadence !== (name === "weekly" ? "weekly" : "daily") ||
      typeof report.changed !== "boolean" ||
      typeof end !== "string" ||
      new Date(end).toISOString() !== end
    )
      throw new Error("Invalid evidence report");
    if (name === "digest" && !report.changed) continue;
    const summary = markdown.match(/^## Summary\n[\s\S]+?(?=\n## )/m)?.[0].trim();
    if (!summary) throw new Error("Missing report summary");
    const marker = `<!-- ci-evidence:${name}:${end} -->`;
    const body = [
      markdown.split("\n")[0],
      summary,
      `[Full report, coverage and unknowns](https://github.com/${repo}/actions/runs/${run}/artifacts/${artifact})`,
      marker,
    ].join("\n\n");
    screen("comment", body);
    if (body.length > 65536) throw new Error("Evidence summary exceeds the issue comment limit");
    pending.push({ marker, body });
  }
  if (!pending.length) return;
  const path = `repos/${repo}/issues/${issue}/comments`;
  // Workflow concurrency serializes deliveries. A rerun after a partial post
  // must not notify subscribers a second time for the same cadence/window.
  const posted = await api([
    "api",
    path + "?per_page=100",
    "--paginate",
    "--jq",
    '.[] | select(.user.login=="github-actions[bot]") | .body',
  ]);
  for (const { marker, body } of pending)
    if (!posted.includes(marker))
      await api(["api", path, "--method", "POST", "--input", "-"], {
        input: JSON.stringify({ body }),
      });
}

if (import.meta.main)
  await deliverReports(
    "tmp/ci-evidence",
    process.env.GITHUB_REPOSITORY!,
    process.env.REPORT_ISSUE!,
    process.env.GITHUB_RUN_ID!,
    process.env.REPORT_ARTIFACT!,
  );
