import type { CSSProperties } from "react";

import { PreviewThumb, type PreviewState } from "../internal/PreviewThumb.js";
import { Icon, type IconName } from "../primitives/Icon.js";
import { accent, color, font, token } from "../var-tokens.js";
import type { AttachmentKind, AttachmentTone } from "../types.js";

/**
 * What the user sent in, rendered as what it IS.
 *
 * An image gets a hatched placeholder plus its OCR extract — Brain reads
 * pictures, it does not display them inline. A voice memo gets a waveform
 * derived from its own duration and the transcript underneath. A document gets
 * its page count. Anything from outside the corpus carries the purple
 * provenance line, and passing `trust` turns the card's border purple too.
 *
 * **The waveform is deterministic by design**: `4 + |sin((i + 1) · 1.7 +
 * seconds)| · 13`. The same clip always draws the same shape, which is what
 * makes the component screenshot-stable and lets a visual-regression baseline
 * exist at all. It is not a real amplitude envelope and does not pretend to
 * be; it is a mark that a recording of THIS length is here.
 *
 * **Interaction states landed in wave 1b**, the wave D17 named for them. The
 * design ships none for this component, so what it gets is the system's —
 * `.bk-row` at the −2 ring offset, because an attachment card is a full-width
 * block and a ring at +2 is clipped by the first `overflow: hidden` ancestor,
 * which in this kit is every `Surface`.
 *
 * Opening an attachment is navigation, not an effect, so the whole card is one
 * native `<button type="button">` and carries no effect chip. Gated on the handler like
 * everything else: no `onClick`, no class, no role, no tab stop, no ring.
 *
 * **`preview` shows the picture itself** in place of the hatched placeholder
 * (#6583). A row without it is drawn as before.
 *
 * **One image is one row** (#4015): its preview, its original's facts and one
 * action. The row opens the viewer, and the ways to the original are in there
 * (`OriginalFileActions`), because a button can't hold another button.
 */
export interface AttachmentRowProps {
  kind: AttachmentKind;
  /** What the thing is called. `name` is reserved in the design's runtime. */
  label: string;
  duration?: string;
  /** Drives the waveform's shape, and only that. */
  seconds?: number;
  /** 0-1. The fraction of the waveform drawn in the accent. */
  played?: number;
  meta?: string | string[];
  /** The line worth pulling out of it — a transcript, an OCR read. */
  extract?: string;
  /** Provenance. Its PRESENCE is what makes the card purple. */
  trust?: string;
  /** Pass `""` to draw none. */
  actionIcon?: IconName | "";
  tone?: AttachmentTone;
  thumbSize?: number;
  waveBars?: number;
  /**
   * The thumbnail. `src` is the picture; without it the kind's placeholder
   * stays. `stack` draws two edges behind it, for one row that stands for
   * several pictures.
   */
  preview?: {
    src?: string;
    stack?: boolean;
    /**
     * `loading` draws a ring, `failed` the kind's glyph, both without the
     * picture. Say a failure in `meta` too: the thumbnail is decoration.
     */
    state?: PreviewState;
    /** 64px on a phone, 96px from 768px, instead of `thumbSize`. */
    large?: boolean;
  };
  /**
   * What a press does, such as "Open preview". It ends the row's accessible
   * name: "raft-at-ithaca.jpg, Image, 2.4 MB. Open preview."
   */
  openLabel?: string;
  onClick?: () => void;
}

/** Each kind's glyph, accent and trailing affordance. */
const KINDS: Record<AttachmentKind, { icon: IconName; tone: AttachmentTone; action: IconName }> = {
  image: { icon: "image", tone: "teal", action: "expand" },
  audio: { icon: "mic", tone: "amber", action: "run" },
  doc: { icon: "file", tone: "teal", action: "next" },
  link: { icon: "link", tone: "purple", action: "next" },
};

const HEAD: CSSProperties = { display: "flex", gap: 11, alignItems: "center" };
const TEXT: CSSProperties = {
  flexGrow: 1,
  minWidth: 0,
  display: "flex",
  flexDirection: "column",
  gap: 5,
};

const THUMB_TINTS: Record<AttachmentTone, string> = {
  teal: token("attach-thumb-tint-teal"),
  amber: token("attach-thumb-tint-amber"),
  purple: token("attach-thumb-tint-purple"),
  blue: token("attach-thumb-tint-blue"),
  neutral: token("attach-thumb-tint-neutral"),
};

const THUMB_BORDERS: Record<AttachmentTone, string> = {
  teal: token("attach-thumb-border-teal"),
  amber: token("attach-thumb-border-amber"),
  purple: token("attach-thumb-border-purple"),
  blue: token("attach-thumb-border-blue"),
  neutral: token("attach-thumb-border-neutral"),
};

export function AttachmentRow(p: AttachmentRowProps) {
  const kind = p.kind;
  const k = KINDS[kind] || KINDS.doc;
  const tone = p.tone || k.tone;
  const ink = (accent[tone] ?? accent.teal).ink;
  const size = Number(p.thumbSize) || 44;
  const bars = Number(p.waveBars) || 22;

  const secs = Number(p.seconds) || 0;
  const played = Number(p.played) || 0;
  const label = p.label;
  const meta = Array.isArray(p.meta) ? p.meta : p.meta ? [p.meta] : [];
  const extract = p.extract;
  const duration = p.duration;
  const actionIcon = p.actionIcon === "" ? null : p.actionIcon || k.action;

  const box: CSSProperties = {
    border: `1px solid ${p.trust ? token("provenance-border") : color.edge}`,
    background: color.surface,
    borderRadius: 13,
    padding: 11,
    boxSizing: "border-box",
    width: "100%",
    display: "flex",
    flexDirection: "column",
    gap: 9,
    cursor: p.onClick ? "pointer" : "default",
    // Rest is `surface`; hover is the design's one step up.
    ...({ "--hv-bg": p.onClick ? color.raised : color.surface } as CSSProperties),
  };
  const thumb: CSSProperties = {
    width: size,
    height: size,
    borderRadius: 9,
    flex: "none",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    background:
      kind === "image"
        ? `repeating-linear-gradient(135deg,${color.raised} 0 6px,${token("hatch-stripe")} 6px 12px)`
        : THUMB_TINTS[tone] || THUMB_TINTS.teal,
    border: `1px solid ${kind === "image" ? color.edge : THUMB_BORDERS[tone] || THUMB_BORDERS.teal}`,
  };

  const act = Boolean(p.onClick);
  // A row with a preview is read as a list: "29 photos, 14.2 MB".
  const facts = [label, duration, ...meta, extract, p.trust].filter(Boolean).join(", ");
  const name = !act
    ? undefined
    : p.openLabel
      ? `${facts.replaceAll(" \u00b7 ", ", ").replace(/\.$/, "")}. ${p.openLabel}.`
      : p.preview
        ? facts
        : undefined;
  const glyph = <Icon icon={k.icon} size={18} color={ink} />;

  const content = (
    <>
      <span
        className={p.preview?.large ? "bk-attach-large" : undefined}
        style={{ ...HEAD, width: "100%" }}
      >
        {p.preview ? (
          <PreviewThumb {...p.preview} size={size} placeholder={glyph} />
        ) : (
          <span style={thumb}>{glyph}</span>
        )}
        <span className="bk-attach-text" style={TEXT}>
          <span style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
            <b
              style={{
                flex: 1,
                minWidth: 0,
                font: `600 12.5px/1.35 ${font.body}`,
                color: color.ink,
                overflowWrap: "anywhere",
                whiteSpace: "normal",
              }}
            >
              {label}
            </b>
            {duration ? (
              <span style={{ flex: "none", font: `500 10px/1.3 ${font.mono}`, color: ink }}>
                {duration}
              </span>
            ) : null}
          </span>
          {kind === "audio" && typeof p.seconds === "number" && Number.isFinite(p.seconds) ? (
            <span style={{ display: "flex", alignItems: "center", gap: 2, height: 18 }}>
              {Array.from({ length: bars }).map((_, i) => (
                <span
                  key={i}
                  style={{
                    display: "block",
                    width: 2,
                    // Deterministic: the same clip always draws the same shape.
                    height: Math.round(4 + Math.abs(Math.sin((i + 1) * 1.7 + secs)) * 13),
                    borderRadius: 2,
                    flex: "none",
                    background: i / bars < played ? ink : color.edge,
                  }}
                />
              ))}
            </span>
          ) : null}
          {meta.map((line, index) => (
            <span
              key={index}
              style={{
                font: `400 10px/1.4 ${font.mono}`,
                color: accent.neutral.ink,
                overflowWrap: "anywhere",
              }}
            >
              {line}
            </span>
          ))}
        </span>
        {actionIcon ? <Icon icon={actionIcon} size={16} color={accent.neutral.ink} /> : null}
      </span>
      {extract ? (
        <span
          style={{
            display: "block",
            width: "100%",
            boxSizing: "border-box",
            background: token("inset-well-bg"),
            border: `1px solid ${color.line}`,
            borderRadius: 8,
            padding: "8px 10px",
            font: `400 11px/1.6 ${font.body}`,
            color: color.inkDim,
          }}
        >
          {extract}
        </span>
      ) : null}
      {p.trust ? (
        <span
          style={{
            display: "flex",
            width: "100%",
            alignItems: "center",
            gap: 7,
            paddingTop: 9,
            borderTop: `1px solid ${color.line}`,
            font: `500 9.5px/1.4 ${font.mono}`,
            color: accent.purple.ink,
          }}
        >
          <Icon icon="trust" size={12} color={accent.purple.ink} />
          {p.trust}
        </span>
      ) : null}
    </>
  );

  return act ? (
    <button
      type="button"
      style={box}
      data-kit-attachment-row={kind}
      className="bk-row"
      aria-label={name}
      onClick={p.onClick}
    >
      {content}
    </button>
  ) : (
    <div style={box} data-kit-attachment-row={kind}>
      {content}
    </div>
  );
}
