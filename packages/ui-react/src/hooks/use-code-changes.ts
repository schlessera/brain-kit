import { useEffect, useRef, useState } from "react";
import type { ChatCodeFacts, ChatCodeMode } from "@schlessera/brain-ui-kit";
import type { TurnJournalSummary } from "@schlessera/brain-ui-sdk/protocol";
import { useBrainUiRoot } from "../root-context.js";
import type { useSessionProfile } from "./use-session-profile.js";
import { activeChat, useChatStore } from "../stores/chat-store.js";

/** One mode the host confirmed, from the first answer that said so to the last. */
interface Span {
  mode: ChatCodeMode;
  from: number;
  to: number;
}
/**
 * The mode the host admitted the running turn with. It read the setting somewhere
 * between the question and the first sight of the turn, so the answer is
 * certain only when one mode was confirmed on both sides of that stretch.
 */
function runningCodeMode(
  spans: readonly Span[],
  askedAt: number | null,
  seenAt: number | null,
): ChatCodeMode | undefined {
  if (askedAt === null || seenAt === null) return undefined;
  return spans.find((s) => s.from <= askedAt && s.to >= seenAt)?.mode;
}

/**
 * The access the latest turn started with, running or finished: the choice
 * last confirmed before it was asked. It is unknown for a turn older than the
 * first answer this page heard, and for one that was starting when the choice
 * moved. What the chat may do now never decides it.
 */
function turnCodeMode(
  spans: readonly Span[],
  askedAt: number | null,
  seenAt: number | null,
): ChatCodeMode | undefined {
  if (askedAt === null || seenAt === null) return undefined;
  const at = spans.findLastIndex((s) => s.from <= askedAt);
  if (at < 0) return undefined;
  const next = spans[at + 1];
  return next && next.from <= seenAt ? undefined : spans[at]?.mode;
}

/**
 * What the host recorded for the turn when it was admitted (#6762). It started
 * read only when the chat had not asked for changes and its worker got no
 * writable `workspaces/`: both must be recorded. A turn that asked for changes
 * and was refused them is not one the switch could help. An older turn or host
 * records nothing, and then the record says nothing.
 */
function recordedCodeMode(journal: TurnJournalSummary | undefined): ChatCodeMode | undefined {
  if (journal?.codeChangesAllowed === true || journal?.workspacesWritable === true) return "change";
  return journal?.codeChangesAllowed === false && journal.workspacesWritable === false
    ? "read"
    : undefined;
}

/** The chat's facts, and the access its latest turn started with: the host's record, or what this page saw. */
export interface ChatCodeState extends ChatCodeFacts {
  turnMode?: ChatCodeMode;
}

/** The access one turn started with, kept once known. */
interface TurnAccess {
  /** Null for a new chat, whose first turn keeps its messages when it gets its session. */
  sessionId: string | null;
  askId: string;
  turnId?: string;
  mode: ChatCodeMode;
}

interface Confirmed {
  key: string;
  spans: readonly Span[];
  stored?: boolean;
  saving?: boolean;
  error?: string;
  /** What was confirmed for the chats shown before this one. */
  others?: Readonly<Record<string, readonly Span[]>>;
}

/** The state for a chat's next answer, with what was confirmed for it before another was shown. */
function forChat(s: Confirmed, key: string): Confirmed {
  if (s.key === key) return s;
  const { [key]: spans = [], ...others } = { ...s.others, [s.key]: s.spans };
  return { key, spans, others: Object.fromEntries(Object.entries(others).slice(-7)) };
}

function confirm(spans: readonly Span[], mode: ChatCodeMode): Span[] {
  const now = Date.now();
  const last = spans.at(-1);
  return last?.mode === mode
    ? [...spans.slice(0, -1), { ...last, to: now }]
    : [...spans.slice(-7), { mode, from: now, to: now }];
}

const readMode = (body: unknown): ChatCodeMode | null => {
  const enabled = (body as { enabled?: unknown } | null)?.enabled;
  return typeof enabled === "boolean" ? (enabled ? "change" : "read") : null;
};

/**
 * Whether this chat's turns may change repositories (#4296), read from and
 * saved to the host's `code-changes` setting. Only a validated answer moves
 * the confirmed choice, and an answer for another chat never does.
 */
export function useCodeChanges(
  sessionId: string | null,
  draftId: string,
  online: boolean,
  supported: boolean,
  epoch: number,
  /** Why this chat's settings are not the user's to change, as for its profile. */
  disabledReason: string | undefined,
) {
  const root = useBrainUiRoot();
  const key = `${root.apiBase()}|${epoch}|${sessionId ? "session" : "draft"}|${sessionId ?? draftId}`;
  const owner = useRef(key);
  useEffect(() => {
    owner.current = key;
  }, [key]);
  const version = useRef(0);
  const pending = useRef<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [state, setState] = useState<Confirmed>({ key, spans: [] });
  const current: Confirmed = state.key === key ? state : { key, spans: [] };
  const path = `${root.apiBase()}/${sessionId ? "sessions" : "drafts"}/${encodeURIComponent(sessionId ?? draftId)}/code-changes`;

  // The latest answer starts when this page first hears of its turn.
  const seenAt = useChatStore((s) => {
    const last = activeChat(s).messages.at(-1);
    return last?.role === "assistant" ? last.timestamp : null;
  });
  const running = useChatStore((s) => Boolean(activeChat(s).messages.at(-1)?.isStreaming));
  const ask = useChatStore((s) =>
    seenAt === null ? undefined : activeChat(s).messages.findLast((m) => m.role === "user"),
  );
  // A replayed message is timed by its replay, which says nothing about its turn's start.
  const askedAt = ask && !ask.timedByReplay ? ask.timestamp : null;
  const askId = ask?.id;
  const turnId = useChatStore((s) => {
    const last = activeChat(s).messages.at(-1);
    return last?.role === "assistant" ? (last.turnId ?? last.streamTurnId) : undefined;
  });
  const recorded = useChatStore((s) => {
    const chat = activeChat(s);
    const last = chat.messages.at(-1);
    if (last?.role !== "assistant") return undefined;
    const id = last.turnId ?? last.streamTurnId;
    return recordedCodeMode(last.journal ?? (id ? chat.journals?.[id] : undefined));
  });
  // A first turn's chat gets its session, and a reconnect starts the choice's
  // record again: what was known about the turn stands.
  const [turns, setTurns] = useState<readonly TurnAccess[]>([]);
  const known = turns.findLast(
    (t) =>
      (t.sessionId === null || t.sessionId === sessionId) &&
      // A retry answers the same message in another turn.
      (t.turnId === undefined ? t.askId === askId : t.turnId === turnId),
  );
  const turnMode = recorded ?? known?.mode ?? turnCodeMode(current.spans, askedAt, seenAt);
  if (
    turnMode &&
    askId !== undefined &&
    !(known?.askId === askId && known.turnId === turnId && known.sessionId === sessionId)
  )
    setTurns([
      ...turns.filter((t) => t !== known).slice(-15),
      { sessionId, askId, turnId, mode: turnMode },
    ]);

  useEffect(() => {
    const generation = ++version.current;
    if (!online || !supported) return;
    const controller = new AbortController();
    const mine = () => owner.current === key && version.current === generation;
    void root
      .request(path, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const mode = response.ok ? readMode(await response.json()) : null;
        if (!mode) throw Error("Repository access was not reported.");
        if (mine())
          setState((s) => {
            const { spans, stored, others } = forChat(s, key);
            // Only a stored draft can answer "change".
            return {
              key,
              spans: confirm(spans, mode),
              stored: stored || mode === "change",
              others,
            };
          });
      })
      .catch(() => {
        // A failed refresh leaves the last confirmed choice standing, and says so.
        if (mine() && !controller.signal.aborted)
          setState((s) => ({
            ...forChat(s, key),
            saving: false,
            error: "Repository access is unavailable.",
          }));
      });
    return () => controller.abort();
  }, [root, key, path, online, supported, refresh]);

  const mode = current.spans.at(-1)?.mode ?? null;
  const save = async (next: ChatCodeMode) => {
    if (!online || current.saving || pending.current === key || !mode || disabledReason) return;
    pending.current = key;
    const generation = ++version.current;
    const mine = () => owner.current === key && version.current === generation;
    setState({ ...current, saving: true, error: undefined });
    try {
      const response = await root.request(path, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next === "change" }),
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      const saved = response.ok ? readMode(await response.json()) : null;
      if (saved !== next) throw Error("Repository access was not confirmed.");
      if (mine())
        setState({
          key,
          spans: confirm(current.spans, saved),
          stored: true,
          others: current.others,
        });
    } catch {
      if (mine()) setState({ ...current, saving: false, error: "Couldn't save. Try again." });
    } finally {
      if (pending.current === key) pending.current = null;
    }
  };
  const code: ChatCodeState = {
    mode,
    runningMode: running ? runningCodeMode(current.spans, askedAt, seenAt) : undefined,
    turnMode,
    disabledReason,
    saving: current.saving,
    error: current.error,
    onMode: (next) => {
      void save(next);
    },
  };
  return {
    code: supported ? code : undefined,
    /** Saving on a new chat stores its draft, which the first send must name. */
    profileDraftId: !sessionId && current.stored ? draftId : undefined,
    saving: Boolean(current.saving),
    refresh: () => {
      if (!current.saving) setRefresh((value) => value + 1);
    },
  };
}

/** The composer's one set of facts and actions for a chat's profile and its repositories. */
export function withCodeChanges(
  profile: ReturnType<typeof useSessionProfile>,
  codeChanges: ReturnType<typeof useCodeChanges>,
) {
  return {
    ...profile,
    chat: codeChanges.code ? { ...profile.chat, code: codeChanges.code } : profile.chat,
    profileDraftId: profile.profileDraftId ?? codeChanges.profileDraftId,
    saving: profile.saving || codeChanges.saving,
    refresh: () => {
      profile.refresh();
      codeChanges.refresh();
    },
  };
}
