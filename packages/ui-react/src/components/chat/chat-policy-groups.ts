import type { PolicyFilter, PolicyRowState, PolicySpendFigure } from "@schlessera/brain-ui-kit";
import type { SafetyEvidence } from "../../lib/safety-evidence.js";
import type { TurnBudgetReceipt } from "@schlessera/brain-ui-sdk/protocol";

/**
 * The chat policy panel's rows: one row per host (#5983), and one row per
 * source, detector and turn for every other input (#6025, superseding the
 * epic's ruling 4 on #5986). The safety read carries each of those, and
 * nothing else that could group (`SafetyHistory.records`). Pure: the panel
 * draws what this returns.
 */

/** An input's state on its row and in its host's detail. */
type PolicyInputState = "review" | "arriving" | "blocked" | "cleared";

export interface PolicyInput {
  entry: SafetyEvidence;
  state: PolicyInputState;
}

export interface PolicyGroup {
  /** `host:<host>` for a host, `inputs:<source>:<detector>:<turn>` for any other inputs. */
  key: string;
  /** The canonical host, for a host's row; null for any other inputs. */
  host: string | null;
  /** Its inputs, most recent first. */
  inputs: PolicyInput[];
  /** The most urgent state among its inputs. */
  state: Exclude<PolicyRowState, "rule" | "unconfirmed">;
  counts: Record<PolicyInputState, number>;
  /** When its most recent input was observed. */
  last: number;
  /** When its earliest input was observed. */
  first: number;
}

/**
 * The row an input is drawn on: its host's, or, for an input with no host,
 * the one of its source and detector in its turn. Ids are `[A-Za-z0-9_-]`, so
 * the parts cannot run into each other.
 */
export function groupKey(entry: SafetyEvidence): string {
  const host = inputHost(entry);
  if (host) return `host:${host}`;
  const r = entry.occurrence;
  return `inputs:${r.source}:${r.detector ?? ""}:${r.turnId}`;
}

/**
 * Not delivered, decided or trusted at admission: cleared. Otherwise
 * finalized is to review, a delivery still open in an open epoch is
 * arriving, and every other delivery was never confirmed and is blocked.
 */
export function inputState(entry: SafetyEvidence, openEpochs: ReadonlySet<string>) {
  if (entry.exposure === "not_delivered" || entry.decision || entry.occurrence.admission?.trusted)
    return "cleared" as const;
  if (entry.exposure === "finalized") return "review" as const;
  if (entry.exposure === "open" && openEpochs.has(entry.occurrence.epochId))
    return "arriving" as const;
  return "blocked" as const;
}

/**
 * The host an input groups under: the canonical host of a provenance the host
 * verified and its proxy recorded, the one the per-host accept derives
 * (`verifiedInputHost`, `packages/ui-server/src/governance/safety-reviews.ts`).
 * Scheme and port never split a host. Anything else, or an address the host
 * would not accept, is no host: that input is its own row.
 */
export function inputHost(entry: SafetyEvidence): string | null {
  const r = entry.occurrence;
  if (r.detector !== "proxy_input" || !r.provenance) return null;
  const address =
    r.provenance.kind === "web_origin"
      ? r.provenance.origin.host
      : r.provenance.kind === "tunnel_authority"
        ? r.provenance.authority.host
        : "";
  const bracketed = address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
  if (!address || /[\s/@?#%\\*]/u.test(bracketed.replace(/^\[[0-9a-fA-F:.]+\]$/u, "ipv6")))
    return null;
  try {
    // As the host checks a canonical host (`canonicalTrustHost`,
    // `packages/common/src/taint-trust.ts`): an address it would refuse is no
    // host, so its inputs stay reviewable one at a time.
    const host = new URL(`http://${bracketed}`).hostname.toLowerCase();
    if (bracketed.startsWith("[") || /^[0-9.]+$/u.test(host))
      return host === bracketed ? host : null;
    const dns = host.endsWith(".") ? host.slice(0, -1) : host;
    return dns.length <= 253 &&
      dns.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
      ? dns
      : null;
  } catch {
    return null;
  }
}

const RANK: Record<PolicyInputState, number> = {
  review: 0,
  arriving: 1,
  blocked: 2,
  cleared: 3,
};

/** Rows in their order: to review, arriving, blocked, cleared; most recent first within each. */
export function policyGroups(
  entries: readonly SafetyEvidence[],
  openEpochs: ReadonlySet<string>,
): PolicyGroup[] {
  const groups = new Map<string, PolicyGroup>();
  for (const entry of entries) {
    const key = groupKey(entry);
    const group = groups.get(key) ?? {
      key,
      host: inputHost(entry),
      inputs: [],
      state: "cleared" as const,
      counts: { review: 0, arriving: 0, blocked: 0, cleared: 0 },
      last: 0,
      first: entry.occurrence.observedAt,
    };
    const state = inputState(entry, openEpochs);
    group.inputs.push({ entry, state });
    group.counts[state]++;
    if (RANK[state] < RANK[group.state]) group.state = state;
    group.last = Math.max(group.last, entry.occurrence.observedAt);
    group.first = Math.min(group.first, entry.occurrence.observedAt);
    groups.set(key, group);
  }
  for (const group of groups.values())
    group.inputs.sort(
      (a, b) =>
        b.entry.occurrence.observedAt - a.entry.occurrence.observedAt ||
        (BigInt(b.entry.occurrence.sequence) > BigInt(a.entry.occurrence.sequence) ? 1 : -1),
    );
  return [...groups.values()].sort(
    (a, b) => RANK[a.state] - RANK[b.state] || b.last - a.last || (a.key < b.key ? -1 : 1),
  );
}

/** Each filter's inputs: to review counts what is arriving too. */
function filterOf(state: PolicyInputState): Exclude<PolicyFilter, "rules"> {
  return state === "arriving" ? "review" : state;
}

/** Counts over every input, whatever the filter and the page. */
export function policyCounts(groups: readonly PolicyGroup[]) {
  const counts = { review: 0, blocked: 0, cleared: 0 };
  let total = 0;
  for (const g of groups)
    for (const i of g.inputs) {
      counts[filterOf(i.state)]++;
      total++;
    }
  return { total, counts };
}

/** Whether a row shows under a filter: it has an input in it. */
export function inFilter(group: PolicyGroup, filter: PolicyFilter | null) {
  return !filter || group.inputs.some((i) => filterOf(i.state) === filter);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A time of day in words: "8:31 AM". */
export const timeOfDay = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** An occurrence's time: "Jul 12, 8:31 AM". */
export const dayAndTime = (at: number) =>
  new Date(at).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

const CLEARED = (group: PolicyGroup) => {
  const trusted = group.inputs.filter((i) => i.entry.occurrence.admission?.trusted).length,
    refused = group.inputs.filter((i) => i.entry.exposure === "not_delivered").length;
  return trusted === group.inputs.length
    ? "trusted at admission"
    : refused === group.inputs.length
      ? "refused before delivery"
      : trusted || refused
        ? "cleared"
        : "accepted by you";
};

/** From the first time to the last, in words: "8:40–8:41 AM", or "8:40 AM" within one minute. */
export function timeRange(first: number, last: number): string {
  const a = timeOfDay(first),
    b = timeOfDay(last);
  if (a === b) return a;
  // "8:40 AM–8:41 AM" reads as "8:40–8:41 AM": a shared day-period is said once.
  const period = /\s\S+$/u.exec(b)?.[0];
  return period && /\d/u.test(b.slice(0, -period.length)) && a.endsWith(period)
    ? `${a.slice(0, -period.length)}–${b}`
    : `${a}–${b}`;
}

/**
 * A row's meta line: counts and the last time in words. A mixed row counts
 * both. A row of inputs that are not a host's names its turn, when the
 * transcript has it, and the times it spans.
 */
export function groupMeta(group: PolicyGroup, turn?: number): string {
  const states = (Object.keys(RANK) as PolicyInputState[]).filter((s) => group.counts[s] > 0);
  const last = group.host
    ? `last ${timeOfDay(group.last)}`
    : [...(turn ? [`turn ${turn}`] : []), timeRange(group.first, group.last)].join(" · ");
  if (states.length > 1)
    return [
      ...states.map(
        (s) =>
          `${group.counts[s]} ${s === "review" ? "to review" : s === "cleared" ? "cleared" : s}`,
      ),
      last,
    ].join(" · ");
  const n = group.inputs.length;
  const count = group.host ? plural(n, "time") : plural(n, "input");
  const tail =
    group.state === "arriving"
      ? "arriving now"
      : group.state === "blocked"
        ? "not confirmed"
        : group.state === "cleared"
          ? CLEARED(group)
          : null;
  const when = group.state !== "arriving" ? [last] : !group.host && turn ? [`turn ${turn}`] : [];
  return [count, ...when, ...(tail ? [tail] : [])].join(" · ");
}

/** The latest turn budget receipt in a chat: the spend summary's only source (Q4). */
export function latestReceipt(
  journals: readonly ({ budget?: TurnBudgetReceipt } | undefined)[],
): TurnBudgetReceipt | null {
  let latest: TurnBudgetReceipt | null = null;
  for (const j of journals)
    if (j?.budget && (!latest || j.budget.observedAt > latest.observedAt)) latest = j.budget;
  return latest;
}

const SCOPES = [
  ["turn", "turn"],
  ["session", "chat"],
  ["day", "today"],
] as const;

/** What each coverage statement leaves unmetered, in one short line. */
const UNMETERED: Record<TurnBudgetReceipt["coverage"], string> = {
  "Built-in inference, relayed brain CLI providers and hosted compute jobs; other provider and tool spend is not metered":
    "Other provider and tool spend is not metered.",
  "Built-in inference, relayed brain CLI providers, hosted compute jobs and Apify runs this host admitted; other provider and tool spend is not metered":
    "Other provider and tool spend is not metered.",
  "Built-in inference, relayed brain CLI providers and hosted compute jobs; Apify accounting is unavailable, so Apify spend is not counted; other provider and tool spend is not metered":
    "Apify spend is not counted, and other provider and tool spend is not metered.",
  "Built-in inference, relayed brain CLI providers and Apify runs this host admitted; other provider and tool spend is not metered":
    "Other provider and tool spend is not metered.",
  "Built-in inference and relayed brain CLI providers; Apify accounting is unavailable, so Apify spend is not counted; other provider and tool spend is not metered":
    "Apify spend is not counted, and other provider and tool spend is not metered.",
  "Built-in inference and relayed brain CLI providers; other provider and tool spend is not metered":
    "Other provider and tool spend is not metered.",
  "Built-in inference only; provider and tool spend is not metered":
    "Provider and tool spend is not metered.",
};

/**
 * Turn, chat and today from the latest receipt, with its time and what its
 * coverage leaves unmetered. A scope the receipt does not report, an unpriced
 * one, and every scope of a chat with no receipt read "not reported", never $0.
 */
export function spendSummary(receipt: TurnBudgetReceipt | null): {
  figures: PolicySpendFigure[];
  asOf?: string;
  note?: string;
} {
  const figures = SCOPES.map(([scope, label]): PolicySpendFigure => {
    const s = receipt?.scopes.find((o) => o.scope === scope);
    return s
      ? {
          label,
          usd: s.costUsd,
          warnUsd: s.warnUsd,
          stopUsd: s.blockUsd,
          warned: s.warning,
          stopped: s.blocked,
        }
      : { label, usd: null };
  });
  if (!receipt) return { figures, note: "No turn in this chat has reported spend yet." };
  return {
    figures,
    asOf: `as of ${timeOfDay(receipt.observedAt)}`,
    note: UNMETERED[receipt.coverage] ?? receipt.coverage,
  };
}
