/**
 * Live activity streaming: view-scoped subscriptions, snapshot-then-delta.
 *
 * All emission is change-log driven — one code path for the server's own
 * writes and a foreign writer's (the cron wrapper). A write on this process
 * calls `pump()` directly (near-zero latency); foreign writes are picked up
 * by a fast poll interval that runs ONLY while at least one subscription is
 * live. The pump reads `changesSince(cursor)` and fans each committed change
 * out as an `activity_delta` to matching subscribers, so ordering is the
 * change log's and a delta can never precede its commit (persist-then-emit).
 *
 * The subscribe handler answers with a snapshot whose per-run high-water seq
 * and its consistent floor come from the store's read transaction. Floors
 * account for pending pump changes. Clipped lifecycle records receive private
 * repair deltas without changing the shared cursor. A scope whose high-water
 * map is small repeats it in every chunk; a larger map is chunked too (#4341).
 *
 * Every row and delta reaches a subscription only when its reader sees the
 * run (#5933): the run's account, or the owner for host material
 * (`activity/audience.ts`). A run or session of another account is answered
 * as one nobody recorded.
 */
import {
  SPAN_TOOL_NAME_PREFIX,
  type ActivityRunRollup,
  type ActivitySpan,
  type ActivityTurnLifecycle,
  type ActivitySpanEvent,
  type ClientActivitySubscribe,
  type ClientActivityUnsubscribe,
  type ServerActivityDelta,
  type ServerActivitySnapshot,
} from "@schlessera/brain-ui-sdk/protocol";
import type { Logger } from "@opentelemetry/api-logs";

import { leaveOut, skippedRows } from "../db/skipped-rows.js";
import type { WSContext } from "../ws/clients.js";
import { sendSerialized, sendTo } from "../ws/clients.js";
import {
  jsonBytes,
  MAX_WS_MESSAGE_BYTES,
  shrinkAndSerialize,
  shrinkForReplication,
} from "../ws/shrink.js";
import {
  answeredTo,
  listedTo,
  ownRunsOnly,
  runPrincipalOf,
  visiblePrincipals,
  type ActivityViewer,
  type RunPrincipal,
} from "./audience.js";
import type {
  ActivityStreamChange,
  AwaitableActivityStore,
  RunRollupRow,
  SpanEventRow,
  SpanRow,
} from "./store.js";

/** Events per snapshot frame — keeps each frame far below the WS size cap. */
const SNAPSHOT_EVENT_CHUNK = 100;
/** Spans per snapshot frame, same rationale. */
const SNAPSHOT_SPAN_CHUNK = 100;
/**
 * Serialized size up to which every frame repeats the whole high-water map. A
 * larger one is spread over the frames: repeated, it alone can exceed the cap.
 */
const REPEATED_HIGH_WATER_BYTES = 64 * 1024;
/** Fast-poll cadence while subscriptions exist (foreign-writer liveness). */
const POLL_INTERVAL_MS = 1500;
/**
 * Ended runs whose session stays memoized: a run's last deltas (a cascade
 * closing its children, a late event) follow its root's end. Older ended
 * runs are forgotten; a live run is never forgotten while anyone listens.
 */
export const ENDED_RUN_SESSIONS = 256;
/**
 * Runs whose principal stays memoized for the pump (#5933). A forgotten run
 * is read again on its next change, so the bound costs a read, never a frame.
 */
export const MEMOIZED_RUN_PRINCIPALS = 1024;

const TOOL_NAME_PREFIX = SPAN_TOOL_NAME_PREFIX;

/**
 * An external compute job's run id prefix (#3108). Its spans carry origin
 * `compute`, which only clients declaring the activity compute capability
 * parse; every other connection never sees the run at all.
 */
export const COMPUTE_RUN_PREFIX = "compute:";
const isComputeRun = (runId: string) => runId.startsWith(COMPUTE_RUN_PREFIX);

type Subscription = Omit<ClientActivitySubscribe, "type">;

function allowsPayloads(sub: Subscription) {
  return (
    sub.view === "run" ||
    (sub.view === "session" ? sub.includePayloads !== false : !sub.rootsOnly && !sub.spansOnly)
  );
}

function isPayload(event: SpanEventRow) {
  return event.eventType === "tool_input" || event.eventType === "tool_output";
}

function tracksLifecycle(sub: Subscription, record: ActivityTurnLifecycle) {
  return (
    sub.view === "index" ||
    (sub.view === "run"
      ? sub.runId === record.turnId || sub.runId === record.lifecycleId
      : sub.sessionId === record.sessionId)
  );
}

function projectLifecycle(record: ActivityTurnLifecycle, scopes: Subscription[]) {
  if (
    scopes.some(
      (s) =>
        tracksLifecycle(s, record) &&
        (s.view !== "session" || s.includeLifecycleSubPhases !== false),
    )
  )
    return record;
  const { subPhases: _subPhases, openSubPhases: _openSubPhases, ...summary } = record;
  return summary;
}

/** Store row → wire span. Lifts the typed fields the protocol promotes
 *  (toolName, subagent enrichment) out of the naming/attr conventions. */
export function toWireSpan(span: SpanRow): ActivitySpan {
  const isToolLike = span.kind === "tool" || span.kind === "subagent";
  const toolName =
    span.kind === "subagent" && span.name.startsWith(`${TOOL_NAME_PREFIX}Agent`)
      ? "Agent"
      : isToolLike && span.name.startsWith(TOOL_NAME_PREFIX)
        ? span.name.slice(TOOL_NAME_PREFIX.length)
        : isToolLike
          ? span.name
          : undefined;
  const subagent = span.kind === "subagent" ? subagentOf(span.attrs) : undefined;
  return {
    spanId: span.spanId,
    runId: span.runId,
    parentSpanId: span.parentSpanId ?? undefined,
    name: span.name,
    ...(toolName !== undefined ? { toolName } : {}),
    kind: span.kind,
    origin: span.origin,
    sessionId: span.sessionId ?? undefined,
    jobName: span.jobName ?? undefined,
    principalId: span.principalId ?? undefined,
    startedAt: span.startedAt,
    waitUntil: span.waitUntil ?? undefined,
    endedAt: span.endedAt ?? undefined,
    outcome: span.outcome ?? undefined,
    outcomeReason: span.outcomeReason ?? undefined,
    usage: hasUsage(span) ? { ...span.usage } : undefined,
    ...(subagent ? { subagent } : {}),
    attrs: Object.keys(span.attrs).length > 0 ? span.attrs : undefined,
  };
}

function subagentOf(attrs: Record<string, unknown>): ActivitySpan["subagent"] {
  const type = attrs["subagent.type"];
  const description = attrs["subagent.description"];
  const summary = attrs["subagent.summary"];
  const totalTokens = attrs["subagent.total_tokens"];
  const subagent = {
    ...(typeof type === "string" ? { type } : {}),
    ...(typeof description === "string" ? { description } : {}),
    ...(typeof summary === "string" ? { summary } : {}),
    ...(typeof totalTokens === "number" ? { totalTokens } : {}),
  };
  return Object.keys(subagent).length > 0 ? subagent : undefined;
}

export function toWireEvent(event: SpanEventRow): ActivitySpanEvent {
  return {
    spanId: event.spanId,
    eventIndex: event.eventIndex,
    ts: event.ts,
    eventType: event.eventType,
    payload: event.payload,
    ...(event.truncated ? { truncated: true } : {}),
  };
}

/** Store rollup → wire rollup: nullable columns become omitted-when-null per
 *  the optional wire contract (effectiveCostUsd stays explicit — null means
 *  unknown, and omitting it would let a client mistake unknown for absent). */
export function toWireRollup(r: RunRollupRow): ActivityRunRollup {
  return {
    origin: r.origin,
    name: r.name,
    sessionId: r.sessionId,
    jobName: r.jobName,
    principalId: r.principalId,
    principalLabel: r.principalLabel,
    principalKind: r.principalKind,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    outcome: r.outcome,
    durationMs: r.durationMs,
    spanCount: r.spanCount,
    costUsd: r.costUsd,
    effectiveCostUsd: r.effectiveCostUsd,
    billingMode: r.billingMode ?? undefined,
    pricingEstimate: r.pricingEstimate ?? undefined,
    failureReason: r.failureReason,
  };
}

/**
 * A snapshot whose high-water map is spread over its frames (#4341). Each frame
 * names exactly the runs its records belong to, so a client's staleness guard
 * decides them together; runs without a record follow in frames of their own.
 */
function spreadSnapshotFrames(whole: ServerActivitySnapshot): ServerActivitySnapshot[] {
  const { spans, events, lifecycles = [], highWaterSeq, ...scope } = whole;
  const frames: ServerActivitySnapshot[] = [];
  const named = new Set<string>();
  const spanRuns = new Map(spans.map((span) => [span.spanId, span.runId]));
  function add<T>(
    records: T[],
    size: number,
    runOf: (record: T) => string | undefined,
    put: (records: T[]) => Partial<ServerActivitySnapshot>,
  ): void {
    const build = (part: T[]): void => {
      const seqs: Record<string, number> = Object.create(null);
      for (const record of part) {
        const runId = runOf(record);
        if (runId !== undefined && Object.hasOwn(highWaterSeq, runId))
          seqs[runId] = highWaterSeq[runId]!;
      }
      const frame: ServerActivitySnapshot = {
        ...scope,
        spans: [],
        events: [],
        ...put(part),
        highWaterSeq: seqs,
        ...(frames.length > 0 ? { append: true } : {}),
      };
      // Split before shrinking: shrinking a frame drops the tail of its records.
      if (part.length > 1 && jsonBytes(frame) > MAX_WS_MESSAGE_BYTES) {
        const half = Math.ceil(part.length / 2);
        build(part.slice(0, half));
        build(part.slice(half));
        return;
      }
      for (const runId of Object.keys(seqs)) named.add(runId);
      frames.push(frame);
    };
    for (let i = 0; i < records.length; i += size) build(records.slice(i, i + size));
  }
  // Spans first: a client finds an event's run through its span.
  add(
    spans,
    SNAPSHOT_SPAN_CHUNK,
    (span) => span.runId,
    (part) => ({ spans: part }),
  );
  add(
    events,
    SNAPSHOT_EVENT_CHUNK,
    (event) => spanRuns.get(event.spanId),
    (part) => ({ events: part }),
  );
  add(
    lifecycles,
    SNAPSHOT_SPAN_CHUNK,
    (record) => record.lifecycleId,
    (part) => ({ lifecycles: part }),
  );
  add(
    Object.keys(highWaterSeq).filter((runId) => !named.has(runId)),
    SNAPSHOT_SPAN_CHUNK,
    (runId) => runId,
    () => ({}),
  );
  return frames;
}

export interface ActivityStream {
  /**
   * `compute`: the connection declared it parses compute-origin spans (#3108).
   * `viewer`: which runs the subscription may receive (#5933); without one,
   * only the runs `principalId` itself started.
   */
  handleSubscribe(
    ws: WSContext,
    msg: ClientActivitySubscribe,
    principalId: string,
    compute?: boolean,
    viewer?: ActivityViewer,
  ): void;
  handleUnsubscribe(ws: WSContext, msg: ClientActivityUnsubscribe): void;
  /** Forget a closed socket. */
  dropConnection(ws: WSContext): void;
  /** Forget every subscription attached by one revoked principal. */
  dropFor(principalId: string): void;
  /** Drain new committed changes to subscribers. Reentrancy-safe. */
  pump(): void;
  /** Whether any connection currently watches the given session's activity. */
  isWatched(scope: { sessionId?: string; runId?: string }): boolean;
  /** @internal What `isWatched` answers from, as data: the notifier ticks on the write worker (#2850). */
  watched(): import("./notify-writes.js").WatchedScopes;
  /** Number of live subscriptions (all connections). */
  subscriptionCount(): number;
  /** @internal How many runs' sessions are memoized for matching event deltas (#5263). */
  memoizedRuns(): number;
  close(): void;
}

export function createActivityStream(store: AwaitableActivityStore, log?: Logger): ActivityStream {
  const subscriptions = new Map<
    unknown,
    {
      ws: WSContext;
      principalId: string;
      viewer: ActivityViewer;
      subscriptions: Subscription[];
      compute: boolean;
    }
  >();
  let cursor = store.latestChangeCursor();
  let pumping = false;
  let pollHandle: ReturnType<typeof setInterval> | null = null;
  /** runId → sessionId, learned from any span seen; a run's session never
   *  changes, so entries are immutable. Replaces per-event store lookups
   *  when matching event deltas against session-view subscriptions. */
  const runSessions = new Map<string, string>();
  /** Runs whose root span was seen ending, oldest first (#5263). */
  const endedRuns = new Set<string>();
  /**
   * runId → whose run it is (#5933), oldest first. Only an attributed run is
   * kept: its principal never changes. A run no record names yet is read
   * again at its next change and snapshot, so a run read before its turn's
   * acceptance or root never stays host material once one names its principal.
   */
  const runPrincipals = new Map<string, RunPrincipal>();

  function principalOf(runId: string): RunPrincipal {
    const known = runPrincipals.get(runId);
    if (known) return known;
    const read = runPrincipalOf(store, runId);
    if (read.principalId === null) return read;
    runPrincipals.set(runId, read);
    for (const oldest of runPrincipals.keys()) {
      if (runPrincipals.size <= MEMOIZED_RUN_PRINCIPALS) break;
      runPrincipals.delete(oldest);
    }
    return read;
  }

  const skipped = skippedRows(log);
  /**
   * Whose run a list or delta carries, or null when the run's own records
   * cannot say: it then reaches nobody, and the other runs go on. Read again
   * each time, so a corrected record needs no restart.
   */
  function placedRun(runId: string): RunPrincipal | null {
    try {
      return principalOf(runId);
    } catch (error) {
      leaveOut(error, skipped, { "run.id": runId });
      return null;
    }
  }

  function noteSpan(span: SpanRow): void {
    if (span.sessionId && !runSessions.has(span.runId)) {
      runSessions.set(span.runId, span.sessionId);
    }
    if (span.parentSpanId === null && span.endedAt !== null && !endedRuns.has(span.runId)) {
      endedRuns.add(span.runId);
      for (const runId of endedRuns) {
        if (endedRuns.size <= ENDED_RUN_SESSIONS) break;
        endedRuns.delete(runId);
        runSessions.delete(runId);
      }
    }
  }

  function subKey(s: Subscription): string {
    return s.view === "index"
      ? "index"
      : s.view === "run"
        ? `run:${s.runId}`
        : `session:${s.sessionId}`;
  }

  function matches(sub: Subscription, runId: string, span?: SpanRow): boolean {
    if (sub.view === "index") return true;
    if (sub.view === "run") return sub.runId === runId;
    // Session view: match by the span's session when we have it; event-only
    // deltas resolve through the memoized run→session map.
    if (span?.sessionId) return span.sessionId === sub.sessionId;
    return runSessions.get(runId) === sub.sessionId;
  }

  function ensurePolling() {
    if (pollHandle || subscriptions.size === 0) return;
    pollHandle = setInterval(() => pump(), POLL_INTERVAL_MS);
    pollHandle.unref?.();
  }

  function stopPollingIfIdle() {
    if (pollHandle && subscriptions.size === 0) {
      clearInterval(pollHandle);
      pollHandle = null;
    }
  }

  function deltaFrame(change: ActivityStreamChange): ServerActivityDelta {
    if (change.kind === "lifecycle")
      return {
        type: "activity_delta",
        runId: change.runId,
        seq: change.seq,
        lifecycle: change.lifecycle,
      };
    return change.kind === "span"
      ? {
          type: "activity_delta",
          runId: change.runId,
          seq: change.seq,
          span: toWireSpan(change.span),
        }
      : {
          type: "activity_delta",
          runId: change.runId,
          seq: change.seq,
          event: toWireEvent(change.event),
        };
  }

  function pump(): void {
    if (pumping) return;
    pumping = true;
    try {
      // Nobody listening: skip the changes entirely, but keep the cursor at
      // the log's head — otherwise the first subscriber's pump would replay
      // history its snapshot already carries (harmless under the client's
      // seq-discard rule, but pure waste). Side effects that must see every
      // change (the notifier) keep their OWN cursor.
      if (subscriptions.size === 0) {
        cursor = store.latestChangeCursor();
        // Unseen changes may end memoized runs; a new session subscriber's
        // snapshot learns every open run of its session again.
        runSessions.clear();
        endedRuns.clear();
        runPrincipals.clear();
        return;
      }
      for (;;) {
        const changes: ActivityStreamChange[] = store.allChangesSince
          ? store.allChangesSince(cursor, 200)
          : [...store.changesSince(cursor, 200), ...store.lifecycleChangesSince(cursor, 200)]
              .sort((a, b) => a.changeId - b.changeId)
              .slice(0, 200);
        if (changes.length === 0) break;
        for (const change of changes) {
          cursor = change.changeId;
          const span = change.kind === "span" ? change.span : undefined;
          if (span) noteSpan(span);
          // Encode each permitted projection once per change.
          type Payload = ReturnType<typeof shrinkAndSerialize>;
          let complete: Payload | undefined,
            summary: Payload | undefined,
            hint: Payload | undefined;
          // Read once per change, and only when some subscription matches it.
          let run: RunPrincipal | null | undefined;
          for (const entry of subscriptions.values()) {
            if (change.kind !== "lifecycle" && !entry.compute && isComputeRun(change.runId))
              continue;
            const scopes = entry.subscriptions;
            let omitted: string | undefined;
            const requested = scopes.some((s) => {
              if (change.kind === "lifecycle") return tracksLifecycle(s, change.lifecycle);
              if (!matches(s, change.runId, span)) return false;
              if (s.view === "index" && s.rootsOnly)
                return change.kind === "span" && change.span.parentSpanId === null;
              if (s.view === "index" && s.spansOnly) return change.kind === "span";
              if (change.kind !== "event" || !isPayload(change.event) || allowsPayloads(s))
                return true;
              // A matching full view still wins, regardless of scope order.
              omitted = change.event.spanId;
              return false;
            });
            if (!requested && !omitted) continue;
            if (run === undefined) run = placedRun(change.runId);
            if (!run || !entry.viewer.sees(run)) continue;
            let payload: Payload;
            if (!requested) {
              payload = hint ??= shrinkAndSerialize({
                type: "activity_delta",
                runId: change.runId,
                seq: change.seq,
                payloadSpanId: omitted,
              });
            } else if (change.kind === "lifecycle") {
              const lifecycle = projectLifecycle(change.lifecycle, scopes);
              payload =
                lifecycle === change.lifecycle
                  ? (complete ??= shrinkAndSerialize(deltaFrame(change)))
                  : (summary ??= shrinkAndSerialize({ ...deltaFrame(change), lifecycle }));
            } else {
              payload = complete ??= shrinkAndSerialize(deltaFrame(change));
            }
            try {
              sendSerialized(entry.ws, payload);
            } catch {
              log?.emit({ severityText: "WARN", body: "activity delivery failed" });
            }
          }
        }
        if (changes.length < 200) break;
      }
    } catch (err) {
      log?.emit({
        severityText: "WARN",
        body: "activity pump failed",
        attributes: { error: err instanceof Error ? err.message : String(err) },
      });
    } finally {
      pumping = false;
    }
  }

  function sendSnapshot(
    ws: WSContext,
    sub: Subscription,
    scopes: Subscription[],
    compute: boolean,
    viewer: ActivityViewer,
  ): void {
    let spans: SpanRow[] = [];
    let events: SpanEventRow[] = [];
    const highWater: Record<string, number> = Object.create(null);
    const placed = { runPrincipal: principalOf };
    const sees = (runId: string) =>
      sub.view === "run"
        ? answeredTo(viewer, placed, runId, skipped, log)
        : listedTo(viewer, placed, runId, skipped);
    // A run this reader does not see is a run nobody recorded (#5933).
    const shown = (runId: string) => (compute || !isComputeRun(runId)) && sees(runId);
    // A run whose rows are damaged is named with floor 0 and no rows. Left out
    // of the floors, a client would drop it as finished. At 0 one that holds
    // the run keeps what it has, and every later delta still applies.
    const unread = (runId: string) => {
      if (shown(runId)) highWater[runId] = 0;
    };
    const readRun = (...read: Parameters<typeof store.snapshotRun>) => {
      try {
        return store.snapshotRun(...read);
      } catch (error) {
        leaveOut(error, skipped, { "run.id": read[0] });
        unread(read[0]);
        return null;
      }
    };

    if (sub.view === "run" && sub.runId) {
      // Chosen by view first: a run this reader does not see is answered as
      // an unknown id, never with another view's rows or floors.
      const snap = shown(sub.runId) ? store.snapshotRun(sub.runId) : null;
      if (snap) {
        spans = snap.spans;
        events = snap.events;
        highWater[snap.runId] = snap.highWaterSeq;
        // No pump-cursor rewind: the pump cursor can only LAG the snapshot
        // read (it never runs ahead of the DB), so unpumped changes are
        // already inside this snapshot's high-water and the client's
        // seq-discard rule absorbs them when the pump catches up.
      }
    } else if (sub.view === "session" && sub.sessionId) {
      const roots = store.openRootSpans(({ runId, sessionId }) => {
        // An unreadable session may be this one.
        if (sessionId === undefined || sessionId === sub.sessionId) unread(runId);
      });
      for (const root of roots) {
        if (root.sessionId !== sub.sessionId || !shown(root.runId)) continue;
        const snap = readRun(root.runId);
        if (!snap) continue;
        spans = spans.concat(snap.spans);
        // The socket shares a per-run floor. Supply pending payloads here
        // whenever an overlapping scope needs them, before advancing it.
        const payloads = scopes.some((s) => matches(s, root.runId, root) && allowsPayloads(s));
        events = events.concat(
          payloads ? snap.events : snap.events.filter((event) => !isPayload(event)),
        );
        highWater[snap.runId] = snap.highWaterSeq;
      }
    } else {
      // Candidate discovery has no authority over a later row or floor.
      const seen = new Set<string>();
      const steps = sub.spansOnly && !sub.rootsOnly;
      for (const root of store.openRootSpans(({ runId }) => unread(runId))) {
        if (!shown(root.runId) || seen.has(root.runId)) continue;
        seen.add(root.runId);
        const snap = readRun(root.runId, !steps, false);
        // The root could have closed since the candidate read. Only an
        // open root in this snapshot can bring its children or floor.
        // A root-only read without any row still names its floor (#4341).
        if (!snap || (steps && snap.spans.length === 0)) continue;
        if (
          snap.spans.length > 0 &&
          !snap.spans.some((span) => span.parentSpanId === null && span.outcome === null)
        )
          continue;
        for (const span of snap.spans)
          if (steps || (span.parentSpanId === null && span.outcome === null)) spans.push(span);
        highWater[snap.runId] = snap.highWaterSeq;
      }
      // Snapshot roots can cover changes already passed by the shared pump.
      // Only its pending tail needs a lower floor, so cached live deltas do
      // not make a reconnect reject the current root. Read after the roots
      // to include writes that raced with their consistent snapshots. Skip
      // entirely when there are no open roots in the snapshot (#4377).
      const openRunIds = Object.keys(highWater);
      if (openRunIds.length > 0) {
        const through = store.latestChangeCursor();
        if (cursor < through) {
          if (store.pendingChangeFloors) {
            const floors = store.pendingChangeFloors(cursor, through, openRunIds, (runId) => {
              // Damaged since its rows were read: none of them can be sent
              // under a floor nobody can tell.
              highWater[runId] = 0;
              spans = spans.filter((span) => span.runId !== runId);
            });
            for (const [runId, seq] of Object.entries(floors)) {
              if (Object.hasOwn(highWater, runId))
                highWater[runId] = Math.min(highWater[runId]!, seq - 1);
            }
          } else {
            let after = cursor;
            const pending = new Map<string, number>();
            while (after < through) {
              const changes = store.changesSince(after, 200);
              if (!changes.length) break;
              for (const change of changes) {
                after = change.changeId;
                if (change.changeId <= through)
                  pending.set(
                    change.runId,
                    Math.min(pending.get(change.runId) ?? Infinity, change.seq),
                  );
              }
              if (changes.length < 200) break;
            }
            for (const [runId, seq] of pending) {
              if (Object.hasOwn(highWater, runId))
                highWater[runId] = Math.min(highWater[runId]!, seq - 1);
            }
          }
        }
      }
    }
    for (const span of spans) noteSpan(span);

    // Keep every lifecycle and floor in the scope in one database view. A
    // run view's lifecycle is its turn's; a list takes only the lifecycles of
    // the principals this reader sees, before its limit (#5933), and every
    // lifecycle read is checked again, as one a store did not filter.
    const runLifecycle = sub.view === "run" && sub.runId !== undefined;
    const visible = runLifecycle ? undefined : visiblePrincipals(viewer, store, "lifecycles");
    // As with a run: named at floor 0 without its record, to who may see it.
    const unreadLifecycle = (id: string) => {
      if (sees(id)) highWater[id] = 0;
    };
    const scoped =
      runLifecycle && !sees(`lifecycle:${sub.runId}`)
        ? { lifecycles: [], highWaterSeq: {} as Record<string, number> }
        : runLifecycle
          ? store.snapshotLifecycles?.({ turnId: sub.runId })
          : store.snapshotLifecycles?.(
              sub.view === "session" ? { sessionId: sub.sessionId, visible } : { visible },
              unreadLifecycle,
            );
    const lifecycles = scoped
      ? []
      : runLifecycle
        ? [store.lifecycle(sub.runId!)].filter((x): x is NonNullable<typeof x> => x !== null)
        : store.lifecycles(sub.view === "session" ? sub.sessionId : undefined, undefined, visible);
    const visibleRecords = scoped
      ? scoped.lifecycles.filter((record) => sees(record.lifecycleId))
      : lifecycles
          .filter((record) => sees(record.lifecycleId))
          .flatMap((record) => {
            try {
              const snapshot = store.lifecycleSnapshot?.(record.turnId);
              // Legacy reads share no atomic pair: sequence first, then row. A
              // concurrent write can make the row newer, never make its floor newer.
              const seq = snapshot?.highWaterSeq ?? store.runHighWaterSeq(record.lifecycleId);
              const lifecycle = snapshot?.lifecycle ?? store.lifecycle(record.turnId);
              if (!lifecycle) return [];
              highWater[lifecycle.lifecycleId] = seq;
              return [lifecycle];
            } catch (error) {
              if (runLifecycle) throw error;
              leaveOut(error, skipped, { "run.id": record.lifecycleId });
              unreadLifecycle(record.lifecycleId);
              return [];
            }
          });
    const consistent = visibleRecords.map((record) => projectLifecycle(record, scopes));
    if (scoped)
      for (const record of consistent)
        highWater[record.lifecycleId] = scoped.highWaterSeq[record.lifecycleId]!;
    const base: Omit<ServerActivitySnapshot, "spans" | "events"> = {
      type: "activity_snapshot",
      view: sub.view,
      ...(sub.sessionId ? { sessionId: sub.sessionId } : {}),
      ...(sub.runId ? { runId: sub.runId } : {}),
      highWaterSeq: highWater,
    };

    // Chunk: first span/event batch in the base frame, then append frames
    // for the rest (the client's applySnapshot merges append frames).
    const wireSpans = spans.map(toWireSpan);
    const frames: ServerActivitySnapshot[] = [];
    if (jsonBytes(highWater) > REPEATED_HIGH_WATER_BYTES)
      frames.push(
        ...spreadSnapshotFrames({
          ...base,
          lifecycles: consistent,
          spans: wireSpans,
          events: events.map(toWireEvent),
        }),
      );
    else {
      frames.push({
        // Only the first frame carries the lifecycles; each continuation keeps their floors (#6684).
        lifecycles: consistent,
        ...base,
        spans: wireSpans.slice(0, SNAPSHOT_SPAN_CHUNK),
        events: events.slice(0, SNAPSHOT_EVENT_CHUNK).map(toWireEvent),
      });
      for (let i = SNAPSHOT_SPAN_CHUNK; i < wireSpans.length; i += SNAPSHOT_SPAN_CHUNK) {
        frames.push({
          ...base,
          spans: wireSpans.slice(i, i + SNAPSHOT_SPAN_CHUNK),
          events: [],
          append: true,
        });
      }
      for (let i = SNAPSHOT_EVENT_CHUNK; i < events.length; i += SNAPSHOT_EVENT_CHUNK) {
        frames.push({
          ...base,
          spans: [],
          events: events.slice(i, i + SNAPSHOT_EVENT_CHUNK).map(toWireEvent),
          append: true,
        });
      }
    }
    const sent = frames.map((frame) => shrinkForReplication(frame));
    if (sent.every((frame, index) => frame === frames[index])) {
      for (const frame of sent) sendTo(ws, frame);
      return;
    }
    // Retain main's display shrinking for spans/events. Lifecycle repair is
    // private to this subscriber; the shared pump cursor never moves here.
    const intact = new Set(
      sent.flatMap((frame) => frame.lifecycles ?? []).map((record) => JSON.stringify(record)),
    );
    const repairs = consistent
      .filter((record) => !intact.has(JSON.stringify(record)))
      .map((lifecycle) => ({ lifecycle, seq: highWater[lifecycle.lifecycleId]! }));
    const lowered = new Map(
      repairs.map(({ lifecycle, seq }) => [lifecycle.lifecycleId, Math.max(0, seq - 1)]),
    );
    for (const [index, frame] of sent.entries()) {
      const highWaterSeq: Record<string, number> = Object.create(null);
      for (const [runId, seq] of Object.entries(frames[index]!.highWaterSeq))
        highWaterSeq[runId] = lowered.get(runId) ?? seq;
      sendTo(ws, { ...frame, highWaterSeq });
    }
    for (const { lifecycle, seq } of repairs)
      sendTo(ws, { type: "activity_delta", runId: lifecycle.lifecycleId, seq, lifecycle });
  }

  return {
    handleSubscribe(ws, msg, principalId, compute = false, viewer = ownRunsOnly(principalId)) {
      // A scoped view without its scope id can never match anything and
      // would only leak an all-runs snapshot shape — ignore it up front.
      if ((msg.view === "session" && !msg.sessionId) || (msg.view === "run" && !msg.runId)) {
        return;
      }
      const sub: Subscription =
        msg.view === "session"
          ? {
              view: msg.view,
              sessionId: msg.sessionId,
              includePayloads: msg.includePayloads,
              includeLifecycleSubPhases: msg.includeLifecycleSubPhases,
            }
          : msg.view === "index"
            ? { view: msg.view, rootsOnly: msg.rootsOnly, spansOnly: msg.spansOnly }
            : { view: msg.view, runId: msg.runId };
      const identity = ws.raw ?? ws;
      const existing = subscriptions.get(identity);
      const list = existing?.subscriptions.filter((s) => subKey(s) !== subKey(sub)) ?? [];
      list.push(sub);
      subscriptions.set(identity, { ws, principalId, viewer, subscriptions: list, compute });
      ensurePolling();
      try {
        sendSnapshot(ws, sub, list, compute, viewer);
      } catch (err) {
        log?.emit({
          severityText: "WARN",
          body: "activity snapshot failed",
          attributes: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    },

    handleUnsubscribe(ws, msg) {
      const identity = ws.raw ?? ws;
      const entry = subscriptions.get(identity);
      if (!entry) return;
      const key = subKey({
        view: msg.view,
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        ...(msg.runId ? { runId: msg.runId } : {}),
      });
      const remaining = entry.subscriptions.filter((s) => subKey(s) !== key);
      if (remaining.length > 0) {
        subscriptions.set(identity, { ...entry, ws, subscriptions: remaining });
      } else subscriptions.delete(identity);
      stopPollingIfIdle();
    },

    dropConnection(ws) {
      subscriptions.delete(ws.raw ?? ws);
      stopPollingIfIdle();
    },

    dropFor(principalId) {
      for (const [identity, entry] of subscriptions) {
        if (entry.principalId === principalId) subscriptions.delete(identity);
      }
      stopPollingIfIdle();
    },

    pump,

    watched() {
      const scopes = { index: false, runs: [] as string[], sessions: [] as string[] };
      for (const entry of subscriptions.values())
        for (const s of entry.subscriptions) {
          if (s.view === "index") scopes.index = true;
          else if (s.view === "run" && s.runId) scopes.runs.push(s.runId);
          else if (s.view === "session" && s.sessionId) scopes.sessions.push(s.sessionId);
        }
      return scopes;
    },

    isWatched(scope) {
      for (const entry of subscriptions.values()) {
        for (const s of entry.subscriptions) {
          if (s.view === "index") return true;
          if (scope.runId && s.view === "run" && s.runId === scope.runId) return true;
          if (scope.sessionId && s.view === "session" && s.sessionId === scope.sessionId)
            return true;
        }
      }
      return false;
    },

    subscriptionCount() {
      let n = 0;
      for (const entry of subscriptions.values()) n += entry.subscriptions.length;
      return n;
    },

    memoizedRuns() {
      return runSessions.size;
    },

    close() {
      if (pollHandle) clearInterval(pollHandle);
      pollHandle = null;
      subscriptions.clear();
      runSessions.clear();
      endedRuns.clear();
      runPrincipals.clear();
    },
  };
}

function hasUsage(span: SpanRow): boolean {
  const u = span.usage;
  return (
    u.inputTokens !== undefined ||
    u.outputTokens !== undefined ||
    u.cacheReadTokens !== undefined ||
    u.cacheCreationTokens !== undefined ||
    u.costUsd !== undefined ||
    u.model !== undefined
  );
}
