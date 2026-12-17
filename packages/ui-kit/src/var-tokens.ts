import type { TokenName } from "./tokens.js";

/**
 * `var(--bk-<name>)` — how every colour reaches the DOM.
 *
 * Deliberately no fallback. The argument is typed, so the name is checked; the
 * VALUE comes from the stylesheet and nowhere else, which is what makes a theme
 * swap total rather than partial.
 *
 * Split from `tokens.ts` so components referencing CSS custom properties do not
 * pull the static dark/light/print hex tables into the initial bundle.
 */
export function token(name: TokenName): string {
  return `var(--bk-${name})`;
}

/**
 * Backgrounds, rules and the ink ramp.
 *
 * `line` is the hairline INSIDE a card; `edge` is the card's own border. Ink
 * never comes from alpha — hierarchy is weight and size, and these three are
 * the only source of it, because alpha-muted ink drops 9-12px type under
 * 4.5:1.
 */
export const color = {
  canvas: token("color-canvas"),
  surface: token("color-surface"),
  raised: token("color-raised"),
  line: token("color-line"),
  edge: token("color-edge"),
  ink: token("color-ink"),
  inkDim: token("color-ink-dim"),
  inkMute: token("color-ink-mute"),
  /** Teal one step up: the meter gradient's lighter stop, and `affirm`'s hover
   * fill. Every other tone lifts to `gold`, which already has a name. */
  tealLift: token("color-teal-lift"),
  /** Text ON a `fill`: a solid button, a solid chip, a count badge, the send
   * disc. Near-black in both themes — the design's `--on-fill`. Not `canvas`,
   * which only happens to be the same colour in the dark. */
  onFill: token("on-fill"),
  /** Text on a small disc filled with an accent's INK rather than its fill (a
   * selected option's mark, a done step's bubble): canvas in the dark, surface
   * on paper, because the darkened ink is dark enough to take light text. */
  onInkSolid: token("on-ink-solid"),
} as const;

/**
 * The accents, by the job the colour is doing.
 *
 * In the dark theme all three are the same value, because an accent chosen to
 * glow against the dark canvas works as text, as a fill and as a 7px dot alike. On
 * paper they diverge, which is why the call sites below pick a role rather than
 * "the amber one":
 *
 *   ink   text, icons, borders
 *   fill  solid surfaces that take near-black text on top
 *   mark  6-8px marks, where a darkened accent would read black
 */
export const accent = {
  amber: { ink: token("amber-ink"), fill: token("amber-fill"), mark: token("amber-mark") },
  gold: { ink: token("gold-ink"), fill: token("gold-fill"), mark: token("gold-mark") },
  teal: { ink: token("teal-ink"), fill: token("teal-fill"), mark: token("teal-mark") },
  purple: { ink: token("purple-ink"), fill: token("purple-fill"), mark: token("purple-mark") },
  blue: { ink: token("blue-ink"), fill: token("blue-fill"), mark: token("blue-mark") },
  red: { ink: token("red-ink"), fill: token("red-fill"), mark: token("red-mark") },
  neutral: { ink: token("neutral-ink"), fill: token("neutral-fill"), mark: token("neutral-mark") },
} as const;

/**
 * The three families, each with one job: DM Serif Text for titles, Plus Jakarta
 * Sans for body and labels, JetBrains Mono for paths, states and effects.
 */
export const font = {
  display: "'DM Serif Text',Georgia,serif",
  body: "'Plus Jakarta Sans',sans-serif",
  mono: "'JetBrains Mono',ui-monospace,monospace",
} as const;

/**
 * The canvas palettes, for a consumer that draws outside the DOM — a WebGL
 * graph, a diagram theme — and has to READ a token rather than reference it.
 */
export const canvas = {
  slots: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => token(`canvas-slot-${n}` as TokenName)),
  ramp: [1, 2, 3, 4, 5].map((n) => token(`canvas-ramp-${n}` as TokenName)),
  root: token("canvas-root"),
  other: token("canvas-other"),
  lens: {
    orphan: token("canvas-lens-orphan"),
    unreachable: token("canvas-lens-unreachable"),
    broken: token("canvas-lens-broken"),
    stale: token("canvas-lens-stale"),
  },
  diagram: {
    bg: token("diagram-bg"),
    node: token("diagram-node"),
    cluster: token("diagram-cluster"),
    line: token("diagram-line"),
    clusterBorder: token("diagram-cluster-border"),
    text: token("diagram-text"),
  },
} as const;

/** Named document layers. Native modal dialogs use the browser top layer. */
export const LAYERS = {
  raised: 10,
  popover: 20,
  nav: 30,
  panel: 40,
  banner: 50,
  modal: 60,
} as const;

export const z = {
  raised: "var(--bk-z-raised)",
  popover: "var(--bk-z-popover)",
  nav: "var(--bk-z-nav)",
  panel: "var(--bk-z-panel)",
  banner: "var(--bk-z-banner)",
  modal: "var(--bk-z-modal)",
} as const;
