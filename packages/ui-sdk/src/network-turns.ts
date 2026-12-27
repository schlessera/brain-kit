import {
  NETWORK_TURN_MAX_HOSTS,
  type NetworkAllowedCounts,
  type NetworkTurnException,
  type NetworkTurnTally,
} from "./protocol.js";

/** One settled Network request, as the host and an older host's client both count it (#6570). */
export type NetworkTurnEntry =
  | { allowedBy: keyof NetworkAllowedCounts; host?: string }
  | { outcome: NetworkTurnException["outcome"]; host?: string };

const MAX_HOST_CHARS = 255;

function countAllowed<T extends NetworkAllowedCounts>(
  counts: T,
  by: keyof NetworkAllowedCounts,
  delta: 1 | -1,
): T {
  const next = { ...counts };
  const value = (next[by] ?? 0) + delta;
  if (value > 0) next[by] = value;
  else delete next[by];
  return next;
}

const isEmpty = (counts: NetworkAllowedCounts) =>
  !counts.session && !counts.origin && !counts.once && !counts.rule && !counts.unscoped;

/** `list` with the entry at `index` replaced, appended (`index` -1) or removed (`next` null). */
function replaced<T>(list: readonly T[], index: number, next: T | null): T[] {
  if (index < 0) return next ? [...list, next] : [...list];
  return [...list.slice(0, index), ...(next ? [next] : []), ...list.slice(index + 1)];
}

/**
 * `tally` with one more (or, with `delta` -1, one fewer) settled request.
 * Sites and exceptions keep the order they were first seen in. Hosts beyond
 * the limit are still counted, just not named.
 */
export function countNetworkTurnEntry(
  tally: NetworkTurnTally,
  entry: NetworkTurnEntry,
  delta: 1 | -1 = 1,
): NetworkTurnTally {
  const host = entry.host && entry.host.length <= MAX_HOST_CHARS ? entry.host : undefined;
  if ("outcome" in entry) {
    const { exceptions } = tally;
    const find = (named: string | undefined) =>
      exceptions.findIndex((e) => e.outcome === entry.outcome && e.host === named);
    const listed =
      host === undefined ||
      find(host) >= 0 ||
      (delta > 0 && exceptions.filter((e) => e.host).length < NETWORK_TURN_MAX_HOSTS);
    const named = listed ? host : undefined;
    const index = find(named);
    const count = (exceptions[index]?.count ?? 0) + delta;
    return {
      ...tally,
      exceptions: replaced(
        exceptions,
        index,
        count > 0 ? { outcome: entry.outcome, ...(named ? { host: named } : {}), count } : null,
      ),
    };
  }
  const index = host === undefined ? -1 : tally.sites.findIndex((site) => site.host === host);
  if (
    host !== undefined &&
    (index >= 0 || (delta > 0 && tally.sites.length < NETWORK_TURN_MAX_HOSTS))
  ) {
    const site = countAllowed(tally.sites[index] ?? { host }, entry.allowedBy, delta);
    return { ...tally, sites: replaced(tally.sites, index, isEmpty(site) ? null : site) };
  }
  const { unreported, ...rest } = tally;
  const next = countAllowed(unreported ?? {}, entry.allowedBy, delta);
  return isEmpty(next) ? rest : { ...rest, unreported: next };
}
