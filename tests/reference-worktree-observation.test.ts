import { expect, test } from "bun:test";
import { finalWorktreeObservation } from "../scripts/native-proof/reference-worktree-observation";
import type { TurnJournalSummary } from "../packages/ui-sdk/src/turn-journal.js";

test("case 18 accepts complete and discloses a narrowly qualified partial", () => {
  const turnId = "turn-18-read",
    worktreeId = crypto.randomUUID(),
    observedAt = 123;
  const checkpointFailure = {
    cause: "changing",
    phase: "final",
    turnId,
    worktreeId,
    observedAt,
    multipleFailures: false,
  } as const;
  const summary: TurnJournalSummary = {
    state: "partial",
    profile: "governed",
    actor: "interactive",
    changedFiles: null,
    steeringFiles: null,
    costUsd: null,
    costIsEstimate: null,
    model: null,
    policyHash: null,
    sharedAttribution: false,
    observedAt,
    checkpointFailure,
  };
  const missing = [{ path: ".", reason: "journal_unavailable" }];
  const details = { turnId, summary, missing };
  const classify = (input: Parameters<typeof finalWorktreeObservation>[3]) =>
    finalWorktreeObservation(turnId, worktreeId, observedAt, input);
  const complete = { ...summary, state: "complete", checkpointFailure: undefined } as const;
  expect(classify({ ...details, summary: complete, missing: [] })).toEqual({
    turnId,
    worktreeId,
    state: "complete",
  });
  const configuration = {
    path: "context/ship.md",
    reason: "configuration_inputs_not_fully_identified",
  };
  for (const entry of [
    configuration,
    { path: "crew.md", reason: "memory_persistence_unconfirmed" },
    { path: ".", reason: "journal_unavailable" },
    { path: "workspaces/argo", reason: "code_capture_failed" },
  ]) {
    expect(
      () => classify({ ...details, summary: complete, missing: [entry] }),
      `REFERENCE_WORKTREE_COMPLETE_MISSING_${entry.reason}`,
    ).toThrow("REFERENCE_WORKTREE_FINAL_OBSERVATION_POLICY");
  }
  for (const input of [
    {
      ...details,
      summary: { ...complete, configurationCoverage: "incomplete" },
      missing: [configuration],
    },
    { ...details, summary: { ...complete, configurationCoverage: "incomplete" }, missing: [] },
    { ...details, summary: { ...complete, checkpointFailure }, missing: [] },
    { ...details, summary: complete, missing: undefined },
    { ...details, summary: { ...summary, configurationCoverage: "incomplete" } },
    { ...details, missing: [...missing, configuration] },
  ]) {
    expect(
      () => classify(input as typeof details),
      "REFERENCE_WORKTREE_INCONSISTENT_FINAL_EVIDENCE",
    ).toThrow("REFERENCE_WORKTREE_FINAL_OBSERVATION_POLICY");
  }
  expect(classify(details)).toEqual({
    turnId,
    worktreeId,
    state: "partial",
    qualifiedPartial: true,
    checkpointFailure,
  });
  for (const input of [
    null,
    { ...details, turnId: "turn-18-edit" },
    { ...details, missing: [] },
    { ...details, missing: [...missing, { path: ".", reason: "journal_capacity" }] },
    { ...details, missing: [{ path: ".", reason: "journal_capacity" }] },
    { ...details, summary: { ...summary, checkpointFailure: undefined } },
    ...[
      { cause: "unavailable" },
      { cause: "capacity" },
      { cause: undefined },
      { turnId: "turn-18-tools" },
      { worktreeId: crypto.randomUUID() },
      { phase: "periodic" },
      { observedAt: 100 },
      { multipleFailures: true },
      { multipleFailures: undefined },
    ].map((override) => ({
      ...details,
      summary: { ...summary, checkpointFailure: { ...checkpointFailure, ...override } },
    })),
  ]) {
    expect(
      () => classify(input as typeof details),
      "REFERENCE_WORKTREE_REJECT_UNQUALIFIED_PARTIAL",
    ).toThrow("REFERENCE_WORKTREE_FINAL_OBSERVATION_POLICY");
  }
  expect(() => finalWorktreeObservation(turnId, worktreeId, null, details)).toThrow(
    "REFERENCE_WORKTREE_FINAL_OBSERVATION_POLICY",
  );
});
