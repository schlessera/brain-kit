/**
 * A list prop that is not an array is a caller's mistake, not omitted data
 * (#2537). Where the component can still draw, it draws nothing for that list
 * and warns once, also when nothing else was passed. Omitted, null, empty and
 * well-formed lists stay silent.
 *
 * `warnOnce` remembers its messages for the life of the process, so every case
 * renders in its own child.
 */
import { expect, test } from "bun:test";

const PINS_NONE = "MapView: `pins` is not an array; no pin will draw.";
const PINS_SHORTHAND =
  "MapView: `pins` is not an array; the single-pin shorthand will draw instead.";
const PATHS = "MapView: `paths` is not an array; no route will draw.";
const VALUES = "TrendChart: `values` is not an array; no bars will draw.";

const VATHY = { lat: 38.3647, lon: 20.7202 };
const ROUTE = [
  {
    coords: [
      [20.7, 38.4],
      [21, 38.5],
    ],
  },
];

type Name = "MapView" | "TrendChart";

/** Renders twice in a fresh process: the markup, and every warning said. */
async function render(name: Name, props: object) {
  const source = new URL(`../src/blocks/${name}.tsx`, import.meta.url).pathname;
  const script = `import { createElement } from "react";
    import { renderToStaticMarkup } from "react-dom/server";
    import { ${name} } from ${JSON.stringify(source)};
    const warnings = []; console.warn = (text) => warnings.push(text.replace("[brain-ui-kit] ", ""));
    const element = createElement(${name}, ${JSON.stringify(props)});
    const html = renderToStaticMarkup(element);
    renderToStaticMarkup(element);
    console.log(JSON.stringify({ html, warnings }));`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code, `${name} ${JSON.stringify(props)} renders\n${error}`).toBe(0);
  return JSON.parse(out) as { html: string; warnings: string[] };
}

const MAPS: [label: string, props: object, warnings: string[], map: boolean, chip: boolean][] = [
  ["pins malformed, nothing else", { pins: {} }, [PINS_NONE], false, false],
  ["paths malformed, nothing else", { paths: {} }, [PATHS], false, false],
  ["both malformed", { pins: {}, paths: {} }, [PINS_NONE, PATHS], false, false],
  ["pins malformed beside one coordinate", { pins: {}, lat: 38 }, [PINS_NONE], false, false],
  ["pins malformed beside a route", { pins: {}, paths: ROUTE }, [PINS_NONE], true, false],
  ["pins malformed beside the shorthand", { pins: {}, ...VATHY }, [PINS_SHORTHAND], true, true],
  ["both omitted", {}, [], false, false],
  ["both null", { pins: null, paths: null }, [], false, false],
  ["both empty", { pins: [], paths: [] }, [], false, false],
  ["pins supplied", { pins: [VATHY] }, [], true, true],
  ["paths supplied", { paths: ROUTE }, [], true, false],
];

test.each(MAPS)("MapView: %s", async (_label, props, warnings, map, chip) => {
  const drawn = await render("MapView", props);
  expect(drawn.warnings, "MAP_LIST_WARNINGS").toEqual(warnings);
  expect(drawn.html.includes("<svg"), "MAP_ONLY_WITH_A_POSITION").toBe(map);
  expect(drawn.html.includes("<polyline"), "ROUTE_ONLY_FROM_THE_CALLER").toBe(
    "paths" in props && props.paths === ROUTE,
  );
  // The chip prints the first pin's coordinates: no pin, no coordinates.
  expect(/-?\d+\.\d{4}, -?\d+\.\d{4}/.test(drawn.html), "PIN_ONLY_FROM_THE_CALLER").toBe(chip);
});

const CHARTS: [label: string, props: object, warnings: string[], bars: number][] = [
  ["values malformed", { values: {} }, [VALUES], 0],
  ["values omitted", {}, [], 0],
  ["values null", { values: null }, [], 0],
  ["values empty", { values: [] }, [], 0],
  ["values supplied", { values: [3, 5] }, [], 2],
];

test.each(CHARTS)("TrendChart: %s", async (_label, props, warnings, bars) => {
  const drawn = await render("TrendChart", props);
  expect(drawn.warnings, "CHART_LIST_WARNINGS").toEqual(warnings);
  expect(drawn.html.split("trend-track").length - 1, "BARS_FROM_THE_CALLER").toBe(bars);
});
