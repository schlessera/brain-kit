import { expect, test } from "bun:test";
import { crc32, inflateSync } from "node:zlib";

import { decodePngRgba, encodePng, pngChunks } from "../src/png";
import { pixelPng, png } from "./image-bytes";

const bytes = (...values: number[]) => Uint8Array.of(...values);

test("palette rows ignore padding and default missing alpha to opaque", () => {
  const input = pixelPng({
    width: 3,
    height: 2,
    colorType: 3,
    depth: 2,
    bpp: 1,
    rows: [bytes(0b00011011), bytes(0b10010011)],
    plte: [10, 20, 30, 40, 50, 60, 70, 80, 90],
    trns: [0, 77],
  });
  const a = [10, 20, 30, 0],
    b = [40, 50, 60, 77],
    c = [70, 80, 90, 255];
  expect(decodePngRgba(input)).toEqual({
    width: 3,
    height: 2,
    rgba: bytes(...a, ...b, ...c, ...c, ...b, ...a),
  });
});

test("packed gray keys match the unscaled sample across byte boundaries", () => {
  for (const [depth, row, key, levels] of [
    [1, [0xaa, 0x80], 1, [255, 0, 255, 0, 255, 0, 255, 0, 255]],
    [2, [0x1b, 0x40], 1, [0, 85, 170, 255, 85]],
    [4, [0x1f, 0x80], 8, [17, 255, 136]],
  ] as const) {
    const input = pixelPng({
      width: levels.length,
      height: 1,
      colorType: 0,
      depth,
      bpp: 1,
      rows: [bytes(...row)],
      trns: [0, key],
    });
    // The last sample in each row is the transparent key.
    const transparent = levels.at(-1);
    expect(decodePngRgba(input).rgba, String(depth)).toEqual(
      bytes(...levels.flatMap((g) => [g, g, g, g === transparent ? 0 : 255])),
    );
  }
});

test("gray alpha stays independent of intensity", () => {
  const input = pixelPng({
    width: 3,
    height: 1,
    colorType: 4,
    bpp: 2,
    rows: [bytes(45, 0, 0, 50, 255, 1)],
  });
  expect(decodePngRgba(input).rgba).toEqual(bytes(45, 45, 45, 0, 0, 0, 0, 50, 255, 255, 255, 1));
});

test("RGB keys require all three complete samples", () => {
  const rgb = [bytes(1, 2, 3, 0, 2, 3, 1, 0, 3, 1, 2, 0)];
  for (const trns of [[0, 1, 0, 2, 0, 3], [0, 1, 0, 2], undefined]) {
    const input = pixelPng({ width: 4, height: 1, colorType: 2, bpp: 3, rows: rgb, trns });
    expect(decodePngRgba(input).rgba).toEqual(
      bytes(1, 2, 3, trns?.length === 6 ? 0 : 255, 0, 2, 3, 255, 1, 0, 3, 255, 1, 2, 0, 255),
    );
  }
});

// These RGB rows favour None, Sub, Up, Average and Paeth in turn.
// The residuals below include the filter byte and wrap modulo 256.
const rows = [
  bytes(2, 150, 1, 3, 0, 3),
  bytes(255, 30, 2, 255, 40, 100),
  bytes(0, 100, 3, 20, 1, 150),
  bytes(20, 50, 150, 255, 200, 150),
  bytes(255, 100, 100, 200, 50, 40),
];

test("all five filters restore every channel from an offset view", () => {
  const input = pixelPng({
    width: 2,
    height: 5,
    colorType: 2,
    bpp: 3,
    rows,
    filters: [0, 1, 2, 3, 4],
  });
  const view = bytes(99, ...input, 99).subarray(1, -1);
  const rgba = rows.flatMap(([r, g, b, x, y, z]) => [r, g, b, 255, x, y, z, 255]);
  expect(decodePngRgba(view)).toEqual({ width: 2, height: 5, rgba: bytes(...rgba) });
});

test("invalid headers are refused before inflation", () => {
  const options = { width: 1, height: 1, colorType: 6, bpp: 4, rows: [] };
  for (const [input, reason] of [
    [bytes(...png(1, 1).subarray(0, 8)), /no IHDR/],
    [png(0, 1), /image of 0x1/],
    [png(1, 0), /image of 1x0/],
    [png(8193, 8192), /image of 8193x8192/],
    [png(1, 1, { colorType: 5 }), /unsupported colour type 5/],
    [pixelPng({ ...options, depth: 3 }), /at 3 bits/],
    [pixelPng({ ...options, depth: 16 }), /16-bit/],
    [pixelPng({ ...options, interlace: true }), /interlaced/],
    [png(1, 1), /does not inflate/],
  ] as const)
    expect(() => decodePngRgba(input)).toThrow(reason);
});

test("bad scanlines and palette indices cannot become pixels", () => {
  const indexed = { width: 1, height: 1, colorType: 3, bpp: 1, rows: [bytes(1)] };
  for (const [input, reason] of [
    [pixelPng(indexed), /no PLTE/],
    [pixelPng({ ...indexed, plte: [10, 20, 30] }), /index past/],
    [pixelPng({ ...indexed, filters: [5] }), /unknown row filter 5/],
    [pixelPng({ ...indexed, width: 2 }), /wrong length/],
  ] as const)
    expect(() => decodePngRgba(input)).toThrow(reason);
});

test("chunks stop at IEND and reject truncated payloads", () => {
  const input = png(3, 2);
  expect(pngChunks(bytes(...input, ...input.subarray(8))).map((c) => c.type)).toEqual([
    "IHDR",
    "IDAT",
    "IEND",
  ]);
  expect(() => pngChunks(input.subarray(0, -13))).toThrow(/truncated chunk/);
  input[7] = 0;
  expect(() => pngChunks(input)).toThrow(/not a PNG/);
});

test("adaptive RGB encoding preserves profiles, checksums and signed residuals", () => {
  const extra = [
    { type: "gAMA", data: bytes(0, 0, 177, 143) },
    { type: "sRGB", data: bytes(0) },
  ];
  const output = Buffer.from(encodePng(2, 5, Buffer.concat(rows), 3, { extra }));
  expect([...output.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  // Walk the wire format independently of the decoder.
  let at = 8;
  for (const [type, data] of [
    ["IHDR", bytes(0, 0, 0, 2, 0, 0, 0, 5, 8, 2, 0, 0, 0)],
    ...extra.map((c) => [c.type, c.data] as const),
    [
      "IDAT",
      Buffer.concat([
        bytes(0, 2, 150, 1, 3, 0, 3),
        bytes(1, 255, 30, 2, 0, 10, 98),
        bytes(2, 1, 70, 1, 21, 217, 50),
        bytes(3, 20, 0, 149, 235, 175, 0),
        bytes(4, 235, 50, 206, 201, 106, 196),
      ]),
    ],
    ["IEND", bytes()],
  ] as const) {
    const end = at + 8 + output.readUInt32BE(at);
    expect(output.toString("ascii", at + 4, at + 8)).toBe(type);
    const payload = output.subarray(at + 8, end);
    expect([...(type === "IDAT" ? inflateSync(payload) : payload)], type).toEqual([...data]);
    expect(output.readUInt32BE(end), type).toBe(crc32(output.subarray(at + 4, end)));
    at = end + 4;
  }
  expect(at).toBe(output.length);
});

test("fast RGBA rows have no filter and keep hidden colour", () => {
  const pixels = bytes(1, 2, 3, 0, 1, 2, 3, 0, 4, 5, 6, 255, 4, 5, 6, 255);
  const input = encodePng(2, 2, pixels, 4, { fast: true });
  expect(input[25]).toBe(6);
  expect([...inflateSync(pngChunks(input)[1].data)]).toEqual([
    0, 1, 2, 3, 0, 1, 2, 3, 0, 0, 4, 5, 6, 255, 4, 5, 6, 255,
  ]);
  expect(decodePngRgba(input).rgba).toEqual(pixels);
});
