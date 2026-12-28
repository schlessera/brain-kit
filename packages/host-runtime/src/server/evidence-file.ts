import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import {
  EVIDENCE_CHUNK_BYTES,
  type EvidenceStream,
  type EvidenceStreamKind,
} from "@schlessera/brain-ui-sdk/server";

/**
 * Holds one plain, single-name file open and reads the bytes it had at open
 * (#2776). Both backends' evidence streams are this. It never follows a link,
 * never waits on a special file, and keeps one 64 KiB buffer, so its memory
 * does not grow with the file. A rename over the path does not change what it
 * reads; a truncation ends the stream early, which the host refuses.
 *
 * Null when there is no such file. `onClose` runs exactly once, also when the
 * open itself is refused.
 */
export async function openEvidenceFile(options: {
  path: string;
  kind: EvidenceStreamKind;
  signal: AbortSignal;
  subordinateFiles?: number;
  onClose?: () => void;
}): Promise<EvidenceStream | null> {
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    options.onClose?.();
  };
  let handle: FileHandle | undefined;
  try {
    options.signal.throwIfAborted();
    handle = await open(
      options.path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await handle.stat();
    options.signal.throwIfAborted();
    if (!info.isFile() || info.nlink !== 1) {
      await handle.close();
      release();
      return null;
    }
    const held = handle,
      storedBytes = info.size;
    let closing: Promise<void> | undefined;
    return {
      kind: options.kind,
      admitted: { storedBytes, compressed: options.kind === "claude-jsonl-gz" },
      ...(options.subordinateFiles ? { subordinateFiles: options.subordinateFiles } : {}),
      async *chunks() {
        const buffer = new Uint8Array(EVIDENCE_CHUNK_BYTES);
        for (let offset = 0; offset < storedBytes;) {
          options.signal.throwIfAborted();
          const { bytesRead } = await held.read(
            buffer,
            0,
            Math.min(buffer.length, storedBytes - offset),
            offset,
          );
          if (bytesRead === 0) return;
          offset += bytesRead;
          yield buffer.subarray(0, bytesRead);
        }
      },
      close: () => (closing ??= held.close().finally(release)),
    };
  } catch (error) {
    await handle?.close().catch(() => {});
    release();
    if (["ENOENT", "ELOOP", "ENXIO"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return null;
    throw error;
  }
}
