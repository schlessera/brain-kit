/**
 * What the conversation says when the host itself stopped a turn (#4565):
 * neither the user's cancel nor the turn's time limit. The runtime's own
 * text for a tool it cut short reads as the user refusing that tool, so a
 * stopped tool shows the host's account instead. The model already received
 * the runtime's text; only what the conversation shows changes.
 */
import type { HostStopCause } from "@schlessera/brain-ui-sdk/protocol";

const BECAUSE: Record<HostStopCause, string> = {
  safety_recording: "it couldn't record the turn's safety checks",
  change_journal: "it couldn't record the turn's changes",
  approval_record: "it couldn't save an approval's outcome",
  inbox_share: "it couldn't link this chat's inbox shares",
  egress_record: "it couldn't record the turn's network requests",
  photo_set: "the message's photo set was changed while it was being sent",
};

/** The status row of a host-stopped turn; `null` is a cause this client does not know. */
export function hostStopNoticeCopy(cause: HostStopCause | null): { tag: string; body: string } {
  // Retrying cannot free a chat or server out of safety-record room, so that
  // cause names the way out too.
  const next =
    cause === "change_journal"
      ? "Check any partial work before you continue."
      : cause === "safety_recording"
        ? "Try again. If it happens again, start a new chat or report it."
        : cause === "photo_set"
          ? "Finish the set, then send the message again."
          : "Try again.";
  return {
    tag: "Stopped by the host",
    body: cause
      ? `The host stopped this turn because ${BECAUSE[cause]}. ${next}`
      : `The host stopped this turn. ${next}`,
  };
}

/**
 * What a tool shows when its result is the host inference relay's refusal (#5690), in place of the runtime's text
 * ("Failed to authenticate. API Error: 403 …"). `account` is the host's own sentence. It claims nothing about the
 * sign-in: the relay also refuses when it has no usable credential.
 */
export function hostRefusalToolOutput(account: string): string {
  return `${account} This tool's result is that refusal.`;
}

/** What a tool the host cut short shows in place of the runtime's refusal text. */
export function hostStopToolOutput(cause: HostStopCause): string {
  return `The host stopped this turn before this tool finished, because ${BECAUSE[cause]}. You didn't refuse it.`;
}
