/**
 * Zero-dependency extension-discovery policy rule (#3658, #6300).
 * Kept separate from `extension-inspection.ts` so `worker-entry.ts` can read
 * the policy without pulling in Pi's package manager or top-level barrel.
 */

/**
 * Whether a backend option set loads Pi extensions (#3658): only an explicit
 * `true`. Every path that decides it (backend, worker entry, execution proof)
 * reads this one rule.
 */
export function discoversPiExtensions(options: { loadExtensions?: boolean }): boolean {
  return options.loadExtensions === true;
}

/** The hosted setting that turns extension discovery back on (#3658). */
export const PI_EXTENSIONS_ENV = "BRAIN_UI_PI_EXTENSIONS";
