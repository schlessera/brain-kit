import { BaseAdapter, newestPublished } from "./base.js";
import type { RawJob } from "../types.js";
import type { AdapterRunOptions } from "@schlessera/brain-scrape";

const API_URL = "https://remotive.com/api/remote-jobs";
const CATEGORIES = ["software-dev", "product", "data", "devops-sysadmin", "management-finance"];
const DELAY_MS = 2000;

interface RemotiveJob {
  id?: number;
  url?: string;
  title?: string;
  company_name?: string;
  company_logo?: string;
  company_logo_url?: string;
  category?: string;
  tags?: string[];
  job_type?: string;
  publication_date?: string;
  candidate_required_location?: string;
  salary?: string;
  description?: string;
}

interface RemotiveResponse {
  "job-count"?: number;
  jobs?: RemotiveJob[];
}

export class RemotiveAdapter extends BaseAdapter {
  readonly source = "remotive" as const;
  readonly name = "Remotive";
  readonly tier = 1 as const;

  protected async scrapePages(opts: AdapterRunOptions) {
    const pages = this.ledger();
    const allJobs: RawJob[] = [];
    // The FULL feed is ingested every run (categories are cheap requests) so
    // the upsert refreshes last_seen_at on jobs that are still live. The
    // cursor only tracks the newest publication date for run metadata.
    const since = opts.incremental && opts.cursor ? opts.cursor : "";

    for (const category of CATEGORIES) {
      const url = `${API_URL}?category=${category}&limit=100`;
      try {
        this.ctx.log(`[remotive] Fetching category: ${category}...`);

        const data = await this.http.getJson<RemotiveResponse>(
          url,
          this.fetchOptions(opts, {
            delayMs: DELAY_MS,
          }),
        );

        // An envelope with a `jobs` array and nothing in it is this API saying
        // the category is empty. An envelope whose records no longer carry a
        // `title` and a `company_name` is the shape moving, and every one of them
        // is dropped below — so the two cases are separated here, before the
        // count can conflate them.
        const entries = Array.isArray(data.jobs) ? data.jobs : [];

        const jobs = pages.postings(url, entries, (entry, date) => {
          // Parse job_type
          let jobType: RawJob["job_type"] = "unknown";
          if (entry.job_type) {
            const jt = entry.job_type.toLowerCase();
            if (jt.includes("full")) jobType = "full_time";
            else if (jt.includes("contract") || jt.includes("freelance")) jobType = "contract";
            else if (jt.includes("part")) jobType = "part_time";
          }

          return {
            source: "remotive",
            source_id: String(entry.id || ""),
            title: entry.title || "",
            company: entry.company_name || "",
            description: entry.description,
            url: entry.url,
            source_url: entry.url,
            location: entry.candidate_required_location || "Remote",
            remote_type: "fully_remote",
            job_type: jobType,
            category: entry.category || category,
            tags: entry.tags,
            salary_raw: entry.salary && entry.salary !== "Not specified" ? entry.salary : undefined,
            published_at: date(entry.publication_date),
          };
        });
        allJobs.push(...jobs);

        pages.read(url, jobs.length, {
          declaredEmpty: Array.isArray(data.jobs) && entries.length === 0,
        });

        this.ctx.log(`[remotive] ${category}: ${jobs.length} jobs`);
      } catch (err) {
        pages.unreachable(url, err);
      }
    }

    this.ctx.log(`[remotive] Total: ${allJobs.length} jobs`);
    return this.makeResult(allJobs, pages, newestPublished(allJobs, since) || undefined);
  }
}
