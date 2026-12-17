import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveBrowserPin } from "../captures/provenance";
import { readPinnedBrowserImage } from "../ci-browser-image-core.mjs";
import { watchdogMs } from "../test-deadlines";

// Only the fake Docker CLI is on PATH. The stalled client becomes sleep so
// the second attempt can check that the first process has actually exited.
const image = "odysseus@sha256:" + "a".repeat(64);
async function acquire(mode: string) {
  const dir = mkdtempSync(join(tmpdir(), "image-pull-"));
  try {
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh
set -eu
echo "$*" >> calls
if [ "$1" = image ]; then
  if [ "$MODE" = cached ] || [ -f fetched ]; then
    if [ "$MODE" = mismatch ]; then echo '["other"]'; else echo "[\\"$3\\"]"; fi
    exit 0
  fi
  exit 1
fi
[ "$1" = pull ] || exit 2
if [ -f client ]; then
  if kill -0 "$(/bin/cat client)" 2>/dev/null; then exit 3; fi
elif [ "$MODE" = slow ] || [ "$MODE" = retry-progress ]; then
  echo $$ > client
  exec /bin/sleep 60
fi
if [ "$MODE" = progressing ] || [ "$MODE" = retry-progress ]; then
  echo '0926a8eb0e60: Download complete'
  # Finish only after the initial deadline. The helper's diagnostic releases
  # the transfer without guessing how long the runner takes to start Docker.
  until /bin/grep -q 'extending' pull.log; do /bin/sleep 0.01; done
fi
if [ "$MODE" = stalled ]; then
  echo '0926a8eb0e60: Pull complete'
  exec /bin/sleep 60
fi
if [ "$MODE" = stuck ]; then
  echo '0926a8eb0e60: Waiting'
  exec /bin/sleep 60
fi
if [ "$MODE" = error ]; then exit 17; fi
if [ "$MODE" != missing ]; then : > fetched; fi
`,
      { mode: 0o755 },
    );
    const module = join(import.meta.dir, "../ci-browser-image.ts");
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `import {prepareBrowserImage} from ${JSON.stringify(module)}; await prepareBrowserImage("${image}", ${watchdogMs(400)});`,
      ],
      {
        cwd: dir,
        env: { ...process.env, PATH: dir, MODE: mode },
        stderr: Bun.file(join(dir, "pull.log")),
      },
    );
    const code = await child.exited;
    const err = readFileSync(join(dir, "pull.log"), "utf8");
    const pulls = readFileSync(join(dir, "calls"), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("pull "));
    return { code, err, pulls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a cached exact digest needs no pull", async () => {
  expect(await acquire("cached")).toMatchObject({ code: 0, pulls: [] });
});

test("a progressing pull can finish beyond its initial deadline without restarting", async () => {
  const result = await acquire("progressing");
  expect(result.code, result.err).toBe(0);
  expect(result.pulls).toEqual([`pull ${image}`]);
});

test("a silent first pull leaves the extension available to the retry", async () => {
  const result = await acquire("retry-progress");
  expect(result.code, result.err).toBe(0);
  expect(result.pulls).toEqual([`pull ${image}`, `pull ${image}`]);
  expect(result.err).toContain("pull 1 exceeded");
});

test("one stalled pull is reaped before fetching the same digest again", async () => {
  const result = await acquire("slow");
  expect(result.code, result.err).toBe(0);
  expect(result.pulls).toEqual([`pull ${image}`, `pull ${image}`]);
  expect(result.err).toContain("pull 1 exceeded");
});

for (const [mode, count, reason] of [
  ["stalled", 2, "Both pinned browser image pulls timed out"],
  ["stuck", 2, "Both pinned browser image pulls timed out"],
  ["error", 1, "pull failed (17)"],
  ["missing", 1, "missing after pull"],
  ["mismatch", 1, "digest mismatch"],
] as const)
  test(`browser image setup refuses ${mode} before proof`, async () => {
    const result = await acquire(mode);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain(reason);
    expect(result.pulls).toEqual(Array(count).fill(`pull ${image}`));
    expect(result.err.match(/extending/g) ?? []).toHaveLength(mode === "stalled" ? 1 : 0);
  });

test("readPinnedBrowserImage matches resolveBrowserPin and refuses mutable or untrusted pins", async () => {
  const root = resolve(import.meta.dir, "../..");
  const pin = await resolveBrowserPin(root);
  expect(readPinnedBrowserImage(root), "PIN_READER_MATCHES_AST").toBe(pin.image);

  const dir = mkdtempSync(join(tmpdir(), "image-pin-"));
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(
      join(dir, "scripts/visual.mjs"),
      'import { diagramProducerImageIdentity } from "./diagram-export-producer.mjs";\nconst IMAGE = diagramProducerImageIdentity;\n',
    );
    writeFileSync(
      join(dir, "scripts/diagram-export-producer.mjs"),
      'export const diagramProducerImageIdentity = "mcr.microsoft.com/playwright:latest";\n',
    );
    expect(() => readPinnedBrowserImage(dir), "MUTABLE_TAG_REFUSED").toThrow(
      "Unrecognized immutable shared Playwright image pin",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ci-browser-image-pull.sh --start overlaps pull and --wait verifies digest and propagates failures", async () => {
  const root = resolve(import.meta.dir, "../..");
  const { image: pinned } = await resolveBrowserPin(root);

  const runPullLifecycle = (mode: "ok" | "fail") => {
    const dir = mkdtempSync(join(tmpdir(), "image-pull-sh-"));
    try {
      const ghEnv = join(dir, "github_env");
      writeFileSync(ghEnv, "");
      writeFileSync(
        join(dir, "docker"),
        `#!/bin/sh
set -eu
echo "$*" >> "${dir}/calls"
if [ "$1" = image ]; then
  if [ -f "${dir}/fetched" ]; then
    echo "[\\"$3\\"]"
    exit 0
  fi
  exit 1
fi
[ "$1" = pull ] || exit 2
/bin/sleep 0.05
if [ "${mode}" = fail ]; then
  echo "simulated pull error" >&2
  exit 19
fi
: > "${dir}/fetched"
echo "0926a8eb0e60: Pull complete"
`,
        { mode: 0o755 },
      );
      const env = {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        RUNNER_TEMP: dir,
        GITHUB_ENV: ghEnv,
      };
      const started = Bun.spawnSync(["bash", "scripts/ci-browser-image-pull.sh", "--start"], {
        cwd: root,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(started.exitCode, started.stderr.toString()).toBe(0);
      const envLines = readFileSync(ghEnv, "utf8").trim().split("\n");
      const pullDir = envLines
        .find((line) => line.startsWith("BRAIN_BROWSER_IMAGE_DIR="))
        ?.slice("BRAIN_BROWSER_IMAGE_DIR=".length);
      expect(pullDir, "GITHUB_ENV_SETS_PULL_DIR").toBeTruthy();

      const waited = Bun.spawnSync(["bash", "scripts/ci-browser-image-pull.sh", "--wait"], {
        cwd: root,
        env: { ...env, BRAIN_BROWSER_IMAGE_DIR: pullDir! },
        stdout: "pipe",
        stderr: "pipe",
      });
      const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
      return { code: waited.exitCode, stderr: waited.stderr.toString(), calls };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const ok = runPullLifecycle("ok");
  expect(ok.code, ok.stderr).toBe(0);
  expect(
    ok.calls.filter((line) => line.startsWith("pull ")),
    "SINGLE_PINNED_PULL",
  ).toEqual([`pull ${pinned}`]);
  expect(
    ok.calls.filter((line) => line.startsWith("image inspect ")).length,
    "INSPECTS_BEFORE_AFTER_AND_IN_WAIT_VERIFY",
  ).toBeGreaterThanOrEqual(3);

  const failed = runPullLifecycle("fail");
  expect(failed.code, "PROPAGATES_FAILURE").not.toBe(0);
  expect(failed.stderr).toContain("simulated pull error");
  expect(failed.stderr).toContain("Pinned browser image pull failed (19)");
});
