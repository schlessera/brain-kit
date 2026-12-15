import type {
  SafetyFuturePrepared,
  SafetyHostFuturePrepared,
  SafetyHostFutureScopeResult,
  SafetyGroupReviewBody,
  SafetyHostReviewBody,
  SafetyReviewBody,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiServices } from "../root.js";
import { safetyEvidence } from "./safety-evidence.js";
import type { SafetyState } from "../stores/safety-state.js";

export type SafetyReviewProgress = {
  stage: "pending" | "review" | "committed" | "partial" | "refused" | "unknown";
  message: string;
};
type FutureScope = "exact" | "host" | "repository";
/** Whether the host offers this one-input rule scope: an origin rule needs the
 * future-rule offer, a host scope its own, and a repository rule the repository
 * offer alone (#3615). */
function ruleOffered(
  capabilities: SafetyState["capabilities"] | undefined,
  scope: FutureScope,
): boolean {
  if (scope === "repository") return capabilities?.repositoryFutureRules === true;
  return !!capabilities?.originRules && (scope !== "host" || capabilities.hostRules === true);
}
/** Ephemeral, explicit user action only. No persistence, retry or optimistic clear. */
export function createSafetyReviewer(
  root: BrainUiServices,
  changed: (value: SafetyReviewProgress) => void,
) {
  let controller: AbortController | null = null,
    disposed = false,
    committing = false;
  const scopeReads = new Set<AbortController>();
  const cancel = () => {
    if (!controller && !prepared && !hostPrepared) return;
    controller?.abort();
    prepared = null;
    hostPrepared = null;
    if (!disposed)
      changed({
        stage: committing ? "unknown" : "refused",
        message: committing
          ? "Review cancelled; the result is unknown. Refresh evidence to check. No decision will be sent again."
          : "Review cancelled because its owner or evidence changed. No decision was sent.",
      });
  };
  const offSafety = root.stores.safety.subscribe((s, old) => {
    if (
      s.status !== "ready" ||
      s.requestId !== old.requestId ||
      (!controller && s.revision !== old.revision) ||
      JSON.stringify(s.identity) !== JSON.stringify(old.identity) ||
      !s.capabilities?.review
    )
      cancel();
  });
  const offChat = root.stores.chat.subscribe((s, old) => {
    if (s.activeSessionId !== old.activeSessionId) cancel();
  });
  const offAuth = root.authLock.state.subscribe((s) => {
    if (s.phase !== "active") cancel();
  });
  let prepared: SafetyFuturePrepared | null = null,
    preparedScope: FutureScope = "exact",
    preparedEpoch: number | null = null,
    preparedRevision: string | null = null,
    preparedTarget: {
      session: SafetyReviewBody["session"];
      occurrenceId: string;
    } | null = null;
  /** One host's prepared "Save rule" (#5985), bound to the revision it read. */
  let hostPrepared: {
    value: SafetyHostFuturePrepared;
    epoch: number;
    revision: string;
    session: SafetyReviewBody["session"];
  } | null = null;
  const discardFuture = () => {
    hostPrepared = null;
    prepared = null;
    preparedTarget = null;
    preparedEpoch = null;
    preparedRevision = null;
  };
  /**
   * Named inputs as one decision, all or nothing: one host's (#5979), or one
   * source's inputs from one turn (#6023). The request names exactly
   * `occurrenceIds`, the inputs the owner was shown, never the group's current
   * inputs, and goes only to a host whose offer takes it.
   */
  async function markManySafe(
    target: { host: string } | { group: "source_turn" },
    occurrenceIds: readonly string[],
  ): Promise<void> {
    if (disposed || controller || occurrenceIds.length === 0) return;
    discardFuture();
    const s = root.stores.safety.getState(),
      identity = s.identity,
      offer = s.capabilities?.hostReview,
      epoch = root.authLock.epoch(),
      requestId = s.requestId;
    const records = safetyEvidence(s.records);
    if (
      s.status !== "ready" ||
      !s.capabilities?.review ||
      !offer ||
      ("group" in target && !offer.groupKinds?.includes(target.group)) ||
      occurrenceIds.length > offer.maxInputs ||
      new Set(occurrenceIds).size !== occurrenceIds.length ||
      !identity ||
      !("sessionId" in identity) ||
      root.stores.chat.getState().activeSessionId !== identity.sessionId ||
      root.authLock.state.getState().phase !== "active" ||
      occurrenceIds.some((id) => {
        const evidence = records.get(id);
        return !evidence || evidence.decision || evidence.exposure !== "finalized";
      })
    )
      return;
    const common = {
      version: 1 as const,
      session: identity,
      occurrenceIds: [...occurrenceIds],
      expectedEvidenceRevision: s.revision,
      verdict: "safe" as const,
    };
    const hostBody: SafetyHostReviewBody | null =
        "host" in target ? { ...common, host: target.host } : null,
      groupBody: SafetyGroupReviewBody | null =
        "group" in target ? { ...common, group: target.group } : null;
    const prepare = (signal: AbortSignal) =>
      hostBody
        ? root.api.safetyHostPrepare(offer, hostBody, signal)
        : root.api.safetyGroupPrepare(offer, groupBody!, signal);
    const commit = (id: string, signal: AbortSignal) =>
      hostBody
        ? root.api.safetyHostCommit(offer, id, hostBody, signal)
        : root.api.safetyGroupCommit(offer, id, groupBody!, signal);
    const owned = (controller = new AbortController());
    const live = () =>
      !disposed &&
      !owned.signal.aborted &&
      root.authLock.epoch() === epoch &&
      root.authLock.state.getState().phase === "active" &&
      root.stores.chat.getState().activeSessionId === identity.sessionId &&
      root.stores.safety.getState().requestId === requestId &&
      JSON.stringify(root.stores.safety.getState().identity) === JSON.stringify(identity) &&
      root.stores.safety.getState().capabilities?.review === true;
    const matches = (value: {
      session: unknown;
      host?: string;
      group?: string;
      occurrenceIds: string[];
    }) =>
      JSON.stringify(value.session) === JSON.stringify(identity) &&
      ("host" in target
        ? value.host === target.host && value.group === undefined
        : value.group === target.group && value.host === undefined) &&
      JSON.stringify(value.occurrenceIds) === JSON.stringify(common.occurrenceIds);
    changed({ stage: "pending", message: "Recording your decision…" });
    let dispatched = false;
    try {
      const prepared = await prepare(owned.signal);
      if (!live()) return;
      if (
        !matches(prepared.receipt) ||
        prepared.receipt.stage !== "prepared" ||
        !prepared.receipt.requestId ||
        prepared.receipt.reason ||
        root.stores.safety.getState().revision !== common.expectedEvidenceRevision
      ) {
        changed({
          stage: "refused",
          message:
            "The evidence changed or these inputs cannot be reviewed. Nothing was accepted. Read the current evidence before trying again.",
        });
        controller = null;
        root.stores.safety.getState().refresh();
        return;
      }
      dispatched = true;
      committing = true;
      const result = await commit(prepared.receipt.requestId, owned.signal);
      if (!live()) return;
      if (!matches(result.receipt) || result.receipt.requestId !== prepared.receipt.requestId)
        throw new Error("Different safety receipt");
      const committed =
        result.receipt.stage === "verdict_committed" &&
        result.receipt.verdict === "committed" &&
        !result.receipt.reason;
      changed({
        stage: committed ? "committed" : "refused",
        message: committed
          ? "Decision recorded. Reading current restrictions…"
          : "The host refused this decision. Nothing was accepted. Read current evidence before trying again.",
      });
      controller = null;
      root.stores.safety.getState().refresh();
    } catch {
      if (!live()) return;
      changed({
        stage: dispatched ? "unknown" : "refused",
        message: dispatched
          ? "The host didn't confirm the accept. Refresh to see where it stands; it will not be sent again."
          : "Could not prepare this review. Nothing was accepted. Refresh evidence before trying again.",
      });
    } finally {
      if (controller === owned) controller = null;
      committing = false;
    }
  }
  return {
    cancelFuture: discardFuture,
    async prepareFuture(
      occurrenceId: string,
      recipientWhileRestricted: boolean,
      scope: FutureScope = "exact",
    ): Promise<SafetyFuturePrepared | null> {
      const s = root.stores.safety.getState(),
        identity = s.identity,
        epoch = root.authLock.epoch();
      if (
        disposed ||
        controller ||
        s.status !== "ready" ||
        !s.capabilities?.review ||
        !ruleOffered(s.capabilities, scope) ||
        (scope === "repository" && recipientWhileRestricted) ||
        !identity ||
        !("sessionId" in identity) ||
        root.stores.chat.getState().activeSessionId !== identity.sessionId ||
        root.authLock.state.getState().phase !== "active"
      )
        return null;
      prepared = null;
      const target = { session: { ...identity }, occurrenceId };
      const owned = (controller = new AbortController());
      changed({
        stage: "pending",
        message: "Preparing the exact future rule…",
      });
      try {
        const result = await root.api.safetyFuturePrepare(
          {
            version: 1,
            session: identity,
            occurrenceId,
            expectedEvidenceRevision: s.revision,
            verdict: "safe",
            // The exact address sends no scope, so older hosts' strict body still parses.
            future: {
              incomingContent: true,
              recipientWhileRestricted,
              ...(scope !== "exact" ? { scope } : {}),
            },
          },
          owned.signal,
        );
        if (disposed || owned.signal.aborted || root.authLock.epoch() !== epoch) return null;
        if (
          result.occurrenceId !== target.occurrenceId ||
          JSON.stringify(result.session) !== JSON.stringify(target.session) ||
          result.rule.requestId !== result.requestId ||
          // A repository review names the identity the host verified, nothing else does.
          (scope === "repository") !== (result.review.repositoryIdentity !== null) ||
          !ruleOffered(root.stores.safety.getState().capabilities, scope) ||
          root.stores.safety.getState().requestId !== s.requestId ||
          root.stores.safety.getState().revision !== s.revision
        ) {
          changed({
            stage: "refused",
            message: "The evidence changed. Read current evidence before reviewing again.",
          });
          return null;
        }
        prepared = result;
        preparedScope = scope;
        preparedTarget = target;
        preparedEpoch = epoch;
        preparedRevision = s.revision;
        changed({
          stage: "review",
          message: "Review the exact policy change before saving.",
        });
        return result;
      } catch {
        if (!owned.signal.aborted)
          changed({
            stage: "refused",
            message: "Could not prepare future trust. Refresh evidence before trying again.",
          });
        return null;
      } finally {
        if (controller === owned) controller = null;
      }
    },
    async commitFuture(): Promise<void> {
      const p = prepared,
        target = preparedTarget;
      if (disposed || controller || !p || !target) return;
      const s = root.stores.safety.getState();
      if (
        s.revision !== preparedRevision ||
        root.authLock.epoch() !== preparedEpoch ||
        root.authLock.state.getState().phase !== "active" ||
        s.status !== "ready" ||
        !ruleOffered(s.capabilities, preparedScope) ||
        JSON.stringify(s.identity) !== JSON.stringify(target.session) ||
        root.stores.chat.getState().activeSessionId !== target.session.sessionId
      ) {
        prepared = null;
        return;
      }
      const owned = (controller = new AbortController());
      committing = true;
      prepared = null;
      changed({
        stage: "pending",
        message: "Saving the reviewed rule, then recording this input's verdict…",
      });
      try {
        const result = await root.api.safetyFutureCommit(
          target.session.sessionId,
          {
            version: 1,
            requestId: p.requestId,
            reviewId: p.review.reviewId,
            reviewedBytesHash: p.review.reviewedBytesHash,
          },
          owned.signal,
        );
        if (disposed || owned.signal.aborted) return;
        if (
          result.requestId !== p.requestId ||
          result.occurrenceId !== target.occurrenceId ||
          JSON.stringify(result.session) !== JSON.stringify(target.session) ||
          (result.verdict &&
            (result.verdict.occurrenceId !== target.occurrenceId ||
              JSON.stringify(result.verdict.session) !== JSON.stringify(target.session)))
        )
          throw new Error("Different future review receipt");
        // Completion is a historical operation fact. Only refreshed status
        // reports current rule presence; only live evidence reports the verdict.
        changed({
          stage:
            result.stage === "verdict_committed"
              ? "committed"
              : result.stage === "partial"
                ? "partial"
                : result.stage === "unknown"
                  ? "unknown"
                  : "refused",
          message:
            result.stage === "verdict_committed"
              ? "This operation recorded a safe verdict. Reading current restrictions…"
              : result.rule.publication === "proved"
                ? "The rule was saved; this operation did not complete its verdict. Reading current restrictions…"
                : `Publication was ${
                    result.rule.publication === "unknown" ? "not confirmed" : "refused"
                  }. This operation did not record a verdict. Fresh review is required.`,
        });
        controller = null;
        s.refresh();
      } catch {
        if (!owned.signal.aborted)
          changed({
            stage: "unknown",
            message:
              "The result is unknown. Refresh evidence and Settings; this operation will not be sent again.",
          });
      } finally {
        if (controller === owned) controller = null;
        committing = false;
      }
    },
    async markSafe(occurrenceId: string): Promise<void> {
      if (disposed || controller) return;
      discardFuture();
      const s = root.stores.safety.getState(),
        identity = s.identity,
        epoch = root.authLock.epoch(),
        requestId = s.requestId;
      const evidence = safetyEvidence(s.records).get(occurrenceId);
      if (
        s.status !== "ready" ||
        !s.capabilities?.review ||
        !identity ||
        !("sessionId" in identity) ||
        root.stores.chat.getState().activeSessionId !== identity.sessionId ||
        !evidence ||
        evidence.decision ||
        evidence.exposure !== "finalized" ||
        root.authLock.state.getState().phase !== "active"
      )
        return;
      const body: SafetyReviewBody = {
        version: 1,
        session: identity,
        occurrenceId,
        expectedEvidenceRevision: s.revision,
        verdict: "safe",
      };
      const owned = (controller = new AbortController());
      const live = () =>
        !disposed &&
        !owned.signal.aborted &&
        root.authLock.epoch() === epoch &&
        root.authLock.state.getState().phase === "active" &&
        root.stores.chat.getState().activeSessionId === identity.sessionId &&
        root.stores.safety.getState().requestId === requestId &&
        JSON.stringify(root.stores.safety.getState().identity) === JSON.stringify(identity) &&
        root.stores.safety.getState().capabilities?.review === true;
      const matches = (value: { session: unknown; occurrenceId: string }) =>
        JSON.stringify(value.session) === JSON.stringify(identity) &&
        value.occurrenceId === occurrenceId;
      changed({ stage: "pending", message: "Recording your decision…" });
      let dispatched = false;
      try {
        const prepared = await root.api.safetyPrepare(body, owned.signal);
        if (!live()) return;
        if (
          !matches(prepared.receipt) ||
          prepared.receipt.stage !== "prepared" ||
          !prepared.receipt.requestId ||
          prepared.receipt.reason ||
          root.stores.safety.getState().revision !== body.expectedEvidenceRevision
        ) {
          changed({
            stage: "refused",
            message:
              "The evidence changed or this input cannot be reviewed. Read the current evidence before trying again.",
          });
          controller = null;
          root.stores.safety.getState().refresh();
          return;
        }
        dispatched = true;
        committing = true;
        const result = await root.api.safetyCommit(prepared.receipt.requestId, body, owned.signal);
        if (!live()) return;
        if (!matches(result.receipt) || result.receipt.requestId !== prepared.receipt.requestId)
          throw new Error("Different safety receipt");
        const committed =
          result.receipt.stage === "verdict_committed" &&
          result.receipt.verdict === "committed" &&
          !result.receipt.reason;
        changed({
          stage: committed ? "committed" : "refused",
          message: committed
            ? "Decision recorded. Reading current restrictions…"
            : "The host refused this decision. Read current evidence before trying again.",
        });
        // Historical receipts and even their live projection do not replace
        // newer subscription data. Obtain a complete fresh read instead.
        controller = null;
        root.stores.safety.getState().refresh();
      } catch {
        if (!live()) return;
        changed({
          stage: dispatched ? "unknown" : "refused",
          message: dispatched
            ? "The result is unknown. Refresh evidence to check; this decision will not be sent again."
            : "Could not prepare this review. Refresh evidence before trying again.",
        });
      } finally {
        if (controller === owned) controller = null;
        committing = false;
      }
    },
    /** One host's inputs as one decision (#5979). */
    markHostSafe: (host: string, occurrenceIds: readonly string[]) =>
      markManySafe({ host }, occurrenceIds),
    /** One source's inputs from one turn as one decision (#6023). */
    markGroupSafe: (occurrenceIds: readonly string[]) =>
      markManySafe({ group: "source_turn" }, occurrenceIds),
    /**
     * Prepares one host's "Save rule" (#5985): the rule from `ruleOccurrenceId`'s
     * own record at `scope`, and one decision over exactly `occurrenceIds`, or
     * the rule alone when none is named. Sent only to a host that offered it.
     */
    async prepareHostRule(
      host: string,
      ruleOccurrenceId: string,
      occurrenceIds: readonly string[],
      recipientWhileRestricted: boolean,
      scope: "exact" | "host" | "domain",
    ): Promise<SafetyHostFuturePrepared | null> {
      const s = root.stores.safety.getState(),
        identity = s.identity,
        epoch = root.authLock.epoch();
      if (
        disposed ||
        controller ||
        s.status !== "ready" ||
        !s.capabilities?.review ||
        s.capabilities.hostFutureRules !== true ||
        (scope === "host" && s.capabilities.hostRules !== true) ||
        (scope === "domain" && s.capabilities.domainRules !== true) ||
        (recipientWhileRestricted && s.capabilities.recipientRules !== true) ||
        !identity ||
        !("sessionId" in identity) ||
        root.stores.chat.getState().activeSessionId !== identity.sessionId ||
        root.authLock.state.getState().phase !== "active"
      )
        return null;
      discardFuture();
      const owned = (controller = new AbortController());
      changed({ stage: "pending", message: "Preparing the rule…" });
      try {
        const result = await root.api.safetyHostFuturePrepare(
          true,
          {
            version: 1,
            session: identity,
            host,
            ruleOccurrenceId,
            occurrenceIds: [...occurrenceIds],
            expectedEvidenceRevision: s.revision,
            verdict: "safe",
            // The exact address sends no scope, so older hosts' strict body still parses.
            future: {
              incomingContent: true,
              recipientWhileRestricted,
              ...(scope !== "exact" ? { scope } : {}),
            },
          },
          owned.signal,
        );
        if (disposed || owned.signal.aborted || root.authLock.epoch() !== epoch) return null;
        const now = root.stores.safety.getState();
        if (
          JSON.stringify(result.session) !== JSON.stringify(identity) ||
          result.host !== host ||
          JSON.stringify(result.occurrenceIds) !== JSON.stringify([...occurrenceIds]) ||
          result.rule.requestId !== result.requestId ||
          // The host and domain scopes' reviews say what they cover; the exact address's never does.
          (scope !== "exact") !== (result.review.coverage !== undefined) ||
          now.capabilities?.hostFutureRules !== true ||
          now.requestId !== s.requestId ||
          now.revision !== s.revision
        ) {
          changed({
            stage: "refused",
            message: "The evidence changed. Read current evidence before saving a rule.",
          });
          return null;
        }
        hostPrepared = { value: result, epoch, revision: s.revision, session: { ...identity } };
        changed({ stage: "review", message: "Review what this rule will do before saving." });
        return result;
      } catch {
        if (!owned.signal.aborted)
          changed({
            stage: "refused",
            message: "Could not prepare this rule. Refresh evidence before trying again.",
          });
        return null;
      } finally {
        if (controller === owned) controller = null;
      }
    },
    /** Commits the prepared "Save rule" once: the reviewed bytes, never sent again. */
    async commitHostRule(): Promise<void> {
      const p = hostPrepared;
      if (disposed || controller || !p) return;
      hostPrepared = null;
      const s = root.stores.safety.getState();
      if (
        s.revision !== p.revision ||
        root.authLock.epoch() !== p.epoch ||
        root.authLock.state.getState().phase !== "active" ||
        s.status !== "ready" ||
        s.capabilities?.hostFutureRules !== true ||
        JSON.stringify(s.identity) !== JSON.stringify(p.session) ||
        root.stores.chat.getState().activeSessionId !== p.session.sessionId
      )
        return;
      const owned = (controller = new AbortController());
      committing = true;
      changed({ stage: "pending", message: "Saving the rule…" });
      try {
        const result = await root.api.safetyHostFutureCommit(
          true,
          p.session.sessionId,
          {
            version: 1,
            requestId: p.value.requestId,
            reviewId: p.value.review.reviewId,
            reviewedBytesHash: p.value.review.reviewedBytesHash,
          },
          owned.signal,
        );
        if (disposed || owned.signal.aborted) return;
        if (
          result.requestId !== p.value.requestId ||
          result.host !== p.value.host ||
          JSON.stringify(result.session) !== JSON.stringify(p.session) ||
          JSON.stringify(result.occurrenceIds) !== JSON.stringify(p.value.occurrenceIds)
        )
          throw new Error("Different rule receipt");
        const saved = result.stage === "verdict_committed" || result.stage === "rule_saved";
        changed({
          stage: saved
            ? "committed"
            : result.stage === "partial"
              ? "partial"
              : result.stage === "refused"
                ? "refused"
                : "unknown",
          message: saved
            ? "Rule saved. Reading current restrictions…"
            : "Couldn't confirm the rule was saved. Nothing was accepted. Check again from the list.",
        });
        controller = null;
        s.refresh();
      } catch {
        if (!owned.signal.aborted)
          changed({
            stage: "unknown",
            message:
              "Couldn't confirm the rule was saved. Check again from the list; it will not be sent again.",
          });
      } finally {
        if (controller === owned) controller = null;
        committing = false;
      }
    },
    /** The domain a domain rule would save for one input, as the host reports
     * it (#5976). Null without the host's offer, or when anything changed. */
    async readDomainScope(ruleOccurrenceId: string): Promise<SafetyHostFutureScopeResult | null> {
      const s = root.stores.safety.getState(),
        identity = s.identity,
        epoch = root.authLock.epoch();
      if (
        disposed ||
        s.status !== "ready" ||
        s.capabilities?.hostFutureRules !== true ||
        s.capabilities.domainRules !== true ||
        !identity ||
        !("sessionId" in identity) ||
        root.authLock.state.getState().phase !== "active"
      )
        return null;
      const owned = new AbortController();
      scopeReads.add(owned);
      try {
        const result = await root.api.safetyHostFutureScope(
          true,
          { version: 1, session: identity, ruleOccurrenceId },
          owned.signal,
        );
        if (
          disposed ||
          root.authLock.epoch() !== epoch ||
          JSON.stringify(result.session) !== JSON.stringify(identity) ||
          result.ruleOccurrenceId !== ruleOccurrenceId
        )
          return null;
        return result;
      } catch {
        return null;
      } finally {
        scopeReads.delete(owned);
      }
    },
    dispose() {
      disposed = true;
      for (const read of scopeReads) read.abort();
      cancel();
      offSafety();
      offChat();
      offAuth();
    },
  };
}
