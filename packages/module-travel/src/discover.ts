import type { CommandContext } from "@schlessera/brain";
import { GeoClient, type GeocodeCandidate } from "@schlessera/brain-geo/server";
import { NonPublicAddressError, RobotsCache, ScrapeClient } from "@schlessera/brain-scrape";
import {
  activities,
  attribution,
  guideCentre,
  pageId,
  regionPage,
  routeFacts,
} from "./discovery/outdooractive.js";
import { indexUrl, regionsFor, UnavailablePage } from "./discovery/sitemaps.js";

const MAX_FETCHES = 30,
  MAX_RESULTS = 20,
  MAX_SUBREGIONS = 3;
type Candidate = NonNullable<ReturnType<typeof routeFacts>>;
type Bounds = NonNullable<GeocodeCandidate["bounds"]>;

function options(args: string[]) {
  const flags = new Map<string, string>();
  let place = "";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json" || arg === "--human") continue;
    if (!arg.startsWith("-") && !place) {
      place = arg.trim();
      continue;
    }
    if (
      ![
        "--activity",
        "--min-km",
        "--max-km",
        "--max-ascent-m",
        "--max-duration-min",
        "--difficulty",
        "--shape",
        "--region-id",
      ].includes(arg)
    )
      throw new Error("Unknown discovery argument: " + arg);
    const value = args[++i]?.trim();
    if (!value || value.startsWith("--") || flags.has(arg))
      throw new Error("Supply one value for " + arg);
    flags.set(arg, value);
  }
  const activity = activities.get(flags.get("--activity") ?? "");
  if (!place || place.length > 500 || !activity)
    throw new Error(
      "Usage: brain travel discover <place> --activity <" +
        [...activities.keys()].join("|") +
        "> [--json]",
    );
  const limit = (flag: string) => {
    const value = flags.get(flag);
    if (value === undefined) return undefined;
    if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(Number(value)))
      throw new Error(flag + " requires a nonnegative number.");
    return Number(value);
  };
  const min = limit("--min-km"),
    max = limit("--max-km"),
    ascent = limit("--max-ascent-m"),
    duration = limit("--max-duration-min");
  if (min !== undefined && max !== undefined && min > max)
    throw new Error("--min-km exceeds --max-km.");
  const shape = flags.get("--shape"),
    difficulty = flags.get("--difficulty")?.toLowerCase(),
    id = flags.get("--region-id");
  if (shape && !["loop", "one_way"].includes(shape))
    throw new Error("--shape must be loop or one_way.");
  if (id && !/^\d+$/.test(id))
    throw new Error("--region-id requires the numeric ID from a matching region URL.");
  return {
    place,
    activity,
    id: id?.replace(/^0+(?=\d)/, ""),
    matches: (route: Candidate) =>
      (min === undefined || (route.distance_km !== null && route.distance_km >= min)) &&
      (max === undefined || (route.distance_km !== null && route.distance_km <= max)) &&
      (ascent === undefined || (route.ascent_m !== null && route.ascent_m <= ascent)) &&
      (duration === undefined || (route.duration_min !== null && route.duration_min <= duration)) &&
      (!shape || route.shape === shape) &&
      (!difficulty || route.difficulty?.toLowerCase() === difficulty),
  };
}

// An ASCII slug may drop the dots of an umlaut or expand it, so a name has at
// most two spellings to compare whole. Each treats all its umlauts one way.
// Decomposed letters let typed and copied names compare alike. A plain ASCII
// spelling is never expanded or collapsed, which would guess at the original.
// NFKD leaves the letters below whole, so each has one ASCII spelling here.
const letters: Record<string, string> = {
  æ: "ae",
  đ: "d",
  ð: "d",
  ı: "i",
  ł: "l",
  ø: "o",
  œ: "oe",
  ß: "ss",
  þ: "th",
};
function spellings(name: string) {
  const decomposed = name.normalize("NFKD").toLowerCase();
  return [decomposed, decomposed.replace(/([aou])\u0308/g, "$1e")].map((form) =>
    form
      .replace(/\p{M}/gu, "")
      .replace(/[æđðıłøœßþ]/g, (letter) => letters[letter]!)
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim(),
  );
}

// "Ithaca, Ionian Islands" names Ithaca. Only the geocoder, which receives the
// whole text, can tell which Ithaca the rest means. NFKD also turns full-width
// punctuation into ASCII.
function unqualified(place: string) {
  return place.normalize("NFKD").split(/[,(]/, 1)[0]!;
}

function inside(p: { lat: number; lon: number }, [west, south, east, north]: Bounds) {
  return p.lat >= south && p.lat <= north && p.lon >= west && p.lon <= east;
}

// No connection was made, or it was lost. FailedToOpenSocket is Bun's name for
// a socket that cannot be opened. A failed certificate check or a connection
// the host forbids (EACCES, EPERM) is not listed: it may be a refusal.
const unreachable = new Set<unknown>([
  "ConnectionRefused",
  "EADDRNOTAVAIL",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
  "FailedToOpenSocket",
]);

// A body that Bun cannot decode or whose chunks it cannot parse. These follow a
// successful status, since the client reports any other status by its number.
// An unreadable header is not listed, because it can hide a refusal.
const undecodable = new Set<unknown>([
  "BrotliDecompressionError",
  "InvalidHTTPResponse",
  "ZlibError",
  "ZstdDecompressionError",
]);

// The page cannot be read at this URL, which says nothing about permission.
// A permanent move counts as missing, since its target is never contacted.
// Every other status, including a temporary redirect that may lead to a
// login, can be a refusal.
function isUnavailable(error: Error & { code?: unknown }, status: string | undefined) {
  if (status) return /^(?:301|308|404|408|410|5\d\d)$/.test(status);
  // A cause means the name did not resolve. An address that was found and
  // refused has none, and stays fatal.
  if (error instanceof NonPublicAddressError) return error.cause !== undefined;
  return (
    ["TimeoutError", "AbortError", "BodyTooLargeError"].includes(error.name) ||
    error.message.startsWith("response body not read within") ||
    unreachable.has(error.code) ||
    undecodable.has(error.code)
  );
}

async function discover(query: ReturnType<typeof options>, ctx: CommandContext) {
  const userAgent = "brain-scrape/travel (+https://github.com/schlessera/brain-kit)";
  const robots = new RobotsCache({ addressPolicy: "public-only", userAgent, maxRedirects: 0 });
  const client = new ScrapeClient({
    addressPolicy: "public-only",
    robots,
    userAgent,
    defaultDelayMs: 2000,
  });
  // Include robots.txt in host pacing even though it costs no discovery slot.
  await client.rateLimiter.acquire(new URL(indexUrl).hostname);
  const rules = await robots.forUrl(indexUrl);
  const check = (url: string) => {
    if (!rules.loaded || !rules.recognized || !rules.contentSignals)
      throw new Error("Outdooractive robots.txt could not be verified.");
    if (!rules.isAllowed(url, userAgent))
      throw new Error("Outdooractive robots.txt disallows this discovery request.");
    const signals = rules.contentSignals(url, userAgent);
    if (signals["ai-input"] === "no" || signals.search === "no")
      throw new Error("Outdooractive Content-Signal refuses discovery.");
  };
  check(indexUrl);
  const counts = { fetches: 0, routes: 0, results: 0, subregions: 0 };
  const candidates: Candidate[] = [];
  const regions: { name: string; url: string }[] = [];
  let partial = false;
  const capped = Symbol("fetch budget");
  const get = async (url: string) => {
    if (counts.fetches >= MAX_FETCHES) throw capped;
    check(url);
    counts.fetches++;
    // One slot is exactly one GET. Do not follow a link to a different
    // policy or expose a failed page's contents in an error message.
    try {
      return await client.getText(url, {
        retries: 0,
        followRedirects: false,
        maxBytes: 16 * 1024 * 1024,
      });
    } catch (error) {
      const status = (error as Error).message.match(/^HTTP (\d+)/)?.[1];
      const message =
        "Outdooractive request failed" + (status ? " (HTTP " + status + ")" : "") + ".";
      if (isUnavailable(error as Error, status)) throw new UnavailablePage(message);
      throw new Error(message);
    }
  };
  // Only transient or missing pages can leave a usable subset. A refusal
  // or an exhausted fetch budget must still stop traversal immediately.
  const optionalPage = async (url: string) => {
    try {
      return await get(url);
    } catch (error) {
      if (!(error instanceof UnavailablePage)) throw error;
      partial = true;
      return null;
    }
  };
  const finish = () => {
    counts.results = candidates.length;
    partial ||= counts.fetches >= MAX_FETCHES || counts.results >= MAX_RESULTS;
    const status =
      regions.length > 1 ? "ambiguous" : partial ? "partial" : counts.results ? "ok" : "empty";
    return { status, partial, attribution, regions, counts, candidates };
  };
  try {
    const catalogue = await regionsFor(ctx.root, query.activity, get, check);
    partial = catalogue.partial;
    if (!catalogue.regions.length || counts.fetches >= MAX_FETCHES) return finish();
    const geocoded = await new GeoClient(ctx.geoConfig?.()).geocode(query.place);
    if (geocoded.source?.requestSent) counts.fetches++;
    if (geocoded.status === "error")
      throw new Error("Geocoding failed: " + geocoded.error?.message);
    partial ||= geocoded.status === "partial";
    const places = (geocoded.value ?? []).map((p) => ({
      bounds: p.bounds,
      spellings: spellings(p.displayName.split(",")[0]!),
    }));
    const wanted = spellings(query.place),
      short = spellings(unqualified(query.place));
    let selected: ReturnType<typeof regionPage> | undefined;
    let bounds: Bounds[] = [];
    const seenRegions = new Set<string>(),
      unchosen = new Set<string>();
    for (const entry of catalogue.regions) {
      const id = pageId(entry.url);
      if (seenRegions.has(id)) continue;
      const names = new Set(entry.names.flatMap(spellings));
      const named = (name: string) => names.has(name);
      const matching = places.filter((p) => p.spellings.some(named));
      const whole = wanted.some(named);
      const direct = whole || short.some(named);
      if (!direct && !matching.length) continue;
      seenRegions.add(id);
      // An unchosen match was not checked against the bounds on this run.
      // Remember it so it cannot reenter as a child of the chosen region.
      if (query.id && id !== query.id) {
        unchosen.add(id);
        continue;
      }
      // Without a geocoder nothing can check a qualifier, so do not ignore it.
      if (!whole && geocoded.status === "disabled") {
        partial = true;
        continue;
      }
      // The typed place names this region, so any candidate may be it, also
      // one the geocoder names in another language. Otherwise only the
      // candidates that carry the region's name can be.
      const corresponding = direct ? places : matching;
      let candidateBounds = corresponding.flatMap((p) => (p.bounds ? [p.bounds] : []));
      // Name-only matching is a fallback for disabled geocoding. An enabled
      // service that found no place, or no box for one, cannot verify a
      // region or route start.
      if (geocoded.status !== "disabled") {
        partial ||= candidateBounds.length < corresponding.length || !candidateBounds.length;
        if (!candidateBounds.length) continue;
      }
      let page: ReturnType<typeof regionPage> | undefined;
      if (candidateBounds.length) {
        // A match whose page or guide is unavailable, or does not establish
        // its centre, is not admitted. It leaves verified matches usable, and
        // its ID stays in seenRegions so it cannot return as their child.
        const html = await optionalPage(entry.url);
        if (html === null) continue;
        page = regionPage(html, query.activity.slug);
        const guide = page.guide && (await optionalPage(page.guide));
        if (guide === null) continue;
        const centre = page.guide && guide && guideCentre(guide, page.guide);
        if (!centre) {
          partial = true;
          continue;
        }
        candidateBounds = candidateBounds.filter((b) => inside(centre, b));
        if (!candidateBounds.length) {
          // A candidate under another name may still be this region.
          partial ||= places.some((p) => !p.bounds || inside(centre, p.bounds));
          continue;
        }
      }
      bounds = candidateBounds;
      selected = page;
      regions.push({ name: entry.names[0]!, url: entry.url });
      if (regions.length === MAX_RESULTS) {
        partial = true;
        return finish();
      }
    }
    if (regions.length !== 1) return finish();
    const url = regions[0]!.url;
    const html = selected ? undefined : await optionalPage(url);
    if (html === null) return finish();
    const area = selected ?? regionPage(html!, query.activity.slug);
    const seenRoutes = new Set<string>();
    async function collect(page: ReturnType<typeof regionPage>) {
      if (!page.routes.size && !page.subregions.size) partial = true;
      for (const link of page.routes) {
        const id = pageId(link);
        if (seenRoutes.has(id)) continue;
        seenRoutes.add(id);
        const html = await optionalPage(link);
        if (html === null) continue;
        counts.routes++;
        const route = routeFacts(html, link, query.activity.slug);
        if (!route) {
          partial = true;
          continue;
        }
        if (bounds.length && route.start && !bounds.some((box) => inside(route.start!, box)))
          continue;
        if (query.matches(route)) candidates.push(route);
        if (candidates.length >= MAX_RESULTS) break;
      }
    }
    await collect(area);
    for (const sub of area.subregions) {
      if (candidates.length >= MAX_RESULTS) break;
      const id = pageId(sub);
      if (unchosen.has(id)) partial = true;
      if (seenRegions.has(id)) continue;
      seenRegions.add(id);
      if (counts.subregions === MAX_SUBREGIONS) {
        partial = true;
        break;
      }
      const html = await optionalPage(sub);
      counts.subregions++;
      if (html !== null) await collect(regionPage(html, query.activity.slug));
    }
  } catch (error) {
    if (error !== capped) throw error;
    partial = true;
  }
  return finish();
}

// Names and difficulties come from the source. In the one-line human output a
// control character could drive the terminal or forge a line. JSON output keeps the text.
function printable(text: string) {
  return text.replace(
    /[\u0000-\u001f\u007f-\u009f]/g,
    (c) => "\\x" + c.charCodeAt(0).toString(16).padStart(2, "0"),
  );
}

export async function runDiscovery(args: string[], ctx: CommandContext): Promise<number> {
  try {
    const discovery = await discover(options(args), ctx);
    if (ctx.json) console.log(JSON.stringify({ discovery }));
    else {
      const warning = discovery.partial && discovery.status !== "partial" ? ", partial" : "";
      console.log(
        `${attribution} — ${discovery.status}${warning} (${discovery.counts.results} routes)`,
      );
      for (const region of discovery.regions) console.log(region.name + " " + region.url);
      for (const route of discovery.candidates) {
        const facts = [
          route.distance_km === null ? null : route.distance_km + " km",
          route.ascent_m === null ? null : route.ascent_m + " m ascent",
          route.duration_min === null ? null : route.duration_min + " min",
          route.difficulty,
          route.shape,
        ].filter(Boolean);
        console.log(printable([route.name ?? "Unknown", ...facts, route.url].join(" · ")));
      }
    }
    return 0;
  } catch (error) {
    console.error("Route discovery failed: " + (error as Error).message);
    return 1;
  }
}
