/**
 * How a pi turn names a painted mask. The host reads these through the loaded
 * backend package, so what it checks and what the tool writes agree.
 */
import { extname } from "node:path";

/**
 * The mask beside a submitted image: `x.png` becomes `x.mask.png`, from the
 * canonical path.
 *
 * @experimental (#2772); may change before 1.0.
 */
export function piMaskFilename(_submittedImagePath: string, canonicalImagePath: string): string {
  // Faithful port, quirk included: pi built the destination by compiling the
  // extension into a RegExp, so an extension carrying regex syntax does not
  // match its own filename and the extension is KEPT ("x.png+" wrote
  // "x.png+.mask.png", not "x.mask.png"). Slicing the extension off instead
  // would redirect those writes onto a different file, which an image rollback
  // cannot undo. Behaviour-preserving beats tidy here; changing it is a
  // separate change with `wx` writes and a collision test.
  const extension = extname(canonicalImagePath);
  return `${canonicalImagePath.replace(new RegExp(`${extension}$`), "")}.mask.png`;
}

/**
 * The mask path the tool reports: brain-relative, or absolute when the brain's
 * configured root is itself a link.
 *
 * @experimental (#2772); may change before 1.0.
 */
export function piReportedMaskPath(
  brainPath: string,
  _maskPath: string,
  absoluteMaskPath: string,
  _canonicalMaskPath: string,
): string {
  // Preserve pi's pre-consolidation reporting rule exactly. BrainAccess.root
  // retains the configured path, so a symlinked repo root makes the canonical
  // filename absolute in the result rather than repo-relative. This uses the
  // filename before destination containment, not the canonical write target,
  // because an existing mask-file symlink historically remained visible.
  return absoluteMaskPath.startsWith(brainPath)
    ? absoluteMaskPath.slice(brainPath.length).replace(/^\//, "")
    : absoluteMaskPath;
}
