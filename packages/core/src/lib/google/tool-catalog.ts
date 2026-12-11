/**
 * `brain google status --catalog` (#5604): an operator's check of each Google
 * MCP server's live tool list against the tools brain-kit calls, outside any
 * call. Status itself is local; only this opt-in part reaches Google.
 *
 * It runs on status's own inspection (`inspection`, `createStandaloneGoogle`,
 * `packages/core/src/lib/google/standalone.ts`): while status says the
 * credential is unavailable, it sends nothing and reports each server
 * `not_checked` with status's reason. Otherwise it lists each server's tools
 * through `checkGoogleMcpCatalog`
 * (`packages/common/src/google/mcp/client.ts`), the same requests, pages
 * and `readCatalog` a call's discovery uses, and calls no tool. Each token
 * it hands out comes from the inspection status runs, run again before each
 * one: the token file first, then the kept revocation, the disconnect and the
 * connection marker, and only for the connection status judged. A server
 * whose list cannot be read is `failed` with the transport's reason, and
 * nothing it finds changes status's other answers. A refresh Google refuses
 * as revoked is kept beside the token file, as a read's would be, so later
 * commands refuse too.
 */
import {
  checkGoogleMcpCatalog,
  GOOGLE_MCP_ENDPOINTS,
  type McpServer,
} from "@schlessera/brain-common/internal/google-mcp";
import type { GoogleError } from "@schlessera/brain-common/internal/google-operations";
import type { GoogleEnvelope, GoogleInspection } from "./standalone.js";

/**
 * One server's catalog check. `listed`: the live list was read, and the three
 * lists name tools only, sorted. `failed`: it could not be read, and `reason`
 * is the transport's code (`http_403`, `catalog_shape`, `revoked`, …).
 * `not_checked`: nothing was sent, and `reason` is status's.
 */
type GoogleToolCatalog =
  | {
      state: "listed";
      reason: null;
      /** Tools brain-kit calls that the live list does not name. */
      missing: string[];
      /** Tools brain-kit calls that the live list names with an input it no longer accepts, or twice. */
      incompatible: string[];
      /** Live tools brain-kit does not call. */
      unlisted: string[];
    }
  | {
      state: "failed" | "not_checked";
      reason: string;
      missing: null;
      incompatible: null;
      unlisted: null;
    };

/** What the check reads from status's answer. */
interface StatusFacts {
  state: string;
  reason: string | null;
  enabled: boolean;
  services: string[];
}

const REASON = /^[a-z0-9_]{1,64}$/u;

function factsOf(envelope: GoogleEnvelope): StatusFacts | null {
  if (!envelope.ok || typeof envelope.data !== "object" || envelope.data === null) return null;
  const data = envelope.data as Record<string, unknown>;
  const policy = data.policy as { enabled?: unknown; services?: unknown } | undefined;
  return {
    state: typeof data.state === "string" ? data.state : "unavailable",
    reason: typeof data.reason === "string" ? data.reason : null,
    enabled: policy?.enabled === true,
    services: Array.isArray(policy?.services)
      ? policy.services.filter((service): service is string => typeof service === "string")
      : [],
  };
}

const unchecked = (
  state: "failed" | "not_checked",
  reason: string,
): Extract<GoogleToolCatalog, { state: "failed" | "not_checked" }> => ({
  state,
  reason,
  missing: null,
  incompatible: null,
  unlisted: null,
});

/** A failed list as the transport's own reason code, never Google's words. */
const failedWith = (error: GoogleError) =>
  unchecked("failed", error.reason && REASON.test(error.reason) ? error.reason : error.code);

/**
 * Each Google MCP server the policy turns on, keyed by server, checked against
 * the answer `inspection.status` gave. Never throws: a failure is the server's
 * own `failed` entry.
 */
export async function readGoogleToolCatalogs(
  inspection: GoogleInspection,
): Promise<Record<string, GoogleToolCatalog>> {
  const first = factsOf(inspection.status);
  if (!first || !first.enabled) return {};
  const servers = [...new Set(first.services)].filter((service): service is McpServer =>
    Object.hasOwn(GOOGLE_MCP_ENDPOINTS, service),
  );
  if (servers.length === 0) return {};
  // The credential status judged unavailable: nothing is sent.
  if (first.state !== "available")
    return Object.fromEntries(
      servers.map((server) => [server, unchecked("not_checked", first.reason ?? "unavailable")]),
    );
  const catalogs: Record<string, GoogleToolCatalog> = {};
  for (const server of servers) {
    try {
      const listed = await checkGoogleMcpCatalog({
        server,
        ...(inspection.fetch ? { fetch: inspection.fetch } : {}),
        accessToken: (signal) => inspection.accessToken(signal),
        onInvalidToken: (signal) => inspection.onInvalidToken(signal),
      });
      catalogs[server] = listed.ok
        ? { state: "listed", reason: null, ...listed.value }
        : failedWith(listed.error);
    } catch {
      catalogs[server] = unchecked("failed", "unexpected");
    }
  }
  return catalogs;
}
