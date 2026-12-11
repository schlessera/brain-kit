/**
 * Just enough PNG, on `node:zlib` with no dependency, for two jobs: turning
 * an alpha mask into Nano Banana 3's binary mask (#5786), which reads each
 * pixel's alpha and writes an 8-bit grayscale image; and re-encoding an SVG's
 * raster layers (#5857), which reads every pixel as RGBA and writes RGB or
 * RGBA.
 *
 * The reader takes every colour type (gray, RGB, palette, gray+alpha, RGBA)
 * at every bit depth the PNG specification allows, with `tRNS`
 * transparency. It refuses an interlaced (Adam7) file rather than reading it
 * wrongly. A pixel with no alpha information is opaque.
 */

import { deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
/** Channels per pixel, by colour type. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
/** A mask is read in full; this bounds the inflated pixel data. */
const MAX_PIXELS = 67_108_864;

export class PngError extends Error {}

interface Chunk {
  type: string;
  data: Uint8Array;
}

function chunks(png: Uint8Array): Chunk[] {
  if (png.length < 8 || SIGNATURE.some((byte, i) => png[i] !== byte)) {
    throw new PngError("not a PNG");
  }
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const out: Chunk[] = [];
  for (let at = 8; at + 12 <= png.length;) {
    const length = view.getUint32(at);
    if (at + 12 + length > png.length) throw new PngError("a truncated chunk");
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    out.push({ type, data: png.subarray(at + 8, at + 8 + length) });
    at += 12 + length;
    if (type === "IEND") break;
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Undo the per-row filters in place; `bpp` is whole bytes per pixel, at least 1. */
function unfilter(raw: Uint8Array, rowBytes: number, height: number, bpp: number): Uint8Array {
  const out = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)];
    const line = raw.subarray(y * (rowBytes + 1) + 1, (y + 1) * (rowBytes + 1));
    const row = y * rowBytes;
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= bpp ? out[row + x - bpp] : 0;
      const b = y > 0 ? out[row - rowBytes + x] : 0;
      const c = x >= bpp && y > 0 ? out[row - rowBytes + x - bpp] : 0;
      const value =
        filter === 0
          ? line[x]
          : filter === 1
            ? line[x] + a
            : filter === 2
              ? line[x] + b
              : filter === 3
                ? line[x] + ((a + b) >> 1)
                : filter === 4
                  ? line[x] + paeth(a, b, c)
                  : -1;
      if (value < 0) throw new PngError(`an unknown row filter ${filter}`);
      out[row + x] = value & 0xff;
    }
  }
  return out;
}

/** A PNG's header and unfiltered rows, with a reader for one sample. */
function readPng(png: Uint8Array, interlaced: string) {
  const all = chunks(png);
  const header = all.find((c) => c.type === "IHDR");
  if (!header || header.data.length < 13) throw new PngError("no IHDR chunk");
  const ihdr = new DataView(header.data.buffer, header.data.byteOffset, 13);
  const width = ihdr.getUint32(0);
  const height = ihdr.getUint32(4);
  const depth = header.data[8];
  const colorType = header.data[9];
  const channels = CHANNELS[colorType];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth)) {
    throw new PngError(`an unsupported colour type ${colorType} at ${depth} bits`);
  }
  if (header.data[12] !== 0) throw new PngError(interlaced);
  if (width === 0 || height === 0 || width * height > MAX_PIXELS) {
    throw new PngError(`an image of ${width}x${height}`);
  }
  const rowBytes = Math.ceil((width * channels * depth) / 8);
  const compressed = Buffer.concat(all.filter((c) => c.type === "IDAT").map((c) => c.data));
  let raw: Uint8Array;
  try {
    raw = inflateSync(compressed, { maxOutputLength: (rowBytes + 1) * height });
  } catch {
    throw new PngError("pixel data that does not inflate");
  }
  if (raw.length !== (rowBytes + 1) * height) throw new PngError("pixel data of the wrong length");
  const pixels = unfilter(raw, rowBytes, height, Math.max(1, (channels * depth) >> 3));

  const sample = (row: number, index: number): number => {
    // The `index`-th sample of the row, scaled to 0-255 for 1-8 bit depths
    // and kept raw (0-65535) for 16.
    if (depth === 16) return (pixels[row + index * 2] << 8) | pixels[row + index * 2 + 1];
    if (depth === 8) return pixels[row + index];
    const perByte = 8 / depth;
    const byte = pixels[row + Math.floor(index / perByte)];
    const shift = 8 - depth * ((index % perByte) + 1);
    return (byte >> shift) & ((1 << depth) - 1);
  };
  return { all, width, height, depth, colorType, channels, rowBytes, pixels, sample };
}

/** Each pixel's alpha, 0-255, row by row. */
export function decodePngAlpha(png: Uint8Array): {
  width: number;
  height: number;
  alpha: Uint8Array;
} {
  const { all, width, height, depth, colorType, channels, rowBytes, sample } = readPng(
    png,
    "an interlaced PNG; save the mask without interlacing",
  );
  const trns = all.find((c) => c.type === "tRNS")?.data;
  const alpha = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const first = x * channels;
      let a = 255;
      if (colorType === 6 || colorType === 4) {
        const value = sample(row, first + channels - 1);
        // Only a zero sample is fully transparent: a 16-bit alpha below 256
        // keeps a non-zero 8-bit value instead of truncating to 0.
        a = depth === 16 ? (value === 0 ? 0 : Math.max(1, value >> 8)) : value;
      } else if (colorType === 3) {
        const index = sample(row, first);
        a = trns && index < trns.length ? trns[index] : 255;
      } else if (trns) {
        // Gray or RGB: one transparent colour, each sample a 2-byte field.
        const key = new DataView(trns.buffer, trns.byteOffset, trns.byteLength);
        let match = trns.length >= channels * 2;
        for (let c = 0; match && c < channels; c++) {
          match = sample(row, first + c) === key.getUint16(c * 2);
        }
        if (match) a = 0;
      }
      alpha[y * width + x] = a;
    }
  }
  return { width, height, alpha };
}

/** A PNG's chunks in file order, up to `IEND`. */
export function pngChunks(png: Uint8Array): { type: string; data: Uint8Array }[] {
  return chunks(png);
}

/**
 * Every pixel as 8-bit RGBA, row by row (#5857). Gray, palette and low bit
 * depths are expanded exactly, with `tRNS` transparency. A 16-bit PNG is
 * refused: narrowing it to 8 bits would not be lossless.
 */
export function decodePngRgba(png: Uint8Array): {
  width: number;
  height: number;
  rgba: Uint8Array;
} {
  // Checked before inflating: a 16-bit image is not read at all.
  if (chunks(png).find((c) => c.type === "IHDR")?.data[8] === 16) {
    throw new PngError("a 16-bit PNG");
  }
  const { all, width, height, depth, colorType, channels, rowBytes, pixels, sample } = readPng(
    png,
    "an interlaced PNG",
  );
  const rgba = new Uint8Array(width * height * 4);
  const trns = all.find((c) => c.type === "tRNS")?.data;
  if (depth === 8 && (colorType === 6 || (colorType === 2 && !trns))) {
    for (let y = 0, at = 0; y < height; y++) {
      const row = y * rowBytes;
      for (let x = 0; x < width; x++, at += 4) {
        const from = row + x * channels;
        rgba[at] = pixels[from];
        rgba[at + 1] = pixels[from + 1];
        rgba[at + 2] = pixels[from + 2];
        rgba[at + 3] = channels === 4 ? pixels[from + 3] : 255;
      }
    }
    return { width, height, rgba };
  }
  const palette = all.find((c) => c.type === "PLTE")?.data;
  if (colorType === 3 && !palette) throw new PngError("a palette PNG with no PLTE chunk");
  const scale = 255 / ((1 << depth) - 1);
  const key = trns && new DataView(trns.buffer, trns.byteOffset, trns.byteLength);
  for (let y = 0, at = 0; y < height; y++) {
    const row = y * rowBytes;
    for (let x = 0; x < width; x++, at += 4) {
      const first = x * channels;
      if (colorType === 3) {
        const index = sample(row, first);
        if (index * 3 + 2 >= palette!.length) throw new PngError("a palette index past its PLTE");
        rgba.set(palette!.subarray(index * 3, index * 3 + 3), at);
        rgba[at + 3] = trns && index < trns.length ? trns[index] : 255;
        continue;
      }
      const color = colorType === 2 || colorType === 6 ? 3 : 1;
      for (let c = 0; c < 3; c++) {
        rgba[at + c] = Math.round(sample(row, first + (color === 3 ? c : 0)) * scale);
      }
      if (colorType === 4 || colorType === 6) {
        rgba[at + 3] = Math.round(sample(row, first + channels - 1) * scale);
        continue;
      }
      // Gray or RGB: one transparent colour, each sample a 2-byte field.
      let match = !!key && trns!.length >= channels * 2;
      for (let c = 0; match && c < channels; c++) {
        match = sample(row, first + c) === key!.getUint16(c * 2);
      }
      rgba[at + 3] = match ? 0 : 255;
    }
  }
  return { width, height, rgba };
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(Buffer.from(type, "latin1"), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** An 8-bit grayscale PNG of `pixels`, one byte per pixel, row by row. */
export function encodeGrayPng(width: number, height: number, pixels: Uint8Array): Uint8Array {
  const raw = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw.set(pixels.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr.set([8, 0, 0, 0, 0], 8);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(SIGNATURE),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", new Uint8Array()),
    ]),
  );
}

/**
 * An 8-bit RGB or RGBA PNG of `pixels`, `channels` bytes per pixel, row by
 * row (#5857). Each row takes the filter whose output has the smallest sum of
 * absolute values, libpng's heuristic, and the rows deflate at level 9.
 * `extra` chunks, such as a colour profile, go before the pixel data.
 * `fast` writes unfiltered rows at level 1, for a PNG that is only handed on
 * to another encoder.
 */
export function encodePng(
  width: number,
  height: number,
  pixels: Uint8Array,
  channels: 3 | 4,
  options: { extra?: { type: string; data: Uint8Array }[]; fast?: boolean } = {},
): Uint8Array {
  const stride = width * channels;
  const raw = new Uint8Array((stride + 1) * height);
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    if (options.fast) {
      raw.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
      continue;
    }
    const row = y * stride;
    let best = 0;
    let bestCost = Infinity;
    for (let filter = 0; filter < 5; filter++) {
      const out = trial[filter];
      let cost = 0;
      for (let x = 0; x < stride; x++) {
        const a = x >= channels ? pixels[row + x - channels] : 0;
        const b = y > 0 ? pixels[row - stride + x] : 0;
        const c = x >= channels && y > 0 ? pixels[row - stride + x - channels] : 0;
        const predicted =
          filter === 0
            ? 0
            : filter === 1
              ? a
              : filter === 2
                ? b
                : filter === 3
                  ? (a + b) >> 1
                  : paeth(a, b, c);
        const value = (pixels[row + x] - predicted) & 0xff;
        out[x] = value;
        cost += value < 128 ? value : 256 - value;
        if (cost >= bestCost) break;
      }
      if (cost < bestCost) {
        bestCost = cost;
        best = filter;
      }
    }
    // A trial abandoned early is incomplete, so the winner is filtered again.
    const target = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    raw[y * (stride + 1)] = best;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? pixels[row + x - channels] : 0;
      const b = y > 0 ? pixels[row - stride + x] : 0;
      const c = x >= channels && y > 0 ? pixels[row - stride + x - channels] : 0;
      const predicted =
        best === 0
          ? 0
          : best === 1
            ? a
            : best === 2
              ? b
              : best === 3
                ? (a + b) >> 1
                : paeth(a, b, c);
      target[x] = (pixels[row + x] - predicted) & 0xff;
    }
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr.set([8, channels === 4 ? 6 : 2, 0, 0, 0], 8);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from(SIGNATURE),
      chunk("IHDR", ihdr),
      ...(options.extra ?? []).map((c) => chunk(c.type, c.data)),
      chunk("IDAT", deflateSync(raw, { level: options.fast ? 1 : 9 })),
      chunk("IEND", new Uint8Array()),
    ]),
  );
}
