import { emitTurnError } from "../bridge.js";
import { requireUnchangedPhotoSets } from "../drafts.js";
import { refuseUnlinkedHandoff } from "../handoff-links.js";
import { hostStopOf } from "../host-stop.js";
import type { QueuedFollowUp } from "../turns.js";
import { recordPendingCancellations } from "./cancellations.js";
import {
  admitGovernedTurn,
  admitWorkerHost,
  announceTurnStart,
  armTurnTimeout,
  confirmAdmission,
  createRunRecorder,
} from "./admission.js";
import { openTurnBridge, prepareRelayedEgress, turnRequest } from "./backend-entry.js";
import { outputSpeedBilling, resolveRunBilling } from "./billing.js";
import { budgetAttribution, budgetEvent, createTurnBudget, settleBudgetWrites } from "./budget.js";
import {
  AdmissionRevoked,
  classifyCompletedTurn,
  classifyFailedTurn,
  UNCLASSIFIED_OUTCOME,
  type TurnOutcome,
} from "./outcome.js";
import { EARLIER_NOTES_KEPT, stoppedTurnNote } from "../stop-note.js";
import { teardownTurn } from "./teardown.js";
import { announcePhase } from "./turn-phase.js";
import { releaseRevokedRequest } from "./turn-state.js";
import type { SessionSlot, TurnLifecycle, TurnRun } from "./types.js";

/**
 * How one request of a slot ended: it `ran` (whatever its outcome), its
 * principal was `revoked` before it reached admission, or the host check
 * `denied` it and the slot stops. The slot acts on each in the same
 * synchronous run as its next dequeue or its close.
 */
type SlotTurnResult =
  | {
      readonly kind: "ran";
      readonly outcome: TurnOutcome;
      readonly clientReceiptEligible?: boolean;
    }
  | { readonly kind: "revoked" }
  | { readonly kind: "denied"; readonly error: unknown };

/** Run the request the slot is bound to as one turn, from host admission to teardown. */
export async function runSlotTurn(
  slot: SessionSlot,
  current: QueuedFollowUp,
  lifecycle: TurnLifecycle | undefined,
): Promise<SlotTurnResult> {
  const { host, turn, backend } = slot;
  const work = current.work;
  // The turn's own controller exists before the host check is awaited, so
  // a cancel accepted while the probe runs (#2416) aborts this turn's
  // admission, as one accepted during billing does.
  const abortController = new AbortController();
  turn.abortController = abortController;
  const workerHost = await admitWorkerHost(host, backend, work, turn.outputSpeed, {
    turnId: turn.turnId,
    signal: abortController.signal,
  });
  if (workerHost.kind === "denied") return { kind: "denied", error: workerHost.error };
  let run: TurnRun;
  try {
    // A handoff destination whose link, and what it inherited with it, no write has recorded yet: the write is retried,
    // and the turn refused while it still fails (#5612 item 16). The wait is bounded and ends with the turn (part A2's
    // review F4). Every other chat passes.
    const unlinked = await refuseUnlinkedHandoff(host, turn.sessionId, abortController.signal);
    if (unlinked) {
      workerHost.handoff?.invalidate();
      return { kind: "denied", error: unlinked };
    }
    const timeoutHandle = armTurnTimeout(host, turn, abortController);
    const resolvedProvider = turn.turnId === slot.firstTurnId ? slot.resolvedProvider : undefined;
    slot.resolvedProvider = undefined;
    let failurePromise: ReturnType<typeof host.failureReplay.begin> | undefined;
    let billingFailed = false;
    const startFailure = () => {
      if (!failurePromise) {
        failurePromise = host.failureReplay.begin(
          backend,
          slot.resumeId,
          turn.turnId,
          abortController.signal,
          work?.posture === "voice" ? "voice" : "interactive",
        );
        // Attach a rejection handler immediately so a billing failure never leaves an unhandled rejection.
        failurePromise.catch(() => {});
      }
      return failurePromise;
    };
    let resolvedBilling: Awaited<ReturnType<typeof resolveRunBilling>>;
    try {
      // Schedule failureReplay.begin on the next microtask so resolveRunBilling
      // enters its provider lookup synchronously first while both async I/O
      // operations still overlap in parallel.
      queueMicrotask(() => {
        if (!billingFailed) startFailure();
      });
      resolvedBilling = await resolveRunBilling(
        host.registry,
        backend.id,
        slot.profileId,
        resolvedProvider,
      );
    } catch (billingError) {
      billingFailed = true;
      if (failurePromise) {
        const settled = await Promise.allSettled([failurePromise]);
        if (settled[0].status === "fulfilled") {
          await settled[0].value.finish(undefined).catch(() => {});
        }
      }
      clearTimeout(timeoutHandle);
      throw billingError;
    }
    let failureRecording: Awaited<ReturnType<typeof host.failureReplay.begin>>;
    try {
      failureRecording = await startFailure();
    } catch (failureError) {
      clearTimeout(timeoutHandle);
      throw failureError;
    }
    const billing = outputSpeedBilling(resolvedBilling, turn.outputSpeed);
    // The one profile this turn runs (#5550): a dropped pin resolves to the backend's own first profile,
    // which the backend is then told by name, so the run and its billing agree. Its Google training
    // recipient is named from what the turn's relay reports instead (`trainingRecipient`, backend-entry.ts).
    const profileId = resolvedBilling?.profileId ?? slot.profileId;
    // Revocation can land while routing or billing is in flight. This is the
    // final await boundary before startTurn, so an invalid principal never
    // reaches the backend while an already-running turn remains untouched.
    // Expiry is authoritative, not advisory: the sweep that turns an expired
    // principal into a revocation runs on a timer, and a follow-up dequeued
    // inside that window would otherwise start — reviewer measured one
    // starting 12ms past expiry — and then survive, because a started turn is
    // deliberately never aborted. Enforce it at the same boundary that
    // enforces revocation, so the timer only has to close the socket.
    host.expireAuthorizationContexts();
    if (!turn.authorization.valid) {
      workerHost.handoff?.invalidate();
      lifecycle?.stopAdmission();
      host.budgets?.end(turn.turnId);
      releaseRevokedRequest(turn);
      const failureEnd = lifecycle?.timer("closing", {}, { lateEnd: true })("failure_recording");
      await failureRecording.finish(undefined, () => failureEnd?.());
      clearTimeout(timeoutHandle);
      // A cancellation accepted while billing was in flight is already a
      // decision someone made; losing it because the turn's own principal
      // was revoked a moment later would erase the actor, not the turn. Drain
      // the buffer before leaving.
      recordPendingCancellations(host, turn, billing, lifecycle);
      return { kind: "revoked" };
    }
    // A handoff's first turn holds its source's Google data before its own mark commits (part A2's review F1).
    const inherits =
      !slot.resumeId && turn.turnId === slot.firstTurnId
        ? slot.initial.handoffHooks?.sourceSessionId
        : undefined;
    const recorder = createRunRecorder(
      host,
      turn,
      lifecycle,
      billing,
      abortController,
      work,
      inherits ? [inherits] : undefined,
    );
    const mainModel = billing?.model ?? null;
    if (mainModel) recorder?.setMainModel(mainModel);
    turn.recorder = recorder;
    for (const principalId of turn.pendingCancellationPrincipalIds)
      recorder?.recordCancellation(principalId);
    turn.pendingCancellationPrincipalIds.length = 0;
    // A follow-up the backend refused had its source recorded when it was
    // first handed over (#1063).
    turn.retryRequest = {
      type: "chat_message",
      text: current.text,
      attachments: current.attachments,
      ...(current.files?.length
        ? { files: current.files.map((file) => ({ kind: "file" as const, path: file.path })) }
        : {}),
      ...(current.attachmentFiles?.length
        ? {
            attachmentRefs: current.attachmentFiles.map((file) => ({
              kind: "attachment" as const,
              fileId: file.fileId,
            })),
          }
        : {}),
      ...(slot.profileId ? { providerId: slot.profileId } : {}),
      ...(current.client ? { client: current.client } : {}),
      ...(current.source ? { source: current.source } : {}),
      ...(current.thinkingLevel !== undefined ? { thinkingLevel: current.thinkingLevel } : {}),
      ...(current.requestId ? { requestId: current.requestId } : {}),
    };
    turn.retrySentAt = current.sentAt;
    turn.isManualRetry = slot.initial.isRetry === true && turn.turnId === slot.firstTurnId;
    run = {
      slot,
      host,
      turn,
      backend,
      current,
      turnId: turn.turnId,
      lifecycle,
      abortController,
      timeoutHandle,
      billing,
      failureRecording,
      recorder,
      workerIdentity: workerHost.identity,
      ...(workerHost.handoff ? { workerHostQualification: workerHost.handoff } : {}),
      origin: work?.posture === "voice" ? "voice" : "interactive",
      profileId,
      resumeId: slot.resumeId,
      startedAt: Date.now(),
      mainModel,
      stops: {},
      budgetWrites: new Set(),
      held: { referenceViews: null, referenceTurn: false, enteredBackend: false },
    };
  } catch (error) {
    workerHost.handoff?.invalidate();
    throw error;
  }
  try {
    announceTurnStart(slot, current, run.startedAt);
  } catch (error) {
    const failed = classifyFailedTurn({
      ...abortFacts(run),
      lastResult: turn.lastResult,
      stops: run.stops,
      error,
      egressFailure: undefined,
      enteredBackend: false,
      backendRejected: false,
      googleChat: run.recorder?.holdsGoogleData() ?? false,
    });
    run.recorder?.finish(failed.recorder, failed.recorderReason);
    await teardownTurn(run, failed);
    throw error;
  }
  return {
    kind: "ran",
    outcome: await executeTurn(run),
    ...(run.clientReceiptEligible ? { clientReceiptEligible: true } : {}),
  };
}

/** Who ended an aborted turn, sampled once it has stopped. */
function abortFacts({ turn, turnId, abortController }: TurnRun) {
  return {
    cancelled: turn.cancelled,
    aborted: abortController.signal.aborted,
    timedOut: turn.timedOutTurnId === turnId,
    hostStop: hostStopOf(turn, turnId),
  };
}

/** Admit, enter the backend, classify the outcome and tear the turn down. */
async function executeTurn(run: TurnRun): Promise<TurnOutcome> {
  const { host, turn, backend, lifecycle, recorder, held, stops } = run;
  let outcome: TurnOutcome = UNCLASSIFIED_OUTCOME;
  /** What the backend's `startTurn`, or building its request, failed with. */
  let rejection: { error: unknown } | undefined;
  turn.backendStarted = false;
  try {
    const admission = await admitGovernedTurn(run);
    await requireUnchangedPhotoSets(host, run.current, turn.sessionId);
    if (confirmAdmission(run) === "revoked") throw new AdmissionRevoked();
    const budget = host.budgets && held.governedHold ? createTurnBudget(run) : undefined;
    const { prompt, bridge } = await openTurnBridge(run, admission, budget);
    await prepareRelayedEgress(run, bridge, budget);
    held.enteredBackend = true;
    turn.backendStarted = true;
    // From here the model may read it: a late answer stays answered (#6497).
    run.current.lateAnswer?.delivered();
    let invoked = false;
    try {
      const request = turnRequest(run, prompt, bridge);
      lifecycle?.mark("backendInvokedAt");
      invoked = true;
      announcePhase(host, turn, "starting");
      await backend.startTurn(request);
    } catch (error) {
      rejection = { error };
      throw error;
    } finally {
      if (invoked) lifecycle?.backendExit();
    }
    turn.backendStarted = false;
    await held.settleIndex?.();
    held.indexSettled = true;
    // Every relayed attempt reports before the turn's accounting closes.
    const egressEnd =
      held.providerRelay || held.secretRelay || held.turnEgress
        ? lifecycle?.timer("closing")("egress_settle")
        : undefined;
    await Promise.all([held.providerRelay?.stop(), held.secretRelay?.stop()]);
    held.turnEgress?.stop();
    // Every egress record commits, or fails the turn, before its outcome (#2850).
    await held.turnEgress?.settled();
    held.egressSettled = true;
    try {
      if (!held.turnEgress?.recordingFailure()) egressEnd?.();
    } catch {
      /* A missing timing mark cannot fail cleanup. */
    }
    const egressFailure = held.turnEgress?.recordingFailure();
    if (egressFailure) throw egressFailure;
    // Final observation is part of this host outcome, after worker writes
    // stop and before its Activity terminal, quarantine or gate release.
    // A worktree generation retires first: no grant can follow that observation.
    if (held.worktreeGeneration) {
      await host.referenceWorktrees!.retireGeneration(held.worktreeGeneration.id);
      held.worktreeGenerationRetired = true;
    }
    const journalEnd = host.journal ? lifecycle?.timer("closing")("journal_finish") : undefined;
    await host.journal?.finish(turn.turnId, lifecycle?.timer("closing"));
    held.journalFinished = true;
    journalEnd?.();
    await settleBudgetWrites(run);
    if (stops.budget) throw stops.budget;
    if (stops.journal) throw stops.journal;
    const completed = classifyCompletedTurn({
      ...abortFacts(run),
      lastResult: turn.lastResult,
      stops,
    });
    if (completed.resultFailed) host.reportTurnFailed("BACKEND_RESULT_ERROR", turn);
    else host.reportTurnCompleted(turn, Date.now() - run.startedAt);
    outcome = completed;
    // A host stop's reason outranks the runtime's own cancelled result.
    recorder?.finish(completed.recorder, completed.recorderReason);
  } catch (err) {
    lifecycle?.mark("failureObservedAt");
    if (!held.indexSettled) {
      await held.settleIndex?.();
      held.indexSettled = true;
    }
    if (!held.egressSettled) {
      const egressEnd = held.turnEgress ? lifecycle?.timer("closing")("egress_settle") : undefined;
      await held.turnEgress?.settled();
      try {
        if (!held.turnEgress?.recordingFailure()) egressEnd?.();
      } catch {
        /* A missing timing mark cannot fail cleanup. */
      }
    }
    await settleBudgetWrites(run);
    // Read once: the log's withholding and the receipt's class read the same answer.
    const googleChat = recorder?.holdsGoogleData() ?? false;
    const failed = classifyFailedTurn({
      ...abortFacts(run),
      lastResult: turn.lastResult,
      stops,
      error: err,
      egressFailure: held.turnEgress?.recordingFailure(),
      enteredBackend: held.enteredBackend,
      backendRejected: rejection !== undefined && rejection.error === err,
      googleChat,
    });
    if (failed.admissionBlock) {
      recorder?.recordBudgetStop(failed.admissionBlock.message);
      host.activity?.governance?.(
        budgetEvent(
          "budget_block",
          failed.admissionBlock.observation,
          budgetAttribution(run),
          "admission",
        ),
      );
    }
    if (failed.budgetUnavailable)
      recorder?.recordBudgetStop((failed.terminal as Error).message, "budget_unavailable");
    turn.backendStarted = false;
    // In a chat that holds Google data, the host log keeps a failure's code, never its text (#5612 item 28), whatever
    // ended the turn and whichever reason its receipt keeps: a time limit's receipt keeps the host's reason, while the
    // rejection that unwound the turn is still the backend's (review F1).
    if (failed.delivery === "reported") emitTurnError(host, turn, failed.terminal, googleChat);
    outcome = failed;
    recorder?.finish(failed.recorder, failed.recorderReason);
  } finally {
    keepStopNote(run);
    await teardownTurn(run, outcome);
  }
  return outcome;
}

/**
 * How this turn ended, for the chat's next turn (#5690): a host stop, the owner's cancel or the host relay's refusal
 * leaves one host note, sampled with the same facts its outcome was classified from, under this turn's identity. A
 * note this turn's request carried is settled only once the model answered in this turn, so its request carried the
 * note; until then it is offered again, and the backend's owned store delivers one identity once. Any other ending
 * leaves an earlier note in place: a turn that never reached the model is not the model's previous turn. The owner's
 * Stop at a scope limit is the owner's cancel, whichever path recorded it.
 */
function keepStopNote(run: TurnRun): void {
  const { host, turn, turnId, held, stops } = run;
  try {
    const ledger = turn.stopLedger?.turnId === turnId ? turn.stopLedger : undefined;
    // A call the owner denied on its card is the owner's refusal, whether or not its result arrived before the stop.
    for (const [toolUseId, call] of ledger?.calls ?? [])
      if (!call.finished && host.coordinator.ownerDenied(turnId, toolUseId)) call.finished = true;
    const offered = held.stopNoteOffered;
    if (offered && ledger?.responded)
      host.coordinator.settleStopNote(offered.sessionId, offered.id);
    const sessionId = turn.sessionId;
    // A turn stopped before it reached the backend is not the model's previous turn: an earlier note stays.
    if (!sessionId || turn.turnId !== turnId || !held.enteredBackend) return;
    const text = stoppedTurnNote({
      ...abortFacts(run),
      stops,
      ownerCancelled: turn.ownerCancelledTurnId === turnId,
      abortReason: run.abortController.signal.aborted
        ? run.abortController.signal.reason
        : undefined,
      ledger,
    });
    if (!text) return;
    // A turn that carried a still-pending earlier note and showed no answer may or may not have delivered it: both go
    // to the next turn, each under its own identity, and the backend's owned store skips the one it delivered.
    const pending =
      offered && !ledger?.responded ? host.coordinator.peekStopNote(offered.sessionId) : undefined;
    const earlier = pending?.id === offered?.id ? pending : undefined;
    host.coordinator.setStopNote(sessionId, {
      id: turnId,
      text,
      ...(earlier
        ? {
            earlier: [...(earlier.earlier ?? []), { id: earlier.id, text: earlier.text }].slice(
              -EARLIER_NOTES_KEPT,
            ),
          }
        : {}),
    });
  } catch {
    /* A note is advice to the model: losing it never fails the turn's teardown. */
  }
}
