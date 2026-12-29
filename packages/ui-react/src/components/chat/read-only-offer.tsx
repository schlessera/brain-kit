/**
 * What a turn's read-only failure means in a chat that may only read
 * repositories (#4296), under the tool that failed, with the switch.
 *
 * It appears only for a turn that started read only, whatever the chat may do
 * by now: a turn that could change repositories failed for another reason. This
 * page saw the turn start, or the host said so in the failure itself; when
 * neither tells, nothing is shown.
 * Allowing it, here or in the settings, applies from the next message, and the
 * notice stays to say so.
 */
import { useEffect, useRef } from "react";
import { ReadOnlyNotice } from "@schlessera/brain-ui-kit";

import { useChatPolicyPanel, useChatProfileSlot } from "./chat-policy-state.js";

export function ReadOnlyOffer({ readOnlyTurn }: { readOnlyTurn: boolean }) {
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
  if (!code?.mode || (code.turnMode ?? (readOnlyTurn ? "read" : null)) !== "read") return null;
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
