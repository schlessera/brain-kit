/**
 * Explicit local development mode (#3136,
 * docs/decisions/local-development-mode.md): the interface runs on an
 * ordinary filesystem without the native manager, for one developer on one
 * machine. Nothing selects it but the server's own configuration, and nothing
 * of the repository runs until the same configuration also names that
 * repository as trusted.
 */
import { realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";

import type { CapabilityId } from "@schlessera/brain-ui-sdk/protocol";

import { brainDirectoryIdentity, CapabilityUnavailableError } from "../capabilities/resolver.js";
import type { ServerConfig } from "../config/env.js";

export interface LocalMode {
  /** Why the server is in this mode, for the capability report. */
  readonly reason: string;
  /** Whether the configuration trusts this repository. It says nothing about the directory now there. */
  readonly trusted: boolean;
  /** Why the repository's code may not run now; undefined while it may. Read again before every use. */
  codeRefusal(capability?: CapabilityId): CapabilityUnavailableError | undefined;
  /** Throws `codeRefusal`. */
  requireCode(capability?: CapabilityId): void;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
/** Whether a configured origin stays on this machine. An unreadable one does not. */
function loopbackOrigin(origin: string): boolean {
  try {
    return LOOPBACK.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

const refuse = (problem: string, remedy: string): never => {
  throw new Error(`Local mode refuses to start: ${problem} ${remedy}`);
};

function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith("../") && !isAbsolute(path));
}

/**
 * Validates the configured mode before anything is constructed. Returns
 * undefined for a hosted server, whose requirements are unchanged.
 */
export function resolveLocalMode(
  config: ServerConfig,
  options: { publicArtifactOrigin?: string; unattendedDispatch?: boolean } = {},
): LocalMode | undefined {
  const mode = config.mode ?? "hosted";
  if (mode !== "hosted" && mode !== "local")
    throw new Error(`BRAIN_UI_MODE must be "hosted" or "local", got ${JSON.stringify(mode)}.`);
  if (mode === "hosted") {
    if (config.localTrust)
      throw new Error(
        "BRAIN_UI_LOCAL_TRUST applies only to local mode. Remove it, or set BRAIN_UI_MODE=local.",
      );
    return undefined;
  }
  if (!LOOPBACK.has(config.host))
    refuse(
      `HOST is ${config.host ? JSON.stringify(config.host) : "not set, which listens on every interface"}.`,
      "Set HOST=127.0.0.1.",
    );
  if (config.auth.trustProxy)
    refuse("TRUST_PROXY expects requests from another machine.", "Remove it.");
  for (const [name, origins] of [
    ["ALLOWED_ORIGINS", config.allowedOrigins],
    ["WEBAUTHN_ORIGINS", config.webauthn.origins],
    ["publicArtifactOrigin", options.publicArtifactOrigin ? [options.publicArtifactOrigin] : []],
  ] as const) {
    const remote = origins.find((origin) => !loopbackOrigin(origin));
    if (remote !== undefined)
      refuse(
        `${name} names ${JSON.stringify(remote)}, which is not on this machine.`,
        "Remove it or use a localhost origin.",
      );
  }
  if (config.nativeBrain)
    refuse(
      "BRAIN_UI_NATIVE_BRAIN_SOCKET configures hosted native storage.",
      "Remove it, or set BRAIN_UI_MODE=hosted.",
    );
  if (config.dbPath === "" || config.dbPath === ":memory:")
    refuse("DB_PATH names no file.", "Set DB_PATH to a file outside the brain.");
  if (options.unattendedDispatch)
    refuse("unattended work was configured.", "Local mode runs no work without its developer.");

  let brain: string;
  try {
    brain = realpathSync(config.brainPath);
  } catch {
    return refuse(
      `BRAIN_PATH ${JSON.stringify(config.brainPath)} is not a readable directory.`,
      "Set it to the brain repository to open.",
    );
  }
  // Bun reads bunfig.toml and .env from its working directory before any of
  // this runs, so a server started inside the brain has already loaded them.
  if (inside(brain, realpathSync(process.cwd())))
    refuse(
      "the server's working directory is inside the brain, so Bun already loaded the brain's own bunfig.toml and .env.",
      "Start it from a directory outside the brain.",
    );
  let trusted = false;
  if (config.localTrust) {
    let named: string | undefined;
    try {
      if (isAbsolute(config.localTrust)) named = realpathSync(config.localTrust);
    } catch {
      /* Reported below: a path that names nothing is not this brain. */
    }
    if (named !== brain)
      refuse(
        `BRAIN_UI_LOCAL_TRUST is ${JSON.stringify(config.localTrust)}, which is not the configured brain.`,
        `Set it to ${JSON.stringify(brain)} to trust this repository, or remove it.`,
      );
    trusted = true;
  }

  // The directory opened at boot, by device and inode: what was trusted, and
  // no other directory later put at the same path.
  const opened = brainDirectoryIdentity(config.brainPath);
  const codeRefusal = (capability: CapabilityId = "repository_code") =>
    !trusted
      ? new CapabilityUnavailableError(capability, "pre_trust")
      : brainDirectoryIdentity(config.brainPath) !== opened
        ? new CapabilityUnavailableError(capability, "identity_changed")
        : undefined;
  return {
    reason: trusted
      ? "BRAIN_UI_MODE is local and this repository is trusted."
      : "BRAIN_UI_MODE is local and this repository is not trusted.",
    trusted,
    codeRefusal,
    requireCode(capability) {
      const refusal = codeRefusal(capability);
      if (refusal) throw refusal;
    },
  };
}

/**
 * The settings an untrusted local server runs with. Each one turned off here
 * would fetch from a provider and keep its cache inside the repository.
 */
export function untrustedConfig<T extends ServerConfig>(config: T): T {
  return {
    ...config,
    agent: { ...config.agent, modelDiscovery: false },
    pricing: { ...config.pricing, enabled: false },
    coastline: { ...config.coastline, enabled: false },
  };
}
