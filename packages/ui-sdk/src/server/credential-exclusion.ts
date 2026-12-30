/** Cross-process exclusion for host credential reads/refresh and credentialed maintenance. */
import { constants, closeSync, fstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { constants as osConstants } from "node:os";
import { join, resolve } from "node:path";

const LOCK_EX = 2;
const LOCK_NB = 4;

interface NativeFlock {
  tryLock(fd: number): "acquired" | "busy" | "unavailable";
}

let nativeFlock: NativeFlock | null | undefined;

/** Node consumers can import the package without evaluating bun:ffi or dlopen. */
function loadNativeFlock(): NativeFlock | undefined {
  if (nativeFlock !== undefined) return nativeFlock ?? undefined;
  nativeFlock = null;
  if (process.platform !== "linux" || !process.versions.bun) return undefined;
  try {
    const { dlopen, read } = createRequire(import.meta.url)("bun:ffi") as typeof import("bun:ffi");
    const api = dlopen("libc.so.6", {
      flock: { args: ["i32", "i32"], returns: "i32" },
      __errno_location: { args: [], returns: "ptr" },
    });
    if (!api.symbols.__errno_location()) {
      api.close();
      return undefined;
    }
    const { EAGAIN, EWOULDBLOCK, EINTR } = osConstants.errno;
    nativeFlock = {
      tryLock(fd: number) {
        for (;;) {
          if (api.symbols.flock(fd, LOCK_EX | LOCK_NB) === 0) return "acquired";
          const errnoPtr = api.symbols.__errno_location();
          const code = errnoPtr ? read.i32(errnoPtr, 0) || -1 : -1;
          if (code === EINTR) continue;
          if (code === EAGAIN || code === EWOULDBLOCK) return "busy";
          return "unavailable";
        }
      },
    };
  } catch {
    /* Unavailable libc/FFI falls back to the `flock` binary. */
  }
  return nativeFlock ?? undefined;
}

/**
 * Which lock directory an exclusion is held in; the host's own by default.
 *
 * @experimental Backend toolkit (#6814); may change before 1.0.
 */
export interface HostCredentialDomain {
  /** Trusted operational state, outside repository input. Tests supply their own private domain. */
  directory: string;
}
/**
 * The exclusion was not acquired: another holder has it, the host cannot lock, or the caller stopped waiting.
 *
 * @experimental Backend toolkit (#6814); may change before 1.0.
 */
export class HostCredentialExclusionError extends Error {
  constructor(readonly reason: "busy" | "unavailable" | "cancelled") {
    super(`Host credential maintenance ${reason}.`);
    this.name = "HostCredentialExclusionError";
  }
}
function check(signal?: AbortSignal): void {
  if (signal?.aborted) throw new HostCredentialExclusionError("cancelled");
}

/**
 * Kernel flock belongs to an open-file description. The short trusted flock
 * process acquires it on inherited fd3; the server retains that same open-file
 * description until release. No shell, repository program, credential or host
 * environment enters the helper. Process exit closes the FD and releases the
 * lock without guessing about a stale PID or deleting another owner's file.
 *
 * @experimental Backend toolkit (#6814); may change before 1.0.
 */
export async function acquireHostCredentialExclusion(
  options: {
    domain?: HostCredentialDomain;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<{ release(): void }> {
  check(options.signal);
  const timeout = options.timeoutMs ?? 0;
  if (!Number.isFinite(timeout) || timeout < 0)
    throw new HostCredentialExclusionError("unavailable");
  let directory: number | undefined, fd: number | undefined;
  try {
    // Server and cron must agree even when their TMPDIR settings differ.
    const path = resolve(
      options.domain?.directory ??
        join("/tmp", `brain-host-credentials-${process.getuid?.() ?? 0}`),
    );
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (realpathSync(path) !== path) throw new HostCredentialExclusionError("unavailable");
    directory = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const info = fstatSync(directory);
    if (info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700)
      throw new HostCredentialExclusionError("unavailable");
    fd = openSync(
      `/proc/self/fd/${directory}/credentials.lock`,
      constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
    const file = fstatSync(fd);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      file.uid !== process.getuid?.() ||
      (file.mode & 0o777) !== 0o600 ||
      file.size !== 0
    ) {
      throw new HostCredentialExclusionError("unavailable");
    }
    const native = loadNativeFlock();
    const flock = native ? undefined : Bun.which("flock", { PATH: "/usr/bin:/bin" });
    if (!native && !flock) throw new HostCredentialExclusionError("unavailable");
    const started = performance.now();
    for (;;) {
      check(options.signal);
      let status: "acquired" | "busy" | "unavailable";
      if (native) {
        status = native.tryLock(fd);
      } else {
        const result = Bun.spawnSync([flock!, "--exclusive", "--nonblock", "3"], {
          cwd: "/",
          env: { PATH: "/usr/bin:/bin", LANG: "C" },
          stdio: ["ignore", "pipe", "pipe", fd],
          timeout: 5_000,
        });
        status =
          result.exitCode === 0 ? "acquired" : result.exitCode === 1 ? "busy" : "unavailable";
      }
      if (status === "acquired") {
        check(options.signal);
        const held = fd;
        fd = undefined;
        let released = false;
        return {
          release() {
            if (!released) {
              released = true;
              closeSync(held);
            }
          },
        };
      }
      if (status !== "busy") throw new HostCredentialExclusionError("unavailable");
      const left = timeout - (performance.now() - started);
      if (left <= 0) throw new HostCredentialExclusionError("busy");
      await new Promise<void>((done, reject) => {
        const cancel = () => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", cancel);
          reject(new HostCredentialExclusionError("cancelled"));
        };
        const timer = setTimeout(
          () => {
            options.signal?.removeEventListener("abort", cancel);
            done();
          },
          Math.min(left, 25),
        );
        options.signal?.addEventListener("abort", cancel, { once: true });
        if (options.signal?.aborted) cancel();
      });
    }
  } catch (error) {
    if (error instanceof HostCredentialExclusionError) throw error;
    throw new HostCredentialExclusionError("unavailable");
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (directory !== undefined) closeSync(directory);
  }
}
