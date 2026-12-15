import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
elif [ "$MODE" = slow ]; then
  echo $$ > client
  exec /bin/sleep 10
fi
if [ "$MODE" = stuck ]; then exec /bin/sleep 10; fi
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
      { cwd: dir, env: { ...process.env, PATH: dir, MODE: mode }, stderr: "pipe" },
    );
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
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

test("one stalled pull is reaped before fetching the same digest again", async () => {
  const result = await acquire("slow");
  expect(result.code, result.err).toBe(0);
  expect(result.pulls).toEqual([`pull ${image}`, `pull ${image}`]);
  expect(result.err).toContain("pull 1 exceeded");
});

for (const [mode, count, reason] of [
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
  });
