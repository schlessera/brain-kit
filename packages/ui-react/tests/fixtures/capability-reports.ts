import type {
  CapabilityEntry,
  CapabilityId,
  CapabilityReport,
} from "@schlessera/brain-ui-sdk/protocol";

import captured from "./capability-reports.json" with { type: "json" };

/**
 * What the real server answered on `/api/status` in each mode (#3139):
 * `hosted` from `createApp` with the test native manager, `localPreTrust` from
 * an untrusted local repository, and `localTrusted` from a trusted one on a
 * host that refuses namespaces. Only the times and the opaque identities were
 * replaced. `packages/ui-server/tests/capability-report.test.ts` holds the
 * rows to the live server's.
 */
export const CAPTURED = captured as unknown as Record<
  "hosted" | "localPreTrust" | "localTrusted",
  CapabilityReport
>;

type Change = Partial<Omit<CapabilityEntry, "id">>;

/** A copy of a captured report with some rows changed, as a newer generation. */
export function report(
  from: keyof typeof CAPTURED,
  changes: Partial<Record<CapabilityId, Change>> = {},
  more: Partial<CapabilityReport> = {},
): CapabilityReport {
  const base = structuredClone(CAPTURED[from]);
  return {
    ...base,
    capabilities: base.capabilities.map((entry) => ({ ...entry, ...changes[entry.id] })),
    ...more,
  };
}

/** The hosted report of a host that has every control: nothing is reduced. */
export const fullHosted = (): CapabilityReport => {
  const base = structuredClone(CAPTURED.hosted);
  return {
    ...base,
    limited: { active: false, capabilityIds: [], asOf: null },
    capabilities: base.capabilities.map(({ reason: _reason, remedy: _remedy, ...entry }) => ({
      ...entry,
      availability: "available",
      guarantee:
        entry.guarantee.strength === "none"
          ? { ...entry.guarantee, strength: "kernel" }
          : entry.guarantee,
    })),
  };
};
