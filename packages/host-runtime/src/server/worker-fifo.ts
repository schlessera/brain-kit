/**
 * Direct POSIX `mkfifo(2)` via libc FFI on Linux/Bun, avoiding per-launch
 * `/usr/bin/mkfifo` subprocess spawns while preserving exact `0600` FIFO
 * semantics and falling back to the `mkfifo` binary when FFI is unavailable.
 */
import { chmodSync } from "node:fs";
import { createRequire } from "node:module";

interface NativeMkfifo {
  mkfifo(path: string, mode: number): void;
}

let cached: NativeMkfifo | null | undefined;

function loadNativeMkfifo(): NativeMkfifo | undefined {
  if (cached !== undefined) return cached ?? undefined;
  cached = null;
  if (process.platform !== "linux" || !process.versions.bun) return undefined;
  try {
    const { dlopen, ptr, read } = createRequire(import.meta.url)(
      "bun:ffi",
    ) as typeof import("bun:ffi");
    const api = dlopen("libc.so.6", {
      mkfifo: { args: ["ptr", "u32"], returns: "i32" },
      __errno_location: { args: [], returns: "ptr" },
    });
    if (!api.symbols.__errno_location()) {
      api.close();
      return undefined;
    }
    const encoder = new TextEncoder();
    cached = {
      mkfifo(path: string, mode: number) {
        const bytes = encoder.encode(`${path}\0`);
        const rc = api.symbols.mkfifo(ptr(bytes), mode);
        if (rc < 0) {
          const errnoPtr = api.symbols.__errno_location();
          const code = errnoPtr ? read.i32(errnoPtr, 0) || -1 : -1;
          throw Object.assign(new Error(`errno ${code}`), { errno: code });
        }
        // Apply exact mode regardless of process umask (matching `mkfifo -m 600`).
        chmodSync(path, mode);
      },
    };
  } catch {
    /* Unavailable libc/FFI falls back to the `mkfifo` binary. */
  }
  return cached ?? undefined;
}

/**
 * Create every FIFO path at `mode` via libc `mkfifo(2)`. Returns `true` when
 * handled natively, or `false` when the caller should fall back to `/usr/bin/mkfifo`.
 */
export function createNativeFifos(
  paths: readonly string[],
  mode: number,
  errorPrefix: string,
): boolean {
  const native = loadNativeMkfifo();
  if (!native) return false;
  for (const path of paths) {
    try {
      native.mkfifo(path, mode);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${errorPrefix}: ${detail}`, { cause: error });
    }
  }
  return true;
}
