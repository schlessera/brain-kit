import type { ReactNode } from "react";

import { STATES } from "../chrome/StatusIndicator.js";
import { Button } from "../primitives/Button.js";
import { Icon } from "../primitives/Icon.js";
import { accent, color } from "../var-tokens.js";
import type { PhotoNoticeText, StatusText } from "./photo-set.js";

/** The one notice of the capture screen and the viewer. Its caller announces it. */
export function PhotoNotice(p: { notice: PhotoNoticeText; id?: string; onRetry?: () => void }) {
  const { icon, tone, text, retry } = p.notice;
  return (
    <div className="bk-capture-notice" data-photo-notice="">
      <span style={{ display: "flex", flex: "none", color: accent[tone].ink }}>
        <Icon icon={icon} size={16} />
      </span>
      <span id={p.id} className="bk-capture-notice-text">
        {text}
      </span>
      {retry && p.onRetry ? (
        <Button label="Retry" tone="quiet" size="sm" block={false} reach onClick={p.onRetry} />
      ) : null}
    </div>
  );
}

/** The status indicator's glyph and tone with the words beside it. */
export function PhotoStatusText(p: { status: StatusText; id?: string }) {
  const state = p.status.glyph ? STATES[p.status.glyph] : undefined;
  return (
    <span
      id={p.id}
      className="bk-photo-status"
      style={{
        color: !state || state.tone === "neutral" ? color.inkMute : accent[state.tone].ink,
      }}
    >
      {state ? <Icon icon={state.icon} size={14} /> : null}
      <span>{p.status.text}</span>
    </span>
  );
}

/** What the stage says when it has no picture to show. */
export function PhotoStageText(p: {
  icon: "camera" | "camera-off";
  title: string;
  body: string;
  id?: string;
  /** Buttons, the likeliest one first. */
  children?: ReactNode;
}) {
  return (
    <div className="bk-capture-text">
      <span className="bk-capture-text-glyph" aria-hidden="true">
        <Icon icon={p.icon} size={22} />
      </span>
      <div id={p.id}>
        <h3>{p.title}</h3>
        <p>{p.body}</p>
      </div>
      {p.children ? <div className="bk-capture-text-acts">{p.children}</div> : null}
    </div>
  );
}
