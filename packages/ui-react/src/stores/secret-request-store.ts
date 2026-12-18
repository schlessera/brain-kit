import { useRootStore } from "../root-context.js";
import { defaultRoot } from "../default-root.js";
import type { SecretRequestState } from "./secret-request-state.js";
export * from "./secret-request-state.js";

/** Hook reads the current provider. Statics address the default app only. */
export const useSecretRequestStore = Object.assign(function useSecretRequestStore<T>(
  selector: (state: SecretRequestState) => T,
): T {
  return useRootStore("secrets", selector);
}, defaultRoot.stores.secrets);
