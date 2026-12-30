import { BaseAdapter, UNKNOWN_COMPANY } from "./base.js";
import { salaryFields } from "../salary.js";
import type { RawJob } from "../types.js";
import { stripHtml, type AdapterRunOptions } from "@schlessera/brain-scrape";

// SimplyHired uses Chakra UI with consistent class patterns
const BASE_URL = "https://www.simplyhired.com/search";

// Neutral default search terms — override via the module `queries` config to
// target the roles you actually care about.
const DEFAULT_QUERIES = ["software engineer", "backend engineer", "platform engineer"];

/** The most markup one card may span. The captured card is about 2,700 characters. */
const CARD_MAX_CHARS = 4000;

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

    // Collect all job links with their titles
    const jobLinks: Array<{ id: string; href: string; title: string; at: number }> = [];

    while ((match = linkRegex.exec(html)) !== null) {
      const [, href, id, titleHtml] = match;
      const title = stripHtml(titleHtml).trim();

      // Skip navigation/filter links, only want actual job titles
      if (!id || seen.has(id) || title.length < 5 || href.includes("clk")) continue;
      seen.add(id);

      jobLinks.push({ id, href, title, at: match.index });
    }

    for (const [index, { id, href, title, at }] of jobLinks.entries()) {
      // One card: from its title link to the next card's. The salary sits past
      // the first 1,500 characters (#2494), and reading into the next card
      // would store that card's fields on this one.
      const next = jobLinks[index + 1]?.at ?? html.length;
      const context = html.slice(at, Math.min(next, at + CARD_MAX_CHARS));

      // Extract company name (typically follows the title link)
      const companyMatch =
        context.match(/class="[^"]*company[^"]*"[^>]*>([\s\S]*?)<\//) ||
        context.match(/<span[^>]*data-testid="[^"]*company[^"]*"[^>]*>([\s\S]*?)<\//) ||
        context.match(/class="[^"]*employer[^"]*"[^>]*>([\s\S]*?)<\//);
      const company = (companyMatch && stripHtml(companyMatch[1]).trim()) || UNKNOWN_COMPANY;

      // Extract location
      const locationMatch =
        context.match(/class="[^"]*location[^"]*"[^>]*>([\s\S]*?)<\//) ||
        context.match(/Remote[^<]*/i);
      const location = locationMatch ? stripHtml(locationMatch[0]) : "Remote";

      // Extract salary
      const salaryMatch = context.match(
        /\$[\d,]+(?:\.\d{2})?\s*(?:-|to|–)\s*\$[\d,]+(?:\.\d{2})?(?:\s*(?:(?:an?|per)\s+(?:hour|day|week|month|year)|annually|hourly|\/\s*(?:hr|hour|yr|year)))?/i,
      );
      const salaryRaw = salaryMatch?.[0].trim();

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
        ...(salaryRaw ? salaryFields(salaryRaw) : {}),
        salary_currency: salaryRaw ? "USD" : undefined,
      });
    }

    return jobs;
  }
}
