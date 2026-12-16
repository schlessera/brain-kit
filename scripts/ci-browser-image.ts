/** Acquire the pinned browser image before entering offline proof (#6195).
 * A single slow registry connection can otherwise occupy a runner for 14 minutes.
 * Retry only a timed-out pull. Never retry a test or change the digest. */
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { resolveBrowserPin } from "./captures/provenance";

export async function prepareBrowserImage(image: string, pullMs = 120_000) {
  function installed() {
    const result = Bun.spawnSync(
      ["docker", "image", "inspect", image, "--format", "{{json .RepoDigests}}"],
      { stdout: "pipe", stderr: "ignore" },
    );
    if (!result.success) return false;
    const digests = JSON.parse(result.stdout.toString());
    if (!Array.isArray(digests) || !digests.includes(image))
      throw new Error("Pinned browser image digest mismatch");
    return true;
  }
  if (installed()) return;
  // Share one extra window across both attempts. Layer completions can buy a
  // slow transfer time, but even continuous output cannot exceed three windows.
  let extensionAvailable = true;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const pull = Bun.spawn(["docker", "pull", image], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "inherit",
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
      const lines = createInterface({ input: Readable.from(pull.stdout) });
      for await (const line of lines) {
        console.log(line);
        if (/^[a-f0-9]+: (Download|Pull) complete$/.test(line)) progressed = true;
      }
      const code = await pull.exited;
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
        await pull.exited;
      }
    }
  }
  throw new Error("Both pinned browser image pulls timed out");
}

if (import.meta.main) {
  const { image } = await resolveBrowserPin(process.cwd());
  await prepareBrowserImage(image);
}
