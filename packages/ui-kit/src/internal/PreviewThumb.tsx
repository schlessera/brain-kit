import type { ReactNode } from "react";

/** What a preview is doing. Without one, `src` alone decides. */
export type PreviewState = "loading" | "ready" | "failed";

/**
 * A picture's small square preview. `stack` draws two edges behind it: one
 * picture that stands for several (#6583). `large` is 64px on a phone and 96px
 * from 768px (#4015). Decorative: the row names itself.
 */
export function PreviewThumb(p: {
  src?: string;
  stack?: boolean;
  state?: PreviewState;
  large?: boolean;
  size?: number;
  /** Drawn when there is no picture. */
  placeholder?: ReactNode;
}) {
  const waits = p.state === "loading";
  return (
    <span
      className="bk-preview-thumb"
      data-stack={p.stack ? "" : undefined}
      data-large={p.large ? "" : undefined}
      data-state={p.state}
      style={p.large ? undefined : { width: p.size ?? 44, height: p.size ?? 44 }}
      aria-hidden="true"
    >
      {p.src && !waits && p.state !== "failed" ? (
        <img src={p.src} alt="" />
      ) : (
        <span className="bk-preview-thumb-none">
          {waits ? <span className="bk-preview-thumb-ring" /> : p.placeholder}
        </span>
      )}
    </span>
  );
}
