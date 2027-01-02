import type { BrainApi } from "../lib/api-client.js";

/** Concrete dependencies shared by the store factories of one UI root. */
export interface StoreEnvironment {
  api: BrainApi;
  apiBase: () => string;
  request: (url: string, init?: RequestInit) => Promise<Response>;
  storage: () => Storage | null;
  storageKey: (key: string) => string;
  /**
   * Start watching the root's sign-in (`watchSignIn`, `lib/auth-lock.ts`):
   * the check it returns says whether that sign-in ended since.
   */
  watchSignIn: () => () => boolean;
}

type PreferenceEnvironment = Pick<StoreEnvironment, "storage"> | undefined;

// Only for optional preferences. Accessing window.localStorage itself can
// throw, as can individual operations. Ownership checks need their own errors.
export function readPreference(env: PreferenceEnvironment, key: string): string | null {
  try {
    return env?.storage()?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writePreference(env: PreferenceEnvironment, key: string, value: string | null) {
  try {
    const storage = env?.storage();
    if (value === null) storage?.removeItem(key);
    else storage?.setItem(key, value);
  } catch {
    // The store keeps the current choice for this page.
  }
}
