/**
 * What the SVG renderer draws as a browser does, and what it leaves out or
 * paints black without a word (#3986). Everything here is what resvg 2.6.2
 * was seen to draw like Chromium. A style, a value or a selector that is not
 * listed counts as lost, so a new one costs a preview and never a wrong one.
 * Nothing here reads a resource: `svg-raster.ts` refuses those before.
 */

/** A part of the document that a value names, and the elements that may bear the name. */
export interface LocalReference {
  id: string;
  /** Empty for a link, which may name any element. */
  of: readonly string[];
  /** A paint with a colour for when the part can't be used. */
  fallback?: boolean;
}

/** A style with its value, as an attribute, a `style` or a rule gives it. */
export type Declaration = readonly [name: string, value: string];

/** The last compound of a selector: what an element has to be for the rule to reach it. */
interface Subject {
  type?: string;
  id?: string;
  classes: string[];
}

/** A rule of a style sheet that the renderer applies. */
export interface StyleRule {
  subject: Subject;
  /** Whether it depends on where the element stands: a browser asks that of the original of a `use`, the renderer of the copy. */
  structural: boolean;
  declarations: readonly Declaration[];
}

/** What a style or an attribute does to the preview. */
export interface Fidelity {
  /** True when a part of the drawing would be missing or another colour. */
  lost: boolean;
  references: LocalReference[];
  /** `stroke-dasharray` is used: the renderer does not scale it to `pathLength`. */
  dashed: boolean;
  /** `white-space` keeps spaces, which the renderer joins. */
  keepsSpaces: boolean;
  /** A selector asks for an attribute. */
  asksAttributes: boolean;
  /** `mix-blend-mode` is used: what a browser puts behind a picture is no part of it to blend with. */
  blends: boolean;
  rules: StyleRule[];
}

export const newFidelity = (): Fidelity => ({
  lost: false,
  references: [],
  dashed: false,
  keepsSpaces: false,
  asksAttributes: false,
  blends: false,
  rules: [],
});

const words = (list: string) => new Set(list.trim().split(/\s+/));

/** A browser reads no number that ends in its point. */
const NUMBER = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?`;
const LENGTH = `${NUMBER}(?:px|em|in|cm|mm|pt|pc|%)?`;
/** Not below zero, where one is an error to a browser. */
const SIZE = `(?!-)${LENGTH}`;
const NAMED_COLOURS = words(`
  aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood
  cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray
  darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen
  darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue
  firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew
  hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
  lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray
  lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue
  mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred
  midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid
  palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple red
  rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray
  slategrey snow springgreen steelblue tan teal thistle tomato transparent turquoise violet wheat white whitesmoke
  yellow yellowgreen`);
const COLOUR_FORM = new RegExp(
  [
    "#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})",
    // Whole numbers or percentages; an opacity is a plain number after a comma.
    String.raw`rgba?\(\s*-?\d+(?:\s*,\s*|\s+)-?\d+(?:\s*,\s*|\s+)-?\d+\s*(?:,\s*${NUMBER}\s*)?\)`,
    String.raw`rgba?\(\s*${NUMBER}%(?:\s*,\s*|\s+)${NUMBER}%(?:\s*,\s*|\s+)${NUMBER}%\s*(?:,\s*${NUMBER}\s*)?\)`,
    String.raw`hsla?\(\s*${NUMBER}(?:\s*,\s*|\s+)${NUMBER}%(?:\s*,\s*|\s+)${NUMBER}%\s*(?:,\s*${NUMBER}\s*)?\)`,
  ]
    .map((form) => `^${form}$`)
    .join("|"),
  "i",
);
const CURRENT = /^current[cC]olor$/;
const isColour = (value: string) =>
  CURRENT.test(value) || NAMED_COLOURS.has(value.toLowerCase()) || COLOUR_FORM.test(value);

type Rule = (value: string, seen: Fidelity) => boolean;
const all = (pattern: string): Rule => {
  const whole = new RegExp(`^(?:${pattern})$`);
  return (value) => whole.test(value);
};
const REFERENCE = /^url\(\s*#([^\s"'()\\%]+)\s*\)\s*/i;
const PAINTED_BY = ["linearGradient", "radialGradient", "pattern"];
const paint: Rule = (value, seen) => {
  const named = REFERENCE.exec(value);
  const rest = named ? value.slice(named[0].length) : value;
  if (named) seen.references.push({ id: named[1]!, of: PAINTED_BY, fallback: isColour(rest) });
  return rest === "none" || (named !== null && rest === "") || isColour(rest);
};
const naming =
  (...of: string[]): Rule =>
  (value, seen) => {
    const named = REFERENCE.exec(value);
    if (named) seen.references.push({ id: named[1]!, of });
    return value === "none" || named?.[0].length === value.length;
  };
const FILTER_FUNCTION = [
  String.raw`blur\((?:${NUMBER}(?:px|em|in|cm|mm|pt|pc)|0)?\)`,
  String.raw`(?:brightness|contrast|grayscale|invert|opacity|saturate|sepia)\((?:${NUMBER}%?)?\)`,
  String.raw`hue-rotate\((?:${NUMBER}(?:deg|rad|grad|turn)|0)?\)`,
  // A shadow of another colour is drawn in another shade.
  String.raw`drop-shadow\((?:${LENGTH}\s+){1,2}${LENGTH}(?:\s+(?:black|#000|rgba?\(\s*0(?:\s*,\s*0){2}\s*(?:,\s*${NUMBER}\s*)?\)))?\)`,
].join("|");
const functions = all(String.raw`(?:(?:${FILTER_FUNCTION})\s*)+`);
const filter: Rule = (value, seen) => naming("filter")(value, seen) || functions(value, seen);
const opacity = all(`${NUMBER}%?`);
const spacing = all(`normal|(?!.*%)${LENGTH}`);
const keyword = all("[a-z-]+");

const BLEND_MODE =
  /^(?:normal|multiply|screen|overlay|darken|lighten|color-dodge|color-burn|hard-light|soft-light|difference|exclusion|hue|saturation|color|luminosity)$/;

/** Every property the renderer applies, with the values it applies as a browser does. */
const DRAWN = new Map<string, Rule>(
  Object.entries({
    fill: paint,
    stroke: paint,
    // As the colour itself the renderer takes it for black.
    color: (value) => !CURRENT.test(value) && isColour(value),
    "stop-color": isColour,
    "flood-color": isColour,
    // Another light is drawn in another shade.
    "lighting-color": all("white|#fff|#ffffff"),
    opacity,
    "fill-opacity": opacity,
    "stroke-opacity": opacity,
    "stop-opacity": opacity,
    "flood-opacity": opacity,
    "stroke-width": all(SIZE),
    "stroke-dashoffset": all(LENGTH),
    "stroke-dasharray": (value, seen) => {
      if (value !== "none") seen.dashed = true;
      return /^none$/.test(value) || value.split(/\s*,\s*|\s+/).every((one) => isLength(one));
    },
    "stroke-miterlimit": all(NUMBER),
    "stroke-linecap": all("butt|round|square"),
    "stroke-linejoin": all("miter|miter-clip|round|bevel|arcs"),
    "paint-order": all(String.raw`(?:(?:normal|fill|stroke|markers)\s*)+`),
    "fill-rule": all("nonzero|evenodd"),
    "clip-rule": all("nonzero|evenodd"),
    "clip-path": naming("clipPath"),
    mask: naming("mask"),
    "mask-type": all("luminance"),
    filter,
    "marker-start": naming("marker"),
    "marker-mid": naming("marker"),
    "marker-end": naming("marker"),
    display: all(
      "none|inline|block|inline-block|flex|inline-flex|grid|inline-grid|table|list-item",
    ),
    visibility: all("visible|hidden|collapse"),
    overflow: all("visible|hidden|scroll|auto"),
    isolation: all("auto|isolate"),
    "mix-blend-mode": (value, seen) => {
      if (value !== "normal") seen.blends = true;
      return BLEND_MODE.test(value);
    },
    "color-interpolation": all("auto|sRGB"),
    "color-interpolation-filters": all("sRGB|linearRGB"),
    "font-size": all(`${SIZE}|xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger`),
    "font-style": all("normal|italic|oblique"),
    "font-weight": all(`normal|bold|bolder|lighter|${NUMBER}`),
    "letter-spacing": spacing,
    "word-spacing": spacing,
    "text-anchor": all("start|middle|end"),
    "text-decoration": all(String.raw`none|(?:(?:underline|overline|line-through)\s*)+`),
    "dominant-baseline": keyword,
    "alignment-baseline": keyword,
    "baseline-shift": all(`baseline|${LENGTH}`),
    "writing-mode": keyword,
    direction: all("ltr"),
    "unicode-bidi": keyword,
    "white-space": (value, seen) => {
      if (/^(?:pre|pre-wrap|break-spaces)$/.test(value)) seen.keepsSpaces = true;
      return keyword(value, seen);
    },
    // As CSS only a scale and a matrix mean the same to both: a browser wants units on the others.
    transform: all(
      String.raw`none|(?:(?:scale\(\s*${NUMBER}\s*(?:,\s*${NUMBER}\s*)?\)|matrix\(\s*${NUMBER}(?:\s*,\s*${NUMBER}){5}\s*\))\s*)+`,
    ),
    "transform-origin": all(String.raw`(?:0|0px)\s+(?:0|0px)`),
  } satisfies Record<string, Rule>),
);

/** Properties a browser gives no part in a still drawing, or which only touch how a font is chosen: text is set in the bundled one. */
const INERT = words(`
  -moz-osx-font-smoothing -webkit-font-smoothing -webkit-print-color-adjust -webkit-tap-highlight-color
  -webkit-text-size-adjust -webkit-user-select -moz-user-select -ms-user-select user-select box-sizing clip
  color-rendering color-scheme content cursor enable-background font-family font-feature-settings font-kerning
  font-optical-sizing font-stretch font-synthesis font-variant-alternates font-variant-east-asian font-variant-ligatures
  font-variant-numeric font-variant-position font-variation-settings forced-color-adjust hyphens image-rendering
  inline-size line-height max-height max-width min-height min-width orphans overflow-wrap pointer-events
  print-color-adjust shape-inside shape-margin shape-padding shape-rendering solid-color solid-opacity tab-size
  text-align text-align-last text-indent text-overflow text-rendering text-size-adjust touch-action transform-box
  transition transition-delay transition-duration transition-property transition-timing-function vertical-align widows
  will-change word-break word-wrap z-index`);
/** Properties whose every value changes the drawing, also one that says nothing for others. */
const ALWAYS_LOST = words("all animation-name cx cy d height r rx ry width x y");
/** With one of these values a property the renderer does not know changes nothing. */
const NOTHING = words("none normal auto 0 0px visible static baseline");

/** What the outermost element may say of its own box: its size is the picture's, and the picture is on white. */
const OUTERMOST =
  /^(?:(?:width|height|margin):.*|background(?:-color)?:(?:white|transparent|#fff|#ffffff|rgb\(255, ?255, ?255\)))$/i;

/** `inert` changes no drawing, `drawn` is drawn like a browser draws it. */
function effectOf(
  name: string,
  value: string,
  seen: Fidelity,
  outermost: boolean,
): "inert" | "drawn" | "lost" {
  if (outermost && OUTERMOST.test(`${name}:${value}`)) return "inert";
  if (INERT.has(name) || name.startsWith("--") || name.startsWith("-inkscape-")) return "inert";
  const rule = DRAWN.get(name);
  if (rule) return value === "inherit" || rule(value, seen) ? "drawn" : "lost";
  return !ALWAYS_LOST.has(name) && NOTHING.has(value) ? "inert" : "lost";
}

const TOKEN = /"(?:[^"\\]|\\[^])*"|'(?:[^'\\]|\\[^])*'|\\[^]|[^"'\\(){}[\];]+|[^]/y;
const REST = -1;
const UNBALANCED = -2;
/** Where the first of `stops` outside a string and brackets is, `REST` without one, or `UNBALANCED`. */
function endOf(css: string, from: number, stops: string): number {
  let depth = 0;
  TOKEN.lastIndex = from;
  for (let at = from; at < css.length; at = TOKEN.lastIndex) {
    const token = TOKEN.exec(css)![0];
    if (token.length > 1) continue;
    if ("\"'\\".includes(token)) return UNBALANCED;
    if (depth === 0 && stops.includes(token)) return at;
    if ("([{".includes(token)) depth++;
    else if (")]}".includes(token)) depth--;
    if (depth < 0) return UNBALANCED;
  }
  return depth ? UNBALANCED : REST;
}
/** An address without quotes can hold what looks like a comment. */
const withoutComments = (css: string) =>
  css.replace(
    /("(?:[^"\\]|\\[^])*"|'(?:[^'\\]|\\[^])*'|url\(\s*[^\s"')][^)]*\))|\/\*[^]*?(?:\*\/|$)/gi,
    (_, text) => text ?? " ",
  );

const IN_UNITS = /^(?:font-size|letter-spacing|word-spacing)$/;
/** One block of declarations, without its braces: those it draws. When `applied` is false, the renderer does not apply it. */
function readBlock(
  css: string,
  seen: Fidelity,
  applied: boolean,
  outermost = false,
): Declaration[] {
  const drawn: Declaration[] = [];
  const lose = () => {
    seen.lost = true;
    return drawn;
  };
  let custom = false;
  for (let at = 0; at < css.length;) {
    const end = endOf(css, at, ";{}");
    if (end === UNBALANCED || (end !== REST && css[end] !== ";")) return lose();
    const text = css.slice(at, end === REST ? css.length : end).trim();
    // The renderer drops a whole block that starts with a semicolon.
    if (!text && at === 0 && end !== REST) return lose();
    at = end === REST ? css.length : end + 1;
    if (!text) continue;
    const declared = /^(-*[a-z_][\w-]*)\s*:\s*([^]*)$/i.exec(text);
    if (!declared) return lose();
    const [, name, value] = declared as unknown as [string, string, string];
    if (name.startsWith("--")) {
      custom = true;
      continue;
    }
    // It neither takes a name in capitals nor lets an important value win.
    if (name !== name.toLowerCase() || /!/.test(value.replace(/"[^"]*"|'[^']*'/g, "")))
      return lose();
    // An attribute can go without a unit, a style can't.
    if (IN_UNITS.test(name) && Number(value)) return lose();
    const effect = effectOf(name, value, seen, outermost);
    if (effect === "lost" || (effect === "drawn" && !applied)) return lose();
    if (effect === "drawn") drawn.push([name, value]);
  }
  // A custom property ends the block for the renderer.
  return drawn.length && custom ? lose() : drawn;
}

const NAME = String.raw`-?[_a-zA-Z\u0080-\uffff][\w\u0080-\uffff-]*`;
const COMPOUND = String.raw`(?=[^\s>+])(?:\*|${NAME})?(?:[.#]${NAME}|\[\s*${NAME}\s*(?:[~|]?=\s*(?:"[^"\\]*"|'[^'\\]*'|${NAME})\s*)?\]|:first-child)*`;
const SELECTOR = new RegExp(String.raw`^${COMPOUND}(?:(?:\s*[>+]\s*|\s+)${COMPOUND})*$`);
const LAST_COMPOUND = new RegExp(`(?:^|[\\s>+])(${COMPOUND})$`);
/** What a selector the renderer follows asks of the element itself. */
function subjectOf(selector: string): StyleRule["subject"] {
  const last = LAST_COMPOUND.exec(selector)![1]!.replace(/\[[^\]]*\]|:first-child/g, "");
  const names = [...last.matchAll(/[.#]?[^.#]+/g)].map(([name]) => name);
  const starting = (mark: string) =>
    names.filter((name) => name[0] === mark).map((name) => name.slice(1));
  const [type] = names.filter((name) => !/^[.#*]/.test(name));
  return { type, id: starting("#")[0], classes: starting(".") };
}

/** Nobody points at a picture or presses it, and an SVG element has no such part. */
const NEVER =
  /:(?:hover|active|focus|focus-visible|focus-within|visited|target)(?![\w(-])|::[\w-]+|:(?:before|after)(?![\w(-])/;

/** The conditions that do not hold for a picture on a light screen. */
const NOT_SHOWN =
  /^(?:only\s+)?(?:print|speech|(?:(?:all|screen)\s+and\s+)?\(\s*(?:prefers-color-scheme\s*:\s*dark|prefers-reduced-motion\s*:\s*reduce|prefers-contrast\s*:\s*(?:more|less)|forced-colors\s*:\s*active)\s*\))$/i;
const WITHOUT_EFFECT = /^@(?:charset|namespace|font-face|page|(?:-\w+-)?keyframes)$/;

/** Notes what a style sheet does that the renderer does not. `applied` is false inside a rule it skips. */
export function readSheet(source: string, seen: Fidelity, applied = true): void {
  const css = applied ? withoutComments(source) : source;
  const lose = () => void (seen.lost = true);
  for (let at = 0; at < css.length && !seen.lost;) {
    if (/\s/.test(css[at]!)) {
      at++;
      continue;
    }
    const rule = css[at] === "@";
    const start = endOf(css, at, rule ? "{;" : "{;}");
    if (start < 0) return lose();
    const head = css.slice(at, start).trim();
    if (css[start] !== "{") {
      // A statement: a list of layers, a character set, a namespace.
      if (!rule) return lose();
      at = start + 1;
      continue;
    }
    const end = endOf(css, start + 1, "}");
    if (end < 0) return lose();
    const body = css.slice(start + 1, end);
    at = end + 1;
    if (rule) {
      const [name, condition] = [
        /^@[\w-]*/.exec(head)![0].toLowerCase(),
        head.replace(/^@[\w-]*\s*/, ""),
      ];
      if (WITHOUT_EFFECT.test(name)) continue;
      if (name === "@media" && condition.split(",").every((one) => NOT_SHOWN.test(one.trim())))
        continue;
      readSheet(body, seen, false);
      continue;
    }
    const selectors = head.split(",").map((one) => one.trim());
    if (/\(/.test(head)) readBlock(body, seen, false);
    else {
      const met = selectors.filter((one) => !NEVER.test(one.replace(/\[[^\]]*\]/g, "")));
      const followed = applied && met.every((one) => SELECTOR.test(one));
      if (!met.length) continue;
      const declarations = readBlock(body, seen, followed);
      if (!followed || !declarations.length) continue;
      for (const one of met) {
        const structural = /[\s>+]|:first-child/.test(one.replace(/\[[^\]]*\]/g, ""));
        seen.asksAttributes ||= one.includes("[");
        seen.rules.push({ subject: subjectOf(one), structural, declarations });
      }
    }
  }
}

const isLength = (value: string) => LENGTH_ONLY.test(value);
const LENGTH_ONLY = new RegExp(`^${LENGTH}$`);
const length = all(LENGTH);
const COMMA = String.raw`(?:\s*,\s*|\s+)`;
const listOf = (one: string) => all(`${one}(?:${COMMA}${one})*`);
const lengths = listOf(LENGTH);
/** Larger than nothing: a browser draws nothing at zero, or takes it as absent. */
const extent: Rule = (value) => isLength(value) && parseFloat(value) > 0;
const never: Rule = () => false;

const TRANSFORM = new RegExp(
  String.raw`\s*(matrix|translate|scale|rotate|skewX|skewY)\s*\(\s*(${NUMBER}(?:(?:${COMMA})?${NUMBER})*)\s*\)\s*,?`,
  "y",
);
const ARGUMENTS: Record<string, number[]> = {
  matrix: [6],
  translate: [1, 2],
  scale: [1, 2],
  rotate: [1, 3],
  skewX: [1],
  skewY: [1],
};
/** A list of transforms as the attribute spells it. `flat`: also one that makes everything a line or a point. */
const transforms =
  (flat: boolean): Rule =>
  (value) => {
    const list = value.trim();
    let area = 1;
    TRANSFORM.lastIndex = 0;
    for (let at = 0; at < list.length; at = TRANSFORM.lastIndex) {
      const one = TRANSFORM.exec(list);
      if (!one) return false;
      const n = one[2]!.match(new RegExp(NUMBER, "g"))!.map(Number);
      if (!ARGUMENTS[one[1]!]!.includes(n.length)) return false;
      if (one[1] === "scale") area *= n[0]! * (n[1] ?? n[0]!);
      if (one[1] === "matrix") area *= n[0]! * n[3]! - n[1]! * n[2]!;
    }
    return (flat || area !== 0) && !list.endsWith(",");
  };

/** Whether a list of transforms the renderer follows does more than move and enlarge. */
export function turns(value: string): boolean {
  for (const [, name, list] of value.matchAll(new RegExp(TRANSFORM, "g"))) {
    const n = list!.match(new RegExp(NUMBER, "g"))!.map(Number);
    if (/^(?:rotate|skew)/.test(name!) && n[0]) return true;
    if (name === "scale" && n.some((one) => one < 0)) return true;
    if (name === "matrix" && (n[1] || n[2] || n[0]! < 0 || n[3]! < 0)) return true;
  }
  return false;
}

/** The attributes that place and size an element, with the values the renderer reads as a browser does. */
const PLACED = new Map<string, Rule>([
  ..."x y dx dy width height cx cy r rx ry x1 y1 x2 y2 fx fy refX refY markerWidth markerHeight startOffset"
    .split(" ")
    .map((name): [string, Rule] => [name, length]),
  ["textLength", extent],
  ["offset", opacity],
  ["fr", all("[+-]?0*(?:\\.0*)?(?:px|%)?")],
  ["orient", all(`auto|${NUMBER}(?:deg|rad|grad|turn)?`)],
  ["vector-effect", all("none")],
  ["font-variant", all("normal")],
  ["font-size-adjust", all("none")],
  ["mask-type", all("luminance|alpha")],
  // Whatever else is wrong with a path, both draw it up to there.
  ["d", (value) => !/\d\.(?!\d)/.test(value)],
  ["points", all(String.raw`\s*${NUMBER}(?:(?:${COMMA})?${NUMBER})*\s*`)],
  ["transform", transforms(true)],
  ["gradientTransform", transforms(false)],
  ["patternTransform", transforms(false)],
  [
    "viewBox",
    (value) => {
      const box = value.trim();
      const [, , width = 0, height = 0] = box.split(/\s*,\s*|\s+/).map(Number);
      return VIEW_BOX.test(box) && width > 0 && height > 0;
    },
  ],
  [
    "preserveAspectRatio",
    all(String.raw`\s*(?:none|x(?:Min|Mid|Max)Y(?:Min|Mid|Max))(?:\s+(?:meet|slice))?\s*`),
  ],
]);
const VIEW_BOX = new RegExp(`^${NUMBER}(?:${COMMA}${NUMBER}){3}$`);

const rulesOf = (names: string, rule: Rule) =>
  names.split(" ").map((name): [string, Rule] => [name, rule]);
/** What a filter may read: not the page behind, nor the paint of the element. */
const input: Rule = (value) => !/^(?:Background(?:Image|Alpha)|(?:Fill|Stroke)Paint)$/.test(value);
const PRIMITIVE: [string, Rule][] = [
  ...rulesOf("x y", length),
  ...rulesOf("width height", extent),
  ...rulesOf("in in2", input),
  ["result", (value) => input(value, newFidelity()) && !/^Source(?:Graphic|Alpha)$/.test(value)],
];
const blur: [string, Rule] = ["stdDeviation", listOf(NUMBER)];
/**
 * What only one element says, or says in its own way. A filter primitive that
 * is not here is drawn in another way, or at another scale: a tile, noise,
 * light, a displacement, a convolution, a picture.
 */
const OF_ELEMENT = new Map<string, Map<string, Rule>>(
  Object.entries({
    svg: [...rulesOf("width height", extent), ["transform", never]],
    use: rulesOf("width height", extent),
    symbol: rulesOf("x y transform", never),
    text: rulesOf("x y dx dy", lengths),
    tspan: [...rulesOf("x y dx dy", lengths), ["transform", never]],
    textPath: rulesOf("transform rotate", never),
    filter: PRIMITIVE.slice(0, 4),
    radialGradient: rulesOf("r", extent),
    feBlend: PRIMITIVE,
    feColorMatrix: PRIMITIVE,
    feComponentTransfer: PRIMITIVE,
    feComposite: [...PRIMITIVE, ["operator", all("over|in|out|atop|xor|arithmetic")]],
    feDropShadow: [...PRIMITIVE, blur],
    feFlood: PRIMITIVE,
    feGaussianBlur: [...PRIMITIVE, blur],
    feMerge: PRIMITIVE,
    feMorphology: [
      ...PRIMITIVE,
      ["radius", all(String.raw`(?=.*[1-9])(?!.*-)${NUMBER}(?:${COMMA}${NUMBER})?`)],
    ],
    feMergeNode: PRIMITIVE,
    // A browser measures the region of its input in another way.
    feOffset: [...PRIMITIVE, ...rulesOf("x y width height", never)],
    feFuncA: [],
    feFuncB: [],
    feFuncG: [],
    feFuncR: [],
  } satisfies Record<string, [string, Rule][]>).map(([name, rules]) => [
    name,
    new Map(rules as [string, Rule][]),
  ]),
);
const TRIMMED = words("fill stroke color stop-color flood-color lighting-color");

/** Whether the renderer draws this element as a browser does, if its attributes allow it. */
export const isDrawn = (element: string) =>
  element !== "tref" && (!/^fe[A-Z]/.test(element) || OF_ELEMENT.has(element));

/**
 * Whether a blank value of this attribute is as good as none. A blank measure
 * is a zero to a browser on some elements and the usual size on others.
 */
export const isBlankNone = (element: string, name: string) =>
  name === "transform" || !(OF_ELEMENT.get(element)?.has(name) || PLACED.has(name));

/**
 * Notes what an attribute without a namespace, on an SVG element, says that
 * the renderer does not draw, and returns the styles it gives. A blank one is
 * no value to a browser and has to be taken out first.
 */
export function readAttribute(
  element: string,
  name: string,
  value: string,
  seen: Fidelity,
  /** Whether the element is the document's own. */
  outermost: boolean,
): readonly Declaration[] {
  if (name === "style") return readBlock(withoutComments(value), seen, true, outermost);
  const placed = OF_ELEMENT.get(element)?.get(name) ?? PLACED.get(name);
  const rule = placed ?? DRAWN.get(name);
  if (!rule) return [];
  const read = TRIMMED.has(name) ? value.trim() : value;
  if ((placed || read !== "inherit") && !rule(read, seen)) seen.lost = true;
  return placed ? [] : [[name, read]];
}
