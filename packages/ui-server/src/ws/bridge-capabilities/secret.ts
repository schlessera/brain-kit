import { SECRET_CAPTURE_CAPABILITY } from "@schlessera/brain-ui-sdk/protocol";
import type { RequestSecretPayload } from "@schlessera/brain-ui-sdk/server";
import { withTurnScope } from "../frames.js";
import type { PendingSecret } from "../turns.js";
import type { BridgeContext, BridgeSlice } from "./context.js";

/**
 * `request_secret` for a Claude or pi turn (#5703). The whole operation is the
 * host's: it checks the store can take a value, asks the turn's principal's
 * capable clients to show the masked card, and waits. The owner's value goes
 * from the browser to the secret request route (`createSecretRequestRoutes`,
 * `packages/ui-server/src/routes/secret-requests.ts`), which stores it and
 * settles this request with the outcome alone; the value never reaches this
 * slice, a frame, the backend or the model. The result is composed here from
 * the call's name and that outcome.
 */
export function createSecretCaptureSlice(ctx: BridgeContext): BridgeSlice<"requestSecret"> {
  const { host, turn, turnId, principalId, work, assertAuthority } = ctx;
  const { coordinator } = host;
  return {
    requestSecret: async (call) => {
      assertAuthority();
      // The card needs eyes and a typed value: a voice turn has neither.
      if (work?.posture === "voice")
        throw new Error("This turn's membership does not permit the secret capture card.");
      // Only the host's owner stores a secret, or sees one's binding: the rule the routes and the relay use.
      let owner = false;
      try {
        owner = !!principalId && host.secretRelay?.owner(principalId) === true;
      } catch {
        /* An owner rule that cannot be read answers no. */
      }
      if (!owner)
        throw new Error(
          "Only the host's owner can store a host secret, and this turn is not the owner's.",
        );
      const store = host.secretStore;
      if (!store) throw new Error("Host secrets are not available on this host.");
      let listed: Awaited<ReturnType<typeof store.list>>;
      try {
        listed = await store.list();
      } catch {
        throw new Error("Host secrets are unavailable on this host: the store could not be read.");
      }
      if (!listed.status.available)
        throw new Error(
          `Host secrets are unavailable on this host (${listed.status.reason}): ${listed.status.detail}`,
        );
      if (!host.clients.anyDeclares(SECRET_CAPTURE_CAPABILITY, principalId))
        throw new Error(
          `No connected ${host.appName} client of yours can show the secret card. Ask the owner to open ${host.appName} and try again.`,
        );
      const current = listed.secrets.find((secret) => secret.name === call.name);
      const requestId = coordinator.nextSecretRequestId();
      const closed = (outcome: "stored" | "declined" | "withdrawn") =>
        host.clients.broadcast(
          withTurnScope({ type: "secret_request_closed", requestId, outcome }, turn, turnId),
          principalId,
          { requiredCapability: SECRET_CAPTURE_CAPABILITY },
        );
      const outcome = await new Promise<Parameters<PendingSecret["resolve"]>[0]>(
        (resolve, reject) => {
          const drained = coordinator.drainedReason(turn, turnId);
          if (drained !== undefined) return reject(new Error(drained));
          if (
            !coordinator.openSecret(requestId, {
              turn,
              turnId,
              principalId,
              name: call.name,
              origins: [...call.origins],
              placement: call.placement,
              storing: false,
              resolve: (value) => {
                closed(value.stored ? "stored" : "declined");
                resolve(value);
              },
              reject: (error) => {
                closed("withdrawn");
                reject(error);
              },
            })
          ) {
            reject(new Error("Duplicate secret request id"));
            return;
          }
          host.clients.broadcast(
            withTurnScope(
              {
                type: "secret_request",
                requestId,
                name: call.name,
                purpose: call.purpose,
                origins: [...call.origins],
                placement: call.placement,
                existing: current
                  ? {
                      origins: [...current.origins],
                      placement: current.placement,
                      updatedAt: current.updatedAt,
                    }
                  : null,
                submitPath: `/secret-requests/${encodeURIComponent(requestId)}`,
                declinePath: `/secret-requests/${encodeURIComponent(requestId)}/decline`,
              },
              turn,
              turnId,
            ),
            principalId,
            { requiredCapability: SECRET_CAPTURE_CAPABILITY },
          );
          host.sendToTurnAudience(
            principalId,
            withTurnScope(
              {
                type: "status",
                status: "tool_executing",
                detail: `Waiting for you to enter ${call.name}`,
              },
              turn,
              turnId,
            ),
          );
        },
      );
      // Composed from the call and the outcome alone: nothing the browser sent reaches it.
      const result: RequestSecretPayload = outcome.stored
        ? { name: call.name, stored: true }
        : { name: call.name, stored: false, reason: "declined" };
      return result;
    },
  };
}
