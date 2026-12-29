/** A receipt failure removes write access only to its checkout before worker launch. */
import {
  FAILED_CHECKOUT_REASON,
  failedCheckoutMasks,
  resolveWorkerProtection,
  workerProfile,
  type WorkerSandbox,
} from "@schlessera/brain-host-runtime/internal";
import type { GovernedStatus } from "@schlessera/brain-ui-sdk/protocol";

/** The governed status with the checkouts running turns see masked, and why (#4504). */
export function withRestrictedCheckouts<T extends Pick<GovernedStatus, "protectedPaths">>(
  governed: T,
  restricted: readonly string[],
): T {
  if (!restricted.length || !governed.protectedPaths) return governed;
  return {
    ...governed,
    protectedPaths: [
      ...governed.protectedPaths.filter((entry) => !restricted.includes(entry.path)),
      ...restricted.map((path) => ({
        path,
        mode: "mask_directory" as const,
        reason: FAILED_CHECKOUT_REASON,
      })),
    ],
  };
}

export function restrictFailedCheckouts(sandbox: WorkerSandbox, failed: readonly string[]): void {
  if (!failed.length) return;
  const original = sandbox.protection;
  const refused = (cause: unknown) =>
    new Error(
      `Checkout write restriction could not be prepared: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  let masks: ReturnType<typeof failedCheckoutMasks>;
  try {
    masks = failedCheckoutMasks(sandbox.brain, failed);
  } catch (error) {
    throw refused(error);
  }
  if (workerProfile(sandbox) !== "governed") {
    // A strict brain is read-only already, and may be strict because a
    // governed check fails. Only its writable workspace alias needs the masks.
    const others = (original?.paths ?? []).filter((path) => !failed.includes(path.rel));
    Object.assign(sandbox, {
      protection: { paths: [...others, ...masks], ancestors: original?.ancestors ?? [] },
    });
    return;
  }
  const resolved = resolveWorkerProtection(sandbox.brain, {
    paths: original?.paths.map((path) => path.rel) ?? [],
    appeared: (original?.paths ?? [])
      .filter((path) => path.mode === "mask_directory" || path.mode === "mask_file")
      .map((path) => path.rel),
    // A failed checkout may contain symlinks or aliases that cannot be safely
    // exposed read-only. Mask its complete subtree using the existing guard.
    failedCheckouts: failed,
    folderPaths: sandbox.retainedFolders,
    prepare: false,
  });
  const unmasked = failed.filter(
    (rel) =>
      !resolved.protection.paths.some((path) => path.rel === rel && path.mode === "mask_directory"),
  );
  if (resolved.reason || unmasked.length) throw refused(resolved.reason ?? unmasked.join(", "));
  // Keep the admitted sandbox identity: the governed hold and worker callers
  // share it. Re-resolving preserves the private folder qualification token.
  Object.assign(sandbox, { protection: resolved.protection });
}
