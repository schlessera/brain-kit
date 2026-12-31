import { BaseAdapter, UNKNOWN_COMPANY } from "./base.js";
import { htmlToText } from "../html-text.js";
import { salaryFields } from "../salary.js";
import type { RawJob } from "../types.js";
import type { AdapterRunOptions } from "@schlessera/brain-scrape";

// SimplyHired uses Chakra UI with consistent class patterns
const BASE_URL = "https://www.simplyhired.com/search";

// Neutral default search terms — override via the module `queries` config to
// target the roles you actually care about.
const DEFAULT_QUERIES = ["software engineer", "backend engineer", "platform engineer"];

/** The most markup one card may span. The captured card is about 2,700 characters. */
const CARD_MAX_CHARS = 4000;
/** How much of it holds the title, company, place and job type. */
const CARD_HEAD_CHARS = 1500;

/** A card's markup without its skill and benefit chips, or the comments React leaves inside text. */
function withoutSkills(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(
      /<span[^>]*data-testid="(?:requirement|benefit)Chip-[^"]*"[^>]*>[\s\S]*?(?:<\/span>|$)/gi,
      "",
    );
}

/**
 * An amount, a separator and a second amount, in any form `parseSalaryRange`
 * may read. Each optional part takes the space after it, so a gap can be read
 * one way only and a padded card costs no more than another.
 */
const AMOUNTS_RE =
  />([^<>]*\$\s*\d[\d,.]*\s*(?:k\s*)?(?:(?:\/|per\b|an?\b)\s*[a-z]+\s*)?(?:[-–—]|to\b)\s*(?:[a-z]{1,3}\s*)?(?:\$\s*)?\d[^<>]*)</i;

/**
 * The text a card shows as its pay: the salary chip, or without one the first
 * text with a range in it. The whole text is taken, because the words beside
 * the figures say what they are and in which currency.
 */
function salaryText(card: string): string | undefined {
  const shown =
    card.match(/data-testid="salaryChip-[^"]*"[^>]*>([\s\S]*?)<\/span>/i) ?? card.match(AMOUNTS_RE);
  return shown ? htmlToText(shown[1]) : undefined;
}

export class SimplyHiredAdapter extends BaseAdapter {
  readonly source = "simplyhired" as const;
  readonly name = "SimplyHired";
  readonly tier = 2 as const;
  /** Its job pages, which detail-page enrichment may follow (#36). */
  override readonly detailHosts = ["simplyhired.com"];
  /** Its job pages get the same spacing as its search pages (#36). */
  override readonly detailFetchOptions = { delayMs: 3000 };

  private readonly queries: string[];

  constructor(queries?: string[]) {
    super();
    this.queries = queries && queries.length > 0 ? queries : DEFAULT_QUERIES;
  }

  protected async scrapePages(opts: AdapterRunOptions) {
    const pages = this.ledger();
    const allJobs: RawJob[] = [];
    const seenIds = new Set<string>();

    for (const query of opts.queries?.length ? opts.queries : this.queries) {
      const url = `${BASE_URL}?q=${encodeURIComponent(query)}&l=remote&pn=1`;
      try {
        this.ctx.log(`[simplyhired] Searching: ${query}...`);

        const page = await this.http.getPage(
          url,
          this.fetchOptions(opts, {
            delayMs: 3000,
          }),
        );

        const jobs = this.parseListings(page.body);
        // No `declaredEmpty`: nothing in the captured markup identifies a
        // search that genuinely returned nothing, and a marker nobody has
        // captured is a guess. Until one is, a served page this parser reads
        // no jobs off is reported as drift — the 403s this board intermittently
        // answers with already throw, so they are not what this would catch.
        pages.read(url, jobs.length, { from: page.url });

        const fresh = jobs.filter((job) => !seenIds.has(job.source_id));
        for (const job of fresh) seenIds.add(job.source_id);
        pages.namelessCards(url, fresh);
        allJobs.push(...fresh);

        this.ctx.log(`[simplyhired] ${query}: ${jobs.length} jobs`);
      } catch (err) {
        pages.unreachable(url, err);
      }
    }

    this.ctx.log(`[simplyhired] Total: ${allJobs.length} unique jobs`);
    return this.makeResult(allJobs, pages);
  }

  private parseListings(html: string): RawJob[] {
    const jobs: RawJob[] = [];

    // Scan for job links and surrounding content
    const linkRegex = /<a[^>]*href="(\/job\/([^"?]+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
    let match: RegExpExecArray | null;
    const seen = new Set<string>();

    // Where each card starts, its link read or not. A card's container is
    // found too, because a card can link somewhere else than `/job/`.
    const starts: Array<{ id?: string; at: number }> = [
      ...html.matchAll(/<[^>]*data-testid="searchSerpJob"/gi),
    ].map((container) => ({ at: container.index }));

    // Collect all job links with their titles
    const jobLinks: Array<{ id: string; href: string; title: string; at: number }> = [];

    while ((match = linkRegex.exec(html)) !== null) {
      const [, href, id, titleHtml] = match;
      const title = htmlToText(titleHtml).trim();

      if (id) starts.push({ id, at: match.index });
      // Skip navigation/filter links, only want actual job titles
      if (!id || seen.has(id) || title.length < 5 || href.includes("clk")) continue;
      seen.add(id);

      jobLinks.push({ id, href, title, at: match.index });
    }

    for (const { id, href, title, at } of jobLinks) {
      // One card: from its title link to where any other card
      // starts, including one whose link was skipped above. The salary sits past
      // the first 1,500 characters (#2494), and reading into the next card
      // would store that card's fields on this one.
      const end = Math.min(
        at + CARD_MAX_CHARS,
        ...starts.filter((start) => start.at > at && start.id !== id).map((start) => start.at),
      );
      const card = withoutSkills(html.slice(at, end));
      // The salary is the only field read from the whole card. The rest keep to
      // its head: further down are skills and benefits, whose words are not the
      // job's type or place.
      const context = withoutSkills(html.slice(at, Math.min(end, at + CARD_HEAD_CHARS)));

      // Extract company name (typically follows the title link)
      const companyMatch =
        context.match(/class="[^"]*company[^"]*"[^>]*>([\s\S]*?)<\//) ||
        context.match(/<span[^>]*data-testid="[^"]*company[^"]*"[^>]*>([\s\S]*?)<\//) ||
        context.match(/class="[^"]*employer[^"]*"[^>]*>([\s\S]*?)<\//);
      const company = (companyMatch && htmlToText(companyMatch[1]).trim()) || UNKNOWN_COMPANY;

      // Extract location
      const locationMatch =
        context.match(/class="[^"]*location[^"]*"[^>]*>([\s\S]*?)<\//) ||
        context.match(/Remote[^<]*/i);
      const location = locationMatch ? htmlToText(locationMatch[0]) : "Remote";

      const pay = salaryText(card);
      // Only dollar pay is taken. `salaryFields` leaves out other dollars.
      const salaryRaw = pay && /\$|\bUSD/.test(pay) ? pay : undefined;

      // Extract job type
      const typeMatch = context.match(/(?:Full-time|Part-time|Contract|Temporary|Internship)/i);
      let jobType: RawJob["job_type"] = "full_time";
      if (typeMatch) {
        const t = typeMatch[0].toLowerCase();
        if (t.includes("contract") || t.includes("temporary")) jobType = "contract";
        else if (t.includes("part")) jobType = "part_time";
      }

      jobs.push({
        source: "simplyhired",
        source_id: id,
        title,
        company,
        url: `https://www.simplyhired.com${href}`,
        source_url: `https://www.simplyhired.com${href}`,
        location,
        remote_type: "fully_remote",
        job_type: jobType,
        ...salaryFields(salaryRaw),
      });
    }

    return jobs;
  }
}
