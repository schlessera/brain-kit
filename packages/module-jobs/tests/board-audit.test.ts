/**
 * Every registered board through the real runner (#1713): the HTTP half, and
 * the inventory that keeps a board from falling out of the audit. The three
 * browser boards are in `board-audit-browser.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { parseRssItems } from "@schlessera/brain-scrape";

import { tempDirs } from "../../../tests/helpers/temp";
import { getAdapterOptions } from "../src/boards";
import { getLastCursor, openDatabase } from "../src/db";
import { computeFingerprint } from "../src/dedup";
import { ADAPTERS, ingestJobs, runScrape } from "../src/scrape";
import { ALL_SOURCES, RETIRED_SOURCES, SOURCES } from "../src/types";
import {
  BROWSER_BOARDS,
  ENTITY_HTML,
  HTTP_BOARDS,
  LITERAL_HTML,
  LITERAL_TEXT,
  UNKNOWN_PAY,
  answers,
  auditRun,
  entityBoard,
  entityRows,
  expectedRows,
  fixture,
  jobPage,
  keptEntities,
  keptLiteral,
  literalBoard,
  literalRows,
  page,
  storedIdentity,
  undescribed,
} from "./helpers/board-audit";

const tempDir = tempDirs();
const dbPath = () => join(tempDir("board-audit-"), "jobs.db");
const each = HTTP_BOARDS.map((board) => [board.source, board] as const);

describe("the audit covers the registry", () => {
  test("every registered board has exactly one audit row, on its own transport", () => {
    const audited = [...HTTP_BOARDS, ...BROWSER_BOARDS].map((board) => board.source).sort();
    expect(audited).toEqual([...ALL_SOURCES].sort());
    expect(audited).toEqual(Object.keys(ADAPTERS).sort() as typeof audited);
    expect(
      getAdapterOptions()
        .filter((board) => board.needsBrowser)
        .map((board) => board.source)
        .sort(),
    ).toEqual(BROWSER_BOARDS.map((board) => board.source).sort());
  });

  test("defaults, blocked and retired boards are accounted for", () => {
    expect([...SOURCES].sort()).toEqual([
      "remotelyde",
      "remoteok",
      "weworkremotely",
      "workingnomads",
    ]);
    expect(
      getAdapterOptions()
        .filter((board) => board.status === "blocked")
        .map((board) => board.source),
    ).toEqual(["remotive"]);
    expect(Object.keys(RETIRED_SOURCES)).toEqual(["remoteineurope"]);
  });
});

describe("a healthy listing", () => {
  test.each(each)("%s: every posting is stored, named, described and scored", async (_, board) => {
    const { result, rows, run } = await auditRun(board, answers(board), dbPath());

    expect(storedIdentity(rows)).toEqual(expectedRows(board));
    expect(undescribed(board, rows)).toEqual([]);
    expect(rows.filter((row) => !row.source_url.startsWith("https://"))).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.status).toBe("ok");
    expect(result.jobs_found).toBe(rows.length);
    expect(result.jobs_new).toBe(rows.length);
    expect(run).toEqual({ status: "completed", jobs_found: rows.length });
  });
});

describe("a listing that yields nothing", () => {
  test.each(each)("%s: an unreadable page is a named failure", async (_, board) => {
    const { result, rows, run } = await auditRun(
      board,
      answers(board, { listing: fixture(board.unreadable) }),
      dbPath(),
    );

    expect(rows).toEqual([]);
    expect(result.status).toBe(board.unreadableStatus);
    expect(result.errors.join("\n")).toContain(Object.keys(board.listing)[0]);
    expect(run).toEqual({ status: "failed", jobs_found: 0 });
  });

  const empties = HTTP_BOARDS.flatMap((board) =>
    board.empty ? [[board.source, board, board.empty] as const] : [],
  );
  test.each(empties)("%s: its own empty envelope is a clean zero", async (_, board, empty) => {
    const { result, rows, run } = await auditRun(
      board,
      answers(board, { listing: fixture(empty) }),
      dbPath(),
    );

    expect(rows).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.status).toBe("empty");
    expect(run).toEqual({ status: "completed", jobs_found: 0 });
  });
});

describe("a listing with incomplete postings (#6863)", () => {
  const board = (source: string) => HTTP_BOARDS.find((entry) => entry.source === source)!;
  type Records = Array<Record<string, unknown> | null>;
  /** The board's two complete postings, with `bad` ones before and between. */
  const mixed = ([first, second]: Records, ...bad: Records): Records => [
    null,
    first,
    ...bad,
    second,
  ];
  const remoteok = JSON.parse(fixture("reporting/remoteok-postings.json")) as Records;
  const remotive = JSON.parse(fixture("reporting/remotive-postings.json")) as { jobs: Records };
  const nomads = JSON.parse(fixture("reporting/workingnomads-postings.json")) as Records;
  const rss = fixture("reporting/weworkremotely-postings.rss");

  const feeds = [
    [
      "remoteok",
      JSON.stringify([
        remoteok[0],
        ...mixed(
          remoteok.slice(1),
          { id: "7003", position: "Oar Fitter" },
          { id: "7004", company: "Phaeacian Harbour" },
          { position: "Oar Fitter", company: "Phaeacian Harbour" },
          { position: "Oar Fitter", company: "Phaeacian Harbour" },
        ),
      ]),
      [
        "1 posting(s) could not be read",
        "2 posting(s) carried no id",
        "1 posting(s) carried no title",
        "1 posting(s) carried no company",
      ],
    ],
    [
      "remotive",
      JSON.stringify({
        ...remotive,
        jobs: mixed(
          remotive.jobs,
          { id: 7103, title: "Oar Fitter" },
          { id: 7104, company_name: "Phaeacian Harbour" },
          { title: "Oar Fitter", company_name: "Phaeacian Harbour" },
        ),
      }),
      [
        "1 posting(s) could not be read",
        "1 posting(s) carried no id",
        "1 posting(s) carried no title",
        "1 posting(s) carried no company",
      ],
    ],
    [
      "workingnomads",
      JSON.stringify(
        mixed(
          nomads,
          { title: "Oar Fitter" },
          { company_name: "Phaeacian Harbour" },
          {
            title: "Rigger",
          },
        ),
      ),
      [
        "1 posting(s) could not be read",
        "1 posting(s) carried no title",
        "2 posting(s) carried no company",
      ],
    ],
    [
      "weworkremotely",
      rss.replace(
        "</item>",
        "</item><item><title>Oar Fitter</title></item><item><region>Europe</region></item>",
      ),
      ["1 posting(s) carried no title", "2 posting(s) carried no company"],
    ],
  ] as const;

  test.each(feeds)(
    "%s: stores the complete ones and names what the rest lack",
    async (source, listing, notes) => {
      // The other Remotive categories answer with their empty envelope.
      const [url] = Object.keys(board(source).listing);
      const answer = answers(board(source));
      const { result, rows, run } = await auditRun(
        board(source),
        (asked) => (asked === url ? listing : answer(asked)),
        dbPath(),
      );

      expect(storedIdentity(rows)).toEqual(expectedRows(board(source)));
      expect(result.jobs_found).toBe(rows.length);
      expect(result.status).toBe("ok");
      expect(result.errors).toHaveLength(notes.length);
      expect(notes.filter((note) => !result.errors.some((error) => error.includes(note)))).toEqual(
        [],
      );
      expect(result.errors.filter((error) => !error.includes(url))).toEqual([]);
      expect(run).toEqual({ status: "completed", jobs_found: rows.length });
    },
  );

  const jobgether = JSON.parse(fixture("boards/jobgether/api-v1-jobs.json")) as { jobs: Records };
  const DATE_FIELDS = { date: 1, publication_date: 1, postedAt: 1, pub_date: 1 };
  /** The records with the date of those at `at` made unreadable. */
  const moonlit = (records: Records, ...at: number[]): Records =>
    records.map((record, index) => {
      const field = Object.keys(record ?? {}).find((key) => key in DATE_FIELDS);
      return at.includes(index) && field ? { ...record, [field]: "last full moon" } : record;
    });

  const undated = [
    ["workingnomads", JSON.stringify([{ ...nomads[0], pub_date: "last full moon" }, nomads[1]])],
    ["weworkremotely", rss.replace("Sun, 12 Jul 2026 04:40:00 +0000", "last full moon")],
    [
      "remoteok",
      JSON.stringify([remoteok[0], { ...remoteok[1], date: undefined, epoch: 1e300 }, remoteok[2]]),
    ],
    [
      "remoteok",
      JSON.stringify([remoteok[0], { ...remoteok[1], date: "last full moon" }, remoteok[2]]),
    ],
    [
      "remoteok",
      JSON.stringify([remoteok[0], { ...remoteok[1], date: "+058486-01-01" }, remoteok[2]]),
    ],
    ["remotive", JSON.stringify({ jobs: moonlit(remotive.jobs, 0) })],
    ["jobgether", JSON.stringify({ jobs: moonlit(jobgether.jobs, 0) })],
  ] as const;
  test.each(undated)("%s: an unreadable date costs the date alone", async (source, body) => {
    const [url] = Object.keys(board(source).listing);
    const answer = answers(board(source));
    const { result, rows } = await auditRun(
      board(source),
      (asked) => (asked === url ? body : answer(asked)),
      dbPath(),
    );

    expect(storedIdentity(rows)).toEqual(expectedRows(board(source)));
    expect(rows.map((row) => row.published_at === null)).toEqual(rows.map((_, at) => at === 0));
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("1 date(s) could not be read");
  });

  const FIRST = "2026-07-12T04:40:00.000Z";
  const SECOND = "2026-07-11T04:40:00.000Z";
  const dated = [
    [
      "remoteok",
      (...at: number[]) => JSON.stringify([remoteok[0], ...moonlit(remoteok.slice(1), ...at)]),
    ],
    ["remotive", (...at: number[]) => JSON.stringify({ jobs: moonlit(remotive.jobs, ...at) })],
    ["workingnomads", (...at: number[]) => JSON.stringify(moonlit(nomads, ...at))],
    [
      "weworkremotely",
      (...at: number[]) => {
        let index = -1;
        return rss.replace(/<pubDate>[^<]*/g, (kept) =>
          at.includes(++index) ? "<pubDate>last full moon" : kept,
        );
      },
    ],
  ] as const;

  /** One incremental run over `body`, after a run that left `stuck` as the cursor. */
  async function dates(source: string, body: string, stuck?: string) {
    const path = dbPath();
    const [url] = Object.keys(board(source).listing);
    const healthy = answers(board(source));
    if (stuck) {
      const db = openDatabase(path);
      db.query(
        "INSERT INTO scrape_runs (source, started_at, status, cursor) VALUES (?, ?, 'completed', ?)",
      ).run(source, SECOND, stuck);
      db.close();
    }
    const { rows, result } = await auditRun(
      board(source),
      (asked) => (asked === url ? body : healthy(asked)),
      path,
      { incremental: true },
    );
    const db = openDatabase(path);
    const cursor = getLastCursor(db, source);
    db.close();
    return { stored: rows.map((row) => row.published_at), errors: result.errors, cursor };
  }

  test.each(dated)(
    "%s: every readable date is stored and the newest is the cursor",
    async (source, feed) => {
      expect(await dates(source, feed())).toEqual({
        stored: [FIRST, SECOND],
        errors: [],
        cursor: FIRST,
      });
    },
  );

  test.each(dated)(
    "%s: several unreadable dates are counted and never the cursor",
    async (source, feed) => {
      const { stored, errors, cursor } = await dates(source, feed(0, 1), SECOND);
      expect(stored).toEqual([null, null]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("2 date(s) could not be read");
      expect(cursor).toBe(SECOND);
    },
  );

  test.each(dated)("%s: a stored cursor that is not a date is replaced", async (source, feed) => {
    expect((await dates(source, feed(), "last full moon")).cursor).toBe(FIRST);
  });

  const stuck = [
    "Sat, 11 Jul 2026 04:40:00 GMT",
    "Sat, 01 Jan 2022 00:00:00 +0000",
    "July 1, 2026",
  ];
  test.each(dated.flatMap(([source, feed]) => stuck.map((text) => [source, text, feed] as const)))(
    "%s: the stored cursor %s gives way to a newer posting",
    async (source, text, feed) => {
      expect((await dates(source, feed(), text)).cursor).toBe(FIRST);
    },
  );

  test.each(dated)("%s: a later stored cursor is kept, as ISO", async (source, feed) => {
    const later = "2026-07-12T05:00:00.000Z";
    expect((await dates(source, feed(), later)).cursor).toBe(later);
    expect((await dates(source, feed(), "Sun, 12 Jul 2026 05:00:00 GMT")).cursor).toBe(later);
    expect((await dates(source, feed(), "2026-07-12T04:00:00.000Z")).cursor).toBe(FIRST);
  });

  /** Each JSON feed: its body around `records`, and a third posting with every field. */
  const jsonFeeds = {
    workingnomads: {
      wrap: (records: Records) => JSON.stringify(records),
      good: nomads,
      extra: {
        ...nomads[0],
        url: "https://www.workingnomads.com/job/go/7203/",
        title: "Oar Fitter",
      },
    },
    remoteok: {
      wrap: (records: Records) => JSON.stringify([remoteok[0], ...records]),
      good: remoteok.slice(1),
      extra: { ...remoteok[1], id: "7003", position: "Oar Fitter" },
    },
    remotive: {
      wrap: (records: Records) => JSON.stringify({ jobs: records }),
      good: remotive.jobs,
      extra: { ...remotive.jobs[0], id: 7103, title: "Oar Fitter", salary: "$90,000" },
    },
    jobgether: {
      wrap: (records: Records) => JSON.stringify({ jobs: records }),
      good: jobgether.jobs,
      extra: { ...jobgether.jobs[0], id: "7303", title: "Oar Fitter" },
    },
  };
  type JsonFeed = keyof typeof jsonFeeds;

  /** The board's good postings, with `changes` to a third one between them. */
  async function mistyped(source: JsonFeed, changes: Record<string, unknown>) {
    const { wrap, good, extra } = jsonFeeds[source];
    const [url] = Object.keys(board(source).listing);
    const healthy = answers(board(source));
    const body = wrap([good[0], { ...extra, ...changes }, ...good.slice(1)]);
    const audit = await auditRun(
      board(source),
      (asked) => (asked === url ? body : healthy(asked)),
      dbPath(),
      { enrichment: { maxDetailPages: 0 } },
    );
    const added = audit.rows.filter((row) => row.title === "Oar Fitter");
    const kept = audit.rows.filter((row) => row.title !== "Oar Fitter");
    expect(storedIdentity(kept)).toEqual(expectedRows(board(source)));
    expect(audit.result.status).toBe("ok");
    expect(audit.result.jobs_found).toBe(audit.rows.length);
    expect(audit.run).toEqual({ status: "completed", jobs_found: audit.rows.length });
    return { errors: audit.result.errors, added };
  }

  const OBJECT = { text: "Oars" };
  const wrongTypes: Array<[JsonFeed, string, unknown]> = [
    ["workingnomads", "description", OBJECT],
    ["workingnomads", "description", 42],
    ["workingnomads", "description", true],
    ["workingnomads", "location", OBJECT],
    ["workingnomads", "location", ["Pylos"]],
    ["workingnomads", "category_name", OBJECT],
    ["workingnomads", "tags", ["oars"]],
    ["workingnomads", "url", OBJECT],
    ["workingnomads", "title", 42],
    ["workingnomads", "company_name", OBJECT],
    ["remoteok", "description", OBJECT],
    ["remoteok", "description", 42],
    ["remoteok", "location", OBJECT],
    ["remoteok", "apply_url", OBJECT],
    ["remoteok", "url", OBJECT],
    ["remoteok", "slug", OBJECT],
    ["remoteok", "tags", "oars"],
    ["remoteok", "tags", ["oars", OBJECT]],
    ["remoteok", "salary_min", OBJECT],
    ["remoteok", "salary_max", [1, 2]],
    ["remoteok", "id", OBJECT],
    ["remoteok", "position", OBJECT],
    ["remoteok", "company", 42],
    ["remotive", "description", OBJECT],
    ["remotive", "description", 42],
    ["remotive", "candidate_required_location", OBJECT],
    ["remotive", "url", OBJECT],
    ["remotive", "category", OBJECT],
    ["remotive", "tags", "oars"],
    ["remotive", "tags", [7]],
    ["remotive", "salary", OBJECT],
    ["remotive", "job_type", OBJECT],
    ["remotive", "id", [7]],
    ["remotive", "title", OBJECT],
    ["remotive", "company_name", true],
    ["jobgether", "location", OBJECT],
    ["jobgether", "salaryRange", 42],
    ["jobgether", "jobFunctions", [OBJECT]],
    ["jobgether", "contractType", OBJECT],
    ["jobgether", "remote", 42],
    ["jobgether", "id", OBJECT],
    ["jobgether", "title", 42],
    ["jobgether", "company", OBJECT],
    ["jobgether", "url", 42],
  ];
  test.each(wrongTypes)(
    "%s: %s sent as %j costs that record alone",
    async (source, field, value) => {
      const { errors, added } = await mistyped(source, { [field]: value });
      expect(added).toEqual([]);
      expect(errors).toEqual([expect.stringMatching(/1 (posting|offer)\(s\) could not be read: /)]);
    },
  );

  const DATED = {
    workingnomads: "pub_date",
    remoteok: "date",
    remotive: "publication_date",
    jobgether: "postedAt",
  } as const;
  const wrongDates = (Object.keys(DATED) as JsonFeed[]).flatMap((source) =>
    [OBJECT, true, ["2026-07-12"]].map((value) => [source, value] as const),
  );
  test.each(wrongDates)("%s: a date sent as %j costs the date alone", async (source, value) => {
    const { errors, added } = await mistyped(source, { [DATED[source]]: value });
    expect(added.map((row) => row.published_at)).toEqual([null]);
    expect(errors).toEqual([expect.stringContaining("1 date(s) could not be read")]);
  });

  test("remoteok: an amount sent as digits is still the pay", async () => {
    const { errors, added } = await mistyped("remoteok", { salary_min: "90000", salary_max: 0 });
    expect(added[0]).toMatchObject({ salary_min: 8_280_000, salary_max: null });
    expect(errors).toEqual([]);
  });

  test("remoteok: an epoch that is not a number costs the date alone", async () => {
    const { errors, added } = await mistyped("remoteok", { date: null, epoch: true });
    expect(added.map((row) => row.published_at)).toEqual([null]);
    expect(errors).toEqual([expect.stringContaining("1 date(s) could not be read")]);
  });

  test("jobgether: an offer that is null costs that offer alone", async () => {
    const { good, wrap } = jsonFeeds.jobgether;
    const jobgetherBoard = board("jobgether");
    const { result, rows } = await auditRun(
      jobgetherBoard,
      answers(jobgetherBoard, { listing: wrap([null, ...good]) }),
      dbPath(),
    );
    expect(storedIdentity(rows)).toEqual(expectedRows(jobgetherBoard));
    expect(result.status).toBe("ok");
    expect(result.errors).toEqual([expect.stringContaining("1 offer(s) could not be read")]);
  });

  test.each([null, "", false])("a field sent as %j is a field the record lacks", async (value) => {
    const fields = {
      workingnomads: ["description", "location", "category_name", "tags", "pub_date"],
      remoteok: ["description", "location", "tags", "salary_min", "salary_max", "epoch"],
      remotive: ["description", "candidate_required_location", "category", "tags", "job_type"],
      jobgether: ["location", "salaryRange", "jobFunctions", "contractType", "remote"],
    };
    for (const source of Object.keys(jsonFeeds) as JsonFeed[]) {
      const lacking = Object.fromEntries(
        fields[source]
          .filter((field) => field !== "pub_date" || value !== false)
          .map((field) => [field, value]),
      );
      const { errors, added } = await mistyped(source, lacking);
      expect([source, errors, added.length]).toEqual([source, [], 1]);
    }
  });

  test("remotive: a salary sent as a number keeps its text", async () => {
    const { errors, added } = await mistyped("remotive", { salary: 90000 });
    expect(added.map((row) => row.salary_raw)).toEqual(["90000"]);
    expect(errors).toEqual([]);
  });

  test("a field of the wrong type leaves the other boards' reports and rows alone", async () => {
    const { wrap, good, extra } = jsonFeeds.workingnomads;
    const [url] = Object.keys(board("workingnomads").listing);
    const bodies = [answers(board("workingnomads")), answers(board("remoteok"))];
    const { report, rows } = await auditRun(
      board("workingnomads"),
      (asked) => {
        if (asked === url) return wrap([{ ...extra, description: OBJECT }, ...good]);
        return bodies.map((answer) => answer(asked)).find((body) => body !== undefined);
      },
      dbPath(),
      { sources: ["workingnomads", "remoteok"] },
    );
    expect(
      report.sources.map(({ source, status, jobs_new }) => [source, status, jobs_new]),
    ).toEqual([
      ["workingnomads", "ok", 2],
      ["remoteok", "ok", 2],
    ]);
    expect(rows).toHaveLength(4);
  });

  test("a feed with nothing but unusable records is still unparseable", async () => {
    for (const source of Object.keys(jsonFeeds) as JsonFeed[]) {
      const { wrap, extra } = jsonFeeds[source];
      const title = source === "remoteok" ? "position" : "title";
      const { result, rows } = await auditRun(
        board(source),
        answers(board(source), { listing: wrap([null, { ...extra, [title]: OBJECT }]) }),
        dbPath(),
      );
      expect([source, result.status, rows.length]).toEqual([source, "unparseable", 0]);
      expect(result.errors.join()).toContain("2 ");
    }
  });

  test("tags an earlier version stored in another shape do not stop scoring", async () => {
    const path = dbPath();
    const remoteokBoard = board("remoteok");
    await auditRun(remoteokBoard, answers(remoteokBoard), path);
    const db = openDatabase(path);
    db.run(`UPDATE jobs SET scored_at = NULL, tags = '[{"text":"Oars"}]'`);
    db.close();
    const { rows } = await auditRun(remoteokBoard, answers(remoteokBoard), path);
    expect(rows.map((row) => row.described)).toEqual([25, 25]);
  });

  test("remotive: a time with no zone is the same instant on every machine", async () => {
    const zone = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    try {
      expect(new Date(2026, 6, 12).getTimezoneOffset()).toBe(-540);
      const { stored } = await dates("remotive", JSON.stringify(remotive));
      expect(stored).toEqual([FIRST, SECOND]);
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  test("remoteok: a readable epoch stands in for an unreadable date", async () => {
    const [record] = moonlit(remoteok.slice(1), 0);
    const epoch = Date.parse(FIRST) / 1000;
    const { stored, errors } = await dates(
      "remoteok",
      JSON.stringify([remoteok[0], { ...record, epoch }, remoteok[2]]),
    );
    expect(stored).toEqual([FIRST, SECOND]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("1 date(s) could not be read");
  });

  test("simplyhired: a card with no company is stored as Unknown and counted", async () => {
    const simplyhired = board("simplyhired");
    const [captured] = Object.values(simplyhired.listing);
    const nameless = fixture(captured).replace('<span data-testid="companyName">Inviso</span>', "");
    expect(nameless).not.toBe(fixture(captured));

    const { result, rows } = await auditRun(
      simplyhired,
      answers(simplyhired, { listing: nameless }),
      dbPath(),
    );

    expect(rows.map((row) => row.company)).toEqual(["Unknown"]);
    expect(result.status).toBe("ok");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("1 card(s) carried no company");
  });
});

describe("simplyhired: the salary of one card (#2494)", () => {
  const board = HTTP_BOARDS.find((entry) => entry.source === "simplyhired")!;
  const captured = fixture(Object.values(board.listing)[0]);
  const PAY = "$115,000 - $180,000 a year";
  const TITLE = "FDE Backend Platform Engineer - USA";
  const ID = board.rows[0].source_id;
  const JOB_LINK = `href="/job/${ID}"`;
  const BOUNDS = [10_580_000, 16_560_000, 10];
  const UNPAID = [null, null, UNKNOWN_PAY];

  /** A card with no salary, longer than the window that hid this defect. */
  const unpaid = (id: string, title = "Principal Raft Engineer", filler = 250) => {
    const head = `<div data-testid="card"><a href="/job/${id}">${title}</a>`;
    const company = '<span data-testid="companyName">Phaeacian Harbour</span>';
    return `${head}${company}<p>${"Oars. ".repeat(filler)}</p></div>`;
  };
  const card = (id: string) => captured.replaceAll(ID, id);
  // The container is a boundary of its own, so it goes where a link is tested.
  const uncontained = (html: string) => html.replaceAll('"searchSerpJob"', '"removed"');

  async function pay(listing: string) {
    const { rows, result } = await auditRun(board, answers(board, { listing }), dbPath(), {
      enrichment: { maxDetailPages: 0 },
    });
    expect(result.jobs_found).toBe(rows.length);
    return rows.map((row) => [row.source_id, row.salary_min, row.salary_max, row.paid]);
  }

  const skipped = [
    ["a click-tracking link", uncontained(captured).replace(JOB_LINK, `href="/job/${ID}?clk=1"`)],
    ["a short title", uncontained(captured).replace(TITLE, "Oars")],
    ["a link that is not a job link", captured.replace(JOB_LINK, 'href="/promoted/1"')],
  ] as const;
  test.each(skipped)("a card skipped for %s keeps its salary to itself", async (_, next) => {
    expect(await pay(unpaid("aFirst") + next)).toEqual([["aFirst", ...UNPAID]]);
  });

  test("so does a card listed a second time", async () => {
    const repeated = uncontained(captured);
    expect(await pay(repeated + unpaid("aFirst") + repeated)).toEqual([
      [ID, ...BOUNDS],
      ["aFirst", ...UNPAID],
    ]);
  });

  test("several skipped cards in a row are all left out", async () => {
    const clicked = uncontained(captured).replace(JOB_LINK, `href="/job/${ID}?clk=1"`);
    expect(
      await pay(unpaid("aFirst") + unpaid("aShort", "Oars", 0) + clicked + card("aLast")),
    ).toEqual([
      ["aFirst", ...UNPAID],
      ["aLast", ...BOUNDS],
    ]);
  });

  test("a second link to the same job does not cut its card short", async () => {
    const linked = captured.replace("</h2>", `</h2><a ${JOB_LINK}>Logo</a>`);
    expect(linked).not.toBe(captured);
    // Another title, or the second row is a duplicate of the first and unscored.
    const next = card("aNext").replace(TITLE, "Lead Signal Fire Operator");
    expect(await pay(linked + next)).toEqual([
      [ID, ...BOUNDS],
      ["aNext", ...BOUNDS],
    ]);
  });

  const shown = [
    ["CAD $115,000 - $180,000 a year", null, null],
    ["$115,000 - $180,000 CAD a year", null, null],
    ["cad $115,000 - $180,000 a year", null, null],
    ["$115,000 - $180,000 cad a year", null, null],
    ["ca$60 - ca$75 an hour", null, null],
    ["eur 60 - $75 an hour", null, null],
    ["$60,50 - $75,50 cad an hour", null, null],
    ["$115,000 - $180,000 a year<!-- -->CAD", null, null],
    ["$115,000 - $180,000 plus bonus<!-- -->CAD", null, null],
    ...[
      "$5,000 - $10,000 signing bonus",
      "$5,000 - $10,000 (signing bonus)",
      "$5,000 - $10,000, signing bonus",
      "$5,000 - $10,000 - signing bonus",
      "$500 - $600 (per shift)",
      "$50 - $120 - per shift",
      "$50/hr - $100/year",
      "$50/day - $100/hour",
    ].map((text) => [text, text, "USD"] as const),
  ] as const;
  test.each(shown)("%s gives no bounds", async (text, raw, currency) => {
    const { rows } = await auditRun(
      board,
      answers(board, { listing: captured.replace(PAY, text) }),
      dbPath(),
    );
    expect(storedIdentity(rows)).toEqual(expectedRows(board));
    expect(rows.map((r) => [r.salary_min, r.salary_max, r.paid])).toEqual([UNPAID]);
    expect(rows.map((r) => [r.salary_raw, r.salary_currency])).toEqual([[raw, currency]]);
  });

  /** The one stored row of the captured card, after `edit`. */
  async function stored(edit: (html: string) => string) {
    const listing = edit(captured);
    expect(listing).not.toBe(captured);
    const { rows } = await auditRun(board, answers(board, { listing }), dbPath());
    expect(storedIdentity(rows)).toEqual(expectedRows(board));
    return rows[0];
  }
  const HOURLY = " [annualized from hourly]";
  // EUR cents at the shipped USD rate, 0.92, then the text that is stored.
  const forms = [
    ["$115K - $180K a year", 10_580_000, 16_560_000, "$115K - $180K a year"],
    ["$115K – $180K", 10_580_000, 16_560_000, "$115K – $180K"],
    ["$115 - $180K a year", 10_580_000, 16_560_000, "$115 - $180K a year"],
    ["$115K<!-- --> - <!-- -->$180K a year", 10_580_000, 16_560_000, "$115K - $180K a year"],
    ["Estimated: $109K - $138K a year", 10_028_000, 12_696_000, "Estimated: $109K - $138K a year"],
    ["$60.5 - $75 an hour", 11_577_280, 14_352_000, `$60.5 - $75 an hour${HOURLY}`],
    ["$40/hr - $55/hr", 7_654_400, 10_524_800, `$40/hr - $55/hr${HOURLY}`],
    ["$40 an hour to $55 an hour", 7_654_400, 10_524_800, `$40 an hour to $55 an hour${HOURLY}`],
    [
      "$115K - $180K plus signing bonus",
      10_580_000,
      16_560_000,
      "$115K - $180K plus signing bonus",
    ],
    ["$115K - $180K a year (DOE)", 10_580_000, 16_560_000, "$115K - $180K a year (DOE)"],
    ["$5K - $7K a month", null, null, "$5K - $7K a month"],
    ["$10K - $15K signing bonus", null, null, "$10K - $15K signing bonus"],
    ["CA$109K - CA$138K a year", null, null, null],
    ["€109K - €138K a year", null, null, null],
  ] as const;
  const places = [
    ["in the salary chip", (html: string) => html],
    ["in plain text", (html: string) => html.replace("salaryChip-0", "removed")],
  ] as const;
  const formed = places.flatMap(([place, move]) =>
    forms.map(([text, ...want]) => [text, place, move, want] as const),
  );
  test.each(formed)("%s %s", async (text, _, move, want) => {
    const row = await stored((html) => move(html.replace(PAY, () => text)));
    expect([row.salary_min, row.salary_max, row.salary_raw]).toEqual([...want]);
    expect(row.salary_currency).toBe(want[2] === null ? null : "USD");
  });

  test("the salary chip wins over a range elsewhere on the card", async () => {
    const row = await stored((html) => html.replace("</h2>", "</h2><p>$1,000 - $2,000 a year</p>"));
    expect([row.salary_min, row.salary_max, row.salary_raw]).toEqual([10_580_000, 16_560_000, PAY]);
  });

  test("a range in a benefit chip is not the salary", async () => {
    const row = await stored((html) =>
      html.replace(PAY, "Negotiable").replace("Paid holidays", () => "$5,000 - $10,000 a year"),
    );
    expect([row.salary_min, row.salary_max, row.salary_raw]).toEqual([null, null, null]);
    const chipless = await stored((html) =>
      html
        .replace("salaryChip-0", "removed")
        .replace(PAY, "Negotiable")
        .replace("Paid holidays", () => "$5,000 - $10,000 a year"),
    );
    expect(chipless.salary_raw).toBeNull();
  });

  // Without its rating, one chip and its comments, the card is short enough for its chips to sit in the head.
  const unrated = (html: string) =>
    html
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<span aria-label="4\.1 out[\s\S]*?<\/svg><\/span>/, "")
      .replace(/<span data-testid="requirementChip-1"[\s\S]*?<\/span>/, "");
  const chips = [
    ["Communication skills", "Contract negotiation"],
    ["Communication skills", "Temporary staffing"],
    ["Communication skills", "Part-time scheduling"],
    ["Health insurance", "Contract completion bonus"],
  ].flatMap(([from, to]) => [
    [to, "far down the card", (html: string) => html.replace(from, to)] as const,
    [to, "near its title", (html: string) => unrated(html).replace(from, to)] as const,
  ]);
  test.each(chips)("a chip reading %s, %s, does not change the job type", async (_, __, edit) => {
    expect((await stored(edit)).job_type).toBe("full_time");
  });

  test("the unrated card has its skills in the head", () => {
    const html = unrated(captured);
    expect(html.indexOf("Health insurance") - html.indexOf("<a ")).toBeLessThan(1500);
  });

  test.each([
    ["far down the card", (html: string) => html],
    ["near its title", unrated],
  ] as const)("a chip about remote work, %s, is not the location", async (_, shape) => {
    const row = await stored((html) =>
      shape(html)
        .replace('css-1t92pv">Remote<', 'css-1t92pv">Pylos<')
        .replace(/<span data-testid="remoteAttrChip-0"[\s\S]*?<\/span>/, "")
        .replace("Communication skills", "Remote sensing"),
    );
    expect(row.location).toBe("Remote");
  });

  test("text at the foot of a card does not change the job type", async () => {
    const row = await stored((html) => html.replace("Quick Apply", "Contract roles nearby"));
    expect(row.job_type).toBe("full_time");
  });

  test.each([
    ["Contract", "contract"],
    ["Temporary", "contract"],
    ["Part-time", "part_time"],
    ["Full-time", "full_time"],
  ])("a card that says %s beside its company is stored as %s", async (text, type) => {
    const row = await stored((html) => html.replace("</h2>", `</h2><span>${text}</span>`));
    expect(row.job_type).toBe(type);
  });
});

describe("robots.txt", () => {
  test.each(each)("%s: a refused listing is never requested", async (_, board) => {
    const { result, rows, run, requests } = await auditRun(
      board,
      answers(board, { robots: fixture("reporting/robots-refused.txt") }),
      dbPath(),
    );

    expect(requests.map((url) => new URL(url).pathname)).toEqual(["/robots.txt"]);
    expect(rows).toEqual([]);
    expect(result.status).toBe("not_run");
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.filter((error) => !error.includes("robots.txt disallows"))).toEqual([]);
    expect(run).toEqual({ status: "failed", jobs_found: 0 });
  });

  test("remotive: its captured robots.txt refuses all five requests", async () => {
    const board = HTTP_BOARDS.find((entry) => entry.source === "remotive")!;
    const { result, requests } = await auditRun(
      board,
      answers(board, { robots: fixture("boards/remotive/robots.txt") }),
      dbPath(),
    );

    expect(requests).toEqual(["https://remotive.com/robots.txt"]);
    expect(result.status).toBe("not_run");
    expect(result.errors).toHaveLength(5);
  });
});

describe("a job page that gives no description", () => {
  const detailed = each.filter(([, board]) => board.detail);
  const failures = [
    [
      "refused by robots.txt",
      { robots: "reporting/robots-detail-refused.txt" },
      "robots.txt disallows",
    ],
    [
      "malformed JSON-LD",
      { detail: "reporting/detail-malformed.html" },
      "no JobPosting description",
    ],
    [
      "no description field",
      { detail: "reporting/detail-no-description.html" },
      "no JobPosting description",
    ],
  ] as const;
  const cases = detailed.flatMap(([source, board]) =>
    failures.map(([name, replace, reason]) => [source, name, board, replace, reason] as const),
  );

  test.each(cases)(
    "%s: %s keeps the row and names the page",
    async (_, __, board, replace, reason) => {
      const bodies = Object.fromEntries(
        Object.entries(replace).map(([part, path]) => [part, fixture(path)]),
      );
      const { result, rows } = await auditRun(board, answers(board, bodies), dbPath());

      // A row whose listing carried a description has no page to fail.
      const bare = rows.filter((row) => row.description_text === null);
      expect(storedIdentity(rows)).toEqual(expectedRows(board));
      expect(bare.length).toBeGreaterThan(0);
      expect(result.status).toBe("ok");
      expect(result.jobs_enriched).toBe(0);
      expect(result.enrichment_failed).toBe(bare.length);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain(reason);
    },
  );
});

describe("a feed posting with no description (#6864)", () => {
  const nomads = HTTP_BOARDS.find((entry) => entry.source === "workingnomads")!;
  const full = JSON.parse(page(Object.values(nomads.listing)[0])) as Array<Record<string, unknown>>;
  const bare = JSON.stringify([{ ...full[0], description: "<p>&nbsp;</p>" }, full[1]]);

  test("is stored and counted, because the board has no page to follow", async () => {
    const { result, rows } = await auditRun(nomads, answers(nomads, { listing: bare }), dbPath());

    expect(storedIdentity(rows)).toEqual(expectedRows(nomads));
    expect(result.status).toBe("ok");
    expect(result.enrichment_failed).toBe(0);
    expect(result.errors).toEqual([
      "Working Nomads: 1 jobs stored without a description — the listing carried none and " +
        "the board has no detail page to follow",
    ]);
  });

  test("is not counted when an earlier run stored one", async () => {
    const path = dbPath();
    await auditRun(nomads, answers(nomads), path);
    const { result, rows } = await auditRun(nomads, answers(nomads, { listing: bare }), path);

    expect(undescribed(nomads, rows)).toEqual([]);
    expect(result.jobs_updated).toBe(2);
    expect(result.errors).toEqual([]);
  });

  test("is not reported by a dry run or with enrichment off", async () => {
    const answer = answers(nomads, { listing: bare });
    const dry = await auditRun(nomads, answer, dbPath(), { dryRun: true });
    const off = await auditRun(nomads, answer, dbPath(), { enrichment: { maxDetailPages: 0 } });

    expect(dry.result.jobs_found).toBe(2);
    expect(off.rows[0].description_text).toBeNull();
    expect([...dry.result.errors, ...off.result.errors]).toEqual([]);
  });
});

describe("a description that writes tags and entities as text (#1816)", () => {
  const board = (source: string) =>
    literalBoard(HTTP_BOARDS.find((entry) => entry.source === source)!);

  test.each(["remoteok", "remotive", "weworkremotely", "workingnomads"])(
    "%s: a feed's description is decoded once",
    async (source) => {
      const feed = board(source);
      const [url, path] = Object.entries(feed.listing)[0];
      const listing = page(path).replace(/<p>Lead the hull review.*?<\/p>/, () => LITERAL_HTML);
      expect(listing).toContain(LITERAL_HTML);
      const db = dbPath();
      const base = answers(feed);
      const { rows } = await auditRun(feed, (asked) => (asked === url ? listing : base(asked)), db);

      expect(literalRows(rows, db)[0]).toEqual(keptLiteral(feed.rows[0].source_id));
    },
  );

  // One HTML fragment, in each way XML can carry it.
  const numbered = (mark: (code: number) => string) =>
    LITERAL_HTML.replace(/[&<>]/g, (sign) => mark(sign.charCodeAt(0)));
  const half = LITERAL_HTML.indexOf(" on ");
  test.each([
    ["CDATA", `<![CDATA[${LITERAL_HTML}]]>`],
    ["named references", Bun.escapeHTML(LITERAL_HTML)],
    ["decimal references", numbered((code) => `&#${code};`)],
    ["hexadecimal references", numbered((code) => `&#x${code.toString(16)};`)],
    [
      "two CDATA sections",
      `<![CDATA[${LITERAL_HTML.slice(0, half)}]]><![CDATA[${LITERAL_HTML.slice(half)}]]>`,
    ],
    [
      "CDATA and references",
      `<![CDATA[${LITERAL_HTML.slice(0, half)}]]>${Bun.escapeHTML(LITERAL_HTML.slice(half))}`,
    ],
    ["markup with no escaping", LITERAL_HTML],
  ])("weworkremotely: a description sent as %s is stored the same", async (_, sent) => {
    const feed = board("weworkremotely");
    const [url, path] = Object.entries(feed.listing)[0];
    const listing = page(path).replace(/<!\[CDATA\[<p>Lead the hull review.*?\]\]>/, () => sent);
    expect(listing).toContain(`<description>${sent}</description>`);
    const db = dbPath();
    const base = answers(feed);
    const { rows, result } = await auditRun(
      feed,
      (asked) => (asked === url ? listing : base(asked)),
      db,
    );

    expect(literalRows(rows, db)[0]).toEqual(keptLiteral(feed.rows[0].source_id));
    expect(storedIdentity(rows)).toEqual(expectedRows(feed));
    expect(result.errors).toEqual([]);
  });

  test.each(["simplyhired", "jobgether"])(
    "%s: a job page's description is decoded once",
    async (source) => {
      const listed = board(source);
      const db = dbPath();
      const answer = answers(listed, { detail: jobPage(LITERAL_HTML) });
      const { rows } = await auditRun(listed, answer, db);

      expect(literalRows(rows, db)).toEqual(listed.rows.map((row) => keptLiteral(row.source_id)));
    },
  );

  test("simplyhired: a card's title and company are decoded once", async () => {
    const listed = board("simplyhired");
    const [row] = listed.rows;
    const listing = page(Object.values(listed.listing)[0])
      .replaceAll(row.title, "Rigger of &amp;lt;oars&amp;gt; &amp; sails")
      .replaceAll(row.company, "Row &amp;amp; Sail");
    expect(listing).not.toContain(row.title);
    const { rows } = await auditRun(listed, answers(listed, { listing }), dbPath());

    expect(rows.map(({ source_id, title, company }) => [source_id, title, company])).toEqual([
      [row.source_id, "Rigger of &lt;oars&gt; & sails", "Row &amp; Sail"],
    ]);
  });

  const remotely = board("remotelyde");
  const [featured, ...plain] = remotely.rows;
  /** The board with `teaser` as the markup of its one featured card. */
  const teased = (teaser: string, detail?: string) => {
    const [url, path] = Object.entries(remotely.listing)[0];
    const listing = page(path).replace(/Werden Sie Audio Transcriber[^<]*/, () => teaser);
    expect(listing).toContain(teaser);
    const base = answers(remotely, { detail });
    return (asked: string) => (asked === url ? listing : base(asked));
  };

  test.each([
    ["job pages answer", jobPage(LITERAL_HTML), undefined],
    ["job pages carry no description", fixture("reporting/detail-no-description.html"), undefined],
    ["enrichment is off", undefined, { maxDetailPages: 0 }],
  ] as const)("remotelyde: a card's teaser is kept when %s", async (name, detail, enrichment) => {
    const db = dbPath();
    const answer = teased(Bun.escapeHTML(LITERAL_TEXT), detail);
    const { rows, requests } = await auditRun(remotely, answer, db, { enrichment });

    const [teaser, ...others] = literalRows(rows, db);
    expect(teaser).toEqual(keptLiteral(featured.source_id));
    // A card that has a teaser is described, so its own page is never asked for.
    expect(requests).not.toContain(featured.url);
    expect(others).toEqual(
      name === "job pages answer"
        ? plain.map((row) => keptLiteral(row.source_id))
        : plain.map(({ source_id }) => ({ source_id, text: null, scored: false, found: false })),
    );
  });

  const wrong = "Keep the lamp lit on the pier.";
  test.each(["remoteok", "remotive", "weworkremotely", "workingnomads"])(
    "%s: a feed's stored description is replaced when it is listed again",
    async (source) => {
      const feed = board(source);
      const [url, path] = Object.entries(feed.listing)[0];
      const listed = (html: string) => {
        const base = answers(feed);
        const body = page(path).replace(/<p>Lead the hull review.*?<\/p>/, () => html);
        return (asked: string) => (asked === url ? body : base(asked));
      };
      const db = dbPath();
      const before = await auditRun(feed, listed(`<p>${wrong}</p>`), db);
      expect(before.rows[0].description_text).toBe(wrong);
      const { rows } = await auditRun(feed, listed(LITERAL_HTML), db);

      expect(literalRows(rows, db)[0]).toMatchObject({ text: LITERAL_TEXT, found: true });
    },
  );

  test.each(["simplyhired", "jobgether", "remotelyde"])(
    "%s: a description from a job page is kept when it is listed again",
    async (source) => {
      const listed = board(source);
      const db = dbPath();
      await auditRun(listed, answers(listed, { detail: jobPage(wrong) }), db);
      const { rows, requests } = await auditRun(
        listed,
        answers(listed, { detail: jobPage(LITERAL_HTML) }),
        db,
      );

      // The featured remotelyde card is described by its teaser.
      const paged = rows.filter((row) => row.source_id !== featured.source_id);
      expect(paged.length).toBeGreaterThan(0);
      expect(paged.map((row) => row.description_text)).toEqual(paged.map(() => wrong));
      expect(requests.filter((url) => listed.rows.some((row) => row.url === url))).toEqual([]);
    },
  );

  test("remotelyde: a teaser stored wrongly is corrected when it is listed again", async () => {
    const db = dbPath();
    await auditRun(remotely, teased("Use on C&amp;C, escape &lt;oar&gt; as text &amp; row"), db);
    const { rows } = await auditRun(remotely, teased(Bun.escapeHTML(LITERAL_TEXT)), db);

    expect(literalRows(rows, db)[0]).toMatchObject({ text: LITERAL_TEXT, found: true });
  });

  test.each([
    ["markup does not split a word", "Build <b>C</b><!-- -->++ ra<i>fts</i>", "Build C++ rafts"],
    ["a no-break space is a space", "Rafts&nbsp;for K&uuml;sten", "Rafts for K\u00fcsten"],
  ])("remotelyde: in a teaser, %s", async (_, teaser, text) => {
    const { rows } = await auditRun(remotely, teased(teaser), dbPath());

    expect(rows[0].description_text).toBe(text);
  });
});

describe("a description with HTML entities (#6911)", () => {
  test.each(HTTP_BOARDS.map((entry) => [entry.source, entry] as const))(
    "%s: it is stored, scored and found as a reader sees it",
    async (_, entry) => {
      const board = entityBoard(entry);
      const [url, path] = Object.entries(board.listing)[0];
      const captured = page(path);
      const listing = captured
        .replace(/<p>Lead the hull review.*?<\/p>/, () => ENTITY_HTML)
        .replace(/Werden Sie Audio Transcriber[^<]*/, () => ENTITY_HTML);
      expect(listing.includes(ENTITY_HTML)).toBe(!board.detail || board.source === "remotelyde");
      const base = answers(board, { detail: jobPage(ENTITY_HTML) });
      const db = dbPath();
      const { rows } = await auditRun(
        board,
        (asked) => (asked === url ? listing : base(asked)),
        db,
      );

      // A feed's second posting keeps its own description.
      const kept = board.detail ? board.rows : board.rows.slice(0, 1);
      expect(entityRows(rows, db).slice(0, kept.length)).toEqual(
        kept.map((row) => keptEntities(row.source_id)),
      );
    },
  );

  test("weworkremotely: escaped for XML, it is stored the same", async () => {
    const board = entityBoard(HTTP_BOARDS.find((entry) => entry.source === "weworkremotely")!);
    const [url, path] = Object.entries(board.listing)[0];
    const listing = page(path).replace(/<!\[CDATA\[<p>Lead the hull review.*?\]\]>/, () =>
      Bun.escapeHTML(ENTITY_HTML),
    );
    expect(listing).toContain("K&amp;uuml;ste");
    const base = answers(board);
    const db = dbPath();
    const { rows } = await auditRun(board, (asked) => (asked === url ? listing : base(asked)), db);

    expect(entityRows(rows, db)[0]).toEqual(keptEntities(board.rows[0].source_id));
  });

  test("a job page with only an entity space is no description", async () => {
    const board = HTTP_BOARDS.find((entry) => entry.source === "simplyhired")!;
    const { rows, result } = await auditRun(
      board,
      answers(board, { detail: jobPage("<p>&#160;&#xA0;</p>") }),
      dbPath(),
    );

    expect(rows.map((row) => row.description_text)).toEqual([null]);
    expect(result).toMatchObject({ jobs_enriched: 0, enrichment_failed: 1 });
  });

  test("simplyhired: a card's title and company are read the same way", async () => {
    const board = HTTP_BOARDS.find((entry) => entry.source === "simplyhired")!;
    const [row] = board.rows;
    const listing = page(Object.values(board.listing)[0])
      .replaceAll(row.title, "K&uuml;sten&shy;wache &#8211; Pylos")
      .replaceAll(row.company, "Odysseus&rsquo; Crew");
    const { rows } = await auditRun(board, answers(board, { listing }), dbPath());

    expect(rows.map(({ source_id, title, company }) => [source_id, title, company])).toEqual([
      [row.source_id, "K\u00fcstenwache \u2013 Pylos", "Odysseus\u2019 Crew"],
    ]);
  });
});

describe("weworkremotely: XML escaping in the other fields (#6912)", () => {
  const board = HTTP_BOARDS.find((entry) => entry.source === "weworkremotely")!;
  const [feedUrl] = Object.keys(board.listing);
  const TEXT = {
    title: "Row & Sail <Pylos>: R&D Rigger",
    link: "https://weworkremotely.com/remote-jobs/rigger?a=1&b=2",
    guid: "https://weworkremotely.com/remote-jobs/rigger?id=1&v=2",
    region: "Pylos & Ithaca",
    country: "Greece & Isles",
    category: "Rigging & Sails",
    skills: "R&D, Knots & Oars",
  };
  type Fields = Partial<Record<keyof typeof TEXT, string>>;
  const cdata = (text: string) => `<![CDATA[${text}]]>`;
  const numbered = (mark: (code: number) => string) => (text: string) =>
    text.replace(/[&<>]/g, (sign) => mark(sign.charCodeAt(0)));
  const fields = (write: (text: string) => string, of: Fields = TEXT): Fields =>
    Object.fromEntries(Object.entries(of).map(([name, text]) => [name, write(text)]));
  const feed = (...items: Fields[]) =>
    `<rss><channel>${items
      .map((item) => {
        const tags = Object.entries(item).map(([name, value]) => `<${name}>${value}</${name}>`);
        return `<item>${tags.join("")}<description>${cdata("<p>Mind the oars.</p>")}</description></item>`;
      })
      .join("")}</channel></rss>`;

  async function stored(xml: string, path = dbPath()) {
    const { result } = await auditRun(board, (url) => (url === feedUrl ? xml : undefined), path);
    const db = openDatabase(path);
    try {
      const rows = db
        .query(
          `SELECT id, source_id, title, company, url, source_url, location, category, tags,
                  fingerprint, title_normalized, is_duplicate FROM jobs ORDER BY id`,
        )
        .all() as Array<Record<string, string | number | null>>;
      const search = db.query(
        "SELECT rowid FROM jobs_fts WHERE jobs_fts MATCH 'title:(r AND d AND rigger) AND company:pylos NOT amp'",
      );
      return { result, rows, found: search.all().length };
    } finally {
      db.close();
    }
  }

  const read = {
    title: "R&D Rigger",
    company: "Row & Sail <Pylos>",
    url: TEXT.link,
    source_url: TEXT.guid,
    location: "Pylos & Ithaca, Greece & Isles",
    category: TEXT.category,
    tags: JSON.stringify(["r&d", "knots & oars"]),
    fingerprint: computeFingerprint("Row & Sail <Pylos>", "R&D Rigger"),
    title_normalized: "rdrigger",
  };

  test.each([
    ["CDATA", cdata],
    ["named references", Bun.escapeHTML],
    ["decimal references", numbered((code) => `&#${code};`)],
    ["hexadecimal references", numbered((code) => `&#x${code.toString(16)};`)],
    ["two CDATA sections", (text: string) => cdata(text.slice(0, 5)) + cdata(text.slice(5))],
    [
      "CDATA and references",
      (text: string) => cdata(text.slice(0, 5)) + Bun.escapeHTML(text.slice(5)),
    ],
  ])("%s: every field is stored as a reader sees it, under the id as written", async (_, write) => {
    const sent = fields(write);
    const { rows, result, found } = await stored(feed(sent));

    // `parseRssItems` is what gave the id before, so a stored job keeps it.
    const [{ guid }] = parseRssItems(feed(sent));
    expect(rows).toEqual([expect.objectContaining({ ...read, source_id: guid })]);
    expect(result).toMatchObject({ status: "ok", jobs_found: 1, jobs_new: 1, errors: [] });
    expect(found).toBe(1);
  });

  const { guid: _guid, ...unguided } = TEXT;
  const { link: _link, ...untitled } = unguided;
  const { guid, link, title } = fields(Bun.escapeHTML) as Record<string, string>;
  const [company, role] = title.split(": ");
  test.each([
    ["guid, escaped", fields(Bun.escapeHTML), guid],
    ["guid, in CDATA", fields(cdata), TEXT.guid],
    ["link, escaped", fields(Bun.escapeHTML, unguided), link],
    ["link, in CDATA", fields(cdata, unguided), TEXT.link],
    ["link after an empty guid", { ...fields(Bun.escapeHTML), guid: "" }, link],
    ["company and title, escaped", fields(Bun.escapeHTML, untitled), `${company}-${role}`],
    ["company and title, in CDATA", fields(cdata, untitled), "Row & Sail <Pylos>-R&D Rigger"],
  ])("a job stored before under its %s is updated, not added again", async (_, sent, id) => {
    const path = dbPath();
    const db = openDatabase(path);
    try {
      // The row as it was stored before: every field with the escaping it was sent with.
      ingestJobs(db, [
        {
          source: "weworkremotely",
          source_id: id,
          title: role,
          company,
          url: sent.link && link,
          source_url: sent.guid ? guid : sent.link && link,
          location: "Pylos &amp; Ithaca",
          category: "Rigging &amp; Sails",
          tags: ["r&amp;d"],
        },
      ]);
      db.run("UPDATE jobs SET review_status = 'shortlisted', reviewed_at = '2026-07-11'");
    } finally {
      db.close();
    }
    const { rows, result } = await stored(feed(sent), path);

    expect(result).toMatchObject({ jobs_new: 0, jobs_updated: 1 });
    const { title, company: employer, location, fingerprint } = read;
    expect(rows).toEqual([
      expect.objectContaining({
        id: 1,
        source_id: id,
        title,
        company: employer,
        location,
        fingerprint,
      }),
    ]);
    // Ingestion never changes these two on a stored row.
    expect(rows[0]).toMatchObject({ category: "Rigging &amp; Sails", tags: '["r&amp;d"]' });
    expect(String(rows[0].url ?? "") + String(rows[0].source_url ?? "")).not.toContain("a=1&amp;");
  });

  test("the same job on another board is recognised as a duplicate", async () => {
    const path = dbPath();
    const db = openDatabase(path);
    try {
      ingestJobs(db, [
        { source: "remotive", source_id: "7", title: read.title, company: read.company },
      ]);
    } finally {
      db.close();
    }
    const { rows } = await stored(feed(fields(Bun.escapeHTML)), path);

    expect(rows.map((row) => row.fingerprint)).toEqual([read.fingerprint, read.fingerprint]);
    expect(rows.map((row) => row.is_duplicate).sort()).toEqual([0, 1]);
  });

  test("text that is escaped twice is decoded once", async () => {
    const { rows } = await stored(feed(fields((text) => Bun.escapeHTML(Bun.escapeHTML(text)))));

    expect(rows[0]).toMatchObject({
      title: "R&amp;D Rigger",
      company: "Row &amp; Sail &lt;Pylos&gt;",
      url: Bun.escapeHTML(TEXT.link),
    });
  });

  test("a malformed item keeps its text and does not shift the ones after it", async () => {
    const { rows, result } = await stored(
      feed(
        { title: "Row & Sail: Oar <maker &amp; mender", guid: "a&amp;1" },
        { title: "No company &amp; no job", guid: "a&amp;2" },
        { title: "Ithaca &amp; Co: <![CDATA[Cook", guid: "a&amp;3" },
        { title: "Pylos &amp; Sons: Cook &oar; &#0;", guid: "a&amp;4" },
      ),
    );

    expect(rows.map((row) => [row.source_id, row.company, row.title, row.source_url])).toEqual([
      ["a&amp;1", "Row & Sail", "Oar <maker &amp; mender", "a&1"],
      ["a&amp;3", "Ithaca &amp; Co", "<![CDATA[Cook", "a&3"],
      ["a&amp;4", "Pylos & Sons", "Cook &oar; &#0;", "a&4"],
    ]);
    expect(result.errors).toEqual([expect.stringContaining("1 posting(s) carried no company")]);
  });
});

test("an empty selection is a clean no-op that leaves stored jobs alone", async () => {
  const path = dbPath();
  const [, board] = each[0];
  const before = await auditRun(board, answers(board), path);
  expect(before.rows).toHaveLength(2);

  const report = await runScrape({ dbPath: path, sources: [] });

  expect(report).toEqual({
    sources: [],
    dedup: { checked: 0, duplicates_found: 0 },
    scored: 0,
    total_new: 0,
    total_errors: [],
  });
});
