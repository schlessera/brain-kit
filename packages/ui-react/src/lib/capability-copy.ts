/**
 * The words for the server's capability report (#3139): one word per reported
 * fact, and none of them inferred from another. A field the server did not
 * send, or a value this client does not know, reads as Unknown.
 */
import {
  CAPABILITY_REASONS,
  CAPABILITY_REMEDIES,
  type CapabilityEntry,
  type CapabilityLimit,
  type CapabilityReport,
} from "@schlessera/brain-ui-sdk/protocol";

export type CopyTone = "good" | "bad" | "quiet" | "unsure" | "plain";
interface Word {
  text: string;
  tone: CopyTone;
}
const UNKNOWN: Word = { text: "Unknown", tone: "unsure" };

const AVAILABILITY: Readonly<Record<string, Word>> = {
  available: { text: "Available", tone: "good" },
  unavailable: { text: "Not available", tone: "bad" },
  disabled: { text: "Turned off", tone: "quiet" },
};
const STRENGTH: Readonly<Record<string, Word>> = {
  kernel: { text: "Enforced by the OS", tone: "plain" },
  application: { text: "Enforced by the app", tone: "plain" },
  soft: { text: "Budget (estimate)", tone: "unsure" },
  configured: { text: "Configured, not checked", tone: "unsure" },
  none: { text: "No protection", tone: "bad" },
};
const own = <T>(table: Readonly<Record<string, T>>, key: string | undefined): T | undefined =>
  key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;

export const availabilityWord = (entry: Partial<CapabilityEntry>): Word =>
  own(AVAILABILITY, entry.availability) ?? UNKNOWN;
export const strengthWord = (strength: string | undefined): Word =>
  own(STRENGTH, strength) ?? UNKNOWN;

/** "Jul 11, 18:20", on this device's clock. */
export const reportTime = (at: string | number): string =>
  new Date(at).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

function ago(at: number, now: number): string {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ago` : reportTime(at);
}

/** When and how a fact was observed. `old` is this device's own finding that it could not ask again. */
export function evidenceWord(
  evidence: Partial<CapabilityEntry["evidence"]> | undefined,
  now: number,
  old = false,
): Word {
  const at = evidence?.observedAt ? Date.parse(evidence.observedAt) : Number.NaN;
  if (Number.isNaN(at)) return { text: "never checked", tone: "unsure" };
  if (old || evidence?.freshness === "stale")
    return { text: `stale · as of ${reportTime(at)}`, tone: "unsure" };
  if (evidence?.freshness !== "fresh")
    return { text: `no result · tried ${reportTime(at)}`, tone: "unsure" };
  return {
    text: [`checked ${ago(at, now)}`, evidence.source].filter(Boolean).join(" · "),
    tone: "quiet",
  };
}

/** What the reason means for the person, and one remedy. Empty for a code this client does not know. */
export function explanation(entry: Partial<CapabilityEntry>): { reason?: string; remedy?: string } {
  return {
    reason: own(CAPABILITY_REASONS, entry.reason)?.message,
    remedy: own(CAPABILITY_REMEDIES, entry.remedy),
  };
}

export const MODES: Readonly<Record<string, { name: string; impact: string }>> = {
  hosted: {
    name: "Hosted",
    impact: "Work is refused when a protection it needs is missing.",
  },
  local_pre_trust: {
    name: "Local · data only, not trusted yet",
    impact:
      "You can read files and past sessions here. This repository's own code and agents do not run, and nothing in it is changed.",
  },
  local_trusted: {
    name: "Local · trusted for this repository",
    impact: "Agents can change files in this brain. Each protection they run with is listed below.",
  },
};

export function limitValue(limit: Partial<CapabilityLimit>): string {
  if (limit.value === null) return "No limit";
  if (typeof limit.value !== "number") return "Unknown";
  if (limit.unit === "bytes") {
    const gib = limit.value / 1024 ** 3;
    return gib >= 1
      ? `${Number(gib.toFixed(1)).toLocaleString("en-US")} GiB`
      : `${Math.round(limit.value / 1024 ** 2).toLocaleString("en-US")} MiB`;
  }
  return `${limit.value.toLocaleString("en-US")}${limit.unit === "percent" ? "%" : ""}`;
}

/**
 * The LIMITED chip's facts, exactly as the server computed them (H1): null
 * unless it says so. `old` is set while this device could not refresh them.
 */
export function limitedChip(
  report: CapabilityReport | null,
  old: number | null = null,
): { name: string } | null {
  const limited = report?.limited;
  if (limited?.active !== true) return null;
  const n = Array.isArray(limited.capabilityIds) ? limited.capabilityIds.length : 0;
  const what = n
    ? `${n} ${n === 1 ? "feature or protection" : "features or protections"} reduced`
    : "features or protections reduced";
  const asOf = limited.asOf ?? old;
  return {
    name: `Limited: ${what}${asOf ? ` as of ${reportTime(asOf)}` : ""}. Opens System.`,
  };
}
