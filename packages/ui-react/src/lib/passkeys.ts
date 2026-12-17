import type { BrainApi } from "./api-client.js";

/**
 * Thin ceremony wrappers around @simplewebauthn/browser. All server calls go
 * through the supplied API. Cancellation prevents starting a stale prompt or
 * submitting its result; the browser library owns the page-wide prompt itself.
 *
 * The WebAuthn library is imported on demand only when an authentication or
 * registration ceremony starts, keeping it out of the initial page bundle.
 */

export function supportsPasskeys(): boolean {
  return (
    typeof globalThis !== "undefined" &&
    globalThis.PublicKeyCredential !== undefined &&
    typeof globalThis.PublicKeyCredential === "function"
  );
}

export function supportsAutofill(): Promise<boolean> {
  if (!supportsPasskeys()) return Promise.resolve(false);
  const pkc = globalThis.PublicKeyCredential as unknown as {
    isConditionalMediationAvailable?: () => Promise<boolean>;
  };
  if (typeof pkc.isConditionalMediationAvailable !== "function") {
    return Promise.resolve(false);
  }
  return pkc.isConditionalMediationAvailable();
}

/** True for the user dismissing/cancelling the OS passkey prompt. */
export function isUserCancel(err: unknown): boolean {
  return err instanceof Error && (err.name === "NotAllowedError" || err.name === "AbortError");
}

/**
 * Full login ceremony. With `useBrowserAutofill`, resolves only if the user
 * picks a passkey from the input's autofill suggestions (conditional UI).
 */
export async function loginWithPasskey(
  api: BrainApi,
  opts?: {
    signal?: AbortSignal;
    useBrowserAutofill?: boolean;
  },
): Promise<void> {
  opts?.signal?.throwIfAborted();
  const [optionsJSON, { startAuthentication }] = await Promise.all([
    api.passkeyLoginOptions(),
    import("@simplewebauthn/browser"),
  ]);
  opts?.signal?.throwIfAborted();
  const response = await startAuthentication({
    optionsJSON,
    useBrowserAutofill: opts?.useBrowserAutofill ?? false,
  });
  opts?.signal?.throwIfAborted();
  await api.passkeyLoginVerify(response);
}

/** Full registration ceremony (requires an authenticated session). */
export async function registerPasskey(
  api: BrainApi,
  label?: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const [optionsJSON, { startRegistration }] = await Promise.all([
    api.passkeyRegisterOptions(),
    import("@simplewebauthn/browser"),
  ]);
  signal?.throwIfAborted();
  const response = await startRegistration({ optionsJSON });
  signal?.throwIfAborted();
  await api.passkeyRegisterVerify(response, label);
}
