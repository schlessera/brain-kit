/**
 * How the turn's backend names a painted mask, read from its loaded package
 * (#2772). The rule belongs to the backend: the host applies a mask only under
 * the name that backend's own tool derives, and depends on neither package.
 */
import { loadBackendModule } from "./backend.js";

export type MaskBackend = "claude" | "pi";
export type MaskFilename = (submittedImagePath: string, canonicalImagePath: string) => string;

const EXPORTS = { claude: "claudeMaskFilename", pi: "piMaskFilename" } as const;

export async function loadMaskFilename(
  backend: MaskBackend,
  importer?: (specifier: string) => Promise<unknown>,
): Promise<MaskFilename> {
  const name = EXPORTS[backend];
  const found = ((await loadBackendModule(backend, importer)) as Record<string, unknown>)[name];
  if (typeof found !== "function")
    throw new Error(
      `The installed ${backend} backend package does not export the ${name} this server needs. ` +
        "Install the version that matches the server.",
    );
  return found as MaskFilename;
}
