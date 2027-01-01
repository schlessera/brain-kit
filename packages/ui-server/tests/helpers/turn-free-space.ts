/** Capacity prerequisite for fixtures whose real turns must stay running (#2394). */
import { SCOPE_FREE_BYTES } from "../../src/brain/turn-scope.js";
import {
  readDisk,
  readFilesystem,
  type QuotaReading,
  type Statfs,
} from "../../../../scripts/ci-disk.js";

/** What moves the fixture's brain to other storage: TMPDIR, or the checkout for a brain that cannot be in a temp area. */
export type TurnFixtureStorage = "TMPDIR" | "checkout";

const REMEDY: Record<TurnFixtureStorage, { quota: string; filesystem: string }> = {
  TMPDIR: {
    quota: "Point TMPDIR at owned, adequately provisioned storage.",
    filesystem: "Point TMPDIR at a sufficiently provisioned filesystem with more free space.",
  },
  checkout: {
    quota:
      "Run from a checkout on owned, adequately provisioned storage; TMPDIR does not move this brain.",
    filesystem:
      "Run from a checkout on a filesystem with more free space; TMPDIR does not move this brain.",
  },
};

export class TurnFixtureFreeSpaceError extends Error {
  constructor(
    readonly brainPath: string,
    readonly availableBytes: number,
    readonly requiredBytes: number,
    readonly quota?: QuotaReading,
    storage: TurnFixtureStorage = "TMPDIR",
  ) {
    super(
      quota
        ? `Turn fixture brain at ${JSON.stringify(brainPath)} has ${availableBytes} bytes of per-user quota headroom ` +
            `(limit ${quota.limitBytes}, used ${quota.usedBytes} by every process of this user; df does not show it); ` +
            `requires at least ${requiredBytes} bytes (max(5% of total, ${SCOPE_FREE_BYTES} bytes)). ` +
            REMEDY[storage].quota
        : `Turn fixture brain filesystem at ${JSON.stringify(brainPath)} has ${availableBytes} available bytes; ` +
            `requires at least ${requiredBytes} bytes (max(5% of total, ${SCOPE_FREE_BYTES} bytes)). ` +
            REMEDY[storage].filesystem,
    );
    this.name = "TurnFixtureFreeSpaceError";
  }
}

/** Check the brain itself; TMPDIR may contain a brain mounted on another filesystem.
 * Available bytes are the smaller of statfs available and this user's quota
 * headroom there (#4017); the error names the quota when it is the limit. */
export function requireTurnFreeSpace(
  brainPath: string,
  statfs: Statfs = readFilesystem,
  storage: TurnFixtureStorage = "TMPDIR",
): void {
  const reading = readDisk(brainPath, statfs);
  const required = Math.max(reading.totalBytes * 0.05, SCOPE_FREE_BYTES);
  if (reading.availableBytes < required) {
    const quotaBound =
      reading.quota !== undefined && reading.availableBytes === reading.quota.headroomBytes;
    throw new TurnFixtureFreeSpaceError(
      brainPath,
      reading.availableBytes,
      required,
      quotaBound ? reading.quota : undefined,
      storage,
    );
  }
}
