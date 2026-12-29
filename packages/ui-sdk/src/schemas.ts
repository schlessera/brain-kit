/**
 * Public wire-protocol validation entry (`@schlessera/brain-ui-sdk/schemas`).
 *
 * Every exported schema carries an explicit `z.ZodType<...>` contract so
 * `dist/schemas.d.ts` and `api-report/ui-sdk.txt` record protocol types rather
 * than expanded Zod builder ASTs (#5138, Option O2). The backing definitions in
 * `./schemas-definitions.ts` remain compile-time parity-checked in both
 * directions against `./protocol.ts` by `tests/schema-parity.test-d.ts`.
 */
import type { z } from "zod";
import {
  TrustRuleSchema as rawTrustRuleSchema,
  TrustedSourcesSchema as rawTrustedSourcesSchema,
  type TrustRule,
} from "@schlessera/brain-common/internal/taint-trust";
import type {
  ApprovalDisplay,
  AttachmentLimits,
  ClientActivitySubscribe,
  ClientActivityUnsubscribe,
  ClientApprovalResend,
  ClientNetworkRulePrepare,
  ClientAskAnswerStatus,
  ClientAskUserCancel,
  ClientAskUserFormResponse,
  ClientAskUserListResponse,
  ClientAskUserRankResponse,
  ClientAskUserResponse,
  ClientCancelRequest,
  ClientFollowUpWithdraw,
  ClientFollowUpHold,
  ClientFollowUpRelease,
  ClientFollowUpReplace,
  ClientFollowUpMove,
  ClientChatMessage,
  ClientConversationAudio,
  ClientConversationCommit,
  ClientConversationEndpoint,
  ClientConversationPlayback,
  ClientConversationStart,
  ClientConversationStop,
  ClientDialogueRead,
  ClientEnvironment,
  ClientHandoffPrepare,
  ClientHandoffPrepareCancel,
  ClientHandoffStatus,
  ClientHello,
  ClientInboxResolve,
  ClientInboxSnooze,
  ClientInboxSubscribe,
  ClientInboxUnsubscribe,
  ClientLocalExchange,
  ClientLocationError,
  ClientLocationResponse,
  ClientMarkupError,
  ClientMaskError,
  ClientMaskResponse,
  ClientMessage,
  ClientPing,
  ClientRetryStatus,
  ClientRetryTurn,
  ClientSessionResume,
  ClientToolApproval,
  ClientToolDenial,
  ClientTurnTiming,
  ConversationAudioFormat,
  ConversationCapabilities,
  ConversationDisclosure,
  ConversationEvidence,
  ConversationLimits,
  ConversationOutputRecord,
  ConversationPersonaRef,
  ConversationProfile,
  ConversationVoice,
  ConversationWireEvent,
  ConversationWorkReceipt,
  DialogueEvidence,
  DialoguePage,
  DialogueRecord,
  Draft,
  DraftAttachment,
  DraftListResponse,
  BootstrapResponse,
  ActivityRunSpans,
  DraftRef,
  DraftSaveResponse,
  PhotoSetPhoto,
  PhotoSetPhotoResponse,
  PhotoSetPhotosResponse,
  PhotoSetResponse,
  PhotoSetSheet,
  PhotoSetSheetResponse,
  DraftSummary,
  HandoffRequest,
  HygieneAction,
  HygieneDiff,
  HygieneEffect,
  HygieneInput,
  HygieneMediaMatches,
  HygieneMediaPlan,
  HygieneMediaProbe,
  HygieneMediaReceipt,
  HygieneMediaRefusal,
  HygienePreviewRequest,
  HygieneReviewCommand,
  HygieneReviewMediaUndoCommand,
  HygieneReviewRead,
  HygieneReviewRequest,
  HygieneReviewState,
  HygieneWorktreeDetailsRead,
  InboxActionItem,
  InboxActionStatus,
  InboxChange,
  InboxCatchUp,
  ClientDraftSaveAndSend,
  ServerDraftSaveReceipt,
  InboxDelta,
  InboxDismissReason,
  InboxItem,
  InboxItemBase,
  InboxOperation,
  InboxOption,
  InboxQueueItem,
  InboxQueueStatus,
  InboxSnapshot,
  InboxThread,
  InboxView,
  InboxWorkPayload,
  LiveDefault,
  LivePersona,
  LivePersonaListResponse,
  LivePersonaProviderStatus,
  LivePersonaStatus,
  LivePersonaSummary,
  LocalExchange,
  MessageBlock,
  MessageSource,
  NetworkApprovalOffer,
  NetworkApprovalScope,
  NetworkGrantView,
  NetworkRuleConfirm,
  NetworkRuleReview,
  ServerNetworkRuleReview,
  QueueAddRequest,
  QueueAddResult,
  QueuedFollowUpView,
  ResolutionEffect,
  ServerActivityDelta,
  ServerActivitySnapshot,
  ServerAskAnswerReceipt,
  ServerAskUserFormRequest,
  ServerAskUserListRequest,
  ServerAskUserRankRequest,
  ServerAskUserRequest,
  ServerAttachmentRead,
  ServerChatRetired,
  ServerConversationClosed,
  ServerConversationEvent,
  ServerConversationOpened,
  ServerConversationOutput,
  ServerConversationPermission,
  ServerConversationWork,
  ServerDialogueHistory,
  ServerError,
  ServerHandoffDraft,
  ServerHandoffReceipt,
  ServerHello,
  ServerLivePersona,
  ServerLiveSettings,
  ServerLocalExchangeResult,
  ServerLocationRequest,
  ServerMarkupRequest,
  ServerSecretRequest,
  ServerSecretRequestClosed,
  ServerMaskRequest,
  ServerMessage,
  ServerMessageBlocks,
  ServerMessageLinks,
  NetworkTurnTally,
  ServerNetworkGrants,
  ServerNetworkTurns,
  ServerPong,
  ServerResultMessage,
  ServerRetryReceipt,
  ServerSessionHistory,
  ServerSessionInfo,
  ServerSessionQueue,
  ServerFollowUpRefused,
  ServerFollowUpText,
  ServerStatus,
  ServerTextDelta,
  ServerThinkingDelta,
  ServerToolApprovalRequest,
  ServerGoogleCalendarAnswered,
  ServerGoogleReadAnswered,
  ServerToolInputDelta,
  ServerToolResolution,
  ServerToolResult,
  ServerToolUseComplete,
  ServerToolUseStart,
  ServerTurnJournal,
  ServerUsage,
  SessionAttachmentReadsResponse,
  SessionDraftLimits,
  SessionNetworkGrantsResponse,
  SessionRecovery,
  SessionWorkerProfile,
  StateRoomObservation,
  ContextSizeObservation,
  ToolResolutionExpiryCause,
  TurnBudgetReceipt,
  TurnJournalSummary,
  TurnScopeSummary,
  V1ResolutionEffect,
  VoiceLiveSettings,
  VoiceSettingsResponse,
} from "./protocol.js";
import {
  safetyCapabilitiesSchema as rawSafetyCapabilitiesSchema,
  safetyFutureCommitSchema as rawSafetyFutureCommitSchema,
  safetyFuturePrepareSchema as rawSafetyFuturePrepareSchema,
  safetyFuturePreparedSchema as rawSafetyFuturePreparedSchema,
  safetyFutureResultSchema as rawSafetyFutureResultSchema,
  safetyFutureStatusSchema as rawSafetyFutureStatusSchema,
  safetyHostFuturePrepareSchema as rawSafetyHostFuturePrepareSchema,
  safetyHostFuturePreparedSchema as rawSafetyHostFuturePreparedSchema,
  safetyHostFutureResultSchema as rawSafetyHostFutureResultSchema,
  safetyHostFutureStatusSchema as rawSafetyHostFutureStatusSchema,
  safetyHostFutureScopeSchema as rawSafetyHostFutureScopeSchema,
  safetyHostFutureScopeResultSchema as rawSafetyHostFutureScopeResultSchema,
  safetyHostReviewBodySchema as rawSafetyHostReviewBodySchema,
  safetyHostReviewOfferSchema as rawSafetyHostReviewOfferSchema,
  safetyHostReviewReceiptSchema as rawSafetyHostReviewReceiptSchema,
  safetyHostReviewResponseSchema as rawSafetyHostReviewResponseSchema,
  safetyGroupReviewBodySchema as rawSafetyGroupReviewBodySchema,
  safetyGroupReviewReceiptSchema as rawSafetyGroupReviewReceiptSchema,
  safetyGroupReviewResponseSchema as rawSafetyGroupReviewResponseSchema,
  safetyPageSchema as rawSafetyPageSchema,
  safetyProjectionSchema as rawSafetyProjectionSchema,
  safetyReviewBodySchema as rawSafetyReviewBodySchema,
  safetyReviewReceiptSchema as rawSafetyReviewReceiptSchema,
  safetyReviewResponseSchema as rawSafetyReviewResponseSchema,
  safetySessionKeySchema as rawSafetySessionKeySchema,
  safetyUpdateSchema as rawSafetyUpdateSchema,
  type SafetyCapabilities,
  type SafetyFutureCommit,
  type SafetyFuturePrepare,
  type SafetyFuturePrepared,
  type SafetyFutureResult,
  type SafetyFutureStatus,
  type SafetyHistoryProjection,
  type SafetyHostFuturePrepare,
  type SafetyHostFuturePrepared,
  type SafetyHostFutureResult,
  type SafetyHostFutureStatus,
  type SafetyHostFutureScope,
  type SafetyHostFutureScopeResult,
  type SafetyHostReviewBody,
  type SafetyHostReviewOffer,
  type SafetyHostReviewReceipt,
  type SafetyHostReviewResponse,
  type SafetyGroupReviewBody,
  type SafetyGroupReviewReceipt,
  type SafetyGroupReviewResponse,
  type SafetyPage,
  type SafetyReviewBody,
  type SafetyReviewReceipt,
  type SafetyReviewResponse,
  type SafetySessionKey,
  type SafetyUpdate,
} from "./safety.js";
import {
  clientEnvironmentSchema as raw_clientEnvironmentSchema,
  clientHelloSchema as raw_clientHelloSchema,
  messageSourceSchema as raw_messageSourceSchema,
  localExchangeSchema as raw_localExchangeSchema,
  clientLocalExchangeSchema as raw_clientLocalExchangeSchema,
  handoffRequestSchema as raw_handoffRequestSchema,
  clientHandoffPrepareSchema as raw_clientHandoffPrepareSchema,
  clientHandoffPrepareCancelSchema as raw_clientHandoffPrepareCancelSchema,
  clientHandoffStatusSchema as raw_clientHandoffStatusSchema,
  draftRefSchema as raw_draftRefSchema,
  clientChatMessageSchema as raw_clientChatMessageSchema,
  clientToolApprovalSchema as raw_clientToolApprovalSchema,
  clientToolDenialSchema as raw_clientToolDenialSchema,
  clientCancelSchema as raw_clientCancelSchema,
  clientFollowUpWithdrawSchema as raw_clientFollowUpWithdrawSchema,
  clientFollowUpHoldSchema as raw_clientFollowUpHoldSchema,
  clientFollowUpReleaseSchema as raw_clientFollowUpReleaseSchema,
  clientFollowUpReplaceSchema as raw_clientFollowUpReplaceSchema,
  clientFollowUpMoveSchema as raw_clientFollowUpMoveSchema,
  clientSessionResumeSchema as raw_clientSessionResumeSchema,
  clientApprovalResendSchema as raw_clientApprovalResendSchema,
  clientNetworkRulePrepareSchema as raw_clientNetworkRulePrepareSchema,
  clientAskUserResponseSchema as raw_clientAskUserResponseSchema,
  clientAskUserCancelSchema as raw_clientAskUserCancelSchema,
  clientAskUserListResponseSchema as raw_clientAskUserListResponseSchema,
  clientAskUserFormResponseSchema as raw_clientAskUserFormResponseSchema,
  clientAskUserRankResponseSchema as raw_clientAskUserRankResponseSchema,
  clientAskAnswerStatusSchema as raw_clientAskAnswerStatusSchema,
  clientPingSchema as raw_clientPingSchema,
  clientLocationResponseSchema as raw_clientLocationResponseSchema,
  clientLocationErrorSchema as raw_clientLocationErrorSchema,
  clientMaskResponseSchema as raw_clientMaskResponseSchema,
  clientMaskErrorSchema as raw_clientMaskErrorSchema,
  clientMarkupErrorSchema as raw_clientMarkupErrorSchema,
  clientActivitySubscribeSchema as raw_clientActivitySubscribeSchema,
  clientActivityUnsubscribeSchema as raw_clientActivityUnsubscribeSchema,
  clientRetryTurnSchema as raw_clientRetryTurnSchema,
  clientRetryStatusSchema as raw_clientRetryStatusSchema,
  inboxViewSchema as raw_inboxViewSchema,
  inboxQueueStatusSchema as raw_inboxQueueStatusSchema,
  inboxActionStatusSchema as raw_inboxActionStatusSchema,
  inboxDismissReasonSchema as raw_inboxDismissReasonSchema,
  inboxOperationSchema as raw_inboxOperationSchema,
  inboxWorkPayloadSchema as raw_inboxWorkPayloadSchema,
  hygieneInputSchema as raw_hygieneInputSchema,
  hygieneDiffSchema as raw_hygieneDiffSchema,
  hygieneEffectSchema as raw_hygieneEffectSchema,
  hygieneMediaRefusalSchema as raw_hygieneMediaRefusalSchema,
  hygieneMediaMatchesSchema as raw_hygieneMediaMatchesSchema,
  hygieneMediaProbeSchema as raw_hygieneMediaProbeSchema,
  hygieneMediaPlanSchema as raw_hygieneMediaPlanSchema,
  hygieneMediaReceiptSchema as raw_hygieneMediaReceiptSchema,
  hygieneOutcomeSchema as raw_hygieneOutcomeSchema,
  hygieneActionSchema as raw_hygieneActionSchema,
  hygieneReviewCommandSchema as raw_hygieneReviewCommandSchema,
  hygieneReviewMediaUndoCommandSchema as raw_hygieneReviewMediaUndoCommandSchema,
  hygieneReviewRequestSchema as raw_hygieneReviewRequestSchema,
  hygienePreviewRequestSchema as raw_hygienePreviewRequestSchema,
  resolutionEffectSchema as raw_resolutionEffectSchema,
  v1ResolutionEffectSchema as raw_v1ResolutionEffectSchema,
  inboxOptionSchema as raw_inboxOptionSchema,
  clientInboxResolveSchema as raw_clientInboxResolveSchema,
  clientInboxSnoozeSchema as raw_clientInboxSnoozeSchema,
  clientInboxSubscribeSchema as raw_clientInboxSubscribeSchema,
  clientInboxUnsubscribeSchema as raw_clientInboxUnsubscribeSchema,
  conversationSampleRateSchema as raw_conversationSampleRateSchema,
  clientDialogueReadSchema as raw_clientDialogueReadSchema,
  clientConversationStartSchema as raw_clientConversationStartSchema,
  clientConversationAudioSchema as raw_clientConversationAudioSchema,
  clientConversationEndpointSchema as raw_clientConversationEndpointSchema,
  clientConversationCommitSchema as raw_clientConversationCommitSchema,
  clientConversationPlaybackSchema as raw_clientConversationPlaybackSchema,
  clientConversationStopSchema as raw_clientConversationStopSchema,
  clientTurnTimingSchema as raw_clientTurnTimingSchema,
  clientMessageSchema as raw_clientMessageSchema,
  messageBlockSchema as raw_messageBlockSchema,
  turnBudgetReceiptSchema as raw_turnBudgetReceiptSchema,
  turnScopeSummarySchema as raw_turnScopeSummarySchema,
  turnJournalSummarySchema as raw_turnJournalSummarySchema,
  sessionDraftLimitsSchema as raw_sessionDraftLimitsSchema,
  attachmentLimitsSchema as raw_attachmentLimitsSchema,
  serverHelloSchema as raw_serverHelloSchema,
  draftSummarySchema as raw_draftSummarySchema,
  draftListResponseSchema as raw_draftListResponseSchema,
  bootstrapResponseSchema as raw_bootstrapResponseSchema,
  activityRunSpansSchema as raw_activityRunSpansSchema,
  draftAttachmentSchema as raw_draftAttachmentSchema,
  draftSchema as raw_draftSchema,
  draftSaveResponseSchema as raw_draftSaveResponseSchema,
  photoSetPhotoSchema as raw_photoSetPhotoSchema,
  photoSetPhotoResponseSchema as raw_photoSetPhotoResponseSchema,
  photoSetPhotosResponseSchema as raw_photoSetPhotosResponseSchema,
  photoSetResponseSchema as raw_photoSetResponseSchema,
  photoSetSheetSchema as raw_photoSetSheetSchema,
  photoSetSheetResponseSchema as raw_photoSetSheetResponseSchema,
  sessionRecoverySchema as raw_sessionRecoverySchema,
  serverTextDeltaSchema as raw_serverTextDeltaSchema,
  serverThinkingDeltaSchema as raw_serverThinkingDeltaSchema,
  serverToolUseStartSchema as raw_serverToolUseStartSchema,
  serverToolInputDeltaSchema as raw_serverToolInputDeltaSchema,
  serverToolUseCompleteSchema as raw_serverToolUseCompleteSchema,
  serverToolResultSchema as raw_serverToolResultSchema,
  approvalDisplaySchema as raw_approvalDisplaySchema,
  networkApprovalScopeSchema as raw_networkApprovalScopeSchema,
  toolResolutionExpiryCauseSchema as raw_toolResolutionExpiryCauseSchema,
  networkApprovalOfferSchema as raw_networkApprovalOfferSchema,
  networkGrantViewSchema as raw_networkGrantViewSchema,
  sessionNetworkGrantsResponseSchema as raw_sessionNetworkGrantsResponseSchema,
  serverNetworkGrantsSchema as raw_serverNetworkGrantsSchema,
  networkTurnTallySchema as raw_networkTurnTallySchema,
  serverNetworkTurnsSchema as raw_serverNetworkTurnsSchema,
  networkRuleConfirmSchema as raw_networkRuleConfirmSchema,
  networkRuleReviewSchema as raw_networkRuleReviewSchema,
  serverNetworkRuleReviewSchema as raw_serverNetworkRuleReviewSchema,
  serverToolApprovalRequestSchema as raw_serverToolApprovalRequestSchema,
  serverGoogleCalendarAnsweredSchema as raw_serverGoogleCalendarAnsweredSchema,
  serverGoogleReadAnsweredSchema as raw_serverGoogleReadAnsweredSchema,
  stateRoomObservationSchema as raw_stateRoomObservationSchema,
  contextSizeObservationSchema as raw_contextSizeObservationSchema,
  serverResultSchema as raw_serverResultSchema,
  serverErrorSchema as raw_serverErrorSchema,
  serverStatusSchema as raw_serverStatusSchema,
  sessionWorkerProfileSchema as raw_sessionWorkerProfileSchema,
  serverSessionInfoSchema as raw_serverSessionInfoSchema,
  serverSessionHistorySchema as raw_serverSessionHistorySchema,
  serverAskUserRequestSchema as raw_serverAskUserRequestSchema,
  serverAskUserListRequestSchema as raw_serverAskUserListRequestSchema,
  serverAskUserFormRequestSchema as raw_serverAskUserFormRequestSchema,
  serverAskUserRankRequestSchema as raw_serverAskUserRankRequestSchema,
  serverLocationRequestSchema as raw_serverLocationRequestSchema,
  serverMaskRequestSchema as raw_serverMaskRequestSchema,
  serverMarkupRequestSchema as raw_serverMarkupRequestSchema,
  serverSecretRequestSchema as raw_serverSecretRequestSchema,
  serverSecretRequestClosedSchema as raw_serverSecretRequestClosedSchema,
  serverActivitySnapshotSchema as raw_serverActivitySnapshotSchema,
  serverActivityDeltaSchema as raw_serverActivityDeltaSchema,
  serverMessageBlocksSchema as raw_serverMessageBlocksSchema,
  serverMessageLinksSchema as raw_serverMessageLinksSchema,
  serverLocalExchangeResultSchema as raw_serverLocalExchangeResultSchema,
  serverRetryReceiptSchema as raw_serverRetryReceiptSchema,
  serverHandoffDraftSchema as raw_serverHandoffDraftSchema,
  serverHandoffReceiptSchema as raw_serverHandoffReceiptSchema,
  serverAskAnswerReceiptSchema as raw_serverAskAnswerReceiptSchema,
  serverPongSchema as raw_serverPongSchema,
  inboxThreadSchema as raw_inboxThreadSchema,
  inboxItemBaseSchema as raw_inboxItemBaseSchema,
  inboxQueueItemSchema as raw_inboxQueueItemSchema,
  inboxActionItemSchema as raw_inboxActionItemSchema,
  hygieneWorktreeDetailsReadSchema as raw_hygieneWorktreeDetailsReadSchema,
  inboxItemSchema as raw_inboxItemSchema,
  inboxChangeSchema as raw_inboxChangeSchema,
  inboxSnapshotSchema as raw_inboxSnapshotSchema,
  inboxCatchUpSchema as raw_inboxCatchUpSchema,
  clientDraftSaveAndSendSchema as raw_clientDraftSaveAndSendSchema,
  draftSaveReceiptSchema as raw_draftSaveReceiptSchema,
  inboxDeltaSchema as raw_inboxDeltaSchema,
  conversationEvidenceSchema as raw_conversationEvidenceSchema,
  conversationCapabilitiesSchema as raw_conversationCapabilitiesSchema,
  conversationDisclosureSchema as raw_conversationDisclosureSchema,
  conversationVoiceSchema as raw_conversationVoiceSchema,
  conversationProfileSchema as raw_conversationProfileSchema,
  conversationProfilesSchema as raw_conversationProfilesSchema,
  liveDefaultSchema as raw_liveDefaultSchema,
  serverLiveSettingsSchema as raw_serverLiveSettingsSchema,
  voiceLiveSettingsSchema as raw_voiceLiveSettingsSchema,
  conversationPersonaRefSchema as raw_conversationPersonaRefSchema,
  livePersonaSummarySchema as raw_livePersonaSummarySchema,
  livePersonaSchema as raw_livePersonaSchema,
  livePersonaListResponseSchema as raw_livePersonaListResponseSchema,
  livePersonaProviderStatusSchema as raw_livePersonaProviderStatusSchema,
  livePersonaStatusSchema as raw_livePersonaStatusSchema,
  voiceSettingsResponseSchema as raw_voiceSettingsResponseSchema,
  serverLivePersonaSchema as raw_serverLivePersonaSchema,
  conversationAudioFormatSchema as raw_conversationAudioFormatSchema,
  conversationWireEventSchema as raw_conversationWireEventSchema,
  conversationWorkReceiptSchema as raw_conversationWorkReceiptSchema,
  conversationOutputRecordSchema as raw_conversationOutputRecordSchema,
  serverConversationOutputSchema as raw_serverConversationOutputSchema,
  conversationLimitsSchema as raw_conversationLimitsSchema,
  dialogueEvidenceSchema as raw_dialogueEvidenceSchema,
  dialogueRecordSchema as raw_dialogueRecordSchema,
  dialoguePageSchema as raw_dialoguePageSchema,
  serverDialogueHistorySchema as raw_serverDialogueHistorySchema,
  serverConversationOpenedSchema as raw_serverConversationOpenedSchema,
  serverConversationClosedSchema as raw_serverConversationClosedSchema,
  serverConversationEventSchema as raw_serverConversationEventSchema,
  serverConversationPermissionSchema as raw_serverConversationPermissionSchema,
  serverToolResolutionSchema as raw_serverToolResolutionSchema,
  queuedFollowUpViewSchema as raw_queuedFollowUpViewSchema,
  serverSessionQueueSchema as raw_serverSessionQueueSchema,
  serverFollowUpRefusedSchema as raw_serverFollowUpRefusedSchema,
  serverFollowUpTextSchema as raw_serverFollowUpTextSchema,
  serverChatRetiredSchema as raw_serverChatRetiredSchema,
  sessionAttachmentReadsResponseSchema as raw_sessionAttachmentReadsResponseSchema,
  serverAttachmentReadSchema as raw_serverAttachmentReadSchema,
  serverUsageSchema as raw_serverUsageSchema,
  serverTurnJournalSchema as raw_serverTurnJournalSchema,
  serverMessageSchema as raw_serverMessageSchema,
  queueAddRequestSchema as raw_queueAddRequestSchema,
  queueAddResultSchema as raw_queueAddResultSchema,
  hygieneReviewStateSchema as raw_hygieneReviewStateSchema,
  hygieneReviewReadSchema as raw_hygieneReviewReadSchema,
  serverConversationWorkSchema as raw_serverConversationWorkSchema,
} from "./schemas-definitions.js";

export {
  MAX_CLIENT_FRAME_BYTES,
  MAX_CLIENT_TURN_RECEIPT_BYTES,
  MAX_PROMPT_CHARS,
  MAX_SERVER_FRAME_BYTES,
  classifySessionRecoveryResponse,
  parseClientMessage,
  parseServerMessage,
  validateResolutionEffect,
  type ParseFrameResult,
} from "./schemas-definitions.js";

export {
  attachmentFileSchema,
  photoSetSummarySchema,
  sharedFileMetaSchema,
} from "./track-schemas.js";
export {
  parseTrustOrigin,
  parseTrustTunnel,
  parseTrustGithub,
} from "@schlessera/brain-common/internal/taint-trust";

export const TrustRuleSchema: z.ZodType<TrustRule> = rawTrustRuleSchema;
export const TrustedSourcesSchema: z.ZodType<TrustRule[]> = rawTrustedSourcesSchema;

export const safetyFutureStatusSchema: z.ZodType<SafetyFutureStatus> = rawSafetyFutureStatusSchema;
export const safetyFuturePrepareSchema: z.ZodType<SafetyFuturePrepare> =
  rawSafetyFuturePrepareSchema;
export const safetyFutureCommitSchema: z.ZodType<SafetyFutureCommit> = rawSafetyFutureCommitSchema;
export const safetyFuturePreparedSchema: z.ZodType<SafetyFuturePrepared> =
  rawSafetyFuturePreparedSchema;
export const safetyFutureResultSchema: z.ZodType<SafetyFutureResult> = rawSafetyFutureResultSchema;
export const safetyProjectionSchema: z.ZodType<SafetyHistoryProjection> = rawSafetyProjectionSchema;
export const safetyReviewBodySchema: z.ZodType<SafetyReviewBody> = rawSafetyReviewBodySchema;
export const safetyReviewReceiptSchema: z.ZodType<SafetyReviewReceipt> =
  rawSafetyReviewReceiptSchema;
export const safetyReviewResponseSchema: z.ZodType<SafetyReviewResponse> =
  rawSafetyReviewResponseSchema;
export const safetySessionKeySchema: z.ZodType<SafetySessionKey> = rawSafetySessionKeySchema;
export const safetyHostReviewOfferSchema: z.ZodType<SafetyHostReviewOffer> =
  rawSafetyHostReviewOfferSchema;
export const safetyHostReviewBodySchema: z.ZodType<SafetyHostReviewBody> =
  rawSafetyHostReviewBodySchema;
export const safetyHostReviewReceiptSchema: z.ZodType<SafetyHostReviewReceipt> =
  rawSafetyHostReviewReceiptSchema;
export const safetyHostReviewResponseSchema: z.ZodType<SafetyHostReviewResponse> =
  rawSafetyHostReviewResponseSchema;
export const safetyGroupReviewBodySchema: z.ZodType<SafetyGroupReviewBody> =
  rawSafetyGroupReviewBodySchema;
export const safetyGroupReviewReceiptSchema: z.ZodType<SafetyGroupReviewReceipt> =
  rawSafetyGroupReviewReceiptSchema;
export const safetyGroupReviewResponseSchema: z.ZodType<SafetyGroupReviewResponse> =
  rawSafetyGroupReviewResponseSchema;
export const safetyHostFuturePrepareSchema: z.ZodType<SafetyHostFuturePrepare> =
  rawSafetyHostFuturePrepareSchema;
export const safetyHostFuturePreparedSchema: z.ZodType<SafetyHostFuturePrepared> =
  rawSafetyHostFuturePreparedSchema;
export const safetyHostFutureResultSchema: z.ZodType<SafetyHostFutureResult> =
  rawSafetyHostFutureResultSchema;
export const safetyHostFutureStatusSchema: z.ZodType<SafetyHostFutureStatus> =
  rawSafetyHostFutureStatusSchema;
export const safetyHostFutureScopeSchema: z.ZodType<SafetyHostFutureScope> =
  rawSafetyHostFutureScopeSchema;
export const safetyHostFutureScopeResultSchema: z.ZodType<SafetyHostFutureScopeResult> =
  rawSafetyHostFutureScopeResultSchema;
export const safetyPageSchema: z.ZodType<SafetyPage> = rawSafetyPageSchema;
export const safetyUpdateSchema: z.ZodType<SafetyUpdate> = rawSafetyUpdateSchema;
export const safetyCapabilitiesSchema: z.ZodType<SafetyCapabilities> = rawSafetyCapabilitiesSchema;

export const clientEnvironmentSchema: z.ZodType<ClientEnvironment> = raw_clientEnvironmentSchema;
export const clientHelloSchema: z.ZodType<ClientHello> = raw_clientHelloSchema;
export const messageSourceSchema: z.ZodType<MessageSource> = raw_messageSourceSchema;
export const localExchangeSchema: z.ZodType<LocalExchange> = raw_localExchangeSchema;
export const clientLocalExchangeSchema: z.ZodType<ClientLocalExchange> =
  raw_clientLocalExchangeSchema;
export const handoffRequestSchema: z.ZodType<HandoffRequest> = raw_handoffRequestSchema;
export const clientHandoffPrepareSchema: z.ZodType<ClientHandoffPrepare> =
  raw_clientHandoffPrepareSchema;
export const clientHandoffPrepareCancelSchema: z.ZodType<ClientHandoffPrepareCancel> =
  raw_clientHandoffPrepareCancelSchema;
export const clientHandoffStatusSchema: z.ZodType<ClientHandoffStatus> =
  raw_clientHandoffStatusSchema;
export const draftRefSchema: z.ZodType<DraftRef> = raw_draftRefSchema;
export const clientChatMessageSchema: z.ZodType<ClientChatMessage> = raw_clientChatMessageSchema;
export const clientToolApprovalSchema: z.ZodType<ClientToolApproval> = raw_clientToolApprovalSchema;
export const clientToolDenialSchema: z.ZodType<ClientToolDenial> = raw_clientToolDenialSchema;
export const clientCancelSchema: z.ZodType<ClientCancelRequest> = raw_clientCancelSchema;
export const clientFollowUpWithdrawSchema: z.ZodType<ClientFollowUpWithdraw> =
  raw_clientFollowUpWithdrawSchema;
export const clientFollowUpHoldSchema: z.ZodType<ClientFollowUpHold> = raw_clientFollowUpHoldSchema;
export const clientFollowUpReleaseSchema: z.ZodType<ClientFollowUpRelease> =
  raw_clientFollowUpReleaseSchema;
export const clientFollowUpReplaceSchema: z.ZodType<ClientFollowUpReplace> =
  raw_clientFollowUpReplaceSchema;
export const clientFollowUpMoveSchema: z.ZodType<ClientFollowUpMove> = raw_clientFollowUpMoveSchema;
export const clientSessionResumeSchema: z.ZodType<ClientSessionResume> =
  raw_clientSessionResumeSchema;
export const clientApprovalResendSchema: z.ZodType<ClientApprovalResend> =
  raw_clientApprovalResendSchema;
export const clientNetworkRulePrepareSchema: z.ZodType<ClientNetworkRulePrepare> =
  raw_clientNetworkRulePrepareSchema;
export const clientAskUserResponseSchema: z.ZodType<ClientAskUserResponse> =
  raw_clientAskUserResponseSchema;
export const clientAskUserCancelSchema: z.ZodType<ClientAskUserCancel> =
  raw_clientAskUserCancelSchema;
export const clientAskUserListResponseSchema: z.ZodType<ClientAskUserListResponse> =
  raw_clientAskUserListResponseSchema;
export const clientAskUserFormResponseSchema: z.ZodType<ClientAskUserFormResponse> =
  raw_clientAskUserFormResponseSchema;
export const clientAskUserRankResponseSchema: z.ZodType<ClientAskUserRankResponse> =
  raw_clientAskUserRankResponseSchema;
export const clientAskAnswerStatusSchema: z.ZodType<ClientAskAnswerStatus> =
  raw_clientAskAnswerStatusSchema;
export const clientPingSchema: z.ZodType<ClientPing> = raw_clientPingSchema;
export const clientLocationResponseSchema: z.ZodType<ClientLocationResponse> =
  raw_clientLocationResponseSchema;
export const clientLocationErrorSchema: z.ZodType<ClientLocationError> =
  raw_clientLocationErrorSchema;
export const clientMaskResponseSchema: z.ZodType<ClientMaskResponse> = raw_clientMaskResponseSchema;
export const clientMaskErrorSchema: z.ZodType<ClientMaskError> = raw_clientMaskErrorSchema;
export const clientMarkupErrorSchema: z.ZodType<ClientMarkupError> = raw_clientMarkupErrorSchema;
export const clientActivitySubscribeSchema: z.ZodType<ClientActivitySubscribe> =
  raw_clientActivitySubscribeSchema;
export const clientActivityUnsubscribeSchema: z.ZodType<ClientActivityUnsubscribe> =
  raw_clientActivityUnsubscribeSchema;
export const clientRetryTurnSchema: z.ZodType<ClientRetryTurn> = raw_clientRetryTurnSchema;
export const clientRetryStatusSchema: z.ZodType<ClientRetryStatus> = raw_clientRetryStatusSchema;
export const inboxViewSchema: z.ZodType<InboxView> = raw_inboxViewSchema;
export const inboxQueueStatusSchema: z.ZodType<InboxQueueStatus> = raw_inboxQueueStatusSchema;
export const inboxActionStatusSchema: z.ZodType<InboxActionStatus> = raw_inboxActionStatusSchema;
export const inboxDismissReasonSchema: z.ZodType<InboxDismissReason> = raw_inboxDismissReasonSchema;
export const inboxOperationSchema: z.ZodType<InboxOperation> = raw_inboxOperationSchema;
export const inboxWorkPayloadSchema: z.ZodType<InboxWorkPayload> = raw_inboxWorkPayloadSchema;
export const hygieneInputSchema: z.ZodType<HygieneInput> = raw_hygieneInputSchema;
export const hygieneDiffSchema: z.ZodType<HygieneDiff> = raw_hygieneDiffSchema;
export const hygieneEffectSchema: z.ZodType<HygieneEffect> = raw_hygieneEffectSchema;
export const hygieneMediaRefusalSchema: z.ZodType<HygieneMediaRefusal> =
  raw_hygieneMediaRefusalSchema;
export const hygieneMediaMatchesSchema: z.ZodType<HygieneMediaMatches> =
  raw_hygieneMediaMatchesSchema;
export const hygieneMediaProbeSchema: z.ZodType<HygieneMediaProbe> = raw_hygieneMediaProbeSchema;
export const hygieneMediaPlanSchema: z.ZodType<HygieneMediaPlan> = raw_hygieneMediaPlanSchema;
export const hygieneMediaReceiptSchema: z.ZodType<HygieneMediaReceipt> =
  raw_hygieneMediaReceiptSchema;
export const hygieneOutcomeSchema: z.ZodType<NonNullable<HygieneAction["outcome"]>> =
  raw_hygieneOutcomeSchema;
export const hygieneActionSchema: z.ZodType<HygieneAction> = raw_hygieneActionSchema;
export const hygieneReviewCommandSchema: z.ZodType<HygieneReviewCommand> =
  raw_hygieneReviewCommandSchema;
export const hygieneReviewMediaUndoCommandSchema: z.ZodType<HygieneReviewMediaUndoCommand> =
  raw_hygieneReviewMediaUndoCommandSchema;
export const hygieneReviewRequestSchema: z.ZodType<HygieneReviewRequest> =
  raw_hygieneReviewRequestSchema;
export const hygienePreviewRequestSchema: z.ZodType<HygienePreviewRequest> =
  raw_hygienePreviewRequestSchema;
export const resolutionEffectSchema: z.ZodType<ResolutionEffect> = raw_resolutionEffectSchema;
export const v1ResolutionEffectSchema: z.ZodType<V1ResolutionEffect> = raw_v1ResolutionEffectSchema;
export const inboxOptionSchema: z.ZodType<InboxOption> = raw_inboxOptionSchema;
export const clientInboxResolveSchema: z.ZodType<ClientInboxResolve> = raw_clientInboxResolveSchema;
export const clientInboxSnoozeSchema: z.ZodType<ClientInboxSnooze> = raw_clientInboxSnoozeSchema;
export const clientInboxSubscribeSchema: z.ZodType<ClientInboxSubscribe> =
  raw_clientInboxSubscribeSchema;
export const clientInboxUnsubscribeSchema: z.ZodType<ClientInboxUnsubscribe> =
  raw_clientInboxUnsubscribeSchema;
export const conversationSampleRateSchema: z.ZodType<number> = raw_conversationSampleRateSchema;
export const clientDialogueReadSchema: z.ZodType<ClientDialogueRead> = raw_clientDialogueReadSchema;
export const clientConversationStartSchema: z.ZodType<ClientConversationStart> =
  raw_clientConversationStartSchema;
export const clientConversationAudioSchema: z.ZodType<ClientConversationAudio> =
  raw_clientConversationAudioSchema;
export const clientConversationEndpointSchema: z.ZodType<ClientConversationEndpoint> =
  raw_clientConversationEndpointSchema;
export const clientConversationCommitSchema: z.ZodType<ClientConversationCommit> =
  raw_clientConversationCommitSchema;
export const clientConversationPlaybackSchema: z.ZodType<ClientConversationPlayback> =
  raw_clientConversationPlaybackSchema;
export const clientConversationStopSchema: z.ZodType<ClientConversationStop> =
  raw_clientConversationStopSchema;
export const clientTurnTimingSchema: z.ZodType<ClientTurnTiming> = raw_clientTurnTimingSchema;
export const clientMessageSchema: z.ZodType<ClientMessage> = raw_clientMessageSchema;
export const messageBlockSchema: z.ZodType<MessageBlock> = raw_messageBlockSchema;
export const turnBudgetReceiptSchema: z.ZodType<TurnBudgetReceipt> = raw_turnBudgetReceiptSchema;
export const turnScopeSummarySchema: z.ZodType<TurnScopeSummary> = raw_turnScopeSummarySchema;
export const turnJournalSummarySchema: z.ZodType<TurnJournalSummary> = raw_turnJournalSummarySchema;
export const sessionDraftLimitsSchema: z.ZodType<SessionDraftLimits> = raw_sessionDraftLimitsSchema;
export const attachmentLimitsSchema: z.ZodType<AttachmentLimits> = raw_attachmentLimitsSchema;
export const serverHelloSchema: z.ZodType<ServerHello> = raw_serverHelloSchema;
export const draftSummarySchema: z.ZodType<DraftSummary> = raw_draftSummarySchema;
export const bootstrapResponseSchema: z.ZodType<BootstrapResponse> = raw_bootstrapResponseSchema;
export const activityRunSpansSchema: z.ZodType<ActivityRunSpans> = raw_activityRunSpansSchema;
export const draftListResponseSchema: z.ZodType<DraftListResponse> = raw_draftListResponseSchema;
export const draftAttachmentSchema: z.ZodType<DraftAttachment> = raw_draftAttachmentSchema;
export const draftSchema: z.ZodType<Draft> = raw_draftSchema;
export const draftSaveResponseSchema: z.ZodType<DraftSaveResponse> = raw_draftSaveResponseSchema;
export const photoSetPhotoSchema: z.ZodType<PhotoSetPhoto> = raw_photoSetPhotoSchema;
export const photoSetResponseSchema: z.ZodType<PhotoSetResponse> = raw_photoSetResponseSchema;
export const photoSetPhotoResponseSchema: z.ZodType<PhotoSetPhotoResponse> =
  raw_photoSetPhotoResponseSchema;
export const photoSetPhotosResponseSchema: z.ZodType<PhotoSetPhotosResponse> =
  raw_photoSetPhotosResponseSchema;
export const photoSetSheetSchema: z.ZodType<PhotoSetSheet> = raw_photoSetSheetSchema;
export const photoSetSheetResponseSchema: z.ZodType<PhotoSetSheetResponse> =
  raw_photoSetSheetResponseSchema;
export const sessionRecoverySchema: z.ZodType<SessionRecovery> = raw_sessionRecoverySchema;
export const serverTextDeltaSchema: z.ZodType<ServerTextDelta> = raw_serverTextDeltaSchema;
export const serverThinkingDeltaSchema: z.ZodType<ServerThinkingDelta> =
  raw_serverThinkingDeltaSchema;
export const serverToolUseStartSchema: z.ZodType<ServerToolUseStart> = raw_serverToolUseStartSchema;
export const serverToolInputDeltaSchema: z.ZodType<ServerToolInputDelta> =
  raw_serverToolInputDeltaSchema;
export const serverToolUseCompleteSchema: z.ZodType<ServerToolUseComplete> =
  raw_serverToolUseCompleteSchema;
export const serverToolResultSchema: z.ZodType<ServerToolResult> = raw_serverToolResultSchema;
export const approvalDisplaySchema: z.ZodType<ApprovalDisplay> = raw_approvalDisplaySchema;
export const networkApprovalScopeSchema: z.ZodType<NetworkApprovalScope> =
  raw_networkApprovalScopeSchema;
export const toolResolutionExpiryCauseSchema: z.ZodType<ToolResolutionExpiryCause> =
  raw_toolResolutionExpiryCauseSchema;
export const networkApprovalOfferSchema: z.ZodType<NetworkApprovalOffer> =
  raw_networkApprovalOfferSchema;
export const networkGrantViewSchema: z.ZodType<NetworkGrantView> = raw_networkGrantViewSchema;
export const sessionNetworkGrantsResponseSchema: z.ZodType<SessionNetworkGrantsResponse> =
  raw_sessionNetworkGrantsResponseSchema;
export const serverNetworkGrantsSchema: z.ZodType<ServerNetworkGrants> =
  raw_serverNetworkGrantsSchema;
export const networkTurnTallySchema: z.ZodType<NetworkTurnTally> = raw_networkTurnTallySchema;
export const serverNetworkTurnsSchema: z.ZodType<ServerNetworkTurns> = raw_serverNetworkTurnsSchema;
export const networkRuleConfirmSchema: z.ZodType<NetworkRuleConfirm> = raw_networkRuleConfirmSchema;
export const networkRuleReviewSchema: z.ZodType<NetworkRuleReview> = raw_networkRuleReviewSchema;
export const serverNetworkRuleReviewSchema: z.ZodType<ServerNetworkRuleReview> =
  raw_serverNetworkRuleReviewSchema;
export const serverToolApprovalRequestSchema: z.ZodType<ServerToolApprovalRequest> =
  raw_serverToolApprovalRequestSchema;
export const serverGoogleCalendarAnsweredSchema: z.ZodType<ServerGoogleCalendarAnswered> =
  raw_serverGoogleCalendarAnsweredSchema;
export const serverGoogleReadAnsweredSchema: z.ZodType<ServerGoogleReadAnswered> =
  raw_serverGoogleReadAnsweredSchema;
export const stateRoomObservationSchema: z.ZodType<StateRoomObservation> =
  raw_stateRoomObservationSchema;
export const contextSizeObservationSchema: z.ZodType<ContextSizeObservation> =
  raw_contextSizeObservationSchema;
export const serverResultSchema: z.ZodType<ServerResultMessage> = raw_serverResultSchema;
export const serverErrorSchema: z.ZodType<ServerError> = raw_serverErrorSchema;
export const serverStatusSchema: z.ZodType<ServerStatus> = raw_serverStatusSchema;
export const sessionWorkerProfileSchema: z.ZodType<SessionWorkerProfile> =
  raw_sessionWorkerProfileSchema;
export const serverSessionInfoSchema: z.ZodType<ServerSessionInfo> = raw_serverSessionInfoSchema;
export const serverSessionHistorySchema: z.ZodType<ServerSessionHistory> =
  raw_serverSessionHistorySchema;
export const serverAskUserRequestSchema: z.ZodType<ServerAskUserRequest> =
  raw_serverAskUserRequestSchema;
export const serverAskUserListRequestSchema: z.ZodType<ServerAskUserListRequest> =
  raw_serverAskUserListRequestSchema;
export const serverAskUserFormRequestSchema: z.ZodType<ServerAskUserFormRequest> =
  raw_serverAskUserFormRequestSchema;
export const serverAskUserRankRequestSchema: z.ZodType<ServerAskUserRankRequest> =
  raw_serverAskUserRankRequestSchema;
export const serverLocationRequestSchema: z.ZodType<ServerLocationRequest> =
  raw_serverLocationRequestSchema;
export const serverMaskRequestSchema: z.ZodType<ServerMaskRequest> = raw_serverMaskRequestSchema;
export const serverMarkupRequestSchema: z.ZodType<ServerMarkupRequest> =
  raw_serverMarkupRequestSchema;
export const serverSecretRequestSchema: z.ZodType<ServerSecretRequest> =
  raw_serverSecretRequestSchema;
export const serverSecretRequestClosedSchema: z.ZodType<ServerSecretRequestClosed> =
  raw_serverSecretRequestClosedSchema;
export const serverActivitySnapshotSchema: z.ZodType<ServerActivitySnapshot> =
  raw_serverActivitySnapshotSchema;
export const serverActivityDeltaSchema: z.ZodType<ServerActivityDelta> =
  raw_serverActivityDeltaSchema;
export const serverMessageBlocksSchema: z.ZodType<ServerMessageBlocks> =
  raw_serverMessageBlocksSchema;
export const serverMessageLinksSchema: z.ZodType<ServerMessageLinks> = raw_serverMessageLinksSchema;
export const serverLocalExchangeResultSchema: z.ZodType<ServerLocalExchangeResult> =
  raw_serverLocalExchangeResultSchema;
export const serverRetryReceiptSchema: z.ZodType<ServerRetryReceipt> = raw_serverRetryReceiptSchema;
export const serverHandoffDraftSchema: z.ZodType<ServerHandoffDraft> = raw_serverHandoffDraftSchema;
export const serverHandoffReceiptSchema: z.ZodType<ServerHandoffReceipt> =
  raw_serverHandoffReceiptSchema;
export const serverAskAnswerReceiptSchema: z.ZodType<ServerAskAnswerReceipt> =
  raw_serverAskAnswerReceiptSchema;
export const serverPongSchema: z.ZodType<ServerPong> = raw_serverPongSchema;
export const inboxThreadSchema: z.ZodType<InboxThread> = raw_inboxThreadSchema;
export const inboxItemBaseSchema: z.ZodType<InboxItemBase> = raw_inboxItemBaseSchema;
export const inboxQueueItemSchema: z.ZodType<InboxQueueItem> = raw_inboxQueueItemSchema;
export const inboxActionItemSchema: z.ZodType<InboxActionItem> = raw_inboxActionItemSchema;
export const hygieneWorktreeDetailsReadSchema: z.ZodType<HygieneWorktreeDetailsRead> =
  raw_hygieneWorktreeDetailsReadSchema;
export const inboxItemSchema: z.ZodType<InboxItem> = raw_inboxItemSchema;
export const inboxChangeSchema: z.ZodType<InboxChange> = raw_inboxChangeSchema;
export const inboxSnapshotSchema: z.ZodType<InboxSnapshot> = raw_inboxSnapshotSchema;
export const clientDraftSaveAndSendSchema: z.ZodType<ClientDraftSaveAndSend> =
  raw_clientDraftSaveAndSendSchema;
export const draftSaveReceiptSchema: z.ZodType<ServerDraftSaveReceipt> = raw_draftSaveReceiptSchema;
export const inboxCatchUpSchema: z.ZodType<InboxCatchUp> = raw_inboxCatchUpSchema;
export const inboxDeltaSchema: z.ZodType<InboxDelta> = raw_inboxDeltaSchema;
export const conversationEvidenceSchema: z.ZodType<ConversationEvidence> =
  raw_conversationEvidenceSchema;
export const conversationCapabilitiesSchema: z.ZodType<ConversationCapabilities> =
  raw_conversationCapabilitiesSchema;
export const conversationDisclosureSchema: z.ZodType<ConversationDisclosure> =
  raw_conversationDisclosureSchema;
export const conversationVoiceSchema: z.ZodType<ConversationVoice> = raw_conversationVoiceSchema;
export const conversationProfileSchema: z.ZodType<ConversationProfile> =
  raw_conversationProfileSchema;
export const conversationProfilesSchema: z.ZodType<ConversationProfile[]> =
  raw_conversationProfilesSchema;
export const liveDefaultSchema: z.ZodType<LiveDefault> = raw_liveDefaultSchema;
export const serverLiveSettingsSchema: z.ZodType<ServerLiveSettings> = raw_serverLiveSettingsSchema;
export const voiceLiveSettingsSchema: z.ZodType<VoiceLiveSettings> = raw_voiceLiveSettingsSchema;
export const conversationPersonaRefSchema: z.ZodType<ConversationPersonaRef> =
  raw_conversationPersonaRefSchema;
export const livePersonaSummarySchema: z.ZodType<LivePersonaSummary> = raw_livePersonaSummarySchema;
export const livePersonaSchema: z.ZodType<LivePersona> = raw_livePersonaSchema;
export const livePersonaListResponseSchema: z.ZodType<LivePersonaListResponse> =
  raw_livePersonaListResponseSchema;
export const livePersonaProviderStatusSchema: z.ZodType<LivePersonaProviderStatus> =
  raw_livePersonaProviderStatusSchema;
export const livePersonaStatusSchema: z.ZodType<LivePersonaStatus> = raw_livePersonaStatusSchema;
export const voiceSettingsResponseSchema: z.ZodType<VoiceSettingsResponse> =
  raw_voiceSettingsResponseSchema;
export const serverLivePersonaSchema: z.ZodType<ServerLivePersona> = raw_serverLivePersonaSchema;
export const conversationAudioFormatSchema: z.ZodType<ConversationAudioFormat> =
  raw_conversationAudioFormatSchema;
export const conversationWireEventSchema: z.ZodType<ConversationWireEvent> =
  raw_conversationWireEventSchema;
export const conversationWorkReceiptSchema: z.ZodType<ConversationWorkReceipt> =
  raw_conversationWorkReceiptSchema;
export const conversationOutputRecordSchema: z.ZodType<ConversationOutputRecord> =
  raw_conversationOutputRecordSchema;
export const serverConversationOutputSchema: z.ZodType<ServerConversationOutput> =
  raw_serverConversationOutputSchema;
export const conversationLimitsSchema: z.ZodType<ConversationLimits> = raw_conversationLimitsSchema;
export const dialogueEvidenceSchema: z.ZodType<DialogueEvidence> = raw_dialogueEvidenceSchema;
export const dialogueRecordSchema: z.ZodType<DialogueRecord> = raw_dialogueRecordSchema;
export const dialoguePageSchema: z.ZodType<DialoguePage> = raw_dialoguePageSchema;
export const serverDialogueHistorySchema: z.ZodType<ServerDialogueHistory> =
  raw_serverDialogueHistorySchema;
export const serverConversationOpenedSchema: z.ZodType<ServerConversationOpened> =
  raw_serverConversationOpenedSchema;
export const serverConversationClosedSchema: z.ZodType<ServerConversationClosed> =
  raw_serverConversationClosedSchema;
export const serverConversationEventSchema: z.ZodType<ServerConversationEvent> =
  raw_serverConversationEventSchema;
export const serverConversationPermissionSchema: z.ZodType<ServerConversationPermission> =
  raw_serverConversationPermissionSchema;
export const serverToolResolutionSchema: z.ZodType<ServerToolResolution> =
  raw_serverToolResolutionSchema;
export const queuedFollowUpViewSchema: z.ZodType<QueuedFollowUpView> = raw_queuedFollowUpViewSchema;
export const serverSessionQueueSchema: z.ZodType<ServerSessionQueue> = raw_serverSessionQueueSchema;
export const serverFollowUpRefusedSchema: z.ZodType<ServerFollowUpRefused> =
  raw_serverFollowUpRefusedSchema;
export const serverFollowUpTextSchema: z.ZodType<ServerFollowUpText> = raw_serverFollowUpTextSchema;
export const serverChatRetiredSchema: z.ZodType<ServerChatRetired> = raw_serverChatRetiredSchema;
export const sessionAttachmentReadsResponseSchema: z.ZodType<SessionAttachmentReadsResponse> =
  raw_sessionAttachmentReadsResponseSchema;
export const serverAttachmentReadSchema: z.ZodType<ServerAttachmentRead> =
  raw_serverAttachmentReadSchema;
export const serverUsageSchema: z.ZodType<ServerUsage> = raw_serverUsageSchema;
export const serverTurnJournalSchema: z.ZodType<ServerTurnJournal> = raw_serverTurnJournalSchema;
export const serverMessageSchema: z.ZodType<ServerMessage> = raw_serverMessageSchema;
export const queueAddRequestSchema: z.ZodType<QueueAddRequest> = raw_queueAddRequestSchema;
export const queueAddResultSchema: z.ZodType<QueueAddResult> = raw_queueAddResultSchema;
export const hygieneReviewStateSchema: z.ZodType<HygieneReviewState> = raw_hygieneReviewStateSchema;
export const hygieneReviewReadSchema: z.ZodType<HygieneReviewRead> = raw_hygieneReviewReadSchema;
export const serverConversationWorkSchema: z.ZodType<ServerConversationWork> =
  raw_serverConversationWorkSchema;
