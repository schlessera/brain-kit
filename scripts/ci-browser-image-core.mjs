/**
 * Core pinned browser image acquisition (#6195).
 *
 * Uses only Node built-ins so the background pre-pull (`scripts/ci-browser-image-pull.sh --start`)
 * can run immediately after `actions/checkout` before Bun is installed, while sharing the exact
 * same digest-verification, timeout, progress-extension, and retry semantics with
 * `scripts/ci-browser-image.ts`.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const IMMUTABLE_PLAYWRIGHT_IMAGE = /^mcr\.microsoft\.com\/playwright@sha256:[a-f0-9]{64}$/;

/**
 * Extracts the pinned Playwright image digest from `scripts/visual.mjs` and
 * `scripts/diagram-export-producer.mjs` without importing or executing them and
 * without needing `node_modules` installed yet. Full AST and installed-Playwright
 * verification still runs via `resolveBrowserPin` in `scripts/ci-browser-image.ts`.
 * @param {string} root
 * @returns {string}
 */
export function readPinnedBrowserImage(root) {
  const runner = readFileSync(resolve(root, "scripts/visual.mjs"), "utf8");
  const usesProducer =
    /\bimport\s*\{[^}]*\bdiagramProducerImageIdentity\b[^}]*\}\s*from\s*["']\.\/diagram-export-producer\.mjs["']/.test(
      runner,
    ) && /\bconst\s+IMAGE\s*=\s*diagramProducerImageIdentity\b/.test(runner);
  if (!usesProducer) {
    throw new Error("Unsupported shared IMAGE pin source in scripts/visual.mjs");
  }
  const producer = readFileSync(resolve(root, "scripts/diagram-export-producer.mjs"), "utf8");
  const match =
    /\bexport\s+const\s+diagramProducerImageIdentity\s*=\s*["'](mcr\.microsoft\.com\/playwright@sha256:[a-f0-9]{64})["']/.exec(
      producer,
    );
  const image = match?.[1];
  if (!image || !IMMUTABLE_PLAYWRIGHT_IMAGE.test(image)) {
    throw new Error("Unrecognized immutable shared Playwright image pin");
  }
  return image;
}

/**
 * @param {string} image
 * @param {number} [pullMs]
 * @returns {Promise<void>}
 */
export async function prepareBrowserImage(image, pullMs = 120_000) {
  function installed() {
    const result = spawnSync(
      "docker",
      ["image", "inspect", image, "--format", "{{json .RepoDigests}}"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) return false;
    const digests = JSON.parse(result.stdout);
    if (!Array.isArray(digests) || !digests.includes(image))
      throw new Error("Pinned browser image digest mismatch");
    return true;
  }
  if (installed()) return;
  // Share one extra window across both attempts. Layer completions can buy a
  // slow transfer time, but even continuous output cannot exceed three windows.
  let extensionAvailable = true;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const pull = spawn("docker", ["pull", image], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const exited = new Promise((resolveExit, rejectExit) => {
      pull.once("error", rejectExit);
      pull.once("close", (code, signal) => resolveExit({ code, signal }));
    });
    let progressed = false;
    let expired = false;
    let budget = pullMs;
    const timer = setTimeout(() => {
      if (extensionAvailable && progressed) {
        extensionAvailable = false;
        budget += pullMs;
        console.error(
          `Pinned browser image pull ${attempt} completed a layer, extending by ${pullMs} ms`,
        );
        timer.refresh();
        return;
      }
      expired = true;
      pull.kill("SIGKILL");
    }, pullMs);
    try {
      const lines = createInterface({ input: pull.stdout });
      for await (const line of lines) {
        console.log(line);
        if (/^[a-f0-9]+: (Download|Pull) complete$/.test(line)) progressed = true;
      }
      const { code } = await exited;
      if (expired) {
        console.error(`Pinned browser image pull ${attempt} exceeded ${budget} ms`);
        continue;
      }
      if (code !== 0) throw new Error(`Pinned browser image pull failed (${code})`);
      if (!installed()) throw new Error("Pinned browser image missing after pull");
      return;
    } finally {
      clearTimeout(timer);
      // A stream error must not leave the pull running after setup has failed.
      if (pull.exitCode === null && pull.signalCode === null) {
        pull.kill("SIGKILL");
        await exited.catch(() => {});
      }
    }
  }
  throw new Error("Both pinned browser image pulls timed out");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const image = readPinnedBrowserImage(process.cwd());
  await prepareBrowserImage(image);
}
