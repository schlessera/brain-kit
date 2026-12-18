/**
 * #6117 F2: `captureOffline` hides the Windows-side managed policy a WSL host
 * exposes from a probe it isolates from the host's managed settings: an empty
 * tmpfs over each of `/mnt/c/Program Files` and `/mnt/c/Windows/System32`
 * that exists, the masks the measurement isolation lays. Proved on the argv,
 * with the host's paths stood in, so no process starts.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { offlineArgv } from "./helpers/provider-history";

const PROGRAM_FILES = "/mnt/c/Program Files";
const SYSTEM32 = "/mnt/c/Windows/System32";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "offline-argv-"));
  roots.push(root);
  return root;
}

/** Each path the argv lays an empty tmpfs over, in order. */
function tmpfsMounts(argv: string[]): string[] {
  return argv.flatMap((arg, index) => (arg === "--tmpfs" ? [argv[index + 1]!] : []));
}

/** The options of the bwrap that unshares the network, up to the probe's runtime. */
function isolation(argv: string[]): string[] {
  return argv.slice(argv.indexOf("--unshare-net"), argv.indexOf(process.execPath));
}

test.each([
  ["a WSL host", [PROGRAM_FILES, SYSTEM32], [PROGRAM_FILES, SYSTEM32]],
  ["a WSL host without the policy directory's parent", [SYSTEM32], [SYSTEM32]],
  ["a WSL host without reg.exe's directory", [PROGRAM_FILES], [PROGRAM_FILES]],
  ["a host off WSL", [], []],
] as const)(
  "a probe isolated from managed settings on %s sees no Windows-side policy",
  (_name, present, masked) => {
    const asked: string[] = [];
    const argv = offlineArgv(
      "/srv/ithaca/probe.ts",
      scratch(),
      { isolateManagedSettings: true },
      (path) => {
        asked.push(path);
        return (present as readonly string[]).includes(path);
      },
    );
    expect(tmpfsMounts(isolation(argv)), "EVERY_EXISTING_POLICY_PATH_MASKED").toEqual([...masked]);
    expect(asked, "ONLY_THE_POLICY_PATHS_ASKED").toEqual([PROGRAM_FILES, SYSTEM32]);
    const etc = isolation(argv).indexOf("/etc");
    expect(
      tmpfsMounts(isolation(argv).slice(etc)),
      "MASKS_LAID_AFTER_THE_ROOT_AND_THE_PRIVATE_ETC",
    ).toEqual([...masked]);
  },
);

test("a probe that keeps the host's settings is not masked either", () => {
  const asked: string[] = [];
  const argv = offlineArgv("/srv/ithaca/probe.ts", scratch(), {}, (path) => {
    asked.push(path);
    return true;
  });
  expect(tmpfsMounts(argv), "NO_MASK_WITHOUT_ISOLATED_SETTINGS").toEqual([]);
  expect(asked, "NOTHING_ASKED").toEqual([]);
});

test("a stand-in System32 replaces the host's Windows side whatever exists", () => {
  const argv = offlineArgv(
    "/srv/ithaca/probe.ts",
    scratch(),
    { isolateManagedSettings: true, windowsSystem32: "/srv/ithaca/system32" },
    () => true,
  );
  const options = isolation(argv);
  const at = options.indexOf("--tmpfs");
  expect(options.slice(at), "EMPTY_MNT_THEN_THE_STAND_IN").toEqual([
    "--tmpfs",
    "/mnt",
    "--bind",
    "/srv/ithaca/system32",
    SYSTEM32,
    "--proc",
    "/proc",
    "--dev",
    "/dev",
  ]);
  expect(at, "STAND_IN_AFTER_THE_PRIVATE_ETC").toBeGreaterThan(options.indexOf("/etc"));
});
