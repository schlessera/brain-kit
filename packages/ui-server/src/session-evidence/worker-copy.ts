import {
  constants,
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  unlinkSync,
} from "node:fs";
import { open, rename, type FileHandle } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import {
  at,
  directoryPath,
  errno,
  openDirectory,
  SESSION_EXPORT_COPY_DIR,
  TURN_TEMP_ROOT,
  turnTempSpace,
} from "@schlessera/brain-ui-sdk/internal";
import type { SessionExportCopyRefusal } from "@schlessera/brain-ui-sdk/protocol";
import type { TurnTempAccess } from "@schlessera/brain-ui-sdk/server";
import { ExportTransferStopped, type ExportRequester, type SessionExports } from "./exports.js";

const MIB = 1024 * 1024;
const PAGE = 4096;
/** Left free for the worker's own work beside the copy. */
const SPARE_BYTES = MIB;
const READ_BYTES = 64 * 1024;
const DIR_NAME = SESSION_EXPORT_COPY_DIR.slice(TURN_TEMP_ROOT.length + 1);

type WorkerCopy =
  | {
      readonly complete: { readonly path: string; readonly bytes: number; readonly sha256: string };
    }
  | {
      readonly refused: SessionExportCopyRefusal;
      /** A partial copy that could not be removed. */
      readonly residual?: { readonly path: string; readonly bytes: number };
    };

const refusal = (
  code: SessionExportCopyRefusal["code"],
  retry: boolean,
  details: Omit<SessionExportCopyRefusal, "code" | "retry"> = {},
): SessionExportCopyRefusal => ({ code, retry, ...details });

/**
 * Copies one finished export into the running worker's `/tmp/brain-exports/`
 * (#2778, N4). It is a transfer like any download: the same slot, deadline,
 * expiry and rights. The worker owns that tree, so every name is opened from
 * the held root without following a link, and the copy is called complete
 * only once its own bytes were read back, matched, and are the file the
 * answered path names.
 */
export async function copyToWorker(
  exports: Pick<SessionExports, "permits" | "status" | "open">,
  requester: ExportRequester,
  id: string,
  access: TurnTempAccess | undefined,
  signal: AbortSignal,
): Promise<WorkerCopy> {
  if (signal.aborted) return { refused: refusal("cancelled", true) };
  if (!exports.permits(requester)) return { refused: refusal("not-permitted", false) };
  const status = exports.status(requester, id);
  if (!status) return { refused: refusal("unknown-export", false) };
  if ("refused" in status) return status;

  const root = access?.root();
  let rootFd: number;
  try {
    if (!access || !root) return { refused: refusal("no-worker", false) };
    rootFd = openDirectory(directoryPath(root));
  } catch {
    return { refused: refusal("no-worker", false) };
  }
  try {
    if (status.artifact) {
      const needed = Math.ceil(status.artifact.bytes / PAGE) * PAGE + SPARE_BYTES;
      const { freeBytes } = turnTempSpace(root, access.allowanceBytes);
      if (freeBytes < needed)
        return {
          refused: refusal("worker-capacity", true, {
            limitBytes: needed,
            observedBytes: freeBytes,
          }),
        };
    }
    const transfer = await exports.open(requester, id, signal);
    if (!transfer) return { refused: refusal("revoked", false) };
    if ("refused" in transfer) return transfer;
    const reader = transfer.stream.getReader();
    try {
      return await write(rootFd, transfer, reader, () => {
        if (signal.aborted) throw new ExportTransferStopped("cancelled");
        if (!exports.permits(requester)) throw new ExportTransferStopped("revoked");
      });
    } finally {
      // Gives the slot back when the copy stopped before the last byte.
      await reader.cancel().catch(() => {});
    }
  } catch (error) {
    return { refused: whyStopped(error) };
  } finally {
    closeSync(rootFd);
  }
}

async function write(
  rootFd: number,
  { filename, bytes, sha256 }: { filename: string; bytes: number; sha256: string },
  reader: ReadableStreamDefaultReader<Uint8Array>,
  check: () => void,
): Promise<WorkerCopy> {
  const dir = openCopyDirectory(rootFd);
  const name = `session-export-${filename.replace(/^session-/, "")}`;
  const part = `${name}.${randomBytes(4).toString("hex")}.part`;
  let file: FileHandle | undefined,
    /** The name the file is under now, until it is the finished copy. */
    partial: string | undefined,
    written = 0;
  try {
    file = await open(
      at(dir, part),
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o644,
    );
    partial = part;
    // Readable by a worker that runs as another user, whatever the server's umask;
    // nobody else sees this /tmp.
    await file.chmod(0o644);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let from = 0; from < value.length;) {
        const { bytesWritten } = await file.write(value, from, value.length - from, written);
        from += bytesWritten;
        written += bytesWritten;
      }
    }
    await file.sync();
    if ((await hashOf(file)) !== sha256) throw new Error("the copy does not match the export");
    check();
    const own = await file.stat();
    const names = (entry: string) => {
      const found = lstatSync(at(dir, entry), { throwIfNoEntry: false });
      return found?.ino === own.ino && found.dev === own.dev && found.nlink === 1;
    };
    if (own.size !== bytes || !names(part)) throw new Error("the copy was changed");
    await rename(at(dir, part), at(dir, name));
    partial = name;
    const reached = lstatSync(at(rootFd, DIR_NAME), { throwIfNoEntry: false });
    if (!names(name) || reached?.ino !== fstatSync(dir).ino) throw new Error("the copy was moved");
    partial = undefined;
    return { complete: { path: `${SESSION_EXPORT_COPY_DIR}/${name}`, bytes, sha256 } };
  } catch (error) {
    const refused = whyStopped(error);
    if (!partial || removed(dir, partial)) return { refused };
    return { refused, residual: { path: `${SESSION_EXPORT_COPY_DIR}/${partial}`, bytes: written } };
  } finally {
    await file?.close().catch(() => {});
    closeSync(dir);
  }
}

/** `brain-exports` in the worker's `/tmp`: a real directory on that mount, made if absent. */
function openCopyDirectory(rootFd: number): number {
  let made = true;
  try {
    mkdirSync(at(rootFd, DIR_NAME), { mode: 0o755 });
  } catch (error) {
    if (errno(error) !== "EEXIST") throw error;
    made = false;
  }
  const dir = openDirectory(at(rootFd, DIR_NAME));
  if (fstatSync(dir).dev === fstatSync(rootFd).dev) {
    // The server's umask may have kept a worker under another user out.
    if (made) fchmodSync(dir, 0o755);
    return dir;
  }
  closeSync(dir);
  throw new Error("the copy directory is on another mount");
}

function removed(dir: number, name: string): boolean {
  try {
    unlinkSync(at(dir, name));
  } catch {
    /* Whether it is gone is what counts. */
  }
  try {
    return lstatSync(at(dir, name), { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

async function hashOf(file: FileHandle): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256"),
    buffer = new Uint8Array(READ_BYTES);
  for (let from = 0; ;) {
    const { bytesRead } = await file.read(buffer, 0, buffer.length, from);
    if (bytesRead === 0) return hash.digest("hex");
    hash.update(buffer.subarray(0, bytesRead));
    from += bytesRead;
  }
}

function whyStopped(error: unknown): SessionExportCopyRefusal {
  if (error instanceof ExportTransferStopped)
    switch (error.code) {
      case "cancelled":
      case "artifact-lost":
      case "interrupted":
        return refusal(error.code, true);
      case "revoked":
        return refusal("revoked", false);
      default:
        return refusal("incomplete", true);
    }
  const code = errno(error);
  if (code === "ENOSPC" || code === "EDQUOT") return refusal("worker-capacity", true);
  // A turn temp this server may not write to stays that way for the turn.
  return refusal("incomplete", code !== "EACCES" && code !== "EPERM");
}
