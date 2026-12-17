/**
 * "Always allow this host" on a Network card (#5687): the card saves its exact
 * destination as a standing recipient rule through the protected Settings
 * writer, in two server steps. `prepare` returns the review the card's confirm
 * shows; only a `commit` echoing that review, for that same card, publishes.
 * The rule sets recipient permission alone (`incomingContent: false`), so the
 * host's content still taints a chat that reads it.
 */
import { ZodError } from "zod";
import { canonicalTrustHost } from "@schlessera/brain-common/internal/governance-policy";
import type {
  NetworkApprovalOffer,
  NetworkRuleConfirm,
  NetworkRuleReview,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  TrustSettingsError,
  type NetworkRuleBinding,
  type Receipt,
  type TrustSettings,
} from "./trust-settings.js";

/** The label every rule saved from a Network card carries in Settings → Security. */
export const NETWORK_RULE_LABEL = "Always allowed from a Network card";

type Destination = Pick<NetworkApprovalOffer, "transport" | "scheme" | "host" | "port">;

/**
 * The exact selector a Network card's destination saves: an opaque tunnel is
 * `tunnel_authority` (host and port; the proxy never sees the method or path
 * inside TLS), a plain proxied request its `web_origin`. Null when the host is
 * not already canonical (lower-case, punycode, compressed IPv6): a saved rule
 * must match the very connection that asked, so no other spelling is offered.
 */
export function networkRuleSelector(destination: Destination) {
  const host =
    destination.host.includes(":") && !destination.host.startsWith("[")
      ? `[${destination.host}]`
      : destination.host;
  let canonical: string;
  try {
    canonical = canonicalTrustHost(host);
  } catch {
    return null;
  }
  if (canonical !== host) return null;
  if (destination.transport === "connect")
    return { kind: "tunnel_authority" as const, host, port: destination.port };
  if (destination.scheme === "http" || destination.scheme === "https")
    return {
      kind: "web_origin" as const,
      scheme: destination.scheme,
      host,
      port: destination.port,
    };
  return null;
}

/** Whether a saved selector is the exact one a Network card's rule would save. */
function sameSelector(
  saved: { kind: string; host?: string; port?: number; scheme?: string },
  selector: NonNullable<ReturnType<typeof networkRuleSelector>>,
): boolean {
  return (
    saved.kind === selector.kind &&
    saved.host === selector.host &&
    saved.port === selector.port &&
    (selector.kind !== "web_origin" || saved.scheme === selector.scheme)
  );
}

/** The canonical `host:port` a Network card's rule allows, or null when none can be saved. */
export function networkRuleAuthority(destination: Destination): string | null {
  const selector = networkRuleSelector(destination);
  return selector ? `${selector.host}:${selector.port}` : null;
}

export function createNetworkRecipientRules(settings: TrustSettings) {
  return {
    /**
     * Whether this principal could publish a recipient rule now: an owner
     * signed in by password or passkey on a password-mode host (the Settings
     * authority), on a host that prepares and enforces origin and recipient
     * rules. Asked when a card is offered and again at every answer.
     */
    available(principalId: string): boolean {
      try {
        return settings.authorized(principalId) && settings.futureRulesAvailable();
      } catch {
        return false;
      }
    },
    /** Review saving one Network card's destination; publishes nothing. */
    async prepare(
      principalId: string,
      card: { toolUseId: string; turnId: string; destination: Destination },
      signal?: AbortSignal,
    ): Promise<NetworkRuleReview> {
      if (!this.available(principalId)) throw new TrustSettingsError("unauthorized", 403);
      const selector = networkRuleSelector(card.destination);
      if (!selector) throw new TrustSettingsError("provenance_unavailable");
      const authority = `${selector.host}:${selector.port}`;
      const policy = await settings.list(principalId);
      if (policy.error) throw new TrustSettingsError("unavailable", 503);
      if (!policy.capabilities.originRules || !policy.capabilities.recipientRules)
        throw new TrustSettingsError("enforcement_unavailable");
      // A rule for this exact selector already exists: change it in Settings instead.
      if (policy.rules.some((rule) => sameSelector(rule.selector, selector)))
        throw new TrustSettingsError("rule_conflict");
      const binding = { toolUseId: card.toolUseId, turnId: card.turnId, authority };
      const review = (prepared: Awaited<ReturnType<TrustSettings["read"]>>): NetworkRuleReview => ({
        requestId: prepared.receipt.requestId,
        reviewId: prepared.review.reviewId,
        reviewedBytesHash: prepared.review.reviewedBytesHash,
        authority,
        selector: selector.kind,
        ...(selector.kind === "web_origin" ? { scheme: selector.scheme } : {}),
        expiresAt: prepared.review.expiresAt,
      });
      // Asking again for the same card reuses its review while that review still
      // applies to the current policy: each choose and cancel would otherwise hold
      // another of the owner's pending Settings slots (#5687 review 4).
      const earlier = settings.networkRulePrepared(principalId, binding);
      if (
        earlier &&
        earlier.expectedTrustRevision === policy.revision &&
        earlier.expectedPolicyHash === policy.policyHash
      ) {
        const current = await settings.read(principalId, earlier.requestId);
        if (current.receipt.stage === "prepared" && !current.review.expired) return review(current);
      }
      let prepared: Awaited<ReturnType<TrustSettings["prepare"]>>;
      try {
        prepared = await settings.prepare(
          principalId,
          {
            version: 1,
            expectedTrustRevision: policy.revision,
            expectedPolicyHash: policy.policyHash,
            change: {
              action: "create",
              rule: {
                id: crypto.randomUUID(),
                label: NETWORK_RULE_LABEL,
                selector,
                // Recipient permission only: the host's content still taints (#5687).
                incomingContent: false,
                recipientWhileRestricted: true,
              },
            },
          },
          signal,
          undefined,
          { networkRule: binding },
        );
      } catch (error) {
        // The policy cannot take this rule (its rule or byte limit): nothing names a cause
        // the owner could act on from the card, so it is refused as such (#5687 review 2).
        if (error instanceof ZodError) throw new TrustSettingsError("rule_refused");
        throw error;
      }
      return review(prepared);
    },
    /**
     * Why a prepared review can no longer be confirmed, or null when it can
     * (#5687 reviews 6 and 7): its 15 minutes ran out (`review_expired`), or
     * the policy moved past its base, another rule saved since, or it was
     * already used (`review_stale`). Either would publish nothing, so the card
     * stays pending and asks for a fresh review instead.
     */
    async current(
      principalId: string,
      requestId: string,
    ): Promise<"review_expired" | "review_stale" | null> {
      try {
        const base = settings.reviewBase(principalId, requestId);
        if (base.expired) return "review_expired";
        const policy = await settings.list(principalId);
        return !policy.error &&
          base.prepared &&
          policy.revision === base.expectedTrustRevision &&
          policy.policyHash === base.expectedPolicyHash
          ? null
          : "review_stale";
      } catch {
        return "review_stale";
      }
    },
    /** The card a prepared review belongs to; throws for an unknown or foreign request. */
    binding(principalId: string, requestId: string): NetworkRuleBinding | undefined {
      return settings.networkRule(principalId, requestId);
    },
    /**
     * Publish the reviewed rule for exactly the card it was prepared for.
     * `check` runs at the publication fence, so a card that stopped holding
     * publishes nothing. The receipt says what happened: when the commit
     * throws, the request's own durable receipt is read back, since a throw
     * may follow a publication (#5687 review 3); one that cannot be read is
     * unknown, never "not saved".
     */
    async commit(
      principalId: string,
      confirm: NetworkRuleConfirm,
      binding: NetworkRuleBinding,
      check: () => void,
      signal?: AbortSignal,
    ): Promise<Pick<Receipt, "stage" | "publication" | "enforcement">> {
      try {
        const result = await settings.commit(
          principalId,
          {
            version: 1,
            requestId: confirm.requestId,
            reviewId: confirm.reviewId,
            reviewedBytesHash: confirm.reviewedBytesHash,
          },
          signal,
          undefined,
          { binding, check },
        );
        return result.receipt;
      } catch {
        try {
          return (await settings.read(principalId, confirm.requestId)).receipt;
        } catch {
          return { stage: "unknown", publication: "unknown", enforcement: "unavailable" };
        }
      }
    },
  };
}
export type NetworkRecipientRules = ReturnType<typeof createNetworkRecipientRules>;
