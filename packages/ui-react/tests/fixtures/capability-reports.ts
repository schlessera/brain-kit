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
 * replaced. `packages/ui-server/tests/capability-report.test.ts` and
 * the local-mode tests there hold every row a machine does not decide to the
 * live server's. The hosted server ran without network control, a
 * delegated cgroup or a reference pool, so its report is limited.
 */
export const CAPTURED = captured as unknown as Record<
  "hosted" | "localPreTrust" | "localTrusted",
  CapabilityReport
>;

/**
 * What a report says apart from its times, to compare a live answer with a
 * capture. Left out: the limits, which the machine decides, and with
 * `without` whatever else this run's machine decides differently.
 */
export const reportedFacts = (from: CapabilityReport, without: readonly CapabilityId[] = []) =>
  from.capabilities
    .filter(({ id }) => !["resource_limits", "process_limits", ...without].includes(id))
    .map(({ evidence, ...entry }) => ({ ...entry, source: evidence.source }));

type Change = Partial<Omit<CapabilityEntry, "id">>;

/** A copy of a captured report; with `changes` or `more` it is a test input, no longer a capture. */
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

/**
 * The captured hosted report with only the server's LIMITED answer turned off,
 * for what must be absent without it. It is an input to the client's rule and
 * not evidence of any server: no host with every control was captured.
 */
export const notLimited = (): CapabilityReport =>
  report("hosted", {}, { limited: { active: false, capabilityIds: [], asOf: null } });
