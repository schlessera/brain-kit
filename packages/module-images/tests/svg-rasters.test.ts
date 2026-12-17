// Re-encoding a generated SVG's raster layers (#5857). Every raster here is
// drawn in the test from a seeded generator, so no fixture file is involved.

import { describe, expect, test } from "bun:test";
import { decodePngRgba, encodeGrayPng, encodePng, pngChunks } from "../src/png";
import { MAX_RASTER_PIXELS, optimizeSvgRasters } from "../src/svg-rasters";
import { rasterLayers, staticSvgProblem } from "../src/svg";

const OPTIONS = { model: "gemini-nano-banana-3", provider: "Google", date: "2026-07-12" };

/** A seeded generator, so a "photograph" is the same on every run. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Paint = (x: number, y: number) => [number, number, number, number];

function rgba(width: number, height: number, paint: Paint): Uint8Array {
  const px = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) px.set(paint(x, y), (y * width + x) * 4);
  }
  return px;
}

/** Sea and sky with grain: texture, as a photograph is. */
function photograph(width = 192, height = 192, seed = 7): Uint8Array {
  const r = random(seed);
  return rgba(width, height, (x, y) => {
    const grain = () => (r() - 0.5) * 70;
    const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
    return [clamp(40 + y + grain()), clamp(90 + x / 2 + grain()), clamp(160 + grain()), 255];
  });
}

/** Ink strokes and lettering on paper: precise, as text and line art are. */
function lettering(width = 192, height = 192): Uint8Array {
  return rgba(width, height, (x, y) => {
    const stroke = (x % 24 < 2 && y % 48 < 40) || (y % 48 === 20 && x % 24 < 14);
    const badge = x > 120 && x < 180 && y > 130 && y < 170;
    if (stroke) return [20, 24, 40, 255];
    if (badge) return [232, 110, 20, 255];
    return [250, 248, 240, 255];
  });
}

const png4 = (
  w: number,
  h: number,
  px: Uint8Array,
  extra: { type: string; data: Uint8Array }[] = [],
) => encodePng(w, h, px, 4, { extra });

const svgWith = (...rasters: [string, Uint8Array][]) =>
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
  rasters
    .map(
      ([type, bytes], i) =>
        `<image x="${i}" width="50" height="50" href="data:image/${type};base64,${Buffer.from(bytes).toString("base64")}"/>`,
    )
    .join("") +
  "<text>ITHACA</text></svg>";

function layerBytes(svg: string): { type: string; bytes: Uint8Array }[] {
  return rasterLayers(svg).map((l) => ({
    type: l.type,
    bytes: Uint8Array.from(Buffer.from(l.base64, "base64")),
  }));
}

async function pixelsOf(bytes: Uint8Array) {
  return decodePngRgba(await new Bun.Image(bytes).png({ compressionLevel: 0 }).bytes());
}

function onlyLayer(svg: string) {
  const layers = layerBytes(svg);
  expect(layers).toHaveLength(1);
  return layers[0];
}

// Compare the entire frame in one pass, including alpha under every transparent pixel.
function expectPixels(
  after: ReturnType<typeof decodePngRgba>,
  width: number,
  height: number,
  expected: Uint8Array,
) {
  expect([after.width, after.height]).toEqual([width, height]);
  const mismatch = after.rgba.findIndex((byte, i) => byte !== expected[i]);
  expect(mismatch, "RASTER_VISIBLE_EXACT: first differing RGBA byte").toBe(-1);
  expect(after.rgba.length).toBe(expected.length);
}

// A small but compressible texture for tests of metadata and layer replacement.
// Keep the full-size scene for the independent quality measurement.
const sample = png4(48, 48, photograph(48, 48));

type Real = InstanceType<typeof Bun.Image>;
type WebpOptions = { quality?: number; lossless?: boolean };

/**
 * A `Bun.Image` stand-in: the real one, with `webp` or `metadata` replaced.
 * Only the calls the pass makes are forwarded.
 */
function fakeImage(over: {
  webp?: (
    real: Real,
    options: WebpOptions | undefined,
    input: Uint8Array,
  ) => {
    bytes(): Promise<Uint8Array>;
  };
  metadata?: () => Promise<{ width: number; height: number; format: "png" }>;
}): typeof Bun.Image {
  return function (input: Uint8Array) {
    const real = new Bun.Image(input);
    return {
      metadata: over.metadata ?? (() => real.metadata()),
      png: (options: object) => real.png(options),
      webp: (options?: WebpOptions) =>
        over.webp ? over.webp(real, options, input) : real.webp(options),
    };
  } as unknown as typeof Bun.Image;
}

/** The WebP bitstream chunk: `VP8 ` is lossy, `VP8L` lossless. */
const webpKind = (bytes: Uint8Array) =>
  Buffer.from(bytes)
    .subarray(12, 40)
    .toString("latin1")
    .match(/VP8[ L]/)?.[0];

describe("re-encoding an SVG's raster layers (#5857)", () => {
  test("a photograph-like layer goes lossy WebP, smaller, within sight of every pixel", async () => {
    const source = png4(192, 192, photograph());
    const result = await optimizeSvgRasters(svgWith(["png", source]), OPTIONS);
    const layer = onlyLayer(result.svg);
    expect(layer.type).toBe("webp");
    expect(webpKind(layer.bytes), "RASTER_TEXTURE_LOSSY").toBe("VP8 ");
    expect(layer.bytes.byteLength).toBeLessThan(source.byteLength);
    const before = decodePngRgba(source);
    const after = await pixelsOf(layer.bytes);
    expect([after.width, after.height], "RASTER_DIMENSIONS_KEPT").toEqual([192, 192]);
    let changed = 0;
    let worst = 0;
    for (let i = 0; i < before.rgba.length; i += 4) {
      const luma = (p: Uint8Array) => 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
      const d = Math.abs(luma(before.rgba) - luma(after.rgba));
      if (d > 0) changed++;
      worst = Math.max(worst, d);
    }
    expect(changed).toBeGreaterThan(0);
    // The gate's bound is 8 levels plus local contrast; grain this strong
    // never needs the contrast allowance to pass at 70 levels.
    expect(worst).toBeLessThan(8 + 70);
    expect(result.note).toBe(
      `embedded images re-encoded: ${(source.byteLength / 1e6).toFixed(1)} MB to ${(layer.bytes.byteLength / 1e6).toFixed(2)} MB`,
    );
  });

  test("text and line art are never written lossy", async () => {
    const px = lettering();
    const result = await optimizeSvgRasters(svgWith(["png", png4(192, 192, px)]), OPTIONS);
    const layer = onlyLayer(result.svg);
    expect(layer.type).toBe("webp");
    expect(webpKind(layer.bytes), "RASTER_PRECISE_LOSSLESS").toBe("VP8L");
    expectPixels(await pixelsOf(layer.bytes), 192, 192, px);
  });

  test("a flat picture stays lossless even where a lossy copy would pass for it", async () => {
    // Paper with one-level grain and a flat badge: lossy WebP is smaller here
    // and passes the visibility gate, so only the precise-content rule keeps
    // it lossless.
    const r = random(5);
    const grain = () => Math.floor(r() * 3) - 1;
    const px = rgba(192, 192, (x, y) =>
      x > 60 && x < 130 && y > 60 && y < 130
        ? [30, 70, 140, 255]
        : [200 + grain(), 190 + grain(), 170 + grain(), 255],
    );
    const result = await optimizeSvgRasters(svgWith(["png", png4(192, 192, px)]), OPTIONS);
    const layer = onlyLayer(result.svg);
    expect(layer.type).toBe("webp");
    expect(webpKind(layer.bytes), "RASTER_FLAT_LOSSLESS").toBe("VP8L");
    expectPixels(await pixelsOf(layer.bytes), 192, 192, px);
  });

  test("colour under fully transparent pixels is dropped, and nothing visible changes", async () => {
    const r = random(11);
    // A precise badge on a layer that is otherwise transparent, with noise
    // stored under the transparent pixels, as a provider sends it.
    const px = rgba(192, 192, (x, y) =>
      x > 40 && x < 150 && y > 60 && y < 120
        ? [200, 60, 30, x === 41 ? 128 : 255]
        : [Math.floor(r() * 256), Math.floor(r() * 256), Math.floor(r() * 256), 0],
    );
    const source = png4(192, 192, px);
    const result = await optimizeSvgRasters(svgWith(["png", source]), OPTIONS);
    const layer = onlyLayer(result.svg);
    expect(layer.bytes.byteLength, "RASTER_HIDDEN_COLOUR_DROPPED").toBeLessThan(
      source.byteLength / 10,
    );
    const expected = rgba(192, 192, (x, y) =>
      x > 40 && x < 150 && y > 60 && y < 120 ? [200, 60, 30, x === 41 ? 128 : 255] : [0, 0, 0, 0],
    );
    expectPixels(await pixelsOf(layer.bytes), 192, 192, expected);
  });

  test("a raster is never written larger than it came", async () => {
    // Every WebP of a 96-pixel-wide picture comes out one byte larger; others are real.
    const small = png4(96, 96, photograph(96, 96));
    const bloated = fakeImage({
      webp: (real, options, input) =>
        Buffer.from(input).readUInt32BE(16) === 96
          ? { bytes: async () => new Uint8Array(small.byteLength + 1) }
          : real.webp(options),
    });
    const result = await optimizeSvgRasters(svgWith(["png", sample], ["png", small]), {
      ...OPTIONS,
      image: bloated,
    });
    const layers = layerBytes(result.svg);
    expect(layers).toHaveLength(2);
    const [first, second] = layers;
    expect(second.type).toBe("png");
    expect(first.type, "the other layer still shrinks").toBe("webp");
    expect(Buffer.from(second.bytes).equals(Buffer.from(small)), "RASTER_NEVER_LARGER").toBe(true);
  });

  test("a lossy copy that changes what is seen is not used", async () => {
    // The lossy encoder hands back a black picture of the same size; the
    // lossless one is real.
    const qualities: (number | undefined)[] = [];
    const black = await new Bun.Image(
      png4(
        48,
        48,
        rgba(48, 48, () => [0, 0, 0, 255]),
      ),
    )
      .webp({ quality: 90 })
      .bytes();
    const wrong = fakeImage({
      webp: (real, options) => {
        if (options?.lossless) return real.webp(options);
        qualities.push(options?.quality);
        return { bytes: async () => black };
      },
    });
    const result = await optimizeSvgRasters(svgWith(["png", sample]), {
      ...OPTIONS,
      image: wrong,
    });
    const layer = onlyLayer(result.svg);
    expect(qualities).toEqual([90, 95]);
    expectPixels(await pixelsOf(layer.bytes), 48, 48, photograph(48, 48));
    expect(webpKind(layer.bytes), "RASTER_GATE_REFUSES_VISIBLE").toBe("VP8L");
  });

  test("contrast permits a small luma shift but never extra alpha loss", async () => {
    // At this edge a 12-level shift exceeds the flat-region allowance of 8.
    // Supply known decoded pixels for the lossy candidate, independent of codec tuning.
    const pixels = (value: number, alpha: number) =>
      rgba(24, 24, (x, y) => {
        if (x === 12 && y === 12) return [value, value, value, alpha];
        return (x + y) % 2 ? [200, 200, 200, 255] : [40, 40, 40, 255];
      });
    const source = png4(24, 24, pixels(40, 255));
    const candidate = async (alpha: number) =>
      new Bun.Image(png4(24, 24, pixels(52, alpha))).webp({ lossless: true }).bytes();
    const accepted = await candidate(247);
    const rejected = await candidate(246);
    const attempts: (number | undefined)[] = [];
    const image = fakeImage({
      webp: (_, options) => {
        if (options?.lossless) return { bytes: async () => source };
        attempts.push(options?.quality);
        return { bytes: async () => (options?.quality === 90 ? rejected : accepted) };
      },
    });
    const result = await optimizeSvgRasters(svgWith(["png", source]), { ...OPTIONS, image });
    expect(attempts).toEqual([90, 95]);
    const layer = onlyLayer(result.svg);
    expect(layer.type).toBe("webp");
    expect(layer.bytes).toEqual(accepted);
  });

  test("a raster that does not decode is left byte-identical", async () => {
    // Well-formed chunks around pixel data that does not inflate.
    const broken = png4(64, 64, photograph(64, 64));
    const idat = pngChunks(broken).find((c) => c.type === "IDAT")!;
    idat.data.fill(0x55, 8, 64);
    const svg = svgWith(["png", broken]);
    const result = await optimizeSvgRasters(svg, OPTIONS);
    expect(result, "RASTER_UNDECODABLE_KEPT").toEqual({ svg });
  });

  test("without Bun.Image the SVG is unchanged and the note says so", async () => {
    const svg = svgWith(["png", sample]);
    const result = await optimizeSvgRasters(svg, { ...OPTIONS, image: undefined });
    expect(result.svg).toBe(svg);
    expect(result.note, "RASTER_NO_ENCODER_NOTED").toBe(
      "embedded images not re-encoded: this needs Bun 1.3.14 or later",
    );
  });

  test("an SVG with no raster layer is returned as it is, with no note", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>ITHACA</text></svg>';
    expect(await optimizeSvgRasters(svg, { ...OPTIONS, image: undefined })).toEqual({ svg });
  });

  test("a raster over the pixel bound is left as it is", async () => {
    // The limit applies to the product. Keep the actual decoded fixture small.
    const svg = svgWith(["png", sample]);
    const run = (height: number, width = 8192) =>
      optimizeSvgRasters(svg, {
        ...OPTIONS,
        image: fakeImage({
          metadata: async () => ({ width, height, format: "png" }),
        }),
      });
    expect(await run(4097), "RASTER_PIXEL_BOUND").toEqual({ svg });
    expect(await run(1, MAX_RASTER_PIXELS + 1)).toEqual({ svg });
    expect(onlyLayer((await run(4096)).svg).type).toBe("webp");
  });

  test("PNG EXIF and 16-bit samples are preserved before decoding", async () => {
    const tagged = png4(48, 48, photograph(48, 48), [
      { type: "eXIf", data: new Uint8Array([0x4d, 0x4d, 0, 42]) },
    ]);
    const sixteen = sample.slice();
    sixteen[24] = 16;
    let reads = 0;
    const image = fakeImage({
      metadata: async () => {
        reads++;
        return { width: 48, height: 48, format: "png" };
      },
    });
    for (const data of [tagged, sixteen]) {
      const svg = svgWith(["png", data]);
      expect(await optimizeSvgRasters(svg, { ...OPTIONS, image })).toEqual({ svg });
    }
    expect(reads).toBe(0);
  });

  test("a raster with EXIF, or with a JPEG colour profile, is left as it is", async () => {
    const jpeg = await new Bun.Image(sample).jpeg({ quality: 100 }).bytes();
    expect(onlyLayer((await optimizeSvgRasters(svgWith(["jpeg", jpeg]), OPTIONS)).svg).type).toBe(
      "webp",
    );
    const segment = (marker: number, payload: string) => {
      const body = Buffer.from(payload, "latin1");
      return Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255, ...body]);
    };
    for (const [label, inserted] of [
      ["EXIF", segment(0xe1, "Exif\0\0MM\0*")],
      ["ICC", segment(0xe2, "ICC_PROFILE\0\x01\x01profile")],
    ] as const) {
      const tagged = Buffer.concat([jpeg.subarray(0, 2), inserted, jpeg.subarray(2)]);
      const svg = svgWith(["jpeg", tagged]);
      const result = await optimizeSvgRasters(svg, OPTIONS);
      expect(result.svg, `RASTER_JPEG_${label}_KEPT`).toBe(svg);
    }
  });

  test("a PNG with gamma stays PNG, keeps the chunk and every visible pixel", async () => {
    const r = random(3);
    const px = rgba(96, 96, (x) =>
      x < 48 ? [10, 120, 200, 255] : [Math.floor(r() * 256), 0, 0, 0],
    );
    const gamma = { type: "gAMA", data: new Uint8Array([0, 0, 0xb1, 0x8f]) };
    const source = png4(96, 96, px, [gamma]);
    const result = await optimizeSvgRasters(svgWith(["png", source]), OPTIONS);
    const layer = onlyLayer(result.svg);
    expect(layer.type, "RASTER_COLOUR_MANAGED_PNG").toBe("png");
    expect(layer.bytes.byteLength, "RASTER_HIDDEN_COLOUR_DROPPED_PNG").toBeLessThan(
      source.byteLength / 2,
    );
    expect(
      pngChunks(layer.bytes)
        .filter((c) => c.type === "gAMA")
        .map((c) => [...c.data]),
      "RASTER_GAMMA_KEPT",
    ).toEqual([[0, 0, 0xb1, 0x8f]]);
    expectPixels(
      decodePngRgba(layer.bytes),
      96,
      96,
      rgba(96, 96, (x) => (x < 48 ? [10, 120, 200, 255] : [0, 0, 0, 0])),
    );
  });

  test("a dropped C2PA manifest leaves an unsigned provenance statement, and the check passes", async () => {
    const manifest = { type: "caBX", data: new Uint8Array(Buffer.from("jumbc2pa manifest")) };
    const signed = await optimizeSvgRasters(
      svgWith(["png", png4(48, 48, photograph(48, 48), [manifest])]),
      OPTIONS,
    );
    const unsigned = await optimizeSvgRasters(svgWith(["png", sample]), OPTIONS);
    expect(onlyLayer(unsigned.svg).type).toBe("webp");
    const statement =
      "<metadata>Generated by an AI image model (Google gemini-nano-banana-3) through brain image on 2026-07-12. " +
      "IPTC digital source type: trainedAlgorithmicMedia. " +
      "Its raster layers were re-encoded to save space, which removed the C2PA content credentials they carried.</metadata>";
    expect(signed.svg, "RASTER_PROVENANCE_WRITTEN").toBe(
      unsigned.svg.replace("<image", statement + "<image"),
    );
    expect(signed.svg.indexOf("<metadata>")).toBeLessThan(signed.svg.indexOf("<image"));
    expect(staticSvgProblem(signed.svg), "RASTER_RESULT_STATIC").toBeUndefined();

    expect(unsigned.svg, "RASTER_NO_PROVENANCE_WITHOUT_MANIFEST").not.toContain("<metadata>");
  });

  test("every layer is re-encoded in place, the rest of the SVG untouched", async () => {
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">` +
      `<image xlink:href='data:image/png;base64,${Buffer.from(sample)
        .toString("base64")
        .replace(/(.{76})/g, "$1\n")}' width="9"/>` +
      `<g id="title"><text>ITHACA</text></g>` +
      `<image href="data:image/png;base64,${Buffer.from(png4(192, 192, lettering())).toString("base64")}"/></svg>`;
    const result = await optimizeSvgRasters(svg, OPTIONS);
    const layers = layerBytes(result.svg);
    expect(layers.map((l) => l.type)).toEqual(["webp", "webp"]);
    expect(layers.map((l) => webpKind(l.bytes))).toEqual(["VP8 ", "VP8L"]);
    const photo = await pixelsOf(layers[0].bytes);
    expect([photo.width, photo.height]).toEqual([48, 48]);
    expectPixels(await pixelsOf(layers[1].bytes), 192, 192, lettering());
    const strip = (s: string) => s.replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=\s]+/g, "DATA");
    expect(strip(result.svg), "RASTER_REST_UNTOUCHED").toBe(strip(svg));
    expect(staticSvgProblem(result.svg)).toBeUndefined();
  });
});

describe("decodePngRgba (#5857)", () => {
  test("gray, palette and transparency expand exactly", async () => {
    const gray = new Uint8Array(64).map((_, i) => i * 4);
    expectPixels(
      decodePngRgba(encodeGrayPng(8, 8, gray)),
      8,
      8,
      rgba(8, 8, (x, y) => {
        const value = (8 * y + x) * 4;
        return [value, value, value, 255];
      }),
    );
    const px = rgba(32, 32, (x, y) => [x * 8, y * 8, 90, x < 4 ? 0 : 255]);
    const indexed = await new Bun.Image(png4(32, 32, px)).png({ palette: true }).bytes();
    expect(pngChunks(indexed).find((c) => c.type === "IHDR")!.data[9], "a palette PNG").toBe(3);
    const ours = decodePngRgba(indexed).rgba;
    const buns = (await pixelsOf(indexed)).rgba;
    expect(Buffer.from(ours).equals(Buffer.from(buns)), "PNG_PALETTE_EXPANDED").toBe(true);
  });

  test("a 16-bit PNG is refused rather than narrowed", () => {
    const sixteen = encodePng(2, 2, new Uint8Array(16), 4);
    sixteen[24] = 16; // IHDR bit depth; the CRC is not checked by this reader
    expect(() => decodePngRgba(sixteen)).toThrow(/16-bit/);
  });
});
