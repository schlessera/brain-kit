import { useEffect, useState } from "react";
import { useStore } from "zustand";

import { hostBuild, hostBuildFailure, type HostBuild } from "../lib/build-identity.js";
import { useBrainUiRoot } from "../root-context.js";
import { useConnectionStore } from "../stores/connection-store.js";

/**
 * The host's build identity, from its authenticated status (#1721). Read when
 * `active` starts and again when a socket opens, since a host that restarted
 * may run another build. There is no timer, and nothing else of the status is
 * kept.
 */
export function useHostBuild(active: boolean): HostBuild {
  const root = useBrainUiRoot();
  const opens = useConnectionStore((state) => state.socketOpens);
  const signedIn = useStore(root.authLock.state, (state) => state.phase === "active");
  const [read, setRead] = useState<{ epoch: number; root: object; build: HostBuild } | null>(null);
  useEffect(() => {
    if (!active || !signedIn) return;
    const epoch = root.authLock.epoch();
    let current = true;
    const settle = (build: HostBuild) => {
      if (current && epoch === root.authLock.epoch()) setRead({ epoch, root, build });
    };
    root.api.status().then(
      (status) => settle(hostBuild(status)),
      (error: unknown) => settle(hostBuildFailure(error)),
    );
    return () => {
      current = false;
    };
  }, [active, root, opens, signedIn]);
  if (!signedIn) return { state: "signed-out" };
  return read?.root === root && read.epoch === root.authLock.epoch()
    ? read.build
    : { state: "reading" };
}
