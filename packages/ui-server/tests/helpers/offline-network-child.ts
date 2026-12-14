/**
 * Git HTTPS runs outside the test preload's fetch guard. A test that drives
 * the installed Git re-runs itself once in a fresh offline network namespace
 * with loopback only, no routes and no capabilities, and asserts that from
 * inside before its real body runs. Shared by the reference Git suites.
 */
import { expect } from "bun:test";
import { readFileSync, readlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { invocationChild } from "../../../../scripts/test-invocation-child";

const ROOT = resolve(import.meta.dir, "../../../..");

/**
 * True in the outer test, after the offline child passed; false inside that
 * child, where the caller runs its real body. `label` prefixes every assertion
 * and the namespace receipt line, so each suite keeps its own names.
 */
export async function offlineNetworkChild(options: {
  file: string;
  name: string;
  envName: string;
  label: string;
  timeoutMs?: number;
}): Promise<boolean> {
  const { file, name, envName, label } = options,
    timeoutMs = options.timeoutMs ?? 90000;
  const parentNetwork = process.env[envName];
  if (parentNetwork) {
    const namespace = readlinkSync("/proc/self/ns/net");
    expect(namespace, `${label}_HAS_FRESH_OFFLINE_NETWORK`).not.toBe(parentNetwork);
    // An inherited sysfs mount can still describe the parent's interfaces.
    // Netlink queries describe this process's actual network namespace.
    const query = (...args: string[]): unknown => {
      const result = Bun.spawnSync(["ip", "-j", ...args], { stdout: "pipe", stderr: "pipe" });
      expect(
        result.exitCode,
        `${label}_KERNEL_NETWORK_QUERY_COMPLETES: ${result.stderr.toString()}`,
      ).toBe(0);
      return JSON.parse(result.stdout.toString());
    };
    const links = query("link", "show") as { ifname: string }[];
    expect(
      links.map((link) => link.ifname),
      `${label}_HAS_ONLY_LOOPBACK`,
    ).toEqual(["lo"]);
    const routes = ["-4", "-6"].map((family) => query(family, "route", "show", "table", "main"));
    for (const route of routes) expect(route, `${label}_HAS_NO_EXTERNAL_ROUTES`).toEqual([]);
    const capabilities = readFileSync("/proc/self/status", "utf8")
      .split("\n")
      .filter((line) => /^Cap(?:Inh|Prm|Eff|Bnd|Amb):/u.test(line));
    expect(capabilities, `${label}_CHECKS_ALL_CAPABILITY_SETS`).toHaveLength(5);
    expect(
      capabilities.every((line) => /^Cap\w+:\s+0+$/u.test(line)),
      `${label}_DROPS_ALL_SETUP_CAPABILITIES`,
    ).toBe(true);
    console.log(
      `${label}_OFFLINE_NAMESPACE`,
      JSON.stringify({
        namespace,
        interfaces: links.map((link) => link.ifname),
        routes,
        capabilities: capabilities.map((line) => line.trim()),
      }),
    );
    return false;
  }
  // Git needs loopback only. Unlike browser proof, this needs no dummy device
  // for navigator.onLine and never loads a kernel module. Empty IPv4/IPv6
  // routing and the child's capability/interface assertions remain mandatory.
  const setup = `test "$(readlink /proc/self/ns/net)" != "$${envName}"
ip link set dev lo up
test -z "$(ip -4 route show table main)"
test -z "$(ip -6 route show table main)"
exec setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all "$@"`;
  const child = invocationChild(
    [
      "unshare",
      "--user",
      "--map-current-user",
      "--keep-caps",
      "--net",
      "sh",
      "-eu",
      "-c",
      setup,
      "reference-git-offline",
      process.execPath,
      join(ROOT, "scripts/test.ts"),
      "--timeout",
      String(timeoutMs),
      file,
      "-t",
      name,
    ],
    { cwd: ROOT, env: { ...process.env, [envName]: readlinkSync("/proc/self/ns/net") } },
  );
  const out = new Response(child.stdout).text(),
    err = new Response(child.stderr).text();
  const deadline = setTimeout(() => {
    void child.stop("SIGTERM");
  }, timeoutMs - 5000);
  try {
    await child.ready;
    const [code, stdout, stderr] = await Promise.all([child.exited, out, err]);
    expect(code, `${label}_OFFLINE_CHILD_COMPLETES\n${stdout}\n${stderr}`).toBe(0);
    expect(stderr, `${label}_REAL_CHILD_EXECUTED`).toMatch(/\b1 pass\b/u);
    const receipt = stdout
      .split("\n")
      .find((line) => line.startsWith(`${label}_OFFLINE_NAMESPACE `));
    expect(receipt, `${label}_OFFLINE_NAMESPACE_RECORDED`).toBeDefined();
    console.log(receipt);
    return true;
  } finally {
    clearTimeout(deadline);
    await child.stop("SIGTERM");
    await child.finish();
    await Promise.allSettled([out, err]);
  }
}
