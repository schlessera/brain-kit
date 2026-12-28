import type { ReactNode } from "react";
import { Button } from "@schlessera/brain-ui-kit";
import { useBrainUiRoot, useRootStore } from "../../root-context.js";

export function RetirementNotice() {
  const closed = useRootStore("deletions", (s) => s.closedView);
  if (closed !== "closed" && closed !== "removed") return null;
  return (
    <p className="px-4 py-2 text-sm" role="status">
      {closed === "removed"
        ? "Chat deleted from this brain."
        : "Chat closed. Check removal in Sessions."}{" "}
      Live voice for it ended. To talk again, press Start in a new chat.
    </p>
  );
}

/** A recheck masks the existing view in place. Remounting a live transcript
 * would discard its scroll, selection, pending uploads and focus on each drop. */
export function ChatLifetime({ children }: { children: ReactNode }) {
  const { chat, deletions } = useBrainUiRoot().stores;
  const sessionId = useRootStore("chat", (s) => s.activeSessionId);
  const closed = useRootStore("deletions", (s) => (!sessionId ? s.closedView : null));
  const validating = useRootStore("deletions", (s) => !!sessionId && s.validating.has(sessionId));
  const hidden = closed === "other" || closed === "unconfirmed";
  return (
    <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
      {!hidden && (
        <div
          className="flex min-w-0 flex-1 flex-col overflow-hidden"
          aria-busy={validating}
          style={validating ? { opacity: 0, pointerEvents: "none" } : undefined}
          onKeyDownCapture={
            validating
              ? (e) => {
                  if (e.key !== "Tab") {
                    e.preventDefault();
                    e.stopPropagation();
                  }
                }
              : undefined
          }
        >
          {children}
        </div>
      )}
      {(validating || hidden) && (
        <div className="absolute inset-0 m-auto flex h-fit max-w-sm flex-col gap-4 p-4">
          <p role="status">
            {validating
              ? "Checking whether this chat is still available…"
              : closed === "other"
                ? "This chat was deleted. Its messages and its unsent draft were cleared from this tab."
                : "Deletion unconfirmed. The chat is closed on this device meanwhile."}
          </p>
          {validating && sessionId && (
            <Button
              label="Check again"
              tone="ghost"
              reach
              onClick={() => void deletions.validate([sessionId])}
            />
          )}
          <Button
            label="New chat"
            reach
            onClick={() => {
              deletions.setState({ closedKey: null, closedView: null });
              chat.getState().clearMessages();
            }}
          />
        </div>
      )}
    </div>
  );
}
