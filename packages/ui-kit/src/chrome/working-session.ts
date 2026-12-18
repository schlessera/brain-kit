import type { IconName } from "../primitives/Icon.js";
import type { Tone } from "../types.js";

/**
 * The nine tracker states of D52 §4, in display order: the order IS urgency.
 * `unknown` and `cant-check` sit above `done` because they may be hiding work.
 */
export const WORKING_STATES = [
  "needs-you",
  "failed",
  "unconfirmed",
  "running",
  "queued",
  "unknown",
  "cant-check",
  "done",
  "cancelled",
] as const;
export type WorkingState = (typeof WORKING_STATES)[number];

/**
 * One working session, as the caller has already proven it.
 *
 * The kit derives nothing: the state, its proof and the order inside a state
 * (D52: newest `revision` first) are the caller's. Pass sessions in that
 * order; the strip only sorts them stably by state. The kit owns the
 * vocabulary instead (the printed word, the second line, the tone, the icon and
 * the accessible name), so every surface that draws a tracker prints the same
 * words for the same facts.
 *
 * Times are the host's `startedAt` / `endedAt`, in epoch milliseconds, and
 * nothing else. When one is null or absent, no age and no clock time is
 * printed: an unknown timestamp is never guessed.
 */
export interface WorkingSession {
  id: string;
  /** #1004's few-word label; the caller falls back to the session title or
   * the start of the prompt. It may truncate, because activating a pill or a
   * sheet row opens the session it names; the state word never does. */
  label: string;
  state: WorkingState;
  /** `needs-you`: what is pending, printed as the second line. */
  need?: "approval" | "question";
  /** `failed`: `failed` (default), `interrupted` or `timed out`.
   * `cancelled`: `cancelled` (default) or `denied`. Ignored otherwise. */
  outcome?: "failed" | "interrupted" | "timed out" | "cancelled" | "denied";
  /** `queued`: the host's queue note, printed verbatim as the second line.
   * Its presence is what makes the queue `busy`, in red. */
  queueNote?: string;
  /** `cant-check`: why the read could not answer. */
  reason?: "host unreachable" | "host too old" | "session not found";
  /** `running` prints its age from this. */
  startedAt?: number | null;
  /** `done` prints its age from this; `failed`, `done` and `cancelled` print
   * its clock time as the second line. */
  endedAt?: number | null;
  /** Open the session. The caller moves focus as D52 §4 rules on opening. */
  onOpen: () => void;
}

export interface WorkingSessionView {
  /** The printed state word: `running · 2m`, `queued · busy`, `interrupted`. */
  word: string;
  /** The second line, when the state has one. */
  detail?: string;
  tone: Tone;
  icon: IconName;
  /** `{label}, {state}{, second line}. Open session.` */
  name: string;
}

export const WORKING_STATE_LOOK: Record<
  WorkingState,
  { tone: Tone; icon: IconName; count: string }
> = {
  "needs-you": { tone: "red", icon: "attention", count: "needs you" },
  failed: { tone: "red", icon: "stopped", count: "failed" },
  unconfirmed: { tone: "amber", icon: "unheard", count: "unconfirmed" },
  running: { tone: "amber", icon: "working", count: "running" },
  queued: { tone: "amber", icon: "later", count: "queued" },
  unknown: { tone: "neutral", icon: "unproven", count: "unknown" },
  "cant-check": { tone: "neutral", icon: "unreachable", count: "can't check" },
  done: { tone: "teal", icon: "finished", count: "done" },
  cancelled: { tone: "neutral", icon: "withdrawn", count: "cancelled" },
};

/** `HH:MM` on a 24-hour clock in the reader's zone, the design's `ended 09:41`. */
export function defaultWorkingClock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

/** A compact age: `<1m`, `4m`, `2h`, `3d`. A clock that runs behind reads `<1m`. */
export function workingAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (!(minutes >= 1)) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

const known = (t: number | null | undefined): t is number =>
  typeof t === "number" && Number.isFinite(t);

/**
 * The words, tone, icon and accessible name for one session: D52 §4's table.
 * Exported so the ≥1280 Sessions pane's Working rows print exactly what the
 * strip and its sheet print.
 */
export function describeWorkingSession(
  s: WorkingSession,
  now: number,
  clock: (ms: number) => string = defaultWorkingClock,
): WorkingSessionView {
  const look = WORKING_STATE_LOOK[s.state] ?? WORKING_STATE_LOOK.unknown;
  let tone = look.tone;
  let word: string;
  let detail: string | undefined;
  switch (s.state) {
    case "needs-you":
      word = "needs you";
      detail = s.need;
      break;
    case "failed":
      word = s.outcome === "interrupted" || s.outcome === "timed out" ? s.outcome : "failed";
      if (known(s.endedAt)) detail = `ended ${clock(s.endedAt)}`;
      break;
    case "unconfirmed":
      word = "unconfirmed";
      detail = "didn't hear back";
      break;
    case "running":
      word = known(s.startedAt) ? `running · ${workingAge(now - s.startedAt)}` : "running";
      break;
    case "queued":
      if (s.queueNote) {
        word = "queued · busy";
        detail = s.queueNote;
        tone = "red";
      } else word = "queued";
      break;
    case "cant-check":
      word = "can't check";
      detail = s.reason;
      break;
    case "done":
      word = known(s.endedAt) ? `done · ${workingAge(now - s.endedAt)}` : "done";
      if (known(s.endedAt)) detail = `finished ${clock(s.endedAt)}`;
      break;
    case "cancelled":
      word = s.outcome === "denied" ? "denied" : "cancelled";
      if (known(s.endedAt)) detail = `ended ${clock(s.endedAt)}`;
      break;
    default:
      word = "unknown";
      detail = "host can't confirm the latest turn";
  }
  const spoken = word.split(" · ").join(", ");
  return {
    word,
    detail,
    tone,
    icon: look.icon,
    name: `${s.label}, ${spoken}${detail ? `, ${detail}` : ""}. Open session.`,
  };
}
