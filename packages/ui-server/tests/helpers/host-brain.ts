/**
 * The brain directory of a host a test builds (#2815). A host without a
 * `brainPath` falls back to the working directory, so its real worker probe
 * writes its sentinel into the checkout, where a cancelled run leaves it.
 *
 * Each call makes an empty directory under the HOME the test preload gave this
 * process, and goes with it, so a shared helper can call this too. The offline
 * guard refuses a probe inside the checkout (`REPOSITORY_PROBE`,
 * `scripts/test-network-guard.ts`).
 */
import { mkdtempSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const hostBrain = (): string => mkdtempSync(join(homedir(), "odysseus-brain-"));
