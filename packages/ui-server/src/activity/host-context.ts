import type {
  ActivityHostContextResend,
  ActivityRuntimeStats,
  HostContextMiss,
} from "@schlessera/brain-ui-sdk/protocol";

/** The root-span attribute holding a turn's host-context record (#6505). */
export const HOST_CONTEXT_ATTR = "brain.host_context.resend";
const MISSES: readonly HostContextMiss[] = [
  "no_transcript",
  "text_differs",
  "worker_finish_failed",
  "transcript_refused",
];
/** Far more facts than one host-context block carries; a longer list is not a record. */
const MAX_FACTS = 64;
/** A fact key is a host identifier, never text: anything else is refused. */
const KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * The documented fields of a backend's host-context record, copied, or
 * undefined when any of them is malformed. Keys and sizes only: a record
 * that could carry fact text is refused whole.
 */
export function hostContextRecord(event: {
  facts?: unknown;
  missed?: unknown;
}): ActivityHostContextResend | undefined {
  const { facts, missed } = event;
  if (!Array.isArray(facts) || facts.length > MAX_FACTS) return undefined;
  if (missed !== undefined && !MISSES.includes(missed as HostContextMiss)) return undefined;
  const copied: ActivityHostContextResend["facts"] = [];
  for (const fact of facts) {
    const { key, bytes } = (fact ?? {}) as { key?: unknown; bytes?: unknown };
    if (typeof key !== "string" || !KEY.test(key)) return undefined;
    if (!Number.isSafeInteger(bytes) || (bytes as number) < 0) return undefined;
    copied.push({ key, bytes: bytes as number });
  }
  return { facts: copied, missed: (missed as HostContextMiss | undefined) ?? null };
}

/** A retained root span's host-context record, revalidated on read. */
export function hostContext(attrs: Record<string, unknown>): ActivityHostContextResend | undefined {
  const stored = attrs[HOST_CONTEXT_ATTR] as { facts?: unknown; missed?: unknown } | undefined;
  if (!stored || typeof stored !== "object") return undefined;
  return hostContextRecord({ facts: stored.facts, missed: stored.missed ?? undefined });
}

/** Per key and per miss reason, over the window's retained records; most bytes first. */
export function hostContextWindow(
  records: ActivityHostContextResend[],
): NonNullable<ActivityRuntimeStats["window"]["hostContext"]> {
  const missed = Object.fromEntries(MISSES.map((reason) => [reason, 0])) as Record<
    HostContextMiss,
    number
  >;
  const facts = new Map<string, { key: string; turns: number; bytes: number }>();
  for (const record of records) {
    if (record.missed) missed[record.missed]++;
    for (const { key, bytes } of record.facts) {
      const sum = facts.get(key) ?? { key, turns: 0, bytes: 0 };
      sum.turns++;
      sum.bytes += bytes;
      facts.set(key, sum);
    }
  }
  return {
    scope: "retained_detail",
    observedRuns: records.length,
    missed,
    facts: [...facts.values()].sort((a, b) => b.bytes - a.bytes || a.key.localeCompare(b.key)),
  };
}
