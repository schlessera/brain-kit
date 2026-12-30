/**
 * The public entry of the host runtime (#5256): the image-mask bridge tool.
 *
 * `handleRequestImageMask` lived on `@schlessera/brain-ui-sdk/server` until
 * the maintainer's ruling on #5256 (option A) moved it here with the runtime
 * it can call: a mask beside a scratch draft is checked with `git
 * check-ignore` in a sandboxed maintenance worker unless the host supplies
 * `MaintenanceHost.scratchIgnoreQuery`. Its behaviour did not change.
 *
 * @experimental Backend toolkit (#1399); may change before 1.0.
 */
export { handleRequestImageMask } from "./server/bridge-tools/mask.js";
export type { ImageMaskHandlerOptions } from "./server/bridge-tools/mask.js";

// Worker-execution and sandbox-policy helpers both shipped backends use
// (#5256): public toolkit of the host runtime, @experimental.
export {
  compileWorkerCommandPolicy,
  denyWorkerCommand,
  requestPolicyPermission,
  workerCommandPolicyNote,
  type CompiledWorkerCommandPolicy,
  type WorkerCommandPolicy,
  type WorkerCommandRule,
} from "./server/command-policy.js";
export { workerExecHelpers } from "./server/worker-exec-helpers.js";
export { workerProviderCredentials } from "./server/worker-provider-credentials.js";
export { workspaceWriteRefusal } from "./server/workspace-refusal.js";
export { RTK_WORKER_ENV } from "@schlessera/brain-ui-sdk/internal";

// What both shipped backends use to run an agent in the host's Linux worker
// (#2489): the same rule, for the rest of the worker's life. @experimental.
export {
  launchAgentWorker,
  launchAgentWorkerAsync,
  launchLimits,
  prepareWorkerSandbox,
  prepareWorkerSandboxAsync,
  requireWorkerHost,
  requireWorkerHostAsync,
  WORKER_SCRATCH,
} from "./server/worker-launcher.js";
export type { LaunchedWorker, WorkerStateHandle } from "./server/worker-launcher.js";
export {
  workerSandboxNote,
  workerSandboxWarnings,
  WORKER_XDG_DIRS,
} from "./server/worker-sandbox.js";
export type { WorkerNoteFacts, WorkerSandbox } from "./server/worker-sandbox.js";
export { reportStrandedWorkerCleanup, workerCleanupUnconfirmed } from "./server/worker-identity.js";
export { processCleanupReconciler } from "./server/cleanup-reconciler.js";
export type { CleanupNotice, CleanupReconciler } from "./server/cleanup-reconciler.js";
export { retainWorkerStartupView } from "./server/worker-startup-view.js";
export type { WorkerStartupView } from "./server/worker-startup-view.js";
export type { MaintenanceHost } from "./server/maintenance-worker.js";
export { createLimitTracker, workerNoteLimits } from "./server/worker-limits.js";
export { processStateLedger } from "./server/worker-state-budget.js";
export type { Reservation } from "./server/worker-state-budget.js";
export { outputStagingLimit, resolveTurnTempLimits } from "./server/worker-state-limits.js";
export {
  createTurnTempPressure,
  createTurnTempPromoter,
  turnTempLimit,
  TURN_TEMP_ROOT,
} from "./server/worker-turn-temp.js";
export {
  TURN_TEMP_LEFT_FACT,
  turnTempLeftFact,
  turnTempLeftovers,
} from "./server/worker-turn-temp-leftovers.js";
export { prepareNativeWorkerOutput } from "./server/worker-native-output.js";
export type { PreparedWorkerOutput } from "./server/worker-native-output.js";
export { NativeFileVersions } from "./server/native-file-versions.js";

// The model provider relay and the outward-action gate of a governed turn.
export {
  ANTHROPIC_INFERENCE_ROUTES,
  INFERENCE_PLACEHOLDER,
  InferenceRefusalEvidence,
  inferenceRefusalText,
  startInferenceRelay,
  WORKER_INFERENCE_SOCKET,
} from "./server/inference-relay.js";
export type {
  InferenceRelay,
  InferenceRelayEvent,
  InferenceRelayForwarding,
} from "./server/inference-relay.js";
export { WORKER_EGRESS_DIR } from "./server/egress-proxy.js";
export {
  commitOutwardPlan,
  observeOutwardPlan,
  OUTWARD_VOICE_REFUSAL,
  prepareOutwardPlan,
  workerOutwardNote,
} from "./server/outward-policy.js";
export type { OutwardPlan } from "./server/outward-policy.js";

// Removing a session's native history.
export {
  combineRemovalOutcomes,
  createSessionRetirement,
  ownedNames,
  removeMetadataFile,
  removeOwnedArtifact,
} from "./server/native-history-removal.js";
export type { SessionRetirement } from "./server/native-history-removal.js";
export { nativeObservationIdentity } from "./server/native-observation-storage.js";

// What the host runtime shares with one backend (#6814): the rest of what a
// backend needs to run, watch and recover a worker as the host does.
// @experimental.
export {
  restrictedReadPaths,
  WorkerHostError,
  WorkerResourceLimitError,
} from "./server/worker-launcher.js";
export { WORKER_EMPTY_HOME } from "./server/worker-xdg.js";
export { WORKER_AREA_ROOT, WORKER_STATE, WORKER_TMP_MOUNT_ROOTS } from "./server/worker-sandbox.js";
export {
  consumeWorkerHostQualification,
  invalidateWorkerHostOnLaunchFailure,
  invalidateWorkerHostQualification,
  recordWorkerHostLaunchProbeFailure,
} from "./server/worker-host-handoff.js";
export type {
  WorkerHostLaunchFailureOptions,
  WorkerHostQualificationConsumeExpectation,
} from "./server/worker-host-handoff.js";
export { privateStateRefusalOf } from "./server/worker-private-state.js";
export type {
  WorkerPrivateStateError,
  WorkerPrivateStateReason,
} from "./server/worker-private-state.js";
export type { NamespaceExposure } from "./server/namespace-qualification.js";
export { limitFailureMessage } from "./server/worker-limits.js";
export {
  mib,
  resolveWorkerStateLimits,
  WORKER_STATE_BYTES_ENV,
} from "./server/worker-state-limits.js";
export {
  prepareRecoveredWorkerFiles,
  recoveredWorkerFile,
  recoveredWorkerFiles,
} from "./server/worker-identity-reader.js";
export { createWorkerFileObserver } from "./server/worker-file-observer.js";
export { nativeStartupCheckpoint } from "./server/worker-startup-view.js";
export type { NativeCheckpoint } from "./server/native-brain-manager-protocol.js";
export { unconfinedLimitsPlan } from "./server/unconfined-worker.js";
export { rewriteWorkerRtk } from "./server/worker-rtk.js";
export { egressBootstrapEntry } from "./server/egress-proxy.js";

// The types those signatures are made of, by name.
export type { RetainedCleanup } from "./server/cleanup-reconciler.js";
export type { CompiledRule } from "./server/command-policy.js";
export type {
  EgressDestinationPolicy,
  EgressProxyOptions,
  EgressRecipientAuthority,
  EgressRecord,
} from "./server/egress-proxy.js";
export type {
  InferenceRefusalClaim,
  InferenceRelayOperation,
  InferenceRelayOptions,
} from "./server/inference-relay.js";
export type { NativeFileVersion } from "./server/native-file-versions.js";
export type { RemovalRun, SessionRetirementOptions } from "./server/native-history-removal.js";
export type { NativeObservationStorage } from "./server/native-observation-storage.js";
export type { Controller, WorkerCgroupHost } from "./server/worker-cgroup.js";
export type { ObservedWorkerFile, WorkerFileArea } from "./server/worker-file-observer.js";
export type {
  MaintenanceEnvelope,
  PrepareWorkerSandboxOptions,
  RestrictedEnvelope,
  WorkerHostProbe,
  WorkerHostProbeOptions,
  WorkerLaunch,
} from "./server/worker-launcher.js";
export type {
  RlimitName,
  WorkerLimitHit,
  WorkerLimitReport,
  WorkerLimitsPlan,
  WorkerResourceLimits,
} from "./server/worker-limits.js";
export type { ScratchGit } from "./server/worker-sandbox.js";
export type { WorkerOutputStorage } from "./server/worker-native-output.js";
export type { StateLedger } from "./server/worker-state-budget.js";
export type { LimitsInput } from "./server/worker-state-limits.js";
export type {
  TurnTempLeftoverOptions,
  TurnTempLeftovers,
} from "./server/worker-turn-temp-leftovers.js";
export type {
  TurnTempPromoterOptions,
  TurnTempPromotionCandidate,
  TurnTempPromotionGate,
  TurnTempPromotionRecord,
} from "./server/worker-turn-temp.js";
export type {
  EgressChargeFailure,
  EgressChargeResult,
  EgressFailureReason,
  EgressOperationTerminal,
  EgressRefusal,
  InferenceTimingMark,
  InferenceUsage,
  MaintenanceTempDomain,
  OutwardActionKind,
  OutwardClassification,
  ProtectedWorkerPath,
  TurnTempSpace,
  VisibleOutwardAction,
  WorkerArea,
  WorkerAreaName,
  WorkerDataTree,
  WorkerHome,
  WorkerHostQualificationHandoff,
  WorkerMount,
  WorkerNoteLimit,
  WorkerOutwardRule,
  WorkerProfile,
  WorkerProtection,
  WorkerProviderMasks,
  WorkerSessionTaint,
  WorkerStartupStorage,
  WorkerStateLimits,
} from "@schlessera/brain-ui-sdk/internal";
