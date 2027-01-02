import { memo, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { StreamingAnswer } from "@schlessera/brain-ui-kit";
import { PHASE_DWELL_MS, useShownPhase } from "../../hooks/use-shown-phase.js";
import { useBrainUiRoot } from "../../root-context.js";
import { newestReplyIndex } from "../../stores/chat-slices/turn-reply.js";
import { activeChat, useChatStore, type ChatMessage } from "../../stores/chat-store.js";

/** What the person reads for each phase of the host's work (#4311). */
const WORDS = new Map([
  ["preparing", "getting ready"],
  ["starting", "starting the agent"],
  ["model", "reading the conversation"],
  ["recording", "recording changes"],
  ["finishing", "finishing up"],
]);

/** The word for a phase, or undefined for the generic one: none reported, or one this client does not know. */
export function phaseWord(name: string | null | undefined): string | undefined {
  return name ? WORDS.get(name) : undefined;
}

/**
 * The host's work after content has arrived (#4311): a tool result's changes
 * being recorded, under the last group, and what is left once the answer is
 * complete, under the answer. The turn's clock lives elsewhere, so no time.
 */
export function PhaseRow({ message }: { message: ChatMessage }) {
  const phase = message.hostPhase;
  const shown = useShownPhase(phase);
  // The host's last work ends with nothing new on screen, so its word keeps its dwell; content takes the row at once.
  const [dwelt, setDwelt] = useState(false);
  const paintedAt = useRef<number | null>(null);
  const finishing = shown === "finishing" && !message.isStreaming;
  useEffect(() => {
    if (!finishing) return;
    if (phase) {
      paintedAt.current ??= Date.now();
      return;
    }
    const left = (paintedAt.current ?? 0) + PHASE_DWELL_MS - Date.now();
    const timer = setTimeout(() => setDwelt(true), Math.max(0, Math.min(left, PHASE_DWELL_MS)));
    return () => clearTimeout(timer);
  }, [finishing, phase]);
  const visible = message.isStreaming
    ? phase !== undefined && shown === "recording"
    : finishing && (phase !== undefined || !dwelt);
  if (!visible) return null;
  return (
    <div data-turn-phase={shown}>
      <StreamingAnswer phaseLabel={phaseWord(shown)} bars={false} stoppable={false} live={false} />
    </div>
  );
}

/** A phase still current this long after it started is announced, once. */
const ANNOUNCE_AFTER_MS = 3000;

/**
 * The turn in view, in words for assistive technology (#4311): that the work
 * started, a phase that lasts, a retry, and that the answer is complete. The visible
 * word changes more often than anyone wants to hear.
 */
export const TurnPhaseAnnouncer = memo(function TurnPhaseAnnouncer() {
  const name = useBrainUiRoot().config.assistantName;
  const view = useChatStore((s) => s.activeSessionId);
  const { id, phase, live, retrying, accepted, answered } = useChatStore(
    useShallow((s) => {
      const { messages } = activeChat(s);
      const reply = messages[newestReplyIndex(messages)];
      return {
        id: reply?.id,
        phase: reply?.hostPhase,
        live: Boolean(reply && (reply.isStreaming || reply.hostPhase?.name === "finishing")),
        retrying: reply?.retry !== undefined,
        // The composer opens the reply before the host has said anything about it.
        accepted: Boolean(
          reply &&
          (reply.hostPhase || reply.turnId || reply.streamTurnId || reply.parts.length > 0),
        ),
        answered: reply?.answered === true,
      };
    }),
  );
  const [text, setText] = useState("");
  /** The reply on screen, whether its start is still to be said, whether it was seen running, and its retry. */
  const reply = useRef({ view, id, starts: false, ran: live, retried: retrying });
  useEffect(() => {
    const last = reply.current;
    if (last.id !== id) {
      // Another chat came into view: its newest reply is not news. A new
      // chat that gets its session keeps its reply, and is the same view.
      const news = last.view === view;
      reply.current = { view, id, starts: news, ran: false, retried: !news && retrying };
      if (!news) setText("");
    } else last.view = view;
    const now = reply.current;
    if (live) {
      now.ran = true;
      if (now.starts && accepted) {
        now.starts = false;
        setText(`${name} is working`);
      }
    } else if (now.ran && answered) {
      now.ran = false;
      setText("Answer complete");
    }
  }, [view, id, live, accepted, answered, retrying, name]);
  // The row's own word goes from a phase to this one, so it is said here too.
  useEffect(() => {
    if (retrying && !reply.current.retried) setText("Retrying");
    reply.current.retried = retrying;
  }, [id, retrying]);
  useEffect(() => {
    const word = live ? phaseWord(phase?.name) : undefined;
    if (!phase || !word) return;
    const left = phase.at + ANNOUNCE_AFTER_MS - Date.now();
    const timer = setTimeout(
      () => setText(`Still ${word}`),
      Math.max(0, Math.min(left, ANNOUNCE_AFTER_MS)),
    );
    return () => clearTimeout(timer);
  }, [phase, live]);
  return (
    <p className="sr-only" role="status" aria-live="polite" data-turn-announcement="">
      {text}
    </p>
  );
});
