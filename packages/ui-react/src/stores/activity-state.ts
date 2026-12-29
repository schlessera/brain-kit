import { activityRunSpansSchema } from "@schlessera/brain-ui-sdk/schemas";
import type {
  ActivityTurnLifecycle,
  ServerActivitySnapshot,
} from "@schlessera/brain-ui-sdk/protocol";
import { createStore } from "zustand/vanilla";
import type { StoreEnvironment } from "./store-environment.js";
import type { ActivityState, MirrorMaps } from "./activity-store-types.js";
import { evictRun, insertEvent, pruneTerminalRuns, rootSpanOf } from "./activity-store-helpers.js";

export {
  childSpans,
  eventsFor,
  narrativeEventsFor,
  payloadEventsFor,
  runEvents,
  runSpans,
  spanForTool,
} from "./activity-store-helpers.js";

function boundLifecycles(
  records: Record<string, ActivityTurnLifecycle>,
  highWater: Record<string, number>,
  deltaSeq: Record<string, number>,
): Record<string, ActivityTurnLifecycle> {
  const terminal = Object.values(records)
    .filter((item) => item.endedAt !== null)
    .sort((a, b) => b.acceptedAt - a.acceptedAt);
  for (const item of terminal.slice(100)) {
    delete records[item.turnId];
    delete highWater[item.lifecycleId];
    delete deltaSeq[item.lifecycleId];
  }
  return records;
}

/** How many finished runs' details are fetched when a session opens. */
const HISTORY_RUN_LIMIT = 10;

/**
 * Client mirror of the server's activity record, fed by the snapshot-then-
 * delta stream. The server computes; this store only holds and indexes what
 * arrived — no aggregation, no derived rollups (those come from the REST
 * activity API).
 *
 * Ordering contract (AE6): a snapshot sets the per-run high-water seq; a
 * delta at or below it is DISCARDED (its content is already in the
 * snapshot). Applying a delta is idempotent — span deltas upsert by spanId,
 * event deltas insert-if-absent by (spanId, eventIndex) — so a duplicate
 * delivery can never corrupt state. The guard is symmetric: a snapshot
 * whose per-run high-water is STRICTLY LOWER than what is held (a stale
 * frame racing a reconnect) is skipped for that run; an equal value still
 * applies, so chunked append frames keep working.
 *
 * Bounded mirror: at most MAX_TERMINAL_RUNS finished runs are held — once a
 * run past the cap, the oldest terminal runs (by root start time) are
 * evicted wholesale (spans, events, high-water, reverse index). Live runs
 * are never evicted; evicted history remains fetchable over REST.
 */
export function createActivityStore(env: StoreEnvironment) {
  const { api } = env;
  let disposed = false;
  let generation = 0;
  /** The inbox could not be read last time: a failure is said once per outage, not on every poll (#5264). */
  let inboxFailing = false;
  /** Inbox reads begun, and the newest whose answer counts: an answer to an
   *  earlier one is stale. */
  let inboxReads = 0;
  let inboxSettled = 0;
  let acknowledging = 0;
  let inboxOverdue = false;
  /** A read that overlaps an acknowledgement may bring its item back, so none
   *  counts. One read follows instead, or after a failure (#5264), when the
   *  removal may not hold. */
  async function acknowledge(what: string, send: () => Promise<unknown>) {
    acknowledging++;
    try {
      await send();
    } catch (error) {
      console.warn(`[activity] Acknowledging ${what} failed:`, error);
      inboxOverdue = true;
    }
    acknowledging--;
    if (inboxSettled < inboxReads) inboxOverdue = true;
    inboxSettled = inboxReads;
    if (acknowledging || !inboxOverdue) return;
    inboxOverdue = false;
    if (!disposed) void store.getState().loadInbox();
  }
  /**
   * What a non-append scope snapshot evicted, until the next one. The server
   * spreads a large scope over several frames, so a run absent from the first
   * may still be named by an `append` continuation: it then returns with the
   * children this mirror had cached, which an index snapshot does not carry.
   */
  const evicted = new Map<
    string,
    {
      spans: MirrorMaps["spans"][string];
      events: MirrorMaps["events"];
      highWater?: number;
      deltaSeq?: number;
    }
  >();
  const store = createStore<ActivityState>((set, get) => ({
    supported: false,
    lifecycles: {},
    subscribed: {},
    connectionEpoch: 0,
    spans: {},
    events: {},
    highWater: {},
    deltaSeq: {},
    spanRun: {},
    payloadSeq: {},

    inbox: [],

    loadInbox: async () => {
      const epoch = generation;
      const read = ++inboxReads;
      const stale = () => read <= inboxSettled || acknowledging > 0;
      try {
        const { intents } = await api.activityInbox();
        if (stale()) return;
        inboxSettled = read;
        inboxFailing = false;
        if (!disposed && epoch === generation) set({ inbox: intents });
      } catch (error) {
        if (stale()) return;
        // Badge absence over a crash — the inbox is reachable from Activity.
        if (!inboxFailing) console.warn("[activity] Reading the inbox failed:", error);
        inboxFailing = true;
      }
    },

    acknowledgeIntent: async (id) => {
      // A job item names the version it was read at (#5699): one raised again
      // since stays, and the next read brings it back.
      const version = get().inbox.find((i) => i.id === id)?.version;
      set((s) => ({ inbox: s.inbox.filter((i) => i.id !== id) }));
      await acknowledge("an inbox item", () => api.activityInboxAck(id, version));
    },

    acknowledgeAllIntents: async () => {
      set({ inbox: [] });
      await acknowledge("the inbox", () => api.activityInboxAckAll());
    },

    setSupported: (supported) => {
      set({ supported });
      if (supported) startInboxPolling();
      else stopInboxPolling();
    },

    resetSubscriptions: () => set({ subscribed: {} }),

    bumpConnectionEpoch: () => set((s) => ({ connectionEpoch: s.connectionEpoch + 1 })),

    markSubscribed: (sessionId) =>
      set((s) => ({ subscribed: { ...s.subscribed, [sessionId]: true } })),

    applySnapshot: (msg) => {
      set((s) => {
        const maps: MirrorMaps = {
          spans: { ...s.spans },
          events: { ...s.events },
          highWater: { ...s.highWater },
          deltaSeq: { ...s.deltaSeq },
          spanRun: { ...s.spanRun },
          payloadSeq: { ...s.payloadSeq },
        };
        const scoped = msg.view === "session" || msg.view === "index";
        if (scoped && !msg.append) evicted.clear();
        for (const runId of scoped && evicted.size > 0 ? Object.keys(msg.highWaterSeq) : []) {
          const held = evicted.get(runId);
          if (!held) continue;
          evicted.delete(runId);
          maps.spans[runId] = { ...held.spans, ...maps.spans[runId] };
          for (const spanId of Object.keys(held.spans)) maps.spanRun[spanId] = runId;
          for (const [spanId, events] of Object.entries(held.events))
            maps.events[spanId] = (maps.events[spanId] ?? []).reduce(insertEvent, events);
          if (held.highWater !== undefined) maps.highWater[runId] ??= held.highWater;
          if (held.deltaSeq !== undefined) maps.deltaSeq[runId] ??= held.deltaSeq;
        }
        // Staleness guard: a run whose incoming high-water is strictly below
        // what is held (snapshot floor or an applied delta) carries older
        // state than what already applied — skip its spans/events. Equal
        // still applies (chunked append frames).
        const stale = new Set<string>();
        for (const [runId, seq] of Object.entries(msg.highWaterSeq)) {
          const held = Math.max(maps.highWater[runId] ?? 0, maps.deltaSeq[runId] ?? 0);
          if (seq < held) stale.add(runId);
          else maps.highWater[runId] = seq;
        }
        for (const span of msg.spans) {
          if (stale.has(span.runId)) continue;
          maps.spans[span.runId] = { ...(maps.spans[span.runId] ?? {}), [span.spanId]: span };
          maps.spanRun[span.spanId] = span.runId;
        }
        for (const event of msg.events) {
          const runId = maps.spanRun[event.spanId];
          if (runId !== undefined && stale.has(runId)) continue;
          maps.events[event.spanId] = insertEvent(maps.events[event.spanId], event);
        }
        // Scope eviction: a fresh session/index snapshot is authoritative for
        // its scope. A held run that still looks live but is absent from the
        // snapshot's high-water map is a ghost — the server says it is not
        // running any more (its REST history remains fetchable). This map may
        // be the first chunk only, so what it evicts is kept until the next one.
        if (!msg.append && scoped) {
          for (const [runId, byId] of Object.entries(maps.spans)) {
            if (runId in msg.highWaterSeq) continue;
            const root = rootSpanOf(byId);
            if (!root || root.outcome !== undefined) continue;
            const inScope = msg.view === "index" || root.sessionId === msg.sessionId;
            if (!inScope) continue;
            const events: MirrorMaps["events"] = {};
            for (const spanId of Object.keys(byId))
              if (maps.events[spanId]) events[spanId] = maps.events[spanId];
            evicted.set(runId, {
              spans: byId,
              events,
              highWater: maps.highWater[runId],
              deltaSeq: maps.deltaSeq[runId],
            });
            evictRun(maps, runId);
          }
        }
        pruneTerminalRuns(maps);
        const lifecycles = { ...s.lifecycles };
        for (const lifecycle of msg.lifecycles ?? []) {
          if (!stale.has(lifecycle.lifecycleId)) lifecycles[lifecycle.turnId] = lifecycle;
        }
        return { ...maps, lifecycles: boundLifecycles(lifecycles, maps.highWater, maps.deltaSeq) };
      });
    },

    applyDelta: (msg) => {
      const s = get();
      if (msg.seq <= (s.highWater[msg.runId] ?? 0)) return;
      if (msg.lifecycle) {
        if (msg.seq < (s.deltaSeq[msg.runId] ?? 0)) return;
        const highWater = { ...s.highWater },
          deltaSeq = { ...s.deltaSeq, [msg.runId]: msg.seq };
        const lifecycles = boundLifecycles(
          { ...s.lifecycles, [msg.lifecycle.turnId]: msg.lifecycle },
          highWater,
          deltaSeq,
        );
        set({ lifecycles, highWater, deltaSeq });
      } else if (msg.span) {
        const span = msg.span;
        set((prev) => ({
          spans: {
            ...prev.spans,
            [msg.runId]: { ...(prev.spans[msg.runId] ?? {}), [span.spanId]: span },
          },
          // Recording the applied seq keeps the snapshot staleness guard
          // honest: a snapshot frame older than this delta must not roll it back.
          deltaSeq: {
            ...prev.deltaSeq,
            [msg.runId]: Math.max(prev.deltaSeq[msg.runId] ?? 0, msg.seq),
          },
          // The mapping is almost always already present — re-spreading it on
          // every delta would churn a large object for nothing.
          ...(prev.spanRun[span.spanId] === msg.runId
            ? {}
            : { spanRun: { ...prev.spanRun, [span.spanId]: msg.runId } }),
        }));
        // A root span closing may push the mirror past the terminal-run cap.
        if (span.parentSpanId === undefined && span.outcome !== undefined) {
          const prev = get();
          const maps: MirrorMaps = {
            spans: { ...prev.spans },
            events: { ...prev.events },
            highWater: { ...prev.highWater },
            deltaSeq: { ...prev.deltaSeq },
            spanRun: { ...prev.spanRun },
            payloadSeq: { ...prev.payloadSeq },
          };
          if (pruneTerminalRuns(maps)) set(maps);
        }
      } else if (msg.payloadSpanId) {
        const id = msg.payloadSpanId;
        if (s.spanRun[id] !== msg.runId || msg.seq <= (s.payloadSeq[id] ?? 0)) return;
        // A hint does not carry the event. Never use it to discard an
        // outstanding full snapshot or advance the shared stream floor.
        set({ payloadSeq: { ...s.payloadSeq, [id]: msg.seq } });
      } else if (msg.event) {
        const event = msg.event;
        set((prev) => ({
          events: { ...prev.events, [event.spanId]: insertEvent(prev.events[event.spanId], event) },
          deltaSeq: {
            ...prev.deltaSeq,
            [msg.runId]: Math.max(prev.deltaSeq[msg.runId] ?? 0, msg.seq),
          },
          ...(prev.spanRun[event.spanId] !== undefined
            ? {}
            : { spanRun: { ...prev.spanRun, [event.spanId]: msg.runId } }),
        }));
      }
    },

    clear: () => {
      generation++;
      evicted.clear();
      loadedHistorySessions.clear();
      payloadReads.clear();
      set({
        lifecycles: {},
        spans: {},
        events: {},
        highWater: {},
        deltaSeq: {},
        spanRun: {},
        payloadSeq: {},
      });
    },
  }));

  /** One badge poller per page lifetime — the inbox is cheap and the badge
   *  must be honest even when the Activity surface never opens. */
  let inboxPoller: ReturnType<typeof setInterval> | null = null;
  let watching = false;
  function pauseInbox() {
    if (inboxPoller !== null) clearInterval(inboxPoller);
    inboxPoller = null;
  }
  function refreshInbox() {
    pauseInbox();
    if (
      !watching ||
      disposed ||
      (typeof document !== "undefined" && document.visibilityState === "hidden")
    )
      return;
    void store.getState().loadInbox();
    inboxPoller = setInterval(() => {
      void store.getState().loadInbox();
    }, 60_000);
  }
  function startInboxPolling() {
    if (watching || disposed) return;
    watching = true;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", refreshInbox);
      document.addEventListener("freeze", pauseInbox);
      document.addEventListener("resume", refreshInbox);
      window.addEventListener("pageshow", refreshInbox);
    }
    refreshInbox();
  }

  /** Sessions whose finished runs have been fetched (until a snapshot shows that one was missed). */
  const loadedHistorySessions = new Set<string>();

  /**
   * Pull a session's recent FINISHED runs from the REST activity API into the
   * store. The live subscription's snapshot carries open runs only; this is
   * what makes duration badges on history-loaded messages real (AE2) — span
   * ids are tool-use ids, so the timeline's timing lookup starts hitting.
   * Fire-and-forget; a failure just leaves badges absent, as before.
   */
  async function loadSessionActivityHistory(sessionId: string): Promise<void> {
    const epoch = generation;
    if (loadedHistorySessions.has(sessionId)) return;
    loadedHistorySessions.add(sessionId);
    try {
      const { history, details } = await api.activityRuns({
        session: sessionId,
        limit: HISTORY_RUN_LIMIT,
        includeSpans: true,
      });
      if (disposed || generation !== epoch) return;
      const embedded = new Map(
        (Array.isArray(details) ? details : []).flatMap((detail) => {
          const parsed = activityRunSpansSchema.safeParse(detail);
          if (
            !parsed.success ||
            parsed.data.detailPruned ||
            parsed.data.spans.some((span) => span.runId !== parsed.data.runId)
          )
            return [];
          return [[parsed.data.runId, parsed.data] as const];
        }),
      );
      const state = store.getState();
      let missing = false;
      await Promise.all(
        history
          .slice(0, HISTORY_RUN_LIMIT)
          .filter((run) => !run.detailPruned)
          .map(async (run) => {
            const detail =
              embedded.get(run.runId) ??
              (await api.activityRun(run.runId).catch(() => {
                missing = true;
                return null;
              }));
            if (disposed || epoch !== generation || !detail || detail.detailPruned || !detail.spans)
              return;
            state.applySnapshot({
              type: "activity_snapshot",
              view: "run",
              runId: detail.runId,
              spans: detail.spans,
              events: detail.events ?? [],
              highWaterSeq: { [detail.runId]: detail.highWaterSeq ?? 0 },
            });
          }),
      );
      if (missing && epoch === generation) loadedHistorySessions.delete(sessionId);
    } catch {
      // History timing is an enhancement; the transcript renders without it.
      if (epoch === generation) loadedHistorySessions.delete(sessionId);
    }
  }

  /**
   * A snapshot carries a session's open runs, so its finished ones are read over
   * REST. Read before the snapshot, a run that ends between the two is in neither.
   * A later connection reads again only when a turn ended while the page was away.
   */
  function applySessionSnapshot(msg: ServerActivitySnapshot): void {
    const held = store.getState();
    held.applySnapshot(msg);
    const { sessionId } = msg;
    if (!sessionId) return;
    const missed = msg.lifecycles?.some(
      ({ turnId, endedAt }) =>
        endedAt !== null &&
        !held.lifecycles[turnId]?.endedAt &&
        rootSpanOf(held.spans[turnId] ?? {})?.outcome === undefined,
    );
    if (missed) loadedHistorySessions.delete(sessionId);
    void loadSessionActivityHistory(sessionId);
  }

  // One read per span at a time. A completion or reconnect during a read
  // needs a fresh result even if the earlier response included some input.
  const payloadReads = new Map<string, { at: string; done: Promise<void> }>();
  async function loadSpanPayloads(spanId: string): Promise<void> {
    const epoch = generation;
    const state = store.getState();
    const runId = state.spanRun[spanId];
    if (disposed || !runId || !state.spans[runId]?.[spanId]) return;
    const connection = state.connectionEpoch;
    const at = JSON.stringify([
      runId,
      connection,
      state.payloadSeq[spanId],
      state.spans[runId][spanId].outcome,
    ]);
    const active = payloadReads.get(spanId);
    if (active) {
      if (active.at === at) return active.done;
      await active.done.catch(() => {});
      if (generation === epoch && store.getState().spanRun[spanId] === runId)
        return loadSpanPayloads(spanId);
      return;
    }
    const done = api
      .activityRun(runId, { includePayloads: true, payloadSpanId: spanId })
      .then((detail) => {
        if (
          disposed ||
          epoch !== generation ||
          detail.runId !== runId ||
          detail.detailPruned ||
          !detail.spans
        )
          return;
        // These events are immutable. Never apply a REST floor, span or
        // lifecycle here: a newer delta may already be visible. Never revive
        // rows evicted or cleared while this read was in flight.
        store.setState((current) => {
          if (current.connectionEpoch !== connection || !current.spans[runId]) return current;
          const events = { ...current.events };
          for (const event of detail.events ?? []) {
            if (
              (event.eventType === "tool_input" || event.eventType === "tool_output") &&
              current.spanRun[event.spanId] === runId &&
              current.spans[runId]?.[event.spanId]
            )
              events[event.spanId] = insertEvent(events[event.spanId], event);
          }
          return { events };
        });
      })
      .finally(() => {
        if (payloadReads.get(spanId)?.done === done) payloadReads.delete(spanId);
      });
    payloadReads.set(spanId, { at, done });
    return done;
  }
  function stopInboxPolling() {
    if (!watching) return;
    watching = false;
    pauseInbox();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", refreshInbox);
      document.removeEventListener("freeze", pauseInbox);
      document.removeEventListener("resume", refreshInbox);
      window.removeEventListener("pageshow", refreshInbox);
    }
  }
  return Object.assign(store, {
    loadSessionActivityHistory,
    applySessionSnapshot,
    loadSpanPayloads,
    dispose() {
      disposed = true;
      evicted.clear();
      stopInboxPolling();
      loadedHistorySessions.clear();
      payloadReads.clear();
    },
  });
}
