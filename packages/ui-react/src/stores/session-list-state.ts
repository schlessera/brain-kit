import { verifiedSessions } from "../ws-client/startup.js";
import { createStore } from "zustand/vanilla";
import type { BrainApi } from "../lib/api-client.js";
import type { StoreEnvironment } from "./store-environment.js";

/** One stored session, as `GET /api/sessions` lists it. */
export type ListedSession = Awaited<ReturnType<BrainApi["sessions"]>>["sessions"][number];

export interface SessionListState {
  /** The last list the host returned; kept through a failed refresh. */
  sessions: ListedSession[];
  /** A refresh is in flight. */
  loading: boolean;
  /** Some list has arrived since the root was made. */
  loaded: boolean;
  /** Printed above the rows: a partial list, or a refresh that failed. */
  warning: string | null;
  /** Whether the last completed request failed, leaving the previous list in view. */
  refreshFailed: boolean;
  /**
   * Ask the host for the list again. One request chain (the list and the
   * retained-conversation pages after it) is in flight at a time (#4754): a
   * call made while one runs sends nothing and marks one follow-up, which
   * every call made during that chain shares. The follow-up chain starts
   * only after the in-flight one settled, because that one may have been
   * sent before the host saved a label (#1004); its answer replaces the
   * first. The promise of a coalesced call settles with the follow-up.
   */
  refresh(): Promise<void>;
}

/** Bound a whole cursor walk, even with a request adapter that ignores
 * abort. A stalled Sessions refresh must not hold later reviews behind it. */
export function sessionPageReader(api: Pick<BrainApi, "sessions">, cancel?: AbortSignal) {
  const limit = AbortSignal.timeout(10_000);
  const signal = cancel ? AbortSignal.any([cancel, limit]) : limit;
  const timeout = new Promise<null>((resolve) =>
    signal.addEventListener("abort", () => resolve(null), { once: true }),
  );
  return async (cursor?: string) => {
    signal.throwIfAborted();
    const page = await Promise.race([api.sessions(cursor, signal), timeout]);
    if (!page || signal.aborted) throw signal.reason;
    return page;
  };
}

/** How long the host's answer about a chat speaks for the page's first connection. */
const PROOF_MS = 10_000;

/**
 * The root's session list (`GET /api/sessions`), read by every surface that
 * names a session: the Sessions drawer below 1280, the Sessions pane at
 * ≥1280, and the working-session pills, whose labels come from it at render
 * time (D52 §4: the tracker record stores no title). One list per root, so
 * the pane, the drawer and the pills cannot disagree about a title.
 *
 * Handoff links (#61) are indexed from every answer, as the drawer did.
 */
export function createSessionListStore(
  env: Pick<StoreEnvironment, "api">,
  onList?: (sessions: ListedSession[]) => void,
  visible: (rows: ListedSession[]) => ListedSession[] = (rows) => rows,
) {
  let latest = 0;
  /** The chain in flight, and the one follow-up marked behind it. */
  let inFlight: Promise<void> | null = null;
  let followUp: Promise<void> | null = null;
  /** The chain in flight proves its login. */
  let proving = false;
  /** The chats the last complete read named, when that read proved its login. */
  let proof: { rows: Set<string>; at: number; current: () => boolean } | null = null;
  const store = createStore<SessionListState>((set) => {
    async function chain(guard: ReturnType<typeof verifiedSessions>) {
      const mine = ++latest;
      const at = Date.now();
      proof = null;
      proving = !!guard;
      set({ loading: true });
      try {
        const page = sessionPageReader(guard ? { sessions: guard.read } : env.api);
        const data = await page();
        // Merged by id: each row's id is its React key, so a page that
        // repeats a conversation must not draw it twice.
        const retained = new Map((data.retainedConversations ?? []).map((h) => [h.id, h]));
        let cursor = data.retainedAfter;
        while (cursor && mine === latest) {
          const next = await page(cursor);
          for (const h of next.retainedConversations ?? [])
            if (!retained.has(h.id)) retained.set(h.id, h);
          if (next.retainedAfter === cursor) throw new Error("Repeated history cursor");
          cursor = next.retainedAfter;
        }
        if (mine !== latest || (guard && !guard.current())) return;
        if (guard)
          proof = {
            rows: new Set([
              ...data.sessions.map((row) => row.id),
              ...[...retained.keys()].map((id) => `dialogue:${id}`),
            ]),
            at,
            current: guard.current,
          };
        const sessions = visible([
          ...data.sessions,
          ...[...retained.values()].map((h) => ({
            id: `dialogue:${h.id}`,
            title: "Voice conversation",
            createdAt: h.created_at,
            lastActiveAt: h.created_at,
            totalCostUsd: 0,
            numTurns: 0,
            historyOwnerId: h.id,
            ...(h.generation !== undefined ? { generation: h.generation } : {}),
          })),
        ]);
        onList?.(sessions);
        set({
          sessions,
          loaded: true,
          refreshFailed: false,
          warning: data.unavailableBackends?.length
            ? "Some session histories are unavailable. Showing available sessions."
            : null,
        });
      } catch {
        if (mine === latest)
          set({ refreshFailed: true, warning: "Could not refresh sessions. Please retry." });
      } finally {
        // A marked follow-up keeps the list loading until it settles.
        if (mine === latest && !followUp) set({ loading: false });
      }
    }
    function start(guard: ReturnType<typeof verifiedSessions>): Promise<void> {
      const running: Promise<void> = chain(guard).finally(() => {
        // A marked follow-up keeps the chain counted as in flight until it
        // starts, so a call made in between joins it instead of starting a
        // chain beside it.
        if (inFlight === running && !followUp) inFlight = null;
      });
      inFlight = running;
      return running;
    }
    return {
      sessions: [],
      loading: false,
      loaded: false,
      refreshFailed: false,
      warning: null,
      refresh() {
        if (followUp) return followUp;
        const guard = verifiedSessions(env.api);
        if (!inFlight) return start(guard);
        followUp = inFlight.then(() => {
          followUp = null;
          return start(guard);
        });
        return followUp;
      },
    };
  });
  return Object.assign(store, {
    /**
     * The chats the host just listed for the page's verified login, read or
     * being read. Null when that read failed, is older than `PROOF_MS`, or
     * proved no login: the caller then asks the host itself. Only a read
     * still on its way makes the caller wait.
     */
    proven(): Set<string> | null | Promise<Set<string> | null> {
      const named = () =>
        proof?.current() && Date.now() - proof.at <= PROOF_MS ? proof.rows : null;
      return proving && inFlight ? inFlight.then(named) : named();
    },
    reset() {
      ++latest;
      proof = null;
      store.setState(store.getInitialState(), true);
    },
  });
}
