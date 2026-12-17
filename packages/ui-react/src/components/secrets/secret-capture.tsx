import { Overlay, SecretCaptureCard } from "@schlessera/brain-ui-kit";
import { useCallback, useState } from "react";

import { useBrainUiRoot } from "../../root-context.js";
import { useSecretRequestStore, type SecretRequest } from "../../stores/secret-request-store.js";

type RootRequest = Pick<ReturnType<typeof useBrainUiRoot>, "apiBase" | "request">;

const query = (request: SecretRequest) =>
  request.turnId ? `?turnId=${encodeURIComponent(request.turnId)}` : "";

/** The host's own words from a refusal, or a fallback that names the status. */
async function refusal(res: Response, fallback: string): Promise<Error> {
  const body = (await res.json().catch(() => undefined)) as
    | { error?: unknown; message?: unknown }
    | undefined;
  const words =
    typeof body?.message === "string" && body.message
      ? body.message
      : typeof body?.error === "string" && body.error
        ? body.error
        : undefined;
  return new Error(words ?? `${fallback} (HTTP ${res.status}).`);
}

/**
 * Post the owner's value for `request` to the host (#5703). Resolves once the
 * host stored it; rejects with the host's words otherwise. The value goes in
 * this one request's body and nowhere else: no store, no storage, no frame.
 */
export async function submitSecretValue(
  root: RootRequest,
  request: SecretRequest,
  value: string,
): Promise<void> {
  let res: Response;
  try {
    res = await root.request(`${root.apiBase()}${request.submitPath}${query(request)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value }),
      cache: "no-store",
    });
  } catch {
    throw new Error("The value could not be sent. Check the connection and try again.");
  }
  if (!res.ok) throw await refusal(res, "The host did not store the value");
}

/**
 * Decline `request`. True once the host took the decline or no longer holds
 * the request; false when it could not be told, so the card stays.
 */
export async function declineSecretRequest(
  root: RootRequest,
  request: SecretRequest,
): Promise<boolean> {
  try {
    const res = await root.request(`${root.apiBase()}${request.declinePath}${query(request)}`, {
      method: "POST",
      cache: "no-store",
    });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}

/**
 * The secret capture card for `request_secret` (#5703): the kit's
 * `SecretCaptureCard` in a dialog, opened by a `secret_request` and answered
 * over the secret request route rather than the socket. It closes when the
 * host took the value or the decline, or when the host reports the request
 * closed (`secret_request_closed`). A scrim tap does not decline: a typed
 * value is not lost to a stray tap.
 */
export function SecretCaptureHost() {
  const root = useBrainUiRoot();
  const request = useSecretRequestStore((s) => s.request);
  const close = useSecretRequestStore((s) => s.close);
  // Which request's decline could not be sent, so another request never inherits the alert.
  const [declineFailed, setDeclineFailed] = useState<string | null>(null);

  const store = useCallback(
    async (value: string) => {
      if (!request) return;
      await submitSecretValue(root, request, value);
      close(request.requestId);
    },
    [root, request, close],
  );
  const decline = useCallback(() => {
    if (!request) return;
    void declineSecretRequest(root, request).then((ok) => {
      setDeclineFailed(ok ? null : request.requestId);
      if (ok) close(request.requestId);
    });
  }, [root, request, close]);

  if (!request) return null;
  return (
    <Overlay
      open
      variant="dialog"
      size="md"
      label={`Enter ${request.name}`}
      closedBy="closerequest"
      data-secret-capture-dialog=""
      onClose={(reason) => {
        if (reason !== "scrim") decline();
      }}
    >
      <SecretCaptureCard
        key={request.requestId}
        name={request.name}
        purpose={request.purpose}
        origins={request.origins}
        placement={request.placement}
        existing={request.existing}
        onStore={store}
        onDecline={decline}
      />
      {declineFailed === request.requestId ? (
        <p role="alert" className="mt-2 text-sm text-destructive" data-secret-decline-failed="">
          The decline could not be sent. Check the connection and try again.
        </p>
      ) : null}
    </Overlay>
  );
}
