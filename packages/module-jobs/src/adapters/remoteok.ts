import { BaseAdapter, amount, newestPublished, text, textList, textOrNumber } from "./base.js";
import type { RawJob } from "../types.js";
import type { AdapterRunOptions } from "@schlessera/brain-scrape";

const API_URL = "https://remoteok.com/api";

interface RemoteOKJob {
  id?: unknown;
  slug?: unknown;
  epoch?: unknown;
  date?: unknown;
  company?: unknown;
  position?: unknown;
  location?: unknown;
  tags?: unknown;
  description?: unknown;
  salary_min?: unknown;
  salary_max?: unknown;
  url?: unknown;
  apply_url?: unknown;
  logo?: unknown;
  company_logo?: unknown;
  original?: unknown;
}

/** The feed's epoch in milliseconds. `0` is no date, and a wrong type stays wrong. */
function milliseconds(epoch: unknown): unknown {
  if (typeof epoch !== "number" && typeof epoch !== "string") return epoch;
  return epoch ? Number(epoch) * 1000 : undefined;
}

/** The feed's first element: its terms, not a posting. */
function isLegalNotice(entry: unknown): boolean {
  return !!entry && typeof entry === "object" && "legal" in entry;
}

export class RemoteOKAdapter extends BaseAdapter {
  readonly source = "remoteok" as const;
  readonly name = "RemoteOK";
  readonly tier = 1 as const;

  protected async scrapePages(opts: AdapterRunOptions) {
    const pages = this.ledger();
    let jobs: RawJob[] = [];

    try {
      this.ctx.log("[remoteok] Fetching API...");

      const data = await this.http.getJson<RemoteOKJob[]>(
        API_URL,
        this.fetchOptions(opts, {
          headers: { Accept: "application/json" },
          delayMs: 1000,
        }),
      );

      // The feed is a legal notice followed by one object per posting. The
      // notice is dropped by NAME rather than by position, because the two
      // things that must not read the same are "the notice and nothing else"
      // (a feed with no jobs) and "objects whose fields have been renamed"
      // (a feed whose shape moved) — and `filter(position && company)` maps
      // both to an empty array.
      //
      // Only the RECOGNISED metadata is dropped. Anything else stays an entry
      // even when it is unusable, so a feed of nulls counts as a feed with
      // records in it and cannot be reported as one with no jobs in it.
      const entries = Array.isArray(data) ? data.filter((d) => !isLegalNotice(d)) : [];

      // The FULL feed is ingested every run (single cheap request) so the
      // upsert refreshes last_seen_at on jobs that are still live. The cursor
      // only tracks the newest publication date for run metadata.
      jobs = pages.postings(API_URL, entries, (entry, date) => {
        const url = text("url", entry.url);
        const slug = text("slug", entry.slug);
        const salaryMin = amount("salary_min", entry.salary_min);
        const salaryMax = amount("salary_max", entry.salary_max);
        return {
          source: "remoteok",
          source_id: textOrNumber("id", entry.id || slug) ?? "",
          title: text("title", entry.position) ?? "",
          company: text("company", entry.company) ?? "",
          description: text("description", entry.description),
          url: text("apply_url", entry.apply_url) || url,
          source_url: url || (slug ? `https://remoteok.com/remote-jobs/${slug}` : undefined),
          location: text("location", entry.location) || "Remote",
          remote_type: "fully_remote",
          job_type: "full_time",
          tags: textList("tags", entry.tags),
          salary_min: salaryMin,
          salary_max: salaryMax,
          salary_currency: salaryMin ? "USD" : undefined,
          salary_raw: salaryMin
            ? `$${salaryMin.toLocaleString("en-US")} - $${(salaryMax ?? 0).toLocaleString("en-US")}`
            : undefined,
          published_at: date(entry.date) ?? date(milliseconds(entry.epoch)),
        };
      });
      const newestDate = newestPublished(jobs, opts.incremental && opts.cursor ? opts.cursor : "");

      // `Array.isArray` is the envelope check, and it is load-bearing: the
      // endpoint answering `{"error":"maintenance"}` is valid JSON that
      // produces no entries, and without this it would report as a feed with
      // no jobs in it.
      pages.read(API_URL, jobs.length, {
        declaredEmpty: Array.isArray(data) && entries.length === 0,
      });

      this.ctx.log(`[remoteok] Found ${jobs.length} jobs`);

      return this.makeResult(jobs, pages, newestDate || undefined);
    } catch (err) {
      pages.unreachable(API_URL, err);
      return this.makeResult(jobs, pages);
    }
  }
}
