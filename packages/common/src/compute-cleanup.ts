/** The schema-1 evidence both core and a host with an older optional peer can check. */
interface CleanupRecord {
  state: string;
  terminal: { state: string } | null;
  allocation: { sandbox: { id: string } | null };
  command: { intentAt: number | null };
  cleanup: {
    state: string;
    mode: string;
    attempts: number;
    retainedUntil: number | null;
    lastError: string | null;
    nextAttemptAt: number | null;
  };
  receipts: { step: string; phase: string; outcome?: string }[];
}

/**
 * Distinguish an outstanding provider action from damaged evidence. Only a
 * lost allocation can end with unknown cleanup. Never invent a release or
 * choose a new provider action from an inconsistent job record.
 */
export function hostedCleanup(job: CleanupRecord): "invalid" | "pending" | "final" {
  const { allocation, cleanup, command, receipts } = job;
  if (!allocation || !cleanup || !Number.isSafeInteger(cleanup.attempts) || cleanup.attempts < 0)
    return "invalid";
  if (allocation.sandbox === null)
    return job.state !== "releasing" &&
      command?.intentAt === null &&
      cleanup.attempts === 0 &&
      (cleanup.state === "none" || cleanup.state === "unknown")
      ? "final"
      : "invalid";
  const id = allocation.sandbox?.id;
  if (typeof id !== "string" || !id || (cleanup.mode !== "retain" && cleanup.mode !== "discard"))
    return "invalid";
  if (cleanup.state === "release_failed" || cleanup.state === "pending") return "pending";
  if (
    job.terminal?.state !== job.state ||
    cleanup.attempts === 0 ||
    cleanup.lastError !== null ||
    cleanup.nextAttemptAt !== null ||
    !Array.isArray(receipts)
  )
    return "invalid";

  // The bounded log can rotate during settlement retries. A release entry
  // still present must agree with the durable cleanup fact.
  const release = receipts.findLast((entry) => entry?.step === "release");
  if (release && (release.phase !== "outcome" || release.outcome !== cleanup.state))
    return "invalid";
  if (cleanup.state === "released" && cleanup.retainedUntil === null) return "final";
  if (
    cleanup.state === "retained" &&
    cleanup.mode === "retain" &&
    Number.isFinite(cleanup.retainedUntil)
  )
    return "final";
  return "invalid";
}
