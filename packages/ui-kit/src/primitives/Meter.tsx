import type { CSSProperties } from "react";

import { accent, color, font } from "../var-tokens.js";
import type { Tone } from "../types.js";

/**
 * Run progress, queue cap pressure, budget spend (normal plus a red reserve
 * segment) and labelled stat rows.
 *
 * "Never used for anything the user can drag — read-only by design."
 */
export interface MeterProps {
  /** 0-100, clamped. Omitted, the track is empty. */
  value?: number;
  /** 0-100. A second, red segment drawn after the fill. */
  reserve?: number;
  tone?: Tone;
  /** `row` puts the label, track and value on one line; `bar` stacks them. */
  variant?: "bar" | "row";
  label?: string;
  /** Free text, e.g. a spend figure. Rendered verbatim. */
  valueText?: string;
  /** Track height in px, 3-10. */
  height?: number;
  gradient?: boolean;
  /** Label gutter width for the row variant. Stacked labels use the track width. */
  labelWidth?: number;
  /**
   * Thin ticks across the track at these positions, 0-100: a spend figure's
   * warn and stop marks. Decorative; the caller says what each one means in
   * words. Omitted, the meter draws exactly as before.
   */
  marks?: number[];
}

export function Meter(p: MeterProps) {
  const tone = (accent[p.tone || "teal"] ?? accent.teal).fill;
  const h = Number(p.height) || 5;
  const v = Math.max(0, Math.min(100, Number(p.value ?? 0)));
  const res = Number(p.reserve) || 0;
  const row = p.variant === "row";
  // The gradient's second stop is chosen per tone in the source: a lighter teal
  // for teal, gold for everything else. Both stops are tokens.
  const end = p.tone === "teal" ? color.tealLift : accent.gold.fill;
  const grad = p.gradient ? `linear-gradient(to right,${tone},${end})` : tone;

  const wrap: CSSProperties = row
    ? { display: "flex", alignItems: "center", gap: 9, width: "100%" }
    : { display: "flex", flexDirection: "column", gap: 6, width: "100%" };
  const labelStyle: CSSProperties = {
    width: row ? Number(p.labelWidth) || 78 : "100%",
    flex: "none",
    textAlign: row ? "right" : "start",
    ...(!row ? { overflowWrap: "anywhere" as const } : {}),
    font: `400 10px/1 ${font.mono}`,
    color: color.inkMute,
  };
  const track: CSSProperties = {
    display: "flex",
    height: h,
    minHeight: h,
    borderRadius: 99,
    background: color.line,
    overflow: "hidden",
    ...(row ? { flex: 1 } : { flex: "none", width: "100%" }),
  };
  const fill: CSSProperties = {
    display: "block",
    width: `${v}%`,
    height: "100%",
    background: grad,
  };
  const reserveFill: CSSProperties = {
    display: "block",
    width: `${res}%`,
    height: "100%",
    background: accent.red.fill,
  };
  const valueStyle: CSSProperties = {
    flex: "none",
    font: `500 10px/1 ${font.mono}`,
    color: color.inkDim,
  };

  const bar = (
    <span style={track}>
      <span style={fill} />
      {res > 0 ? <span style={reserveFill} /> : null}
    </span>
  );
  // The track clips its fill to the rounded ends, so the ticks sit on a
  // wrapper beside it: they stand 2px proud of the track on each side.
  const marked = p.marks?.length ? (
    <span
      data-meter-marks=""
      style={{
        position: "relative",
        display: "flex",
        flexDirection: "column",
        ...(row ? { flex: 1 } : { flex: "none", width: "100%" }),
      }}
    >
      {bar}
      {p.marks.map((at, i) => (
        <span
          key={i}
          aria-hidden="true"
          data-meter-mark=""
          style={{
            position: "absolute",
            top: -2,
            bottom: -2,
            left: `${Math.max(0, Math.min(100, at))}%`,
            width: 1,
            marginLeft: at >= 100 ? -1 : 0,
            background: color.inkMute,
          }}
        />
      ))}
    </span>
  ) : null;

  return (
    <div style={wrap}>
      {p.label ? <span style={labelStyle}>{p.label}</span> : null}
      {marked ?? bar}
      {p.valueText ? <span style={valueStyle}>{p.valueText}</span> : null}
    </div>
  );
}
