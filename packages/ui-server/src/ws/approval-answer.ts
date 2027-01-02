import type { ApprovalChannel } from "@schlessera/brain-ui-sdk/protocol";
import type { PermissionDecision } from "@schlessera/brain-ui-sdk/server";

/** The person behind one approval: the principal whose connection answered the card. */
export interface ApprovalAnswer {
  readonly principalId: string;
  readonly channel: ApprovalChannel | undefined;
}

/**
 * Who approved, by decision object. Host-only: a backend sees the decision but
 * never this, and a decision no person made (a remembered or sibling grant, an
 * expiry, a denial) has no entry.
 */
const answers = new WeakMap<PermissionDecision, ApprovalAnswer>();

export function retainApprovalAnswer(decision: PermissionDecision, answer: ApprovalAnswer): void {
  answers.set(decision, answer);
}

export function approvalAnswer(decision: PermissionDecision): ApprovalAnswer | undefined {
  return answers.get(decision);
}
