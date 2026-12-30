import { BaseAdapter, newestPublished, text } from "./base.js";
import type { RawJob } from "../types.js";
import type { AdapterRunOptions } from "@schlessera/brain-scrape";

const API_URL = "https://www.workingnomads.com/api/exposed_jobs/";

interface WorkingNomadsJob {
  url?: unknown;
  title?: unknown;
  description?: unknown;
  company_name?: unknown;
  category_name?: unknown;
  tags?: unknown;
  location?: unknown;
  pub_date?: unknown;
}

export class WorkingNomadsAdapter extends BaseAdapter {
  readonly source = "workingnomads" as const;
  readonly name = "Working Nomads";
  readonly tier = 1 as const;

  protected async scrapePages(opts: AdapterRunOptions) {
    const pages = this.ledger();
    let jobs: RawJob[] = [];

    try {
      this.ctx.log("[workingnomads] Fetching API...");

      const data = await this.http.getJson<WorkingNomadsJob[]>(API_URL, this.fetchOptions(opts));

      if (!Array.isArray(data)) {
        pages.note("Working Nomads API returned non-array response");
        pages.read(API_URL, 0);
        return this.makeResult(jobs, pages);
      }

      // The FULL feed is ingested every run (single cheap request) so the
      // upsert refreshes last_seen_at on jobs that are still live. The cursor
      // only tracks the newest publication date for run metadata.
      jobs = pages.postings(API_URL, data, (entry, date) => {
        const url = text("url", entry.url) ?? "";
        const title = text("title", entry.title) ?? "";
        const company = text("company", entry.company_name) ?? "";
        return {
          source: "workingnomads",
          // The posting's number, off the end of its URL.
          source_id: url
            ? url.replace(/.*\/job\/go\//, "").replace(/\/$/, "")
            : `${company}-${title}`,
          title,
          company,
          description: text("description", entry.description),
          url: url || undefined,
          source_url: url || undefined,
          location: text("location", entry.location) || "Remote",
          remote_type: "fully_remote",
          job_type: "full_time",
          category: text("category", entry.category_name),
          tags: text("tags", entry.tags)
            ?.split(",")
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean),
          published_at: date(entry.pub_date),
        };
      });
      const newestDate = newestPublished(jobs, opts.incremental && opts.cursor ? opts.cursor : "");

      // The endpoint answers with a bare array of postings, so an empty one
      // is the API's own way of saying it has none. Records that no longer
      // carry a `title` and a `company_name` leave the array non-empty, so
      // they report drift rather than emptiness.
      pages.read(API_URL, jobs.length, { declaredEmpty: data.length === 0 });

      this.ctx.log(`[workingnomads] Found ${jobs.length} jobs`);
      return this.makeResult(jobs, pages, newestDate || undefined);
    } catch (err) {
      pages.unreachable(API_URL, err);
      return this.makeResult(jobs, pages);
    }
  }
}
