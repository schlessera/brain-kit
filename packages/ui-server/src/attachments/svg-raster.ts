import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Font } from "fontkit";
import type { SaxesTagNS } from "saxes";
import {
  newFidelity,
  readAttribute,
  readSheet,
  type Fidelity,
  type LocalReference,
} from "./svg-fidelity.js";

/**
 * An untrusted SVG drawn as one PNG (#3986). resvg runs no script and opens no
 * socket, but it does read a local file an `<image>` names, so the document is
 * checked first and nothing that names a resource outside itself reaches it.
 * The caller bounds time and memory: run this in a process it can kill.
 */
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
/** Inputs past these are refused before anything is drawn. */
export const SVG_RASTER_LIMITS = Object.freeze({
  bytes: 5_000_000,
  elements: 50_000,
  depth: 256,
  /** An icon is drawn at least this wide or high: its own size is often 16 or 24 units. */
  minLongEdge: 512,
});

export type SvgRasterRefusal =
  | "too_large"
  | "malformed"
  | "entities"
  | "external_reference"
  | "unsupported_content"
  | "empty";
export type SvgRaster =
  | { png: Uint8Array; width: number; height: number }
  | { refused: SvgRasterRefusal };

/** The bundled faces: `src/attachments/` and `dist/attachments/` are both two levels below the package. */
const FACES = ["Regular", "Medium"].map((weight) =>
  fileURLToPath(new URL(`../../data/fonts/IBMPlexSans-${weight}.ttf`, import.meta.url)),
);

/** A picture carried in the document itself: the only thing an SVG link may name besides a fragment. */
const EMBEDDED_RASTER = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i;
/** The attributes whose value is CSS or can hold a CSS `url()`, and those an animation gives such a value with. */
const CSS_ATTRIBUTES = new Set(
  "style fill stroke mask clip-path filter cursor marker marker-start marker-mid marker-end from to by values".split(
    " ",
  ),
);

class Refused extends Error {
  constructor(readonly reason: SvgRasterRefusal) {
    super(reason);
  }
}

const CSS_COMMENT = /\/\*[^]*?(?:\*\/|$)/y;
const CSS_STRING = /"((?:[^"\\]+|\\[^]?)*)"?|'((?:[^'\\]+|\\[^]?)*)'?/y;
const CSS_NAME = /@?(?:[-\w\u0080-\uffff]+|\\[0-9a-f]{1,6}\s?|\\[^\n0-9a-f])+\(?/iy;
const CSS_URL = /\s*(?:"((?:[^"\\]+|\\[^]?)*)"?|'((?:[^'\\]+|\\[^]?)*)'?|([^)]*))/y;
const cssText = (raw: string) =>
  raw.replace(/\\(?:([0-9a-f]{1,6})\s?|([^]?))/gi, (_, hex?: string, char = "") => {
    const code = hex ? parseInt(hex, 16) : 0;
    return hex ? String.fromCodePoint(code <= 0x10ffff ? code : 0xfffd) : char;
  });

/** A quoted reference to a part of the document, as a browser writes it out, in CSS or in an XML attribute. */
const QUOTE = "(?:[\"']|&quot;|&apos;|&#(?:34|39|x22|x27);)";
const QUOTED_FRAGMENT = new RegExp(`url\\(\\s*${QUOTE}(#[^\\s"'&()\\\\]+)${QUOTE}\\s*\\)`, "gi");

/**
 * Refuses CSS that names a resource outside this document: the renderer leaves
 * such a rule out without a word. A font the document carries is let through,
 * because text is set in the bundled one whatever a rule says. Returns whether
 * a part of the document is named in a spelling the renderer does not follow.
 */
function checkCss(css: string): boolean {
  let unusual = false;
  if (!/[(@\\]/.test(css)) return unusual;
  let at = 0;
  let rule = "";
  const take = (token: RegExp) => {
    token.lastIndex = at;
    const match = token.exec(css);
    if (match) at = token.lastIndex;
    return match;
  };
  while (at < css.length) {
    if (take(CSS_COMMENT) || take(CSS_STRING)) continue;
    const name = take(CSS_NAME);
    if (!name) {
      // An at-rule holds until its statement or its block ends.
      if (css[at] === "}" || (css[at] === ";" && rule === "@namespace")) rule = "";
      at++;
      continue;
    }
    const word = cssText(name[0]).toLowerCase();
    if (word.startsWith("@")) rule = word;
    if (rule === "@import" || /^(?:-webkit-)?image-set\($/.test(word))
      throw new Refused("external_reference");
    if (word !== "url(") continue;
    const url = take(CSS_URL)!;
    const target = cssText(url[1] ?? url[2] ?? url[3] ?? "").trim();
    const named = rule === "@namespace"; // A name, which nothing loads.
    const font = rule === "@font-face" && /^data:/i.test(target);
    if (target.startsWith("#")) unusual ||= name[0] !== "url(" || url[3] === undefined;
    else if (target && !named && !font) throw new Refused("external_reference");
  }
  return unusual;
}

/** Elements that show something, or hold what does. A browser that picks another in a `switch` shows nothing. */
const SHOWN = new Set(
  "a circle defs ellipse g image line path polygon polyline rect svg switch text use".split(" "),
);
const ANIMATION = /^(?:animate(?:Color|Motion|Transform)?|set)$/;
/** An `opacity` for the n-th `switch`, which no drawing has by chance: the only thing that tells which one it was in the renderer's own tree. */
const markOf = (n: number) => (0.70711 + n / 100_000).toFixed(5);

/** Text put in place of a part of the document. */
interface Edit {
  from: number;
  to: number;
  text: string;
}
const edited = (svg: string, edits: Edit[]) => {
  let out = "";
  let at = 0;
  for (const { from, to, text } of edits.toSorted((a, b) => a.from - b.from || a.to - b.to)) {
    out += svg.slice(at, from) + text;
    at = to;
  }
  return out + svg.slice(at);
};

interface Open {
  local: string;
  uri: string;
  /** Of a `switch`: its opening tag, and the child a browser shows. */
  tag: { from: number; to: number };
  shows?: string;
}

interface Checked extends Fidelity {
  text: string;
  /** The embedded pictures it would draw. */
  pictures: Set<string>;
  /** What `checkCss` returns. */
  unusual: boolean;
  /** What makes the renderer read the document as a browser does. */
  edits: Edit[];
  /** Marks each `switch` that shows HTML in a browser: the renderer has to draw something in its place. */
  switches: Edit[];
}

/** Whether a browser set to English shows this child of a `switch`. */
function conditionsHold({ attributes, local }: SaxesTagNS): boolean {
  // Some browsers know the extension that HTML is.
  if (attributes.requiredExtensions?.value.trim() && local !== "foreignObject") return false;
  const languages = attributes.systemLanguage?.value;
  return languages === undefined || /(?:^|,)\s*en(?:-[\w-]+)?\s*(?:,|$)/i.test(languages);
}

/** Whether every name leads to the one element the renderer would take too. */
function resolves(references: LocalReference[], ids: Map<string, string | null>): boolean {
  return references.every(({ id, of }) => {
    const element = ids.get(id);
    // Twice: a browser takes the first, the renderer the last.
    if (element === null) return false;
    // Without the filter the renderer leaves the whole element out. Any other missing part is nothing to both.
    if (element === undefined) return !of.includes("filter");
    return of.length === 0 || of.includes(element);
  });
}

/** Refuses what cannot be drawn safely, and notes what would not be drawn faithfully. */
async function check(svg: string): Promise<Checked> {
  const { SaxesParser } = await import("saxes");
  const parser = new SaxesParser({ xmlns: true });
  const open: Open[] = [];
  let elements = 0;
  let drawnText = "";
  let textDepth = 0;
  let sheet = "";
  let sheetInParts = false;
  let scaledDashes = false;
  const pictures = new Set<string>();
  const seen = newFidelity();
  const edits: Edit[] = [];
  const switches: Edit[] = [];
  /** The element of each name, or null for a name used twice. */
  const ids = new Map<string, string | null>();
  let unusual = false;
  const inside = (css: string) => {
    if (checkCss(css)) unusual = true;
  };
  const inSheet = () => open.at(-1)?.local === "style";
  parser.on("error", () => {
    throw new Refused("malformed");
  });
  // An internal subset can define entities, which the renderer would expand.
  parser.on("doctype", (doctype) => {
    if (doctype.includes("[")) throw new Refused("entities");
  });
  // A style sheet beside the document is not read. After the root the instruction means nothing.
  parser.on("processinginstruction", ({ target, body }) => {
    sheetInParts ||= inSheet();
    if (elements || target !== "xml-stylesheet") return;
    const href = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(body);
    if (!(href?.[1] ?? href?.[2] ?? "").trim().startsWith("#"))
      throw new Refused("external_reference");
  });
  parser.on("comment", () => {
    sheetInParts ||= inSheet();
  });
  parser.on("opentag", (tag) => {
    if (open.length === 0 && (tag.local !== "svg" || tag.uri !== SVG_NAMESPACE))
      throw new Refused("malformed");
    if (++elements > SVG_RASTER_LIMITS.elements || open.length >= SVG_RASTER_LIMITS.depth)
      throw new Refused("too_large");
    // HTML inside an SVG is not drawn. A `switch` can have something else to show in its place.
    const parent = open.at(-1);
    const choice = parent?.uri === SVG_NAMESPACE && parent.local === "switch" ? parent : undefined;
    if (tag.local === "foreignObject" && !choice) throw new Refused("unsupported_content");
    sheetInParts ||= inSheet();
    const own = tag.uri === SVG_NAMESPACE;
    const source = { from: svg.lastIndexOf("<", parser.position - 1), to: parser.position };
    // An animation can set a link as well as a colour.
    const setsLink = /(?:^|:)href$/.test(tag.attributes.attributeName?.value.trim() ?? "");
    for (const attribute of Object.values(tag.attributes)) {
      if (attribute.uri === "" && CSS_ATTRIBUTES.has(attribute.local)) {
        inside(attribute.value);
        const targets = setsLink ? attribute.value.split(";") : [];
        if (targets.some((target) => target.trim() && !target.trim().startsWith("#")))
          throw new Refused("external_reference");
      }
      if (own && attribute.uri === "")
        readAttribute(attribute.local, attribute.value, seen, !parent);
      if (attribute.local !== "href" || tag.local === "a") continue;
      const target = attribute.value.trim();
      if (target.startsWith("#")) {
        if (/[%\s]/.test(attribute.value)) seen.lost = true;
        seen.references.push({ id: target.slice(1), of: [] });
        continue;
      }
      if (tag.local !== "image" || !EMBEDDED_RASTER.test(target))
        throw new Refused("external_reference");
      pictures.add(attribute.value);
    }
    if (own) {
      const has = (name: string) => tag.attributes[name]?.value;
      const id = has("id") ?? has("xml:id");
      // The renderer takes an `xml:id` for an `id`.
      if (id) ids.set(id, ids.has(id) || has("id") === undefined ? null : tag.local);
      const links = Object.values(tag.attributes).filter(({ local }) => local === "href");
      const sheetFor = [has("media")?.trim() || "all", has("type") ?? "text/css"].join(" ");
      if (
        ANIMATION.test(tag.local) ||
        links.some(({ value }) => value !== links[0]!.value) ||
        (tag.local === "style" && !/^(?:all|screen) text\/css$/.test(sheetFor)) ||
        // The renderer leaves out a picture of which it is not told both.
        (tag.local === "image" && !(has("width")?.trim() && has("height")?.trim())) ||
        (tag.local === "textPath" && has("path") !== undefined) ||
        (!parent && has("transform") !== undefined)
      )
        seen.lost = true;
      scaledDashes ||= has("pathLength") !== undefined;
      // Browsers ignore it. The renderer skips an element that names a feature it does not know.
      if (has("requiredFeatures") !== undefined) {
        const [found] = svg.slice(source.from, source.to).matchAll(REQUIRED_FEATURES);
        if (!found) throw new Refused("unsupported_content");
        const from = source.from + found.index;
        edits.push({ from, to: from + found[0].length, text: " " });
      }
      if (choice && choice.shows === undefined && conditionsHold(tag)) {
        choice.shows = tag.local;
        if (tag.local === "foreignObject")
          switches.push(markSwitch(svg, choice.tag, switches.length));
        else if (!SHOWN.has(tag.local)) seen.lost = true;
      }
    } else if (tag.local === "style") seen.lost = true;
    open.push({ local: tag.local, uri: tag.uri, tag: source });
    if (tag.local === "text") textDepth++;
  });
  parser.on("closetag", (tag) => {
    open.pop();
    if (tag.local === "text") textDepth--;
    if (tag.local !== "style") return;
    inside(sheet);
    if (sheet.trim()) {
      if (sheetInParts) seen.lost = true;
      readSheet(sheet, seen);
    }
    sheet = "";
    sheetInParts = false;
  });
  const take = (text: string) => {
    if (textDepth > 0) drawnText += text;
    if (inSheet()) sheet += text;
  };
  parser.on("text", take);
  parser.on("cdata", take);
  parser.write(svg).close();
  if (
    (scaledDashes && seen.dashed) ||
    (seen.keepsSpaces && /\s\s|[\n\t]/.test(drawnText)) ||
    !resolves(seen.references, ids)
  )
    seen.lost = true;
  return { ...seen, text: drawnText, pictures, unusual, edits, switches };
}

const REQUIRED_FEATURES = /\srequiredFeatures\s*=\s*(?:"[^"]*"|'[^']*')/g;

/** Gives a `switch` the n-th mark, in place of an opacity of its own. */
function markSwitch(svg: string, { from, to }: { from: number; to: number }, n: number): Edit {
  const tag = svg.slice(from, to);
  const own = /\sopacity\s*=\s*(?:"[^"]*"|'[^']*')/.exec(tag);
  const at = from + (own ? own.index : tag.length - 1);
  return { from: at, to: at + (own?.[0].length ?? 0), text: ` opacity="${markOf(n)}"` };
}

/**
 * Whether the renderer draws something for each of the `count` marked
 * switches. `tree` is what it writes out of the document it is about to draw:
 * plain shapes and pictures, each with its own paint.
 */
async function fallbacksShow(tree: string, count: number): Promise<boolean> {
  const { SaxesParser } = await import("saxes");
  const parser = new SaxesParser();
  const marks = new Set(Array.from({ length: count }, (_, n) => markOf(n)));
  const open: { mark: string; hidden: boolean }[] = [];
  const none = (value: string | undefined) => value !== undefined && Number(value) === 0;
  parser.on("opentag", ({ name, attributes: { opacity, visibility, ...own } }) => {
    const hidden = open.at(-1)?.hidden || name === "defs" || none(opacity);
    open.push({ mark: Number(opacity).toFixed(5), hidden });
    const painted = (paint: string | undefined, amount: string | undefined, initial: string) =>
      (paint ?? initial) !== "none" && !none(amount);
    const visible =
      name === "image" ||
      (name === "path" &&
        (painted(own.fill, own["fill-opacity"], "black") ||
          painted(own.stroke, own["stroke-opacity"], "none")));
    if (visible && !hidden && visibility !== "hidden")
      for (const { mark } of open) marks.delete(mark);
  });
  parser.on("closetag", () => void open.pop());
  parser.write(tree).close();
  return marks.size === 0;
}

/**
 * Whether the renderer draws this embedded picture. It drops one it can't
 * decode without a word: a WebP, a broken file, or one that is not the type it
 * is called. It decodes a picture whole or not at all, so one drawn alone that
 * leaves no mark was dropped. A picture with nothing visible in it looks the
 * same and counts as dropped too.
 */
function draws(Resvg: typeof import("@resvg/resvg-js").Resvg, href: string, maxEdge: number) {
  const link = href.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  const alone = (width: number, height: number, size = "") =>
    new Resvg(
      `<svg xmlns="${SVG_NAMESPACE}" width="${width}" height="${height}"><image href="${link}" ${size}/></svg>`,
      { logLevel: "off", font: { loadSystemFonts: false } },
    );
  // At its own size, so that a small mark in a large picture is not lost.
  const own = alone(1, 1).getBBox();
  if (!own) return false;
  const [width, height] = [own.width, own.height].map((edge) => Math.ceil(Math.min(edge, maxEdge)));
  const size = `width="${width}" height="${height}" preserveAspectRatio="none"`;
  return leavesMark(alone(width!, height!, size));
}

/** Whether anything is visible in a drawing without a background. */
function leavesMark(drawing: { render(): { pixels: Uint8Array } }) {
  const { pixels } = drawing.render();
  for (let alpha = 3; alpha < pixels.length; alpha += 4) if (pixels[alpha]) return true;
  return false;
}

/**
 * Draw `svg` on white, its longest edge between `SVG_RASTER_LIMITS.minLongEdge`
 * and `maxEdge`. Text is set in the bundled IBM Plex Sans whatever font it
 * names, and refused when that font lacks a letter of it.
 */
export async function rasterizeSvg(svg: string, maxEdge: number): Promise<SvgRaster> {
  if (Buffer.byteLength(svg) > SVG_RASTER_LIMITS.bytes) return { refused: "too_large" };
  let checked: Checked;
  try {
    checked = await check(svg);
    if (checked.unusual) {
      svg = svg.replace(QUOTED_FRAGMENT, "url($1)");
      checked = await check(svg);
    }
  } catch (error) {
    if (error instanceof Refused) return { refused: error.reason };
    return { refused: "malformed" };
  }
  if (checked.unusual || checked.lost) return { refused: "unsupported_content" };
  const { text, pictures, switches } = checked;
  if (text.trim()) {
    const { create } = await import("fontkit");
    const regular = create(await readFile(FACES[0]!)) as Font;
    for (const letter of new Set(text.replace(/\s/g, "")))
      if (!regular.hasGlyphForCodePoint(letter.codePointAt(0)!))
        return { refused: "unsupported_content" };
  }
  const { Resvg } = await import("@resvg/resvg-js");
  for (const picture of pictures)
    if (!draws(Resvg, picture, maxEdge)) return { refused: "unsupported_content" };
  const family = "IBM Plex Sans";
  const options = {
    background: "#fff",
    logLevel: "off",
    font: {
      loadSystemFonts: false,
      // What a browser starts from: an `em` and a text without a size depend on it.
      defaultFontSize: 16,
      fontFiles: text.trim() ? FACES : [],
      defaultFontFamily: family,
      serifFamily: family,
      sansSerifFamily: family,
      monospaceFamily: family,
    },
  } as const;
  try {
    if (switches.length) {
      const marked = new Resvg(edited(svg, [...checked.edits, ...switches]), options).toString();
      if (!(await fallbacksShow(marked, switches.length)))
        return { refused: "unsupported_content" };
    }
    svg = edited(svg, checked.edits);
    const { width, height } = new Resvg(svg, options);
    const longest = Math.max(width, height);
    const edge = Math.round(Math.min(maxEdge, Math.max(longest, SVG_RASTER_LIMITS.minLongEdge)));
    const sized = {
      ...options,
      fitTo: { mode: width >= height ? "width" : "height", value: edge },
    } as const;
    // The renderer's own `innerBBox()` leaves out the transform of a group, so it calls a moved drawing empty.
    if (!leavesMark(new Resvg(svg, { ...sized, background: undefined })))
      return { refused: "empty" };
    const image = new Resvg(svg, sized).render();
    return { png: image.asPng(), width: image.width, height: image.height };
  } catch {
    return { refused: "malformed" };
  }
}
