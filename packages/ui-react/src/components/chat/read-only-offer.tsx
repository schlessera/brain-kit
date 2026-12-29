/**
 * What a turn's read-only failure means in a chat that may only read
 * repositories (#4296), under the tool that failed, with the switch.
 *
 * It appears only for a turn that started read only, whatever the chat may do
 * by now: a turn that could change repositories failed for another reason, and
 * one the host refused the access it asked for is not helped by the switch. The
 * proof is what the host recorded for the turn (#6762), or the choice it
 * confirmed to this page around the turn's start. The tool's output is none,
 * even where it repeats the host's guidance, so a turn from before the record
 * shows nothing after a reload.
 * Allowing it, here or in the settings, applies from the next message, and the
 * notice stays to say so.
 */
import { useEffect, useRef } from "react";
import { ReadOnlyNotice } from "@schlessera/brain-ui-kit";

import { useChatPolicyPanel, useChatProfileSlot } from "./chat-policy-state.js";

export function ReadOnlyOffer() {
  const code = useChatProfileSlot()?.value?.chat.code;
  const panel = useChatPolicyPanel();
  const notice = useRef<HTMLElement>(null);
  const pressed = useRef(false);
  const allowed = code?.mode === "change";
  // The button that was pressed is gone once the host confirms: keep focus on
  // what replaced it, unless it has moved on.
  useEffect(() => {
    if (!allowed || !pressed.current) return;
    pressed.current = false;
    if (!document.activeElement || document.activeElement === document.body)
      notice.current?.focus({ preventScroll: true });
  }, [allowed]);
  if (!code?.mode || code.turnMode !== "read") return null;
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
