/**
 * Repository source trust for one immutable managed read (#3615). The only
 * input that can inherit a GitHub repository or owner rule: bytes the host
 * itself read from a sealed acquisition, bound to a fresh transport identity
 * and to approved-owner evidence the reference writer recorded for this read.
 * Worktree, view and shell reads never reach this; they stay workspace input.
 */
import type { Database } from "bun:sqlite";
import {
  matchTrustRules,
  TrustProvenanceSchema,
  type TrustProvenance,
} from "@schlessera/brain-common/internal/governance-policy";
import type { ReferenceIdentityObservation } from "./reference-acquisition.js";
import {
  resolveReferenceOwners,
  type ReferenceOwnerPolicy,
  type ReferenceOwnerResolution,
  type ReferenceOwnerRoot,
} from "./reference-owner-resolution.js";

type GitHubReadProvenance = Extract<TrustProvenance, { kind: "github_read" }>;
/**
 * One prepared read's input: its host-verified provenance, and a trusted
 * admission only when a rule matched. Null provenance is a read the host
 * cannot attest; a null admission is ordinary workspace input, still with
 * the repository identity a review can name ("Trust this repository").
 */
export interface ReferenceInputAdmission {
  provenance: GitHubReadProvenance;
  admission: {
    trusted: true;
    ruleId: string;
    policyHash: string;
    trustRevision: string;
    collectionRevision: string;
  } | null;
}

/**
 * The provenance of this turn's prepared read of `toolCallId`, and whether it
 * matches a current repository rule. Every trust condition fails closed:
 *
 * - The writer's recorded resolution and a fresh one must both be available
 *   with `policyError === null`. Settings keeps the last valid rules for an
 *   invalid, unreadable or symlinked policy, but those retained bindings grant
 *   no source trust (#4403). Both are bound to the live trust revision and
 *   policy hash.
 * - Resolving again now must give the same bindings: a policy, projection,
 *   root or publication change since the read withholds trust.
 * - The rule must match the fresh identity under `matchTrustRules`, with the
 *   approved owner and same-owner rename evidence of that rule's own binding.
 */
export function referenceReadAdmission(
  db: Database,
  input: {
    turnId: string;
    toolCallId: string;
    ownerRoot: Readonly<ReferenceOwnerRoot> | undefined;
    policy: ReferenceOwnerPolicy | undefined;
    collectionRevision: string;
  },
): ReferenceInputAdmission | null {
  const { policy } = input;
  try {
    const row = db
      .query(
        "SELECT acquisition,evidence,delivery FROM reference_reads WHERE turn_id=? AND tool_call_id=?",
      )
      .get(input.turnId, input.toolCallId) as {
      acquisition: string;
      evidence: string;
      delivery: string;
    } | null;
    if (!row || row.delivery !== "prepared") return null;
    const evidence = JSON.parse(row.evidence) as {
      digest?: unknown;
      identityObservation?: ReferenceIdentityObservation;
      ownerResolution?: ReferenceOwnerResolution;
    };
    const observation = evidence.identityObservation;
    if (!observation) return null;
    const acquired = JSON.parse(row.acquisition) as {
      acquisition_id?: unknown;
      ref?: unknown;
      commit_id?: unknown;
    };
    const parsed = TrustProvenanceSchema.safeParse({
      kind: "github_read",
      repository: {
        kind: "github_repository",
        host: "github.com",
        owner: observation.identity.owner,
        repository: observation.identity.repository,
        repositoryId: observation.identity.repositoryId,
      },
      ownerId: observation.identity.ownerId,
      ref: acquired.ref,
      commit: acquired.commit_id,
      acquisitionId: acquired.acquisition_id,
      contentHash: evidence.digest,
      immutable: true,
      verifiedBy: "managed_acquisition",
    });
    if (!parsed.success || parsed.data.kind !== "github_read") return null;
    const provenance = parsed.data;
    const recorded = evidence.ownerResolution;
    // The consumer gate (#4403): retained last-valid bindings under an
    // unhealthy policy are history, never source trust.
    const healthy = (r: ReferenceOwnerResolution | undefined): r is ReferenceOwnerResolution =>
      !!r &&
      r.version === 1 &&
      r.state === "available" &&
      r.policyError === null &&
      r.policyHash === policy?.policyHash &&
      r.trustRevision === policy?.revision &&
      r.bindings.length > 0;
    const untrusted: ReferenceInputAdmission = { provenance, admission: null };
    if (!policy?.policyHash || !healthy(recorded)) return untrusted;
    const fresh = resolveReferenceOwners(db, input.ownerRoot, observation, policy);
    if (!healthy(fresh) || JSON.stringify(fresh.bindings) !== JSON.stringify(recorded.bindings))
      return untrusted;
    const match = matchTrustRules(
      policy.rules,
      provenance,
      "incomingContent",
      {
        phase: "prospective_admission",
        trustRevision: policy.revision,
        policyHash: policy.policyHash,
        collectionRevision: input.collectionRevision,
      },
      (candidate, rule) => {
        const binding = fresh.bindings.find(
          (b) =>
            b.ruleId === rule.id &&
            JSON.stringify(b.selector) === JSON.stringify(rule.selector) &&
            candidate.kind === "github_read" &&
            b.approvedOwnerId === candidate.ownerId,
        );
        return binding
          ? {
              kind: "managed_acquisition",
              currentIdentity: true,
              approvedOwnerBoundary: true,
              sameOwnerRenameRevalidated: binding.sameOwnerRenameRevalidated,
            }
          : { kind: "unknown" };
      },
    );
    if (!match) return untrusted;
    return {
      provenance,
      admission: {
        trusted: true,
        ruleId: match.ruleId,
        policyHash: match.policyHash,
        trustRevision: match.trustRevision,
        collectionRevision: match.collectionRevision,
      },
    };
  } catch {
    return null;
  }
}
