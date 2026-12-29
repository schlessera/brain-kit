import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverReports } from "../ci-evidence-delivery";
import type { gh } from "../lib/gh";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "evidence-")),
    comments: string[] = [];
  const api: typeof gh = async (args, options) => {
    if (args.includes("POST")) {
      expect(args[1]).toBe("repos/odysseus/chronicle/issues/42/comments");
      comments.push(JSON.parse(options!.input!).body);
    }
    return comments.join("\n");
  };
  function write(name: string, changed: boolean, extra = "") {
    writeFileSync(
      join(dir, name + ".json"),
      JSON.stringify({
        version: 1,
        cadence: name === "weekly" ? "weekly" : "daily",
        window: { until: "2026-07-12T00:00:00.000Z" },
        changed,
      }),
    );
    writeFileSync(
      join(dir, name + ".md"),
      `# ${name}\n\n## Summary\n\nCoverage is incomplete\n\n## Detail\n${extra}`,
    );
  }
  return {
    write,
    comments,
    post: () => deliverReports(dir, "odysseus/chronicle", "42", "12", "34", api),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("a quiet digest stays silent, changed and weekly reports each post once across retries", async () => {
  const f = fixture();
  try {
    f.write("digest", false);
    await f.post();
    expect(f.comments).toEqual([]);
    f.write("digest", true);
    await f.post();
    expect(f.comments).toHaveLength(1);
    f.write("weekly", false);
    await f.post();
    await f.post();
    expect(f.comments).toHaveLength(2);
    expect(f.comments[1]).toContain("# weekly");
    for (const body of f.comments) {
      expect(body).toContain("Coverage is incomplete");
      expect(body).toContain("/actions/runs/12/artifacts/34");
      expect(body).not.toContain("## Detail");
    }
  } finally {
    f.cleanup();
  }
});
test("a leakage finding outside the summary prevents posting either report", async () => {
  const f = fixture();
  try {
    f.write("weekly", false);
    f.write("digest", true, "al" + "ain");
    await expect(f.post()).rejects.toThrow("Leakage finding in digest.md on line 8");
    expect(f.comments).toEqual([]);
  } finally {
    f.cleanup();
  }
});
