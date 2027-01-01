/**
 * The three browser boards through the real runner and real Chrome (#1713).
 *
 * Chrome loads each listing from a loopback origin, because the board's own
 * address cannot be reached offline. So the adapter's `urls()` are replaced
 * here, and everything after them is real: the robots check, the page load,
 * the extractor in a page with layout, enrichment, ingestion and scoring.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser } from "puppeteer-core";

import { launchTestPuppeteer } from "../../../tests/helpers/browser-launch";
import { CHROME_PATHS } from "../../../tests/helpers/chrome-path";
import { tempDirs } from "../../../tests/helpers/temp";
import { ADAPTERS } from "../src/scrape";
import {
  BROWSER_BOARDS,
  ENTITY_HTML,
  LITERAL_HTML,
  LITERAL_TEXT,
  UNKNOWN_PAY,
  type BoardAudit,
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
const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH ?? CHROME_PATHS.find(existsSync);
if (!executablePath && process.env.BRAIN_REQUIRE_CHROME === "1")
  throw new Error("The browser board audit requires real Chrome");
if (!executablePath) console.warn("Skipping the browser board audit: no Chrome installed");

/** The salary label of the captured Dice card. */
const DICE_PAY = "USD 80,000.00 - 190,000.00 per year";

const each = BROWSER_BOARDS.map((board) => [board.source, board] as const);

describe.skipIf(!executablePath)("browser boards (real runner and Chrome)", () => {
  let chrome: Browser;
  beforeAll(async () => {
    chrome = await launchTestPuppeteer(puppeteer, {
      executablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
  });
  afterAll(() => chrome?.close());

  async function run(
    board: BoardAudit,
    replace: { listing?: string; robots?: string; detail?: string } = {},
    listingRobots = "reporting/robots-allowed.txt",
    db = join(tempDir("board-audit-browser-"), "jobs.db"),
  ) {
    const [path, body] = Object.entries(board.listing)[0];
    const hits: string[] = [];
    const origin = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const { pathname } = new URL(req.url);
        hits.push(pathname);
        if (pathname === "/robots.txt") return new Response(fixture(listingRobots));
        if (pathname !== path) return new Response("", { status: 404 });
        return new Response(replace.listing ?? page(body), {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });
    const prototype = Object.getPrototypeOf(ADAPTERS[board.source]()) as { urls(): string[] };
    const urls = spyOn(prototype, "urls").mockReturnValue([`${origin.url.origin}${path}`]);
    const saved = process.env.SCRAPE_CHROME_URL;
    process.env.SCRAPE_CHROME_URL = `http://127.0.0.1:${new URL(chrome.wsEndpoint()).port}`;
    try {
      const audited = await auditRun(board, answers(board, replace), db);
      return { ...audited, db, listed: hits.filter((hit) => hit === path) };
    } finally {
      if (saved === undefined) delete process.env.SCRAPE_CHROME_URL;
      else process.env.SCRAPE_CHROME_URL = saved;
      urls.mockRestore();
      await origin.stop(true);
    }
  }

  test.each(each)("%s: every posting is stored, named, described and scored", async (_, board) => {
    const audited = await run(board);
    const { result, rows } = audited;

    expect(storedIdentity(rows)).toEqual(expectedRows(board));
    expect(undescribed(board, rows)).toEqual([]);
    expect(rows.filter((row) => !row.source_url.startsWith("https://"))).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.status).toBe("ok");
    expect(result.jobs_found).toBe(rows.length);
    expect(audited.run).toEqual({ status: "completed", jobs_found: rows.length });
  });

  // Annual EUR cents at the shipped USD rate, 0.92.
  const paid = [
    ["builtin", 17_204_000, 25_576_000],
    ["nodesk", 3_680_000, 5_060_000],
    ["dice", 7_360_000, 17_480_000],
  ] as const;
  test.each(paid)(
    "%s: the salary on the card is stored as a range (#2494)",
    async (source, min, max) => {
      const { rows } = await run(BROWSER_BOARDS.find((board) => board.source === source)!);
      expect(rows.map((row) => [row.salary_min, row.salary_max])).toEqual([[min, max]]);
    },
  );

  const unpaid = [null, null, UNKNOWN_PAY];
  const written = { builtin: "187K-278K Annually", nodesk: "$40K – $55K", dice: DICE_PAY };
  // Bounds in EUR cents, then the score, the text and the currency label.
  const repriced = [
    ["dice", "CAD $100,000.00 - $120,000.00 per year", [...unpaid, null, null]],
    ["dice", "CA$100,000 - CA$120,000", [...unpaid, null, null]],
    ["dice", "$100,000 - $120,000 CAD", [...unpaid, null, null]],
    ["dice", "EUR 100,000 - 120,000", [...unpaid, null, null]],
    ["builtin", "187K-278K CAD Annually", [...unpaid, null, null]],
    ["builtin", "75 - 90 eur per hour", [...unpaid, null, null]],
    ["dice", "$75 - $90 cad per hour", [...unpaid, null, null]],
    ["nodesk", "$75 - $90 aud per hour", [...unpaid, null, null]],
    ["nodesk", "$40K – $55K AUD", [...unpaid, null, null]],
    ["dice", "$150,000 plus 10-15% bonus", [...unpaid, "$150,000 plus 10-15% bonus", "USD"]],
    ["dice", "$50/hr, 6-12 months", [...unpaid, "$50/hr, 6-12 months", "USD"]],
    ...(["dice", "builtin", "nodesk"] as const).flatMap((source) =>
      ["$5,000 - $10,000 (signing bonus)", "$50 - $120 - per shift", "$50/hr - $100/year"].map(
        (text) => [source, text, [...unpaid, text, "USD"]] as const,
      ),
    ),
    ["dice", "$115K - $180K a year", [10_580_000, 16_560_000, 10, "$115K - $180K a year", "USD"]],
    ...(["dice", "builtin", "nodesk"] as const).map(
      (source) =>
        [
          source,
          "$40/hr - $55/hr",
          [7_654_400, 10_524_800, 10, "$40/hr - $55/hr [annualized from hourly]", "USD"],
        ] as const,
    ),
    [
      "dice",
      "US$100,000 - US$120,000",
      [9_200_000, 11_040_000, 10, "US$100,000 - US$120,000", "USD"],
    ],
  ] as const;
  test.each(repriced)("%s: pay shown as %s (#2494)", async (source, shown, stored) => {
    const board = BROWSER_BOARDS.find((entry) => entry.source === source)!;
    const captured = page(Object.values(board.listing)[0]);
    const listing = captured.replaceAll(written[source], () => shown);
    expect(listing).not.toBe(captured);
    const { rows, result } = await run(board, { listing });

    expect(storedIdentity(rows)).toEqual(expectedRows(board));
    expect(result.errors).toEqual([]);
    expect(
      rows.map((r) => [r.salary_min, r.salary_max, r.paid, r.salary_raw, r.salary_currency]),
    ).toEqual([[...stored]]);
  });

  test.each(["dice", "builtin", "nodesk"] as const)(
    "%s: padded pay is read, and stored as it was shown (#6876)",
    async (source) => {
      const board = BROWSER_BOARDS.find((entry) => entry.source === source)!;
      const shown = `$40/hr${" ".repeat(40)}-\u00a0\u00a0\u00a0\u00a0$55/hr`;
      const captured = page(Object.values(board.listing)[0]);
      const { rows } = await run(board, {
        listing: captured.replaceAll(written[source], () => shown),
      });

      expect(rows.map((r) => [r.salary_min, r.salary_max, r.salary_raw])).toEqual([
        [7_654_400, 10_524_800, `${shown} [annualized from hourly]`],
      ]);
    },
  );

  // The page's text has no space between two inline elements.
  const joined = (["dice", "builtin", "nodesk"] as const).flatMap((source) =>
    [
      "$100,000 - $120,000 plus bonus<span>CAD</span>",
      "$75 - $90/hr<b>EUR</b>",
      "<span>$100,000 - $120,000 a year</span><span>AUD</span>",
    ].map((markup) => [source, markup] as const),
  );
  test.each(joined)(
    "%s: a currency in its own element is seen: %s (#6876)",
    async (source, markup) => {
      const board = BROWSER_BOARDS.find((entry) => entry.source === source)!;
      const captured = page(Object.values(board.listing)[0]);
      const listing = captured.replaceAll(written[source], () => markup);
      expect(listing).not.toBe(captured);
      const { rows } = await run(board, { listing });

      expect(storedIdentity(rows)).toEqual(expectedRows(board));
      expect(
        rows.map((r) => [r.salary_min, r.salary_max, r.paid, r.salary_raw, r.salary_currency]),
      ).toEqual([[...unpaid, null, null]]);
    },
  );

  test("dice: a label with no amount leaves the salary to the card's lines (#2494)", async () => {
    const board = BROWSER_BOARDS.find((entry) => entry.source === "dice")!;
    const listing = fixture("boards/dice/rendered-card.html").replace(
      `${DICE_PAY}</p>`,
      "Depends on Experience</p><p>$100,000 - $120,000</p>",
    );
    const { rows } = await run(board, { listing });

    expect(rows.map((row) => [row.salary_raw, row.salary_min, row.salary_max])).toEqual([
      ["$100,000 - $120,000", 9_200_000, 11_040_000],
    ]);
  });

  test.each(each)("%s: cards it cannot read are a named failure", async (_, board) => {
    const audited = await run(board, { listing: fixture(board.unreadable) });

    expect(audited.listed).toHaveLength(1);
    expect(audited.rows).toEqual([]);
    expect(audited.result.status).toBe(board.unreadableStatus);
    expect(audited.result.errors).toHaveLength(1);
    expect(audited.result.errors[0]).toContain("parsed 0 jobs");
    expect(audited.run).toEqual({ status: "failed", jobs_found: 0 });
  });

  // The company element goes, and what is left of the card stays as captured.
  const nameless = {
    builtin: (html: string) => html.replace('data-id="company-title"', 'data-id="removed"'),
    nodesk: (html: string) => html.replace(/<h3[^>]*>[^<]*CO2Lift[^<]*<\/h3>/, ""),
    dice: (html: string) =>
      html.replaceAll("FishEye Software", "").replaceAll("/company-profile/", "/removed/"),
  } as Record<string, (html: string) => string>;
  test.each(each)(
    "%s: a card with no company is stored as Unknown and counted",
    async (_, board) => {
      const captured = page(Object.values(board.listing)[0]);
      const listing = nameless[board.source](captured);
      expect(listing).not.toBe(captured);
      const { result, rows } = await run(board, { listing });

      expect(rows.map((row) => row.company)).toEqual(["Unknown"]);
      expect(result.status).toBe("ok");
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain("1 card(s) carried no company");
    },
  );

  test("builtin: a card its ItemList does not describe is stored and counted (#6864)", async () => {
    const board = BROWSER_BOARDS.find((entry) => entry.source === "builtin")!;
    const [card] = Object.values(board.listing)[0].split("+");
    const { result, rows } = await run(board, { listing: fixture(card) });

    expect(storedIdentity(rows)).toEqual(expectedRows(board));
    expect(rows.map((row) => row.description_text)).toEqual([null]);
    expect(result.status).toBe("ok");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("BuiltIn: 1 jobs stored without a description");
  });

  test.each(each)(
    "%s: tags and entities written as text are decoded once (#1816)",
    async (_, b) => {
      const board = literalBoard(b);
      // BuiltIn describes its cards in the listing, the others on the job page.
      const captured = page(Object.values(board.listing)[0]);
      const listing = board.detail
        ? captured
        : captured.replace(/(?<="description": ")Architect and operate[^"]*/, () => LITERAL_HTML);
      expect(listing.includes(LITERAL_HTML)).toBe(!board.detail);
      const { rows, db } = await run(board, { listing, detail: jobPage(LITERAL_HTML) });

      expect(literalRows(rows, db)).toEqual(board.rows.map((row) => keptLiteral(row.source_id)));
    },
  );

  test.each(each)("%s: HTML entities are stored as a reader sees them (#6911)", async (_, b) => {
    const board = entityBoard(b);
    const captured = page(Object.values(board.listing)[0]);
    const listing = board.detail
      ? captured
      : captured.replace(/(?<="description": ")Architect and operate[^"]*/, () => ENTITY_HTML);
    expect(listing.includes(ENTITY_HTML)).toBe(!board.detail);
    const { rows, db } = await run(board, { listing, detail: jobPage(ENTITY_HTML) });

    expect(entityRows(rows, db)).toEqual(board.rows.map((row) => keptEntities(row.source_id)));
  });

  test.each(each)("%s: a stored description when the job is listed again (#1816)", async (_, b) => {
    const board = literalBoard(b);
    const captured = page(Object.values(board.listing)[0]);
    const described = (html: string) => ({
      listing: board.detail
        ? captured
        : captured.replace(/(?<="description": ")Architect and operate[^"]*/, () => html),
      detail: jobPage(html),
    });
    const { db } = await run(board, described("Keep the lamp lit."));
    const { rows } = await run(board, described(LITERAL_HTML), undefined, db);

    // Only a listing that carries the description can correct it.
    expect(rows.map((row) => row.description_text)).toEqual(
      board.rows.map(() => (board.detail ? "Keep the lamp lit." : LITERAL_TEXT)),
    );
  });

  test.each(each)("%s: a refused listing is never opened", async (_, board) => {
    const audited = await run(board, {}, "reporting/robots-refused.txt");

    expect(audited.listed).toEqual([]);
    expect(audited.rows).toEqual([]);
    expect(audited.result.status).toBe("not_run");
    expect(audited.result.errors).toHaveLength(1);
    expect(audited.result.errors[0]).toContain("robots.txt disallows");
    expect(audited.run).toEqual({ status: "failed", jobs_found: 0 });
  });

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
    "%s: a job page with %s keeps the row",
    async (_, __, board, replace, reason) => {
      const bodies = Object.fromEntries(
        Object.entries(replace).map(([part, path]) => [part, fixture(path)]),
      );
      const { result, rows } = await run(board, bodies);

      expect(storedIdentity(rows)).toEqual(expectedRows(board));
      expect(rows.map((row) => row.description_text)).toEqual(rows.map(() => null));
      expect(result.enrichment_failed).toBe(rows.length);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain(reason);
    },
  );
});
