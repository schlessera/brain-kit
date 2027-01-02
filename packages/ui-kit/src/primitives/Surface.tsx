import { useRef, type CSSProperties, type ReactNode } from "react";

import { useWholeButtonDiagnostic } from "../internal/native-button-dev.js";
import { Icon, type IconName } from "./Icon.js";
import { accent, color, font, token } from "../var-tokens.js";
import type { Emphasis, Tone } from "../types.js";

/**
 * The card shell every panel is built on.
 *
 * `emphasis`: hairline = inert container, strong = interactive, bold = needs a
 * decision, dashed = stale or unverified.
 *
 * **Interaction states landed in wave 1b.** `.bk-row`, not `.bk-control`, and
 * this is the component the −2 focus offset was written for: a Surface sets
 * `overflow: hidden`, so a ring at +2 on a Surface inside a Surface is drawn
 * outside the inner box and clipped away entirely. Hover is the tone's tint one
 * step up (`--bk-surface-hover-tint-*`); the border does not move, because it
 * is what carries the tone and D20 forbids a hover that changes what a thing
 * means.
 *
 * `emphasis="strong"` is the design's word for "interactive", but the button is
 * still gated on `onClick` and not on the emphasis: emphasis is paint, a
 * handler is behaviour, and a card that looks tappable without being tappable
 * is the failure the gating rule exists to prevent.
 *
 * **Native button semantics (#2762):**
 * - Without `onClick`, `Surface` renders a plain inert `<div>`.
 * - With `onClick` and `label`, the outer card stays a `<div>` and `label`
 *   renders as a native `<button type="button">` stretched over the card via
 *   `::after`, so its accessible name is `label` alone and inner interactive
 *   controls remain reachable above the overlay.
 * - With `onClick` and no `label`, the card itself renders as a native
 *   `<button type="button">` whose accessible name comes from its text content.
 *   Because HTML forbids flow and interactive content inside `<button>`,
 *   callers must pass phrasing content only (text, inline `<span>`, icons with
 *   no nested controls). Development builds warn on flow or interactive
 *   descendants and on an empty accessible name; compose a labelled `Surface`
 *   or an inert `Surface` holding an operable row when block or interactive
 *   children are needed.
 * - Toggling `onClick` on an unlabelled `Surface` swaps its root element
 *   between `<div>` and `<button>`, which remounts child React state. Keep
 *   clickability stable across renders or lift stateful children if state must
 *   survive a clickability toggle.
 */
export interface SurfaceProps {
  tone?: Tone;
  emphasis?: Emphasis;
  /** Turns on the mono/uppercase header row. */
  label?: string;
  labelIcon?: IconName;
  /** Right-aligned in the header row. */
  meta?: string;
  /** Positive padding reserves at least 4px for outside focus indicators; 0 is a flush row stack. */
  pad?: number;
  radius?: number;
  /** Forces the tone tint on; `bold` implies it. */
  tint?: boolean;
  children?: ReactNode;
  onClick?: () => void;
}

interface ToneSkin {
  fg: string;
  border: string;
  tint: string;
}

/** Surface tints sit at 5-6%, the quiet end of the design's 4-10% range — a
 * card is a large field. Note the neutral row: its "tint" is the plain surface
 * colour and its border is the in-card hairline, not the card edge. Both
 * deliberate, and both resolved in `theme.css` rather than here. */
const TONES: Record<Tone, ToneSkin> = {
  amber: {
    fg: accent.amber.ink,
    border: token("surface-border-amber"),
    tint: token("surface-tint-amber"),
  },
  gold: {
    fg: accent.gold.ink,
    border: token("surface-border-gold"),
    tint: token("surface-tint-gold"),
  },
  teal: {
    fg: accent.teal.ink,
    border: token("surface-border-teal"),
    tint: token("surface-tint-teal"),
  },
  purple: {
    fg: accent.purple.ink,
    border: token("surface-border-purple"),
    tint: token("surface-tint-purple"),
  },
  blue: {
    fg: accent.blue.ink,
    border: token("surface-border-blue"),
    tint: token("surface-tint-blue"),
  },
  red: { fg: accent.red.ink, border: token("surface-border-red"), tint: token("surface-tint-red") },
  neutral: {
    fg: accent.neutral.ink,
    border: token("surface-border-neutral"),
    tint: token("surface-tint-neutral"),
  },
};

/** Hover only. Same seven names as `TONES`, one step up, resolved in
 * `theme.css`. Kept as its own table rather than a fourth field on `ToneSkin`
 * so the rest skin stays exactly what the design drew. */
const HOVER_TINTS: Record<Tone, string> = {
  amber: token("surface-hover-tint-amber"),
  gold: token("surface-hover-tint-gold"),
  teal: token("surface-hover-tint-teal"),
  purple: token("surface-hover-tint-purple"),
  blue: token("surface-hover-tint-blue"),
  red: token("surface-hover-tint-red"),
  neutral: token("surface-hover-tint-neutral"),
};

export function Surface(p: SurfaceProps) {
  const t = TONES[p.tone || "neutral"] || TONES.neutral;
  const em = p.emphasis || "hairline";
  const requestedPad = Number(p.pad ?? 12);
  const pad = requestedPad > 0 ? Math.max(4, requestedPad) : requestedPad;
  const radius = Number(p.radius) || 14;
  const toned = Boolean(p.tone && p.tone !== "neutral");
  const tinted = p.tint === true || em === "bold";
  const act = Boolean(p.onClick);
  const stretched = act && Boolean(p.label);
  const wholeButton = act && !p.label;
  const buttonRef = useRef<HTMLButtonElement>(null);

  useWholeButtonDiagnostic("Surface", wholeButton, buttonRef, {
    checkEmptyName: true,
    emptyNameMessage:
      "Surface: an actionable Surface without a label needs text content for its name.",
    remedy:
      "Give the Surface a label (stretched title button), or compose an inert Surface around an operable row.",
  });

  const border =
    em === "none"
      ? "none"
      : em === "bold"
        ? `2px solid ${t.border}`
        : em === "dashed"
          ? `1px dashed ${t.border}`
          : `1px solid ${toned ? t.border : em === "strong" ? color.edge : color.line}`;

  const bg = tinted || toned ? t.tint : color.surface;
  const hoverBg = HOVER_TINTS[p.tone || "neutral"] || HOVER_TINTS.neutral;

  const box: CSSProperties = {
    border,
    borderRadius: radius,
    boxSizing: "border-box",
    ...(stretched ? {} : { background: bg }),
    overflow: "hidden",
    flex: "none",
    cursor: act ? "pointer" : "default",
    // The tone's tint one step up. Neutral resolves to `raised`, which is
    // D20's literal "surface one step up".
    ...({
      "--hv-bg": act ? hoverBg : undefined,
      ...(stretched ? { "--bk-card-bg": bg, "--bk-card-radius": `${radius}px` } : {}),
    } as CSSProperties),
  };
  const head: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: 7,
    padding: `${pad}px ${pad}px 0`,
    font: `600 9.5px/1 ${font.mono}`,
    letterSpacing: ".08em",
    textTransform: "uppercase",
    color: toned ? t.fg : color.inkMute,
  };
  const metaStyle: CSSProperties = {
    marginLeft: "auto",
    textTransform: "none",
    letterSpacing: "normal",
    color: color.inkMute,
    fontWeight: 500,
  };
  const body: CSSProperties = {
    padding: pad,
    paddingTop: p.label ? 9 : pad,
    ...(pad === 0 ? { borderRadius: "inherit" } : {}),
  };

  if (wholeButton) {
    return (
      <button
        ref={buttonRef}
        type="button"
        data-surface=""
        style={{ ...box, display: "block", width: "100%" }}
        className="bk-row"
        onClick={p.onClick}
      >
        <span
          style={{ ...body, display: "block" }}
          className={pad === 0 ? "bk-focus-clip" : undefined}
        >
          {p.children ?? null}
        </span>
      </button>
    );
  }

  return (
    <div style={box} className={stretched ? "bk-stretched-card" : undefined}>
      {p.label ? (
        <div style={head}>
          {p.labelIcon ? (
            <Icon icon={p.labelIcon} size={12} color={toned ? t.fg : color.inkMute} />
          ) : null}
          {stretched ? (
            <button type="button" className="bk-stretched-trigger" onClick={p.onClick}>
              {p.label}
            </button>
          ) : (
            p.label
          )}
          {p.meta ? <span style={metaStyle}>{p.meta}</span> : null}
        </div>
      ) : null}
      <div style={body} className={pad === 0 ? "bk-focus-clip" : undefined}>
        {p.children ?? null}
      </div>
    </div>
  );
}
