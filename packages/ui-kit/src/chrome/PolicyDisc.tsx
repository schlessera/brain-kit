import { forwardRef } from "react";
import type { CSSProperties } from "react";

import { DiscButton } from "./DiscButton.js";
import { CHAT_POLICY_GLYPH, type ChatPolicyState } from "./chat-policy-state.js";

const inputs = (count?: number) =>
  `${count === undefined ? "" : `${count} `}${count === 1 ? "input" : "inputs"} to review`;

/** The state in words: the panel's title. */
export function chatPolicyTitle(
  state: ChatPolicyState,
  opts: { count?: number; strict?: boolean } = {},
): string {
  const words =
    state === "normal"
      ? "Normal policy"
      : state === "review"
        ? inputs(opts.count).replace(/^\w/, (c) => c.toUpperCase())
        : state === "recording"
          ? "Recording input…"
          : state === "restricted"
            ? "Restricted for this chat"
            : "Policy state unknown";
  return opts.strict ? `${words} · Strict` : words;
}

/**
 * The disc's accessible name: the act, then the full state, for example
 * "Chat policy: restricted for this chat, 2 inputs to review".
 */
export function chatPolicyName(
  state: ChatPolicyState,
  opts: { count?: number; strict?: boolean } = {},
): string {
  const parts = [
    state === "review"
      ? inputs(opts.count)
      : chatPolicyTitle(state)
          .replace(/…$/, "")
          .replace(/^\w/, (c) => c.toLowerCase()),
  ];
  if (state !== "review" && opts.count && opts.count > 0) parts.push(inputs(opts.count));
  if (opts.strict) parts.push("Strict");
  return `Chat policy: ${parts.join(", ")}`;
}

const badge = (count: number) => (count > 99 ? "99+" : String(count));

export interface PolicyDiscProps {
  state: ChatPolicyState;
  /** Inputs waiting for review. A positive count prints a badge in any state. */
  count?: number;
  /** The chat's confirmed profile is Strict: a lock pip. */
  strict?: boolean;
  /** Whether its panel is open. */
  expanded: boolean;
  /** The panel's id. */
  controls?: string;
  onClick: () => void;
  /** Merged onto the button, last, for host positioning. */
  style?: CSSProperties;
}

/**
 * The chat policy disc: a `DiscButton` anchored at its start, top-left of the
 * transcript. At rest the glyph, the count badge, the pending ring and the
 * Strict pip print the state; hover or focus expands "Chat policy" rightward,
 * the act's name and never the state (D22). Drawn in every state.
 */
export const PolicyDisc = forwardRef<HTMLButtonElement, PolicyDiscProps>(
  function PolicyDisc(p, ref) {
    const count = p.count === undefined ? undefined : Math.max(0, Math.floor(p.count));
    const amber = p.state === "review" || p.state === "recording" || p.state === "restricted";
    return (
      <DiscButton
        buttonRef={ref}
        name={chatPolicyName(p.state, { count, strict: p.strict })}
        icon={CHAT_POLICY_GLYPH[p.state]}
        tone={amber ? "amber" : "mute"}
        label="Chat policy"
        anchor="start"
        badge={count ? badge(count) : undefined}
        pip={p.strict ? "scope" : undefined}
        ring={p.state === "recording" ? "pending" : p.state === "unknown" ? "dashed" : undefined}
        expanded={p.expanded}
        controls={p.controls}
        onClick={p.onClick}
        style={p.style}
      />
    );
  },
);
