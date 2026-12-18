/** Acquire the pinned browser image before entering offline proof (#6195).
 * A single slow registry connection can otherwise occupy a runner for 14 minutes.
 * Retry only a timed-out pull. Never retry a test or change the digest. */
import { resolveBrowserPin } from "./captures/provenance";
import { prepareBrowserImage } from "./ci-browser-image-core.mjs";

export { prepareBrowserImage };

if (import.meta.main) {
  const { image } = await resolveBrowserPin(process.cwd());
  await prepareBrowserImage(image);
}
