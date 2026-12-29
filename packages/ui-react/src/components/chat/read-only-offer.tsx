/**
 * What a turn's read-only failure means in a chat that may only read
 * repositories (#4296), under the tool that failed, with the switch.
 *
 * It appears only while the chat may not change repositories. Allowing it here
 * applies from the next message, and the notice stays to say so.
 */
import { useEffect, useRef, useState } from "react";
import { ReadOnlyNotice } from "@schlessera/brain-ui-kit";

import { useChatPolicyPanel, useChatProfileSlot } from "./chat-policy-state.js";

export function ReadOnlyOffer() {
  const code = useChatProfileSlot()?.value?.chat.code;
  const panel = useChatPolicyPanel();
  const notice = useRef<HTMLElement>(null);
  const pressed = useRef(false);
  const [offered, setOffered] = useState(false);
  const allowed = code?.mode === "change";
  if (code?.mode === "read" && !offered) setOffered(true);
  // The button that was pressed is gone once the host confirms: keep focus on
  // what replaced it, unless it has moved on.
  useEffect(() => {
    if (!allowed || !pressed.current) return;
    pressed.current = false;
    if (!document.activeElement || document.activeElement === document.body)
      notice.current?.focus({ preventScroll: true });
  }, [allowed]);
  if (!code?.mode || (allowed && !offered)) return null;
  return (
    <ReadOnlyNotice
      noticeRef={notice}
      state={allowed ? "allowed" : "offered"}
      reason={code.disabledReason}
      saving={code.saving}
      error={code.error}
      onAllow={() => {
        pressed.current = true;
        code.onMode?.("change");
      }}
      onSettings={panel?.openLimits}
    />
  );
}
