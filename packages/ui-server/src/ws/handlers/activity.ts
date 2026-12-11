import { ACTIVITY_COMPUTE_CAPABILITY } from "@schlessera/brain-ui-sdk/protocol";
import { activityViewer } from "../../activity/audience.js";
import type { ClientMessageHandler } from "./context.js";

export const handleActivitySubscribe: ClientMessageHandler<"activity_subscribe"> = (
  { host, ws, connection },
  msg,
) => {
  // View-scoped opt-in: without a subscription this connection never
  // receives an activity frame. No turn correlation — subscriptions are
  // connection state, not turn state.
  //
  // Dispatch starts on a microtask, so this can run after onClose already
  // dropped the connection's subscriptions. Registering here would resurrect
  // a dead socket in the registry and keep the activity poller alive for the
  // life of the process.
  if (connection.closed) return;
  const { principal } = connection;
  host.activity?.stream.handleSubscribe(
    ws,
    msg,
    principal.id,
    connection.capabilities?.[ACTIVITY_COMPUTE_CAPABILITY] === true,
    // A run's rows reach its account by the rule a turn's live frames follow
    // (#4594, #5933); host material reaches the owner only.
    activityViewer(principal, (run) =>
      host.audience({ principal_id: run.principalId, principal_account: run.account })(
        principal.id,
      ),
    ),
  );
};

export const handleActivityUnsubscribe: ClientMessageHandler<"activity_unsubscribe"> = (
  { host, ws },
  msg,
) => {
  host.activity?.stream.handleUnsubscribe(ws, msg);
};
