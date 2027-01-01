import type { CSSProperties, ReactElement } from "react";

import { Icon, type IconName } from "../primitives/Icon.js";
import type { ButtonTone } from "../types.js";
import { accent, color, font, token } from "../var-tokens.js";

interface ButtonSkin {
  background: string;
  color: string;
  border: string;
}

const BUTTON_SKINS: Record<ButtonTone, ButtonSkin> = {
  // primary and affirm are filled surfaces taking near-black text, so they take
  // the `fill` role; the four outline tones are text, and take `ink`.
  primary: {
    background: accent.amber.fill,
    color: color.onFill,
    border: `1px solid ${token("button-border-primary")}`,
  },
  affirm: {
    background: accent.teal.fill,
    color: color.onFill,
    border: `1px solid ${token("button-border-affirm")}`,
  },
  ghost: { background: "transparent", color: color.inkDim, border: `1px solid ${color.edge}` },
  quiet: { background: "transparent", color: color.inkMute, border: `1px solid ${color.edge}` },
  danger: {
    background: "transparent",
    color: accent.red.ink,
    border: `1px solid ${token("button-border-danger")}`,
  },
  suggest: {
    background: token("button-tint-suggest"),
    color: accent.amber.ink,
    border: `1px solid ${token("button-border-suggest")}`,
  },
};

/**
 * Hover, per tone, as the three custom properties `components.css` reads.
 *
 * The values are the design's: primary and affirm lift to the next step of
 * their own hue, the two quiet tones lift to `raised` with the hover border,
 * and danger and suggest deepen their own tint. No tone becomes another tone.
 */
// A custom property is not in React's CSSProperties, so each entry is cast.
const BUTTON_HOVERS: Record<ButtonTone, CSSProperties> = {
  primary: {
    "--hv-bg": token("button-hover-bg-primary"),
    "--hv-bd": token("button-hover-border-primary"),
    "--hv-fg": token("button-hover-fg-primary"),
  } as CSSProperties,
  affirm: {
    "--hv-bg": token("button-hover-bg-affirm"),
    "--hv-bd": token("button-hover-border-affirm"),
    "--hv-fg": token("button-hover-fg-affirm"),
  } as CSSProperties,
  ghost: {
    "--hv-bg": token("button-hover-bg-ghost"),
    "--hv-bd": token("button-hover-border-ghost"),
    "--hv-fg": token("button-hover-fg-ghost"),
  } as CSSProperties,
  quiet: {
    "--hv-bg": token("button-hover-bg-quiet"),
    "--hv-bd": token("button-hover-border-quiet"),
    "--hv-fg": token("button-hover-fg-quiet"),
  } as CSSProperties,
  danger: {
    "--hv-bg": token("button-hover-bg-danger"),
    "--hv-bd": token("button-hover-border-danger"),
    "--hv-fg": token("button-hover-fg-danger"),
  } as CSSProperties,
  suggest: {
    "--hv-bg": token("button-hover-bg-suggest"),
    "--hv-bd": token("button-hover-border-suggest"),
    "--hv-fg": token("button-hover-fg-suggest"),
  } as CSSProperties,
};

const BUTTON_PADS = { sm: "6px 12px", md: "9px 13px", lg: "13px 14px" } as const;
const BUTTON_SIZES = { sm: 11.5, md: 12.5, lg: 13.5 } as const;

interface ButtonVisualProps {
  label?: string;
  tone?: ButtonTone;
  size?: "sm" | "md" | "lg";
  icon?: IconName;
  effect?: string;
  subtitle?: string;
  disabled?: boolean;
  block?: boolean;
  center?: boolean;
  radius?: number;
  style?: CSSProperties;
}

export function buildButtonLayout(
  p: ButtonVisualProps,
  interactive: boolean,
): {
  box: CSSProperties;
  iconSize: number;
  labelWrap: CSSProperties;
  subStyle: CSSProperties;
  effectStyle: CSSProperties;
} {
  const tone = p.tone || "primary";
  // Note the source's own inconsistency, preserved: `data-props` defaults
  // `size` to "lg" for the editor, while renderVals() falls back to "md". The
  // fallback is the runtime default; "lg" is a story arg.
  const size = p.size || "md";
  const block = p.block !== false;
  const pads = BUTTON_PADS[size] || BUTTON_PADS.md;
  const fs = BUTTON_SIZES[size] || BUTTON_SIZES.md;
  const skin = BUTTON_SKINS[tone] || BUTTON_SKINS.primary;
  const solid = tone === "primary" || tone === "affirm";
  const centred = p.center || !block;
  const disabled = p.disabled === true;

  const paint: CSSProperties = interactive
    ? {
        ...({
          "--hv-rest-bg": skin.background,
          "--hv-rest-border": skin.border,
          "--hv-rest-fg": skin.color,
        } as CSSProperties),
        ...(BUTTON_HOVERS[tone] || BUTTON_HOVERS.primary),
      }
    : {
        background: skin.background,
        border: skin.border,
        color: skin.color,
      };

  const box: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: 10,
    boxSizing: "border-box",
    width: block ? "100%" : "auto",
    // Ported as written, and the ternary is a no-op: `none` and `0 0 auto` are
    // the same computed value. `width` is the whole of what `block` does, which
    // is why two block Buttons in a flex row overflow rather than sharing it.
    flex: block ? "none" : "0 0 auto",
    justifyContent: centred ? "center" : "flex-start",
    padding: pads,
    borderRadius: Number(p.radius) || (size === "lg" ? 14 : size === "sm" ? 9 : 12),
    font: `600 ${fs}px/1.25 ${font.body}`,
    cursor: interactive ? "pointer" : "default",
    userSelect: "none",
    ...paint,
    ...(disabled ? { opacity: 0.45, cursor: "not-allowed", pointerEvents: "none" } : null),
    ...p.style,
  };
  // `0 1 auto` rather than `none` for the centred case. Both are content-sized
  // when there is room, and they differ only under pressure -- which is exactly
  // when it matters: a centred Button sharing a row (`{ flex: "1 1 0" }`, the
  // even-split seam) is narrower than its own label plus its effect chip at
  // phone width, and `none` made the content spill out of the button's paint on
  // both sides rather than wrap inside it. Wave 5's suggestion card is where
  // that showed up; `minWidth: 0` was already here and was being overridden by
  // the refusal to shrink.
  const labelWrap: CSSProperties = { flex: centred ? "0 1 auto" : 1, minWidth: 0 };
  const subStyle: CSSProperties = {
    display: "block",
    // Weight 500 and opaque on-fill since the fourth drop: the .62-alpha
    // near-black it used to be sat under the floor on every fill (§7).
    font: `500 10.5px/1.4 ${font.body}`,
    color: solid ? token("button-ink-on-solid") : color.inkMute,
    marginTop: 2,
  };
  const effectStyle: CSSProperties = {
    flex: "none",
    borderRadius: 5,
    padding: "3px 6px",
    font: `600 9px/1.3 ${font.mono}`,
    background: solid ? token("button-effect-bg-on-solid") : "transparent",
    border: solid ? "none" : `1px solid ${color.edge}`,
    color: solid ? color.onFill : color.inkMute,
  };

  return {
    box,
    iconSize: size === "lg" ? 18 : 15,
    labelWrap,
    subStyle,
    effectStyle,
  };
}

export function renderButtonInner(
  p: Pick<ButtonVisualProps, "icon" | "label" | "subtitle" | "effect">,
  layout: ReturnType<typeof buildButtonLayout>,
): ReactElement {
  return (
    <>
      {p.icon ? <Icon icon={p.icon} size={layout.iconSize} /> : null}
      <span style={layout.labelWrap}>
        {p.label ?? "Approve this edit"}
        {p.subtitle ? <span style={layout.subStyle}>{p.subtitle}</span> : null}
      </span>
      {p.effect ? <span style={layout.effectStyle}>{p.effect}</span> : null}
    </>
  );
}

/**
 * Internal noninteractive visual presentation matching `Button` (#1474, ruling C).
 *
 * Not exported from `@schlessera/brain-ui-kit` or `./internal`. Used only inside
 * kit components and stories where a decorative affordance sits inside an
 * already-interactive row or a handlerless static preview, with no button role,
 * no focus stop, no hover state and no activation handler.
 */
export function DecorativeButtonVisual(p: ButtonVisualProps): ReactElement {
  const layout = buildButtonLayout(p, false);
  const inline = p.block === false;
  if (inline) {
    return <span style={layout.box}>{renderButtonInner(p, layout)}</span>;
  }
  return <div style={layout.box}>{renderButtonInner(p, layout)}</div>;
}
