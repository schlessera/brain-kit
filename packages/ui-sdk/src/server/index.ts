export type {
  AgentBackend,
  BackendBridge,
  InputSafetyAdmissionView,
  InputSafetyAdmissionCheck,
  InputSafetyDispatchTicket,
  InputSafetyOutputStatus,
  ToolDispatchAdmission,
  BackendActivityEvent,
  ActivityQuery,
  ActivityQueryResult,
  BackendCapabilities,
  StartTurnRequest,
  DeploymentCapability,
  AutonomousTurnOptions,
  CompletedAutonomousToolCall,
  FollowUpRequest,
  SessionHistoryRemovalRequest,
  SessionHistoryRemovalOutcome,
  SessionHistoryRemovalResult,
  PermissionDecision,
  PermissionRequest,
  GooglePermissionRequest,
  NetworkCardController,
  AskUserResult,
  AskUserListResult,
  AskUserRankResult,
  AskUserFormResult,
  AskDeferredResult,
  AskOptions,
  LocationFix,
  SubscriptionAuthAction,
  UnavailableProfile,
  TurnTempPromotionRefusal,
} from "./backend.js";
export {
  DEPLOYMENT_CAPABILITIES,
  UNNAMED_DEPLOYMENT_CAPABILITIES,
  BackendBusyError,
  BackendRequestError,
  FastOutputUnavailableError,
  admitToolDispatch,
  assertTurnPosture,
  isCompletedAutonomousToolCall,
} from "./backend.js";
export {
  SUBSCRIPTION_AUTH_INSTRUCTIONS,
  SUBSCRIPTION_RELOGIN_PROCEDURE,
  subscriptionAuthAction,
} from "../protocol.js";

export type {
  BackendLogFn,
  BackendProfileDeclaration,
  BackendProfileError,
  BackendProfileParseResult,
  BackendProfileSchemaContext,
  BackendProfileSchema,
  BackendSettingsReaders,
  BackendSettingsHooks,
  BackendModelSourceState,
  BackendModelSource,
  BackendModuleContext,
  ResolvedBackendModule,
  BackendModuleResolution,
  BackendModule,
  BackendRuntimeReport,
} from "./backend-module.js";
export { BackendProfileConfigError, defineBackendModule } from "./backend-module.js";

export type { ExecWrapperConfig, KillableProcess, WrappedKillOptions } from "./exec-wrapper.js";
export { safeStartupTiming } from "./startup-timing.js";
export { textOfParts, textParts } from "./content-text.js";
export { hostRefusalMessage } from "./host-refusal.js";
export { setNativeMessageIdentity } from "./native-message-identity.js";
export { autonomousYieldLatch, isSessionUuid, usageTokenCount } from "./turn-rules.js";
export { killWrapped } from "./exec-wrapper.js";

export { probeVersionCommand, VERSION_PROBE_TIMEOUT_MS } from "./version-probe.js";
export type { VersionProbeOptions, VersionProbeResult } from "./version-probe.js";

export type { WriteLock } from "./write-lock.js";
export { createWriteLock } from "./write-lock.js";

export type { KeyedLock, KeyedLockAcquireOptions } from "./keyed-lock.js";
export { createKeyedLock, LockBusyError } from "./keyed-lock.js";

export type { SpeechProvider, SpeechSession, SavedAudioTranscription } from "./speech.js";
export { defineSpeechProvider, SpeechTranscriptionError } from "./speech.js";

export type {
  ConversationResync,
  ConversationGuidance,
  ConversationOrientation,
  ConversationPersona,
  ConversationTaskRef,
  ConversationHistoryEnvelope,
  HistoricalItem,
  HistoricalResultRef,
  HistoryGapReason,
  ConversationScope,
  ConversationWorkRef,
  ConversationWorkResult,
  LiveConversationAudioChunk,
  LiveConversationEvent,
  LiveConversationOpenOptions,
  LiveConversationProvider,
  LiveConversationSession,
} from "./conversation.js";
export {
  assertLiveConversationProvider,
  assertLiveConversationSession,
  defineLiveConversationProvider,
  parseLiveConversationEvent,
} from "./conversation.js";

export { BRAIN_UI_SYSTEM_PROMPT_APPEND, buildSystemPromptAppend } from "./system-prompt.js";
export type { SurfaceTools, ExecutionBrief } from "./system-prompt.js";

export type { WebSearchBrief } from "./web-search.js";

export type {
  CompiledConfirmPattern,
  ConfirmPattern,
  ConfirmPatternSource,
} from "./confirm-patterns.js";
export { compileConfirmPatterns } from "./confirm-patterns.js";

export type {
  ToolPermissionDecisionInput,
  ToolPermissionApproval,
  CreateToolPermissionRequestInput,
  EditedApprovalCheckInput,
  RequestToolPermissionOptions,
} from "./permission-gate.js";
export {
  checkEditedApproval,
  decideToolPermission,
  createToolPermissionRequest,
  requestToolPermission,
} from "./permission-gate.js";

// The shared backend toolkit (#1399): every helper both shipped backends use
// to give the host the same behavior and security posture. Each declaration
// is tagged `@experimental` until 1.0; see
// docs/decisions/backend-authoring-toolkit.md for the inventory.
export {
  handleApifyTool,
  handleGithubTool,
  handleGoogleTool,
  formatAttachmentRead,
  handleReadAttachment,
  handleAskUser,
  handleAskUserForm,
  handleAskUserList,
  handleAskUserRank,
  askAnswerBody,
  type DeferredAnswer,
  handleGetCurrentLocation,
  handleQueryActivity,
  handleInboxTool,
  handleReferenceTool,
  handleComputeTool,
  handleRequestImageMarkup,
  handleRequestSecret,
  handleScheduleTool,
  handleShowBlock,
  handleTurnTemp,
  handleWebTool,
} from "./bridge-tools/index.js";
export type {
  LocationHandlerOptions,
  InboxToolName,
  ReferenceToolName,
  TurnTempPurgeRecord,
} from "./bridge-tools/index.js";
export type { TurnTempAccess } from "./turn-temp-access.js";
export { BRIDGE_TOOL_POSTURE } from "../tool-contracts/bridge.js";
export {
  BRIDGE_TOOL_HANDLERS,
  bridgeToolAvailabilityRefusal,
  bridgeToolOutsideCapabilities,
  INTERACTIVE_BRIDGE_TOOLS,
  VISUAL_BRIDGE_TOOLS,
} from "./bridge-tool-availability.js";
export type { BridgeToolAvailabilityOptions, BridgeToolTurn } from "./bridge-tool-availability.js";
export {
  EXEC_KILLER_ENV,
  EXEC_WRAPPER_ENV,
  execWrapperSpawnOptions,
  validateExecWrapper,
  wrapCommand,
} from "./exec-wrapper.js";
export type { SubprocessEnvAudience } from "./subprocess-env.js";
export { filterSubprocessEnv, parseSubprocessEnvExtra } from "./subprocess-env.js";
export { BRAIN_LOCK_KEY, bashLockKey } from "./lock-keys.js";
export { bashCommand, DEFAULT_CONFIRM_BASH_PATTERNS } from "./confirm-patterns.js";
export { describeRetry, resolveThinkingLevel } from "../protocol-helpers.js";
export { assertLoadedSdk } from "./loaded-sdk.js";
export { rtkRewriteCommand } from "./rtk.js";

export type { ReverseGeocodeConfig, ReverseGeocodeResult } from "./reverse-geocode.js";
export { REVERSE_GEOCODE_ENV_VARS, resolveReverseGeocodeConfig } from "./reverse-geocode-env.js";
export type { ReverseGeocodeEnvVar } from "./reverse-geocode-env.js";
export { reverseGeocode } from "./reverse-geocode.js";

// The declarative half of the same tools — names, descriptions, input and
// payload schemas, prompt briefs. Server-side importers get both halves from
// this one module; the browser imports the contracts alone.
export * from "../tool-contracts/index.js";

export type {
  TranscriptStore,
  RecoverableTranscriptStore,
  TranscriptDiagnostic,
  TranscriptFailure,
  TranscriptRecoveryProvenance,
  TranscriptRecord,
  TranscriptMetaRecord,
  TranscriptMessageRecord,
} from "./transcript-store.js";
export {
  createTranscriptStore,
  TranscriptCorruptionError,
  TranscriptRecoveryError,
} from "./transcript-store.js";

export * from "../protocol.js";

export { assertVersionRequirements, validateVersionMinimum } from "./version-requirements.js";
export type {
  BackendVersionRequirements,
  VersionRequirement,
  VersionRequirementCheck,
} from "./version-requirements.js";

export { brainApplicationInput, BRAIN_APPLICATION_MAX_BYTES } from "./brain-application.js";
export type {
  BrainApplicationInput,
  BrainApplicationOperation,
  BrainApplicationResult,
  BrainApplicationPolicy,
} from "./brain-application.js";
export {
  BRAIN_APPLICATION_TOOLS,
  BRAIN_APPLICATION_DESCRIPTIONS,
  brainApplicationPolicyFor,
} from "./brain-application.js";
export {
  brainReadBaseInput,
  brainReadBaseResult,
  BRAIN_READ_BASE_DESCRIPTION,
  BRAIN_READ_BASE_PAGE_CHARS,
} from "./brain-read-base.js";
export type {
  BrainReadBaseInput,
  BrainReadBaseResult,
  BrainReadBaseWhole,
  BrainReadBasePage,
} from "./brain-read-base.js";

export { BRAIN_MASK_MAX_BYTES, type BrainMaskInput } from "./brain-mask.js";
export {
  BRAIN_MARKUP_CLOSED,
  BRAIN_MARKUP_DIR,
  BRAIN_MARKUP_MAX_BYTES,
  BRAIN_MARKUP_MAX_NOTES,
  BRAIN_MARKUP_MAX_PIXELS,
  BRAIN_MARKUP_NOTE_MAX_CHARS,
  BRAIN_MARKUP_SOURCE_MAX_BYTES,
} from "./brain-markup.js";

// Shared backend primitives both shipped backends use (#5256, under
// docs/decisions/backend-authoring-toolkit.md): public toolkit, @experimental.
export { describeClient } from "./system-prompt.js";
export { promptPrefixFingerprint } from "./prompt-fingerprint.js";
export {
  sessionPromptContext,
  sessionPromptContextLocation,
  type SessionPromptFacts,
  type SessionPromptResent,
} from "./session-prompt-context.js";
export {
  formatSendTime,
  sendTimeNews,
  SEND_TIME_FACT,
  SEND_TIME_GAP_MS,
  type SendTimeMark,
  type TurnSendTime,
} from "./send-time.js";
export { sessionReplay, sessionReplayLocation } from "./session-replay.js";
export { projectConversationGuidance } from "./interaction-guidance.js";
export {
  outwardAdmissionRefusal,
  readAdmissionSafety,
  reportSafetyRefusal,
  SAFETY_ADMISSION_REFUSALS,
  safetyAdmissionRefusal,
  safetyAdmissionRefusalCause,
  STALE_SAFETY_ADMISSION,
  toolAdmissionSafety,
  type SafetyAdmissionCause,
  type AdmissionSafety,
  type AdmissionSafetySnapshot,
} from "./admission-safety.js";
export {
  AGENT_INFERENCE_CREDENTIAL_ENV,
  WORKER_PROVIDER_CREDENTIAL_ENV,
} from "./subprocess-env.js";

// What the SDK or the host shares with one backend (#6814). @experimental.
export { canonicalModelId, isMcpTimingServerName } from "../protocol-helpers.js";
export {
  acquireHostCredentialExclusion,
  HostCredentialExclusionError,
  type HostCredentialDomain,
} from "./credential-exclusion.js";
export { turnTempSpace, type TurnTempSpace } from "./turn-temp-access.js";
export {
  classifyOutwardCall,
  type OutwardActionKind,
  type OutwardClassification,
  type VisibleOutwardAction,
} from "./outward-actions.js";
