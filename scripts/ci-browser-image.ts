/** Acquire the pinned browser image before entering offline proof (#6195).
 * A single slow registry connection can otherwise occupy a runner for 14 minutes.
 * Retry only a timed-out pull. Never retry a test or change the digest. */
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
  for (let attempt = 1; attempt <= 2; attempt++) {
    const pull = Bun.spawn(["docker", "pull", image], {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    });
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      pull.kill("SIGKILL");
    }, pullMs);
    try {
      const code = await pull.exited;
      if (expired) {
        console.error(`Pinned browser image pull ${attempt} exceeded ${pullMs} ms`);
        continue;
      }
      if (code !== 0) throw new Error(`Pinned browser image pull failed (${code})`);
      if (!installed()) throw new Error("Pinned browser image missing after pull");
      return;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error("Both pinned browser image pulls timed out");
}

if (import.meta.main) {
  const { image } = await resolveBrowserPin(process.cwd());
  await prepareBrowserImage(image);
}
