/**
 * The trusted outer sandbox of a test that launches real workers inside a
 * loopback-only network: further bwrap options, then the command, follow it.
 *
 * It keeps the /proc that `--bind / /` carries over. It shares the caller's PID
 * namespace, so `--proc /proc` would only bind that same procfs again, and
 * bubblewrap run by root covers parts of what it binds there. The kernel then
 * refuses every nested worker a fresh /proc (#1710,
 * docs/decisions/container-fresh-proc.md).
 */
export const OUTER_SANDBOX: readonly string[] = [
  "bwrap",
  "--unshare-net",
  "--bind",
  "/",
  "/",
  "--dev",
  "/dev",
];

/** Every mount at or below /proc in one process's `mountinfo`, bottom first. */
export const procMounts = (mountinfo: string) =>
  mountinfo
    .trim()
    .split("\n")
    .map((line) => line.split(" ")[4]!)
    .filter((point) => point === "/proc" || point.startsWith("/proc/"));
