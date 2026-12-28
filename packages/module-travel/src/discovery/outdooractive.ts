import { extractJsonLd, parseHtml, type JsonLdNode } from "@schlessera/brain-scrape";

export const origin = "https://www.outdooractive.com";
export const attribution = "Outdooractive";

// Only the published catalogue URL shapes. Query-bearing links, encoded
// separators, downloads and links out of the catalogue are never requests.
export function catalogueUrl(
  href: string,
  kind: "region" | "route" | "guide" | "alternate",
): URL | null {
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
  if (kind === "alternate") {
    if (!/^[a-z]{2}(?:-[a-z]{2})?$/.test(parts[1]!)) return null;
  } else if (kind === "region") {
    if (
      !/^[a-z]{2}(?:-[a-z]{2})?$/.test(parts[1]!) ||
      !/^(?:hik(?:ing|es)|walk|cycl|bike|mountain-bik|mtb|via-ferrata|trail-run)/.test(parts[2]!)
    )
      return null;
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

export function regionName(url: URL): string {
  return decodeURIComponent(url.pathname.split("/")[3]!).replaceAll("-", " ");
}

export function regionPage(html: string, url: string) {
  const $ = parseHtml(html);
  const routes = new Set<string>(),
    subregions = new Set<string>();
  const regionId = html.match(/\bregionId\s*["']?\s*:\s*["']?(\d+)/)?.[1];
  const activity = new URL(url).pathname.split("/")[2];
  let guide: string | undefined;
  for (const anchor of $("a[href]").toArray()) {
    const href = $(anchor).attr("href")!;
    const route = catalogueUrl(href, "route");
    if (route) {
      routes.add(route.href);
      continue;
    }
    const candidate = catalogueUrl(href, "guide");
    if (candidate && regionId && candidate.pathname.endsWith("/" + regionId + "/"))
      guide = candidate.href;
    const sub = catalogueUrl(href, "region");
    if (
      sub &&
      sub.href !== url &&
      sub.pathname.split("/")[1] === "en" &&
      sub.pathname.split("/")[2] === activity &&
      !$(anchor).closest("nav, header, footer, [class*=breadcrumb]").length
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
export function guideCentre(html: string) {
  for (const entity of entities(html)) {
    const centre = point(entity.geo);
    if (centre) return centre;
  }
  return null;
}

function text(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function routeFacts(html: string, url: string) {
  for (const entity of entities(html)) {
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
  return null;
}
