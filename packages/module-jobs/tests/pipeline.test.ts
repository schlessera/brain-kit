/**
 * The job pipeline as frontmatter (#405): `jobs scaffold` writes the stage,
 * `jobs pipeline` gives the opportunities' `_index.md` a registry spec and
 * renders its Active and Closed tables, and the hygiene checks flag an
 * opportunity with no stage or one left researching.
 */

import { describe, expect, spyOn, test } from "bun:test";
import { tempDirs } from "../../../tests/helpers/temp";
import * as fs from "fs";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { parseFrontmatter } from "@schlessera/brain/module";

import { runCli } from "../../core/tests/cli-harness";
import { runCliInProcess } from "../../core/tests/cli-in-process-runner";
import { bindContentIndexQueries } from "../../core/src/queries/bound";
import { openDatabase } from "../src/db";
import { checkOpportunityStages, ensurePipelineIndex } from "../src/pipeline";
import { ingestJobs } from "../src/scrape";
import type { RawJob } from "../src/types";

const tempDir = tempDirs({ scope: "file" });

// Keep real exits and streams for scaffold, pipeline success and refusal,
// and separate processes for the registry and index-to-audit handoffs.
// Repeated command variants use the same CLI entry point serially.
function makeBrain(files: Record<string, string> = {}): string {
  const root = tempDir("jobs-pipeline-");
  symlinkSync(resolve(import.meta.dir, "../../../node_modules"), join(root, "node_modules"));
  writeFileSync(
    join(root, "brain.config.json"),
    JSON.stringify({ modules: { "@schlessera/brain-module-jobs": { criteria: "criteria.md" } } }),
  );
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const opportunity = (company: string, stage: string | null, updated = "2026-06-01", extra = "") =>
  `---\ntype: opportunity\ntitle: "${company} — Engineer"\ncreated: 2026-05-01\nupdated: ${updated}\n` +
  `tags: [job-search]\nstatus: active\nrelevance: primary\n${stage ? `stage: ${stage}\n` : ""}${extra}---\n\n## Overview\n`;

describe("jobs scaffold", () => {
  function seed(root: string, job: RawJob, score?: { total: number; [key: string]: number }) {
    const db = openDatabase(join(root, "jobs.db"));
    try {
      ingestJobs(db, [job]);
      if (score)
        db.query("UPDATE jobs SET relevance_score = ?, score_breakdown = ?").run(
          score.total,
          JSON.stringify(score),
        );
      return db.query<{ id: number }, []>("SELECT id FROM jobs").get()!.id;
    } finally {
      db.close();
    }
  }

  test("writes stage: researching, tags [job-search] and the research sections", async () => {
    const root = makeBrain();
    const id = seed(
      root,
      {
        source: "remoteok",
        source_id: "1",
        title: "Trail Systems Engineer",
        company: "Ridge Works",
        url: "https://jobs.example/ridge-works/1",
        source_url: "https://jobs.example/board/1",
        location: "Ithaca",
        description: "  Guide the fleet.  ",
        salary_raw: "Negotiable",
        salary_currency: "EUR",
        salary_max: 150000,
      },
      { "sea-travel": 35, rank: 0, sailing_skill: 30.7, total: 65.7 },
    );

    const { code, stderr, stdout } = await runCli(root, ["jobs", "scaffold", String(id), "--json"]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const path = join(root, "career/opportunities/ridge-works/status.md");
    expect(JSON.parse(stdout)).toEqual({
      created: path,
      slug: "ridge-works",
      jobId: id,
      status: "interested",
    });
    const text = readFileSync(path, "utf8");
    const { data } = parseFrontmatter(text);
    const day = /^created: (.+)$/m.exec(text)?.[1];
    expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(data).toMatchObject({
      type: "opportunity",
      title: "Ridge Works — Trail Systems Engineer",
      tags: ["job-search"],
      status: "active",
      relevance: "primary",
      stage: "researching",
      summary: "Trail Systems Engineer at Ridge Works",
    });
    expect(text).toContain(`\nupdated: ${day}\n`);
    expect(text).toContain(`- ${day} — Scaffolded from the job scraper`);
    expect(text.split("## Overview\n\n")[1]?.split("\n\n")[0]).toBe(
      [
        "- **Company:** Ridge Works",
        "- **Role:** Trail Systems Engineer",
        "- **Location:** Ithaca",
        `- **Source:** remoteok (job id ${id})`,
        "- **Listing:** https://jobs.example/ridge-works/1",
        "- **Salary:** Negotiable",
        "- **Relevance score:** 66/100 (sea travel 35, sailing skill 30.7)",
      ].join("\n"),
    );
    expect(text).toEndWith("## Full Job Description\n\nGuide the fleet.\n");
    const saved = openDatabase(join(root, "jobs.db"));
    try {
      expect(
        saved.query("SELECT review_status,review_notes,reviewed_at FROM jobs WHERE id=?").get(id),
      ).toEqual({
        review_status: "interested",
        review_notes: `Scaffolded opportunity directory career/opportunities/ridge-works/ on ${day}`,
        reviewed_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      });
    } finally {
      saved.close();
    }
    expect(Array.from(text.matchAll(/^## (.+)$/gm), (match) => match[1])).toEqual([
      "Overview",
      "Fit Assessment",
      "Materials Sent",
      "Contacts",
      "Timeline",
      "Notes",
      "Full Job Description",
    ]);
  });

  test("writes a salary known only by its bounds as an annual EUR range", async () => {
    const root = makeBrain();
    const id = seed(root, {
      source: "remoteok",
      source_id: "2",
      title: "Helm Engineer",
      company: "Ithaca Fleet",
      salary_min: 120000,
      salary_max: 150000,
      salary_currency: "EUR",
    });

    const { code, stderr } = await runCliInProcess(root, [
      "jobs",
      "scaffold",
      String(id),
      "--json",
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const text = readFileSync(join(root, "career/opportunities/ithaca-fleet/status.md"), "utf8");
    expect(text).not.toContain("**Location:**");
    expect(text).not.toContain("**Listing:**");
    expect(text).toContain("- **Relevance score:** 0/100\n");
    expect(text).toContain("[TODO: paste the full listing; listings get taken down]");
    expect(text).toContain("- **Salary:** €120,000 - €150,000 (EUR, annual)\n");
  });
});

describe("jobs pipeline", () => {
  const FILES = {
    "career/opportunities/aspen/status.md": opportunity("Aspen", "researching", "2026-06-10"),
    "career/opportunities/birch/status.md": opportunity(
      "Birch",
      "interviewing",
      "2026-06-20",
      "next_step: Panel interview\ndeadline: 2026-07-02\n",
    ),
    "career/opportunities/birch/research.md": `---\ntype: opportunity\ntitle: "Birch — Research"\ncreated: 2026-05-01\nupdated: 2026-06-01\ntags: [job-search]\n---\n\nNotes.\n`,
    "career/opportunities/cedar/status.md": opportunity(
      "Cedar",
      "closed",
      "2026-05-15",
      "closed_reason: Role filled\n",
    ),
  };
  const INDEX = "career/opportunities/_index.md";

  const tables = (text: string) => {
    const region = text
      .split("<!-- brain:generated:registry -->")[1]!
      .split("<!-- /brain:generated:registry -->")[0]!;
    const table = (label: string) => {
      const after = region.split(`**${label}**`)[1];
      if (after === undefined) return [];
      return after
        .split("\n**")[0]!
        .split("\n")
        .filter((l) => l.startsWith("| [["));
    };
    return { active: table("Active"), closed: table("Closed") };
  };

  test("adds the registry spec to an existing index and writes Active and Closed tables, prose untouched", async () => {
    const prose = "Where I track applications. Hand-written notes stay put.\n";
    const head = `---\ntype: index\ntitle: "Pipeline"\ncreated: 2026-01-01\nupdated: 2026-01-01\ntags: [job-search] # kept as written\n`;
    const root = makeBrain({ ...FILES, [INDEX]: `${head}---\n\n${prose}` });
    const { code, stderr, stdout } = await runCliInProcess(root, ["jobs", "pipeline", "--json"]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });

    expect(JSON.parse(stdout)).toEqual({
      index: INDEX,
      spec: "added",
      written: [INDEX],
      stale: [],
      invalid: [],
    });
    const text = readFileSync(join(root, INDEX), "utf8");
    const activeStages = ["researching", "applied", "screening", "interviewing", "offer"];
    expect(parseFrontmatter(text).data.registry).toEqual({
      columns: ["link", "stage", "fit", "next_step", "deadline", "updated"],
      where: { stage: [...activeStages, "closed"] },
      sort: "-updated",
      split: { key: "stage", tables: { Active: activeStages, Closed: ["closed"] } },
    });
    // Every byte of the old frontmatter survives, the spec appended after it;
    // only `updated` moves, because the region changed.
    expect(text.replace(/^updated: \S+$/m, "updated: 2026-01-01")).toStartWith(
      `${head}registry:\n`,
    );
    expect(text).toContain(`\n---\n\n${prose}\n<!-- brain:generated:registry -->`);
    const { active, closed } = tables(text);
    expect(active).toEqual([
      "| [[career/opportunities/birch/status]] | interviewing | — | Panel interview | 2026-07-02 | 2026-06-20 |",
      "| [[career/opportunities/aspen/status]] | researching | — | — | — | 2026-06-10 |",
    ]);
    expect(closed).toEqual([
      "| [[career/opportunities/cedar/status]] | closed | — | — | — | 2026-05-15 |",
    ]);
  });

  test("creates the index when there is none, and a second run changes nothing", async () => {
    const root = makeBrain(FILES);
    const created = await runCli(root, ["jobs", "pipeline"]);
    expect(created.code, created.stderr).toBe(0);
    expect(JSON.parse(created.stdout)).toEqual({
      index: INDEX,
      spec: "created",
      written: [INDEX],
      stale: [],
      invalid: [],
    });
    const first = readFileSync(join(root, INDEX), "utf8");
    expect(tables(first).active).toHaveLength(2);
    expect(parseFrontmatter(first).data).toMatchObject({
      type: "index",
      title: "Opportunity Pipeline",
      tags: ["job-search"],
      status: "active",
      relevance: "primary",
      summary: "Every tracked opportunity, by stage",
    });
    const again = await runCliInProcess(root, ["jobs", "pipeline", "--json"]);
    expect(again.code, again.stderr).toBe(0);
    expect(JSON.parse(again.stdout)).toEqual({
      index: INDEX,
      spec: "kept",
      written: [],
      stale: [],
      invalid: [],
    });
    expect(readFileSync(join(root, INDEX), "utf8")).toBe(first);
    // From then on, `brain registry` keeps it current.
    writeFileSync(
      join(root, "career/opportunities/aspen/status.md"),
      opportunity("Aspen", "closed", "2026-06-25"),
    );
    const registry = await runCli(root, ["registry"]);
    expect(registry.code, registry.stderr).toBe(0);
    expect(tables(readFileSync(join(root, INDEX), "utf8"))).toEqual({
      active: [
        "| [[career/opportunities/birch/status]] | interviewing | — | Panel interview | 2026-07-02 | 2026-06-20 |",
      ],
      closed: [
        "| [[career/opportunities/aspen/status]] | closed | — | — | — | 2026-06-25 |",
        "| [[career/opportunities/cedar/status]] | closed | — | — | — | 2026-05-15 |",
      ],
    });
  });
});

describe("jobs pipeline refuses to guess", () => {
  const INDEX = "career/opportunities/_index.md";

  test("adding the registry preserves CRLF and a custom spec is kept byte for byte", () => {
    const head = "---\r\ntype: index\r\ntitle: Ithaca # keep\r\n";
    const tail = "---\r\n\r\nCrew.\r\n";
    const root = makeBrain({ [INDEX]: head + tail });
    const full = join(root, INDEX);
    expect(ensurePipelineIndex(root, "career/opportunities", "2026-07-12")).toEqual({
      path: INDEX,
      action: "added",
    });
    const added = readFileSync(full, "utf8");
    expect(added).toStartWith(head + "registry:\r\n");
    expect(added).toEndWith(tail);
    expect(added).not.toMatch(/(?<!\r)\n/);
    const custom = head + "registry: {columns: [link, fit]}\r\n" + tail;
    writeFileSync(full, custom);
    expect(ensurePipelineIndex(root, "career/opportunities", "2026-07-12")).toEqual({
      path: INDEX,
      action: "kept",
    });
    expect(readFileSync(full, "utf8")).toBe(custom);
  });

  test("an index whose frontmatter never closes is reported and left as it is", async () => {
    const broken = "---\ntype: index\ntitle: Pipeline\n\nThe fence above is never closed.\n";
    const root = makeBrain({ [INDEX]: broken });
    const { code, stderr } = await runCli(root, ["jobs", "pipeline"]);
    expect(code).not.toBe(0);
    expect(stderr).toContain("frontmatter has no closing --- line");
    expect(readFileSync(join(root, INDEX), "utf8")).toBe(broken);
  });

  test.each([
    ["a flow mapping", "---\n{type: index, title: Pipeline}\n---\nNotes.\n"],
    ["a `...` document end", "---\ntype: index\ntitle: Pipeline\n...\n---\nNotes.\n"],
  ])("frontmatter written as %s is refused, its bytes untouched", async (_, text) => {
    // The premise: the index is valid as it stands.
    expect(parseFrontmatter(text).data).toMatchObject({ type: "index", title: "Pipeline" });
    const root = makeBrain({ [INDEX]: text });
    const { code, stderr } = await runCliInProcess(root, ["jobs", "pipeline"]);
    expect(readFileSync(join(root, INDEX), "utf8")).toBe(text);
    expect(code).not.toBe(0);
    expect(stderr).toContain("its frontmatter layout cannot take the registry spec");
  });

  test("a symlinked parent that leaves the brain gets no directory made outside it", async () => {
    const root = makeBrain();
    const outside = tempDir("jobs-outside-");
    symlinkSync(outside, join(root, "career"));
    const { code, stderr } = await runCliInProcess(root, ["jobs", "pipeline"]);
    expect(readdirSync(outside)).toEqual([]);
    expect(code).not.toBe(0);
    expect(stderr).toContain("leaves the brain root");
  });

  test("an index edited between the read and the write is not overwritten", () => {
    const original = `---\ntype: index\ntitle: Pipeline\n---\n\nNotes.\n`;
    const edited = `${original}A line saved meanwhile.\n`;
    const root = makeBrain({ [INDEX]: original });
    const full = join(root, INDEX);
    const real = fs.readFileSync;
    let reads = 0;
    const spy = spyOn(fs, "readFileSync").mockImplementation(((
      path: fs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      // The second read of the index is the check before the write: the file
      // was saved in between.
      if (String(path) === full && ++reads === 2) writeFileSync(full, edited);
      return (real as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFileSync);
    try {
      expect(() => ensurePipelineIndex(root, "career/opportunities", "2026-07-01")).toThrow(
        "changed while the registry spec was being added",
      );
    } finally {
      spy.mockRestore();
    }
    expect(reads).toBe(2);
    expect(readFileSync(full, "utf8")).toBe(edited);
  });
});

describe("hygiene checks", () => {
  async function issues(files: Record<string, string>, now: Date) {
    const root = makeBrain(files);
    expect((await runCliInProcess(root, ["index", "--json"])).code).toBe(0);
    return checkOpportunityStages(
      { queries: bindContentIndexQueries(root), root, config: {} as never },
      now,
    );
  }
  const NOW = new Date("2026-09-01T12:00:00Z");

  test("an opportunity without a stage is flagged, one with a stage is not", async () => {
    const found = await issues(
      {
        "career/opportunities/aspen/status.md": opportunity("Aspen", null, "2026-08-30"),
        "career/opportunities/birch/status.md": opportunity("Birch", "applied", "2026-08-30"),
      },
      NOW,
    );
    expect(found).toEqual([
      {
        path: "career/opportunities/aspen/status.md",
        severity: "info",
        category: "jobs-stage",
        message: "Opportunity has no `stage`",
        suggestion:
          "Set stage: one of researching, applied, screening, interviewing, offer, closed",
      },
    ]);
  });

  test("researching untouched for over 60 days is flagged; recent or advanced ones are not", async () => {
    const found = await issues(
      {
        "career/opportunities/old/status.md": opportunity("Old", "researching", "2026-06-01"),
        "career/opportunities/new/status.md": opportunity("New", "researching", "2026-08-20"),
        "career/opportunities/moved/status.md": opportunity("Moved", "interviewing", "2026-06-01"),
      },
      NOW,
    );
    expect(found).toEqual([
      expect.objectContaining({
        path: "career/opportunities/old/status.md",
        severity: "info",
        category: "jobs-stage",
        message: "Still researching, last updated 92 days ago (over 60)",
      }),
    ]);
  });

  test("only active status files beyond sixty full days get a stale suggestion", async () => {
    const found = await issues(
      {
        "status.md": opportunity("Ithaca", "researching", "2026-05-12"),
        "crew/status.md": opportunity("Crew", "researching", "2026-05-13"),
        "crew/notstatus.md": opportunity("Sail", null),
        "fleet/status.md": opportunity("Fleet", null).replace("status: active", "status: archived"),
        "deck/status.md": opportunity("Deck", null).replace("type: opportunity", "type: note"),
        "helm/status.md": opportunity("Helm", "researching", "2026-05-14"),
      },
      new Date("2026-07-12T23:59:59Z"),
    );
    expect(found).toEqual([
      {
        path: "status.md",
        severity: "info",
        category: "jobs-stage",
        message: "Still researching, last updated 61 days ago (over 60)",
        suggestion: "Close or advance it: set stage (and closed_reason when closing)",
      },
    ]);
  });

  test("brain audit reports the checks through the module", async () => {
    const root = makeBrain({ "career/opportunities/aspen/status.md": opportunity("Aspen", null) });
    expect((await runCli(root, ["index", "--json"])).code).toBe(0);
    const audit = await runCli(root, ["audit", "--json"]);
    expect(audit.code, audit.stderr).toBe(0);
    const out = JSON.parse(audit.stdout);
    expect(out.issues).toContainEqual(
      expect.objectContaining({
        path: "career/opportunities/aspen/status.md",
        category: "jobs-stage",
      }),
    );
  });
});

describe("the skills", () => {
  const read = (skill: string) =>
    readFileSync(join(import.meta.dir, "../skills", skill, "SKILL.md"), "utf-8");
  test.each(["research-opportunity", "interview-scheduled"])(
    "%s records the stage in frontmatter and never edits the index table",
    (skill) => {
      const text = read(skill);
      expect(text).not.toContain("next_step_date");
      expect(text).toContain("stage:");
      expect(text).toContain("brain jobs pipeline");
      // No step adds or edits a row of the pipeline table.
      expect(text).not.toMatch(/add a row|row's Status|Update the pipeline index/i);
    },
  );

  test("closing clears the next step and its deadline, and retires a prep file's, keeping them as history", () => {
    const closing = read("research-opportunity").split("**Closing**")[1]!.split("\n## ")[0]!;
    expect(closing).toContain("Remove `next_step` and `deadline` from `status.md`");
    expect(closing).toContain("Timeline line");
    expect(closing).toMatch(/interview-prep\.md.*remove its `deadline:`/s);
    // interview-scheduled closes through those steps rather than its own.
    const after = read("interview-scheduled").split("**After**")[1]!.split("\n## ")[0]!;
    expect(after).toContain("**Closing** steps");
    expect(after).not.toMatch(/stage: closed` with a `closed_reason`/);
  });
});
