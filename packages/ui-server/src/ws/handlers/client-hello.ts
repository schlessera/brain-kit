import { FOLLOW_UP_QUEUE_CAPABILITY } from "@schlessera/brain-ui-sdk/protocol";
import { inTurnAudience, type ClientMessageHandler } from "./context.js";
import { SECRET_CAPTURE_CAPABILITY } from "@schlessera/brain-ui-sdk/protocol";
import { resendPendingSecrets, resendWithheldResolutions } from "../resend.js";

export const handleClientHello: ClientMessageHandler<"client_hello"> = (
  { host, ws, connection },
  msg,
) => {
  // Record what this connection speaks. Never rejected on version: a
  // future client declaring rev 9 is simply held to the rules this host
  // knows, and an unknown capability flag is ignored.
  connection.protocolRev = msg.protocolRev;
  connection.capabilities = { ...(msg.capabilities ?? {}) };
  host.clients.setCapabilities(ws, msg.capabilities);
  // The re-announcement as the socket opened came before this hello, so it
  // could not know the client asked for host outcomes: the withheld marks of
  // Google read cards (#5604 item 56) are replayed now to a client that does, from the host's memory only: the
  // chat a reconnecting tab shows resumes it, which reads that chat's audit too (#5604 item 67).
  if (connection.capabilities.toolResolution === true)
    resendWithheldResolutions(host, ws, connection.principal.id);
  // An open secret card (#5703) survived the disconnect: it is shown again once a client says it can show one.
  if (connection.capabilities[SECRET_CAPTURE_CAPABILITY] === true)
    resendPendingSecrets(host, ws, connection.principal.id);
  // A client that reloaded or reconnected rebuilds every session's
  // pending follow-ups from these (#1002). An empty queue sends nothing:
  // the client clears its own on each new server_hello.
  // Only the queues of this connection's account's sessions (#4594).
  if (connection.capabilities[FOLLOW_UP_QUEUE_CAPABILITY] === true) {
    for (const sessionId of host.coordinator.sessionsWithFollowUps()) {
      if (!inTurnAudience({ host, connection }, host.coordinator.sessionPrincipal(sessionId)))
        continue;
      host.sendMessage(ws, host.followUpQueueFrame(sessionId));
    }
  }
};
