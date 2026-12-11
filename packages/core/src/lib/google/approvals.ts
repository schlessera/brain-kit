/** Owner-shell management only: this never grants, writes a standalone record or makes a Google request. */
import {
  googleBrainId,
  googleLedgerPath,
  openGoogleLedger,
  type GoogleLedger,
} from "@schlessera/brain-common/internal/google-ledger";
import { resolveEnv } from "../../config/env.js";
import type { GoogleEnvelope } from "./standalone.js";

/**
 * One owner-shell operation on `BRAIN_GOOGLE_LEDGER` for this brain: refused `ledger_unset` without it, and
 * `ledger_unavailable` with `unavailable` as its message when the ledger cannot be opened or read.
 */
function onLedger(
  root: string,
  operation: "approvals" | "revoke" | "writes",
  unavailable: string,
  work: (ledger: GoogleLedger, brain: string) => unknown,
): GoogleEnvelope {
  const path = resolveEnv().googleLedger;
  if (!path)
    return {
      ok: false,
      operation,
      error: {
        code: "unavailable",
        reason: "ledger_unset",
        message: "Set BRAIN_GOOGLE_LEDGER to the absolute path of the shared server Google ledger.",
      },
    };
  try {
    const ledger = openGoogleLedger(googleLedgerPath(path, root));
    try {
      return { ok: true, operation, data: work(ledger, googleBrainId(root)) };
    } finally {
      ledger.close();
    }
  } catch {
    return {
      ok: false,
      operation,
      error: { code: "unavailable", reason: "ledger_unavailable", message: unavailable },
    };
  }
}

export function googleApprovals(
  root: string,
  operation: "approvals" | "revoke",
  id?: string,
): GoogleEnvelope {
  return onLedger(
    root,
    operation,
    "Google approval storage is unavailable; retry after repairing its private ledger.",
    (ledger, brain) =>
      operation === "approvals"
        ? { approvals: ledger.list(brain) }
        : { id: id!, revoked: ledger.revoke(brain, id!) },
  );
}

/**
 * `brain google writes` (#5604 item 51): this brain's standalone writes as the ledger keeps them, each with its
 * state and, for one set aside, why and when (`GoogleLedger.standaloneWrites`). Read only; a missing ledger lists
 * none and is not created.
 */
export function googleWrites(root: string): GoogleEnvelope {
  return onLedger(
    root,
    "writes",
    "Google write records are unavailable; retry after repairing the private ledger.",
    (ledger, brain) => ({ writes: ledger.standaloneWrites(brain) }),
  );
}
