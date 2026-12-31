import { forwardRef, useEffect, useId, useRef, useState } from "react";
import type { CSSProperties, FocusEvent, KeyboardEvent, PointerEvent, ReactNode, Ref } from "react";

import { Icon, type IconName } from "../primitives/Icon.js";
import { Meter } from "../primitives/Meter.js";
import { TextButton } from "../primitives/TextButton.js";
import { accent, color, font, token } from "../var-tokens.js";
import { CHAT_POLICY_GLYPH, type ChatPolicyState } from "./chat-policy-state.js";

/**
 * The chat policy panel's overview (#5978): the state band, the restriction
 * tooltip, the count filters, the host rows and the spend summary. Each part
 * takes plain values and reports intent through a callback; the consumer
 * derives the state, groups, sorts, filters and pages, and owns every action.
 * The anatomy is recorded in `docs/decisions/chat-policy-overview.md`.
 */

/** Which unknown: the first read, offline with the last read shown, or a read that failed. */
export type ChatPolicyUnknown = "reading" | "offline" | "unavailable";

/**
 * The band's one action, by state, or null where the band offers none.
 *
 * "New chat" appears only when something in the chat can never be cleared
 * (restricted); "Review" when everything can; "Refresh" only when a fresh read
 * can help. Recording waits, unknown while reading or offline recovers by
 * itself, and normal needs nothing.
 */
export function policyBandAction(
  state: ChatPolicyState,
  unknown?: ChatPolicyUnknown,
): "Review" | "New chat" | "Refresh" | null {
  if (state === "review") return "Review";
  if (state === "restricted") return "New chat";
  if (state === "unknown" && unknown === "unavailable") return "Refresh";
  return null;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The band's default title for a state. Unknown never reads as normal. */
export function policyBandTitle(
  state: ChatPolicyState,
  opts: { count?: number; unknown?: ChatPolicyUnknown } = {},
): string {
  switch (state) {
    case "review":
      return opts.count === undefined
        ? "Inputs to review"
        : `${plural(opts.count, "input", "inputs")} to review`;
    case "restricted":
      return "Restricted chat";
    case "recording":
      return "Recording inputs";
    case "normal":
      return "Normal";
    default:
      return opts.unknown === "offline"
        ? "Offline"
        : opts.unknown === "unavailable"
          ? "Couldn't check this chat"
          : "Checking this chat";
  }
}

/** One line of the restriction tooltip: a glyph and the words that carry it. */
export interface PolicyLimitLine {
  icon: IconName;
  text: string;
}

export interface PolicyLimitsTipProps {
  /** The effects that hold while restricted, plus the extras that apply. */
  lines: PolicyLimitLine[];
  /** "Exact rules ›": the long-form text. Omitted, no link is drawn. */
  onExactRules?: () => void;
  /** The trigger's words. Default "What's limited?". */
  label?: string;
  /** The tooltip's heading. Default "While restricted". */
  heading?: string;
  /** On a solid band: the trigger takes the band's ink. */
  onFill?: boolean;
}

/**
 * "What's limited?" and its tooltip. It opens on hover, on keyboard focus and
 * on tap; a tap pins it until the next tap, Escape or focus leaving. Escape
 * closes it and is not passed on, so the panel around it stays open. It holds
 * an action, so it is a disclosure (`aria-expanded`), not a `role="tooltip"`.
 */
export function PolicyLimitsTip(p: PolicyLimitsTipProps) {
  const id = useId();
  const tipId = `${id}-tip`;
  const [open, setOpen] = useState(false);
  const pinned = useRef(false);
  const pressing = useRef(false);
  const refocusing = useRef(false);
  const hide = useRef<ReturnType<typeof setTimeout> | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLSpanElement>(null);
  const clearHide = () => {
    if (hide.current) clearTimeout(hide.current);
    hide.current = null;
  };
  const close = () => {
    clearHide();
    pinned.current = false;
    setOpen(false);
  };
  useEffect(() => clearHide, []);
  // A press anywhere else closes a pinned tooltip.
  useEffect(() => {
    if (!open) return;
    const outside = (event: globalThis.PointerEvent) => {
      if (!root.current?.contains(event.target as Node | null)) close();
    };
    // Escape closes the tooltip and only the tooltip, wherever focus is: a
    // hover opens it with focus still on the panel, and the panel closes on an
    // Escape nobody took first. Capture runs before the panel's own handlers.
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      // A modal opened above the panel takes its own Escape.
      const modal = document.activeElement?.closest("dialog[open]");
      if (modal && !modal.contains(root.current)) return;
      event.preventDefault();
      event.stopPropagation();
      const inside = root.current?.contains(document.activeElement);
      close();
      if (inside) {
        // Back on the trigger without the focus handler opening it again.
        refocusing.current = true;
        trigger.current?.focus();
        refocusing.current = false;
      }
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open]);

  const enter = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    clearHide();
    setOpen(true);
  };
  const leave = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || pinned.current) return;
    // Focus inside keeps it open: hiding would drop focus to the page.
    if (root.current?.contains(document.activeElement)) return;
    clearHide();
    hide.current = setTimeout(() => setOpen(false), 150);
  };
  const focus = () => {
    // A tap focuses before it clicks: the click decides, not the focus.
    if (pressing.current || refocusing.current) return;
    clearHide();
    setOpen(true);
  };
  const blur = (event: FocusEvent) => {
    if (root.current?.contains(event.relatedTarget as Node | null)) return;
    close();
  };
  const click = () => {
    pressing.current = false;
    if (pinned.current) close();
    else {
      clearHide();
      pinned.current = true;
      setOpen(true);
    }
  };

  return (
    <span
      ref={root}
      data-policy-limits=""
      onPointerEnter={enter}
      onPointerLeave={leave}
      onFocus={focus}
      onBlur={blur}
      style={{ display: "inline-flex" }}
    >
      <button
        ref={trigger}
        type="button"
        className="bk-policy-limits-trigger bk-hit"
        data-on-fill={p.onFill ? "true" : undefined}
        aria-expanded={open}
        aria-controls={tipId}
        onPointerDown={() => {
          pressing.current = true;
          // A press dragged off the trigger and released ends in no click.
          document.addEventListener(
            "pointerup",
            () => {
              pressing.current = false;
            },
            { capture: true, once: true },
          );
        }}
        onPointerCancel={() => {
          pressing.current = false;
        }}
        onClick={click}
      >
        {p.label ?? "What's limited?"}
      </button>
      <div
        id={tipId}
        role="group"
        aria-label={p.heading ?? "While restricted"}
        data-policy-tip=""
        hidden={!open}
        style={{
          position: "absolute",
          zIndex: 2,
          top: "100%",
          left: 8,
          right: 8,
          marginTop: 4,
          boxSizing: "border-box",
          padding: "10px 12px 4px",
          borderRadius: 10,
          background: color.raised,
          border: `1px solid ${color.edge}`,
          boxShadow: `0 12px 36px ${token("palette-shadow")}`,
          color: color.ink,
          textAlign: "start",
        }}
      >
        <p
          aria-hidden="true"
          style={{
            margin: "0 0 6px",
            font: `500 10px/1.4 ${font.mono}`,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: color.inkMute,
          }}
        >
          {p.heading ?? "While restricted"}
        </p>
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
          {p.lines.map((line) => (
            <li
              key={line.text}
              style={{
                display: "grid",
                gridTemplateColumns: "14px 1fr",
                gap: 8,
                alignItems: "start",
                font: `400 12px/1.45 ${font.body}`,
                overflowWrap: "anywhere",
              }}
            >
              <span aria-hidden="true" style={{ marginTop: 2, color: accent.amber.ink }}>
                <Icon icon={line.icon} size={13} />
              </span>
              {line.text}
            </li>
          ))}
        </ul>
        {p.onExactRules ? (
          <TextButton label="Exact rules" iconEnd="next" onClick={p.onExactRules} />
        ) : null}
      </div>
    </span>
  );
}

export interface PolicyBandProps {
  state: ChatPolicyState;
  /** Which unknown. Only `unavailable` offers Refresh. */
  unknown?: ChatPolicyUnknown;
  /** Inputs to review, for the default review title. */
  count?: number;
  /** Overrides the state's default title. */
  title?: string;
  /** One line under the title. */
  subtitle?: string;
  /**
   * A structural reason nothing accepted can lift (recording failed, a
   * coverage gap, capacity): a red line under the band.
   */
  reason?: string;
  /** "What's limited?" and its lines. Never drawn in the normal state. */
  limits?: PolicyLimitsTipProps;
  /**
   * The band's one action. Its words come from the state (`policyBandAction`),
   * and it is drawn only in a state that has one.
   */
  onAction?: () => void;
  /** The close control in the band. Omitted, none is drawn. */
  onClose?: () => void;
  closeLabel?: string;
  /** The title's id, for the panel's `aria-labelledby`. */
  headingId?: string;
  /** The title, a script-only focus stop (`tabIndex=-1`). */
  headingRef?: Ref<HTMLHeadingElement>;
}

type BandTone = "solid" | "tint" | "unknown" | "normal";

const bandTone = (state: ChatPolicyState): BandTone =>
  state === "review" || state === "restricted"
    ? "solid"
    : state === "recording"
      ? "tint"
      : state === "normal"
        ? "normal"
        : "unknown";

/**
 * The state band: it names the state and offers at most one action. Solid
 * amber for review and restricted, an amber tint while recording, grey for
 * unknown and teal for normal; each with its own glyph and words, so none
 * relies on colour. The close control sits in the band.
 */
export function PolicyBand({ headingRef, ...p }: PolicyBandProps) {
  const tone = bandTone(p.state);
  const action = policyBandAction(p.state, p.unknown);
  const title = p.title ?? policyBandTitle(p.state, { count: p.count, unknown: p.unknown });
  const solid = tone === "solid";
  const ink = solid ? color.onFill : color.ink;
  const dim = solid ? color.onFill : color.inkDim;
  return (
    <div data-policy-band={p.state} data-band-tone={tone} data-policy-part="">
      <div
        style={{
          position: "relative",
          display: "grid",
          gridTemplateColumns: "auto minmax(0, 1fr) auto",
          columnGap: 8,
          alignItems: "center",
          padding: "10px 2px 10px 12px",
          borderRadius: 10,
          background:
            tone === "solid"
              ? accent.amber.fill
              : tone === "tint"
                ? token("surface-tint-amber")
                : tone === "normal"
                  ? token("surface-tint-teal")
                  : token("surface-tint-neutral"),
          border: `1px solid ${
            tone === "solid"
              ? accent.amber.fill
              : tone === "tint"
                ? token("surface-border-amber")
                : tone === "normal"
                  ? token("surface-border-teal")
                  : token("surface-border-neutral")
          }`,
          color: ink,
        }}
      >
        <span
          aria-hidden="true"
          className="bk-policy-band-glyph"
          data-pulse={p.state === "recording" ? "" : undefined}
          style={{
            display: "inline-flex",
            alignSelf: "start",
            marginTop: 3,
            color: solid
              ? color.onFill
              : tone === "tint"
                ? accent.amber.ink
                : tone === "normal"
                  ? accent.teal.ink
                  : color.inkMute,
          }}
        >
          <Icon icon={CHAT_POLICY_GLYPH[p.state]} size={17} />
        </span>
        <div style={{ minWidth: 0 }}>
          <h2
            id={p.headingId}
            ref={headingRef}
            tabIndex={-1}
            data-policy-heading=""
            className="bk-policy-heading"
            style={{
              margin: 0,
              font: `600 14.5px/1.35 ${font.body}`,
              color: ink,
              overflowWrap: "anywhere",
            }}
          >
            {title}
          </h2>
          {p.subtitle ? (
            <p
              data-policy-subtitle=""
              style={{
                margin: 0,
                font: `400 11.5px/1.4 ${font.body}`,
                color: dim,
                overflowWrap: "anywhere",
              }}
            >
              {p.subtitle}
            </p>
          ) : null}
          {p.limits && p.state !== "normal" ? (
            <PolicyLimitsTip {...p.limits} onFill={solid} />
          ) : null}
        </div>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
          {action && p.onAction ? (
            <button
              type="button"
              className="bk-policy-band-action"
              data-band-tone={tone}
              data-policy-action=""
              onClick={p.onAction}
            >
              {action}
            </button>
          ) : null}
          {p.onClose ? (
            <button
              type="button"
              className="bk-policy-band-close"
              aria-label={p.closeLabel ?? "Close chat policy"}
              onClick={p.onClose}
              style={{ color: ink }}
            >
              <Icon icon="dismiss" size={16} />
            </button>
          ) : null}
        </span>
      </div>
      {p.reason ? (
        <p
          data-policy-reason=""
          style={{
            display: "grid",
            gridTemplateColumns: "16px 1fr",
            gap: 8,
            margin: 0,
            padding: "10px 14px",
            font: `500 12px/1.45 ${font.body}`,
            color: color.ink,
            overflowWrap: "anywhere",
          }}
        >
          <span aria-hidden="true" style={{ marginTop: 1, color: accent.red.ink }}>
            <Icon icon="unreachable" size={14} />
          </span>
          {p.reason}
        </p>
      ) : null}
    </div>
  );
}

/** The four filters, in their drawn order. */
export type PolicyFilter = "review" | "blocked" | "cleared" | "rules";

const FILTERS: { key: PolicyFilter; word: string }[] = [
  { key: "review", word: "to review" },
  { key: "blocked", word: "blocked" },
  { key: "cleared", word: "cleared" },
  { key: "rules", word: "rules" },
];

/** What a glyph can stand for: a row, a filter, or an occurrence in a host's detail. */
export type PolicyMarkKind = PolicyRowState | PolicyFilter | "accepting" | "unknown";

/** A state's glyph: a dot, a ring, a diamond or an icon, always beside a word. */
export function Mark({ kind, size = 14 }: { kind: PolicyMarkKind; size?: number }) {
  const shape = (style: CSSProperties) => (
    <span
      aria-hidden="true"
      data-mark={kind}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: size,
        height: size,
        flex: "none",
      }}
    >
      <span style={{ display: "block", boxSizing: "border-box", ...style }} />
    </span>
  );
  const icon = (name: IconName, tint: string) => (
    <span
      aria-hidden="true"
      data-mark={kind}
      style={{ display: "inline-flex", flex: "none", color: tint }}
    >
      <Icon icon={name} size={size} />
    </span>
  );
  switch (kind) {
    case "review":
      return shape({ width: 7, height: 7, borderRadius: 99, background: accent.amber.mark });
    case "arriving":
      return shape({
        width: 8,
        height: 8,
        borderRadius: 99,
        border: `1.5px solid ${accent.amber.mark}`,
      });
    case "accepting":
      return shape({
        width: 8,
        height: 8,
        borderRadius: 99,
        border: `1.5px solid ${accent.teal.ink}`,
      });
    case "rule":
    case "rules":
      return shape({
        width: 7,
        height: 7,
        border: `1.5px solid ${color.ink}`,
        transform: "rotate(45deg)",
      });
    case "blocked":
      return icon("unreachable", color.inkDim);
    case "cleared":
      return icon("confirm", accent.teal.ink);
    default:
      return icon("unverified", accent.amber.ink);
  }
}

export interface PolicyFiltersProps {
  /** Every input, whatever the filter: a label, never a button. */
  total: number;
  counts: Partial<Record<PolicyFilter, number>>;
  /** The one active filter, or none. */
  active?: PolicyFilter | null;
  /** Pressing the active filter asks for none. */
  onFilter: (filter: PolicyFilter | null) => void;
  /** The last read, offline: drawn dimmed and inert. */
  dimmed?: boolean;
}

/**
 * The count filters: a total and up to four single-select filters in equal
 * cells, a toolbar of `aria-pressed` buttons. A zero count is not drawn,
 * except the active filter's, which stays at 0 so the list does not jump.
 */
export function PolicyFilters(p: PolicyFiltersProps) {
  const shown = FILTERS.filter(({ key }) => (p.counts[key] ?? 0) > 0 || p.active === key);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  // The tab stop is the filter focus last rested on, else the active one.
  const [focusKey, setFocusKey] = useState<PolicyFilter | null>(null);
  const focusIndex = shown.findIndex(({ key }) => key === focusKey);
  const activeIndex = shown.findIndex(({ key }) => key === p.active);
  const tabStop = focusIndex >= 0 ? focusIndex : Math.max(0, activeIndex);
  // A toolbar is one tab stop; the arrow keys, Home and End move within it.
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const current = buttons.current.findIndex((b) => b === document.activeElement);
    if (current < 0 || shown.length === 0) return;
    const last = shown.length - 1;
    const next =
      event.key === "ArrowRight"
        ? current === last
          ? 0
          : current + 1
        : event.key === "ArrowLeft"
          ? current === 0
            ? last
            : current - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    if (next === null) return;
    event.preventDefault();
    buttons.current[next]?.focus();
  };
  return (
    <div
      data-policy-filters=""
      data-policy-part=""
      data-dimmed={p.dimmed ? "" : undefined}
      style={{
        display: "grid",
        gridTemplateColumns: `repeat(${1 + shown.length}, minmax(0, 1fr))`,
        gap: 6,
        padding: "10px 0 6px",
      }}
    >
      <p data-policy-total="" className="bk-policy-cell" style={{ margin: 0 }}>
        <span className="bk-policy-cell-count">{p.total}</span>
        <span className="bk-policy-cell-word">total</span>
      </p>
      {shown.length > 0 ? (
        <div
          role="toolbar"
          aria-label="Filter inputs"
          onKeyDown={keys}
          // A subgrid: the filters share the total's equal columns, and the
          // toolbar stays a real box in the accessibility tree.
          style={{
            gridColumn: "2 / -1",
            display: "grid",
            gridTemplateColumns: "subgrid",
          }}
        >
          {shown.map(({ key, word }, i) => {
            const count = p.counts[key] ?? 0;
            const pressed = p.active === key;
            return (
              <button
                key={key}
                ref={(node) => {
                  buttons.current[i] = node;
                }}
                type="button"
                className="bk-policy-cell bk-policy-filter"
                data-filter={key}
                aria-pressed={pressed}
                aria-label={`${count} ${word}`}
                disabled={p.dimmed}
                tabIndex={i === tabStop ? 0 : -1}
                onFocus={() => setFocusKey(key)}
                onClick={() => p.onFilter(pressed ? null : key)}
              >
                <span className="bk-policy-cell-count">
                  <Mark kind={key} size={13} />
                  <span
                    style={{
                      color: p.dimmed
                        ? undefined
                        : key === "review"
                          ? accent.amber.ink
                          : key === "cleared"
                            ? accent.teal.ink
                            : undefined,
                    }}
                  >
                    {count}
                  </span>
                </span>
                <span className="bk-policy-cell-word">{word}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

/** A row's state: what its glyph means. */
export type PolicyRowState = "review" | "arriving" | "blocked" | "cleared" | "rule" | "unconfirmed";

/** Each row state in words, read with the row: the glyph is never the only cue. */
const POLICY_ROW_WORDS: Record<PolicyRowState, string> = {
  review: "To review",
  arriving: "Arriving",
  blocked: "Blocked",
  cleared: "Cleared",
  rule: "Rule saved",
  unconfirmed: "Rule not confirmed",
};

export interface PolicyHostRowProps {
  state: PolicyRowState;
  /** The group: a host, or a single input's source ("Workspace read"). Drawn in mono. */
  label: string;
  /** Counts and times in words: "26 times · last 08:31 · not confirmed". */
  meta?: string;
  /** The row opens its detail view: the row is a button with a chevron. Ignored with `action`. */
  onOpen?: () => void;
  /** One trailing action instead of the chevron: Undo on a receipt, Check on an unconfirmed rule. */
  action?: { label: string; onPress: () => void; ariaLabel?: string };
  /** Opened from a step mark. */
  highlighted?: boolean;
  /** The last read, offline: dimmed, with no action and no way in. */
  dimmed?: boolean;
}

/**
 * One row per group: a state glyph, a mono label, a meta line, and either a
 * chevron (the row opens a detail view) or one trailing action. The ref is the
 * row's first control, for a consumer that moves focus to it.
 */
export const PolicyHostRow = forwardRef<HTMLButtonElement, PolicyHostRowProps>(
  function PolicyHostRow(p, ref) {
    const words = POLICY_ROW_WORDS[p.state];
    const live = !p.dimmed;
    // One trailing control: an action replaces the chevron, never joins it.
    const action = live ? p.action : undefined;
    const open = live && !action && p.onOpen ? p.onOpen : undefined;
    const text = (
      <>
        <Mark kind={p.state} />
        <span style={{ display: "block", minWidth: 0, textAlign: "start" }}>
          <span className="bk-sr-only">{words}: </span>
          <span
            data-policy-row-label=""
            style={{
              display: "block",
              font: `600 12.5px/1.35 ${font.mono}`,
              color: color.ink,
              overflowWrap: "anywhere",
            }}
          >
            {p.label}
          </span>
          {p.meta ? (
            <span
              data-policy-row-meta=""
              style={{
                display: "block",
                font: `400 11px/1.4 ${font.body}`,
                color: p.state === "unconfirmed" ? accent.red.ink : color.inkMute,
                overflowWrap: "anywhere",
              }}
            >
              {p.meta}
            </span>
          ) : null}
        </span>
      </>
    );
    return (
      <li
        data-policy-row={p.state}
        data-highlighted={p.highlighted ? "" : undefined}
        data-dimmed={p.dimmed ? "" : undefined}
        className="bk-policy-row"
      >
        {open ? (
          <button ref={ref} type="button" className="bk-policy-row-main" onClick={open}>
            {text}
            <span aria-hidden="true" style={{ display: "inline-flex", color: color.inkMute }}>
              <Icon icon="next" size={14} />
            </span>
          </button>
        ) : (
          <span className="bk-policy-row-main">{text}</span>
        )}
        {action ? (
          <TextButton
            ref={open ? undefined : ref}
            label={action.label}
            ariaLabel={action.ariaLabel ?? `${action.label} ${p.label}`}
            onClick={action.onPress}
            style={{ marginRight: 6 }}
          />
        ) : null}
      </li>
    );
  },
);

/** A row still being read: grey bars, no words of its own (the list says "Reading…"). */
export function PolicyPlaceholderRow() {
  return (
    <li data-policy-row="placeholder" aria-hidden="true" className="bk-policy-row">
      <span className="bk-policy-row-main">
        <span
          style={{ width: 7, height: 7, borderRadius: 99, background: color.line, flex: "none" }}
        />
        <span style={{ display: "grid", gap: 5, minWidth: 0 }}>
          <span
            style={{
              display: "block",
              width: "55%",
              height: 9,
              borderRadius: 4,
              background: color.line,
            }}
          />
          <span
            style={{
              display: "block",
              width: "35%",
              height: 7,
              borderRadius: 4,
              background: color.line,
            }}
          />
        </span>
      </span>
    </li>
  );
}

export interface PolicyHostListProps {
  /** `PolicyHostRow`s, in the consumer's order. */
  children?: ReactNode;
  /** The list's name. Default "Inputs". */
  label?: string;
  /**
   * The line under the rows: which filter shows ("Showing blocked only · 3
   * hosts") or why there are none ("No inputs yet.", "Reading…", "No rules in
   * this chat.").
   */
  note?: string;
  /** "Show all" beside the note: clears the filter. */
  onShowAll?: () => void;
  /** More groups than are drawn: "Show 20 more hosts (46 left)". */
  more?: { left: number; step?: number; onMore: () => void };
}

/** The host list: the rows, then "Show N more", then the note. */
export function PolicyHostList(p: PolicyHostListProps) {
  const step = p.more ? Math.min(p.more.step ?? 20, p.more.left) : 0;
  return (
    <section data-policy-list="" data-policy-part="" aria-label={p.label ?? "Inputs"}>
      {p.children ? (
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>{p.children}</ul>
      ) : null}
      {p.more && p.more.left > 0 ? (
        <div style={{ padding: "8px 6px 2px" }}>
          <button
            type="button"
            className="bk-policy-more"
            data-policy-more=""
            onClick={p.more.onMore}
          >
            {`Show ${step} more ${step === 1 ? "host" : "hosts"} (${p.more.left} left)`}
          </button>
        </div>
      ) : null}
      {p.note || p.onShowAll ? (
        <div
          data-policy-note=""
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            columnGap: 8,
            minHeight: 44,
            padding: "0 4px 0 14px",
            font: `400 12px/1.4 ${font.body}`,
            color: color.inkDim,
          }}
        >
          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{p.note}</span>
          {p.onShowAll ? <TextButton label="Show all" onClick={p.onShowAll} /> : null}
        </div>
      ) : null}
    </section>
  );
}

/** One spend figure, from the latest turn budget receipt. */
export interface PolicySpendFigure {
  /** "turn", "chat", "today". */
  label: string;
  /** Spent so far, in USD; null when the receipt does not report it. */
  usd: number | null;
  warnUsd?: number | null;
  stopUsd?: number | null;
  /** The receipt's own flags; either also follows from the figures. */
  warned?: boolean;
  stopped?: boolean;
}

/** A dollar figure the way the summary prints it: $4, $0.40, $310, $1.2k, $4k. */
export function formatSpendUsd(usd: number): string {
  if (usd >= 1000) return `$${Math.round(usd / 100) / 10}k`;
  if (usd >= 10 || Number.isInteger(usd)) return `$${Math.round(usd)}`;
  return `$${usd.toFixed(2)}`;
}

type SpendLevel = "unknown" | "ok" | "warned" | "stopped";

/** What one figure draws, in words first. Unknown is never $0. */
function spendFigureWords(f: PolicySpendFigure): {
  level: SpendLevel;
  value: string;
  caption: string;
} {
  if (f.usd === null || f.usd === undefined || !Number.isFinite(f.usd))
    return { level: "unknown", value: "—", caption: `${f.label} · not reported` };
  const stop = f.stopUsd ?? null;
  const warn = f.warnUsd ?? null;
  if (f.stopped || (stop !== null && f.usd >= stop))
    return {
      level: "stopped",
      value: formatSpendUsd(f.usd),
      caption: `${f.label} · stopped${stop !== null ? ` at ${formatSpendUsd(stop)}` : ""}`,
    };
  if (f.warned || (warn !== null && f.usd >= warn))
    return {
      level: "warned",
      value: formatSpendUsd(f.usd),
      caption: `${f.label} · warned${warn !== null ? ` at ${formatSpendUsd(warn)}` : ""}`,
    };
  return {
    level: "ok",
    value: formatSpendUsd(f.usd),
    caption: stop !== null ? `${f.label} · of ${formatSpendUsd(stop)}` : f.label,
  };
}

/**
 * Where one figure's bar fills to and where its warn and stop marks sit, 0-100.
 * The stop is the scale (the warn mark when there is no stop). A $0 threshold
 * is a threshold: its mark stays, and a zero scale is reached at once.
 */
function spendMeter(f: PolicySpendFigure, level: SpendLevel): { value: number; marks?: number[] } {
  const stop = f.stopUsd ?? null;
  const warn = f.warnUsd ?? null;
  const scale = stop ?? warn;
  if (level === "unknown" || scale === null) return { value: 0 };
  const at = (usd: number) => (scale > 0 ? Math.min(100, Math.max(0, (usd / scale) * 100)) : 100);
  return {
    value: at(f.usd ?? 0),
    marks: [...(warn !== null ? [at(warn)] : []), ...(stop !== null ? [100] : [])],
  };
}

export interface PolicySpendProps {
  figures: PolicySpendFigure[];
  /** The header link's words ("Governed · Limits"); a chevron follows. */
  linkLabel?: string;
  onLink?: () => void;
  /** When the receipt was observed: "as of 08:31". */
  asOf?: string;
  /** What the receipt does not meter, in a short line. */
  note?: string;
}

/**
 * The spend summary: one figure per scope with a thin bar, its warn and stop
 * marks, and its words. Gold past warn and red at stop, and the caption says
 * so ("warned at $2k", "stopped at $200"); unknown draws "—" and "not
 * reported".
 */
export function PolicySpend(p: PolicySpendProps) {
  return (
    <section
      data-policy-spend=""
      data-policy-part=""
      aria-label="Spend"
      style={{ padding: "4px 6px 6px", borderTop: `1px solid ${color.edge}` }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          columnGap: 8,
          paddingLeft: 8,
        }}
      >
        <h3
          style={{
            margin: 0,
            font: `500 10px/1.4 ${font.mono}`,
            letterSpacing: "0.08em",
            color: color.inkMute,
          }}
        >
          <span style={{ textTransform: "uppercase" }}>Spend</span>
          {p.asOf ? (
            <span data-policy-as-of="" style={{ letterSpacing: 0 }}>
              {` · ${p.asOf}`}
            </span>
          ) : null}
        </h3>
        {p.onLink ? (
          <TextButton
            label={p.linkLabel ?? "Limits"}
            tone="meta"
            iconEnd="next"
            onClick={p.onLink}
          />
        ) : null}
      </div>
      <div
        style={{
          display: "grid",
          gridTemplateColumns: `repeat(${Math.max(1, p.figures.length)}, minmax(0, 1fr))`,
          gap: 12,
          padding: "2px 8px 4px",
        }}
      >
        {p.figures.map((f) => {
          const words = spendFigureWords(f);
          const { value, marks } = spendMeter(f, words.level);
          const ink =
            words.level === "stopped"
              ? accent.red.ink
              : words.level === "warned"
                ? accent.gold.ink
                : words.level === "unknown"
                  ? color.inkMute
                  : color.ink;
          return (
            <div
              key={f.label}
              data-spend-figure={f.label}
              data-spend-level={words.level}
              style={{ display: "grid", gap: 5, minWidth: 0 }}
            >
              <span data-spend-value="" style={{ font: `600 14px/1.3 ${font.mono}`, color: ink }}>
                {words.value}
              </span>
              <Meter
                value={value}
                height={3}
                tone={
                  words.level === "stopped" ? "red" : words.level === "warned" ? "gold" : "teal"
                }
                marks={marks}
              />
              <span
                data-spend-caption=""
                style={{
                  font: `400 10.5px/1.35 ${font.body}`,
                  color: words.level === "stopped" ? accent.red.ink : color.inkMute,
                  overflowWrap: "anywhere",
                }}
              >
                {words.caption}
              </span>
            </div>
          );
        })}
      </div>
      {p.note ? (
        <p
          data-policy-spend-note=""
          style={{
            margin: "4px 8px 0",
            font: `400 10.5px/1.4 ${font.body}`,
            color: color.inkMute,
            overflowWrap: "anywhere",
          }}
        >
          {p.note}
        </p>
      ) : null}
    </section>
  );
}
