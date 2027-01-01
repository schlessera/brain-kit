import type { Ref } from "react";

import { Button } from "../primitives/Button.js";
import { Callout } from "../primitives/Callout.js";
import { TextButton } from "../primitives/TextButton.js";
import { color, font } from "../var-tokens.js";

export interface ReadOnlyNoticeProps {
  /** `offered`: the switch can be made here. `allowed`: it was, from the next message. */
  state: "offered" | "allowed";
  /** Why this chat's access cannot change now; replaces the button. */
  reason?: string;
  saving?: boolean;
  /** A save that was not confirmed, in words. */
  error?: string;
  onAllow?: () => void;
  /** Opens the chat's own setting, once the change is allowed. */
  onSettings?: () => void;
  /** The notice itself, for the consumer to keep focus on it when the button goes. */
  noticeRef?: Ref<HTMLElement>;
}

/**
 * After a tool that failed because something was read-only, in a chat that may
 * only read repositories (#4296): what that means, and the one action.
 *
 * It cannot know what the tool tried to change, so it names no repository and
 * stays true when the failure was about something else. The change never
 * reaches the running turn, and the words say so.
 */
export function ReadOnlyNotice({ noticeRef, ...p }: ReadOnlyNoticeProps) {
  const allowed = p.state === "allowed";
  return (
    <section
      ref={noticeRef}
      tabIndex={-1}
      aria-label="Repository access"
      data-read-only-notice={p.state}
    >
      <Callout tone="neutral" variant="boxed">
        <span style={{ display: "block", font: `600 12px/1.5 ${font.body}`, color: color.ink }}>
          {allowed ? "This chat can change repositories" : "This chat can only read repositories"}
        </span>
        <span style={{ display: "block", overflowWrap: "anywhere" }}>
          {allowed
            ? "Changes are allowed from your next message. This answer stays as it is."
            : p.reason
              ? "Brain tried to change something it can only read."
              : "Brain tried to change something it can only read. If it was in a repository, allow changes, then ask again. It applies from your next message."}
        </span>
        {!allowed && p.reason ? (
          <span style={{ display: "block", marginTop: 4, color: color.ink }}>{p.reason}</span>
        ) : null}
        {!allowed && !p.reason ? (
          <span style={{ display: "flex", marginTop: 8 }}>
            <Button
              label={p.saving ? "Saving…" : "Allow changes"}
              tone="ghost"
              size="sm"
              block={false}
              reach
              ariaDisabled={p.saving}
              onClick={() => {
                if (!p.saving) p.onAllow?.();
              }}
            />
          </span>
        ) : null}
        {allowed && p.onSettings ? (
          <span style={{ display: "flex", marginTop: 4 }}>
            <TextButton label="Change in chat settings" tone="link" onClick={p.onSettings} />
          </span>
        ) : null}
        <span role="status" className="bk-sr-only">
          {allowed ? "Changes allowed from your next message." : ""}
        </span>
        {!allowed && p.error ? (
          <span role="alert" style={{ display: "block", marginTop: 6, color: color.ink }}>
            {p.error}
          </span>
        ) : null}
      </Callout>
    </section>
  );
}
