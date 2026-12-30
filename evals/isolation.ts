/** Filesystem confinement for harnesses whose measured CLI tools can read outside their brain. */
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { repo } from "./catalog";

// These harnesses give the CLI unrestricted file or shell tools. The other subscription
// harnesses use the CLI's restricted mode, its native sandbox or an exact permission list,
// which cannot nest inside another namespace.
export const confined = [843, 844, 846, 847];
const inside = (parent: string, path: string) => {
  const way = relative(parent, path);
  return way !== "" && !way.startsWith("..");
};

/**
 * Mount one brain, the product sources and the exact executables. Case files, goldens,
 * results, ledgers, sibling runs and harness state have no path inside the namespace.
 */
export function confine(options: {
  bwrap: string;
  dir: string;
  cwd: string;
  /** Executables at the absolute paths used to start them. */
  executables: string[];
}): string[] {
  const dir = realpathSync(options.dir);
  const cwd = realpathSync(options.cwd);
  if (!inside(dir, cwd) || ["bin", "home", "tmp"].includes(relative(dir, cwd).split("/")[0]))
    throw Error("Use one brain inside the evaluation scratch");
  const mounts: string[] = [];
  const read = (path: string, source = path) => mounts.push("--ro-bind", source, path);
  read("/usr");
  for (const path of ["/bin", "/sbin", "/lib", "/lib32", "/lib64"]) {
    if (!existsSync(path)) continue;
    if (lstatSync(path).isSymbolicLink()) mounts.push("--symlink", readlinkSync(path), path);
    else read(path);
  }
  read("/etc");
  mounts.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
  // Name resolution on systemd hosts points outside /etc.
  const resolver = "/etc/resolv.conf";
  if (existsSync(resolver) && !realpathSync(resolver).startsWith("/etc/"))
    read(realpathSync(resolver));
  // Product code only. Never the repository root, evaluations, tests or Git data.
  read(join(repo, "package.json"));
  read(join(repo, "node_modules"), realpathSync(join(repo, "node_modules")));
  for (const manifest of new Bun.Glob("packages/*/package.json").scanSync({ cwd: repo }))
    for (const name of ["package.json", "src", "skills", "node_modules"]) {
      const path = join(repo, dirname(manifest), name);
      if (existsSync(path)) read(path);
    }
  read(join(dir, "bin"));
  for (const path of options.executables)
    if (!path.startsWith("/usr/")) read(path, realpathSync(path));
  // Nothing written to a home or temporary directory reaches the next invocation.
  mounts.push("--tmpfs", join(dir, "home"), "--tmpfs", join(dir, "tmp"));
  // Directory names can hold case IDs that hint at the label. Use one neutral path.
  const brain = join(dir, "brain");
  mounts.push("--bind", cwd, brain);
  return [
    options.bwrap,
    ...mounts,
    "--unshare-pid",
    "--unshare-ipc",
    "--die-with-parent",
    "--chdir",
    brain,
    "--",
  ];
}
