import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { createExtractor } from "../src/attachments/extract";
import type { SvgRasterRefusal } from "../src/attachments/svg-raster";
import { deckBmp } from "./helpers/odysseus-bmp";

// An SVG drawn by the real extractor child (#3986). Every hostile case goes
// through the production bounds and the production renderer.

const live = () => new AbortController().signal;
const svg = (body: string, attributes = 'width="64" height="32"') =>
  new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${attributes}>${body}</svg>`,
  );
const extractor = createExtractor();
const drawn = async (bytes: Uint8Array) => {
  const result = await extractor.draw(bytes, live());
  if (result.outcome !== "image") throw new Error(JSON.stringify(result));
  return pixels(Buffer.from(result.png, "base64"));
};

/** The 8-bit RGBA PNG resvg writes, unfiltered. */
function pixels(png: Buffer) {
  const width = png.readUInt32BE(16),
    height = png.readUInt32BE(20);
  expect([...png.subarray(24, 26)], "8-bit RGBA").toEqual([8, 6]);
  const data: Buffer[] = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at))
    if (png.toString("latin1", at + 4, at + 8) === "IDAT")
      data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  const raw = inflateSync(Buffer.concat(data));
  const row = width * 4;
  const out = Buffer.alloc(row * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < row; x++) {
      const filter = raw[y * (row + 1)]!;
      const a = x >= 4 ? out[y * row + x - 4]! : 0,
        b = y ? out[(y - 1) * row + x]! : 0,
        c = x >= 4 && y ? out[(y - 1) * row + x - 4]! : 0;
      const p = a + b - c;
      const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const predicted = [0, a, b, (a + b) >> 1, paeth][filter]!;
      out[y * row + x] = raw[y * (row + 1) + 1 + x]! + predicted;
    }
  const at = (x: number, y: number) => [
    ...out.subarray((y * width + x) * 4, (y * width + x) * 4 + 3),
  ];
  return { width, height, at };
}

const dir = mkdtempSync(join(tmpdir(), "svg-preview-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("an SVG is drawn on white within the frame's edge, and an icon is enlarged", async () => {
  const sail = await drawn(svg('<rect width="32" height="32" fill="#c00"/>'));
  expect([sail.width, sail.height], "SVG_ICON_ENLARGED").toEqual([512, 256]);
  expect(sail.at(10, 10)).toEqual([204, 0, 0]);
  expect(sail.at(400, 10), "SVG_ON_WHITE").toEqual([255, 255, 255]);
  // Small enough to be drawn whole, so a lost bound fails here and not by exhausting the child.
  const blue = '<rect width="100%" height="100%" fill="#00c"/>';
  const chart = await drawn(svg(blue, 'width="2000" height="1000"'));
  expect([chart.width, chart.height], "SVG_EDGE_BOUND").toEqual([1568, 784]);
  const vast = await drawn(svg(blue, 'width="1000000000" height="500000000"'));
  expect([vast.width, vast.height], "SVG_VAST_SIZE").toEqual([1568, 784]);
});

test("text is drawn in the bundled font, and a script or handler does nothing", async () => {
  const label = await drawn(
    svg(
      '<script>while (true) {}</script><text x="0" y="30" font-family="Papyrus" font-size="40" onload="x()">Argos</text>',
    ),
  );
  let ink = 0;
  for (let x = 0; x < label.width; x += 2) if (label.at(x, 150)[0]! < 128) ink++;
  expect(ink, "SVG_TEXT_DRAWN").toBeGreaterThan(10);
});

test("nothing outside the document is read or fetched, and no entity is expanded", async () => {
  const secret = join(dir, "penelope.bmp");
  writeFileSync(secret, deckBmp());
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      requests++;
      return new Response("no");
    },
  });
  const refused = async (bytes: Uint8Array) => {
    const result = await extractor.draw(bytes, live());
    return result.outcome === "not_drawn" ? result.reason : result.outcome;
  };
  const rect = '<rect width="9" height="9"/>';
  try {
    for (const reference of [
      `<image href="${secret}" width="9" height="9"/>`,
      `<image xlink:href="${secret}" width="9" height="9"/>`,
      `<image xmlns:q="http://www.w3.org/1999/xlink" q:href="file://${secret}" width="9" height="9"/>`,
      `<image href="${server.url}sail.png" width="9" height="9"/>`,
      `<image href="data:image/svg+xml;base64,PHN2Zy8+" width="9" height="9"/>`,
      `<use href="${server.url}sail.svg#a"/>`,
      `<filter id="f"><feImage href="${secret}"/></filter>`,
    ])
      expect(await refused(svg(reference + rect)), `SVG_EXTERNAL ${reference}`).toBe(
        "external_reference",
      );
  } finally {
    await server.stop(true);
  }
  expect(requests, "SVG_NO_REQUEST").toBe(0);
  expect(
    await refused(
      new TextEncoder().encode(
        '<!DOCTYPE svg [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;">]><svg xmlns="http://www.w3.org/2000/svg"><text>&b;</text></svg>',
      ),
    ),
    "SVG_ENTITIES",
  ).toBe("entities");
  // What the document carries itself is drawn.
  const inner = await drawn(
    svg(
      '<defs><rect id="oar" width="64" height="32" fill="#0a0"/></defs><a href="https://ithaca.example/"><use href="#oar"/></a>',
    ),
  );
  expect(inner.at(9, 9)).toEqual([0, 170, 0]);
});

test("an SVG that is broken, empty, unfaithful or past a bound is refused with its reason", async () => {
  const cases: [string, Uint8Array, SvgRasterRefusal][] = [
    ["unclosed", svg("<g>"), "malformed"],
    ["not UTF-8", Uint8Array.from([...svg("<g/>"), 0xff]), "malformed"],
    ["another root", new TextEncoder().encode("<html/>"), "malformed"],
    ["no size", svg("<rect/>", 'width="0" height="0"'), "malformed"],
    ["nothing drawn", svg("<g/>"), "empty"],
    [
      "HTML",
      svg('<foreignObject width="9" height="9"/><rect width="9" height="9"/>'),
      "unsupported_content",
    ],
    ["no glyph", svg("<text y='20'>\u8239</text>"), "unsupported_content"],
    ["depth", svg("<g>".repeat(300) + "</g>".repeat(300)), "too_large"],
    ["elements", svg("<g/>".repeat(50_001)), "too_large"],
    ["bytes", svg(`<!--${"x".repeat(5_000_000)}-->`), "too_large"],
  ];
  // Two at a time, as the production slots run them.
  expect(
    await Promise.all(
      cases.map(async ([name, bytes]) => [name, await extractor.draw(bytes, live())]),
    ),
    "SVG_REFUSALS",
  ).toEqual(cases.map(([name, , reason]) => [name, { outcome: "not_drawn", reason }]));
});

test("a drawing past its time, processor or memory bound is stopped, and the next one is drawn", async () => {
  const slow = svg(
    `<filter id="f"><feTurbulence numOctaves="9" baseFrequency=".9"/></filter>${'<rect width="100%" height="100%" filter="url(#f)"/>'.repeat(40)}`,
    'width="1568" height="1568"',
  );
  const quick = svg('<rect width="64" height="32"/>');
  const timed = createExtractor({ timeoutMs: 1_000, concurrency: 1 });
  const [stopped, next] = await Promise.all([timed.draw(slow, live()), timed.draw(slow, live())]);
  expect([stopped, next], "SVG_DEADLINE").toEqual([
    { outcome: "failed", reason: "timeout" },
    { outcome: "failed", reason: "timeout" },
  ]);
  const limited = createExtractor({ cpuSeconds: 1, concurrency: 1 });
  expect(await limited.draw(slow, live()), "SVG_CPU_BOUND").toEqual({
    outcome: "failed",
    reason: "resource_limit",
  });
  const cancel = new AbortController();
  const running = extractor.draw(slow, cancel.signal);
  cancel.abort();
  expect(await running, "SVG_CANCEL").toEqual({ outcome: "cancelled" });
  expect((await extractor.draw(quick, live())).outcome).toBe("image");
});
