import { expect, test } from "bun:test";
import {
  safetyHostFuturePrepareSchema,
  safetyHostFutureResultSchema,
  safetyHostReviewBodySchema,
  safetyHostReviewResponseSchema,
  safetyReviewBodySchema,
  safetyReviewResponseSchema,
  parseServerMessage,
} from "../src/schemas";
import { SAFETY_HOST_REVIEW_MAX_INPUTS, SAFETY_READ_CAPABILITIES } from "../src/protocol";

const body = {
  version: 1 as const,
  session: { sessionId: "ithaca", historyOwnerId: "voyage", historyGeneration: "1" },
  occurrenceId: "harbour-notice",
  expectedEvidenceRevision: "12",
  verdict: "safe" as const,
};
test("individual review schema accepts one exact ID and refuses bulk, authority and revision ambiguity", () => {
  expect(safetyReviewBodySchema.parse(body)).toEqual(body);
  for (const value of [
    { ...body, occurrenceIds: ["A", "B"] },
    { ...body, principalId: "odysseus" },
    { ...body, channel: "card" },
    { ...body, rule: {} },
    { ...body, expectedEvidenceRevision: "01" },
    { ...body, expectedEvidenceRevision: "18446744073709551616" },
    { ...body, session: { ...body.session, historyGeneration: 1 } },
    { ...body, occurrenceId: "A:B" },
  ]) {
    expect(
      safetyReviewBodySchema.safeParse(value).success,
      "OWNER_REVIEW_CONTRACT_IS_STRICT_AND_INDIVIDUAL",
    ).toBe(false);
  }
});
test("review responses and negotiated capabilities remain optional bounded sidecars", () => {
  const receipt = {
    ...body,
    requestId: "review",
    operationId: "operation",
    stage: "refused",
    verdict: "unresolved",
    projection: null,
    reason: "not_finalized",
  };
  delete (receipt as Partial<typeof body>).expectedEvidenceRevision;
  expect(
    safetyReviewResponseSchema.safeParse({ version: 1, receipt, currentProjection: null }).success,
  ).toBe(true);
  expect(
    safetyReviewResponseSchema.safeParse({
      version: 1,
      receipt: { ...receipt, reason: "x".repeat(513) },
      currentProjection: null,
    }).success,
  ).toBe(false);
  const hello = {
    type: "server_hello",
    protocolRev: 5,
    capabilities: { sessionSafetyHistory: true },
  } as const;
  expect(parseServerMessage(JSON.stringify(hello))).toEqual({ ok: true, message: hello });
  expect(
    parseServerMessage(JSON.stringify({ ...hello, safetyCapabilities: SAFETY_READ_CAPABILITIES })),
  ).toMatchObject({ message: { safetyCapabilities: { review: false } } });
  expect(
    parseServerMessage(
      JSON.stringify({
        ...hello,
        safetyCapabilities: {
          ...SAFETY_READ_CAPABILITIES,
          review: true,
          readOnlyReason: null,
          limits: {
            ...SAFETY_READ_CAPABILITIES.limits,
            reviewBodyBytes: 16384,
            reviewLifetimeMs: 900000,
            receiptLifetimeMs: 86400000,
          },
        },
      }),
    ),
  ).toMatchObject({ message: { safetyCapabilities: { review: true, readOnlyReason: null } } });
});

test("per-host review names one host and at most the maximum of distinct inputs (#5979)", () => {
  const { occurrenceId: _one, ...rest } = body;
  const host = { ...rest, host: "ithaca.invalid", occurrenceIds: ["harbour-a", "harbour-b"] };
  expect(safetyHostReviewBodySchema.parse(host)).toEqual(host);
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `harbour-${i}`);
  expect(
    safetyHostReviewBodySchema.safeParse({
      ...host,
      occurrenceIds: ids(SAFETY_HOST_REVIEW_MAX_INPUTS),
    }).success,
  ).toBe(true);
  for (const value of [
    { ...host, occurrenceIds: [] },
    { ...host, occurrenceIds: ids(SAFETY_HOST_REVIEW_MAX_INPUTS + 1) },
    { ...host, occurrenceIds: ["harbour-a", "harbour-a"] },
    { ...host, host: undefined },
    { ...host, occurrenceId: "harbour-a" },
    { ...host, principalId: "odysseus" },
    { ...host, range: { from: "1", to: "9" } },
    { ...host, future: { incomingContent: true, recipientWhileRestricted: false } },
  ])
    expect(
      safetyHostReviewBodySchema.safeParse(value).success,
      "HOST_REVIEW_CONTRACT_IS_STRICT_AND_BOUNDED",
    ).toBe(false);
  const receipt = {
    version: 1,
    requestId: "review",
    operationId: "operation",
    session: host.session,
    host: host.host,
    occurrenceIds: host.occurrenceIds,
    stage: "refused",
    verdict: "unresolved",
    projection: null,
    reason: "host_mismatch",
  };
  expect(
    safetyHostReviewResponseSchema.safeParse({
      version: 1,
      receipt,
      currentProjection: null,
      code: "unavailable",
      reason: "host_mismatch",
      retryable: false,
    }).success,
  ).toBe(true);
  const hello = { type: "server_hello", protocolRev: 5 } as const;
  expect(
    parseServerMessage(
      JSON.stringify({ ...hello, safetyHostReview: { version: 1, maxInputs: 100 } }),
    ),
  ).toMatchObject({ ok: true, message: { safetyHostReview: { maxInputs: 100 } } });
  // A malformed offer is dropped; the hello itself still parses.
  const dropped = parseServerMessage(
    JSON.stringify({ ...hello, safetyHostReview: { version: 1, maxInputs: 0 } }),
  );
  expect(dropped.ok).toBe(true);
  expect(
    dropped.ok && "safetyHostReview" in dropped.message && dropped.message.safetyHostReview,
  ).toBeFalsy();
});

test("per-host Save rule binds a rule source and accepts zero to the maximum of inputs (#5985)", () => {
  const { occurrenceId: _one, ...rest } = body;
  const save = {
    ...rest,
    host: "ithaca.invalid",
    ruleOccurrenceId: "harbour-a",
    occurrenceIds: ["harbour-a", "harbour-b"],
    future: { incomingContent: true as const, recipientWhileRestricted: false },
  };
  expect(safetyHostFuturePrepareSchema.parse(save)).toEqual(save);
  expect(
    safetyHostFuturePrepareSchema.safeParse({ ...save, occurrenceIds: [] }).success,
    "HOST_SAVE_RULE_ALONE",
  ).toBe(true);
  for (const value of [
    { ...save, occurrenceIds: ["harbour-a", "harbour-a"] },
    {
      ...save,
      occurrenceIds: Array.from({ length: SAFETY_HOST_REVIEW_MAX_INPUTS + 1 }, (_, i) => `h${i}`),
    },
    { ...save, ruleOccurrenceId: undefined },
    { ...save, selector: { kind: "web_origin", scheme: "https", host: "troy.invalid", port: 443 } },
    { ...save, future: { incomingContent: false, recipientWhileRestricted: false } },
  ])
    expect(
      safetyHostFuturePrepareSchema.safeParse(value).success,
      "HOST_SAVE_RULE_CONTRACT_IS_STRICT",
    ).toBe(false);
  const rule = {
    version: 1,
    requestId: "rule",
    operationId: "operation",
    stage: "committed",
    publication: "proved",
    ruleId: "rule-id",
    publishedTrustRevision: "2",
    currentRule: "present",
    enforcement: "enforced",
    reason: null,
  };
  const projection = {
    session: save.session,
    evidenceRevision: "13",
    unresolvedCount: 0,
    earliestUnresolvedId: null,
    pendingCount: 0,
    restriction: "normal",
    reasons: [],
    coverage: { detectorVersion: 1, state: "complete", epochs: [], exclusions: [] },
  };
  expect(
    safetyHostFutureResultSchema.safeParse({
      version: 1,
      requestId: "rule",
      session: save.session,
      host: save.host,
      occurrenceIds: [],
      stage: "rule_saved",
      rule,
      verdict: null,
      currentProjection: projection,
    }).success,
  ).toBe(true);
});
