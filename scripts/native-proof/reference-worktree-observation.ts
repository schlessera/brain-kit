import type { TurnJournalDetails } from "../../packages/ui-sdk/src/turn-journal.js";

/** Only case 18's single covered root can give this partial receipt. */
export function finalWorktreeObservation(
  turnId: string,
  worktreeId: string,
  endedAt: number | null,
  details: Pick<TurnJournalDetails, "turnId" | "summary" | "missing"> | null,
) {
  const summary = details?.summary,
    failure = summary?.checkpointFailure;
  if (
    details?.turnId === turnId &&
    endedAt !== null &&
    Number.isSafeInteger(endedAt) &&
    endedAt >= 0 &&
    summary?.observedAt === endedAt &&
    summary.configurationCoverage !== "incomplete" &&
    Array.isArray(details.missing)
  ) {
    // A complete capture can still report unrelated missing observations.
    if (summary.state === "complete" && failure === undefined && details.missing.length === 0)
      return { turnId, worktreeId, state: "complete" as const };
    if (
      summary.state === "partial" &&
      failure?.cause === "changing" &&
      failure.phase === "final" &&
      failure.turnId === turnId &&
      failure.worktreeId === worktreeId &&
      failure.observedAt === endedAt &&
      failure.multipleFailures === false &&
      details.missing.length === 1 &&
      details.missing[0]?.path === "." &&
      details.missing[0].reason === "journal_unavailable"
    ) {
      return {
        turnId,
        worktreeId,
        state: "partial" as const,
        qualifiedPartial: true,
        checkpointFailure: failure,
      };
    }
  }
  throw Error(
    `REFERENCE_WORKTREE_FINAL_OBSERVATION_POLICY: ${turnId} lacks a complete or attributable final observation`,
  );
}
