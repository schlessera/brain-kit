/** Execute hosted setup offline: every privileged or network-capable command is a double. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDirs } from "../../tests/helpers/temp";
import { watchdogMs } from "../test-deadlines";

const tempDir = tempDirs();
const ROOT = resolve(import.meta.dir, "../..");
function setup(
  archive: "available" | "unreachable" | "install-fails",
  source = "present",
  staged = false,
) {
  const dir = tempDir("ithaca-runtime-setup-"),
    bin = join(dir, "bin"),
    log = join(dir, "commands");
  mkdirSync(bin);
  writeFileSync(log, "");
  const script = (name: string, body: string) =>
    writeFileSync(join(bin, name), `#!/bin/bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
  // No host PATH fallback: an added command must acquire an explicit double.
  for (const command of ["bash", "mktemp", "rmdir"])
    symlinkSync(Bun.which(command)!, join(bin, command));
  if (staged) {
    for (const command of ["setsid", "flock", "cat", "sleep"])
      symlinkSync(Bun.which(command)!, join(bin, command));
    script(
      "timeout",
      `[[ "$1" == "--kill-after=5" && "$2" == 720 ]] || exit 97
exec "${Bun.which("timeout")!}" "$@"`,
    );
  }
  script(
    "sudo",
    `printf 'sudo %s\\n' "$*" >> "$SETUP_LOG"
case "$1" in
  apt-get) exec "$@" ;;
  test) [[ "$*" == 'test -s /etc/apt/sources.list.d/ubuntu.sources' && "$UBUNTU_SOURCE" == present ]] ;;
  modprobe|sysctl) exit 0 ;;
  *) exit 99 ;;
esac`,
  );
  script(
    "apt-get",
    `printf 'apt-get %s\\n' "$*" >> "$SETUP_LOG"
if [[ " $* " == *' update '* ]]; then
  if [[ " $* " != *' Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources '* || " $* " != *' Dir::Etc::sourceparts=- '* ]]; then
    echo 'third-party InRelease: 403 Forbidden; repository is not signed' >&2
    exit 100
  fi
  if [[ "$UBUNTU_ARCHIVE" == unreachable ]]; then
    echo 'Ubuntu archive unreachable' >&2
    # apt can otherwise warn and exit 0 using stale indexes.
    [[ " $* " != *' APT::Update::Error-Mode=any '* ]] || exit 100
  fi
elif [[ "$STAGED" == true ]]; then
  # The launch step must return before installation can complete.
  until [[ -f "$TMPDIR/planned" ]]; do
    if (( SECONDS > ${Math.ceil(watchdogMs(10_000) / 1000)} )); then echo 'install was serialized' >&2; exit 98; fi
    sleep 0.05
  done
  if [[ "$UBUNTU_ARCHIVE" == install-fails ]]; then echo 'install failed' >&2; exit 42; fi
fi`,
  );
  script("bun", '[[ "$*" == "scripts/ci-disk.ts reclaim" ]]');
  for (const command of ["bwrap", "unshare"]) script(command, "exit 0");
  script("google-chrome-stable", "echo 'Chromium fixture'");
  const githubEnv = join(dir, "github-env");
  const run = (args: string[], extra: Record<string, string> = {}) =>
    Bun.spawnSync(["/bin/bash", join(ROOT, "scripts/ci-runtime-setup.sh"), ...args], {
      cwd: ROOT,
      env: {
        PATH: bin,
        TMPDIR: dir,
        SETUP_LOG: log,
        UBUNTU_ARCHIVE: archive,
        UBUNTU_SOURCE: source,
        GITHUB_ENV: githubEnv,
        RUNNER_TEMP: dir,
        STAGED: String(staged),
        ...extra,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
  let env = {};
  if (staged) {
    const start = run(["--start"]);
    expect(start.exitCode, start.stderr.toString()).toBe(0);
    env = Object.fromEntries(
      readFileSync(githubEnv, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
    expect(env, "SETUP_STARTED_BEFORE_PLANNING").toHaveProperty("BRAIN_RUNTIME_DIR");
    expect(readFileSync(githubEnv, "utf8")).not.toContain("PUPPETEER_EXECUTABLE_PATH");
    writeFileSync(join(dir, "planned"), "");
  }
  const result = run(staged ? ["--wait"] : [], env);
  return {
    chrome:
      staged &&
      readFileSync(githubEnv, "utf8").includes(
        `PUPPETEER_EXECUTABLE_PATH=${bin}/google-chrome-stable`,
      ),
    code: result.exitCode,
    error: result.stderr.toString(),
    commands: readFileSync(log, "utf8"),
  };
}

test("runtime setup installs its Ubuntu dependencies despite a third-party source returning 403 (#4927)", () => {
  const result = setup("available");
  expect(result.code, `THIRD_PARTY_SOURCE_DOES_NOT_BLOCK_SETUP: ${result.error}`).toBe(0);
  expect(result.commands, "RUNTIME_PACKAGES_INSTALLED").toContain(
    "install --yes bubblewrap iproute2 poppler-utils",
  );
});

test("runtime setup retries archive downloads three times for both update and install (#4927)", () => {
  const result = setup("available");
  expect(result.code, result.error).toBe(0);
  const apt = result.commands.split("\n").filter((line) => line.startsWith("apt-get "));
  expect(apt).toHaveLength(2);
  for (const command of apt)
    expect(command, "ARCHIVE_DOWNLOAD_RETRIES").toContain("-o Acquire::Retries=3 ");
});

test("runtime setup restricts installation to the same Ubuntu archive as its refresh (#4927)", () => {
  const result = setup("available");
  expect(result.code, result.error).toBe(0);
  const apt = result.commands.split("\n").filter((line) => line.startsWith("apt-get "));
  expect(apt).toHaveLength(2);
  expect(apt[0]).toContain(" update ");
  expect(apt[1]).toContain(" install ");
  for (const command of apt) {
    expect(command, "INSTALL_USES_UBUNTU_SOURCELIST").toContain(
      "-o Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources",
    );
    expect(command, "INSTALL_EXCLUDES_THIRD_PARTY_SOURCES").toContain("-o Dir::Etc::sourceparts=-");
  }
});

test("runtime setup fails before install when the Ubuntu archive is unreachable (#4927)", () => {
  const result = setup("unreachable");
  expect(result.code, "ARCHIVE_FAILURE_IS_FATAL").toBe(100);
  expect(result.error).toContain("Ubuntu archive unreachable");
  expect(result.commands).toContain("update");
  expect(result.commands, "NO_INSTALL_WITH_STALE_INDEXES").not.toContain("install");
});

test("runtime setup refuses a missing Ubuntu source instead of refreshing nothing (#4927)", () => {
  const result = setup("available", "missing");
  expect(result.code, "MISSING_UBUNTU_SOURCE_IS_FATAL").not.toBe(0);
  expect(result.commands).not.toContain("apt-get");
});

test.skipIf(process.platform !== "linux")(
  "unit setup overlaps planning and publishes Chrome only after one successful install",
  () => {
    const result = setup("available", "present", true);
    expect(result.code, result.error).toBe(0);
    expect(result.chrome).toBe(true);
    expect(result.commands.match(/^apt-get .* install /gm)).toHaveLength(1);
    expect(result.commands).toContain("sudo modprobe dummy");
  },
);

test.skipIf(process.platform !== "linux")(
  "the early install failure stops proof after a successful reclaim",
  () => {
    const result = setup("install-fails", "present", true);
    expect(result.code, result.error).toBe(42);
    expect(result.error).toContain("install failed");
    expect(result.chrome).toBe(false);
    expect(result.commands).not.toContain("modprobe");
  },
);

test.skipIf(process.platform !== "linux")(
  "a missing or corrupt worker result cannot publish Chrome or restart setup",
  () => {
    for (const status of [undefined, "", "broken", "256"]) {
      const dir = tempDir("ithaca-interrupted-setup-");
      for (const name of ["lock", "log", "env", "github-env"]) writeFileSync(join(dir, name), "");
      for (const name of ["flock", "cat"]) symlinkSync(Bun.which(name)!, join(dir, name));
      if (status !== undefined) writeFileSync(join(dir, "status"), status + "\n");
      const result = Bun.spawnSync(
        ["/bin/bash", join(ROOT, "scripts/ci-runtime-setup.sh"), "--wait"],
        {
          cwd: ROOT,
          env: { PATH: dir, BRAIN_RUNTIME_DIR: dir, GITHUB_ENV: join(dir, "github-env") },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain(
        status === undefined ? "/status" : "Invalid runtime setup result",
      );
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "native-host staged setup overlaps single-pass apt installation with cached image preparation and fails closed on either error",
  () => {
    for (const imageFails of [false, true]) {
      const dir = tempDir("ithaca-native-host-setup-"),
        bin = join(dir, "bin"),
        log = join(dir, "commands"),
        githubEnv = join(dir, "github-env"),
        cacheDir = join(dir, "image-cache");
      mkdirSync(bin);
      mkdirSync(cacheDir);
      writeFileSync(log, "");
      const script = (name: string, body: string) =>
        writeFileSync(join(bin, name), `#!/bin/bash\nset -euo pipefail\n${body}\n`, {
          mode: 0o755,
        });
      for (const command of ["bash", "mktemp", "rmdir", "setsid", "flock", "cat", "sleep"])
        symlinkSync(Bun.which(command)!, join(bin, command));
      script(
        "timeout",
        `[[ "$1" == "--kill-after=5" && "$2" == 720 ]] || exit 97
exec "${Bun.which("timeout")!}" "$@"`,
      );
      script(
        "sudo",
        `printf 'sudo %s\\n' "$*" >> "$SETUP_LOG"
case "$1" in
  apt-get) exec "$@" ;;
  test) [[ "$*" == 'test -s /etc/apt/sources.list.d/ubuntu.sources' ]] ;;
  modprobe|sysctl|apparmor_parser) exit 0 ;;
  *) exit 99 ;;
esac`,
      );
      script(
        "apt-get",
        `printf 'apt-get %s\\n' "$*" >> "$SETUP_LOG"
if [[ " $* " == *' install '* ]]; then
  until [[ -f "$TMPDIR/image-ran" ]]; do
    if (( SECONDS > ${Math.ceil(watchdogMs(10_000) / 1000)} )); then echo 'native host install was serialized' >&2; exit 98; fi
    sleep 0.05
  done
fi`,
      );
      script("docker", `printf 'docker %s\\n' "$*" >> "$SETUP_LOG"\necho '["name=apparmor"]'`);
      script(
        "bun",
        `printf 'bun %s\\n' "$*" >> "$SETUP_LOG"
[[ "$1" == "scripts/native-image-cache.ts" && "$2" == "prepare" ]] || exit 96
printf '' > "$TMPDIR/image-ran"
${imageFails ? "echo 'simulated cache prepare failure' >&2; exit 37" : "exit 0"}`,
      );
      script("bwrap", "exit 0");
      script("google-chrome-stable", "echo 'Chromium fixture'");

      const baseEnv = {
        PATH: bin,
        TMPDIR: dir,
        SETUP_LOG: log,
        GITHUB_ENV: githubEnv,
        RUNNER_TEMP: dir,
      };
      const start = Bun.spawnSync(
        ["/bin/bash", join(ROOT, "scripts/ci-runtime-setup.sh"), "--start", "--native-host"],
        { cwd: ROOT, env: baseEnv, stdout: "pipe", stderr: "pipe" },
      );
      expect(start.exitCode, start.stderr.toString()).toBe(0);
      const env = Object.fromEntries(
        readFileSync(githubEnv, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      );
      const wait = Bun.spawnSync(
        [
          "/bin/bash",
          join(ROOT, "scripts/ci-runtime-setup.sh"),
          "--wait",
          "--native-image-cache",
          cacheDir,
        ],
        { cwd: ROOT, env: { ...baseEnv, ...env }, stdout: "pipe", stderr: "pipe" },
      );
      const commands = readFileSync(log, "utf8");
      expect(commands.match(/^apt-get .* install /gm), "SINGLE_APT_INSTALL_PASS").toHaveLength(1);
      expect(commands, "NATIVE_HOST_PACKAGES_IN_ONE_PASS").toContain(
        "install --yes bubblewrap iproute2 poppler-utils btrfs-progs build-essential apparmor",
      );
      expect(commands, "KERNEL_MODULES_AND_APPARMOR_LOADED").toContain("sudo modprobe loop");
      expect(commands).toContain("sudo modprobe btrfs");
      expect(commands).toContain(
        "sudo apparmor_parser --replace --warn=all scripts/native-proof/apparmor.profile",
      );
      expect(commands, "NO_DIRECT_DOCKER_BUILD_ON_WAIT_CACHE_PATH").not.toContain("docker build");
      expect(commands, "IMAGE_CACHE_PREPARE_INVOKED").toContain(
        `bun scripts/native-image-cache.ts prepare ${cacheDir}`,
      );
      if (imageFails) {
        expect(wait.exitCode, "IMAGE_PREPARE_FAILURE_IS_FATAL").toBe(37);
        expect(readFileSync(githubEnv, "utf8"), "NO_CHROME_PUBLISHED_ON_IMAGE_ERROR").not.toContain(
          "PUPPETEER_EXECUTABLE_PATH",
        );
      } else {
        expect(wait.exitCode, wait.stderr.toString()).toBe(0);
        expect(readFileSync(githubEnv, "utf8")).toContain(
          `PUPPETEER_EXECUTABLE_PATH=${bin}/google-chrome-stable`,
        );
      }
    }
  },
);
