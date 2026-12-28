import type { ReactNode } from "react";

/**
 * A picture's small square preview. `stack` draws two edges behind it: one
 * picture that stands for several (#6583). Decorative: the row names itself.
 */
export function PreviewThumb(p: {
  src?: string;
  stack?: boolean;
  size?: number;
  /** Drawn when there is no picture. */
  placeholder?: ReactNode;
}) {
  return (
    <span
      className="bk-preview-thumb"
      data-stack={p.stack ? "" : undefined}
      style={{ width: p.size ?? 44, height: p.size ?? 44 }}
      aria-hidden="true"
    >
      {p.src ? (
        <img src={p.src} alt="" />
      ) : (
        <span className="bk-preview-thumb-none">{p.placeholder}</span>
      )}
    </span>
  );
}
