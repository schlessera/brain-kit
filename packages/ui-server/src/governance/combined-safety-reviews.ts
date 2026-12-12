/** Ordered cross-authority review. The Settings payload durably binds the exact
 * single-verdict request before publication; neither authority claims atomicity. */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  safetyReviewBodySchema,
  safetyFuturePrepareSchema,
  safetyFutureCommitSchema,
  safetyFutureStatusSchema,
  safetyHostFuturePrepareSchema,
  safetyHostFutureStatusSchema,
} from "@schlessera/brain-ui-sdk/schemas";
import type { SafetyHostReviewBody } from "@schlessera/brain-ui-sdk/protocol";
import type { Principal } from "../db/principals.js";
import { TrustSettingsError, type TrustSettings, type Receipt } from "../brain/trust-settings.js";
import { OwnerSafetyReviews } from "./owner-safety-reviews.js";
import { eligible, hostEligible, hostRuleSource } from "./safety-reviews.js";
type Binding = NonNullable<ReturnType<TrustSettings["safetyReview"]>>;
type IndividualBinding = Extract<Binding, { body: { occurrenceId: string } }>;
type HostBinding = Exclude<Binding, IndividualBinding>;
const individual = (binding: Binding): binding is IndividualBinding =>
  "occurrenceId" in binding.body;
export const combinedPrepareSchema = safetyFuturePrepareSchema;
export const combinedCommitSchema = safetyFutureCommitSchema;
export const combinedHostPrepareSchema = safetyHostFuturePrepareSchema;
export const combinedHostStatusSchema = safetyHostFutureStatusSchema;
/** Only transport-attested inputs give a selector; never a request field. The
 * owner picks the scope (#5980); the host still comes from the input's record. */
function selectorOf(db: Database, occurrenceId: string, scope: "exact" | "host") {
  const row = db
    .query("SELECT payload,detector FROM safety_records WHERE id=? AND kind='occurrence'")
    .get(occurrenceId) as { payload: string; detector: string } | null;
  const payload = row ? JSON.parse(row.payload) : null,
    provenance = payload?.occurrence?.provenance ?? payload?.provenance;
  if (
    row?.detector !== "proxy_input" ||
    !provenance ||
    !(
      (provenance.kind === "web_origin" && provenance.verifiedBy === "host_transport") ||
      (provenance.kind === "tunnel_authority" && provenance.verifiedBy === "host_proxy")
    )
  )
    throw new TrustSettingsError("provenance_unavailable");
  // Transport records a bare IPv6 literal; selectors bracket it (as `originProvenance`).
  const address = provenance.kind === "web_origin" ? provenance.origin : provenance.authority;
  const host =
    address.host.includes(":") && !address.host.startsWith("[")
      ? `[${address.host}]`
      : address.host;
  return scope === "host"
    ? { kind: "host", host }
    : provenance.kind === "web_origin"
      ? { kind: "web_origin", ...provenance.origin, host }
      : { kind: "tunnel_authority", ...provenance.authority, host };
}
export class CombinedSafetyReviews {
  constructor(
    private readonly db: Database,
    private readonly reviews: OwnerSafetyReviews,
    private readonly settings: TrustSettings,
  ) {}
  private check(principal: Principal, body: z.infer<typeof safetyReviewBodySchema>) {
    const projection = this.reviews.delivery(principal, body);
    const reason = eligible(this.db, body, { principalId: principal.id, channel: "owner_history" });
    if (reason) throw new TrustSettingsError(reason);
    if (projection.evidenceRevision !== body.expectedEvidenceRevision)
      throw new TrustSettingsError("stale_revision");
    if (
      projection.pendingCount ||
      projection.reasons.some((r) => r === "recording_failed" || r === "capacity")
    )
      throw new TrustSettingsError("recording_pending");
  }
  async prepare(principal: Principal, raw: unknown, signal?: AbortSignal) {
    const { future, ...body } = combinedPrepareSchema.parse(raw);
    this.check(principal, body);
    const row = this.db
      .query("SELECT payload,detector FROM safety_records WHERE id=? AND kind='occurrence'")
      .get(body.occurrenceId) as { payload: string; detector: string } | null;
    const payload = row ? JSON.parse(row.payload) : null,
      provenance = payload?.occurrence?.provenance ?? payload?.provenance;
    // Only transport-attested inputs qualify. Browser targets and display URLs
    // never establish provenance, nor does a mutable repository name.
    if (
      row?.detector !== "proxy_input" ||
      !provenance ||
      !(
        (provenance.kind === "web_origin" && provenance.verifiedBy === "host_transport") ||
        (provenance.kind === "tunnel_authority" && provenance.verifiedBy === "host_proxy")
      )
    )
      throw new TrustSettingsError("provenance_unavailable");
    // The owner picks the scope; the host still comes from the input's own record.
    const { scope = "exact", ...permissions } = future;
    // Transport records a bare IPv6 literal; selectors bracket it (as `originProvenance`).
    const address = provenance.kind === "web_origin" ? provenance.origin : provenance.authority;
    const host =
      address.host.includes(":") && !address.host.startsWith("[")
        ? `[${address.host}]`
        : address.host;
    const selector =
      scope === "host"
        ? { kind: "host", host }
        : provenance.kind === "web_origin"
          ? { kind: "web_origin", ...provenance.origin, host }
          : { kind: "tunnel_authority", ...provenance.authority, host };
    if (!this.settings.preparationAvailable()) throw new TrustSettingsError("unavailable", 503);
    const policy = await this.settings.list(principal.id);
    this.check(principal, body);
    if (
      !policy.capabilities.originRules ||
      (scope === "host" && !policy.capabilities.hostRules) ||
      (future.recipientWhileRestricted && !policy.capabilities.recipientRules)
    )
      throw new TrustSettingsError("enforcement_unavailable");
    if (policy.error) throw new TrustSettingsError("unavailable", 503);
    const prepared = await this.settings.prepare(
      principal.id,
      {
        version: 1,
        expectedTrustRevision: policy.revision,
        expectedPolicyHash: policy.policyHash,
        change: {
          action: "create",
          rule: { id: crypto.randomUUID(), label: "Reviewed source", selector, ...permissions },
        },
      },
      signal,
      async () => {
        this.check(principal, body);
        const verdict = await this.reviews.review(principal, body, null);
        if (verdict.receipt.stage !== "prepared" || !verdict.receipt.requestId)
          throw new TrustSettingsError(verdict.receipt.reason ?? "unavailable");
        return { body, requestId: verdict.receipt.requestId };
      },
    );
    const currentProjection = this.reviews.delivery(principal, body);
    const { expired: _expired, ...review } = prepared.review;
    return {
      version: 1 as const,
      requestId: prepared.receipt.requestId,
      session: body.session,
      occurrenceId: body.occurrenceId,
      review,
      rule: prepared.receipt,
      currentProjection,
    };
  }
  async status(principal: Principal, raw: unknown) {
    const input = safetyFutureStatusSchema.parse(raw),
      body = { ...input, expectedEvidenceRevision: "0", verdict: "safe" as const };
    this.reviews.delivery(principal, body);
    const selected = await this.settings.safetyStatus(
      principal.id,
      input.session,
      input.occurrenceId,
    );
    if (!selected) {
      this.reviews.delivery(principal, body);
      return null;
    }
    const { binding } = selected,
      rule: Receipt = selected.receipt;
    if (!individual(binding)) throw new TrustSettingsError("request_conflict");
    return this.response(principal, selected.requestId, binding, rule);
  }
  private committed(binding: IndividualBinding) {
    const { body } = binding;
    return !!this.db
      .query(
        "SELECT 1 FROM safety_decisions WHERE request_id=? AND occurrence_id=? AND session_id=? AND history_owner_id=? AND generation=?",
      )
      .get(
        binding.requestId,
        body.occurrenceId,
        body.session.sessionId,
        body.session.historyOwnerId,
        body.session.historyGeneration,
      );
  }
  private response(
    principal: Principal,
    requestId: string,
    binding: IndividualBinding,
    rule: Receipt,
  ) {
    const stored = this.db
      .query("SELECT receipt FROM safety_review_requests WHERE id=?")
      .get(binding.requestId) as { receipt: string } | null;
    const verdict = stored ? JSON.parse(stored.receipt) : null,
      committed = this.committed(binding);
    const currentProjection = this.reviews.delivery(principal, binding.body);
    return {
      version: 1 as const,
      requestId,
      session: binding.body.session,
      occurrenceId: binding.body.occurrenceId,
      stage: committed
        ? "verdict_committed"
        : rule.publication === "proved"
          ? "partial"
          : rule.publication === "unknown"
            ? "unknown"
            : rule.stage === "prepared"
              ? "prepared"
              : "refused",
      rule,
      verdict: verdict && !committed ? { ...verdict, requestId: null, operationId: null } : verdict,
      currentProjection,
    };
  }

  async commit(principal: Principal, raw: unknown, signal?: AbortSignal, sessionId?: string) {
    const input = combinedCommitSchema.parse(raw),
      binding = this.settings.safetyReview(principal.id, input.requestId);
    if (
      !binding ||
      !individual(binding) ||
      (sessionId !== undefined && binding.body.session.sessionId !== sessionId)
    )
      throw new TrustSettingsError("request_conflict");
    this.reviews.delivery(principal, binding.body);
    const published = await this.settings.commit(principal.id, input, signal, {
      binding,
      check: () => this.check(principal, binding.body),
    });
    if (published.receipt.publication === "proved" && !this.committed(binding)) {
      // A retry uses the ORIGINAL verdict handle. Already-committed replay is
      // immutable; a refused/expired request never becomes a fresh clear.
      try {
        await this.reviews.review(principal, binding.body, binding.requestId);
      } catch {
        /* Publication remains proved; delivery below still fences revoked authority. */
      }
    }
    const current = await this.settings.read(principal.id, input.requestId);
    return this.response(principal, input.requestId, binding, current.receipt);
  }

  // ---- "Save rule" for one host (#5985) ----
  // The rule is published and proved first; then the per-host decision of
  // #5979 commits over the named inputs, or nothing when none were named.

  private hostCheck(principal: Principal, body: SafetyHostReviewBody, ruleOccurrenceId: string) {
    const projection = this.reviews.delivery(principal, body),
      actor = { principalId: principal.id, channel: "owner_history" as const };
    const source = hostRuleSource(this.db, body.session, ruleOccurrenceId, actor);
    if (source === null) throw new TrustSettingsError("provenance_unavailable");
    if (source !== body.host) throw new TrustSettingsError("host_mismatch");
    if (!body.occurrenceIds.length) return;
    const reason = hostEligible(this.db, body, actor);
    if (reason) throw new TrustSettingsError(reason);
    if (projection.evidenceRevision !== body.expectedEvidenceRevision)
      throw new TrustSettingsError("stale_revision");
    if (
      projection.pendingCount ||
      projection.reasons.some((r) => r === "recording_failed" || r === "capacity")
    )
      throw new TrustSettingsError("recording_pending");
  }
  async hostPrepare(principal: Principal, raw: unknown, signal?: AbortSignal) {
    const { future, ruleOccurrenceId, ...body } = combinedHostPrepareSchema.parse(raw);
    this.hostCheck(principal, body, ruleOccurrenceId);
    const { scope = "exact", ...permissions } = future;
    const selector = selectorOf(this.db, ruleOccurrenceId, scope);
    if (!this.settings.preparationAvailable()) throw new TrustSettingsError("unavailable", 503);
    const policy = await this.settings.list(principal.id);
    this.hostCheck(principal, body, ruleOccurrenceId);
    if (
      !policy.capabilities.originRules ||
      (scope === "host" && !policy.capabilities.hostRules) ||
      (future.recipientWhileRestricted && !policy.capabilities.recipientRules)
    )
      throw new TrustSettingsError("enforcement_unavailable");
    if (policy.error) throw new TrustSettingsError("unavailable", 503);
    const prepared = await this.settings.prepare(
      principal.id,
      {
        version: 1,
        expectedTrustRevision: policy.revision,
        expectedPolicyHash: policy.policyHash,
        change: {
          action: "create",
          rule: { id: crypto.randomUUID(), label: "Reviewed source", selector, ...permissions },
        },
      },
      signal,
      async () => {
        this.hostCheck(principal, body, ruleOccurrenceId);
        // Nothing named to accept: the rule alone, and no verdict request.
        if (!body.occurrenceIds.length) return { body, ruleOccurrenceId, requestId: null };
        const verdict = await this.reviews.hostReview(principal, body, null);
        if (verdict.receipt.stage !== "prepared" || !verdict.receipt.requestId)
          throw new TrustSettingsError(verdict.receipt.reason ?? "unavailable");
        return { body, ruleOccurrenceId, requestId: verdict.receipt.requestId };
      },
    );
    const currentProjection = this.reviews.delivery(principal, body);
    const { expired: _expired, ...review } = prepared.review;
    return {
      version: 1 as const,
      requestId: prepared.receipt.requestId,
      session: body.session,
      host: body.host,
      occurrenceIds: body.occurrenceIds,
      review,
      rule: prepared.receipt,
      currentProjection,
    };
  }
  private hostCommitted(binding: HostBinding) {
    if (binding.requestId === null) return false;
    const { n } = this.db
      .query(
        "SELECT count(*) n FROM safety_decisions WHERE request_id=? AND session_id=? AND history_owner_id=? AND generation=?",
      )
      .get(
        binding.requestId,
        binding.body.session.sessionId,
        binding.body.session.historyOwnerId,
        binding.body.session.historyGeneration,
      ) as { n: number };
    return n > 0 && n === binding.body.occurrenceIds.length;
  }
  private hostResponse(
    principal: Principal,
    requestId: string,
    binding: HostBinding,
    rule: Receipt,
  ) {
    const stored = binding.requestId
      ? (this.db
          .query("SELECT receipt FROM safety_review_requests WHERE id=?")
          .get(binding.requestId) as { receipt: string } | null)
      : null;
    const verdict = stored ? JSON.parse(stored.receipt) : null,
      committed = this.hostCommitted(binding);
    const currentProjection = this.reviews.delivery(principal, binding.body);
    return {
      version: 1 as const,
      requestId,
      session: binding.body.session,
      host: binding.body.host,
      occurrenceIds: binding.body.occurrenceIds,
      stage: committed
        ? "verdict_committed"
        : rule.publication === "proved"
          ? binding.requestId === null
            ? "rule_saved"
            : "partial"
          : rule.publication === "unknown"
            ? "unknown"
            : rule.stage === "prepared"
              ? "prepared"
              : "refused",
      rule,
      verdict: verdict && !committed ? { ...verdict, requestId: null, operationId: null } : verdict,
      currentProjection,
    };
  }
  async hostStatus(principal: Principal, raw: unknown) {
    const input = combinedHostStatusSchema.parse(raw);
    this.reviews.delivery(principal, input);
    const selected = await this.settings.safetyStatus(
      principal.id,
      input.session,
      input.host,
      "host",
    );
    if (!selected) {
      this.reviews.delivery(principal, input);
      return null;
    }
    if (individual(selected.binding)) throw new TrustSettingsError("request_conflict");
    return this.hostResponse(principal, selected.requestId, selected.binding, selected.receipt);
  }
  async hostCommit(principal: Principal, raw: unknown, signal?: AbortSignal, sessionId?: string) {
    const input = combinedCommitSchema.parse(raw),
      binding = this.settings.safetyReview(principal.id, input.requestId);
    if (
      !binding ||
      individual(binding) ||
      (sessionId !== undefined && binding.body.session.sessionId !== sessionId)
    )
      throw new TrustSettingsError("request_conflict");
    this.reviews.delivery(principal, binding.body);
    const published = await this.settings.commit(principal.id, input, signal, {
      binding,
      check: () => this.hostCheck(principal, binding.body, binding.ruleOccurrenceId),
    });
    if (
      published.receipt.publication === "proved" &&
      binding.requestId !== null &&
      !this.hostCommitted(binding)
    ) {
      // A retry uses the ORIGINAL per-host handle; a refused or expired one
      // never becomes a fresh decision.
      try {
        await this.reviews.hostReview(principal, binding.body, binding.requestId);
      } catch {
        /* Publication remains proved; delivery below still fences revoked authority. */
      }
    }
    const current = await this.settings.read(principal.id, input.requestId);
    return this.hostResponse(principal, input.requestId, binding, current.receipt);
  }
}
