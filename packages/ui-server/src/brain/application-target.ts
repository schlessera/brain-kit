/** Descriptor-anchored Markdown base target reader, decoupled from host-boundary/env imports. */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { BRAIN_APPLICATION_MAX_BYTES } from "@schlessera/brain-ui-sdk/server";
import type { ProviderMaskGuard } from "./provider-mask-refusal.js";

export const contentHash = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

interface ApplicationDirectory {
  fd: number;
  path: string;
  dev: number;
  ino: number;
}

export interface ApplicationTarget {
  path: string;
  at: string;
  chain: ApplicationDirectory[];
  content: string | null;
  hash: string | null;
  mode?: number;
}

export class ApplicationRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function refuseApplication(code: string, message: string): never {
  throw new ApplicationRefusal(code, message);
}

export const applicationErrno = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
export const applicationAt = (dir: ApplicationDirectory, name: string) =>
  `/proc/self/fd/${dir.fd}/${name}`;
const applicationDirectoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

export function validateApplicationPath(path: string): void {
  const parts = path.split("/");
  if (
    parts.some((p) => !p || p === "." || p === "..") ||
    path.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(path)
  )
    refuseApplication(
      "invalid_target",
      "Use an exact repository-relative path without traversal or control characters.",
    );
  const folded = parts.map((p) => p.normalize("NFKC").toLowerCase());
  if (folded[0] === "context" && (folded.length === 1 || folded[1] === "policies"))
    refuseApplication(
      "policy_denied",
      "Agent applications cannot change context/policies or its ancestors or aliases.",
    );
  // The privileged route accepts documents, not executable configuration,
  // databases, images, directories, device files or repository metadata.
  const hiddenSegment = parts.find((p) => p.startsWith("."));
  if (hiddenSegment) {
    const scratchHint =
      parts[0] === ".brain" && parts[1] === "scratch"
        ? " Use the worker shell for scratch files when that area is writable."
        : "";
    refuseApplication(
      "unsupported_kind",
      `Hidden path segment "${hiddenSegment}" is not supported. Hidden files and directories are not written by this route.${scratchHint}`,
    );
  }
  if (!path.endsWith(".md"))
    refuseApplication(
      "unsupported_kind",
      "Only ordinary UTF-8 Markdown document files are supported by this route.",
    );
}

function openApplicationDirectory(path: string): ApplicationDirectory {
  const fd = openSync(path, applicationDirectoryFlags);
  const info = fstatSync(fd);
  return { fd, path, dev: info.dev, ino: info.ino };
}

export function closeApplicationTarget(target: ApplicationTarget): void {
  for (const dir of target.chain.reverse()) closeSync(dir.fd);
}

function readApplicationRegular(path: string, onMode?: (mode: number) => void): string | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (applicationErrno(error) === "ENOENT") return null;
    if (applicationErrno(error) === "ELOOP")
      refuseApplication("alias_denied", "The target is a symlink; no change was applied.");
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1)
      refuseApplication("alias_denied", "The target must be a regular file with exactly one link.");
    if (info.size > BRAIN_APPLICATION_MAX_BYTES)
      refuseApplication(
        "payload_too_large",
        "The existing document exceeds the application byte bound.",
      );
    onMode?.(info.mode & 0o7777);
    const bytes = readFileSync(fd);
    if (bytes.length > BRAIN_APPLICATION_MAX_BYTES)
      refuseApplication(
        "payload_too_large",
        "The existing document exceeds the application byte bound.",
      );
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return refuseApplication("unsupported_kind", "The target is not a UTF-8 document.");
    }
  } finally {
    closeSync(fd);
  }
}

export function openApplicationTarget(
  root: string,
  path: string,
  create: boolean,
  created: string[] = [],
): ApplicationTarget {
  validateApplicationPath(path);
  const chain: ApplicationDirectory[] = [];
  try {
    chain.push(openApplicationDirectory(root));
    const parts = path.split("/");
    for (const part of parts.slice(0, -1)) {
      const parent = chain.at(-1)!;
      const anchored = applicationAt(parent, part);
      try {
        chain.push(openApplicationDirectory(anchored));
      } catch (error) {
        if (applicationErrno(error) === "ENOENT" && create) {
          mkdirSync(anchored, { mode: 0o755 });
          created.push(join(parent.path, part));
          chain.push(openApplicationDirectory(anchored));
        } else if (applicationErrno(error) === "ENOTDIR" || applicationErrno(error) === "ELOOP") {
          refuseApplication(
            "alias_denied",
            "A target directory is a symlink or is not a directory.",
          );
        } else throw error;
      }
      // Store the visible identity independently from descriptor-relative I/O.
      chain.at(-1)!.path = join(parent.path, part);
    }
    const target = applicationAt(chain.at(-1)!, parts.at(-1)!);
    let mode: number | undefined;
    const content = readApplicationRegular(target, (value) => {
      mode = value;
    });
    return {
      path,
      at: target,
      chain,
      content,
      mode,
      hash: content === null ? null : contentHash(content),
    };
  } catch (error) {
    for (const entry of chain.reverse()) closeSync(entry.fd);
    throw error;
  }
}

export function verifyApplicationTarget(target: ApplicationTarget, expected: string | null): void {
  for (const dir of target.chain) {
    let info;
    try {
      info = lstatSync(dir.path);
    } catch {
      return refuseApplication(
        "topology_changed",
        "A target directory changed during application.",
      );
    }
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.dev !== dir.dev ||
      info.ino !== dir.ino
    )
      refuseApplication("topology_changed", "A target directory changed during application.");
  }
  const content = readApplicationRegular(target.at);
  if ((content === null ? null : contentHash(content)) !== expected)
    refuseApplication(
      "stale_base",
      "The document changed since its stated base. Read it again; no merge or overwrite was applied.",
    );
}

/**
 * A contained read supplies the exact base needed by new hosted tool schemas.
 * A turn's provider masks refuse before anything is opened (#2690).
 */
export function readBrainApplicationBase(
  root: string,
  path: string,
  masks?: { guard: ProviderMaskGuard; tool: string },
): { content: string; expectedBaseHash: string } {
  masks?.guard.assert(masks.tool, [path]);
  const target = openApplicationTarget(realpathSync(root), path, false);
  try {
    if (target.content === null) refuseApplication("missing_document", "Document not found.");
    verifyApplicationTarget(target, target.hash);
    return { content: target.content!, expectedBaseHash: target.hash! };
  } finally {
    closeApplicationTarget(target);
  }
}
