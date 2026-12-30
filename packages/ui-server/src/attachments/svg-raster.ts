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

/** A picture carried in the document itself: the only thing an SVG reference may name besides a fragment. */
const EMBEDDED_RASTER = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i;

class Refused extends Error {
  constructor(readonly reason: SvgRasterRefusal) {
    super(reason);
  }
}

/** Refuses what cannot be drawn safely or faithfully; returns the text it would draw. */
async function check(svg: string): Promise<string> {
  const { SaxesParser } = await import("saxes");
  const parser = new SaxesParser({ xmlns: true });
  const open: string[] = [];
  let elements = 0;
  let drawnText = "";
  let textDepth = 0;
  parser.on("error", () => {
    throw new Refused("malformed");
  });
  // An internal subset can define entities, which the renderer would expand.
  parser.on("doctype", (doctype) => {
    if (doctype.includes("[")) throw new Refused("entities");
  });
  parser.on("opentag", (tag) => {
    if (open.length === 0 && (tag.local !== "svg" || tag.uri !== SVG_NAMESPACE))
      throw new Refused("malformed");
    if (++elements > SVG_RASTER_LIMITS.elements || open.length >= SVG_RASTER_LIMITS.depth)
      throw new Refused("too_large");
    // HTML inside an SVG is not drawn. A `switch` has something else to show in its place.
    if (tag.local === "foreignObject" && open.at(-1) !== "switch")
      throw new Refused("unsupported_content");
    for (const attribute of Object.values(tag.attributes)) {
      if (attribute.local !== "href" || tag.local === "a") continue;
      const target = attribute.value.trim();
      if (!target.startsWith("#") && !(tag.local === "image" && EMBEDDED_RASTER.test(target)))
        throw new Refused("external_reference");
    }
    open.push(tag.local);
    if (tag.local === "text") textDepth++;
  });
  parser.on("closetag", (tag) => {
    open.pop();
    if (tag.local === "text") textDepth--;
  });
  const take = (text: string) => {
    if (textDepth > 0) drawnText += text;
  };
  parser.on("text", take);
  parser.on("cdata", take);
  parser.write(svg).close();
  return drawnText;
}

/**
 * Draw `svg` on white, its longest edge between `SVG_RASTER_LIMITS.minLongEdge`
 * and `maxEdge`. Text is set in the bundled IBM Plex Sans whatever font it
 * names, and refused when that font lacks a letter of it.
 */
export async function rasterizeSvg(svg: string, maxEdge: number): Promise<SvgRaster> {
  if (Buffer.byteLength(svg) > SVG_RASTER_LIMITS.bytes) return { refused: "too_large" };
  let text: string;
  try {
    text = await check(svg);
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
