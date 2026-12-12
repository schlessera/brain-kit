/** The Public Suffix List the host ships, for the domain scope of a trust rule
 * (#5976). `tldts` is the repository's ruled source of the list, with private
 * domains on, so the kit's link cards and a trust rule agree on what one
 * domain is (`docs/decisions/design-kit/links.md`). The list is bundled in the
 * package and is never fetched. */
import { getPublicSuffix } from "tldts";
import tldtsPackage from "tldts/package.json" with { type: "json" };

type Options = NonNullable<Parameters<typeof getPublicSuffix>[1]>;

/** One version of the list: its name, and the suffix it gives a canonical host. */
export interface SuffixList {
  readonly version: string;
  publicSuffix(host: string): string | null;
}

/** `tldts` exposes no list version of its own, so the exact package version
 * the host resolved names the list. */
export function suffixList(version: string, options: Options = {}): SuffixList {
  const settings = { ...options, allowPrivateDomains: true, detectIp: true };
  return {
    version,
    publicSuffix: (host) => getPublicSuffix(host, settings),
  };
}

export const SHIPPED_SUFFIX_LIST: SuffixList = suffixList(`tldts@${tldtsPackage.version}`);

/** Why a host offers no domain scope. */
type NoDomainReason = "ip_literal" | "single_label" | "public_suffix";

type TrustDomain =
  | { domain: string; listVersion: string; reason: null }
  | { domain: null; listVersion: string; reason: NoDomainReason };

/** The registrable domain of a canonical host: its public suffix plus one
 * label. An IP literal, a single-label host and a host that is itself a
 * public suffix have none. */
export function trustDomainOf(host: string, list: SuffixList = SHIPPED_SUFFIX_LIST): TrustDomain {
  const none = (reason: NoDomainReason) => ({ domain: null, listVersion: list.version, reason });
  if (host.startsWith("[") || /^[0-9.]+$/u.test(host)) return none("ip_literal");
  if (!host.includes(".")) return none("single_label");
  const suffix = list.publicSuffix(host);
  if (!suffix || suffix === host || !host.endsWith(`.${suffix}`)) return none("public_suffix");
  const label = host
    .slice(0, -suffix.length - 1)
    .split(".")
    .pop()!;
  return { domain: `${label}.${suffix}`, listVersion: list.version, reason: null };
}

/** The shipped list's answer for a stored domain: a domain that is now itself
 * a public suffix needs the owner's review and matches nothing. */
export const isPublicSuffix =
  (list: SuffixList = SHIPPED_SUFFIX_LIST) =>
  (domain: string): boolean =>
    list.publicSuffix(domain) === domain;

/** The words every review of a domain rule carries. */
export const domainRuleCoverage = (domain: string) =>
  `Covers ${domain} and every name under it, on any port: web addresses over https and plain http, and opaque tunnels.`;
