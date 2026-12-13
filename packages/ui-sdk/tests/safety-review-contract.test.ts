import { expect, test } from "bun:test";
import { z } from "zod";
import {
  safetyGroupReviewBodySchema,
  safetyGroupReviewResponseSchema,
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

test("a (source, detector, turn) group names only its kind and its distinct inputs (#6023)", () => {
  const { occurrenceId: _one, ...rest } = body;
  const group = {
    ...rest,
    group: "source_turn" as const,
    occurrenceIds: ["harbour-a", "harbour-b"],
  };
  expect(safetyGroupReviewBodySchema.parse(group)).toEqual(group);
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `harbour-${i}`);
  for (const value of [
    { ...group, occurrenceIds: [] },
    { ...group, occurrenceIds: ids(SAFETY_HOST_REVIEW_MAX_INPUTS + 1) },
    { ...group, occurrenceIds: ["harbour-a", "harbour-a"] },
    { ...group, group: "source" },
    { ...group, group: undefined },
    // The host derives the group: no request field may name it.
    { ...group, source: "workspace_read" },
    { ...group, turnId: "voyage" },
    { ...group, detector: "tool_file_input" },
    { ...group, host: "ithaca.invalid" },
  ])
    expect(
      safetyGroupReviewBodySchema.safeParse(value).success,
      "GROUP_REVIEW_CONTRACT_IS_STRICT_AND_BOUNDED",
    ).toBe(false);
  expect(
    safetyGroupReviewResponseSchema.safeParse({
      version: 1,
      receipt: {
        version: 1,
        requestId: "review",
        operationId: "operation",
        session: group.session,
        group: "source_turn",
        occurrenceIds: group.occurrenceIds,
        stage: "refused",
        verdict: "unresolved",
        projection: null,
        reason: "group_mismatch",
      },
      currentProjection: null,
      code: "unavailable",
      reason: "group_mismatch",
      retryable: false,
    }).success,
  ).toBe(true);
});

test("the group kind is offered additively on the per-host offer (#6023)", () => {
  const hello = { type: "server_hello", protocolRev: 5 } as const;
  const offer = { version: 1, maxInputs: 100, groupKinds: ["source_turn"] };
  // A 0.45-era client's offer schema, verbatim: the new field never breaks it.
  const older = z.looseObject({
    version: z.literal(1),
    maxInputs: z.number().int().min(1).max(100),
  });
  expect(older.safeParse(offer).success, "GROUP_REVIEW_OFFER_OLDER_CLIENT_ACCEPTS").toBe(true);
  expect(parseServerMessage(JSON.stringify({ ...hello, safetyHostReview: offer }))).toMatchObject({
    ok: true,
    message: { safetyHostReview: offer },
  });
  // An older host sends no kinds; an unknown or malformed list never costs
  // the per-host offer itself.
  for (const [groupKinds, kept] of [
    [undefined, undefined],
    [
      ["source_turn", "later_kind"],
      ["source_turn", "later_kind"],
    ],
    ["source_turn", undefined],
  ] as const) {
    const parsed = parseServerMessage(
      JSON.stringify({ ...hello, safetyHostReview: { version: 1, maxInputs: 100, groupKinds } }),
    );
    expect(parsed).toMatchObject({ ok: true, message: { safetyHostReview: { maxInputs: 100 } } });
    expect(
      parsed.ok && "safetyHostReview" in parsed.message && parsed.message.safetyHostReview
        ? parsed.message.safetyHostReview.groupKinds
        : null,
      "GROUP_REVIEW_OFFER_KINDS_NEVER_DROP_THE_OFFER",
    ).toEqual(kept && [...kept]);
  }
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
