/**
 * Every registered board through the real runner (#1713): the HTTP half, and
 * the inventory that keeps a board from falling out of the audit. The three
 * browser boards are in `board-audit-browser.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { tempDirs } from "../../../tests/helpers/temp";
import { getAdapterOptions } from "../src/boards";
import { ADAPTERS, runScrape } from "../src/scrape";
import { ALL_SOURCES, RETIRED_SOURCES, SOURCES } from "../src/types";
import {
  BROWSER_BOARDS,
  HTTP_BOARDS,
  answers,
  auditRun,
  expectedRows,
  fixture,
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
