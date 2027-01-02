import type { CSSProperties } from "react";

import { OptionalActionButton } from "../internal/optional-action-button.js";
import { Callout } from "../primitives/Callout.js";
import { color, font } from "../tokens.js";

export interface LongChatNoticeProps {
  /**
   * `size`: every message re-reads a large conversation. `idle`: the
   * provider's cache has expired, so the next message rebuilds it.
   */
  variant: "size" | "idle";
  /** The token figure and the session's own starting size, never money. */
  message: string;
  /**
   * The saved-state warning, when it applies too: the two notices show as
   * this one, which mentions saved state.
   */
  savedState?: string;
  /** When the figure was measured, e.g. `As of the last turn · 3 hours ago`. */
  age?: string;
  /** Why a new conversation cannot start right now; disables the action. */
  blockedReason?: string;
  onContinue?: () => void;
  onDismiss?: () => void;
}

/**
 * The long-chat notice beside the composer (#5695): a conversation that has
 * grown far past its own starting size, or whose provider cache has expired,
 * offers a reviewed handoff before the next message gets expensive. It never
 * blocks a turn; `Not now` hides it until the conversation grows another step.
 */
export function LongChatNotice(p: LongChatNoticeProps) {
  const body: CSSProperties = {
    display: "flex",
    flexDirection: "column",
    gap: 4,
    minWidth: 0,
    font: `400 15px/1.55 ${font.body}`,
    color: color.ink,
  };
  const paragraph: CSSProperties = { margin: 0, overflowWrap: "anywhere" };
  const meta: CSSProperties = { ...paragraph, fontSize: 13, color: color.inkMute };
  const actions: CSSProperties = {
    display: "flex",
    flexWrap: "wrap",
    // Twice a reaching md Button's reach between neighbours (#3252).
    gap: 9,
    marginTop: 6,
  };
  return (
    <div data-long-chat-notice={p.variant} style={{ width: "100%" }}>
      <Callout tone="amber" variant="boxed">
        <div style={body}>
          <p style={paragraph}>{p.message}</p>
          {p.savedState ? <p style={paragraph}>{p.savedState}</p> : null}
          <p style={paragraph}>Continue in a new conversation. This one stays available.</p>
          {p.age ? <p style={meta}>{p.age}</p> : null}
          <div style={actions}>
            <OptionalActionButton
              label="Continue in a new conversation"
              tone="suggest"
              block={false}
              disabled={Boolean(p.blockedReason)}
              reach
              style={{ maxWidth: "100%", fontSize: 14 }}
              onClick={p.onContinue}
            />
            <OptionalActionButton
              label="Not now"
              tone="quiet"
              block={false}
              reach
              style={{ fontSize: 14 }}
              onClick={p.onDismiss}
            />
          </div>
          {p.blockedReason ? <p style={meta}>{p.blockedReason}</p> : null}
        </div>
      </Callout>
    </div>
  );
}
