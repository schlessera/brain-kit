import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const below = (dir: string, path: string) => path === dir || path.startsWith(`${dir}/`);

/**
 * A new directory on the host for a test whose worker has its own `/tmp`.
 *
 * Every worker mounts a private `/tmp`, so a path spelled `/tmp/...` names
 * something else in there: a fixture below the host's `/tmp` is missing inside
 * a worker, or can be made there without touching the host. A test that says
 * "outside turn temp", "read-only for the worker" or "never written on the
 * host" needs a path that means the same file on both sides. That is the
 * checkout's `tmp/`, or `/var/tmp` when the checkout is itself below `/tmp`
 * (#1931). The caller removes the directory.
 */
export function hostFixtureDir(prefix: string): string {
  const base =
    below("/tmp", realpathSync(ROOT)) || below("/tmp", ROOT) ? "/var/tmp" : join(ROOT, "tmp");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(realpathSync(base), prefix));
}
