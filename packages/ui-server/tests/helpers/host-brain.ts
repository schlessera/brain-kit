/**
 * The brain directory of a host a test builds (#2815). A host without a
 * `brainPath` falls back to the working directory, so its real worker probe
 * writes its sentinel into the checkout, where a cancelled run leaves it.
 *
 * Each call makes an empty directory in the storage the test preload owns, and
 * goes with it, so a shared helper can call this too. A fixture program without
 * that preload gives its host a directory it removes itself. The offline guard
 * refuses a probe inside the checkout (`REPOSITORY_PROBE`,
 * `scripts/test-network-guard.ts`).
 */
import { testHomeDirectory } from "../../../../scripts/test-home";

export const hostBrain = (): string => testHomeDirectory("odysseus-brain-");
