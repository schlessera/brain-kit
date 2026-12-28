import { extractJsonLd, parseHtml, type JsonLdNode } from "@schlessera/brain-scrape";

export const origin = "https://www.outdooractive.com";
export const attribution = "Outdooractive";

// A curated page can also link to other activities. Check the English
// category segment before a link can spend a request or result slot.
export const activities = new Map([
  ["hiking", { category: 5130, slug: /^(?:hikes?|hiking(?:-trails?|-routes?)?)$/ }],
  ["cycling", { category: 5090, slug: /^(?:cycling(?:-routes?|-tours?)?|bike-rides?)$/ }],
  ["walking", { category: 5160, slug: /^(?:walks?|walking(?:-routes?|-trails?)?)$/ }],
  [
    "mtb",
    {
      category: 5101,
      slug: /^(?:mountain-bik(?:ing|e)|mtb)(?:-rides?|-tours?|-routes?|-trails?)?$/,
    },
  ],
  ["trail-running", { category: 5171, slug: /^trail-run(?:s|ning(?:-routes?|-trails?)?)?$/ }],
  ["via-ferrata", { category: 5190, slug: /^via-ferratas?$/ }],
]);

// The title and place slugs can change independently of the page ID.
// Call only on a validated catalogue URL. Preserve arbitrary precision.
export function pageId(url: string) {
  return url
    .split("/")
    .at(-2)!
    .replace(/^0+(?=\d)/, "");
}

// Only the published catalogue URL shapes. Query-bearing links, encoded
// separators, downloads and links out of the catalogue are never requests.
export function catalogueUrl(href: string, kind: "route" | "guide" | "region"): URL | null {
  if (!URL.canParse(href, origin)) return null;
  const url = new URL(href, origin);
  if (url.origin !== origin || url.username || url.password || url.search || url.hash) return null;
  const parts = url.pathname.split("/");
  if (
    parts.length !== (kind === "route" ? 8 : 7) ||
    parts.at(-1) !== "" ||
    !/^\d+$/.test(parts.at(-2)!)
  )
    return null;
  if (kind === "region") {
    if (!/^[a-z]{2}(?:-[a-z]{2})?$/.test(parts[1]!)) return null;
  } else if (parts[1] !== "en" || parts[2] !== (kind === "guide" ? "travel-guide" : "route"))
    return null;
  try {
    for (const part of parts.slice(2, -2)) {
      if (!/^[\p{L}\p{M}\p{N}_-]+$/u.test(decodeURIComponent(part))) return null;
    }
  } catch {
    return null;
  }
  return url;
}

// Translated slugs supply names only. Every region we may actually visit,
// including from a cache hit, must belong to the requested English catalogue.
export function regionUrl(href: string, activity: RegExp) {
  const url = catalogueUrl(href, "region");
  if (!url || !url.pathname.startsWith("/en/") || !activity.test(url.pathname.split("/")[2]!))
    return null;
  return url;
}

export function regionName(url: URL): string {
  return decodeURIComponent(url.pathname.split("/")[3]!).replaceAll("-", " ");
}

export function regionPage(html: string, activity: RegExp) {
  const $ = parseHtml(html);
  const routes = new Set<string>(),
    subregions = new Set<string>();
  const regionId = html.match(/\bregionId\s*["']?\s*:\s*["']?(\d+)/)?.[1];

  let guide: string | undefined;
  for (const anchor of $("a[href]").toArray()) {
    const href = $(anchor).attr("href")!;
    const route = catalogueUrl(href, "route");
    if (route) {
      if (activity.test(route.pathname.split("/")[3]!)) routes.add(route.href);
      continue;
    }
    const candidate = catalogueUrl(href, "guide");
    if (candidate && regionId && candidate.pathname.endsWith("/" + regionId + "/"))
      guide = candidate.href;
    const sub = regionUrl(href, activity);
    if (!sub) continue;
    // A same-activity link may instead point to a parent or a nearby
    // destination. Require a containment relation or a labelled child list.
    const element = $(anchor);
    if (element.closest("nav, header, footer, [class*=breadcrumb]").length) continue;
    const section = element.closest("section, [role=region]");
    const heading = section.attr("aria-label") ?? section.children("h2, h3, h4").first().text();
    if (
      element.closest('[itemprop~="containsPlace"], .subregions, .oax_subregions').length ||
      /^sub[ -]?regions?\b/i.test(heading.trim())
    )
      subregions.add(sub.href);
  }
  return { routes, subregions, guide };
}

function node(value: unknown): JsonLdNode | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonLdNode)
    : undefined;
}

// Only inspect top-level JSON-LD entities and @graph containers. A recursive
// walk of all properties (including jsonLdNodes) would read route geometry.
function* entities(html: string) {
  for (const doc of extractJsonLd(html).documents) {
    for (const item of Array.isArray(doc) ? doc : [doc]) {
      const graph = node(item)?.["@graph"];
      for (const value of Array.isArray(graph) ? graph : [item]) {
        const entity = node(value);
        if (!entity) continue;
        const type = entity["@type"];
        if ((Array.isArray(type) ? type : [type]).includes("SportsActivityLocation")) yield entity;
      }
    }
  }
}

// Only a single unlabelled location can stand for the whole page. A
// declared URL takes priority over @id, which can include a fragment.
function pageEntity(html: string, url: string, kind: "guide" | "route") {
  const locations = [...entities(html)];
  for (const entity of locations) {
    const identity = entity.url ?? entity["@id"];
    if (identity === undefined && locations.length === 1) return entity;
    if (typeof identity !== "string") continue;
    const declared = catalogueUrl(identity.split("#", 1)[0]!, kind);
    if (declared && pageId(declared.href) === pageId(url)) return entity;
  }
  return null;
}

function numeric(value: unknown): number | null {
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value)) value = Number(value);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function measure(value: unknown): number | null {
  const n = numeric(value);
  return n !== null && n >= 0 ? n : null;
}
function point(value: unknown) {
  const geo = node(value);
  const lat = numeric(geo?.latitude),
    lon = numeric(geo?.longitude);
  return lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
    ? { lat, lon }
    : null;
}
export function guideCentre(html: string, url: string) {
  return point(pageEntity(html, url, "guide")?.geo);
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function routeFacts(html: string, url: string) {
  const entity = pageEntity(html, url, "route");
  if (!entity) return null;
  const action = node(entity.potentialAction);
  const distance = node(action?.distance);
  const metres =
    distance?.unitCode && distance.unitCode !== "MTR"
      ? null
      : measure(distance?.value ?? action?.distance);
  const fields = new Map<string, unknown>();
  for (const properties of [entity.additionalProperty, entity.amenityFeature]) {
    if (!Array.isArray(properties)) continue;
    for (const property of properties) {
      const item = node(property);
      const key = text(item?.name);
      if (key) fields.set(key.toLowerCase(), item?.value);
    }
  }
  const loop = fields.get("round trip");
  const shape =
    loop === true || loop === "true"
      ? "loop"
      : loop === false || loop === "false" || fields.get("one way") === true
        ? "one_way"
        : null;
  return {
    name: text(entity.name),
    distance_km: metres === null ? null : metres / 1000,
    ascent_m: measure(fields.get("elevation_ascent")),
    descent_m: measure(fields.get("elevation_descent")),
    duration_min: measure(fields.get("duration")),
    difficulty: text(fields.get("difficulty")),
    shape,
    region: decodeURIComponent(new URL(url).pathname.split("/")[4]!).replaceAll("-", " "),
    start: point(node(action?.fromLocation)?.geo),
    url,
    attribution,
  };
}
