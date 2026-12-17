/**
 * The static-SVG check's one admission (an embedded font) and the web-font
 * embedding a Nano Banana 3 layered SVG needs to pass it (#5784).
 */
import { describe, expect, test } from "bun:test";

import { rasterLayers, staticSvgProblem } from "../src/svg";
import { embedGoogleFonts, FONT_FETCH_LIMITS } from "../src/svg-fonts";

const FONT_BYTES = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4]);
const FONT_B64 = Buffer.from(FONT_BYTES).toString("base64");
const IMPORT = "https://fonts.googleapis.com/css2?family=Montserrat:wght@800";
const FONT_URL = "https://fonts.gstatic.com/l/font?kit=abc&skey=def&v=v31";

const svg = (style: string, body = '<text class="t">ITHACA HARBOUR — ΙΘΑΚΗ</text>') =>
  `<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">` +
  `<defs><style>${style}.t { font-family: 'Montserrat', sans-serif; }</style></defs>${body}</svg>`;

const fontFace = (source: string) =>
  `@font-face { font-family: 'Montserrat'; font-weight: 800; src: ${source}; }`;

describe("staticSvgProblem admits an embedded font and nothing else new (#5784)", () => {
  test("a font rule spanning attributes cannot hide a handler from the check", () => {
    const spanning =
      `<svg xmlns="http://www.w3.org/2000/svg"><g class="@font-face{src:url(data:font/woff2;base64,${FONT_B64})" ` +
      `onload="alert(1)" data-x="}"/></svg>`;
    expect(staticSvgProblem(spanning), "SVG_FONT_RULE_HIDES_NOTHING").toBe(
      "it contains an event-handler attribute",
    );
  });

  test("an @font-face whose source is a data: font passes", () => {
    expect(
      staticSvgProblem(svg(fontFace(`url(data:font/woff2;base64,${FONT_B64}) format('woff2')`))),
      "SVG_DATA_FONT_ADMITTED",
    ).toBeUndefined();
  });

  const refused: [string, string, RegExp][] = [
    ["a remote font", fontFace(`url(${FONT_URL}) format('woff2')`), /url\(\) reference/],
    [
      "a data: raster inside @font-face",
      fontFace(`url(data:image/png;base64,${FONT_B64}) format('woff2')`),
      /url\(\) reference/,
    ],
    [
      "a data: font beside a remote one",
      fontFace(`url(data:font/woff2;base64,${FONT_B64}) format('woff2'), url(${FONT_URL})`),
      /url\(\) reference/,
    ],
    [
      "a data: font outside @font-face",
      `.t { background: url(data:font/woff2;base64,${FONT_B64}); }`,
      /url\(\) reference/,
    ],
    ["a Google Fonts @import", `@import url('${IMPORT}');`, /url\(\) reference|@import/],
  ];
  for (const [label, style, why] of refused) {
    test(`${label} is still refused`, () => {
      expect(staticSvgProblem(svg(style)), `SVG_FONT_REFUSED_${label}`).toMatch(why);
    });
  }

  test("a script after an embedded font is still found", () => {
    const style = fontFace(`url(data:font/woff2;base64,${FONT_B64}) format('woff2')`);
    expect(staticSvgProblem(svg(style, "<script>alert(1)</script>"))).toMatch(/script/);
  });
});

describe("staticSvgProblem admits a raster layer in an <image> and nowhere else (#5784)", () => {
  const RASTER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString("base64");
  const doc = (body: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${body}</svg>`;

  test("layer spans preserve payload whitespace, quotes and document order", () => {
    const first = `data:image/JPEG;base64,${RASTER}`;
    const second = "data:image/webp;base64,QUJD\nRA==";
    const text = doc(`<image xlink:href = '${first}'/><text>ΙΘΑΚΗ</text><image href="${second}"/>`);
    const layers = rasterLayers(text);
    expect(layers.map(({ start, end }) => text.slice(start, end))).toEqual([first, second]);
    expect(layers.map(({ type, base64 }) => [type, base64])).toEqual([
      ["jpeg", RASTER],
      ["webp", "QUJD\nRA=="],
    ]);
  });

  for (const [label, body] of [
    [
      "a JPEG href",
      `<g id="layer-background"><image href="data:image/jpeg;base64,${RASTER}" width="10" height="10"/></g>`,
    ],
    ["a PNG xlink:href", `<image x="0" xlink:href='data:image/png;base64,${RASTER}'/>`],
    [
      "a WebP href across lines",
      `<image\n  href="data:image/webp;base64,${RASTER.slice(0, 4)}\n${RASTER.slice(4)}"/>`,
    ],
  ] as const) {
    test(`${label} on an <image> passes`, () => {
      expect(staticSvgProblem(doc(body)), `SVG_RASTER_ADMITTED_${label}`).toBeUndefined();
    });
  }

  for (const [label, body, why] of [
    ["an embedded SVG", `<image href="data:image/svg+xml;base64,${RASTER}"/>`, /reference outside/],
    ["a raster on a <use>", `<use href="data:image/png;base64,${RASTER}"/>`, /reference outside/],
    [
      "a raster on a link",
      `<a href="data:image/png;base64,${RASTER}"><rect/></a>`,
      /reference outside/,
    ],
    ["a remote image", `<image href="https://example.org/a.png"/>`, /reference outside/],
    [
      "a handler beside a raster",
      `<image href="data:image/png;base64,${RASTER}" onload="x()"/>`,
      /event-handler/,
    ],
    [
      "a raster in CSS",
      `<rect style="fill: url(data:image/png;base64,${RASTER})"/>`,
      /url\(\) reference/,
    ],
  ] as const) {
    test(`${label} is still refused`, () => {
      expect(staticSvgProblem(doc(body)), `SVG_RASTER_REFUSED_${label}`).toMatch(why);
    });
  }
});

describe("embedGoogleFonts (#5784)", () => {
  /** A transport that serves the stylesheet and the font, and records requests. */
  function transport(
    css = fontFace(`url(${FONT_URL}) format('woff2')`),
    font: Response = new Response(FONT_BYTES, { headers: { "Content-Type": "font/woff2" } }),
  ) {
    const calls: string[] = [];
    const options: { agent: string | null; redirect: RequestRedirect | undefined }[] = [];
    const send = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      options.push({
        agent: new Headers(init?.headers).get("User-Agent"),
        redirect: init?.redirect,
      });
      if (url.startsWith("https://fonts.googleapis.com/")) {
        return new Response(`/* latin */\n${css}\n`, { headers: { "Content-Type": "text/css" } });
      }
      // Any other host would serve the font too: only the embedder's own
      // host rule keeps it out.
      if (url === FONT_URL || url.startsWith("https://fonts.example.org/")) return font;
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    return { calls, send, options };
  }

  test("a Google Fonts @import becomes an inline @font-face that passes the static check", async () => {
    const { calls, send, options } = transport();
    const result = await embedGoogleFonts(svg(`@import url('${IMPORT}');`), send);
    expect(result.embedded).toEqual([IMPORT]);
    expect(result.dropped).toEqual([]);
    expect(result.svg, "SVG_FONT_EMBEDDED").toBe(
      svg(fontFace(`url(data:font/woff2;base64,${FONT_B64}) format('woff2')`)),
    );
    expect(calls).toHaveLength(2);
    for (const { agent, redirect } of options) {
      expect(agent).toMatch(/Chrome/);
      expect(redirect).toBe("error");
    }
    expect(staticSvgProblem(result.svg)).toBeUndefined();
    // The stylesheet is asked for a subset covering the SVG's own text.
    const asked = new URL(calls[0]);
    expect(asked.origin + asked.pathname).toBe("https://fonts.googleapis.com/css2");
    expect(asked.searchParams.get("family")).toBe("Montserrat:wght@800");
    // Printable ASCII and Latin-1 for editing, plus the SVG's own Greek.
    const glyphs = asked.searchParams.get("text") ?? "";
    const required = Array.from({ length: 256 }, (_, i) => i).filter(
      (i) => (i >= 32 && i <= 126) || i >= 160,
    );
    expect(new Set(glyphs)).toEqual(new Set(String.fromCharCode(...required) + "—ΙΘΑΚΗ"));
    expect([...glyphs]).toHaveLength(new Set(glyphs).size);
    expect(calls[1]).toBe(FONT_URL);
  });

  test("an &amp; in the XML is an & in the stylesheet URL", async () => {
    const { calls, send } = transport();
    const named = `${IMPORT}&amp;family=Lora&amp;display=swap`;
    const result = await embedGoogleFonts(svg(`@import url("${named}");`), send);
    expect(result.embedded).toEqual([named]);
    expect(new URL(calls[0]).searchParams.get("display")).toBe("swap");
    expect(new URL(calls[0]).searchParams.getAll("family")).toEqual([
      "Montserrat:wght@800",
      "Lora",
    ]);
  });

  test("an @import from any other host is left for the static check to refuse", async () => {
    const { calls, send } = transport();
    const other = svg(`@import url('https://fonts.example.org/css2?family=X');`);
    const result = await embedGoogleFonts(other, send);
    expect(calls).toHaveLength(0);
    expect(result.svg).toBe(other);
    expect(staticSvgProblem(result.svg), "SVG_OTHER_IMPORT_REFUSED").toMatch(/url\(\)|@import/);
  });

  for (const [format, mime] of [
    ["woff", "woff"],
    ["truetype", "ttf"],
    ["opentype", "otf"],
  ] as const) {
    test(`an explicit subset survives embedding a ${format} font`, async () => {
      const named = `${IMPORT}&amp;text=ITHACA`;
      const { calls, send } = transport(fontFace(`url("${FONT_URL}") format("${format}")`));
      const result = await embedGoogleFonts(svg(`@import url(${named});`), send);
      expect(new URL(calls[0]).searchParams.getAll("text")).toEqual(["ITHACA"]);
      expect(calls.slice(1)).toEqual([FONT_URL]);
      expect(result).toEqual({
        embedded: [named],
        dropped: [],
        svg: svg(fontFace(`url(data:font/${mime};base64,${FONT_B64}) format('${format}')`)),
      });
      expect(staticSvgProblem(result.svg)).toBeUndefined();
    });
  }

  const failures = [
    ["the font cannot be fetched", undefined, "410"],
    [
      "the stylesheet points outside fonts.gstatic.com",
      fontFace(`url(https://fonts.example.org/x.woff2) format('woff2')`),
      "a font outside fonts.gstatic.com",
    ],
    [
      "the stylesheet holds more than @font-face",
      "body { color: red; }",
      "the stylesheet is not @font-face rules alone",
    ],
    [
      "a rule is mixed with other CSS",
      fontFace(`url(${FONT_URL}) format('woff2')`) + "body { color: red; }",
      "the stylesheet is not @font-face rules alone",
    ],
    ["the font lacks a format", fontFace(`url(${FONT_URL})`), "a font source has no format"],
    [
      "the font format is unknown",
      fontFace(`url(${FONT_URL}) format('unknown')`),
      "unsupported font format unknown",
    ],
  ] as const;
  for (const [label, css, why] of failures) {
    test(`when ${label}, the import is dropped and named, and nothing remote remains`, async () => {
      const { calls, send } =
        css === undefined
          ? transport(undefined, new Response("gone", { status: 410 }))
          : transport(css);
      const result = await embedGoogleFonts(svg(`@import url('${IMPORT}');`), send);
      expect(new URL(calls[0]).origin).toBe("https://fonts.googleapis.com");
      expect(calls.slice(1)).toEqual(css === undefined ? [FONT_URL] : []);
      expect(result, `SVG_FONT_DROPPED_${label}`).toEqual({
        embedded: [],
        dropped: [`${IMPORT} (${why})`],
        svg: svg(""),
      });
      expect(staticSvgProblem(result.svg)).toBeUndefined();
    });
  }

  test("an oversized font is dropped rather than written", async () => {
    const big = new Uint8Array(FONT_FETCH_LIMITS.maxBytes + 1);
    const { send } = transport(undefined, new Response(big));
    const result = await embedGoogleFonts(svg(`@import url('${IMPORT}');`), send);
    expect(result).toEqual({
      embedded: [],
      dropped: [`${IMPORT} (font body exceeds 2097152 bytes)`],
      svg: svg(""),
    });
  });

  test("an SVG with no import is returned untouched, with no request", async () => {
    const { calls, send } = transport();
    const plain = svg("");
    expect(await embedGoogleFonts(plain, send)).toEqual({ svg: plain, embedded: [], dropped: [] });
    expect(calls).toHaveLength(0);
  });
});
