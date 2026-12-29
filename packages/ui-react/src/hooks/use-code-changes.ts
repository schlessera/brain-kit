import { useEffect, useRef, useState } from "react";
import type { ChatCodeFacts, ChatCodeMode } from "@schlessera/brain-ui-kit";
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
export function runningCodeMode(
  spans: readonly Span[],
  askedAt: number | null,
  seenAt: number | null,
): ChatCodeMode | undefined {
  if (askedAt === null || seenAt === null) return undefined;
  return spans.find((s) => s.from <= askedAt && s.to >= seenAt)?.mode;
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
  const [state, setState] = useState<{
    key: string;
    spans: readonly Span[];
    stored?: boolean;
    saving?: boolean;
    error?: string;
  }>({ key, spans: [] });
  const current = state.key === key ? state : { key, spans: [] };
  const path = `${root.apiBase()}/${sessionId ? "sessions" : "drafts"}/${encodeURIComponent(sessionId ?? draftId)}/code-changes`;

  // The running answer starts when this page first hears of its turn.
  const seenAt = useChatStore((s) => {
    const last = activeChat(s).messages.at(-1);
    return last?.role === "assistant" && last.isStreaming ? last.timestamp : null;
  });
  const askedAt = useChatStore((s) =>
    seenAt === null
      ? null
      : (activeChat(s).messages.findLast((m) => m.role === "user")?.timestamp ?? null),
  );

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
          setState((s) => ({
            key,
            spans: confirm(s.key === key ? s.spans : [], mode),
            // Only a stored draft can answer "change".
            stored: (s.key === key && s.stored) || mode === "change",
          }));
      })
      .catch(() => {
        // A failed refresh leaves the last confirmed choice standing, and says so.
        if (mine() && !controller.signal.aborted)
          setState((s) => ({
            ...(s.key === key ? s : { key, spans: [] }),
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
      if (mine()) setState({ key, spans: confirm(current.spans, saved), stored: true });
    } catch {
      if (mine()) setState({ ...current, saving: false, error: "Couldn't save. Try again." });
    } finally {
      if (pending.current === key) pending.current = null;
    }
  };
  const code: ChatCodeFacts = {
    mode,
    runningMode: runningCodeMode(current.spans, askedAt, seenAt),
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
