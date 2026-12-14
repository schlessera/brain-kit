import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";

export type FsyncKind = "file" | "dir";

export interface FsyncRecord {
  kind: FsyncKind;
  blocking: boolean;
  ticksDuring: number;
  fd: number;
}

export interface SlowFsyncOptions {
  /** Synchronous stall duration applied when `fsyncSync` is called. */
  syncStallMs?: number;
  /** Async hook invoked before each off-loop `fsync` (`FileHandle.sync` or `fs.fsync`). */
  onAsyncFsync?: (event: {
    kind: FsyncKind;
    fd: number;
    index: number;
    ticks: () => number;
  }) => Promise<void> | void;
  /** Optional hook invoked when `fsyncSync` is called (after `syncStallMs`). */
  onSyncFsync?: (event: { kind: FsyncKind; fd: number; index: number }) => void;
}

export interface SlowFsyncFault {
  readonly records: readonly FsyncRecord[];
  readonly ticks: () => number;
  restore(): void;
}

function classifyFd(fd: number): FsyncKind {
  try {
    return fs.fstatSync(fd).isDirectory() ? "dir" : "file";
  } catch {
    return "file";
  }
}

/**
 * Intercepts every Node/Bun fsync entry point (`fs.fsyncSync`, `fs.fsync`, and
 * `FileHandle.prototype.sync`), classifies file vs directory descriptors, and
 * tracks 1 ms event-loop ticks and maximum tick gap while each fsync runs.
 */
export async function installSlowFsyncFault(
  options: SlowFsyncOptions = {},
): Promise<SlowFsyncFault> {
  const syncStallMs = options.syncStallMs ?? 50;
  const probe = await open(tmpdir(), "r");
  const handleProto = Object.getPrototypeOf(probe) as { sync(): Promise<void> };
  await probe.close();

  const originalSync = fs.fsyncSync;
  const originalAsync = fs.fsync;
  const originalHandleSync = handleProto.sync;

  const records: FsyncRecord[] = [];
  let tickCount = 0;
  let fileIndex = 0;
  let dirIndex = 0;

  const nextIndex = (kind: FsyncKind) => (kind === "dir" ? ++dirIndex : ++fileIndex);

  const timer = setInterval(() => {
    tickCount++;
  }, 1);

  const syncSpy = spyOn(fs, "fsyncSync").mockImplementation(((fd: number) => {
    const kind = classifyFd(fd);
    const index = nextIndex(kind);
    const before = tickCount;
    // Kept real time: blocking the thread models a slow kernel fsyncSync stall.
    if (syncStallMs > 0) Bun.sleepSync(syncStallMs);
    options.onSyncFsync?.({ kind, fd, index });
    try {
      originalSync(fd);
    } finally {
      records.push({ kind, blocking: true, ticksDuring: tickCount - before, fd });
    }
  }) as typeof fs.fsyncSync);

  const handleSpy = spyOn(handleProto, "sync").mockImplementation(async function (this: {
    fd: number;
  }) {
    const fd = this.fd;
    const kind = classifyFd(fd);
    const index = nextIndex(kind);
    const before = tickCount;
    try {
      await options.onAsyncFsync?.({ kind, fd, index, ticks: () => tickCount });
      await originalHandleSync.call(this);
    } finally {
      records.push({ kind, blocking: false, ticksDuring: tickCount - before, fd });
    }
  });

  const asyncSpy = spyOn(fs, "fsync").mockImplementation(((
    fd: number,
    callback: (error: NodeJS.ErrnoException | null) => void,
  ) => {
    const kind = classifyFd(fd);
    const index = nextIndex(kind);
    const before = tickCount;
    void Promise.resolve()
      .then(() => options.onAsyncFsync?.({ kind, fd, index, ticks: () => tickCount }))
      .then(
        () => {
          originalAsync(fd, (error) => {
            records.push({ kind, blocking: false, ticksDuring: tickCount - before, fd });
            callback(error);
          });
        },
        (error: unknown) => {
          records.push({ kind, blocking: false, ticksDuring: tickCount - before, fd });
          callback(error as NodeJS.ErrnoException);
        },
      );
  }) as typeof fs.fsync);

  let restored = false;
  return {
    records,
    ticks: () => tickCount,
    restore() {
      if (restored) return;
      restored = true;
      clearInterval(timer);
      syncSpy.mockRestore();
      handleSpy.mockRestore();
      asyncSpy.mockRestore();
    },
  };
}
