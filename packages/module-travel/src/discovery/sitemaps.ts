import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { SaxesParser } from "saxes";
import { catalogueUrl, origin, pageId, regionName, regionUrl } from "./outdooractive.js";

export const indexUrl = origin + "/en/sitemap-index.xml";
export class UnavailablePage extends Error {}
interface Region {
  url: string;
  names: string[];
}
const week = 7 * 24 * 60 * 60 * 1000;

// Follow the same user-cache convention as GeoClient. If it overlaps this
// brain, is symlinked or is read-only, discovery can run entirely in memory.
function cacheDirectory(root: string, category: number) {
  try {
    let dir = realpathSync(homedir());
    const brain = realpathSync(root);
    for (const component of [".cache", "brain-kit", "travel", `outdooractive-${category}`]) {
      dir = join(dir, component);
      if (isWithin(brain, dir, { separator: sep, trailingSeparator: "boundary" })) return null;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!lstatSync(dir).isDirectory()) return null;
    }
    return dir;
  } catch {
    return null;
  }
}

function geography(url: unknown, category: number): url is string {
  const prefix = origin + "/en/" + category + "/";
  return (
    typeof url === "string" &&
    url.startsWith(prefix) &&
    /^(?:country|province|district|commune|tourismarea|mountainarea|protectedarea|waterarea)-sitemap\.xml(?:\?page=\d+)?$/.test(
      url.slice(prefix.length),
    )
  );
}

function validRegion(entry: unknown, activity: RegExp): entry is Region {
  if (!entry || typeof entry !== "object" || !("url" in entry) || !("names" in entry)) return false;
  return (
    typeof entry.url === "string" &&
    regionUrl(entry.url, activity)?.href === entry.url &&
    Array.isArray(entry.names) &&
    entry.names.length > 0 &&
    entry.names.every((name) => typeof name === "string")
  );
}

function readCache(path: string | null): unknown[] | null {
  if (!path) return null;
  try {
    const stat = lstatSync(path);
    const age = Date.now() - stat.mtimeMs;
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024 || age < 0 || age >= week) return null;
    const cache: unknown = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(cache) && cache.length ? cache : null;
  } catch {
    return null;
  }
}

function save(path: string | null, cache: Region[] | string[]) {
  if (!path) return;
  const temp = path + "." + crypto.randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(cache), { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } catch {
    // A best-effort disposable cache cannot make the results unusable.
    try {
      rmSync(temp, { force: true });
    } catch {
      /* read-only cache */
    }
  }
}

// The index can list several pages per geography. Each urlset entry may
// carry alternate names in other languages, even for an English query.
function parseXml(
  xml: string,
  index: boolean,
  accept: (location: string, variants: string[]) => void,
) {
  const parser = new SaxesParser({ xmlns: true });
  const stack: string[] = [];
  let location = "",
    variants: string[] = [];
  parser.on("doctype", () => {
    throw new Error("Unexpected sitemap doctype.");
  });
  parser.on("opentag", (tag) => {
    stack.push(tag.local);
    if (stack.length === 1 && tag.local !== (index ? "sitemapindex" : "urlset"))
      throw new Error("Expected an Outdooractive geography sitemap.");
    if (stack.length === 2) {
      location = "";
      variants = [];
    }
    if (
      stack.length === 3 &&
      tag.local === "link" &&
      tag.attributes.rel?.value === "alternate"
    )
      variants.push(tag.attributes.href?.value ?? "");
  });
  const text = (s: string) => {
    if (stack.length === 3 && stack[2] === "loc") location += s;
  };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", () => {
    if (stack.length === 2 && stack[1] === (index ? "sitemap" : "url"))
      accept(location.trim(), variants);
    stack.pop();
  });
  parser.write(xml).close();
}

// A translation names the same page only if it keeps the page ID. Its
// activity slug can be checked only when it is English too.
function alternate(href: string, source: URL, activity: RegExp) {
  const url = catalogueUrl(href, "region");
  if (!url || pageId(url.href) !== pageId(source.href)) return null;
  return url.pathname.startsWith("/en/") ? regionUrl(href, activity) : url;
}

export async function regionsFor(
  root: string,
  { category, slug }: { category: number; slug: RegExp },
  get: (url: string) => Promise<string>,
  check: (url: string) => void,
) {
  // Cache each geography separately. A slow page must neither discard
  // successful pages nor turn a failed request into a seven-day negative.
  const dir = cacheDirectory(root, category);
  const index = dir && join(dir, "index.json");
  const cached = readCache(index);
  const sources = new Set<string>();
  if (cached?.every((url): url is string => geography(url, category))) {
    for (const url of cached) sources.add(url);
  } else {
    const xml = await get(indexUrl);
    try {
      parseXml(xml, true, (url) => {
        if (geography(url, category)) sources.add(url);
      });
    } catch {
      // The parser's message can quote the page.
      throw new Error("Outdooractive sitemap index could not be read.");
    }
    if (!sources.size) throw new Error("No public geography sitemaps for this activity.");
    save(index, [...sources]);
  }
  const regions: Region[] = [];
  let partial = false;
  for (const url of sources) {
    check(url);
    // geography() only admits fixed map names and an optional numeric page.
    const path = dir && join(dir, url.split("/").at(-1)!.replace("?page=", "-") + ".json");
    const page = readCache(path);
    if (page?.every((entry): entry is Region => validRegion(entry, slug))) {
      for (const entry of page) regions.push(entry);
      continue;
    }
    let xml: string;
    try {
      xml = await get(url);
    } catch (error) {
      if (!(error instanceof UnavailablePage)) throw error;
      partial = true;
      continue;
    }
    const entries: Region[] = [];
    let invalid = false;
    try {
      parseXml(xml, false, (location, variants) => {
        const source = regionUrl(location, slug);
        if (!source) {
          invalid = true;
          return;
        }
        const names = new Set([regionName(source)]);
        for (const variant of variants) {
          const alt = alternate(variant, source, slug);
          if (alt) names.add(regionName(alt));
          else invalid = true;
        }
        entries.push({ url: source.href, names: [...names] });
      });
    } catch {
      // Entries before a parse error are no better than the rest of the
      // page. Discard them all and request this map again on the next run.
      partial = true;
      continue;
    }
    // Keep usable entries this run, but never promote a partial map to
    // complete coverage for the next seven days.
    if (invalid || !entries.length) partial = true;
    else save(path, entries);
    for (const entry of entries) regions.push(entry);
  }
  return { regions, partial };
}
