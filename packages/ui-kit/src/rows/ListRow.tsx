import { useRef, type CSSProperties } from "react";

import { useListRowTrailingDiagnostic } from "../internal/native-button-dev.js";
import { Icon, type IconName } from "../primitives/Icon.js";
import { Toggle } from "../primitives/Toggle.js";
import { accent, color, font, token } from "../var-tokens.js";
import type { ListRowVariant, Tone, ToggleTone } from "../types.js";

/**
 * The workhorse row: settings entries, launcher cards, snooze options,
 * resumption lists. `variant` sets the container — grouped rows inside a
 * `Surface`, or standalone cards — and the trailing behaviour comes from
 * whichever of `value` / `toggle` / `actionLabel` / `chevron` you pass.
 *
 * Interaction states are the design's, and they are ROW states rather than
 * control states: hover lifts to `raised`, pressed dims to `brightness(.97)`
 * with no transform, and the focus ring is drawn at **-2** so a `Surface`'s
 * `overflow: hidden` cannot clip it. The rules live in `theme.css` under
 * `.bk-row`; the per-row hover value arrives as `--hv-bg` on this element's
 * own inline style.
 *
 * **None of it appears unless a handler was passed** — no class, no role, no
 * tab stop, no hover. A settings row that only displays a value is not
 * pretending to be pressable.
 *
 * The trailing `Toggle` and `Button` are DECORATIVE, which is the source's
 * design and not an oversight: neither is given a handler, so the whole row is
 * the one hit target and the switch inside it grows no competing one. A caller
 * who wants an independently operable switch composes `Toggle` directly.
 *
 * ## `density="pill"` (D52 §3, #949)
 *
 * The 44px pill of the shared row above the composer: working sessions on
 * the left, pending follow-ups on the right. The paint and the target are the
 * same 44px box, so it needs no reach and no paint/target exception. It reads
 * the half it sits in, not its own width: inside a `ComposerRow` half
 * narrower than 240px it draws two lines (the title at 12/600, then `value`
 * in mono 10/600: 8 + 15 + 13 + 8 = 44, the 8s counting the 1px border);
 * at 240px or wider it draws one, with `value` right-aligned. Outside a half
 * it keeps two lines. `value` is the state word and never truncates; only the
 * title does, which is acceptable only because activating the pill opens the
 * thing it names. `subtitle`, `toggle`, `actionLabel` and `chevron` are not
 * drawn in a pill: 44px holds a title and a state, nothing else.
 */
export interface ListRowProps {
  title?: string;
  subtitle?: string;
  /** Trailing value text. Mono unless `valueMono` is false. */
  value?: string;
  valueTone?: Tone;
  icon?: IconName;
  iconTone?: Tone;
  variant?: ListRowVariant;
  /** Teal border and tint. The choice belongs to the user, not the agent. */
  selected?: boolean;
  chevron?: boolean;
  /** A trailing ghost button. Decorative — the row carries the handler. */
  actionLabel?: string;
  /** PRESENCE shows the switch, the value sets it. `undefined` shows none. */
  toggle?: boolean;
  toggleTone?: ToggleTone;
  /** `group` only: drops the hairline under the last row. */
  last?: boolean;
  /** Title in mono, for a row whose subject is a path or an identifier. */
  mono?: boolean;
  /** Title in dim ink. */
  dim?: boolean;
  subMono?: boolean;
  /** Set false for a proportional value. */
  valueMono?: boolean;
  iconSize?: number;
  /** `pill`: the 44px pill of the row above the composer. See the note above. */
  density?: "pill";
  /** The accessible name, when the visible text is not the whole of it: a
   * pill's name carries its second line and what activating it does. */
  name?: string;
  /** `pill` only: the id of the element that describes it, such as a pending
   * follow-up's full text (D52 §3). */
  describedBy?: string;
  /**
   * Whether this row is its group's one tab stop. A group that roves (the
   * strip's `Working sessions`) passes `false` for every row but one, as
   * `ChoiceOption` does; leaving it undefined keeps the row a stop.
   */
  tabStop?: boolean;
  /** Called when the row takes focus, so a roving owner can follow the caret. */
  onFocus?: () => void;
  onClick?: () => void;
}

export function ListRow(p: ListRowProps) {
  if (p.density === "pill") return <PillRow {...p} />;
  return <StandardRow {...p} />;
}

function StandardRow(p: ListRowProps) {
  const v = p.variant || "group";
  const tone = (accent[p.iconTone || "neutral"] ?? accent.neutral).ink;
  const selected = p.selected === true;
  const act = Boolean(p.onClick);
  const rowRef = useRef<HTMLButtonElement>(null);
  useListRowTrailingDiagnostic(act, rowRef, p);

  const skins: Record<ListRowVariant, CSSProperties> = {
    group: { padding: "12px 13px", borderBottom: p.last ? "none" : `1px solid ${color.line}` },
    card: {
      padding: "12px 13px",
      border: `1px solid ${selected ? token("listrow-border-selected") : color.edge}`,
      background: selected ? token("listrow-tint-selected") : color.surface,
      borderRadius: 13,
    },
    launcher: {
      padding: "13px 14px",
      border: `1px solid ${color.edge}`,
      background: color.surface,
      borderRadius: 15,
    },
    plain: { padding: "8px 2px" },
  };
  const skin = skins[v] || skins.group;
  // The rest background, so a row with no handler "hovers" to where it already
  // is. The class is gated anyway; this keeps the custom property honest.
  const restBg = (skin.background as string | undefined) || "transparent";

  const box: CSSProperties = {
    display: "flex",
    alignItems: "center",
    gap: 11,
    boxSizing: "border-box",
    width: "100%",
    cursor: act ? "pointer" : "default",
    // A custom property is not in React's CSSProperties, so the entry is cast.
    ...({ "--hv-bg": act && !selected ? color.raised : restBg } as CSSProperties),
    ...skin,
  };
  const textWrap: CSSProperties = { flex: 1, minWidth: 0 };
  const titleStyle: CSSProperties = {
    display: "block",
    font: p.mono
      ? `500 11.5px/1.35 ${font.mono}`
      : `${v === "plain" ? "400" : "600"} 12.5px/1.35 ${font.body}`,
    color: p.dim ? color.inkDim : color.ink,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  };
  const subStyle: CSSProperties = {
    display: "block",
    marginTop: 2,
    font: p.subMono ? `400 10px/1.4 ${font.mono}` : `400 10.5px/1.4 ${font.body}`,
    color: color.inkMute,
  };
  const valueStyle: CSSProperties = {
    flex: "none",
    font: p.valueMono !== false ? `500 10.5px/1 ${font.mono}` : `600 11px/1 ${font.body}`,
    color: accent[p.valueTone || "neutral"]?.ink || color.inkMute,
  };
  const decorativeActionStyle: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    boxSizing: "border-box",
    flex: "0 0 auto",
    padding: "6px 12px",
    borderRadius: 9,
    font: `600 11.5px/1.25 ${font.body}`,
    background: "transparent",
    border: `1px solid ${color.edge}`,
    color: color.inkDim,
    userSelect: "none",
  };

  const content = (
    <>
      {p.icon ? (
        <Icon
          icon={p.icon}
          size={Number(p.iconSize) || (v === "launcher" ? 19 : 17)}
          color={tone}
        />
      ) : null}
      <span style={textWrap}>
        <span style={titleStyle} title={p.title ?? "Tomorrow morning"}>
          {p.title ?? "Tomorrow morning"}
        </span>
        {p.subtitle ? <span style={subStyle}>{p.subtitle}</span> : null}
      </span>
      {p.value ? <span style={valueStyle}>{p.value}</span> : null}
      {/* Decorative presentation-only switch and action badge: the whole row
          is the native button, so neither renders a button, input or role. */}
      {p.toggle !== undefined ? (
        <Toggle on={p.toggle === true} tone={p.toggleTone || "amber"} />
      ) : null}
      {p.actionLabel ? <span style={decorativeActionStyle}>{p.actionLabel}</span> : null}
      {p.chevron === true ? <Icon icon="next" size={16} color={color.inkMute} /> : null}
    </>
  );

  if (!act) {
    return <div style={box}>{content}</div>;
  }

  return (
    <button
      ref={rowRef}
      type="button"
      style={box}
      className="bk-row"
      tabIndex={p.tabStop === undefined ? undefined : p.tabStop ? 0 : -1}
      aria-current={selected ? true : undefined}
      aria-label={p.name}
      onClick={p.onClick}
      onFocus={p.onFocus}
    >
      {content}
    </button>
  );
}

/**
 * The pill body. Kept apart from the row above because it shares the
 * interaction contract (the `.bk-row` states, native button activation, no
 * button without a handler) and none of the layout. The one- or two-line
 * switch lives in `tokens.css` under `.bk-pill`, as a container query on the
 * enclosing half.
 */
function PillRow(p: ListRowProps) {
  const act = Boolean(p.onClick);
  const tone = (accent[p.iconTone || "neutral"] ?? accent.neutral).ink;
  const pillRef = useRef<HTMLButtonElement>(null);
  useListRowTrailingDiagnostic(act, pillRef, p);
  // The box itself is `.bk-pill` in `tokens.css`, shared with the strip's
  // summaries; only the hover value is per-element, as for every `.bk-row`.
  const box = { "--hv-bg": act ? color.raised : color.surface } as CSSProperties;
  const content = (
    <>
      {p.icon ? <Icon icon={p.icon} size={Number(p.iconSize) || 15} color={tone} /> : null}
      <span className="bk-pill-text">
        <span className="bk-pill-title" data-pill-title="" title={p.title}>
          {p.title}
        </span>
        {p.value ? (
          <span
            className="bk-pill-value"
            data-pill-value=""
            style={{ color: accent[p.valueTone || "neutral"]?.ink || color.inkMute }}
          >
            {p.value}
          </span>
        ) : null}
      </span>
    </>
  );
  if (!act) {
    return (
      <div
        style={box}
        className="bk-pill"
        aria-label={p.name}
        aria-describedby={p.describedBy}
        data-pill=""
      >
        {content}
      </div>
    );
  }
  return (
    <button
      ref={pillRef}
      type="button"
      style={box}
      className="bk-row bk-pill"
      tabIndex={p.tabStop === undefined ? undefined : p.tabStop ? 0 : -1}
      aria-label={p.name}
      aria-describedby={p.describedBy}
      data-pill=""
      onClick={p.onClick}
      onFocus={p.onFocus}
    >
      {content}
    </button>
  );
}
