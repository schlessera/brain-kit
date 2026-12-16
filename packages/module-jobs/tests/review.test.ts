import { expect, test } from "bun:test";
import { openDatabase } from "../src/db";
import {
  formatJobDetail,
  formatJobSummary,
  formatSalaryRange,
  getDuplicatesOf,
  getJobById,
  getReviewQueue,
  getStats,
  parseScoreBreakdown,
  parseTags,
  projectJobSummary,
  setReviewStatus,
} from "../src/review";
import type { JobRow } from "../src/types";

const seen = "2026-07-12T10:00:00Z";
const published = "2026-07-12T09:00:00Z";
const job: JobRow = {
  id: 7,
  source: "remotive",
  source_id: "fleet-3",
  fingerprint: "fleet",
  title: "Navigator",
  title_normalized: "navigator",
  company: "Ithaca Fleet",
  company_normalized: "ithaca fleet",
  description: "<p>Chart the route.</p>",
  description_text: "Chart the route.",
  url: "https://example.com/apply",
  source_url: "https://example.com/fleet",
  location: "Ithaca",
  remote_type: "hybrid",
  job_type: "contract",
  category: "Sailing",
  tags: '["sea","wind","maps","oars","ships","stars","sails","ports","crew"]',
  salary_min: 5_000_049,
  salary_max: 6_000_050,
  salary_currency: "USD",
  salary_raw: "$70k",
  published_at: published,
  expires_at: "2026-07-12T23:00:00Z",
  first_seen_at: seen,
  last_seen_at: "2026-07-12T11:00:00Z",
  scraped_at: seen,
  relevance_score: 78.6,
  score_breakdown: '{"sea_miles":80,"long-route":-1.4,"total":78.6}',
  scored_at: seen,
  review_status: "starred",
  reviewed_at: seen,
  review_notes: "Ask Athena.",
  is_duplicate: 1,
  duplicate_of: 4,
};

test("the public review summary keeps raw and normalized pay but omits private detail", () => {
  expect(projectJobSummary(job)).toStrictEqual({
    id: 7,
    title: "Navigator",
    company: "Ithaca Fleet",
    location: "Ithaca",
    remote_type: "hybrid",
    salary_raw: "$70k",
    salary_min: 5_000_049,
    salary_max: 6_000_050,
    salary_currency: "USD",
    source: "remotive",
    published_at: published,
    review_status: "starred",
    relevance_score: 78.6,
    tags: ["sea", "wind", "maps", "oars", "ships", "stars", "sails", "ports", "crew"],
    url: "https://example.com/apply",
  });
});

test("stored tags reject the whole mixed list and preserve escaped strings", () => {
  for (const tags of [null, "null", "[", '"sea"', '{"sea":true}', '["sea",1]']) {
    expect(parseTags({ tags })).toEqual([]);
  }
  expect(parseTags({ tags: '["sea,wind","a\\\"b"]' })).toEqual(["sea,wind", 'a"b']);
});

test("only numeric contributions survive a stored score breakdown", () => {
  for (const score_breakdown of [null, "null", "{", "[4]", '"12"']) {
    expect(parseScoreBreakdown({ score_breakdown })).toEqual([]);
  }
  expect(
    parseScoreBreakdown({
      score_breakdown: '{"total":5,"subtotal":7,"wind":-2,"sea":0,"oars":"4","maps":null}',
    }),
  ).toEqual([
    ["subtotal", 7],
    ["wind", -2],
    ["sea", 0],
  ]);
});

test("annual salary rounds cents separately and marks absent bounds", () => {
  expect(formatSalaryRange(job, { suffix: true })).toBe("€50,000 - €60,001 (EUR, annual)");
  expect(formatSalaryRange({ ...job, salary_min: null }, { suffix: false })).toBe("? - €60,001");
  expect(formatSalaryRange({ ...job, salary_max: null }, { suffix: false })).toBe("€50,000 - ?");
});

test("ranked summaries prefer listed pay and show only the first eight tags", () => {
  expect(formatJobSummary(job, 2)).toBe(
    [
      "#2 [79] Navigator (id:7)",
      "     Ithaca Fleet | Ithaca | $70k",
      "     Source: remotive | Published: 2026-07-12 | Status: starred",
      "     Tags: sea, wind, maps, oars, ships, stars, sails, ports",
      "     https://example.com/apply",
    ].join("\n"),
  );
});

const sparse: JobRow = {
  ...job,
  location: null,
  remote_type: null,
  job_type: null,
  category: null,
  published_at: null,
  expires_at: null,
  salary_raw: null,
  salary_max: null,
  salary_min: null,
  tags: null,
  review_status: "queued",
  review_notes: null,
  reviewed_at: null,
  score_breakdown: null,
  is_duplicate: 0,
  duplicate_of: null,
  url: null,
  source_url: null,
  description: null,
  description_text: null,
};

test("queued summaries omit absent fields and display a single normalized bound", () => {
  expect(formatJobSummary(sparse)).toBe(
    " [79] Navigator (id:7)\n     Ithaca Fleet\n     Source: remotive",
  );
  for (const [bounds, range] of [
    [{ salary_min: 500_000 }, "€5,000 - ?"],
    [{ salary_max: 800_000 }, "? - €8,000"],
  ] as const) {
    expect(formatJobSummary({ ...sparse, ...bounds })).toContain("Ithaca Fleet | " + range + "\n");
    expect(formatJobDetail({ ...sparse, ...bounds })).toContain(
      "Salary:     " + range + " (EUR, annual)\n",
    );
  }
});

test("full job detail distinguishes application and listing and explains the score", () => {
  expect(formatJobDetail(job)).toBe(
    [
      "=== Job #7 ===",
      "Title:      Navigator",
      "Company:    Ithaca Fleet",
      "Source:     remotive (ID: fleet-3)",
      "Score:      79/100",
      "Status:     starred",
      "Location:   Ithaca",
      "Remote:     hybrid",
      "Job Type:   contract",
      "Category:   Sailing",
      "Salary:     $70k",
      "Tags:       sea, wind, maps, oars, ships, stars, sails, ports, crew",
      "Published:  2026-07-12T09:00:00Z",
      "Expires:    2026-07-12T23:00:00Z",
      "First seen: 2026-07-12T10:00:00Z",
      "Last seen:  2026-07-12T11:00:00Z",
      "Apply URL:  https://example.com/apply",
      "Source URL: https://example.com/fleet",
      "",
      "Score Breakdown:",
      "  Sea Miles: 80",
      "  Long Route: -1.4",
      "",
      "Notes: Ask Athena.",
      "",
      "[DUPLICATE of job #4]",
      "",
      "--- Description ---",
      "Chart the route.",
    ].join("\n"),
  );
});

test("minimal detail omits repeat URLs and incomplete duplicate references", () => {
  const detail = formatJobDetail({ ...sparse, is_duplicate: 1, url: job.url, source_url: job.url });
  expect(detail).toBe(
    [
      "=== Job #7 ===",
      "Title:      Navigator",
      "Company:    Ithaca Fleet",
      "Source:     remotive (ID: fleet-3)",
      "Score:      79/100",
      "Status:     queued",
      "Location:   N/A",
      "Remote:     N/A",
      "Job Type:   N/A",
      "Category:   N/A",
      "First seen: 2026-07-12T10:00:00Z",
      "Last seen:  2026-07-12T11:00:00Z",
      "Apply URL:  https://example.com/apply",
    ].join("\n"),
  );
});

test("detail only marks truncation beyond the 2000th character", () => {
  const prefix = formatJobDetail(sparse) + "\n\n--- Description ---\n";
  const text = "a".repeat(1999) + "b";
  expect(formatJobDetail({ ...sparse, description_text: text })).toBe(prefix + text);
  expect(formatJobDetail({ ...sparse, description_text: text + "c" })).toBe(
    prefix + text + "\n[...truncated]",
  );
});

function withDatabase(check: (db: ReturnType<typeof openDatabase>) => void) {
  const db = openDatabase(":memory:");
  try {
    check(db);
  } finally {
    db.close();
  }
}

function seedQueue(db: ReturnType<typeof openDatabase>) {
  const insert = db.query(`INSERT INTO jobs
   (id,source,source_id,fingerprint,title,title_normalized,company,company_normalized,first_seen_at,last_seen_at,scraped_at,
    published_at,review_status,relevance_score,is_duplicate,duplicate_of)
   VALUES (?, ?, ?, 'fleet','Navigator','navigator','Ithaca Fleet','ithaca fleet',?,?,?, ?,?,?,?,?)`);
  for (const [id, source, date, status, score, duplicate] of [
    [1, "dice", published, "queued", 70, null],
    [2, "dice", seen, "queued", 70, null],
    [3, "nodesk", published, "queued", 91, null],
    [4, "dice", seen, "interested", 92, null],
    [5, "nodesk", seen, "queued", 95, 3],
    [6, "dice", published, "queued", 0, null],
    [7, "dice", seen, "queued", -1, null],
    [8, "dice", published, "interested", 99, 4],
    [9, "nodesk", seen, "queued", 94, 3],
  ] as const) {
    insert.run(
      id,
      source,
      String(id),
      seen,
      seen,
      seen,
      date,
      status,
      score,
      Number(duplicate !== null),
      duplicate,
    );
  }
}

test("queue filters before limiting and breaks equal scores by publication time", () => {
  withDatabase((db) => {
    seedQueue(db);
    const ids = (options?: Parameters<typeof getReviewQueue>[1]) =>
      getReviewQueue(db, options).map((row) => row.id);
    expect(ids()).toEqual([3, 2, 1, 6, 7]);
    expect(ids({ minScore: 0 })).toEqual([3, 2, 1, 6]);
    expect(ids({ minScore: 70, source: "dice", limit: 1 })).toEqual([2]);
    expect(ids({ status: "interested", showDuplicates: true })).toEqual([8, 4]);
    expect(ids({ status: "all", source: "dice" })).toEqual([4, 2, 1, 6, 7]);
    expect(ids({ status: "all", showDuplicates: true })).toEqual([8, 5, 9, 4, 3, 2, 1, 6, 7]);
    expect(
      getDuplicatesOf(db, 3)
        .map((row) => row.id)
        .sort(),
    ).toEqual([5, 9]);
    expect(getJobById(db, 10)).toBeNull();
  });
});

test("review decisions keep omitted notes, clear explicit blanks and only touch the chosen job", () => {
  withDatabase((db) => {
    seedQueue(db);
    const original = getJobById(db, 1);
    setReviewStatus(db, 2, "starred", "Ask Athena.");
    const row = () => getJobById(db, 2)!;
    expect(row()).toMatchObject({ id: 2, review_status: "starred", review_notes: "Ask Athena." });
    expect(row().reviewed_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    setReviewStatus(db, 2, "applied");
    expect(row()).toMatchObject({ review_status: "applied", review_notes: "Ask Athena." });
    setReviewStatus(db, 2, "archived", "");
    expect(row()).toMatchObject({ review_status: "archived", review_notes: "" });
    expect(getJobById(db, 1)).toEqual(original);
  });
});

test("statistics include copies in source totals but exclude them from status and score bands", () => {
  withDatabase((db) => {
    seedQueue(db);
    const stats = getStats(db);
    expect(stats.total).toBe(9);
    expect(stats.duplicates).toBe(3);
    expect(stats.by_source).toEqual({ dice: 6, nodesk: 3 });
    expect(stats.by_status).toEqual({ queued: 5, interested: 1 });
    expect(stats.score_distribution.filter((b) => b.count)).toEqual([
      { range: "90-100", count: 2 },
      { range: "70-79", count: 2 },
      { range: "0-9", count: 1 },
    ]);
  });
});

test("score bands count both boundaries once, including 100", () => {
  withDatabase((db) => {
    const insert =
      db.query(`INSERT INTO jobs (source,source_id,fingerprint,title,title_normalized,company,company_normalized,first_seen_at,last_seen_at,scraped_at,relevance_score)
  VALUES ('dice',?,'fleet','Navigator','navigator','Ithaca Fleet','ithaca fleet',?,?,?,?)`);
    for (let score = 0; score <= 100; score++) insert.run(String(score), seen, seen, seen, score);
    expect(getStats(db).score_distribution).toEqual([
      { range: "90-100", count: 11 },
      { range: "80-89", count: 10 },
      { range: "70-79", count: 10 },
      { range: "60-69", count: 10 },
      { range: "50-59", count: 10 },
      { range: "40-49", count: 10 },
      { range: "30-39", count: 10 },
      { range: "20-29", count: 10 },
      { range: "10-19", count: 10 },
      { range: "0-9", count: 10 },
    ]);
  });
});

test("recent statistics return the ten newest runs with distinct found and new counts", () => {
  withDatabase((db) => {
    const runs = Array.from({ length: 11 }, (_, i) => ({
      source: i % 2 ? "dice" : "nodesk",
      started_at: `2026-07-12T10:${String(i).padStart(2, "0")}:00Z`,
      status: i % 2 ? "completed" : "failed",
      jobs_found: 20 + i,
      jobs_new: i,
    }));
    const insert = db.query(
      "INSERT INTO scrape_runs (source,started_at,status,jobs_found,jobs_new) VALUES (?,?,?,?,?)",
    );
    for (const r of [runs[10], ...runs.slice(0, 10)])
      insert.run(r.source, r.started_at, r.status, r.jobs_found, r.jobs_new);
    expect(getStats(db).recent_runs).toEqual(runs.slice(1).reverse());
  });
});
