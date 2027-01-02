/**
 * Where a style lands in an SVG (#3986). `svg-fidelity.ts` knows which values
 * the renderer draws; whether one is right can also depend on the element it
 * reaches, by an attribute, by a rule or from a parent. A rule counts for each
 * element it could reach, so a doubt costs a preview and never a wrong one.
 */
import { turns, type Declaration, type StyleRule } from "./svg-fidelity.js";

export interface StyledElement {
  local: string;
  /** Its place in the list of elements, -1 for the document's own. */
  parent: number;
  id?: string;
  classes: string[];
  /** By its own attributes, then by its `style`. */
  attributes: Declaration[];
  style: readonly Declaration[];
  /** What a `use` names. */
  uses?: string;
  /** Of a path: it has a closed part, or an arc. */
  closed?: boolean;
  arcs?: boolean;
  /** One of its measures is a share of the window it is in. */
  relative?: boolean;
  /** A text sets a width or moves its letters: the renderer finds its middle and its end without that. */
  shifted?: boolean;
  /** Its attributes turn, slant or mirror what is in it. */
  turned?: boolean;
}

/** The parts of the document that a style names, and that both draw alike for some elements only. */
interface NamedParts {
  /** Clips and masks measured by the box of what they cut. */
  boxed: ReadonlySet<string>;
  /** The renderer fills each letter of a text by itself. */
  patterns: ReadonlySet<string>;
  /** Gradients of a single stop: the renderer strokes a level line with their colour, a browser with nothing. */
  flat: ReadonlySet<string>;
  /** Filters that do not do the same in every direction. */
  directed: ReadonlySet<string>;
}

/** Comparing rules with elements stops here, and the drawing is refused. */
const CASCADE_MAX_STEPS = 2_000_000;

const words = (list: string) => new Set(list.split(" "));
const BOXES = "a circle ellipse g image line path polygon polyline rect switch text use";
const isNot =
  (...values: string[]) =>
  (value: string) =>
    !values.includes(value);
const applied = isNot("none");

/** Styles that both draw alike on some elements only: with which value they do something, and on which. */
const ONLY_ON = new Map<string, { does: (value: string) => boolean; on: Set<string> }>([
  [
    "display",
    { does: (value) => value === "none", on: words(`${BOXES} defs stop svg textPath tspan`) },
  ],
  ["opacity", { does: isNot("1", "100%"), on: words(BOXES) }],
  ["filter", { does: applied, on: words(BOXES) }],
  ["mask", { does: applied, on: words(BOXES) }],
  ["clip-path", { does: applied, on: words(`${BOXES} clipPath`) }],
  ["transform", { does: applied, on: words(BOXES) }],
  ["mix-blend-mode", { does: isNot("normal"), on: words(BOXES) }],
  ["isolation", { does: isNot("auto"), on: words(BOXES) }],
  ["baseline-shift", { does: isNot("baseline", "0"), on: words("tspan") }],
]);

/** A part measured by a box cuts nothing off one without width or height in the renderer. These always have one. */
const HAS_BOX = words("circle ellipse image polygon rect text");

/** The bits of what a parent passes on to its children. */
const MARKED_START = 1024;
const MARKED_END = 1;
const MARKED_MIDDLE = 2;
/** The renderer works `currentColor` out where it is given, a browser where it is used. */
const FILL_CURRENT = 4;
const STROKE_CURRENT = 8;
/** And an `em` the other way round. */
const RELATIVE = 16;
const FILL_PATTERN = 32;
const STROKE_PATTERN = 64;
const ANCHORED = 128;
const STROKE_FLAT = 2048;
/** Not a style either: the renderer applies a filter as if its element stood upright. */
const TURNED = 4096;
/** Not a style, but where the element is. */
const IN_MARKER = 256;
const IN_COPY = 512;
const MARKED = MARKED_START | MARKED_MIDDLE | MARKED_END;
const NAMED = /^url\(\s*#([^\s)]+)/i;

type Passed = (value: string, parts: NamedParts) => number;
const names = (value: string, parts: ReadonlySet<string>) =>
  parts.has(NAMED.exec(value)?.[1] ?? "");
const paint =
  (current: number, pattern: number, flat = 0): Passed =>
  (value, parts) =>
    (/currentcolor/i.test(value) ? current : 0) |
    (names(value, parts.patterns) ? pattern : 0) |
    (names(value, parts.flat) ? flat : 0);
const marks =
  (bit: number): Passed =>
  (value) =>
    /^url/i.test(value) ? bit : 0;
const relative: Passed = (value) => (/em/.test(value) ? RELATIVE : 0);
/** The bits an inherited style can set, and those it sets with a value. */
const INHERITED = new Map<string, { bits: number; of: Passed }>([
  ["marker-start", { bits: MARKED_START, of: marks(MARKED_START) }],
  ["marker-end", { bits: MARKED_END, of: marks(MARKED_END) }],
  ["marker-mid", { bits: MARKED_MIDDLE, of: marks(MARKED_MIDDLE) }],
  ["fill", { bits: FILL_CURRENT | FILL_PATTERN, of: paint(FILL_CURRENT, FILL_PATTERN) }],
  [
    "stroke",
    {
      bits: STROKE_CURRENT | STROKE_PATTERN | STROKE_FLAT,
      of: paint(STROKE_CURRENT, STROKE_PATTERN, STROKE_FLAT),
    },
  ],
  ["text-anchor", { bits: ANCHORED, of: (value) => (value === "start" ? 0 : ANCHORED) }],
  // Several styles for one bit: none can take away what another gives.
  ...[
    "stroke-width",
    "stroke-dasharray",
    "stroke-dashoffset",
    "letter-spacing",
    "word-spacing",
  ].map((name): [string, { bits: number; of: Passed }] => [name, { bits: 0, of: relative }]),
]);

/** Whether an element shows the two at odds. `has`: the bits it has from its parent or by itself. */
function atOdds(element: StyledElement, has: number): boolean {
  const { local } = element;
  if (/^(?:circle|ellipse|rect)$/.test(local)) {
    if (has & MARKED) return true;
  } else if (/^(?:line|path|polygon|polyline)$/.test(local)) {
    // The renderer draws no marker in a marker, turns those of a closed line another way, and marks an arc within.
    const closed = element.closed || local === "polygon";
    if (has & MARKED && (closed || has & IN_MARKER)) return true;
    if (has & MARKED_MIDDLE && element.arcs) return true;
    if (has & STROKE_FLAT) return true;
  } else if (/^(?:a|text|textPath|tspan)$/.test(local)) {
    if (has & (FILL_PATTERN | STROKE_PATTERN) || (has & ANCHORED && element.shifted)) return true;
  }
  return (has & IN_COPY) !== 0 && element.relative === true;
}

/** The rules by what their subject asks for, so that an element meets few that can't reach it. */
function indexed(rules: readonly StyleRule[]) {
  const index = new Map<string, StyleRule[]>();
  for (const rule of rules) {
    const { id, classes, type } = rule.subject;
    const key = id ? `#${id}` : classes[0] ? `.${classes[0]}` : (type ?? "*");
    const list = index.get(key);
    if (list) list.push(rule);
    else index.set(key, [rule]);
  }
  return index;
}

/** `lost` when a style could reach an element on which the two draw it differently, `long` past the limit. */
export function cascade(
  elements: readonly StyledElement[],
  rules: readonly StyleRule[],
  parts: NamedParts,
): "drawn" | "lost" | "long" {
  const index = indexed(rules);
  let steps = 0;
  const ids = new Map<string, number>();
  const children: number[][] = elements.map(() => []);
  elements.forEach((element, at) => {
    if (element.id && !ids.has(element.id)) ids.set(element.id, at);
    if (element.parent >= 0) children[element.parent]!.push(at);
  });
  const targets = elements.map(({ uses }) => (uses === undefined ? undefined : ids.get(uses)));

  // Every part that a `use` copies.
  const copied = new Set<number>();
  const queue = targets.filter((at) => at !== undefined);
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    if (copied.has(at)) continue;
    copied.add(at);
    queue.push(...children[at]!);
  }

  const given: number[] = [];
  /** The styles an element settles for itself, whatever its parent says. */
  const own: number[] = [];
  const recolours: boolean[] = [];
  const resizes: boolean[] = [];
  const filtered: boolean[] = [];
  for (const [at, element] of elements.entries()) {
    const { local } = element;
    let passes = local === "marker" ? IN_MARKER : 0;
    if (local === "symbol" || (local === "svg" && copied.has(at))) passes |= IN_COPY;
    // A marker can follow its line.
    if (element.turned || local === "marker") passes |= TURNED;
    let settled = 0;
    const read = ([name, value]: Declaration, certain: boolean): boolean => {
      steps++;
      const only = ONLY_ON.get(name);
      if (only?.does(value) && !only.on.has(local)) {
        // The outermost element is drawn as a group.
        if (element.parent >= 0 || name !== "opacity") return false;
      }
      const cuts = /^(?:clip-path|mask)$/.test(name);
      if ((cuts || name === "filter") && applied(value) && targets[at] !== undefined) {
        // The renderer applies it within the window of the copy, a browser around it.
        if (/^(?:svg|symbol)$/.test(elements[targets[at]]!.local)) return false;
      }
      if (cuts && names(value, parts.boxed) && !HAS_BOX.has(local)) return false;
      if (name === "filter" && (names(value, parts.directed) || value.includes("drop-shadow")))
        filtered[at] = true;
      if (name === "transform" && turns(value)) passes |= TURNED;
      if (value === "inherit") return true;
      if (name === "color") recolours[at] = true;
      if (name === "font-size") resizes[at] = true;
      const inherited = INHERITED.get(name);
      if (!inherited) return true;
      if (certain) {
        settled |= inherited.bits;
        passes &= ~inherited.bits;
      }
      passes |= inherited.of(value, parts);
      return true;
    };
    for (const one of element.attributes) if (!read(one, true)) return "lost";
    for (const key of [
      "*",
      local,
      ...(element.id ? [`#${element.id}`] : []),
      ...element.classes.map((name) => `.${name}`),
    ])
      for (const { subject, structural, declarations } of index.get(key) ?? []) {
        if (++steps > CASCADE_MAX_STEPS) return "long";
        if (subject.type && subject.type !== local) continue;
        if (subject.id && subject.id !== element.id) continue;
        if (!subject.classes.every((name) => element.classes.includes(name))) continue;
        if (structural && copied.has(at)) return "lost";
        for (const one of declarations) if (!read(one, false)) return "lost";
      }
    for (const one of element.style) if (!read(one, true)) return "lost";
    given.push(passes);
    own.push(settled);
  }

  // What each element gets from its parent and from each `use` that copies it. A bit is only ever added.
  const got: number[] = elements.map(() => 0);
  const reached = elements.map((_, at) => at);
  for (let at = reached.pop(); at !== undefined; at = reached.pop()) {
    const open = got[at]! & ~own[at]!;
    const has = open | given[at]!;
    if (atOdds(elements[at]!, has)) return "lost";
    if (has & TURNED && filtered[at]) return "lost";
    if (open & (FILL_CURRENT | STROKE_CURRENT) && recolours[at]) return "lost";
    if (open & RELATIVE && resizes[at]) return "lost";
    const target = targets[at];
    for (const next of target === undefined ? children[at]! : [...children[at]!, target])
      if ((got[next]! | has) !== got[next]) {
        got[next]! |= has;
        reached.push(next);
      }
  }
  return "drawn";
}
