import { ApiRequestError } from "./api-client.js";
import { softwareDetails, type SoftwareIdentity } from "./stats/software.js";

/**
 * What the host said about its own build (#577). `signed-out` and
 * `unavailable` are answers of their own: neither is a guess at a version.
 */
export type HostBuild =
  | { state: "reading" }
  | { state: "known"; build: SoftwareIdentity }
  | { state: "signed-out" }
  | { state: "unavailable" };

// Both are text a host sent, shown in Settings and in a report someone may
// share, so anything not shaped like a version or a commit is dropped.
const RELEASE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]{1,32})?$/;
const COMMIT = /^[0-9a-f]{7,64}$/i;

const shaped = (value: unknown, form: RegExp) =>
  typeof value === "string" && form.test(value) ? value : null;

/** A release and a commit, and nothing else the value holds. */
function buildIdentity(value: unknown): SoftwareIdentity {
  const { release, sourceCommit } = (value ?? {}) as Record<string, unknown>;
  return { release: shaped(release, RELEASE), sourceCommit: shaped(sourceCommit, COMMIT) };
}

/** The host's build from its authenticated status: `software` only. */
export function hostBuild(status: unknown): HostBuild {
  return {
    state: "known",
    build: buildIdentity((status as { software?: unknown } | null)?.software),
  };
}

/** Why the authenticated status gave no build. */
export function hostBuildFailure(error: unknown): HostBuild {
  return error instanceof ApiRequestError && error.status === 401
    ? { state: "signed-out" }
    : { state: "unavailable" };
}

function identityCopy({ release, sourceCommit }: SoftwareIdentity): string {
  if (!release && !sourceCommit) return "version not reported";
  return `${release ?? "version not reported"} · ${sourceCommit?.slice(0, 7) ?? "commit not reported"}`;
}

/** The build line's two halves, and whether the two are known to differ. */
export function buildCopy(
  client: SoftwareIdentity,
  host: HostBuild,
): { tab: string; host: string; differs: boolean } {
  const tab = buildIdentity(client);
  const server = host.state === "known" ? host.build : { release: null, sourceCommit: null };
  return {
    tab: `this tab ${identityCopy(tab)}`,
    host:
      host.state === "known"
        ? `host ${identityCopy(server)}`
        : `host version · ${
            {
              reading: "checking…",
              "signed-out": "sign in to see",
              unavailable: "not available",
            }[host.state]
          }`,
    differs: softwareDetails({ client: tab, server: { ok: true, value: server } }).tone === "gold",
  };
}

/** The same two identities for a report: numbers, or why there are none. */
export function buildReport(
  client: SoftwareIdentity,
  host: HostBuild,
): { tab: string; host: string } {
  const identity = (value: SoftwareIdentity) => {
    const { release, sourceCommit } = buildIdentity(value);
    return [release, sourceCommit?.slice(0, 7)].filter(Boolean).join(" ") || "not reported";
  };
  return {
    tab: identity(client),
    host:
      host.state === "known"
        ? identity(host.build)
        : {
            reading: "not read yet",
            "signed-out": "not read (signed out)",
            unavailable: "not available",
          }[host.state],
  };
}
