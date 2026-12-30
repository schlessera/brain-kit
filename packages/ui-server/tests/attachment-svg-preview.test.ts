import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { createExtractor } from "../src/attachments/extract";
import { rasterizeSvg, type SvgRasterRefusal } from "../src/attachments/svg-raster";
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

/** What the renderer itself makes of a drawing that has one part beside the blue one. */
const partAt = async (body: string, attributes?: string) => {
  const result = await rasterizeSvg(new TextDecoder().decode(svg(beside + body, attributes)), 1568);
  return "png" in result ? pixels(Buffer.from(result.png)).at(400, 100) : result.refused;
};
const right = (attributes: string) => `<rect x="32" width="32" height="32" ${attributes}/>`;
const green = right('fill="#0a0"');
const GREEN = [0, 170, 0];
const LOST = "unsupported_content";

// A browser shows the HTML. The renderer shows what comes after it, or nothing and says nothing (#3986).
test("HTML in a switch gives a preview only when something is drawn in its place", async () => {
  const html =
    '<foreignObject x="32" width="32" height="32"><p xmlns="http://www.w3.org/1999/xhtml">Argo</p></foreignObject>';
  const instead = (body: string, attributes = "") =>
    `<switch ${attributes}>${html}${body}</switch>`;
  expect(await refusal(svg(beside + instead(""))), "SWITCH_WITHOUT_FALLBACK").toBe(LOST);
  expect(await refusal(svg(beside + instead(green))), "SWITCH_WITH_FALLBACK").toBe("image");
  for (const body of [
    "<g/>",
    "<title>Argo</title>",
    "<sail/>",
    "<text> </text>",
    '<rect width="0" height="9"/>',
    '<use href="#nowhere"/>',
    right('display="none"'),
    right('visibility="hidden"'),
    right('fill="none"'),
    right('fill="transparent"'),
    right('fill-opacity="0"'),
    `<g opacity="0">${green}</g>`,
    `<g systemLanguage="el">${green}</g>`,
    `<g requiredExtensions="urn:loom">${green}</g>`,
    `<switch>${html}</switch>`,
  ])
    expect(await partAt(instead(body)), `SWITCH_FALLBACK_SHOWS_NOTHING ${body}`).toBe(LOST);
  // One that shows does not answer for one that doesn't.
  expect(await partAt(instead(green) + instead("<g/>")), "SWITCH_EACH").toBe(LOST);
  for (const [body, attributes] of [
    [green],
    [green, 'opacity="1"'],
    [`<g opacity=".9999">${green}</g>`],
    [`<switch>${html}${green}</switch>`],
    [right('fill="none" stroke="#0a0" stroke-width="40"')],
  ] as const)
    expect(await partAt(instead(body, attributes)), `SWITCH_FALLBACK ${body}`).toEqual(GREEN);
  expect(await partAt(instead('<text x="33" y="30" font-size="30">Argo</text>'))).not.toBe(LOST);
  // Without HTML, the choice is a browser's: the first child whose conditions hold.
  expect(await partAt(`<switch><title>Argo</title>${green}</switch>`), "SWITCH_CHOICE").toBe(LOST);
  const red = right('fill="#a00"');
  expect(
    await partAt(`<switch><g requiredFeatures="urn:loom">${green}</g>${red}</switch>`),
    "SWITCH_FEATURE",
  ).toEqual(GREEN);
  expect(await partAt(`<switch><g systemLanguage="el">${red}</g>${green}</switch>`)).toEqual(GREEN);
});

// Each of these was seen to be left out, or painted black, while a browser draws it (#3986).
test("a style the renderer does not apply gives no preview", async () => {
  const sheet = (css: string) => `<style>${css}</style>${right('class="sail"')}`;
  const lost: Record<string, string[]> = {
    STYLE_COLOUR: [
      "var(--sail,#0a0)",
      "oklch(60% .2 140)",
      "lab(50% -50 50)",
      "color(srgb 0 .6 0)",
      "color-mix(in srgb,red,blue)",
      "light-dark(#0a0,#fff)",
      "rgb(0 170 0 / 50%)",
      "rgba(0,170,0,50%)",
      "rgb(.5,170.4,0)",
      "hsl(120deg,100%,33%)",
      "hwb(120 0% 40%)",
      "rebeccapurple",
      "LinkText",
      "unset",
      "context-fill",
      "url(#nowhere) inherit",
    ].flatMap((colour) => [
      right(`fill="${colour}"`),
      right(`style="fill:${colour}"`),
      `<path d="M32 16H64" stroke-width="32" stroke="${colour}"/>`,
      `<linearGradient id="g"><stop stop-color="${colour}"/></linearGradient>${right('fill="url(#g)"')}`,
      sheet(`.sail{fill:${colour}}`),
    ]),
    STYLE_AT_RULE: [
      "@media screen{.sail{fill:#0a0}}",
      "@media all{.sail{fill:#0a0}}",
      "@media print,screen{.sail{fill:#0a0}}",
      "@media (min-width:1px){.sail{fill:#0a0}}",
      "@media (prefers-color-scheme:light){.sail{fill:#0a0}}",
      "@supports (fill:red){.sail{fill:#0a0}}",
      "@layer deck{.sail{fill:#0a0}}",
      "@container (width>1px){.sail{fill:#0a0}}",
      "@layer deck{@media all{.sail{fill:#0a0}}}",
    ].map(sheet),
    STYLE_SELECTOR: [
      ":is(.sail)",
      "rect:not(.oar)",
      "rect:last-child",
      "rect:nth-child(2)",
      ":root",
      "rect~.sail",
      "[class^=sail]",
      "[class=SAIL i]",
      ".\\73 ail",
      "*|rect",
      ".oar:hover,rect:last-child",
    ].map((selector) => sheet(`${selector}{fill:#0a0}`)),
    STYLE_RULE: [
      "svg{.sail{fill:#0a0}}",
      ".sail{;fill:#0a0}",
      ".sail{FILL:#0a0}",
      ".sail{fill:NONE}",
      ".sail{--deep:1;fill:#0a0}",
      ".sail{fill:#0a0!important}",
      ".sail{fill:#0a0",
      ".sail{fill:#0a0}}",
    ].map(sheet),
    STYLE_PROPERTY: [
      "x:0",
      "width:9px",
      "transform:translate(-9px,0)",
      "transform-origin:center",
      "translate:9px",
      "rotate:9deg",
      "clip-path:circle(9px)",
      "mask-image:linear-gradient(#000,transparent)",
      "filter:blur(1rem)",
      "filter:drop-shadow(9px 0 0 #a00)",
      "filter:url(#nowhere)",
      "opacity:var(--deep,.1)",
      "opacity:calc(.1)",
      "stroke:#0a0;stroke-width:1rem",
      "display:contents",
      "animation:sail 1s",
      "all:unset",
      "color-interpolation:linearRGB",
    ].map((declaration) => right(`style="${declaration}"`)),
    STYLE_SHEET: [
      '<style media="print">.sail{fill:#0a0}</style>',
      '<style type="">.sail{fill:#0a0}</style>',
      "<style>.oar{fill:red}<!-- sail -->.sail{fill:#0a0}</style>",
    ].map((style) => style + right('class="sail"')),
    ATTRIBUTE: [
      '<rect x="32" width="2rem" height="32"/>',
      '<rect x="32" width="calc(32px)" height="32"/>',
      '<rect x="32" width="32 " height="32"/>',
      '<path d="M32 16H64" stroke="#0a0" stroke-width="calc(9px)"/>',
      '<path pathLength="1" d="M32 16H64" stroke="#0a0" stroke-dasharray=".5"/>',
      '<path d="M32 16H64" stroke="#0a0" vector-effect="non-scaling-stroke"/>',
      right('transform="scale(.5)" transform-origin="center"'),
      `<image x="32" width="32" href="data:image/png;base64,${pngOf([0, 170, 0, 255]).toString("base64")}"/>`,
      '<text y="20" style="font:20px serif">Argo</text>',
      '<text y="20" font-size="2rem">Argo</text>',
      '<text y="20" style="text-transform:uppercase">Argo</text>',
      '<text y="20" style="white-space:pre">Argo  sails</text>',
      `<rect id="deep"/>${right('fill="url(#deep) #0a0"')}`,
      `<rect id="deep"/>${right('mask="url(#deep)"')}`,
      `<g id="a"/><g id="a">${green}</g><use href="#a"/>`,
      `<defs><g id="a">${green}</g><g id="b"/></defs><use href="#a" xlink:href="#b"/>`,
      `<g opacity="0">${green}<set attributeName="opacity" to="1"/></g>`,
    ],
  };
  for (const [name, bodies] of Object.entries(lost))
    for (const body of bodies) expect(await partAt(body), `${name} ${body}`).toBe(LOST);
  expect(await partAt(green, 'width="64" height="32" style="background:#024"')).toBe(LOST);
  // The same through the production child.
  expect(await refusal(svg(beside + right('fill="var(--sail,#0a0)"'))), "STYLE_VAR").toBe(LOST);
  expect(
    await refusal(svg(beside + sheet("@media screen{.sail{fill:#0a0}}"))),
    "STYLE_MEDIA_SCREEN",
  ).toBe(LOST);
});

test("a style the renderer applies, or that changes nothing, is drawn", async () => {
  const sheet = (css: string) =>
    partAt(`<style>${css} .sail{fill:#0a0}</style>${right('class="sail"')}`);
  for (const css of [
    "@media (prefers-color-scheme: dark){.sail{fill:#fff}}",
    "@media print, (prefers-reduced-motion: reduce){.sail{fill:#fff}}",
    '@charset "utf-8";',
    "@keyframes sail{from{fill:#a00}50.5%{fill:red}}",
    "@supports (fill:red){.sail{cursor:pointer}}",
    ".sail:hover,.sail::after{fill:#a00}",
    ":root{--deep:#024}",
    ".oar{content:'a;b}c'/* } */}",
    "svg > .oar + rect, g .oar, [class=oar], rect.oar:first-child{fill:#a00}",
    "text{font-family:Loom,'a;b';line-height:1.2}",
  ])
    expect(await sheet(css), `STYLE_KEPT ${css}`).toEqual(GREEN);
  for (const paint of [
    "#0a0",
    "#00aa00ff",
    "rgb(0,170,0)",
    "rgb(0 170 0)",
    "rgba(0, 170, 0, 1)",
    "rgb(0%,66.667%,0%)",
    "hsl(120,100%,33.4%)",
    "url(#nowhere) #0a0",
  ])
    for (const how of [`fill="${paint}"`, `style="fill:${paint}"`, `style="fill: ${paint} ; "`])
      expect(await partAt(right(how)), `PAINT_KEPT ${how}`).toEqual(GREEN);
  for (const body of [
    right('style="fill:#0a0;-inkscape-stroke:none;stroke:none;mask-type:luminance;margin:auto"'),
    right('style="transform:matrix(1,0,0,1,0,0);fill:#0a0;opacity:100%"'),
    right('fill="currentColor" color="#0a0"'),
    '<rect x="50%" width="1.3em" height="32px" fill="#0a0"/>',
    `<rect id="a"/><g id="a"/>${green}`,
  ])
    expect(await partAt(body), `DRAWN_KEPT ${body}`).toEqual(GREEN);
  // A drawing program moves the page with a group, so its parts have coordinates outside of it. Alone in the file.
  expect(
    await refusal(
      svg('<g transform="translate(0,-60)"><rect y="60" width="64" height="32" fill="#0a0"/></g>'),
    ),
    "MOVED_GROUP_KEPT",
  ).toBe("image");
  // How a drawing program writes the outermost element.
  expect(
    await partAt(green, 'viewBox="0 0 64 32" style="width:64px;height:32px;background:#FFFFFF"'),
    "ROOT_KEPT",
  ).toEqual(GREEN);
});

// Each value is fine on another element, or by itself: what counts is where it lands (#3986).
test("a value both read alike gives no preview where the renderer draws it in another way", async () => {
  const marker =
    '<marker id="m" markerWidth="4" markerHeight="4"><path d="M0 0H4V4z" fill="#0a0"/></marker>';
  const line = '<path d="M32 16H64" stroke="#0a0" marker-end="url(#m)"/>';
  const filtered = (primitives: string, region = "") =>
    `<filter id="f" ${region}>${primitives}</filter>${right('fill="#0a0" filter="url(#f)"')}`;
  const gradient = (stops: string, attributes = "") =>
    `<linearGradient id="g" ${attributes}>${stops}</linearGradient>`;
  const stops = '<stop stop-color="#0a0"/><stop offset="1" stop-color="#0a0"/>';
  const pattern =
    '<pattern id="p" width="4" height="4" patternUnits="userSpaceOnUse"><path d="M0 0H4V4H0z" fill="#0a0"/></pattern>';
  const lost: Record<string, string[]> = {
    // The renderer takes the colour where the paint is given, a browser where it is used.
    LANDS_CURRENT_COLOUR: [
      `<g fill="currentColor" color="#a00">${right('color="#0a0"')}</g>`,
      `<g style="stroke:currentColor">${right('style="color:#0a0"')}</g>`,
      `<style>g{fill:currentColor}rect{color:#0a0}</style><g>${right("")}</g>`,
      `<g fill="currentColor"><g color="#0a0">${right("")}</g></g>`,
      `<defs><g id="a">${right('color="#0a0"')}</g></defs><use href="#a" fill="currentColor"/>`,
      `<g fill="currentColor"><g fill="inherit">${right('color="#0a0"')}</g></g>`,
      `<g color="#0a0">${right('fill="currentColor" color="currentColor"')}</g>`,
    ],
    LANDS_BLANK: [
      `<style>[fill]{stroke:#0a0}</style>${right('fill=""')}`,
      `${green}<ellipse cx="9" cy="9" rx="9" ry=""/>`,
      `<filter id="f"><feFlood x=""/></filter>${green}`,
    ],
    LANDS_FILTER: [
      '<feComposite operator="lighter" in2="SourceGraphic"/>',
      '<feOffset dx="9" width="9" result="a"/><feTile/>',
      '<feTurbulence baseFrequency=".1"/>',
      "<feDiffuseLighting><feDistantLight/></feDiffuseLighting>",
      "<feSpecularLighting><fePointLight/></feSpecularLighting>",
      '<feDisplacementMap in2="SourceGraphic" scale="9"/>',
      '<feConvolveMatrix order="3" kernelMatrix="1 1 1 1 1 1 1 1 1"/>',
      "<feImage/>",
      "<feSail/>",
      '<feOffset in="BackgroundImage"/>',
      '<feMerge><feMergeNode in="FillPaint"/></feMerge>',
      '<feGaussianBlur stdDeviation="2 x"/>',
      '<feMorphology operator="dilate" radius="0"/>',
      '<feMorphology operator="dilate" radius="-1"/>',
    ].map((primitive) => filtered(primitive)),
    LANDS_FILTER_TURNED: [
      'transform="rotate(30 48 16)"',
      'transform="translate(1) skewX(9)"',
      'transform="matrix(1 0 .1 1 0 0)"',
      'transform="translate(96) scale(-1 1)"',
      'style="transform:matrix(1,.1,0,1,0,0)"',
    ].flatMap((turned) => [
      `<g ${turned}>${filtered('<feDropShadow dx="9"/>')}</g>`,
      `<defs><g id="a">${filtered('<feDropShadow dx="9"/>')}</g></defs><g ${turned}><use href="#a"/></g>`,
      `<g ${turned}>${filtered('<feGaussianBlur stdDeviation="2 0"/>')}</g>`,
      `<g ${turned}>${filtered('<feColorMatrix width="9"/>')}</g>`,
      `<rect x="32" width="32" height="32" fill="#0a0" filter="drop-shadow(9px 0 0 black)" ${turned}/>`,
    ]),
    LANDS_FILTER_REGION: [
      'x=".5"',
      'x="0" width="50%"',
      'y="10%"',
      'y="0" height=".9"',
      'width="0"',
    ].map((region) => filtered('<feOffset dx="1"/>', region)),
    LANDS_MARKER: [
      right('fill="#0a0" marker-start="url(#m)"'),
      right('fill="#0a0" style="marker-end:url(#m)"'),
      `<style>rect{marker-mid:url(#m)}</style>${green}`,
      `<style>*{marker-start:url(#m)}</style>${green}`,
      `<g marker-end="url(#m)">${green}</g>`,
      `<g style="marker-start:url(#m)"><g><circle cx="48" cy="16" r="9"/></g></g>`,
      `<defs><g id="a">${green}</g></defs><use href="#a" marker-start="url(#m)"/>`,
      '<polygon points="32,0 64,0 64,32" marker-start="url(#m)"/>',
      '<path d="M32 0H64V32z" marker-start="url(#m)"/>',
      '<path d="M32 0A9 9 0 0 0 64 32" marker-mid="url(#m)"/>',
      `<marker id="n"><path d="M0 0H4" marker-end="url(#m)"/></marker>${line}`,
    ].map((body) => marker + body),
    LANDS_GRADIENT: [
      gradient("") + right('fill="url(#g) #0a0"'),
      gradient('<stop stop-color="#0a0"/>') +
        '<path d="M32 16H64" stroke-width="32" stroke="url(#g)"/>',
      `${gradient('<stop stop-color="#0a0"/>')}<g stroke="url(#g)"><path d="M32 16H64"/></g>`,
      gradient(stops, 'gradientTransform="scale(0)"') + right('fill="url(#g)"'),
    ],
    LANDS_SELECTOR: [
      `<style>.b .a{fill:#0a0}</style><defs><g class="b">${right('id="a" class="a"')}</g></defs><use href="#a"/>`,
      `<style>g>rect{fill:#0a0}</style><g>${right('id="a"')}</g><use href="#a" x="1"/>`,
      `<style>rect:first-child{fill:#0a0}</style><g>${right('id="a"')}</g><use href="#a" x="1"/>`,
    ],
    LANDS_BOX: [
      `<svg x="32" width="32" height="32" viewBox="0 0 0 32">${green}</svg>`,
      `<svg x="32" width="32" height="32" viewBox="0 0 32 -32">${green}</svg>`,
      `<symbol id="a" viewBox="0 0 0 0"><rect width="9" height="9"/></symbol><use href="#a"/>`,
      `<svg width="0" height="32">${green}</svg>`,
      `<symbol id="a"><rect width="50%" height="32"/></symbol><use href="#a" width="9" height="9"/>`,
      `<symbol id="a">${green}</symbol><clipPath id="c"><path d="M0 0H64V32"/></clipPath><use href="#a" clip-path="url(#c)"/>`,
    ],
    LANDS_NUMBER: [
      right('fill="#0a0" stroke="#0a0" stroke-width="-4"'),
      right('fill="#0a0" style="stroke:#0a0;stroke-width:-4px"'),
      '<text y="20" font-size="-9">Argo</text>',
      '<text y="20" style="font-size:20">Argo</text>',
      '<polygon points="32,0 64,0 64,32 x"/>',
      '<polygon points="32,0 64,0 64,3.2.e1"/>',
      '<path d="M32 0H6.e1V32z"/>',
      '<rect x="32" width="3.e1" height="32"/>',
      right('fill="#0a0" transform="translate(1,1) sail(3)"'),
      right('fill="#0a0" transform="rotate(45deg)"'),
      right('fill="#0a0" transform="scale(1,1,1)"'),
    ],
    LANDS_TEXT: [
      `${pattern}<text y="20" fill="url(#p)">Argo</text>`,
      `${pattern}<g fill="url(#p)"><text y="20">Argo</text></g>`,
      '<g text-anchor="middle"><text x="40" y="20" textLength="60">Argo</text></g>',
      '<text id="a" y="20">Argo</text><text y="9"><tref href="#a"/></text>',
    ],
    LANDS_STYLE: [
      `<clipPath id="c"><g>${green}</g></clipPath><linearGradient id="g" opacity=".5">${stops}</linearGradient>${green}`,
      `<pattern id="p" width="4" height="4" display="none"/>${green}`,
      `<style>stop{filter:url(#f)}</style><filter id="f"><feFlood/></filter>${gradient(stops)}${green}`,
      `<clipPath id="c" clipPathUnits="objectBoundingBox"><path d="M0 0H1V1"/></clipPath><g clip-path="url(#c)">${green}</g>`,
    ],
  };
  for (const [name, bodies] of Object.entries(lost))
    for (const body of bodies) expect(await partAt(body), `${name} ${body}`).toBe(LOST);
  const shares = '<rect width="100%" height="100%" fill="#0a0"/><path d="M300 0V150"/>';
  for (const size of ["", 'width="100%" height="100%"', 'width="300"'])
    expect(await partAt(shares, size), `LANDS_NO_SIZE ${size}`).toBe(LOST);
  expect(await partAt(green, ""), "LANDS_NO_SIZE_NEEDED").not.toBe(LOST);
  // The same through the production child, one of each reported kind.
  for (const [body, name] of [
    [lost.LANDS_CURRENT_COLOUR![0]!, "CURRENT_COLOUR"],
    [filtered('<feComposite operator="lighter" in2="SourceGraphic"/>'), "FILTER"],
    [marker + right('fill="#0a0" marker-start="url(#m)"'), "MARKER"],
  ])
    expect(await refusal(svg(beside + body)), `LANDS_CHILD_${name}`).toBe(LOST);
});

test("the same values are drawn where the renderer follows a browser", async () => {
  const at = (body: string, attributes?: string) => partAt(body, attributes);
  for (const body of [
    // A blank attribute is as good as none: what the parent says holds.
    `<g fill="#0a0">${right('fill=""')}</g>`,
    `<g fill="#0a0">${right('fill=" " stroke="" transform="" opacity="" filter=""')}</g>`,
    `<g style="fill:#0a0">${right("fill='' class=\"\"")}</g>`,
    `<style>rect.sail{fill:#0a0}</style>${right('class="sail" fill=""')}`,
    `<g color="#0a0">${right('fill="currentColor"')}</g>`,
    `<g fill="currentColor" color="#0a0">${right("")}</g>`,
    `<g fill="currentColor">${right('fill="#0a0" color="#a00"')}</g>`,
    `<g fill="currentColor" style="fill:#0a0">${right('color="#a00"')}</g>`,
    `<style>.b .a{fill:#0a0}</style><g class="b">${right('class="a"')}</g>`,
    `<style>.a{fill:#0a0}</style><defs><g>${right('id="a" class="a"')}</g></defs><use href="#a"/>`,
    `<linearGradient id="g"><stop stop-color="#0a0"/></linearGradient>${right('fill="url(#g)"')}`,
    `<linearGradient id="g"/>${green}${right('fill="url(#g)"')}`,
    `<svg x="32" width="32" height="32" viewBox="0 0 9 9"><rect width="9" height="9" fill="#0a0"/></svg>`,
    `<symbol id="a" viewBox="0 0 9 9"><rect width="9" height="9" fill="#0a0"/></symbol><use href="#a" x="32" width="32" height="32"/>`,
    '<polygon points="32,0 64,0 64,32 32,32" fill="#0a0"/>',
    '<path d="M32-0H6.4e1V32H32z" fill="#0a0"/>',
    right('fill="#0a0" transform="translate(1 1),scale(1)"'),
    right('fill="#0a0" stroke="#0a0" stroke-width="0"'),
  ])
    expect(await at(body), `LANDS_KEPT ${body}`).toEqual(GREEN);
  for (const primitives of [
    '<feGaussianBlur stdDeviation="1"/>',
    '<feGaussianBlur in="SourceAlpha" stdDeviation="1"/><feOffset dy="1" result="a"/><feMerge><feMergeNode in="a"/><feMergeNode in="SourceGraphic"/></feMerge>',
    '<feDropShadow dx="1" dy="1" stdDeviation="1"/>',
    '<feFlood flood-color="#0a0"/><feComposite operator="in" in2="SourceGraphic"/>',
    '<feColorMatrix values="1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 1 0"/>',
    '<feBlend in2="SourceGraphic"/>',
    '<feMorphology operator="dilate" radius="1"/>',
  ])
    for (const region of ["", 'x="-50%" y="-50%" width="200%" height="200%"'])
      expect(
        await at(
          `<filter id="f" color-interpolation-filters="sRGB" ${region}>${primitives}</filter>${right('fill="#0a0" filter="url(#f)"')}`,
        ),
        `LANDS_FILTER_KEPT ${primitives} ${region}`,
      ).toEqual(GREEN);
  for (const upright of ["translate(1) scale(1 .9)", "rotate(0)", "matrix(1 0 0 1 0 0)"])
    expect(
      await at(
        `<g transform="${upright}">${right('fill="#0a0" style="filter:drop-shadow(1px 0 0 black)"')}</g><g transform="rotate(9)"/>`,
      ),
      `LANDS_UPRIGHT_KEPT ${upright}`,
    ).toEqual(GREEN);
  for (const how of ['filter="url(#f)"', 'style="filter:blur(1px)"'])
    expect(
      await at(
        `<filter id="f"><feGaussianBlur stdDeviation="1"/></filter><g transform="rotate(5 48 16)">${right(`fill="#0a0" ${how}`)}</g>`,
      ),
      `LANDS_TURNED_BLUR_KEPT ${how}`,
    ).toEqual(GREEN);
  // The marker covers the point the test looks at, and the line does not.
  const marker =
    '<marker id="m" markerWidth="32" markerHeight="32" refX="16" refY="16" markerUnits="userSpaceOnUse"><rect width="32" height="32" fill="#0a0" marker-end="none"/></marker>';
  for (const body of [
    '<path d="M32 30L48 16" marker-end="url(#m)"/>',
    '<g marker-end="url(#m)"><path d="M32 30L48 16"/></g>',
    '<style>.a{marker-end:url(#m)}</style><path class="a" d="M32 30L48 16"/>',
    '<style>path{marker-end:url(#m)}</style><path d="M32 30L48 16"/>',
    '<line x1="32" y1="30" x2="48" y2="16" marker-end="url(#m)"/>',
    '<g marker-end="url(#m)"><path d="M32 30L48 16"/><rect width="1" height="1" marker-end="none"/></g>',
  ])
    expect(await at(marker + body), `LANDS_MARKER_KEPT ${body}`).toEqual(GREEN);
  // What is behind a picture is no part of it: on its own the green keeps its colour.
  expect(
    await at(right('fill="#0a0" style="mix-blend-mode:difference"')),
    "LANDS_BLEND_ON_NOTHING",
  ).toEqual(GREEN);
  expect(
    await at(right('fill="#fff"') + right('fill="#f5f" style="mix-blend-mode:difference"')),
    "LANDS_BLEND_ON_PART",
  ).toEqual(GREEN);
});

test("looking for where rules land is bounded", async () => {
  const rules = Array.from({ length: 2_100 }, (_, n) => `g .a${n},*{fill:#0a0}`).join("");
  const crowd = svg(`<style>${rules}</style>${"<g/>".repeat(1_000)}${green}`);
  expect(await refusal(crowd), "LANDS_BOUND").toBe("too_large");
  // Deep, with a style that each level passes on and a copy of every level.
  const deep = `${Array.from({ length: 200 }, (_, n) => `<g id="d${n}" marker-end="none" fill="#0a0">`).join("")}${green}${"</g>".repeat(200)}`;
  expect(await refusal(svg(deep)), "LANDS_DEEP").toBe("image");
});

test("an SVG that is broken, empty, unfaithful or past a bound is refused with its reason", async () => {
  const cases: [string, Uint8Array, SvgRasterRefusal][] = [
    ["unclosed", svg("<g>"), "malformed"],
    ["not UTF-8", Uint8Array.from([...svg("<g/>"), 0xff]), "malformed"],
    ["another root", new TextEncoder().encode("<html/>"), "malformed"],
    ["no size", svg("<rect/>", 'width="0" height="0"'), "unsupported_content"],
    ["nothing drawn", svg("<g/>"), "empty"],
    ["nothing visible", svg('<rect width="9" height="9" opacity="0"/>'), "empty"],
    ["drawn outside", svg('<rect x="900" width="9" height="9"/>'), "empty"],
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
    `<filter id="f"><feMorphology operator="dilate" radius="60"/></filter>${'<rect width="100%" height="100%" filter="url(#f)"/>'.repeat(40)}`,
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
