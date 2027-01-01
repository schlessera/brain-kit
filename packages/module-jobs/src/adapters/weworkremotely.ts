import { BaseAdapter, newestPublished } from "./base.js";
import type { RawJob } from "../types.js";
import {
  parseRssItems,
  parseRssItemsDecoded,
  type AdapterRunOptions,
} from "@schlessera/brain-scrape";

const RSS_URL = "https://weworkremotely.com/remote-jobs.rss";

/** "Company: Job Title" in two. A title with no company stays whole. */
function splitTitle(title = ""): { company: string; title: string } {
  const colon = title.indexOf(": ");
  if (colon <= 0) return { company: "", title };
  return { company: title.slice(0, colon).trim(), title: title.slice(colon + 2).trim() };
}

export class WeWorkRemotelyAdapter extends BaseAdapter {
  readonly source = "weworkremotely" as const;
  readonly name = "We Work Remotely";
  readonly tier = 1 as const;

  protected async scrapePages(opts: AdapterRunOptions) {
    const pages = this.ledger();
    let jobs: RawJob[] = [];

    try {
      this.ctx.log("[weworkremotely] Fetching RSS feed...");

      const page = await this.http.getPage(
        RSS_URL,
        this.fetchOptions(opts, {
          headers: { Accept: "application/rss+xml, application/xml, text/xml" },
        }),
      );

      // Each posting twice: as the feed says it, and as the feed wrote it. The
      // second is the stored identity, whose escaping must not change (#6912).
      const written = parseRssItems(page.body);
      const items = parseRssItemsDecoded(page.body).map((item, index) => ({
        item,
        written: written[index],
      }));
      // The FULL feed is ingested every run (single cheap request) so the
      // upsert refreshes last_seen_at on jobs that are still live. The cursor
      // only tracks the newest publication date for run metadata.
      jobs = pages.postings(RSS_URL, items, ({ item, written }, date) => {
        const { company, title } = splitTitle(item.title);

        // Determine job type
        let jobType: RawJob["job_type"] = "full_time";
        if (item.type) {
          const t = item.type.toLowerCase();
          if (t.includes("contract")) jobType = "contract";
          else if (t.includes("part")) jobType = "part_time";
        }

        // Parse location from region/country
        const locationParts: string[] = [];
        if (item.region) locationParts.push(item.region);
        if (item.country && item.country !== item.region) locationParts.push(item.country);
        if (item.state) locationParts.push(item.state);
        const location = locationParts.length > 0 ? locationParts.join(", ") : "Remote";

        // Parse skills as tags
        const tags = item.skills
          ? item.skills
              .split(",")
              .map((s: string) => s.trim().toLowerCase())
              .filter(Boolean)
          : undefined;

        // Generate source_id from guid or link
        const named = splitTitle(written.title);
        const sourceId = written.guid || written.link || `${named.company}-${named.title}`;

        return {
          source: "weworkremotely",
          source_id: sourceId,
          title,
          company,
          description: item.description,
          url: item.link,
          source_url: item.guid || item.link,
          location,
          remote_type: "fully_remote",
          job_type: jobType,
          category: item.category,
          tags,
          published_at: date(item.pubDate),
          expires_at: date(item.expires_at),
        };
      });
      const newestDate = newestPublished(jobs, opts.incremental && opts.cursor ? opts.cursor : "");

      // A feed document with a channel and no item markup at all is the board
      // saying it has no postings. Two other things yield no postings and must
      // not be mistaken for it: an HTML error page served with a 200, which
      // carries no channel; and a feed whose items the parser cannot read
      // or whose fields have moved, which still carries item markup.
      const channel = /<channel[\s>]/i.test(page.body);
      const anyItemMarkup = /<item[\s>]/i.test(page.body);
      pages.read(RSS_URL, jobs.length, {
        declaredEmpty: channel && !anyItemMarkup,
        from: page.url,
      });

      this.ctx.log(`[weworkremotely] Found ${jobs.length} jobs`);
      return this.makeResult(jobs, pages, newestDate || undefined);
    } catch (err) {
      pages.unreachable(RSS_URL, err);
      return this.makeResult(jobs, pages);
    }
  }
}
