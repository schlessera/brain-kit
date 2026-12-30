import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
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

type Colour = [number, number, number, number];
/** A square PNG of one colour, but for its last pixel when `last` is given. */
function pngOf(colour: Colour, edge = 8, last: Colour = colour): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length);
    out.write(type, 4, "latin1");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(edge);
  header.writeUInt32BE(edge, 4);
  header.set([8, 6], 8);
  const row = [0, ...Array.from({ length: edge }, () => colour).flat()];
  const rows = Array.from({ length: edge }, () => row).flat();
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from([...rows.slice(0, -4), ...last]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const refusal = async (bytes: Uint8Array) => {
  const result = await extractor.draw(bytes, live());
  return result.outcome === "not_drawn" ? result.reason : result.outcome;
};
const beside = '<rect width="9" height="9" fill="#00c"/>';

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
  try {
    for (const reference of [
      `<image href="${secret}" width="9" height="9"/>`,
      `<image xlink:href="${secret}" width="9" height="9"/>`,
      `<image xmlns:q="http://www.w3.org/1999/xlink" q:href="file://${secret}" width="9" height="9"/>`,
      `<image href="${server.url}sail.png" width="9" height="9"/>`,
      `<image href="data:image/svg+xml;base64,PHN2Zy8+" width="9" height="9"/>`,
      `<use href="${server.url}sail.svg#a"/>`,
      `<filter id="f"><feImage href="${secret}"/></filter>`,
      // The renderer leaves each of these out and draws the rest.
      `<style>@import url("${server.url}sail.css");</style>`,
      `<style>@import "ithaca.css";</style>`,
      `<style><![CDATA[rect { fill: url(${server.url}sail.svg#a) }]]></style>`,
      `<style>@font-face { font-family: Loom; src: url("${server.url}loom.woff2") }</style>`,
      `<style>/* url(#a) */ rect { m\\61sk: U\\72l( "${secret}#a" ) }</style>`,
      `<style>rect { mask-image: image-set("sail.png" 1x) }</style>`,
      `<rect width="9" height="9" fill="url(${server.url}sail.svg#a)"/>`,
      `<rect width="9" height="9" stroke="url('sail.svg#a') #00c"/>`,
      `<rect width="9" height="9" mask="url(${server.url}sail.svg#a)"/>`,
      `<rect width="9" height="9" clip-path="url(sail.svg#a)"/>`,
      `<rect width="9" height="9" filter="url(sail.svg#a)"/>`,
      `<path d="M0 0H9" marker-end="url(sail.svg#a)"/>`,
      `<rect width="9" height="9" style="fill: url(&quot;sail.svg#a&quot;)"/>`,
      `<rect width="9" height="9" style="mask: url(data:image/png;base64,AAAA)"/>`,
      `<rect width="9" height="9"><set attributeName="fill" to="url(sail.svg#a)"/></rect>`,
      `<image width="9" height="9"><animate attributeName="href" values="#a;sail.png"/></image>`,
    ])
      expect(await refusal(svg(reference + beside)), `SVG_EXTERNAL ${reference}`).toBe(
        "external_reference",
      );
    for (const sheet of [`${server.url}sail.css`, "ithaca.css", "data:text/css,rect{fill:red}"])
      expect(
        await refusal(
          Buffer.concat([
            Buffer.from(`<?xml version="1.0"?><?xml-stylesheet type="text/css" href="${sheet}"?>`),
            svg(beside),
          ]),
        ),
        `SVG_EXTERNAL_SHEET ${sheet}`,
      ).toBe("external_reference");
  } finally {
    await server.stop(true);
  }
  expect(requests, "SVG_NO_REQUEST").toBe(0);
  expect(
    await refusal(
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

test("a style, a paint or a name that stays in the document is drawn", async () => {
  const styled = await drawn(
    Buffer.concat([
      Buffer.from('<?xml-stylesheet href="#own" type="text/css"?>'),
      svg(
        `<style id="own">@namespace url(http://www.w3.org/2000/svg); @font-face { font-family: Loom; src: url(data:font/woff2;base64,AA/*A) }
         /* url(sail.svg#a) */ .sea { fill: url( "#deep" ) } .raft::after { content: "url(sail.png)" }</style>
         <defs><linearGradient id="deep"><stop stop-color="#0a0"/></linearGradient><clipPath id="hull"><rect width="32" height="32"/></clipPath></defs>
         <rect class="sea" aria-label="url(sail.png)" width="64" height="32" clip-path="url(#hull)"/>`,
      ),
    ]),
  );
  expect(styled.at(9, 9), "SVG_LOCAL_PAINT").toEqual([0, 170, 0]);
  expect(styled.at(400, 9), "SVG_LOCAL_CLIP").toEqual([255, 255, 255]);
  // A quoted name is how a browser writes one out. The renderer follows only the plain form.
  const deep = '<linearGradient id="deep"><stop stop-color="#0a0"/></linearGradient>';
  for (const paint of [
    `fill="url('#deep')"`,
    `fill='URL("#deep")'`,
    `style="fill: url(&quot;#deep&quot;)"`,
    `style="fill: url(&#39;#deep&#39;)"`,
  ])
    expect(
      (await drawn(svg(`${deep}<rect ${paint} width="64" height="32"/>`))).at(9, 9),
      `SVG_QUOTED_PAINT ${paint}`,
    ).toEqual([0, 170, 0]);
  expect(
    await refusal(svg(`${deep}<rect style="fill: u\\72l(#deep)" width="64" height="32"/>`)),
    "SVG_UNFOLLOWED_PAINT",
  ).toBe("unsupported_content");
});

// The renderer leaves a picture it can't decode out of the drawing and says nothing (#3986).
test("a picture inside an SVG is in its preview, or there is no preview", async () => {
  const holding = (type: string, data: string) =>
    svg(`${beside}<image x="32" width="32" height="32" href="data:image/${type};base64,${data}"/>`);
  const raft = pngOf([204, 0, 0, 255]);
  const base64 = raft.toString("base64");
  const jpeg =
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAA//EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AR//Z";
  const gif = "R0lGODdhAQABAIAAAP8AAP///ywAAAAAAQABAAACAkQBADs=";
  // Line breaks inside the data are how drawing programs write it.
  const whole = await drawn(holding("png", base64.replace(/(.{60})/g, "$1\n  ")));
  expect(whole.at(400, 100), "SVG_PICTURE_DRAWN").toEqual([204, 0, 0]);
  expect(whole.at(9, 9)).toEqual([0, 0, 204]);
  expect((await drawn(holding("gif", gif))).at(400, 100)).toEqual([255, 0, 0]);
  expect(await refusal(holding("jpg", jpeg)), "SVG_PICTURE_JPG").toBe("image");
  expect(await refusal(holding("jpeg", jpeg)), "SVG_PICTURE_JPEG").toBe("image");
  // Found at the picture's own size: one visible pixel in the far corner of a clear picture.
  const speck = pngOf([0, 0, 0, 0], 64, [204, 0, 0, 255]);
  expect(await refusal(holding("png", speck.toString("base64"))), "SVG_PICTURE_SPECK").toBe(
    "image",
  );
  const broken = Buffer.from(raft);
  broken[broken.length - 14]! ^= 1;
  const cases: [string, Uint8Array][] = [
    ["WebP", holding("webp", "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")],
    ["not a picture", holding("png", "AAAA")],
    ["cut short", holding("png", raft.subarray(0, raft.length - 12).toString("base64"))],
    ["wrong checksum", holding("png", broken.toString("base64"))],
    ["cut short JPEG", holding("jpeg", jpeg.slice(0, -24))],
    ["another type", holding("jpeg", base64)],
    ["nothing visible", holding("png", pngOf([0, 0, 0, 0]).toString("base64"))],
  ];
  expect(
    await Promise.all(cases.map(async ([name, bytes]) => [name, await refusal(bytes)])),
    "SVG_PICTURE_LOST",
  ).toEqual(cases.map(([name]) => [name, "unsupported_content"]));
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
