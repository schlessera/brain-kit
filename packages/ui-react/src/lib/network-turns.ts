import {
  NETWORK_TURN_MAX_HOSTS,
  type NetworkAllowedCounts,
  type NetworkTurnTally,
} from "@schlessera/brain-ui-sdk/protocol";
import type { NetworkTurns } from "../stores/chat-state.js";
import type { TranscriptEntry } from "./transcript-timeline.js";

const SCOPES = ["session", "origin", "once", "rule", "unscoped"] as const;

const isEmpty = (tally: NetworkTurnTally | undefined) =>
  !tally ||
  (!tally.sites.length && !tally.unreported && !tally.exceptions.length && !tally.incomplete);

/** Whether the chat has anything to show for this turn. */
export const usedNetwork = (turns: NetworkTurns | undefined, turnId: string): boolean =>
  !isEmpty(turns?.host[turnId]) || !isEmpty(turns?.live[turnId]);

/** `sites` stopped at the host's limit, so more sites may stand behind `unreported`. */
export const sitesFull = (tally: NetworkTurnTally): boolean =>
  tally.sites.length >= NETWORK_TURN_MAX_HOSTS;

/** The same for `exceptions`: one without a host may be a site past the limit. */
export const outcomesFull = (tally: NetworkTurnTally): boolean =>
  tally.exceptions.filter((entry) => entry.host).length >= NETWORK_TURN_MAX_HOSTS;

/**
 * What a chat keeps of its counts when the host replays its history. The host then
 * sends the counts it can read now, so its last word that it could read none (`""`)
 * goes. It comes back with those counts when that is still so.
 */
export function countsBeforeReplay(turns: NetworkTurns): NetworkTurns {
  const { "": _unread, ...host } = turns.host;
  return { ...turns, host };
}

/**
 * What a turn's line counts. The host's own tally replaces the one counted here,
 * so no connection is counted twice. The exception is `unknown`: the host has no
 * record of such a request, and only this page was told.
 */
export function shownTally(
  host: NetworkTurnTally | undefined,
  live: NetworkTurnTally | undefined,
): NetworkTurnTally | undefined {
  if (isEmpty(host)) return isEmpty(live) ? undefined : live;
  const unknown = live?.exceptions.filter((entry) => entry.outcome === "unknown") ?? [];
  return unknown.length ? { ...host!, exceptions: [...host!.exceptions, ...unknown] } : host;
}

function addCounts<T extends NetworkAllowedCounts>(to: T, more: NetworkAllowedCounts): T {
  const sum = { ...to };
  for (const scope of SCOPES) if (more[scope]) sum[scope] = (sum[scope] ?? 0) + more[scope];
  return sum;
}

/** Several turns' counts as one, for the line that stands for turns the transcript cannot place. */
export function mergeTallies(tallies: readonly NetworkTurnTally[]): NetworkTurnTally {
  const sites = new Map<string, NetworkTurnTally["sites"][number]>();
  const exceptions = new Map<string, NetworkTurnTally["exceptions"][number]>();
  let unreported: NetworkAllowedCounts | undefined;
  for (const tally of tallies) {
    for (const site of tally.sites)
      sites.set(site.host, addCounts(sites.get(site.host) ?? { host: site.host }, site));
    for (const entry of tally.exceptions) {
      const key = `${entry.outcome} ${entry.host ?? ""}`;
      const count = (exceptions.get(key)?.count ?? 0) + entry.count;
      exceptions.set(key, { ...entry, count });
    }
    if (tally.unreported) unreported = addCounts(unreported ?? {}, tally.unreported);
  }
  return {
    turnId: "",
    sites: [...sites.values()],
    exceptions: [...exceptions.values()],
    ...(unreported ? { unreported } : {}),
    ...(tallies.some((tally) => tally.incomplete) ? { incomplete: true as const } : {}),
  };
}

/**
 * The transcript row that carries each turn's line: the turn's first answer row,
 * so that the line has the same place while the turn runs and after it settles.
 * A backend that replays each tool step as a message of its own has the turn id
 * on the last one only. The steps before it, back to the prompt, are the turn's too.
 */
export function networkTurnRows(entries: readonly TranscriptEntry[]): ReadonlyMap<string, string> {
  const rows = new Map<string, string>();
  let first: string | undefined;
  for (const entry of entries) {
    if (entry.kind !== "message" || entry.section === "tool-start") continue;
    const { message } = entry;
    if (message.role === "user") first = undefined;
    if (message.role !== "assistant" || message.localExchange) continue;
    first ??= entry.key;
    const turnId = message.turnId ?? message.streamTurnId;
    if (!turnId) continue;
    if (!rows.has(turnId)) rows.set(turnId, first);
    first = undefined;
  }
  return rows;
}

/**
 * Turns that used the network and have no row of their own; `""` is the requests
 * the host tied to no turn. With `loading`, a turn may still get its row, so only
 * those last ones are named.
 */
export function unplacedNetworkTurns(
  turns: NetworkTurns | undefined,
  rows: ReadonlyMap<string, string>,
  loading: boolean,
): string[] {
  if (!turns) return [];
  return [...new Set([...Object.keys(turns.host), ...Object.keys(turns.live)])].filter(
    (turnId) => (turnId === "" || (!loading && !rows.has(turnId))) && usedNetwork(turns, turnId),
  );
}

const byGrant = (tally: NetworkTurnTally | undefined) =>
  [...(tally?.sites ?? []), tally?.unreported ?? {}].reduce(
    (sum, counts) => sum + (counts.session ?? 0) + (counts.origin ?? 0),
    0,
  );

/** Sites a spoken line names before "and N more". */
const SPOKEN_SITES = 3;

/**
 * What a screen reader is told about the connections counted between two looks at
 * a chat's live counts: that a grant was used, once per turn, and every outcome
 * that was not allowed. Null when neither is news.
 */
export function networkNews(
  before: NetworkTurns["live"] | undefined,
  after: NetworkTurns["live"] | undefined,
): string | null {
  let granted = false;
  const refused = new Map<string, { count: number; hosts: Set<string> }>();
  for (const [turnId, tally] of Object.entries(after ?? {})) {
    const was = before?.[turnId];
    if (was === tally) continue;
    if (byGrant(was) === 0 && byGrant(tally) > 0) granted = true;
    for (const { outcome, host, count } of tally.exceptions) {
      const known = was?.exceptions.find((e) => e.outcome === outcome && e.host === host);
      const added = count - (known?.count ?? 0);
      if (added <= 0) continue;
      const entry = refused.get(outcome) ?? { count: 0, hosts: new Set<string>() };
      entry.count += added;
      if (host) entry.hosts.add(host);
      refused.set(outcome, entry);
    }
  }
  const sentences = granted ? ["Network used in this turn, allowed by your grant."] : [];
  for (const [outcome, { count, hosts }] of refused) {
    const named = [...hosts].slice(0, SPOKEN_SITES).join(", ");
    const more = hosts.size > SPOKEN_SITES ? ` and ${hosts.size - SPOKEN_SITES} more` : "";
    const noun = count === 1 ? "network request" : "network requests";
    sentences.push(`${count} ${noun} ${outcome}${named ? `: ${named}${more}` : ""}.`);
  }
  return sentences.join(" ") || null;
}
