/** One host-owned causal view. Its revision is not a history/review cursor. */
import {
  retainSettledAdmission,
  SAFETY_ADMISSION_REFUSALS,
  safetyAdmissionRefusalCause,
} from "@schlessera/brain-ui-sdk/internal";
import { type AdmissionSafety } from "@schlessera/brain-ui-sdk/server";
import type { Database } from "bun:sqlite";
import { inReadOnlySnapshot, readSnapshot } from "../db/write-worker.js";
import { governanceWriteDb, type GovernanceWrites } from "./event-writes.js";
import { readCausalRoot } from "./effective-safety.js";
import { safetyQueue, safetyReadVersion } from "./safety-queue.js";
import {
  hasUnresolvedSafetyOccurrence,
  readCausalAdmissionState,
  safetyScopeTurns,
} from "./safety-store.js";

export function createCausalAdmissionSafety(
  db: Database,
  root: AdmissionSafety,
  options: {
    turnId: string;
    sessionId: () => string | null;
    writes: Pick<GovernanceWrites, "safety">;
    own: () => { ids: readonly string[]; valid: boolean };
  },
): AdmissionSafety {
  let observed: string | undefined,
    revision = 0n,
    localGeneration = 0n;
  const localIds = new WeakMap<object, string>();
  const settledByBaseline = new Map<string, { revision: string; ids: Set<string> }>();
  const baselines = new Map<
    string,
    { sequence: string; coverage: string; turns: string; externalRevision: string | null }
  >();
  const sequenceWithout = (turns: readonly string[], ids: readonly string[]) =>
    (
      db
        .query(`WITH scope AS (SELECT id,start_revision,end_revision FROM safety_collections WHERE turn_id IN (SELECT value FROM json_each(?))), evidence(sequence) AS (
 SELECT r.sequence FROM safety_records r JOIN scope c ON c.id=r.collection_id WHERE NOT(r.kind='occurrence' AND r.id IN (SELECT value FROM json_each(?)))
 UNION ALL SELECT d.sequence FROM safety_decisions d JOIN safety_records r ON r.id=d.occurrence_id JOIN scope c ON c.id=r.collection_id
 UNION ALL SELECT b.sequence FROM safety_bindings b JOIN scope c ON c.id=b.binding_id
 UNION ALL SELECT start_revision FROM scope UNION ALL SELECT end_revision FROM scope WHERE end_revision IS NOT NULL
 ) SELECT sequence FROM evidence ORDER BY length(sequence) DESC,sequence DESC LIMIT 1`)
        .get(JSON.stringify(turns), JSON.stringify(ids)) as { sequence: string } | null
    )?.sequence ?? "0";
  const canConsolidate = () => governanceWriteDb(options.writes, ["safety"]) === db;
  let cached:
    | {
        key: string;
        value: ReturnType<AdmissionSafety["read"]>;
        pendingRefs: readonly object[];
        lostCount: number;
        failed: boolean;
      }
    | undefined;
  const sameQueueState = (
    entry: NonNullable<typeof cached>,
    queue: ReturnType<typeof safetyQueue>,
  ) =>
    entry.failed === queue.failed &&
    entry.lostCount === queue.lostTurns.size &&
    entry.pendingRefs.length === queue.pending.size &&
    entry.pendingRefs.every((item) => queue.pending.has(item as never));
  const cacheKeyFor = (
    session: string | null,
    own: { ids: readonly string[]; valid: boolean },
    state: ReturnType<AdmissionSafety["read"]>,
    externalRevision: string | null,
  ) =>
    JSON.stringify([
      safetyReadVersion(db),
      session,
      own.valid,
      own.ids,
      externalRevision,
      state.evidenceRevision,
      state.trustRevision,
      state.authorityEpoch,
      state.scope,
      state.policyHash,
      state.recordingAvailable,
      state.authorityCurrent,
      state.restricted,
    ]);
  const read = (cacheAllowed: boolean) => {
    const session = options.sessionId(),
      own = options.own(),
      { state, externalRevision } = readCausalRoot(root, own.valid ? own.ids : []);
    const consolidate = canConsolidate();
    const key =
      cacheAllowed && consolidate && externalRevision === null
        ? cacheKeyFor(session, own, state, externalRevision)
        : undefined;
    const queue = safetyQueue(db);
    if (key !== undefined && cached?.key === key && sameQueueState(cached, queue))
      return cached.value;
    let turns: string[];
    let sequence: string;
    let projection: ReturnType<GovernanceWrites["safety"]>;
    let pendingAll: { id: string }[];
    let independentUnresolved: boolean;
    if (consolidate) {
      const bundled = readCausalAdmissionState(db, options.turnId, session, own.valid, own.ids);
      turns = bundled.turns;
      sequence = bundled.sequence;
      projection = bundled.projection;
      pendingAll = bundled.pendingAll;
      independentUnresolved = bundled.independentUnresolved;
    } else {
      turns = [...safetyScopeTurns(db, options.turnId, session)].sort();
      // Exclude only these immutable input occurrence rows. Decisions, exposure
      // transitions and every binding/collection append remain independent.
      sequence = sequenceWithout(turns, own.valid ? own.ids : []);
      projection = options.writes.safety(options.turnId, session);
      pendingAll = db
        .query(
          "SELECT p.id FROM safety_pending p JOIN safety_collections c ON c.id=p.collection_id WHERE c.turn_id IN (SELECT value FROM json_each(?)) ORDER BY p.id",
        )
        .all(JSON.stringify(turns)) as { id: string }[];
      independentUnresolved = hasUnresolvedSafetyOccurrence(db, turns, own.valid ? own.ids : []);
    }
    // Unresolved totals/first occurrence/restriction can change solely because
    // of this call's own input. The immutable filtered sequence fences all
    // independent evidence instead. Coverage and pending/loss overlays remain.
    const queuePending = safetyQueue(db).pending;
    const scopedLocal = queuePending.size
      ? [...queuePending].filter(
          (item) =>
            (item.turnId !== null && turns.includes(item.turnId)) ||
            (session !== null && item.sessionId === session),
        )
      : [];
    const ownLocal = scopedLocal.filter(
      (item) => own.valid && item.occurrenceId !== null && own.ids.includes(item.occurrenceId),
    );
    const ownReservations = new Set(ownLocal.flatMap((item) => [item.id]));
    const pending = pendingAll.filter((item) => !ownReservations.has(item.id));
    const independentLocal = scopedLocal.filter((item) => !ownLocal.includes(item));
    const pendingCount = Math.max(
      pending.length,
      independentLocal.length,
      projection.pendingCount - Math.max(ownLocal.length, pendingAll.length - pending.length),
    );
    const localPending = independentLocal
      .map((item) => {
        let id = localIds.get(item);
        if (id === undefined) {
          if (++localGeneration > 18446744073709551615n)
            throw new Error("Causal pending generation exhausted");
          id = localGeneration.toString();
          localIds.set(item, id);
        }
        return id;
      })
      .sort();
    const reasons = projection.reasons.filter((reason) =>
      reason === "unresolved"
        ? independentUnresolved
        : reason !== "recording_pending" || pendingCount > 0,
    );
    // Only the concrete host reader can subtract own-input restriction. A
    // foreign root remains an independent, restrictive authority source.
    const restricted =
      !own.valid ||
      independentUnresolved ||
      pendingCount > 0 ||
      reasons.length > 0 ||
      (externalRevision !== null && state.restricted);
    const marker = JSON.stringify([
      sequence,
      externalRevision,
      restricted,
      turns,
      projection.session,
      projection.coverage,
      pendingCount,
      pending,
      localPending,
      state.trustRevision,
      state.authorityEpoch,
      state.scope,
      state.policyHash,
      state.recordingAvailable,
      state.authorityCurrent,
      reasons,
      own.valid,
    ]);
    if (observed !== undefined && observed !== marker) {
      if (++revision > 18446744073709551615n)
        throw new Error("Causal admission revision exhausted");
    }
    observed = marker;
    if (baselines.size >= 64 && !baselines.has(revision.toString())) {
      const oldest = baselines.keys().next().value!;
      baselines.delete(oldest);
      settledByBaseline.delete(oldest);
    }
    baselines.set(revision.toString(), {
      sequence,
      coverage: JSON.stringify(projection.coverage),
      turns: JSON.stringify(turns),
      externalRevision,
    });
    const value = {
      ...state,
      restricted,
      evidenceRevision: revision.toString(),
      recordingAvailable: state.recordingAvailable && own.valid,
      // Names this call's own state as the cause only when it is the sole
      // recording block, so a recorder's own loss keeps its cause (#5711).
      callAdmissionValid: own.valid || !state.recordingAvailable,
    };
    if (key !== undefined)
      cached = {
        key,
        value,
        pendingRefs: queue.pending.size ? [...queue.pending] : [],
        lostCount: queue.lostTurns.size,
        failed: queue.failed,
      };
    return value;
  };
  const view: AdmissionSafety = {
    read: () => {
      const cacheAllowed = !db.inTransaction || inReadOnlySnapshot(db);
      if (cacheAllowed && canConsolidate() && cached) {
        const session = options.sessionId(),
          own = options.own(),
          { state, externalRevision } = readCausalRoot(root, own.valid ? own.ids : []);
        if (
          externalRevision === null &&
          cached.key === cacheKeyFor(session, own, state, externalRevision) &&
          sameQueueState(cached, safetyQueue(db))
        )
          return cached.value;
      }
      return readSnapshot(db, () => read(cacheAllowed));
    },
    *pendingRecording(before, signal) {
      const baseline = before && baselines.get(before.evidenceRevision),
        settled = new Set<string>();
      const ownPending = () => {
        const own = options.own();
        return [...safetyQueue(db).pending]
          .filter(
            (item) =>
              own.valid && item.occurrenceId !== null && own.ids.includes(item.occurrenceId),
          )
          .map((item) => item.id);
      };
      // A wait that fails refuses the waiting call with the fixed text, never the
      // host's own error (#5711); which calls are refused is unchanged.
      const unavailable = () => new Error(SAFETY_ADMISSION_REFUSALS.recording_unavailable);
      const sample = () => {
        const session = options.sessionId(),
          turns = safetyScopeTurns(db, options.turnId, session),
          own = options.own();
        for (const item of safetyQueue(db).pending) {
          if (
            item.occurrenceId &&
            item.source !== null &&
            ((item.turnId !== null && turns.has(item.turnId)) ||
              (session !== null && item.sessionId === session)) &&
            (!own.valid || !own.ids.includes(item.occurrenceId))
          )
            settled.add(item.occurrenceId);
        }
      };
      // A notification's sample that fails only leaves its occurrences out of the
      // settlement, which then retains nothing; it never refuses the call itself.
      const notified = () => {
        try {
          sample();
        } catch {
          /* The wait goes on; the final read decides. */
        }
      };
      const listeners = safetyQueue(db).listeners;
      let subscribed = false;
      try {
        // `for…of` closes the root's iterator on every exit, so its own cleanup runs.
        for (const pending of root.pendingRecording?.(before, signal, ownPending) ?? []) {
          if (!subscribed) {
            listeners.add(notified);
            subscribed = true;
          }
          sample();
          yield Promise.resolve(pending).then(undefined, () => {
            throw unavailable();
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : undefined;
        throw safetyAdmissionRefusalCause(message) !== null ? new Error(message) : unavailable();
      } finally {
        if (subscribed) listeners.delete(notified);
      }
      if (
        !signal?.aborted &&
        before &&
        baseline &&
        baseline.externalRevision === null &&
        settled.size
      ) {
        // A view that cannot be read while settling refuses the waiting call, as
        // it always did, but with the fixed text rather than the host's error
        // (#5711). Settling nothing and carrying on would let a one-off failure
        // admit a call the evidence change should have refused.
        try {
          readSnapshot(db, () => {
            const own = options.own(),
              turns = [...safetyScopeTurns(db, options.turnId, options.sessionId())].sort(),
              after = view.read();
            const allSettled = new Set([
              ...(settledByBaseline.get(before.evidenceRevision)?.ids ?? []),
              ...settled,
            ]);
            const committed = [...allSettled].every(
              (id) =>
                !!db.query("SELECT 1 FROM safety_records WHERE id=? AND kind='occurrence'").get(id),
            );
            const projection = options.writes.safety(options.turnId, options.sessionId());
            if (
              own.valid &&
              committed &&
              after.recordingAvailable &&
              JSON.stringify(turns) === baseline.turns &&
              JSON.stringify(projection.coverage) === baseline.coverage &&
              sequenceWithout(turns, [...own.ids, ...allSettled]) === baseline.sequence
            ) {
              retainSettledAdmission(view, before, after);
              for (const entry of settledByBaseline.values()) {
                if (entry.revision === before.evidenceRevision) {
                  for (const id of allSettled) entry.ids.add(id);
                  entry.revision = after.evidenceRevision;
                }
              }
              settledByBaseline.set(before.evidenceRevision, {
                revision: after.evidenceRevision,
                ids: allSettled,
              });
            }
          });
        } catch {
          throw new Error(SAFETY_ADMISSION_REFUSALS.recording_unavailable);
        }
      }
    },
    subscribe: (changed) => root.subscribe(changed),
  };
  return view;
}
