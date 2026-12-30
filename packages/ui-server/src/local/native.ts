/**
 * What stands where a hosted server has its native manager (#3136). There is
 * no portable imitation: every native operation is refused by name before it
 * has an effect, and nothing is created, leased or recovered.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

import type { createNativeBrainManagerClient } from "@schlessera/brain-host-runtime/internal";

import { brainDirectoryIdentity, CapabilityUnavailableError } from "../capabilities/resolver.js";
import type { createNativeBrainLeaseManager } from "../brain/native-brain-leases.js";

type NativeClient = ReturnType<typeof createNativeBrainManagerClient>;
type NativeReady = Awaited<ReturnType<NativeClient["ready"]>>;
type NativeLeases = Awaited<ReturnType<typeof createNativeBrainLeaseManager>>;

/** The refusal of one native method, by what a person would have asked for. */
function refusal(method: string): CapabilityUnavailableError {
  return method.startsWith("pool")
    ? new CapabilityUnavailableError("managed_sources", "reference_pool_unavailable")
    : new CapabilityUnavailableError("undo", "snapshot_unavailable");
}

function refusingNativeClient(): NativeClient {
  return new Proxy({} as NativeClient, {
    get: (_target, name) =>
      // Symbols and `then` are the language's own probes, not native operations.
      typeof name === "symbol" || name === "then"
        ? undefined
        : async () => {
            throw refusal(name);
          },
  });
}

/**
 * The values a hosted boot takes from the native manager's readiness answer.
 * The brain's identity is this directory's own (path, device and inode), so
 * records made for one brain never apply to another.
 */
export function localNativeStandIn(brainPath: string): {
  client: NativeClient;
  ready: Pick<NativeReady, "brainPath" | "brainUuid" | "privatePaths" | "recovery">;
  leases: Pick<NativeLeases, "client" | "recoverDeadOwners" | "close">;
} {
  const client = refusingNativeClient();
  return {
    client,
    ready: {
      brainPath: realpathSync(brainPath),
      brainUuid: createHash("sha256")
        .update(`local\0${brainDirectoryIdentity(brainPath)}`)
        .digest("hex")
        .slice(0, 32),
      privatePaths: [],
      recovery: undefined as never,
    },
    leases: {
      client,
      recoverDeadOwners: async () => ({
        released: [],
        retainedLive: 0,
        retainedUnverifiable: 0,
        unknown: [],
        retainedPool: 0,
      }),
      close: async () => {},
    },
  };
}
