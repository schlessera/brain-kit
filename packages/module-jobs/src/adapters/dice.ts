/**
 * Dice — query-driven job search.
 *
 * Browser-only and query-driven: the search results are client-rendered, so
 * the HTTP adapter this replaces saw an empty shell. The default queries are
 * generic on purpose — a published package must not ship one person's job
 * search. Real queries come from the module's `queries` config.
 */
import { BrowserAdapter, type BrowserJobRecord } from "./browser-base.js";
import type { AdapterRunOptions } from "@schlessera/brain-scrape";

const DEFAULT_QUERIES = ["software engineer", "backend engineer", "platform engineer"];

export class DiceAdapter extends BrowserAdapter {
  readonly source = "dice" as const;
  readonly name = "Dice";
  readonly tier = 2 as const;
  /** Its job pages, which detail-page enrichment may follow (#36). */
  override readonly detailHosts = ["dice.com"];
  protected readonly readySelector = 'a[aria-label*="View Details for"]';

  constructor(private readonly configuredQueries?: string[]) {
    super();
  }

  protected urls(opts: AdapterRunOptions): string[] {
    const queries = opts.queries?.length
      ? opts.queries
      : this.configuredQueries?.length
        ? this.configuredQueries
        : DEFAULT_QUERIES;
    return queries.map(
      (query) => `https://www.dice.com/jobs?q=${encodeURIComponent(query)}&filters.isRemote=true`,
    );
  }

  /**
   * Runs INSIDE the page. Dice puts the title in an aria-label, the company
   * behind a `/company-profile/` link, and the salary in `#salary-label`
   * (#2494). The employment type is unlabelled sibling text, so it is recovered
   * by scanning the card's lines AFTER the title line, as is the salary of a
   * card whose label has no amount. The company is not: the first
   * unrecognised line of a card that names none is its location (#6863).
   *
   * The card link is RELATIVE, unlike every other board's, and is resolved
   * here rather than stored raw (#129).
   */
  protected extract(): BrowserJobRecord[] {
    const jobs: BrowserJobRecord[] = [];

    for (const link of document.querySelectorAll('a[aria-label*="View Details for"]')) {
      const label = link.getAttribute("aria-label") || "";
      const titleMatch = label.match(/View Details for (.+?)\s*\([a-f0-9]+\)$/);
      const title = titleMatch ? titleMatch[1] : "";
      const path = link.getAttribute("href") || "";
      if (!title || !path.includes("/job-detail/")) continue;

      const card =
        (link.closest('[data-testid="job-card"]') as HTMLElement | null) ||
        (link.parentElement?.parentElement as HTMLElement | null | undefined);
      const lines = (card?.innerText || "")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);

      // The logo link that shares this selector has no text, so the first
      // non-empty one wins.
      let company = "";
      for (const named of card?.querySelectorAll(
        '[data-testid="job-card-company-name"], a[href^="/company-profile/"]',
      ) || []) {
        const text = (named as HTMLElement).textContent?.trim() || "";
        if (text) {
          company = text;
          break;
        }
      }

      // Only dollar pay is taken. `salaryFields` leaves out the dollars of
      // another country. A label with an amount in it is the card's pay either
      // way, so the lines are not searched for another reading of it.
      const labelled = card?.querySelector("#salary-label")?.textContent?.trim() || "";
      const priced = /\d\d/.test(labelled);
      let salary = priced && /\$|\bUSD/.test(labelled) ? labelled : "";
      let empType = "";
      let foundTitle = false;
      for (const line of lines) {
        if (line.includes(title)) {
          foundTitle = true;
          continue;
        }
        if (!foundTitle) continue;
        if (!priced && !salary && line.match(/\$[\d,]+/)) {
          salary = line;
          continue;
        }
        if (!empType && line.match(/^(Full time|Contract|Part time|Third Party)$/i)) {
          empType = line;
        }
      }

      jobs.push({
        title,
        company,
        // The path, not the resolved URL: it is what `source_id` falls back
        // to, and every Dice row already stored is keyed by it.
        id: path,
        href: path.startsWith("http") ? path : `https://www.dice.com${path}`,
        location: "Remote",
        salary,
        empType,
        remote_type: "fully_remote",
      });
    }
    return jobs;
  }
}
