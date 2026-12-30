import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Font } from "fontkit";
import type { SaxesTagNS } from "saxes";
import { cascade, type StyledElement } from "./svg-cascade.js";
import {
  isBlankNone,
  isDrawn,
  newFidelity,
  readAttribute,
  readSheet,
  turns,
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
  /** Its opening tag and, of a `switch`, the child a browser shows. */
  tag: { from: number; to: number };
  /** Its place among the elements, and its name. */
  at: number;
  id?: string;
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
function resolves(
  references: LocalReference[],
  ids: Map<string, string | null>,
  stops: Map<string, number>,
): boolean {
  return references.every(({ id, of, fallback }) => {
    const element = ids.get(id);
    // A gradient without a stop is no paint: a browser takes the colour beside it.
    if (fallback && stops.get(id) === 0) return false;
    // Twice: a browser takes the first, the renderer the last.
    if (element === null) return false;
    // Without the filter the renderer leaves the whole element out. Any other missing part is nothing to both.
    if (element === undefined) return !of.includes("filter");
    return of.length === 0 || of.includes(element);
  });
}

/** The attributes of an opening tag, each with the space before it. The parser has read the tag already. */
function* attributesOf(svg: string, { from, to }: { from: number; to: number }) {
  const tag = svg.slice(from, to);
  const attribute = /\s+([^\s=]+)\s*=\s*(?:"[^"]*"|'[^']*')/gy;
  attribute.lastIndex = /^<[^\s/>]+/.exec(tag)![0].length;
  for (const { 0: text, 1: name, index } of tag.matchAll(attribute))
    yield { name: name!, from: from + index, to: from + index + text.length };
}
/** A blank one of these is not the same as none. */
const NOT_BLANK = new Set(
  "class id lang media requiredExtensions style systemLanguage type".split(" "),
);
/** A filter with one of these shows which way it is turned. */
const DIRECTED = /^fe(?:DropShadow|Flood|Morphology|Offset)$/;
/** What a share of a window can be given for. */
const MEASURED = "x y width height cx cy r rx ry x1 y1 x2 y2 stroke-width".split(" ");
/** They have no place in the drawing of their own: a condition that does not hold takes them away for the renderer. */
const NAMED_ONLY =
  /^(?:clipPath|cursor|filter|linearGradient|marker|mask|pattern|radialGradient|symbol)$/;

/** Whether a filter shows less than the box of what it is on: the renderer cuts that before the filter, a browser after. */
function crops(has: (name: string) => string | undefined): boolean {
  if (has("filterUnits") === "userSpaceOnUse") return false;
  const share = (name: string, absent: number) => {
    const value = has(name);
    return value === undefined ? absent : parseFloat(value) / (value.includes("%") ? 100 : 1);
  };
  return [
    ["x", "width"],
    ["y", "height"],
  ].some(([start, size]) => {
    const from = share(start!, -0.1);
    return from > 0 || from + share(size!, 1.2) < 1;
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
  const elementsOf: StyledElement[] = [];
  /** The stops of each gradient. */
  const stops = new Map<string, number>();
  const boxed = new Set<string>();
  const patterns = new Set<string>();
  const directed = new Set<string>();
  /** The document says how large it is. Otherwise the renderer measures shares by a window of its own. */
  let sized = true;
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
    const styled: StyledElement = {
      local: own ? tag.local : "",
      parent: parent?.at ?? -1,
      classes: [],
      attributes: [],
      style: [],
    };
    const blank = new Set<string>();
    for (const attribute of Object.values(tag.attributes)) {
      if (attribute.uri === "" && CSS_ATTRIBUTES.has(attribute.local)) {
        inside(attribute.value);
        const targets = setsLink ? attribute.value.split(";") : [];
        if (targets.some((target) => target.trim() && !target.trim().startsWith("#")))
          throw new Refused("external_reference");
      }
      if (own && attribute.uri === "") {
        const { local: name, value } = attribute;
        if (value.trim() || NOT_BLANK.has(name)) {
          const styles = readAttribute(tag.local, name, value, seen, !parent);
          if (name === "style") styled.style = styles;
          else styled.attributes.push(...styles);
        } else if (isBlankNone(tag.local, name)) blank.add(name);
        else seen.lost = true;
      }
      if (attribute.local !== "href" || tag.local === "a") continue;
      const target = attribute.value.trim();
      if (target.startsWith("#")) {
        if (/[%\s]/.test(attribute.value)) seen.lost = true;
        const of = tag.local === "textPath" ? ["path"] : [];
        seen.references.push({ id: target.slice(1), of });
        if (tag.local === "use") styled.uses = target.slice(1);
        continue;
      }
      if (tag.local !== "image" || !EMBEDDED_RASTER.test(target))
        throw new Refused("external_reference");
      pictures.add(attribute.value);
    }
    if (own) {
      const has = (name: string) => (blank.has(name) ? undefined : tag.attributes[name]?.value);
      const id = has("id") ?? has("xml:id");
      // The renderer takes an `xml:id` for an `id`.
      if (id) ids.set(id, ids.has(id) || has("id") === undefined ? null : tag.local);
      styled.id = id;
      styled.classes = (has("class") ?? "").split(/\s+/).filter(Boolean);
      if (id && tag.local.endsWith("Gradient")) stops.set(id, 0);
      if (tag.local === "stop" && parent?.id) stops.set(parent.id, (stops.get(parent.id) ?? 0) + 1);
      const byBox = (name: string) => has(name) === "objectBoundingBox";
      if (id && (byBox("clipPathUnits") || byBox("maskContentUnits"))) boxed.add(id);
      if (id && tag.local === "pattern") patterns.add(id);
      const measured = ["x", "y", "width", "height"].some((name) => has(name) !== undefined);
      const uneven = /\d[\s,]+\S/.test(has("stdDeviation") ?? "");
      if (
        parent?.id &&
        parent.local === "filter" &&
        (DIRECTED.test(tag.local) || measured || uneven)
      )
        directed.add(parent.id);
      const line = tag.local === "path" ? (has("d") ?? "") : "";
      styled.closed = /z/i.test(line);
      styled.arcs = /a/i.test(line);
      styled.shifted = has("textLength") !== undefined || /[1-9]/.test(has("dx") ?? "");
      styled.turned = turns(has("transform") ?? has("patternTransform") ?? "");
      styled.relative = MEASURED.some((name) => has(name)?.includes("%"));
      if (!parent && has("viewBox") === undefined)
        sized = [has("width"), has("height")].every((one) => one && !one.includes("%"));
      const links = Object.values(tag.attributes).filter(({ local }) => local === "href");
      const sheetFor = [has("media")?.trim() || "all", has("type") ?? "text/css"].join(" ");
      if (
        ANIMATION.test(tag.local) ||
        !isDrawn(tag.local) ||
        (NAMED_ONLY.test(tag.local) && !conditionsHold(tag)) ||
        links.some(({ value }) => value !== links[0]!.value) ||
        (tag.local === "style" && !/^(?:all|screen) text\/css$/.test(sheetFor)) ||
        // The renderer leaves out a picture of which it is not told both.
        (tag.local === "image" && !(has("width")?.trim() && has("height")?.trim())) ||
        (tag.local === "textPath" && has("path") !== undefined) ||
        // A browser does not follow it.
        (tag.local === "filter" && (links.length > 0 || crops(has))) ||
        (!parent && has("transform") !== undefined)
      )
        seen.lost = true;
      scaledDashes ||= has("pathLength") !== undefined;
      // A browser takes a blank one as absent, the renderer as a value.
      // Browsers ignore `requiredFeatures`. The renderer skips an element that names a feature it does not know.
      if (has("requiredFeatures") !== undefined) blank.add("requiredFeatures");
      if (blank.size)
        for (const { name, from, to } of attributesOf(svg, source))
          if (blank.delete(name)) edits.push({ from, to, text: "" });
      if (blank.size) throw new Refused("unsupported_content");
      if (choice && choice.shows === undefined && conditionsHold(tag)) {
        choice.shows = tag.local;
        if (tag.local === "foreignObject")
          switches.push(markSwitch(svg, choice.tag, switches.length));
        else if (!SHOWN.has(tag.local)) seen.lost = true;
      }
    } else if (tag.local === "style") seen.lost = true;
    open.push({
      local: tag.local,
      uri: tag.uri,
      tag: source,
      at: elementsOf.push(styled) - 1,
      id: styled.id,
    });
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
    // An attribute was taken out that a rule could ask for.
    (seen.asksAttributes && edits.length > 0) ||
    (!sized && elementsOf.some(({ relative }) => relative)) ||
    !resolves(seen.references, ids, stops)
  )
    seen.lost = true;
  if (!seen.lost) {
    // One without a stop can have those of another.
    const few = [...stops].filter(([, count]) => count < 2);
    const flat = new Set(few.some(([, count]) => count === 1) ? few.map(([id]) => id) : []);
    const landed = cascade(elementsOf, seen.rules, { boxed, patterns, flat, directed });
    if (landed === "long") throw new Refused("too_large");
    seen.lost = landed === "lost";
  }
  return { ...seen, text: drawnText, pictures, unusual, edits, switches };
}

/** Gives a `switch` the n-th mark, in place of an opacity of its own. */
function markSwitch(svg: string, tag: { from: number; to: number }, n: number): Edit {
  const text = ` opacity="${markOf(n)}"`;
  for (const { name, from, to } of attributesOf(svg, tag))
    if (name === "opacity") return { from, to, text };
  return { from: tag.to - 1, to: tag.to - 1, text };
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
    let image = new Resvg(svg, sized).render();
    if (checked.blends) {
      // Drawn on nothing first, then laid on white: a browser blends the parts with each other only.
      const { width, height } = image;
      const png = new Resvg(svg, { ...sized, background: undefined }).render().asPng();
      image = new Resvg(
        `<svg xmlns="${SVG_NAMESPACE}" width="${width}" height="${height}"><image width="${width}" height="${height}" href="data:image/png;base64,${png.toString("base64")}"/></svg>`,
        { background: "#fff", logLevel: "off", font: { loadSystemFonts: false } },
      ).render();
    }
    return { png: image.asPng(), width: image.width, height: image.height };
  } catch {
    return { refused: "malformed" };
  }
}
