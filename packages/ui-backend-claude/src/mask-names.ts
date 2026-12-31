/**
 * How a Claude turn names a painted mask. The host reads these through the
 * loaded backend package, so what it checks and what the tool writes agree.
 */
import { extname, relative, resolve, sep } from "node:path";

/**
 * The mask beside a submitted image: `x.png` becomes `x-mask.png`, from the
 * path as submitted.
 *
 * @experimental (#2772); may change before 1.0.
 */
export function claudeMaskFilename(
  submittedImagePath: string,
  _canonicalImagePath: string,
): string {
  const extension = extname(submittedImagePath);
  return `${submittedImagePath.slice(0, submittedImagePath.length - extension.length)}-mask.png`;
}

/**
 * The brain-relative mask path the tool reports, through any link the submitted
 * path used.
 *
 * @experimental (#2772); may change before 1.0.
 */
export function claudeReportedMaskPath(
  brainPath: string,
  maskPath: string,
  _absoluteMaskPath: string,
  _canonicalMaskPath: string,
): string {
  return relative(brainPath, resolve(brainPath, maskPath)).split(sep).join("/");
}
