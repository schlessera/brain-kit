import { activityViewer, type ActivityViewer } from "../activity/audience.js";
import type { Principal } from "../db/principals.js";
import type { WsHost } from "./host.js";

/**
 * The reader `principal` is on this host (#5933): a run's rows reach its
 * account by the rule a turn's live frames follow (`WsHost.audience`, #4594),
 * and host material reaches the host's owner by the rule the Google tools use
 * (`WsHost.googleOwner`). A host built without that rule has no owner, so its
 * host material reaches nobody. A connection's Activity subscription reads
 * through it, and so does the `query_activity` call of a turn `principal`
 * started (#5942).
 */
export function hostActivityViewer(
  host: Pick<WsHost, "audience" | "googleOwner">,
  principal: Principal,
): ActivityViewer {
  return activityViewer(
    principal,
    (run) =>
      host.audience({ principal_id: run.principalId, principal_account: run.account })(
        principal.id,
      ),
    (viewer) => host.googleOwner?.(viewer) === true,
  );
}
