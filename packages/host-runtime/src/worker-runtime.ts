/**
 * The lean worker-side entry (`@schlessera/brain-host-runtime/worker`): what a
 * backend's code inside the worker needs, without the host's launcher, relay
 * and sandbox modules, which would slow every worker's boot (#6300).
 *
 * @experimental Backend toolkit (#2489); may change before 1.0.
 */
export {
  createTurnTempPressure,
  WORKER_DATA_ROOT,
  WORKER_EGRESS_TRANSPORT_ENV,
  WORKER_INFERENCE_DIR,
  WORKER_INFERENCE_SOCKET,
  WORKER_SCRATCH,
} from "./server/worker-constants.js";
export {
  NativeFileVersions,
  nativeFileVersion,
  type NativeFileVersion,
} from "./server/native-file-versions.js";
export {
  RTK_WORKER_ENV,
  TURN_TEMP_ROOT,
  type TurnTempSpace,
} from "@schlessera/brain-ui-sdk/internal";
