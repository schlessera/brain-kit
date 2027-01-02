import { useEffect, useRef, type CSSProperties } from "react";

import { BrandMark } from "../primitives/BrandMark.js";
import { OptionalActionButton } from "../internal/optional-action-button.js";
import { Icon, type IconName } from "../primitives/Icon.js";
import { accent, color, font, token } from "../var-tokens.js";
import type { ButtonTone, EmptyTone, EmptyVariant } from "../types.js";

/**
 * Screen-level emptiness, where `Placeholder` is card-level.
 *
 * The difference matters: a drained queue inside a list is a row, but an
 * Actions tab with nothing in it is a whole screen, and that screen should
 * read as REASSURANCE rather than absence — "you are caught up", not "no
 * data". `offline` and `first-run` are the same shape because both are states
 * the user can fix.
 *
 * A `variant` brings its glyph, its tone and a title naming the state it
 * stands for. `title` overrides that name. `body` and `meta` are the caller's:
 * the component cannot know what was filed, searched or held.
 */
export interface EmptyStateProps {
  variant?: EmptyVariant;
  title?: string;
  body?: string;
  /** Quiet evidence below the body. */
  meta?: string;
  primaryLabel?: string;
  primaryIcon?: IconName;
  primaryTone?: ButtonTone;
  secondaryLabel?: string;
  icon?: IconName;
  tone?: EmptyTone;
  /**
   * Show the brain-kit logo instead of the icon, for the app's own first-run
   * screen. The logo sits on a plain surface tile rather than the tone's
   * tint: its amber half must stay on a flat ground (#1423 usage rules).
   */
  brand?: boolean;
  /** Vertical centring inside a screen. 0 shrink-wraps. */
  minHeight?: number;
  pad?: number;
  titleSize?: number;
  /**
   * Move focus to the title on mount. "A resolved decision hands focus to the
   * next card in the list; if it was the last, focus goes to the EmptyState
   * heading — focusable for exactly this reason — so the keyboard user is told
   * the queue is clear instead of being dropped at the document top." The
   * heading is always `tabIndex={-1}` (reachable by script, never a tab stop);
   * this is the caller saying the moment has come.
   */
  focusTitle?: boolean;
  onPrimary?: () => void;
  onSecondary?: () => void;
}

const MEDALLION_TINTS: Record<EmptyTone, string> = {
  amber: token("medallion-tint-amber"),
  gold: token("medallion-tint-gold"),
  teal: token("medallion-tint-teal"),
  purple: token("medallion-tint-purple"),
  red: token("medallion-tint-red"),
  neutral: token("medallion-tint-neutral"),
};

const MEDALLION_BORDERS: Record<EmptyTone, string> = {
  amber: token("medallion-border-amber"),
  gold: token("medallion-border-gold"),
  teal: token("medallion-border-teal"),
  purple: token("medallion-border-purple"),
  red: token("medallion-border-red"),
  neutral: token("medallion-border-neutral"),
};

const VARIANTS: Record<EmptyVariant, { icon: IconName; tone: EmptyTone; title: string }> = {
  caught_up: {
    icon: "resolved",
    tone: "teal",
    title: "Nothing is waiting on you",
  },
  "no-results": {
    icon: "search",
    tone: "neutral",
    title: "Nothing in the corpus about that",
  },
  offline: {
    icon: "wifi",
    tone: "gold",
    title: "No reach to the host",
  },
  "first-run": {
    icon: "install",
    tone: "amber",
    title: "Nothing indexed yet",
  },
  quiet: {
    icon: "later",
    tone: "neutral",
    title: "Quiet hours",
  },
};

export function EmptyState(p: EmptyStateProps) {
  const titleRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (p.focusTitle) titleRef.current?.focus();
  }, [p.focusTitle]);
  const v = VARIANTS[p.variant || "caught_up"] || VARIANTS.caught_up;
  const tone = p.tone || v.tone;
  const ink = (accent[tone] ?? accent.neutral).ink;

  const box: CSSProperties = {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    textAlign: "center",
    boxSizing: "border-box",
    width: "100%",
    padding: Number(p.pad ?? 26),
    minHeight: Number(p.minHeight) || 0,
  };

  return (
    <div style={box}>
      <span
        style={{
          width: 56,
          height: 56,
          borderRadius: 19,
          marginBottom: 14,
          flex: "none",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: p.brand ? color.surface : MEDALLION_TINTS[tone] || MEDALLION_TINTS.neutral,
          border: `1px solid ${p.brand ? color.edge : MEDALLION_BORDERS[tone] || MEDALLION_BORDERS.neutral}`,
        }}
      >
        {p.brand ? <BrandMark size={32} /> : <Icon icon={p.icon || v.icon} size={26} color={ink} />}
      </span>
      <div
        ref={titleRef}
        role="heading"
        aria-level={2}
        tabIndex={-1}
        style={{
          font: `400 ${Number(p.titleSize) || 21}px/1.2 ${font.display}`,
          color: color.ink,
          outline: "none",
        }}
      >
        {p.title ?? (p.variant ? v.title : "")}
      </div>
      {p.body ? (
        <div
          style={{
            maxWidth: 290,
            marginTop: 6,
            font: `400 12.5px/1.65 ${font.body}`,
            color: accent.neutral.ink,
            textWrap: "pretty",
          }}
        >
          {p.body}
        </div>
      ) : null}
      {p.meta ? (
        <div
          style={{ marginTop: 10, font: `500 10px/1.4 ${font.mono}`, color: accent.neutral.ink }}
        >
          {p.meta}
        </div>
      ) : null}
      {p.primaryLabel ? (
        <div
          style={{
            display: "flex",
            gap: 8,
            marginTop: 18,
            flexWrap: "wrap",
            justifyContent: "center",
          }}
        >
          <OptionalActionButton
            label={p.primaryLabel}
            tone={p.primaryTone || "ghost"}
            size="md"
            icon={p.primaryIcon}
            center
            block={false}
            onClick={p.onPrimary}
          />
          {p.secondaryLabel ? (
            <OptionalActionButton
              label={p.secondaryLabel}
              tone="quiet"
              size="md"
              center
              block={false}
              onClick={p.onSecondary}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
