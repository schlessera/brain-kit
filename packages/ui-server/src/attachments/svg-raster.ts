import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Font } from "fontkit";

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

/** Refuses what cannot be drawn safely or faithfully; returns the text and the embedded pictures it would draw, and what `checkCss` does. */
async function check(
  svg: string,
): Promise<{ text: string; pictures: Set<string>; unusual: boolean }> {
  const { SaxesParser } = await import("saxes");
  const parser = new SaxesParser({ xmlns: true });
  const open: string[] = [];
  let elements = 0;
  let drawnText = "";
  let textDepth = 0;
  let sheet = "";
  const pictures = new Set<string>();
  let unusual = false;
  const inside = (css: string) => {
    if (checkCss(css)) unusual = true;
  };
  parser.on("error", () => {
    throw new Refused("malformed");
  });
  // An internal subset can define entities, which the renderer would expand.
  parser.on("doctype", (doctype) => {
    if (doctype.includes("[")) throw new Refused("entities");
  });
  // A style sheet beside the document is not read. After the root the instruction means nothing.
  parser.on("processinginstruction", ({ target, body }) => {
    if (elements || target !== "xml-stylesheet") return;
    const href = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(body);
    if (!(href?.[1] ?? href?.[2] ?? "").trim().startsWith("#"))
      throw new Refused("external_reference");
  });
  parser.on("opentag", (tag) => {
    if (open.length === 0 && (tag.local !== "svg" || tag.uri !== SVG_NAMESPACE))
      throw new Refused("malformed");
    if (++elements > SVG_RASTER_LIMITS.elements || open.length >= SVG_RASTER_LIMITS.depth)
      throw new Refused("too_large");
    // HTML inside an SVG is not drawn. A `switch` has something else to show in its place.
    if (tag.local === "foreignObject" && open.at(-1) !== "switch")
      throw new Refused("unsupported_content");
    // An animation can set a link as well as a colour.
    const setsLink = /(?:^|:)href$/.test(tag.attributes.attributeName?.value.trim() ?? "");
    for (const attribute of Object.values(tag.attributes)) {
      if (attribute.uri === "" && CSS_ATTRIBUTES.has(attribute.local)) {
        inside(attribute.value);
        const targets = setsLink ? attribute.value.split(";") : [];
        if (targets.some((target) => target.trim() && !target.trim().startsWith("#")))
          throw new Refused("external_reference");
      }
      if (attribute.local !== "href" || tag.local === "a") continue;
      const target = attribute.value.trim();
      if (target.startsWith("#")) continue;
      if (tag.local !== "image" || !EMBEDDED_RASTER.test(target))
        throw new Refused("external_reference");
      pictures.add(attribute.value);
    }
    open.push(tag.local);
    if (tag.local === "text") textDepth++;
  });
  parser.on("closetag", (tag) => {
    open.pop();
    if (tag.local === "text") textDepth--;
    if (tag.local !== "style") return;
    inside(sheet);
    sheet = "";
  });
  const take = (text: string) => {
    if (textDepth > 0) drawnText += text;
    if (open.at(-1) === "style") sheet += text;
  };
  parser.on("text", take);
  parser.on("cdata", take);
  parser.write(svg).close();
  return { text: drawnText, pictures, unusual };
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
  const { pixels } = alone(width!, height!, size).render();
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
  let text: string;
  let pictures: Set<string>;
  try {
    let checked = await check(svg);
    if (checked.unusual) {
      svg = svg.replace(QUOTED_FRAGMENT, "url($1)");
      checked = await check(svg);
      if (checked.unusual) return { refused: "unsupported_content" };
    }
    ({ text, pictures } = checked);
  } catch (error) {
    if (error instanceof Refused) return { refused: error.reason };
    return { refused: "malformed" };
  }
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
      fontFiles: text.trim() ? FACES : [],
      defaultFontFamily: family,
      serifFamily: family,
      sansSerifFamily: family,
      monospaceFamily: family,
    },
  } as const;
  try {
    const { width, height } = new Resvg(svg, options);
    const longest = Math.max(width, height);
    const edge = Math.round(Math.min(maxEdge, Math.max(longest, SVG_RASTER_LIMITS.minLongEdge)));
    const drawing = new Resvg(svg, {
      ...options,
      fitTo: { mode: width >= height ? "width" : "height", value: edge },
    });
    if (!drawing.innerBBox()) return { refused: "empty" };
    const image = drawing.render();
    return { png: image.asPng(), width: image.width, height: image.height };
  } catch {
    return { refused: "malformed" };
  }
}
