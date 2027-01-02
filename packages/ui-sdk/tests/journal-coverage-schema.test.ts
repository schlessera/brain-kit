import { expect, test } from "bun:test";
import { turnJournalSummarySchema } from "../src/schemas.js";

const legacy = {
  state: "complete",
  changedFiles: 0,
  steeringFiles: 0,
  costUsd: null,
  costIsEstimate: null,
  profile: "governed",
  actor: "interactive",
  model: null,
  policyHash: null,
  sharedAttribution: false,
  observedAt: 0,
};

test("configuration coverage is optional for legacy journals and validates each authoritative state", () => {
  expect(turnJournalSummarySchema.parse(legacy)).not.toHaveProperty("configurationCoverage");
  for (const configurationCoverage of ["incomplete", "complete", "unknown"]) {
    expect(turnJournalSummarySchema.parse({ ...legacy, configurationCoverage })).toHaveProperty(
      "configurationCoverage",
      configurationCoverage,
    );
  }
  expect(
    turnJournalSummarySchema.safeParse({ ...legacy, configurationCoverage: "guessed" }).success,
    "COVERAGE_REJECTS_INVENTED_COMPLETENESS",
  ).toBe(false);
});

test("kept files is optional for older summaries and never accepts an invented count", () => {
  expect(
    turnJournalSummarySchema.parse(legacy),
    "OLDER_SUMMARY_WITHOUT_KEPT_FILES_PARSES",
  ).not.toHaveProperty("keptFiles");
  for (const keptFiles of [0, 3, null])
    expect(turnJournalSummarySchema.parse({ ...legacy, keptFiles })).toHaveProperty(
      "keptFiles",
      keptFiles,
    );
  for (const keptFiles of [-1, 1.5, "2"])
    expect(
      turnJournalSummarySchema.safeParse({ ...legacy, keptFiles }).success,
      `KEPT_FILES_REJECTS_${keptFiles}`,
    ).toBe(false);
});

test("a turn's admission facts are optional, and a value this build cannot read is unknown, never false (#6762)", () => {
  for (const name of ["codeChangesAllowed", "workspacesWritable"]) {
    expect(
      turnJournalSummarySchema.parse(legacy),
      `OLDER_SUMMARY_WITHOUT_${name}_PARSES`,
    ).not.toHaveProperty(name);
    for (const value of [true, false])
      expect(
        turnJournalSummarySchema.parse({ ...legacy, [name]: value }),
        `SUMMARY_KEEPS_${name}`,
      ).toHaveProperty(name, value);
    for (const value of [null, 0, "false"]) {
      const parsed = turnJournalSummarySchema.safeParse({ ...legacy, [name]: value });
      expect(parsed.success, `UNREADABLE_${name}_KEEPS_THE_SUMMARY`).toBe(true);
      expect(
        (parsed.data as unknown as Record<string, unknown>)[name],
        `UNREADABLE_${name}_IS_UNKNOWN`,
      ).toBeUndefined();
    }
  }
});
