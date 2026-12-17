import { lazySchema } from "./lazy-schema.js";
/** Host-owned safety sidecars. Never provider conversation data. */
import { z } from "zod";
import { SAFETY_HOST_REVIEW_MAX_INPUTS } from "./safety-capabilities.js";

const id = /* @__PURE__ */ lazySchema(() => z.string().regex(/^[A-Za-z0-9_-]{1,128}$/));
const revision = /* @__PURE__ */ lazySchema(() =>
  z
    .string()
    .regex(/^(0|[1-9][0-9]{0,19})$/)
    .refine((v) => BigInt(v) <= 18446744073709551615n),
);
const text = (bytes: number) =>
  z.string().refine((v) => new TextEncoder().encode(v).length <= bytes);
const time = /* @__PURE__ */ lazySchema(() => z.number().int().min(0).max(Number.MAX_SAFE_INTEGER));
export const safetySessionKeySchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    sessionId: id,
    historyOwnerId: id,
    historyGeneration: revision,
  }),
);
export const safetyTargetSchema = /* @__PURE__ */ lazySchema(() =>
  z.union([z.strictObject({ sessionId: id }), z.strictObject({ turnId: id, bindingId: id })]),
);
export const safetyIdentitySchema = /* @__PURE__ */ lazySchema(() =>
  z.union([safetySessionKeySchema, z.strictObject({ turnId: id, bindingId: id })]),
);
export const safetyProjectionSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    session: safetySessionKeySchema.nullable(),
    evidenceRevision: revision,
    unresolvedCount: z.number().int().min(0).max(100000),
    earliestUnresolvedId: id.nullable(),
    pendingCount: z.number().int().min(0).max(256),
    restriction: z.enum(["normal", "restricted"]),
    reasons: z
      .array(
        z.enum([
          "unresolved",
          "coverage_unknown",
          "recording_pending",
          "recording_failed",
          "capacity",
        ]),
      )
      .max(5),
    coverage: z.strictObject({
      detectorVersion: z.literal(1),
      state: z.enum(["complete", "incomplete", "unknown"]),
      epochs: z
        .array(
          z.strictObject({
            id,
            backendId: id,
            startSequence: revision,
            endSequence: revision.nullable(),
            mandatory: z.array(id).max(32),
            acknowledged: z.array(id).max(32),
            status: z.enum(["complete", "incomplete", "unknown"]),
            reason: text(512).nullable(),
          }),
        )
        .max(128),
      exclusions: z.array(id).max(4),
    }),
    // Opt-in (#4513), display-only: bindings whose collector observed
    // differently named calls under a tool-use ID, with those IDs; `null`
    // covers every ID of the binding. A turn never checked reports nothing.
    attributionUnknown: z
      .array(z.strictObject({ bindingId: id, toolUseIds: z.array(id).max(8).nullable() }))
      .max(128)
      .optional(),
  }),
);
const source = /* @__PURE__ */ lazySchema(() =>
  z.enum([
    "web_fetch",
    "web_search",
    "staged_share",
    "chat_attachment",
    "workspace_read",
    "mcp_document",
    "user_marked",
    "fetching_command",
    "unclassified_command",
    "compute_output",
    "apify_result",
    "github_result",
    "google_result",
    "egress_connection",
    "legacy_unknown",
  ]),
);
const exposure = /* @__PURE__ */ lazySchema(() =>
  z.enum(["open", "finalized", "interrupted_unknown"]),
);
const provenance = /* @__PURE__ */ lazySchema(() =>
  z.union([
    z.null(),
    z.strictObject({
      kind: z.literal("web_origin"),
      origin: z.strictObject({
        scheme: z.enum(["http", "https"]),
        host: text(253),
        port: z.number().int().min(1).max(65535),
      }),
      verifiedBy: z.literal("host_transport"),
    }),
    z.strictObject({
      kind: z.literal("tunnel_authority"),
      authority: z.strictObject({ host: text(253), port: z.number().int().min(1).max(65535) }),
      verifiedBy: z.literal("host_proxy"),
    }),
    /** One immutable managed read (#3615). Sent only to a reader that asked for it. */
    z.strictObject({
      kind: z.literal("github_read"),
      repository: z.strictObject({
        kind: z.literal("github_repository"),
        host: z.literal("github.com"),
        owner: text(39),
        repository: text(100),
        repositoryId: z.string().regex(/^[1-9][0-9]{0,19}$/),
      }),
      ownerId: z.string().regex(/^[1-9][0-9]{0,19}$/),
      ref: text(1024),
      commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
      acquisitionId: id,
      contentHash: z.string().regex(/^[a-f0-9]{64}$/),
      immutable: z.literal(true),
      verifiedBy: z.literal("managed_acquisition"),
    }),
  ]),
);
export const safetyAdmissionSchema = /* @__PURE__ */ lazySchema(() =>
  z.discriminatedUnion("trusted", [
    z.strictObject({
      trusted: z.literal(false),
      policyHash: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .nullable(),
      trustRevision: revision,
    }),
    z.strictObject({
      trusted: z.literal(true),
      ruleId: id,
      policyHash: z.string().regex(/^[a-f0-9]{64}$/),
      trustRevision: revision,
      collectionRevision: revision,
    }),
  ]),
);
/** Shared recorder/history evidence. Trusted input is only verified proxy content,
 * or one immutable managed repository read (#3615). */
export const safetyOccurrenceAdmissionSchema = /* @__PURE__ */ lazySchema(() =>
  z
    .object({ detector: id.nullable(), provenance, admission: safetyAdmissionSchema.optional() })
    .refine(
      (v) =>
        !v.admission?.trusted ||
        (v.detector === "proxy_input" &&
          (v.provenance?.kind === "web_origin" || v.provenance?.kind === "tunnel_authority")) ||
        (v.detector === "tool_file_input" && v.provenance?.kind === "github_read"),
      { message: "Trusted admission requires verified host provenance" },
    ),
);
const common = /* @__PURE__ */ lazySchema(() => ({
  id,
  sequence: revision,
  observedAt: time,
  turnId: id,
  bindingId: id,
  occurrenceId: id,
  detailPruned: z.boolean(),
}));
export const safetyRecordSchema = /* @__PURE__ */ lazySchema(() =>
  z.discriminatedUnion("kind", [
    safetyOccurrenceAdmissionSchema
      .safeExtend({
        ...common,
        kind: z.literal("occurrence"),
        epochId: id,
        source,
        operationId: id.nullable(),
        signalId: id.nullable(),
        exposureId: id.nullable(),
        exposure,
        summary: text(2048),
        entry: z.strictObject({ kind: z.literal("tool"), toolUseId: id }).optional(),
      })
      .strict(),
    z.strictObject({
      ...common,
      kind: z.literal("exposure"),
      state: z.enum(["open", "finalized", "interrupted_unknown", "not_delivered"]),
    }),
    z.strictObject({
      ...common,
      kind: z.literal("safe_decision"),
      session: safetySessionKeySchema,
      requestId: id,
      principalId: id,
      verdict: z.literal("safe"),
      channel: z.enum(["owner_history", "owner_settings"]),
    }),
  ]),
);
export const safetyPageSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    identity: safetyIdentitySchema,
    snapshotId: id,
    cursor: z.string().max(512).nullable(),
    highWater: revision,
    projection: safetyProjectionSchema,
    records: z.array(safetyRecordSchema).max(100),
    nextCursor: z.string().max(512).nullable(),
    snapshotComplete: z.boolean(),
    detailPruned: z.boolean(),
  }),
);
export const safetyUpdateSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    identity: safetyIdentitySchema,
    fromRevision: revision,
    toRevision: revision,
    projection: safetyProjectionSchema,
    records: z.array(safetyRecordSchema).max(100),
  }),
);
export const safetyUnavailableSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    reason: z.enum([
      "unavailable",
      "unauthorized",
      "expired",
      "capacity",
      "generation_changed",
      "gap",
    ]),
  }),
);
export const safetyCapabilitiesSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    read: z.literal(true),
    review: z.boolean(),
    originRules: z.boolean(),
    repositoryRules: z.literal(false),
    recipientRules: z.boolean(),
    readOnlyReason: z.enum(["review_unavailable", "owner_required"]).nullable(),
    detectorVersion: z.literal(1),
    limits: z.strictObject({
      pageRecords: z.literal(100),
      frameBytes: z.literal(262144),
      cursorBytes: z.literal(512),
      cursorLifetimeMs: z.literal(300000),
      reviewBodyBytes: z.literal(16384).optional(),
      reviewLifetimeMs: z.literal(900000).optional(),
      receiptLifetimeMs: z.literal(86400000).optional(),
    }),
  }),
);
export {
  SESSION_SAFETY_CAPABILITY,
  SAFETY_READ_CAPABILITIES,
  SAFETY_HOST_REVIEW_MAX_INPUTS,
} from "./safety-capabilities.js";
export type SafetySessionKey = z.infer<typeof safetySessionKeySchema>;
export type SafetyTarget = z.infer<typeof safetyTargetSchema>;
export type SafetyIdentity = z.infer<typeof safetyIdentitySchema>;
export type SafetyHistoryProjection = z.infer<typeof safetyProjectionSchema>;
export type SafetyRecord = z.infer<typeof safetyRecordSchema>;
export type SafetyPage = z.infer<typeof safetyPageSchema>;
export type SafetyUpdate = z.infer<typeof safetyUpdateSchema>;
export type SafetyUnavailable = z.infer<typeof safetyUnavailableSchema>;
export type SafetyCapabilities = z.infer<typeof safetyCapabilitiesSchema>;

/** Individual review only. No principal, channel, range or standing rule input. */
export const safetyReviewBodySchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    session: safetySessionKeySchema,
    occurrenceId: id,
    expectedEvidenceRevision: revision,
    verdict: z.literal("safe"),
  }),
);
export const safetyReviewReceiptSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    requestId: id.nullable(),
    operationId: id.nullable(),
    session: safetySessionKeySchema,
    occurrenceId: id,
    stage: z.enum(["prepared", "verdict_committed", "refused"]),
    verdict: z.enum(["unresolved", "committed"]),
    projection: safetyProjectionSchema.nullable(),
    reason: text(512).nullable(),
  }),
);
/** receipt is immutable on replay; currentProjection is a separate live read. */
const reviewResultSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    receipt: safetyReviewReceiptSchema,
    currentProjection: safetyProjectionSchema.nullable(),
  }),
);
export const safetyReviewResponseSchema = /* @__PURE__ */ lazySchema(() =>
  z.union([
    reviewResultSchema,
    reviewResultSchema.extend({
      code: z.enum([
        "unauthorized",
        "unavailable",
        "stale_revision",
        "not_finalized",
        "request_conflict",
        "request_expired",
        "retired",
        "capacity",
        "recording_failed",
        "resync_required",
      ]),
      reason: text(512),
      retryable: z.literal(false),
    }),
  ]),
);
export type SafetyReviewBody = z.infer<typeof safetyReviewBodySchema>;
export type SafetyReviewReceipt = z.infer<typeof safetyReviewReceiptSchema>;
export type SafetyReviewResponse = z.infer<typeof safetyReviewResponseSchema>;

/** Offered in `server_hello.safetyHostReview` to an owner who may review.
 * `groupKinds` lists the further group kinds the host accepts as one decision
 * (#6023); a client ignores a kind it does not know, and absent means none. */
export const safetyHostReviewOfferSchema = /* @__PURE__ */ lazySchema(() =>
  z.looseObject({
    version: z.literal(1),
    maxInputs: z.number().int().min(1).max(SAFETY_HOST_REVIEW_MAX_INPUTS),
    groupKinds: z.array(z.string().max(64)).max(16).optional().catch(undefined),
  }),
);
const hostInputs = /* @__PURE__ */ lazySchema(() =>
  z
    .array(id)
    .min(1)
    .max(SAFETY_HOST_REVIEW_MAX_INPUTS)
    .refine((ids) => new Set(ids).size === ids.length, { message: "An input is named twice" }),
);
/** One host's named inputs, accepted as one decision or not at all (#5979).
 * No principal, channel, range, later input or standing rule input. */
export const safetyHostReviewBodySchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    session: safetySessionKeySchema,
    host: text(253),
    occurrenceIds: hostInputs,
    expectedEvidenceRevision: revision,
    verdict: z.literal("safe"),
  }),
);
export const safetyHostReviewReceiptSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    requestId: id.nullable(),
    operationId: id.nullable(),
    session: safetySessionKeySchema,
    host: text(253),
    occurrenceIds: hostInputs,
    stage: z.enum(["prepared", "verdict_committed", "refused"]),
    verdict: z.enum(["unresolved", "committed"]),
    projection: safetyProjectionSchema.nullable(),
    reason: text(512).nullable(),
  }),
);
const hostReviewResultSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    receipt: safetyHostReviewReceiptSchema,
    currentProjection: safetyProjectionSchema.nullable(),
  }),
);
const groupedRefusalCode = /* @__PURE__ */ lazySchema(() =>
  z.enum([
    "unauthorized",
    "unavailable",
    "stale_revision",
    "not_finalized",
    "request_conflict",
    "request_expired",
    "retired",
    "capacity",
    "recording_failed",
    "resync_required",
  ]),
);
export const safetyHostReviewResponseSchema = /* @__PURE__ */ lazySchema(() =>
  z.union([
    hostReviewResultSchema,
    hostReviewResultSchema.extend({
      code: groupedRefusalCode,
      reason: text(512),
      retryable: z.literal(false),
    }),
  ]),
);
/** One (source, detector, turn) group's named inputs, accepted as one decision
 * or not at all (#6023). The body names the group kind only: the host derives
 * each input's source, detector and turn from its own record and refuses the
 * whole request unless all of them share one. */
export const safetyGroupReviewBodySchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    session: safetySessionKeySchema,
    group: z.literal("source_turn"),
    occurrenceIds: hostInputs,
    expectedEvidenceRevision: revision,
    verdict: z.literal("safe"),
  }),
);
export const safetyGroupReviewReceiptSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    requestId: id.nullable(),
    operationId: id.nullable(),
    session: safetySessionKeySchema,
    group: z.literal("source_turn"),
    occurrenceIds: hostInputs,
    stage: z.enum(["prepared", "verdict_committed", "refused"]),
    verdict: z.enum(["unresolved", "committed"]),
    projection: safetyProjectionSchema.nullable(),
    reason: text(512).nullable(),
  }),
);
const groupReviewResultSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    receipt: safetyGroupReviewReceiptSchema,
    currentProjection: safetyProjectionSchema.nullable(),
  }),
);
export const safetyGroupReviewResponseSchema = /* @__PURE__ */ lazySchema(() =>
  z.union([
    groupReviewResultSchema,
    groupReviewResultSchema.extend({
      code: groupedRefusalCode,
      reason: text(512),
      retryable: z.literal(false),
    }),
  ]),
);
export type SafetyHostReviewOffer = z.infer<typeof safetyHostReviewOfferSchema>;
export type SafetyHostReviewBody = z.infer<typeof safetyHostReviewBodySchema>;
export type SafetyHostReviewReceipt = z.infer<typeof safetyHostReviewReceiptSchema>;
export type SafetyHostReviewResponse = z.infer<typeof safetyHostReviewResponseSchema>;
export type SafetyGroupReviewBody = z.infer<typeof safetyGroupReviewBodySchema>;
export type SafetyGroupReviewReceipt = z.infer<typeof safetyGroupReviewReceiptSchema>;
export type SafetyGroupReviewResponse = z.infer<typeof safetyGroupReviewResponseSchema>;

export const clientSafetyReadSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    type: z.literal("safety_read"),
    requestId: id,
    version: z.literal(1),
    target: safetyTargetSchema,
    cursor: z.string().max(512).nullable().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    includeEntries: z.literal(true).optional(),
    includeAdmissions: z.literal(true).optional(),
    includeNonDelivery: z.literal(true).optional(),
    includeAttribution: z.literal(true).optional(),
    /** Asks for `github_read` provenance; needs `sessionSafetyRepositoryProvenance` (#3615). */
    includeRepositoryProvenance: z.literal(true).optional(),
  }),
);
export const clientSafetySubscribeSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    type: z.literal("safety_subscribe"),
    requestId: id,
    version: z.literal(1),
    identity: safetyIdentitySchema,
    afterRevision: revision,
    snapshotId: id,
  }),
);
export const clientSafetyUnsubscribeSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    type: z.literal("safety_unsubscribe"),
    version: z.literal(1),
  }),
);
export const serverSafetyHistorySchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    type: z.literal("safety_history"),
    requestId: id,
    page: safetyPageSchema,
  }),
);
export const serverSafetyUpdateSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    type: z.literal("safety_update"),
    update: safetyUpdateSchema,
  }),
);
export const serverSafetyUnavailableSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    type: z.literal("safety_unavailable"),
    requestId: id.optional(),
    ...safetyUnavailableSchema.shape,
  }),
);
export type ClientSafetyRead = z.infer<typeof clientSafetyReadSchema>;
export type ClientSafetySubscribe = z.infer<typeof clientSafetySubscribeSchema>;
export type ClientSafetyUnsubscribe = z.infer<typeof clientSafetyUnsubscribeSchema>;
export type ServerSafetyHistory = z.infer<typeof serverSafetyHistorySchema>;
export type ServerSafetyUpdate = z.infer<typeof serverSafetyUpdateSchema>;
export type ServerSafetyUnavailable = z.infer<typeof serverSafetyUnavailableSchema>;

/** A future origin rule's choices: the exact address, the host on any port or its domain. */
const futureOriginRule = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    incomingContent: z.literal(true),
    recipientWhileRestricted: z.boolean(),
    /** Absent means the exact address. `host` needs `sessionSafetyHostRules` (#5980);
     * `domain` needs `sessionSafetyDomainRules`, and the host computes the domain
     * from the input's own record (#5976). */
    scope: z.enum(["exact", "host", "domain"]).optional(),
  }),
);
/** Optional prospective rule review for one input. `repository` needs
 * `sessionSafetyRepositoryRules`: the input's own verified immutable read names
 * the repository, and the rule only trusts incoming content (#3615). */
export const safetyFuturePrepareSchema = /* @__PURE__ */ lazySchema(() =>
  safetyReviewBodySchema.extend({
    future: futureOriginRule.extend({
      scope: z.enum(["exact", "host", "domain", "repository"]).optional(),
    }),
  }),
);
export const safetyFutureCommitSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    requestId: id,
    reviewId: id,
    reviewedBytesHash: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
);
const futureRuleReceipt = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    requestId: id,
    operationId: id,
    stage: z.enum(["prepared", "file_published", "committed", "partial", "unknown", "refused"]),
    publication: z.enum(["not_published", "proved", "unknown"]),
    ruleId: id,
    publishedTrustRevision: revision.nullable(),
    currentRule: z.enum(["present", "removed", "changed", "unknown"]),
    enforcement: z.enum(["unavailable", "enforced"]),
    reason: text(512).nullable(),
  }),
);
export const safetyFuturePreparedSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    requestId: id,
    session: safetySessionKeySchema,
    occurrenceId: id,
    review: z.strictObject({
      reviewId: id,
      base: text(196608).nullable(),
      proposed: text(196608),
      diff: text(196608),
      reviewedBytesHash: z.string().regex(/^[a-f0-9]{64}$/u),
      expiresAt: time,
      /** Present only for a repository rule: the identity the host verified
       * again at review, never a browser field (#3615). */
      repositoryIdentity: z
        .strictObject({
          selector: z.strictObject({
            kind: z.literal("github_repository"),
            host: z.literal("github.com"),
            owner: text(39),
            repository: text(100),
            repositoryId: z.string().regex(/^[1-9][0-9]{0,19}$/),
          }),
          ownerId: z.string().regex(/^[1-9][0-9]{0,19}$/),
          private: z.boolean(),
        })
        .nullable(),
      includesFutureRepositories: z.boolean(),
      /** Present only for a host-on-any-port or domain rule: what it covers, in
       * words (#5980, #5976). A domain rule's words name the literal domain. */
      coverage: text(512).optional(),
    }),
    rule: futureRuleReceipt,
    currentProjection: safetyProjectionSchema.nullable(),
  }),
);
export const safetyFutureResultSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    requestId: id,
    session: safetySessionKeySchema,
    occurrenceId: id,
    stage: z.enum(["prepared", "verdict_committed", "partial", "unknown", "refused"]),
    rule: futureRuleReceipt,
    verdict: safetyReviewReceiptSchema.nullable(),
    currentProjection: safetyProjectionSchema,
  }),
);
export type SafetyFuturePrepare = z.infer<typeof safetyFuturePrepareSchema>;
export type SafetyFutureCommit = z.infer<typeof safetyFutureCommitSchema>;
export type SafetyFuturePrepared = z.infer<typeof safetyFuturePreparedSchema>;
export type SafetyFutureResult = z.infer<typeof safetyFutureResultSchema>;

export const safetyFutureStatusSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    session: safetySessionKeySchema,
    occurrenceId: id,
  }),
);
export type SafetyFutureStatus = z.infer<typeof safetyFutureStatusSchema>;

/** "Save rule" for one host (#5985): the reviewed rule, then the per-host
 * decision of #5979 over `occurrenceIds`, or the rule alone when that list is
 * empty. The host derives the rule's selector from its own record of
 * `ruleOccurrenceId`, never from a request field. */
export const safetyHostFuturePrepareSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    session: safetySessionKeySchema,
    host: text(253),
    ruleOccurrenceId: id,
    occurrenceIds: z
      .array(id)
      .max(SAFETY_HOST_REVIEW_MAX_INPUTS)
      .refine((ids) => new Set(ids).size === ids.length, { message: "An input is named twice" }),
    expectedEvidenceRevision: revision,
    verdict: z.literal("safe"),
    future: futureOriginRule,
  }),
);
const hostFutureTarget = /* @__PURE__ */ lazySchema(() => ({
  version: z.literal(1),
  requestId: id,
  session: safetySessionKeySchema,
  host: text(253),
  occurrenceIds: z.array(id).max(SAFETY_HOST_REVIEW_MAX_INPUTS),
}));
export const safetyHostFuturePreparedSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    ...hostFutureTarget,
    review: safetyFuturePreparedSchema.shape.review,
    rule: futureRuleReceipt,
    currentProjection: safetyProjectionSchema.nullable(),
  }),
);
/** `rule_saved`: the rule's publication is proved and nothing was named to accept. */
export const safetyHostFutureResultSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    ...hostFutureTarget,
    stage: z.enum(["prepared", "verdict_committed", "rule_saved", "partial", "unknown", "refused"]),
    rule: futureRuleReceipt,
    verdict: safetyHostReviewReceiptSchema.nullable(),
    currentProjection: safetyProjectionSchema,
  }),
);
export const safetyHostFutureStatusSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    session: safetySessionKeySchema,
    host: text(253),
  }),
);
/** The domain a domain rule would save for one input, as the host computes it
 * from that input's own record and the list it ships (#5976). Read only;
 * sent to a host advertising `sessionSafetyDomainRules`. */
export const safetyHostFutureScopeSchema = /* @__PURE__ */ lazySchema(() =>
  z.strictObject({
    version: z.literal(1),
    session: safetySessionKeySchema,
    ruleOccurrenceId: id,
  }),
);
const listVersion = /* @__PURE__ */ lazySchema(() =>
  z.string().regex(/^[A-Za-z0-9@._+-]{1,128}$/u),
);
export const safetyHostFutureScopeResultSchema = /* @__PURE__ */ lazySchema(() =>
  z.discriminatedUnion("reason", [
    z.strictObject({
      version: z.literal(1),
      session: safetySessionKeySchema,
      ruleOccurrenceId: id,
      domain: text(253),
      listVersion,
      reason: z.null(),
    }),
    z.strictObject({
      version: z.literal(1),
      session: safetySessionKeySchema,
      ruleOccurrenceId: id,
      domain: z.null(),
      listVersion,
      /** An IP literal, a single-label host, or a host that is itself a public suffix. */
      reason: z.enum(["ip_literal", "single_label", "public_suffix"]),
    }),
  ]),
);
export type SafetyHostFuturePrepare = z.infer<typeof safetyHostFuturePrepareSchema>;
export type SafetyHostFuturePrepared = z.infer<typeof safetyHostFuturePreparedSchema>;
export type SafetyHostFutureResult = z.infer<typeof safetyHostFutureResultSchema>;
export type SafetyHostFutureStatus = z.infer<typeof safetyHostFutureStatusSchema>;
export type SafetyHostFutureScope = z.infer<typeof safetyHostFutureScopeSchema>;
export type SafetyHostFutureScopeResult = z.infer<typeof safetyHostFutureScopeResultSchema>;
