/**
 * The host secret store's home (#5703): `BRAIN_UI_SECRETS_HOME`, covered in
 * every worker view exactly as the Google home is (`googleHomeMask`,
 * `packages/ui-server/src/google/home.ts`), with the same placement rules.
 * Free of the store, so the cron runner can lay the same mask.
 */
import { closeSync } from "node:fs";
import {
  googleHomeAreas,
  googleHomeMask,
  type GoogleHomeLayout,
  type GoogleHomeMask,
  type GoogleMaskedHome,
  SECRETS_HOME_NAME,
} from "../google/home.js";

/** The masks boot lays for the store's home, in the shape the Google masks take. */
interface SecretsWorkerMasks {
  home: GoogleHomeMask;
  /** Separate-identity masks: the home where safe and reachable. */
  paths: readonly string[];
  /** Exact masks for maintenance running as the server. */
  serverPaths: readonly string[];
  /** The home, named: what no operator-configured read path may be (#5350). */
  homes: readonly GoogleMaskedHome[];
  close(): void;
}

/**
 * The store home's worker masks, fixed at boot. Never throws: a layout it
 * cannot resolve lays no mask, and the store's check then refuses the home.
 */
export function secretsWorkerMasks(
  home: string | undefined,
  layout: GoogleHomeLayout,
  options: { hold?: boolean } = {},
): SecretsWorkerMasks {
  let mask: GoogleHomeMask;
  try {
    mask = googleHomeMask(home, googleHomeAreas(layout), options);
  } catch {
    mask = { path: null };
  }
  const path = mask.path;
  return {
    home: mask,
    paths: path && !mask.unreachable ? [path] : [],
    serverPaths: path ? [path] : [],
    homes: path ? [{ path, name: SECRETS_HOME_NAME }] : [],
    close() {
      const descriptor = mask.descriptor;
      if (typeof descriptor !== "number") return;
      mask.descriptor = null;
      try {
        closeSync(descriptor);
      } catch {
        /* Already closed. */
      }
    },
  };
}
