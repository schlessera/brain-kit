import { beforeAll, describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db";
import { ingestJobs } from "../src/scrape";
import {
  autoClassify,
  parseScoringConfig,
  rescoreAllJobs,
  scoreMaxes,
  scoreNewJobs,
  loadScoringConfig,
  scoreJob,
  type ScoreJobInput,
  type ScoringConfig,
} from "../src/score";

// Criteria loaded from the fixture file (neutral example keywords).
let config: ScoringConfig;
beforeAll(() => {
  config = loadScoringConfig(import.meta.dir, "fixtures/criteria.md");
});

function makeJob(overrides: Partial<ScoreJobInput> = {}): ScoreJobInput {
  return {
    title: "Software Engineer",
    company: "Ithaca Fleet",
    description_text: null,
    location: null,
    tags: null,
    salary_min: null,
    salary_max: null,
    remote_type: null,
    ...overrides,
  };
}

describe("scoreJob (criteria-driven)", () => {
  test("breakdown is keyed by the criteria's group names", () => {
    const breakdown = scoreJob(makeJob(), config);
    expect(breakdown).toEqual({
      "distributed-systems": 0,
      seniority: 0,
      location: 0,
      compensation: 3,
      total: 3,
    });
    expect(scoreMaxes(config)).toEqual({
      "distributed-systems": 25,
      seniority: 15,
      location: 20,
      compensation: 10,
    });
  });

  test("a strong-tier match scores that group's full weight", () => {
    const breakdown = scoreJob(
      makeJob({
        title: "Staff Engineer, Distributed Systems",
        description_text: "Build consensus systems at scale.",
        location: "Remote, Europe",
        remote_type: "fully_remote",
      }),
      config,
    );
    expect(breakdown["distributed-systems"]).toBe(25); // strong tier
    expect(breakdown.seniority).toBe(15); // "staff" in title
    expect(breakdown.location).toBe(20); // europe preferred
    expect(breakdown.total).toBe(25 + 15 + 20 + 3); // +3 unknown-salary comp
  });

  test("a weak-tier match scores the lower tier's points", () => {
    const breakdown = scoreJob(
      makeJob({
        title: "Backend Engineer",
        description_text: "Work on microservices and scalability.",
        location: "Remote",
      }),
      config,
    );
    expect(breakdown["distributed-systems"]).toBe(15); // weak tier only
    expect(breakdown.seniority).toBe(0);
    expect(breakdown.location).toBe(20);
  });

  test("an excluded title zeroes the whole job", () => {
    const breakdown = scoreJob(
      makeJob({
        title: "Sales Engineer",
        description_text: "Distributed systems, consensus, staff-level.",
        location: "Remote, Europe",
        salary_max: 20_000_000,
      }),
      config,
    );
    expect(breakdown["distributed-systems"]).toBe(0);
    expect(breakdown.seniority).toBe(0);
    expect(breakdown.location).toBe(0);
    expect(breakdown.compensation).toBe(0);
    expect(breakdown.total).toBe(0);
  });

  test("an excluded-location marker zeroes the location dimension", () => {
    const breakdown = scoreJob(
      makeJob({
        title: "Principal Engineer",
        description_text: "Distributed systems and consensus. This role is US only.",
        location: "Remote",
      }),
      config,
    );
    expect(breakdown.location).toBe(0);
    expect(breakdown["distributed-systems"]).toBe(25);
    expect(breakdown.seniority).toBe(15);
  });

  test("word-boundary location markers: 'Milwaukee' does not match 'uk'", () => {
    const notEu = scoreJob(
      makeJob({
        title: "Backend Engineer",
        description_text: "A role.",
        location: "Milwaukee, WI",
      }),
      config,
    );
    expect(notEu.location).toBe(0);

    const realUk = scoreJob(
      makeJob({ title: "Backend Engineer", description_text: "A role.", location: "London, UK" }),
      config,
    );
    expect(realUk.location).toBe(20);
  });

  test("compensation dimension respects the benchmark", () => {
    const atBench = scoreJob(makeJob({ salary_max: 15_000_000 }), config);
    expect(atBench.compensation).toBe(10);
    const near = scoreJob(makeJob({ salary_max: 12_000_000 }), config); // 80% of benchmark
    expect(near.compensation).toBe(5);
    const below = scoreJob(makeJob({ salary_max: 9_000_000 }), config);
    expect(below.compensation).toBe(0);
    const unknown = scoreJob(makeJob(), config);
    expect(unknown.compensation).toBe(3); // round(10 * 0.3)
  });
});

const helm = { name: "Helm", weight: "17", keywords: ["Rudder", "Oar"] };

test("flat criteria supply a full-weight tier and omit unconfigured dimensions", () => {
  const rules = parseScoringConfig({ groups: [helm] });
  expect(rules).toEqual({
    groups: [
      {
        name: "Helm",
        weight: 17,
        match: "all",
        titleBoost: 1,
        tiers: [{ points: 17, keywords: ["rudder", "oar"] }],
      },
    ],
    location: null,
    excludeTitles: [],
    compensationBenchmark: null,
    compensationWeight: 0,
    queueThreshold: 60,
    dismissThreshold: 35,
  });
  expect(scoreMaxes(rules)).toEqual({ Helm: 17 });
  expect(scoreJob(makeJob({ tags: ["OAR"] }), rules)).toEqual({ Helm: 17, total: 17 });
});

test("explicit thresholds and tier settings survive numeric and keyword normalization", () => {
  const rules = parseScoringConfig({
    groups: [
      {
        ...helm,
        match: "title",
        titleBoost: "1.5",
        tiers: [
          { points: "0", keywords: ["Deck"] },
          { points: "9", keywords: ["Sail"] },
        ],
      },
    ],
    location: { weight: "8", preferred: ["Ithaca"], excluded: ["Troy"] },
    excludeTitles: ["Herald"],
    compensationBenchmark: "11200",
    compensationWeight: "13",
    queueThreshold: "25",
    dismissThreshold: "8",
  });
  expect(rules).toEqual({
    groups: [
      {
        name: "Helm",
        weight: 17,
        match: "title",
        titleBoost: 1.5,
        tiers: [
          { points: 0, keywords: ["deck"] },
          { points: 9, keywords: ["sail"] },
        ],
      },
    ],
    location: { weight: 8, preferred: ["ithaca"], excluded: ["troy"] },
    excludeTitles: ["herald"],
    compensationBenchmark: 11200,
    compensationWeight: 13,
    queueThreshold: 25,
    dismissThreshold: 8,
  });
});

const groupAtOne = (overrides: object) => ({
  groups: [helm, { name: "Sail", weight: 9, keywords: ["Wind"], ...overrides }],
});
for (const [label, raw, problem] of [
  ["missing scoring", null, "must define a `scoring:` mapping"],
  ["empty groups", { groups: [] }, "groups must be a non-empty list"],
  ["missing group", { groups: [helm, null] }, "groups[1] must be a mapping"],
  ["blank name", groupAtOne({ name: " " }), "groups[1].name is required"],
  ["duplicate name", { groups: [helm, helm] }, 'duplicate scoring group name "Helm"'],
  ["zero weight", groupAtOne({ weight: 0 }), "groups[1].weight must be a positive number"],
  ["invalid weight", groupAtOne({ weight: "wind" }), "groups[1].weight must be a positive number"],
  ["zero boost", groupAtOne({ titleBoost: 0 }), "groups[1].titleBoost must be a positive number"],
  [
    "infinite boost",
    groupAtOne({ titleBoost: Infinity }),
    "groups[1].titleBoost must be a positive number",
  ],
  ["absent keywords", groupAtOne({ keywords: null }), 'groups[1] ("Sail") has no keywords'],
  [
    "scalar keywords",
    groupAtOne({ keywords: "Wind" }),
    "groups[1].keywords must be a list of strings",
  ],
  [
    "invalid keyword",
    groupAtOne({ keywords: ["Wind", 1] }),
    "groups[1].keywords must be a list of strings",
  ],
  [
    "tier keywords",
    groupAtOne({ tiers: [{ points: 1, keywords: [null] }] }),
    "groups[1].tiers[0].keywords must be a list of strings",
  ],
  [
    "negative points",
    groupAtOne({ tiers: [{ points: -1, keywords: ["Wind"] }] }),
    "groups[1].tiers[0].points must be a non-negative number",
  ],
  [
    "missing points",
    groupAtOne({ tiers: [{ keywords: ["Wind"] }] }),
    "groups[1].tiers[0].points must be a non-negative number",
  ],
  [
    "zero location weight",
    { groups: [helm], location: { weight: 0 } },
    "location.weight must be a positive number",
  ],
  [
    "invalid preference",
    { groups: [helm], location: { weight: 1, preferred: [0] } },
    "location.preferred must be a list of strings",
  ],
  [
    "invalid exclusion",
    { groups: [helm], location: { weight: 1, excluded: [false] } },
    "location.excluded must be a list of strings",
  ],
  [
    "invalid title filter",
    { groups: [helm], excludeTitles: ["Sail", null] },
    "excludeTitles must be a list of strings",
  ],
  [
    "zero benchmark",
    { groups: [helm], compensationBenchmark: 0 },
    "compensationBenchmark must be a positive number",
  ],
  [
    "negative compensation",
    { groups: [helm], compensationWeight: -1 },
    "compensationWeight must be a non-negative number",
  ],
  [
    "invalid queue cutoff",
    { groups: [helm], queueThreshold: "wind" },
    "queueThreshold / dismissThreshold must be numbers",
  ],
  [
    "invalid dismissal cutoff",
    { groups: [helm], dismissThreshold: Infinity },
    "queueThreshold / dismissThreshold must be numbers",
  ],
] as const) {
  test(`scoring reports ${label} at the offending field`, () => {
    expect(() => parseScoringConfig(raw)).toThrow(problem);
  });
}

test("the strongest matching tier wins after title boost, rounding and capping", () => {
  const rules = parseScoringConfig({
    groups: [
      {
        ...helm,
        titleBoost: 1.5,
        tiers: [
          { points: 12, keywords: ["Captain"] },
          { points: 5, keywords: ["Oar", "Sail"] },
          { points: 9, keywords: ["Helm"] },
        ],
      },
    ],
  });
  const score = (title: string, description_text: string) =>
    scoreJob(makeJob({ title, description_text }), rules).Helm;
  expect(score("SAIL", "Oar")).toBe(8);
  expect(score("Helm", "Captain")).toBe(14);
  expect(score("Oar", "Captain and helm")).toBe(12);
  expect(score("Captain", "Sail")).toBe(17);
  expect(score("Rudder", "Sail")).toBe(5);
  expect(score("Rudder", "")).toBe(0);
});

test("all-text groups use tags and location while title filters ignore both", () => {
  const rules = parseScoringConfig({
    groups: [
      helm,
      { name: "Ship", weight: 9, keywords: ["Silver Sail"] },
      { name: "Rank", weight: 4, match: "title", keywords: ["Captain", "Helm"] },
    ],
    excludeTitles: ["Herald"],
  });
  const job = makeJob({
    title: "Crew",
    company: "Rudder",
    tags: ["Captain", "SILVER", "SAIL"],
    location: "HERALD OAR",
  });
  expect(scoreJob(job, rules)).toEqual({ Helm: 17, Ship: 9, Rank: 0, total: 26 });
  expect(
    scoreJob({ ...job, location: null, tags: null, description_text: "OAR Captain Herald" }, rules),
  ).toEqual({ Helm: 17, Ship: 0, Rank: 0, total: 17 });
  expect(scoreJob({ ...job, title: "Helmsman", location: null, tags: null }, rules)).toEqual({
    Helm: 0,
    Ship: 0,
    Rank: 4,
    total: 4,
  });
  expect(scoreJob({ ...job, title: "Chief HERALD" }, rules)).toEqual({
    Helm: 0,
    Ship: 0,
    Rank: 0,
    total: 0,
  });
});

test("location markers are literal whole words and exclusions take precedence", () => {
  const rules = parseScoringConfig({
    groups: [helm],
    location: {
      weight: 8,
      preferred: ["Ithaca", "A.B"],
      excluded: ["Troy", "C+D"],
    },
  });
  const points = (job: Partial<ScoreJobInput>) => scoreJob(makeJob(job), rules).location;
  expect(points({ title: "Crew (ITHACA)" })).toBe(8);
  expect(points({ location: "Ithacan" })).toBe(0);
  expect(points({ location: "NewIthaca" })).toBe(0);
  expect(points({ tags: ["a.b"] })).toBe(8);
  expect(points({ location: "A-B" })).toBe(0);
  expect(points({ description_text: "ITHACA", tags: ["C+D"] })).toBe(0);
  expect(points({ location: "A.B", description_text: "TROY" })).toBe(0);
  expect(points({ description_text: "Ithaca", tags: ["CCd"] })).toBe(8);
  expect(points({ location: "Ithaca", title: "Troy" })).toBe(0);
});

test("compensation steps at exact cents and rounds odd weights", () => {
  const rules = { ...config, compensationBenchmark: 10000, compensationWeight: 9 };
  const points = (salary_max: number | null, salary_min: number | null = null) =>
    scoreJob(makeJob({ salary_max, salary_min }), rules).compensation;
  expect(points(10001)).toBe(9);
  expect(points(10000, 8000)).toBe(9);
  expect(points(9999)).toBe(5);
  expect(points(8000)).toBe(5);
  expect(points(7999)).toBe(0);
  expect(points(null, 7000)).toBe(0);
  expect(points(null)).toBe(3);
});

test("scoring and rescoring persist each eligible breakdown without replacing a review", () => {
  const db = openDatabase(":memory:");
  try {
    const common = { source: "remoteok", company: "Ithaca Fleet" } as const;
    ingestJobs(db, [
      {
        ...common,
        source_id: "sail",
        title: "Staff Sailor",
        tags: ["Wind", "Microservices"],
        location: "Europe",
        salary_max: 150000,
        salary_currency: "EUR",
      },
      {
        ...common,
        source_id: "deck",
        title: "Deckhand",
        description: "Consensus",
        salary_min: 70000,
        salary_currency: "EUR",
      },
      { ...common, source_id: "helm", title: "Principal Navigator" },
      { ...common, source_id: "copy", title: "Lead Sailor" },
    ]);
    db.exec(`UPDATE jobs SET review_status='starred', relevance_score=1, score_breakdown='{"total":1}',
      scored_at='2026-07-12T00:00:00Z' WHERE source_id='helm';
      UPDATE jobs SET is_duplicate=1 WHERE source_id='copy'`);
    const rows = () =>
      db
        .query(`SELECT source_id, review_status, scored_at IS NOT NULL, relevance_score,
      score_breakdown FROM jobs ORDER BY source_id`)
        .values()
        .map(([id, status, scored, points, json]) => [
          id,
          status,
          scored,
          points,
          json === null ? null : JSON.parse(String(json)),
        ]);
    const copy = ["copy", "pending", 0, 0, null];
    expect(scoreNewJobs(db, config)).toBe(2);
    expect(rows()).toEqual([
      copy,
      [
        "deck",
        "pending",
        1,
        25,
        { "distributed-systems": 25, seniority: 0, location: 0, compensation: 0, total: 25 },
      ],
      ["helm", "starred", 1, 1, { total: 1 }],
      [
        "sail",
        "pending",
        1,
        60,
        { "distributed-systems": 15, seniority: 15, location: 20, compensation: 10, total: 60 },
      ],
    ]);
    expect(scoreNewJobs(db, config)).toBe(0);
    expect(rescoreAllJobs(db, { ...config, location: null })).toBe(3);
    expect(rows()).toEqual([
      copy,
      [
        "deck",
        "pending",
        1,
        25,
        { "distributed-systems": 25, seniority: 0, compensation: 0, total: 25 },
      ],
      [
        "helm",
        "starred",
        1,
        18,
        { "distributed-systems": 0, seniority: 15, compensation: 3, total: 18 },
      ],
      [
        "sail",
        "pending",
        1,
        40,
        { "distributed-systems": 15, seniority: 15, compensation: 10, total: 40 },
      ],
    ]);
  } finally {
    db.close();
  }
});

test("classification respects both custom cutoffs and leaves reviewed or duplicate rows alone", () => {
  const db = openDatabase(":memory:");
  try {
    const seed = db.prepare(`INSERT INTO jobs
      (source,source_id,fingerprint,title,title_normalized,company,company_normalized,
       first_seen_at,last_seen_at,scraped_at,relevance_score,review_status,is_duplicate,reviewed_at)
      VALUES ('remoteok',?,'helm','Helm','helm','Ithaca','ithaca','2026-07-12','2026-07-12','2026-07-12',?,?,?,?)`);
    for (const score of [19, 20, 49, 50]) {
      seed.run(String(score), score, "pending", 0, null);
      seed.run("copy-" + score, score, "pending", 1, null);
      seed.run("review-" + score, score, "pending", 0, "2026-07-12");
      seed.run("manual-" + score, score, "starred", 0, null);
    }
    const statuses = () =>
      db.query("SELECT source_id,review_status FROM jobs ORDER BY source_id").values();
    const protectedRows = statuses().filter(([id]) => String(id).includes("-"));
    autoClassify(db, { ...config, queueThreshold: 50, dismissThreshold: 20 });
    expect(statuses()).toEqual([
      ["19", "dismissed"],
      ["20", "pending"],
      ["49", "pending"],
      ["50", "queued"],
      ...protectedRows,
    ]);
  } finally {
    db.close();
  }
});
