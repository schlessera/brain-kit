/**
 * The per-board audit (#1713): what each registered board is fed, and what the
 * real runner must report and store for it.
 *
 * `auditRun` is the product path from `runScrape` down. Only two things are
 * replaced: global `fetch`, the one request every HTTP client, robots.txt
 * lookup and detail page goes through, and the wait inside `RateLimiter`.
 * Robots rules, parsing, enrichment, ingestion and scoring all run for real.
 * Pacing has its own proof in `browser-politeness.test.ts` and in
 * `packages/scrape/tests/politeness.test.ts`.
 *
 * Bodies come from `fixtures/`. A robots.txt in `fixtures/reporting/` shows how
 * a permission or a refusal is handled. It is not evidence of a site's policy.
 */
import { spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { RateLimiter } from "@schlessera/brain-scrape";

import { openDatabase } from "../../src/db";
import { parseScoringConfig } from "../../src/score";
import { runScrape } from "../../src/scrape";
import type { Source } from "../../src/types";

const FIXTURES = join(import.meta.dir, "..", "fixtures");

/** A fixture by its path under `fixtures/`. */
export const fixture = (path: string): string => readFileSync(join(FIXTURES, path), "utf-8");

export interface ExpectedRow {
  source_id: string;
  title: string;
  company: string;
  url: string;
  /** A phrase that is in the description and not in the title. */
  describedBy: string;
}

export interface BoardAudit {
  source: Source;
  /** Listing pages by URL. Any other page of the board answers 404. */
  listing: Record<string, string>;
  /** The job page every posting of the board answers with. */
  detail?: string;
  rows: ExpectedRow[];
  /** The board's own statement that it has no postings, where it has one. */
  empty?: string;
  /** A body that arrives and holds nothing this board's parser can read. */
  unreadable: string;
  /** What the run is called when every page answers `unreadable`. */
  unreadableStatus: "unparseable" | "not_run";
}

const feedRows = (ids: [string, string], urls: [string, string]): ExpectedRow[] => [
  {
    source_id: ids[0],
    title: "Principal Raft Engineer",
    company: "Phaeacian Harbour",
    url: urls[0],
    describedBy: "night watch",
  },
  {
    source_id: ids[1],
    title: "Lead Signal Fire Operator",
    company: "Palace of Pylos",
    url: urls[1],
    describedBy: "night watch",
  },
];

const wwr = (slug: string) => `https://weworkremotely.com/remote-jobs/${slug}`;
const remotive = (slug: string) => `https://remotive.com/remote-jobs/software-dev/${slug}`;
const remotiveCategory = (category: string) =>
  `https://remotive.com/api/remote-jobs?category=${category}&limit=100`;
const jobgether = (slug: string) => `https://jobgether.com/offer/${slug}`;
const simplyhiredId = "qGaqgeXfvop0TYYdx_d3FgXHvb72GkUCyUm4L0DKdHjcbcryEvIzmA";

/** One neutral term, so a query-driven board makes one search. */
export const AUDIT_QUERY = "raft engineer";

export const HTTP_BOARDS: BoardAudit[] = [
  {
    source: "remoteok",
    listing: { "https://remoteok.com/api": "reporting/remoteok-postings.json" },
    rows: feedRows(
      ["7001", "7002"],
      [
        "https://remoteok.com/l/7001",
        "https://remoteok.com/remote-jobs/lead-signal-fire-operator-palace-of-pylos-7002",
      ],
    ),
    empty: "reporting/remoteok-empty.json",
    unreadable: "reporting/remoteok-drifted.json",
    unreadableStatus: "unparseable",
  },
  {
    source: "remotive",
    listing: {
      [remotiveCategory("software-dev")]: "reporting/remotive-postings.json",
      ...Object.fromEntries(
        ["product", "data", "devops-sysadmin", "management-finance"].map((category) => [
          remotiveCategory(category),
          "reporting/remotive-empty.json",
        ]),
      ),
    },
    rows: feedRows(
      ["7101", "7102"],
      [remotive("principal-raft-engineer-7101"), remotive("lead-signal-fire-operator-7102")],
    ),
    empty: "reporting/remotive-empty.json",
    unreadable: "reporting/remotive-drifted.json",
    unreadableStatus: "unparseable",
  },
  {
    source: "weworkremotely",
    listing: {
      "https://weworkremotely.com/remote-jobs.rss": "reporting/weworkremotely-postings.rss",
    },
    rows: feedRows(
      [
        wwr("phaeacian-harbour-principal-raft-engineer"),
        wwr("palace-of-pylos-lead-signal-fire-operator"),
      ],
      [
        wwr("phaeacian-harbour-principal-raft-engineer"),
        wwr("palace-of-pylos-lead-signal-fire-operator"),
      ],
    ),
    empty: "reporting/weworkremotely-empty.rss",
    unreadable: "reporting/interstitial.html",
    unreadableStatus: "unparseable",
  },
  {
    source: "workingnomads",
    listing: {
      "https://www.workingnomads.com/api/exposed_jobs/": "reporting/workingnomads-postings.json",
    },
    rows: feedRows(
      ["7201", "7202"],
      ["https://www.workingnomads.com/job/go/7201/", "https://www.workingnomads.com/job/go/7202/"],
    ),
    empty: "reporting/workingnomads-empty.json",
    unreadable: "reporting/workingnomads-drifted.json",
    unreadableStatus: "unparseable",
  },
  {
    source: "simplyhired",
    listing: {
      "https://www.simplyhired.com/search?q=raft%20engineer&l=remote&pn=1":
        "boards/simplyhired/listing-card.html",
    },
    detail: "jsonld/simplyhired-detail.html",
    rows: [
      {
        source_id: simplyhiredId,
        title: "FDE Backend Platform Engineer - USA",
        company: "Inviso",
        url: `https://www.simplyhired.com/job/${simplyhiredId}`,
        describedBy: "gig economy",
      },
    ],
    unreadable: "reporting/interstitial.html",
    unreadableStatus: "unparseable",
  },
  {
    source: "jobgether",
    listing: { "https://jobgether.com/api/v1/jobs": "boards/jobgether/api-v1-jobs.json" },
    detail: "jsonld/jobgether-offer.html",
    rows: [
      {
        source_id: "6ab29f4c865119c687dc0c01",
        title: "Senior Backend Engineer - Databases - Analytics | Germany | Remote",
        company: "Grafana Labs",
        url: jobgether(
          "6ab29f4c865119c687dc0c01-senior-backend-engineer---databases---analytics-germany-remote",
        ),
        describedBy: "dgx cloud",
      },
      {
        source_id: "6ab29f4c865119c687dc0bb7",
        title: "Remote Response Associate, Roadside Assistance (CSR)",
        company: "Agero, Inc.",
        url: jobgether(
          "6ab29f4c865119c687dc0bb7-remote-response-associate-roadside-assistance-csr",
        ),
        describedBy: "dgx cloud",
      },
      {
        source_id: "6ab29131865119c687dbcdac",
        title: "AI Architect - GTM Systems",
        company: "Samsara",
        url: jobgether("6ab29131865119c687dbcdac-ai-architect---gtm-systems"),
        describedBy: "dgx cloud",
      },
    ],
    empty: "reporting/jobgether-empty.json",
    unreadable: "reporting/interstitial.html",
    // The body is not JSON, so the page fails before there is anything to parse.
    unreadableStatus: "not_run",
  },
  {
    source: "remotelyde",
    listing: {
      "https://www.remotely.de/remote-jobs": "boards/remotelyde/listing.html",
      "https://www.remotely.de/remote-jobs/seite/2": "boards/remotelyde/listing-row-cards.html",
      "https://www.remotely.de/remote-jobs/seite/3": "reporting/interstitial.html",
    },
    detail: "jsonld/remotelyde-detail.html",
    rows: [
      {
        source_id: "rws-trainai-audio-transcription-german-germany",
        title: "Audio Transcription - German (Germany)",
        company: "RWS TrainAI",
        url: "https://www.remotely.de/job/rws-trainai-audio-transcription-german-germany",
        describedBy: "audio transcriber",
      },
      {
        source_id: "grafana-labs-senior-backend-engineer-databases-analytics-germany-remote",
        title: "Senior Backend Engineer - Databases - Analytics | Germany | Remote",
        company: "Grafana Labs",
        url: "https://www.remotely.de/job/grafana-labs-senior-backend-engineer-databases-analytics-germany-remote",
        describedBy: "observability",
      },
      {
        source_id: "do-good-ventures-director-of-dtc-growth",
        title: "Director of DTC Growth",
        company: "Do Good Ventures",
        url: "https://www.remotely.de/job/do-good-ventures-director-of-dtc-growth",
        describedBy: "observability",
      },
    ],
    unreadable: "reporting/interstitial.html",
    unreadableStatus: "unparseable",
  },
];

/** The boards whose listing loads in Chrome. `listing` is keyed by loopback path. */
export const BROWSER_BOARDS: BoardAudit[] = [
  {
    source: "builtin",
    listing: { "/builtin": "boards/builtin/rendered-card.html+boards/builtin/listing-jsonld.html" },
    rows: [
      {
        source_id: "https://builtin.com/job/staff-software-engineer-assets/11309150",
        title: "Staff Software Engineer, Assets",
        company: "Webflow",
        url: "https://builtin.com/job/staff-software-engineer-assets/11309150",
        describedBy: "observability",
      },
    ],
    unreadable: "reporting/builtin-drifted.html",
    unreadableStatus: "unparseable",
  },
  {
    source: "nodesk",
    listing: { "/nodesk": "boards/nodesk/rendered-card.html" },
    detail: "jsonld/nodesk-detail.html",
    rows: [
      {
        source_id: "https://nodesk.co/remote-jobs/co2lift-customer-support-representative/",
        title: "Customer Support Representative",
        company: "CO2Lift",
        url: "https://nodesk.co/remote-jobs/co2lift-customer-support-representative/",
        describedBy: "carboxytherapy",
      },
    ],
    unreadable: "reporting/nodesk-drifted.html",
    unreadableStatus: "unparseable",
  },
  {
    source: "dice",
    listing: { "/dice": "boards/dice/rendered-card.html" },
    detail: "jsonld/dice-detail.html",
    rows: [
      {
        source_id: "/job-detail/c267e627-504f-412f-b8e8-cc8a387b525d",
        title: "Radar Software Engineer",
        company: "FishEye Software",
        url: "https://www.dice.com/job-detail/c267e627-504f-412f-b8e8-cc8a387b525d",
        describedBy: "mission-critical",
      },
    ],
    unreadable: "reporting/dice-drifted.html",
    unreadableStatus: "unparseable",
  },
];

/** The bodies a listing entry names. Slices of one page are joined with `+`. */
export const page = (paths: string): string => paths.split("+").map(fixture).join("\n");

const SCORED = 25;

/** What a row whose pay is unknown gets, so it is not penalized. */
export const UNKNOWN_PAY = 3;

/** Criteria only a description can meet: no phrase is in any audited title. */
function describedCriteria(board: BoardAudit) {
  return parseScoringConfig({
    groups: [
      {
        name: "described",
        weight: SCORED,
        keywords: [...new Set(board.rows.map((row) => row.describedBy))],
      },
    ],
    // EUR 100,000 a year. Unknown pay gives 3 and pay well below it gives 0.
    compensationBenchmark: 10_000_000,
    compensationWeight: 10,
  });
}

/** A robots.txt body, or a page body, for a URL. `undefined` answers 404. */
export type Answer = (url: string) => string | undefined;

/** Answer from the board's fixtures, with any part of them replaced. */
export function answers(
  board: BoardAudit,
  replace: { robots?: string; listing?: string; detail?: string } = {},
): Answer {
  return (url) => {
    if (url.endsWith("/robots.txt"))
      return replace.robots ?? fixture("reporting/robots-allowed.txt");
    const listed = board.listing[url];
    if (listed !== undefined) return replace.listing ?? page(listed);
    if (!board.rows.some((row) => row.url === url)) return undefined;
    return replace.detail ?? (board.detail ? fixture(board.detail) : undefined);
  };
}

export interface StoredRow {
  source_id: string;
  title: string;
  company: string;
  url: string;
  source_url: string;
  published_at: string | null;
  salary_min: number | null;
  salary_max: number | null;
  salary_raw: string | null;
  location: string | null;
  job_type: string;
  salary_currency: string | null;
  /** What the compensation criterion gave the row. */
  paid: number | null;
  description_text: string | null;
  described: number;
}

/** Run one board through `runScrape` offline, and read back what it stored. */
export async function auditRun(
  board: BoardAudit,
  answer: Answer,
  dbPath: string,
  options: Pick<
    Parameters<typeof runScrape>[0],
    "dryRun" | "enrichment" | "incremental" | "sources"
  > = {},
) {
  const requests: string[] = [];
  const real = Object.getOwnPropertyDescriptor(globalThis, "fetch")!;
  const guarded = globalThis.fetch;
  const wait = spyOn(RateLimiter.prototype, "acquire").mockResolvedValue(undefined);
  Object.defineProperty(globalThis, "fetch", {
    ...real,
    value: async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      // A browser board's own page and its DevTools endpoint are on loopback.
      if (new URL(url).hostname === "127.0.0.1") return guarded(input, init);
      requests.push(url);
      const body = answer(url);
      return body === undefined ? new Response("", { status: 404 }) : new Response(body);
    },
  });
  try {
    const report = await runScrape({
      dbPath,
      sources: [board.source],
      queries: [AUDIT_QUERY],
      incremental: false,
      ...options,
      scoringConfig: describedCriteria(board),
    });
    const db = openDatabase(dbPath);
    try {
      const rows = db
        .query(
          `SELECT source_id, title, company, url, source_url, published_at, description_text,
                  salary_min, salary_max, salary_raw, salary_currency, location, job_type,
                  json_extract(score_breakdown, '$.compensation') AS paid,
                  json_extract(score_breakdown, '$.described') AS described
           FROM jobs ORDER BY id`,
        )
        .all() as StoredRow[];
      const run = db
        .query("SELECT status, jobs_found FROM scrape_runs ORDER BY id DESC LIMIT 1")
        .get() as { status: string; jobs_found: number };
      return { report, result: report.sources[0], rows, run, requests };
    } finally {
      db.close();
    }
  } finally {
    Object.defineProperty(globalThis, "fetch", real);
    wait.mockRestore();
  }
}

/** The stored rows an audit expects, in the order they are stored. */
export const expectedRows = (board: BoardAudit) =>
  board.rows.map(({ source_id, title, company, url }) => ({ source_id, title, company, url }));

export const storedIdentity = (rows: StoredRow[]) =>
  rows.map(({ source_id, title, company, url }) => ({ source_id, title, company, url }));

/** The rows whose stored description does not hold their phrase, or was not scored. */
export const undescribed = (board: BoardAudit, rows: StoredRow[]) =>
  rows.filter((row) => {
    const phrase = board.rows.find((want) => want.source_id === row.source_id)?.describedBy;
    const text = row.description_text?.toLowerCase() ?? "";
    return !phrase || !text.includes(phrase) || row.described !== SCORED;
  });

/**
 * A description a reader sees as exactly this: a tag and entities written as
 * text (#1816). Decoding it twice loses `<Navigator>` or changes an entity.
 */
export const LITERAL_TEXT = "Use <Navigator> on C&amp;C, escape &lt;oar&gt; as text & row";

/** The same sentence as a page or a feed has to write it. */
export const LITERAL_HTML = `<p>${Bun.escapeHTML(LITERAL_TEXT)}</p>`;

/** A job page whose `JobPosting` carries `description`. */
export const jobPage = (description: string): string =>
  `<script type="application/ld+json">${JSON.stringify({ "@type": "JobPosting", description })}</script>`;

/** The board, scored on the tag that only `LITERAL_TEXT` holds. */
export const literalBoard = (board: BoardAudit): BoardAudit => ({
  ...board,
  rows: board.rows.map((row) => ({ ...row, describedBy: "<navigator>" })),
});

/**
 * The rows that hold `LITERAL_TEXT`: what is stored, scored and found by search.
 * `lt` is a word of the text only while `&lt;` is still written out.
 */
export const literalRows = (rows: StoredRow[], dbPath: string) =>
  foundRows(rows, dbPath, "navigator AND lt");

function foundRows(rows: StoredRow[], dbPath: string, words: string) {
  const db = openDatabase(dbPath);
  try {
    const found = db
      .query(
        `SELECT source_id FROM jobs WHERE id IN
           (SELECT rowid FROM jobs_fts WHERE jobs_fts MATCH ?)`,
      )
      .all(`description_text:(${words})`) as Array<{ source_id: string }>;
    const ids = new Set(found.map((row) => row.source_id));
    return rows.map((row) => ({
      source_id: row.source_id,
      text: row.description_text,
      scored: row.described === SCORED,
      found: ids.has(row.source_id),
    }));
  } finally {
    db.close();
  }
}

/** What `literalRows` gives for a row that kept the sentence. */
export const keptLiteral = (source_id: string) => ({
  source_id,
  text: LITERAL_TEXT,
  scored: true,
  found: true,
});

/** A sentence in HTML with a named, a decimal and a hexadecimal entity in its words (#6911). */
export const ENTITY_HTML =
  "K&uuml;ste &#8211; Fl&#246;&szlig;er &#x26; Stra&#xDF;e: the crew&rsquo;s &amp;uuml;";
export const ENTITY_TEXT =
  "K\u00fcste \u2013 Fl\u00f6\u00dfer & Stra\u00dfe: the crew\u2019s &uuml;";

/** The board, scored on a word that only the decoded sentence holds. */
export const entityBoard = (board: BoardAudit): BoardAudit => ({
  ...board,
  rows: board.rows.map((row) => ({ ...row, describedBy: "k\u00fcste" })),
});

export const entityRows = (rows: StoredRow[], dbPath: string) =>
  foundRows(rows, dbPath, "k\u00fcste AND fl\u00f6\u00dfer AND stra\u00dfe");

export const keptEntities = (source_id: string) => ({
  source_id,
  text: ENTITY_TEXT,
  scored: true,
  found: true,
});
