import { statSync } from "node:fs";
import { resolve } from "node:path";
import { binModeProblems } from "../bin-modes.ts";
import { createFingerprintMemo, inputFingerprint, isFresh } from "../build-fingerprint.ts";
import { selectBuildPackages } from "../publishable-packages.ts";

const REQUIRED_STYLESHEETS = [
  "packages/ui-kit/dist/styles.css",
  "packages/ui-react/dist/styles.css",
] as const;

/** Verify that required built stylesheets exist and are non-empty regular files. */
export function verifyCaptureStylesheets(root: string): void {
  const missing: string[] = [];
  for (const rel of REQUIRED_STYLESHEETS) {
    try {
      const info = statSync(resolve(root, rel));
      if (!info.isFile() || info.size === 0) missing.push(`${rel} (empty or not a regular file)`);
    } catch {
      missing.push(`${rel} (missing)`);
    }
  }
  if (missing.length) {
    throw new Error(
      `Built capture stylesheets are missing or invalid: ${missing.join(", ")}. Run bun run build or unpack workspace-build.tar first.`,
    );
  }
}

/**
 * Fail closed when `BRAIN_CAPTURE_PREBUILT=1` asks captures to reuse an
 * unpacked shared `workspace-build.tar` instead of running `bun run build`.
 */
export function verifyPrebuiltWorkspace(root: string): void {
  const packages = selectBuildPackages(root);
  const memo = createFingerprintMemo();
  const stale: string[] = [];
  for (const pkg of packages) {
    const inputs = inputFingerprint(root, pkg.dir, undefined, memo);
    if (!isFresh(root, pkg.dir, inputs)) stale.push(`packages/${pkg.dir}`);
  }
  const bins = binModeProblems(root);
  if (stale.length || bins.length) {
    const details = [
      ...(stale.length ? [`stale or missing packages: ${stale.join(", ")}`] : []),
      ...(bins.length ? [`bin mode problems: ${bins.join("; ")}`] : []),
    ];
    throw new Error(
      `Prebuilt workspace build is incomplete or stale (${details.join("; ")}); refusing to skip bun run build`,
    );
  }
  verifyCaptureStylesheets(root);
}
