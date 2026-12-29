import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { watchdogMs } from "../scripts/test-deadlines";

const chromePath = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  process.env.BRAIN_UI_CHROME_PATH,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((p) => p && existsSync(p));
if (!chromePath && process.env.BRAIN_REQUIRE_CHROME === "1")
  throw new Error("Chrome required for export link policy proof");

// Both the fixture and the renderer load PDF.js. Its main module replaces
// Bun's navigator, and the worker installs more globals and core-js patches
// prototypes. Keep even module evaluation in the disposable process (#6731).
const CHILD = "BRAIN_EXPORT_LINKS_TEST_CHILD";
const mode = process.env[CHILD];
const failure = "Forced failure after a real Chrome PDF annotation check";

function hostState() {
  const descriptor = (name: string) => Object.getOwnPropertyDescriptor(globalThis, name);
  return {
    navigator: descriptor("navigator"),
    parallelism: availableParallelism(),
    globals: [
      "DOMException",
      "DOMMatrix",
      "Path2D",
      "__core-js_shared__",
      "_pdfjsTestingUtils",
      "pdfjsLib",
      "pdfjsWorker",
    ].map(descriptor),
    toString: Object.getOwnPropertyDescriptor(Function.prototype, "toString"),
  };
}

async function runExports(run: "suite" | "failure") {
  const before = hostState();
  expect(before.parallelism).toBeGreaterThan(0);
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      import.meta.path,
      "--timeout",
      String(watchdogMs(30_000)),
      ...(run === "failure" ? ["-t", "fragment has no refused PDF annotation"] : []),
    ],
    {
      cwd: resolve(import.meta.dir, ".."),
      env: { ...process.env, [CHILD]: run, PUPPETEER_EXECUTABLE_PATH: chromePath },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const deadline = setTimeout(() => child.kill(), watchdogMs(180_000));
  try {
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const output = Bun.stripANSI(stdout + stderr);
    expect(output).toContain("EXPORT_LINKS_CHROME_EXITED");
    return { exit, output };
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null) {
      child.kill();
      await child.exited;
    }
    expect(hostState()).toStrictEqual(before);
    expect(Object.getOwnPropertyDescriptor(globalThis, "navigator")?.value).toBe(
      before.navigator?.value,
    );
  }
}

if (mode === "suite" || mode === "failure") {
  if (mode === "failure")
    afterEach(() => {
      throw new Error(failure);
    });
  await import("./export-links-runtime.cases");
} else {
  test.skipIf(!chromePath)(
    "Chrome PDF exports preserve Bun's navigator descriptor, CPU count and globals",
    async () => {
      const { exit, output } = await runExports("suite");
      expect(exit, output).toBe(0);
      expect(output).toMatch(/^\s*21 pass$/m);
      expect(output).toContain(
        "exact URL words and multiple mail recipients retain useful finished PDF links",
      );
      console.log("Chrome export child passed all 21 cases and exited");
    },
    190_000,
  );

  test.skipIf(!chromePath)(
    "a failed PDF export case leaves Bun's navigator descriptor, CPU count and globals intact",
    async () => {
      const { exit, output } = await runExports("failure");
      expect(exit, output).toBe(1);
      expect(output).toContain(failure);
      expect(output).toContain("fragment has no refused PDF annotation");
      expect(output).toMatch(/^\s*1 fail$/m);
    },
    190_000,
  );
}
