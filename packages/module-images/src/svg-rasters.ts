/**
 * Re-encodes the raster layers of a generated SVG (#5857), so a layered SVG
 * is a fraction of the size the provider sent without a visible change.
 *
 * Measured on a live 4K Nano Banana 3 layered SVG (2026-12-10): 18.3 MB, of
 * which the rasters were all but 53 KB. Two causes, both general:
 * - An RGBA PNG keeps full colour under its fully transparent pixels, where
 *   nothing ever shows it. Zeroing that colour changes no visible pixel and
 *   took one layer from 6.1 MB to 1.1 MB, another from 4.5 MB to 30 KB.
 * - A photographic layer arrives as a high-quality JPEG or a PNG, both far
 *   larger than a lossy encoding nobody can tell apart from them.
 *
 * Every decision follows from the raster's own pixels, never from where it
 * sits, how large it is drawn or which provider sent it:
 * - Every raster is re-encoded losslessly first: hidden colour zeroed, an
 *   alpha channel that is opaque everywhere dropped, then lossless WebP.
 * - A raster is "precise" when much of its opaque area is flat: text, line
 *   art, user-interface pictures and flat illustration, where a lossy codec
 *   leaves ringing and colour fringes beside every edge that show as soon as
 *   the SVG is zoomed. Precise rasters stay lossless.
 * - Only a texture-like raster (a photograph, painted texture, a cutout of
 *   either) may go lossy, as WebP, and only when no visible pixel's luma moves
 *   past a visibility threshold that grows with the local contrast.
 * - A raster keeps the smallest encoding that qualifies, or its own bytes when
 *   nothing is smaller. Its pixel dimensions never change: an SVG is generated
 *   so it can be drawn at any size, and resampling is ruled out (2026-12-10).
 *
 * The calibration behind the two thresholds (ten rasters: text, line art, a
 * UI picture, a flat illustration, a photograph and five live SVG layers) is
 * in the PR that added this file. Flat share split the classes at 62-92% for
 * precise content and at most 18% for texture; WebP at quality 90 kept every
 * texture raster's luma within 8 levels plus local contrast, and was
 * indistinguishable at 6x zoom on the worst window of each.
 *
 * WebP is allowed inside generated SVGs (maintainer, 2026-12-10). SVG 2
 * requires viewers to read only PNG and JPEG, so a viewer outside the browser
 * may show a WebP layer blank; every current browser reads it.
 *
 * A Google raster carries a signed C2PA manifest bound to its exact bytes,
 * which any re-encode invalidates. When one is dropped, the SVG gains an
 * unsigned `<metadata>` statement that it is AI-generated (maintainer,
 * 2026-12-10).
 */

import { decodePngRgba, encodePng, pngChunks } from "./png.js";
import { rasterLayers, staticSvgProblem, type RasterLayer } from "./svg.js";

/** A raster larger than this many pixels is left as it is, bounding memory. */
export const MAX_RASTER_PIXELS = 33_554_432;

/**
 * A raster whose opaque interior has at least this share of flat pixels
 * (3x3 luma standard deviation below 1) is precise and stays lossless.
 */
const PRECISE_FLAT_SHARE = 0.3;

/** Below this many opaque interior pixels there is no texture to judge: precise. */
const MIN_INTERIOR = 64;

/** Lossy WebP qualities, tried in order; the first that passes the gate is kept. */
const LOSSY_QUALITIES = [90, 95];

/** A visible pixel may move this many luma (or alpha) levels plus its local contrast. */
const VISIBLE_LEVELS = 8;

/** PNG chunks that change how a pixel's colour is read. */
const COLOUR_CHUNKS = new Set(["iCCP", "gAMA", "cHRM", "cICP", "mDCV", "cLLI", "sRGB"]);

type ImageCtor = typeof Bun.Image;

export interface RasterPassOptions {
  /** The model that drew the picture, for the provenance statement. */
  model: string;
  /** Who runs the model, as the user knows them (`Google`, `OpenAI`). */
  provider: string;
  /** The day it was generated, `YYYY-MM-DD`. */
  date: string;
  /** `Bun.Image`, or undefined where this Bun has none (before 1.3.14). Tests inject it. */
  image?: ImageCtor;
}

export interface RasterPassResult {
  svg: string;
  /** What happened to the rasters, for the result's note; undefined when there were none. */
  note?: string;
}

/** What the source bytes say about themselves, before any decoding. */
interface SourceFacts {
  exif: boolean;
  /** A colour profile or gamma that a re-encode through `Bun.Image` might not carry. */
  colourManaged: boolean;
  /** PNG chunks to copy into a PNG re-encode. */
  colourChunks: { type: string; data: Uint8Array }[];
  credentials: boolean;
  sixteenBit: boolean;
}

/**
 * `text`, a checked static SVG, with its raster layers re-encoded and dated
 * today. The result is checked again: should a re-encode ever leave something
 * the check refuses, the checked original is kept.
 */
export async function smallerRasters(
  text: string,
  by: { model: string; provider: string },
): Promise<RasterPassResult> {
  const result = await optimizeSvgRasters(text, {
    ...by,
    date: new Date().toISOString().slice(0, 10),
  });
  return staticSvgProblem(result.svg) === undefined ? result : { svg: text };
}

/** Re-encode every raster layer of a checked, static `svg`. */
export async function optimizeSvgRasters(
  svg: string,
  options: RasterPassOptions,
): Promise<RasterPassResult> {
  const layers = rasterLayers(svg);
  if (layers.length === 0) return { svg };
  const Image =
    "image" in options ? options.image : (globalThis.Bun?.Image as ImageCtor | undefined);
  if (typeof Image !== "function") {
    return {
      svg,
      note: "embedded images not re-encoded: this needs Bun 1.3.14 or later",
    };
  }
  let out = "";
  let at = 0;
  let before = 0;
  let after = 0;
  let droppedCredentials = false;
  for (const layer of layers) {
    const bytes = Uint8Array.from(Buffer.from(layer.base64, "base64"));
    const better = await reencode(bytes, layer.type, Image);
    before += bytes.byteLength;
    out += svg.slice(at, layer.start);
    if (better) {
      out += `data:${better.mime};base64,${Buffer.from(better.data).toString("base64")}`;
      after += better.data.byteLength;
      droppedCredentials ||= better.credentials;
    } else {
      out += svg.slice(layer.start, layer.end);
      after += bytes.byteLength;
    }
    at = layer.end;
  }
  out += svg.slice(at);
  if (after >= before) return { svg };
  if (droppedCredentials) out = withProvenance(out, options);
  return {
    svg: out,
    note: `embedded images re-encoded: ${megabytes(before)} to ${megabytes(after)}`,
  };
}

function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(bytes < 100_000 ? 2 : 1)} MB`;
}

const XML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

/**
 * `svg` with an unsigned statement of where it came from, just inside its
 * root element: the C2PA manifests its layers carried are gone.
 */
function withProvenance(svg: string, options: RasterPassOptions): string {
  const root = /<\s*svg\b[^<>]*>/i.exec(svg);
  if (!root) return svg;
  const escape = (text: string) => text.replace(/[&<>]/g, (c) => XML_ESCAPES[c]);
  const statement =
    `Generated by an AI image model (${escape(options.provider)} ${escape(options.model)}) ` +
    `through brain image on ${escape(options.date)}. ` +
    "IPTC digital source type: trainedAlgorithmicMedia. " +
    "Its raster layers were re-encoded to save space, which removed the C2PA content credentials they carried.";
  const end = root.index + root[0].length;
  return `${svg.slice(0, end)}<metadata>${statement}</metadata>${svg.slice(end)}`;
}

/** The smaller encoding `bytes` qualifies for, or null to keep it as it is. */
async function reencode(
  bytes: Uint8Array,
  type: RasterLayer["type"],
  Image: ImageCtor,
): Promise<{ data: Uint8Array; mime: string; credentials: boolean } | null> {
  const facts = inspect(bytes, type);
  // EXIF may rotate the picture where it is drawn, and a re-encode would not
  // carry it. A JPEG or WebP profile has no PNG chunk to travel in.
  if (!facts || facts.exif || facts.sixteenBit) return null;
  if (facts.colourManaged && type !== "png") return null;

  let pixels: { width: number; height: number; rgba: Uint8Array };
  try {
    const { width, height } = await new Image(bytes).metadata();
    if (width * height > MAX_RASTER_PIXELS) return null;
    pixels = decodePngRgba(await new Image(bytes).png({ compressionLevel: 0 }).bytes());
  } catch {
    // A raster this Bun cannot decode, or one this module cannot read back,
    // is written as it came.
    return null;
  }
  const { width, height, rgba } = pixels;
  let opaque = true;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] === 0) rgba[i - 3] = rgba[i - 2] = rgba[i - 1] = 0;
    if (rgba[i] !== 255) opaque = false;
  }
  const channels = opaque ? 3 : 4;
  const visible = opaque ? dropAlpha(rgba) : rgba;

  const candidates: { data: Uint8Array; mime: string }[] = [];
  if (facts.colourManaged) {
    // Only a PNG written here is sure to carry the colour chunks.
    candidates.push({
      data: encodePng(width, height, visible, channels, { extra: facts.colourChunks }),
      mime: "image/png",
    });
  } else {
    const base = encodePng(width, height, visible, channels, { fast: true });
    candidates.push({
      data: await new Image(base).webp({ lossless: true }).bytes(),
      mime: "image/webp",
    });
    const luma = premultipliedLuma(rgba);
    const contrast = localContrast(luma, width, height);
    if (textureLike(rgba, contrast, width, height)) {
      for (const quality of LOSSY_QUALITIES) {
        const lossy = await new Image(base).webp({ quality }).bytes();
        let decoded: Uint8Array;
        try {
          decoded = decodePngRgba(await new Image(lossy).png({ compressionLevel: 0 }).bytes()).rgba;
        } catch {
          break;
        }
        if (decoded.length === rgba.length && invisible(rgba, luma, contrast, decoded)) {
          candidates.push({ data: lossy, mime: "image/webp" });
          break;
        }
      }
    }
  }
  const best = candidates.reduce((a, b) => (b.data.byteLength < a.data.byteLength ? b : a));
  if (best.data.byteLength >= bytes.byteLength) return null;
  return { ...best, credentials: facts.credentials };
}

function dropAlpha(rgba: Uint8Array): Uint8Array {
  const rgb = new Uint8Array((rgba.length / 4) * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    rgb[j] = rgba[i];
    rgb[j + 1] = rgba[i + 1];
    rgb[j + 2] = rgba[i + 2];
  }
  return rgb;
}

/** Each pixel's luma as it is drawn: colour times alpha, so over black. */
function premultipliedLuma(rgba: Uint8Array): Float32Array {
  const luma = new Float32Array(rgba.length / 4);
  for (let i = 0; i < luma.length; i++) {
    const a = rgba[i * 4 + 3] / 255;
    luma[i] = a * (0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2]);
  }
  return luma;
}

/** The standard deviation of each pixel's 3x3 neighbourhood, edges clamped. */
function localContrast(luma: Float32Array, width: number, height: number): Float32Array {
  const out = new Float32Array(luma.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      let squares = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const row = Math.min(height - 1, Math.max(0, y + dy)) * width;
        for (let dx = -1; dx <= 1; dx++) {
          const v = luma[row + Math.min(width - 1, Math.max(0, x + dx))];
          sum += v;
          squares += v * v;
        }
      }
      out[y * width + x] = Math.sqrt(Math.max(0, squares / 9 - (sum / 9) ** 2));
    }
  }
  return out;
}

/**
 * Whether the raster is texture: of its opaque interior (pixels whose whole
 * 3x3 neighbourhood is opaque), less than `PRECISE_FLAT_SHARE` is flat.
 */
function textureLike(
  rgba: Uint8Array,
  contrast: Float32Array,
  width: number,
  height: number,
): boolean {
  let interior = 0;
  let flat = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      let opaque = true;
      for (let dy = -1; dy <= 1 && opaque; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (rgba[((y + dy) * width + x + dx) * 4 + 3] !== 255) {
            opaque = false;
            break;
          }
        }
      }
      if (!opaque) continue;
      interior++;
      if (contrast[y * width + x] < 1) flat++;
    }
  }
  return interior >= MIN_INTERIOR && flat / interior < PRECISE_FLAT_SHARE;
}

/** Whether every pixel of `decoded` stays within sight of the original. */
function invisible(
  rgba: Uint8Array,
  luma: Float32Array,
  contrast: Float32Array,
  decoded: Uint8Array,
): boolean {
  for (let i = 0; i < luma.length; i++) {
    const a = decoded[i * 4 + 3];
    if (Math.abs(a - rgba[i * 4 + 3]) > VISIBLE_LEVELS) return false;
    const y =
      (a / 255) *
      (0.299 * decoded[i * 4] + 0.587 * decoded[i * 4 + 1] + 0.114 * decoded[i * 4 + 2]);
    if (Math.abs(y - luma[i]) > VISIBLE_LEVELS + contrast[i]) return false;
  }
  return true;
}

/** What the container says: EXIF, colour management, C2PA, bit depth. Null when unreadable. */
function inspect(bytes: Uint8Array, type: RasterLayer["type"]): SourceFacts | null {
  const facts: SourceFacts = {
    exif: false,
    colourManaged: false,
    colourChunks: [],
    credentials: false,
    sixteenBit: false,
  };
  try {
    if (type === "png") {
      for (const c of pngChunks(bytes)) {
        if (c.type === "IHDR") facts.sixteenBit = c.data[8] === 16;
        if (c.type === "eXIf") facts.exif = true;
        if (c.type === "caBX") facts.credentials = true;
        if (COLOUR_CHUNKS.has(c.type)) {
          facts.colourChunks.push(c);
          // sRGB alone says what an untagged WebP is taken to be anyway.
          if (c.type !== "sRGB") facts.colourManaged = true;
        }
      }
    } else if (type === "jpeg") {
      for (const [marker, payload] of jpegSegments(bytes)) {
        if (marker === 0xe1 && startsWith(payload, "Exif\0")) facts.exif = true;
        if (marker === 0xe2 && startsWith(payload, "ICC_PROFILE\0")) facts.colourManaged = true;
        if (marker === 0xeb && startsWith(payload, "JP")) facts.credentials = true;
      }
    } else {
      for (const [fourcc] of riffChunks(bytes)) {
        if (fourcc === "EXIF") facts.exif = true;
        if (fourcc === "ICCP") facts.colourManaged = true;
        if (fourcc === "C2PA") facts.credentials = true;
      }
    }
  } catch {
    return null;
  }
  return facts;
}

function startsWith(bytes: Uint8Array, text: string): boolean {
  if (bytes.length < text.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[i] !== text.charCodeAt(i)) return false;
  return true;
}

/** A JPEG's marker segments up to the start of scan, as [marker, payload]. */
function jpegSegments(bytes: Uint8Array): [number, Uint8Array][] {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error("not a JPEG");
  const out: [number, Uint8Array][] = [];
  for (let at = 2; at + 4 <= bytes.length;) {
    if (bytes[at] !== 0xff) throw new Error("a JPEG marker out of place");
    const marker = bytes[at + 1];
    if (marker === 0xda) break;
    const length = (bytes[at + 2] << 8) | bytes[at + 3];
    out.push([marker, bytes.subarray(at + 4, at + 2 + length)]);
    at += 2 + length;
  }
  return out;
}

/** A WebP's RIFF chunks, as [fourcc, payload]. */
function riffChunks(bytes: Uint8Array): [string, Uint8Array][] {
  if (!startsWith(bytes, "RIFF") || String.fromCharCode(...bytes.subarray(8, 12)) !== "WEBP") {
    throw new Error("not a WebP");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: [string, Uint8Array][] = [];
  for (let at = 12; at + 8 <= bytes.length;) {
    const fourcc = String.fromCharCode(...bytes.subarray(at, at + 4));
    const length = view.getUint32(at + 4, true);
    out.push([fourcc, bytes.subarray(at + 8, at + 8 + length)]);
    at += 8 + length + (length & 1);
  }
  return out;
}
