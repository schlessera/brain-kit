/**
 * An outside author's view of the worker toolkit (#2489): everything here
 * comes from ordinary package entries. It is only typechecked: against the
 * sources with the other tests, and against the packed declarations by
 * `scripts/checks/check-dist-types.ts`.
 */
import * as worker from "@schlessera/brain-host-runtime/worker";
import * as runtime from "@schlessera/brain-host-runtime";
import type {
  EgressOperationTerminal,
  InferenceRelay,
  InferenceRelayEvent,
  InferenceRelayOperation,
  InferenceRelayOptions,
  LaunchedWorker,
  NativeCheckpoint,
  PreparedWorkerOutput,
  PrepareWorkerSandboxOptions,
  WorkerLaunch,
  WorkerLimitReport,
  WorkerSandbox,
  WorkerStartupView,
  WorkerStateHandle,
} from "@schlessera/brain-host-runtime";
import * as sdk from "@schlessera/brain-ui-sdk/server";

/** The runtime values of the shared-helper inventory in #2489, at their owning entries. */
export const inventory = {
  ANTHROPIC_INFERENCE_ROUTES: runtime.ANTHROPIC_INFERENCE_ROUTES,
  INFERENCE_PLACEHOLDER: runtime.INFERENCE_PLACEHOLDER,
  NativeFileVersions: runtime.NativeFileVersions,
  OUTWARD_VOICE_REFUSAL: runtime.OUTWARD_VOICE_REFUSAL,
  RTK_WORKER_ENV: runtime.RTK_WORKER_ENV,
  WORKER_INFERENCE_SOCKET: runtime.WORKER_INFERENCE_SOCKET,
  WORKER_SCRATCH: runtime.WORKER_SCRATCH,
  WORKER_XDG_DIRS: runtime.WORKER_XDG_DIRS,
  compileWorkerCommandPolicy: runtime.compileWorkerCommandPolicy,
  createLimitTracker: runtime.createLimitTracker,
  createTurnTempPressure: runtime.createTurnTempPressure,
  createTurnTempPromoter: runtime.createTurnTempPromoter,
  denyWorkerCommand: runtime.denyWorkerCommand,
  describeClient: sdk.describeClient,
  launchAgentWorker: runtime.launchAgentWorker,
  launchLimits: runtime.launchLimits,
  observeOutwardPlan: runtime.observeOutwardPlan,
  outputStagingLimit: runtime.outputStagingLimit,
  prepareNativeWorkerOutput: runtime.prepareNativeWorkerOutput,
  prepareOutwardPlan: runtime.prepareOutwardPlan,
  prepareWorkerSandbox: runtime.prepareWorkerSandbox,
  processCleanupReconciler: runtime.processCleanupReconciler,
  promptPrefixFingerprint: sdk.promptPrefixFingerprint,
  reportStrandedWorkerCleanup: runtime.reportStrandedWorkerCleanup,
  requestPolicyPermission: runtime.requestPolicyPermission,
  requireWorkerHost: runtime.requireWorkerHost,
  resolveTurnTempLimits: runtime.resolveTurnTempLimits,
  retainWorkerStartupView: runtime.retainWorkerStartupView,
  sessionPromptContext: sdk.sessionPromptContext,
  sessionReplay: sdk.sessionReplay,
  startInferenceRelay: runtime.startInferenceRelay,
  turnTempLimit: runtime.turnTempLimit,
  workerCleanupUnconfirmed: runtime.workerCleanupUnconfirmed,
  workerCommandPolicyNote: runtime.workerCommandPolicyNote,
  workerNoteLimits: runtime.workerNoteLimits,
  workerOutwardNote: runtime.workerOutwardNote,
  workerSandboxNote: runtime.workerSandboxNote,
  workerSandboxWarnings: runtime.workerSandboxWarnings,
};

/** The runtime values #6814 moved off `/internal`, at their owning entries. */
export const migrated = {
  WORKER_AREA_ROOT: runtime.WORKER_AREA_ROOT,
  WORKER_EMPTY_HOME: runtime.WORKER_EMPTY_HOME,
  WORKER_STATE: runtime.WORKER_STATE,
  WORKER_STATE_BYTES_ENV: runtime.WORKER_STATE_BYTES_ENV,
  WORKER_TMP_MOUNT_ROOTS: runtime.WORKER_TMP_MOUNT_ROOTS,
  WorkerHostError: runtime.WorkerHostError,
  WorkerResourceLimitError: runtime.WorkerResourceLimitError,
  consumeWorkerHostQualification: runtime.consumeWorkerHostQualification,
  createWorkerFileObserver: runtime.createWorkerFileObserver,
  egressBootstrapEntry: runtime.egressBootstrapEntry,
  invalidateWorkerHostOnLaunchFailure: runtime.invalidateWorkerHostOnLaunchFailure,
  invalidateWorkerHostQualification: runtime.invalidateWorkerHostQualification,
  limitFailureMessage: runtime.limitFailureMessage,
  mib: runtime.mib,
  nativeStartupCheckpoint: runtime.nativeStartupCheckpoint,
  prepareRecoveredWorkerFiles: runtime.prepareRecoveredWorkerFiles,
  privateStateRefusalOf: runtime.privateStateRefusalOf,
  recordWorkerHostLaunchProbeFailure: runtime.recordWorkerHostLaunchProbeFailure,
  recoveredWorkerFile: runtime.recoveredWorkerFile,
  recoveredWorkerFiles: runtime.recoveredWorkerFiles,
  resolveWorkerStateLimits: runtime.resolveWorkerStateLimits,
  restrictedReadPaths: runtime.restrictedReadPaths,
  rewriteWorkerRtk: runtime.rewriteWorkerRtk,
  HostCredentialExclusionError: sdk.HostCredentialExclusionError,
  WORKER_PROVIDER_CREDENTIAL_ENV: sdk.WORKER_PROVIDER_CREDENTIAL_ENV,
  acquireHostCredentialExclusion: sdk.acquireHostCredentialExclusion,
  canonicalModelId: sdk.canonicalModelId,
  classifyOutwardCall: sdk.classifyOutwardCall,
  isMcpTimingServerName: sdk.isMcpTimingServerName,
  outwardAdmissionRefusal: sdk.outwardAdmissionRefusal,
  turnTempSpace: sdk.turnTempSpace,
};

/** Reads the snapshot a live view was mounted from, without the host's manager. */
export function snapshotOf(view: WorkerStartupView): NativeCheckpoint {
  return runtime.nativeStartupCheckpoint(view);
}

/** One turn in the host's worker, as a third backend would write it. */
export async function runTurn(options: {
  brain: string;
  sandbox: PrepareWorkerSandboxOptions;
  view: WorkerStartupView;
  relay: Pick<InferenceRelayOptions, "upstream" | "credentials">;
  command: readonly string[];
  observe: (event: InferenceRelayEvent) => void;
}): Promise<{ note: string; code: number; limits: WorkerLimitReport }> {
  await runtime.requireWorkerHostAsync(options.brain);
  const sandbox: WorkerSandbox = await runtime.prepareWorkerSandboxAsync(
    options.brain,
    options.sandbox,
  );
  const startupView = runtime.retainWorkerStartupView(options.view);
  const output: PreparedWorkerOutput = await runtime.prepareNativeWorkerOutput(options.brain, {
    startupView,
  });
  const relay: InferenceRelay = runtime.startInferenceRelay({
    ...options.relay,
    routes: runtime.ANTHROPIC_INFERENCE_ROUTES,
    observe: options.observe,
  });
  try {
    const launch: WorkerLaunch = {
      brainPath: options.brain,
      startupView,
      preparedOutput: output,
      command: options.command,
      env: { ...worker.RTK_WORKER_ENV, API_KEY: runtime.INFERENCE_PLACEHOLDER },
      sandbox,
    };
    const child: LaunchedWorker = await runtime.launchAgentWorkerAsync({
      ...launch,
      limits: runtime.launchLimits(launch),
    });
    const temp: WorkerStateHandle | undefined = child.turnTemp;
    const code = await child.exited;
    await output.publish();
    await temp?.closeAsync();
    return { note: runtime.workerSandboxNote(sandbox), code, limits: child.limitReport() };
  } finally {
    relay.stop();
    await output.cleanup();
  }
}

/** Ends one relayed provider request the way the backend's own transport did. */
export function endOperation(
  operation: InferenceRelayOperation,
  { outcome, reason }: Pick<EgressOperationTerminal, "outcome" | "reason">,
): void {
  operation.finish(outcome, reason);
}

/** Keeps a failed launch's charge until its cleanup is confirmed, under this backend's own id. */
export function keepCharge(
  charge: { bytes: number; turnTempBytes: number; release(): void },
  error: unknown,
): void {
  if (!runtime.workerCleanupUnconfirmed(error)) charge.release();
  else if (error.close)
    runtime.processCleanupReconciler().retain(
      {
        bytes: charge.bytes,
        turnTempBytes: charge.turnTempBytes,
        close: error.close,
        release: () => charge.release(),
      },
      error,
    );
  else runtime.reportStrandedWorkerCleanup("odyssey", charge, error);
}

/** Inside the worker, the lean entry is enough. */
export const pressure = worker.createTurnTempPressure(1024, "turn_temp");
export const inside = {
  data: worker.WORKER_DATA_ROOT,
  scratch: worker.WORKER_SCRATCH,
  temp: worker.TURN_TEMP_ROOT,
  transport: worker.WORKER_EGRESS_TRANSPORT_ENV,
};
