import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, chmodSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireHostCredentialExclusion } from "../src/server/credential-exclusion.js";

const roots: string[] = [];
const holds: Array<{ release(): void }> = [];
function domain() {
  const directory = mkdtempSync(join(tmpdir(), "odysseus-credential-exclusion-"));
  roots.push(directory);
  return { directory };
}
afterEach(() => {
  for (const hold of holds.splice(0)) hold.release();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("actual kernel lock survives the short helper, excludes another open description and releases exactly once", async () => {
  const scope = domain();
  const first = await acquireHostCredentialExclusion({ domain: scope });
  holds.push(first);
  await expect(acquireHostCredentialExclusion({ domain: scope })).rejects.toMatchObject({
    reason: "busy",
  });
  first.release();
  first.release();
  const next = await acquireHostCredentialExclusion({ domain: scope });
  holds.push(next);
});

test("a waiting resolver cancels without releasing the actual owner", async () => {
  const scope = domain();
  const first = await acquireHostCredentialExclusion({ domain: scope });
  holds.push(first);
  const abort = new AbortController();
  const pending = acquireHostCredentialExclusion({
    domain: scope,
    timeoutMs: 1000,
    signal: abort.signal,
  });
  abort.abort(new Error("odysseus-private-reason"));
  await expect(pending).rejects.toMatchObject({ reason: "cancelled" });
  await expect(acquireHostCredentialExclusion({ domain: scope })).rejects.toMatchObject({
    reason: "busy",
  });
});

test("another actual process is excluded until holder exit and can acquire the retained inode after a crash", async () => {
  const scope = domain();
  const source = new URL("../src/server/credential-exclusion.ts", import.meta.url).href;
  const script = `const {acquireHostCredentialExclusion}=await import(${JSON.stringify(source)});
    const lease=await acquireHostCredentialExclusion({domain:${JSON.stringify(scope)}});console.log("locked");await Bun.stdin.text();lease.release();`;
  const child = Bun.spawn([process.execPath, "--config=/dev/null", "--no-env-file", "-e", script], {
    cwd: "/",
    env: { PATH: "/usr/bin:/bin" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const reader = child.stdout.getReader();
    const ready = await reader.read();
    expect(new TextDecoder().decode(ready.value)).toBe("locked\n");
    await expect(acquireHostCredentialExclusion({ domain: scope })).rejects.toMatchObject({
      reason: "busy",
    });
    child.kill("SIGKILL");
    await child.exited;
    const next = await acquireHostCredentialExclusion({ domain: scope });
    holds.push(next);
    expect(await new Response(child.stderr).text()).toBe("");
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
});

for (const unsafe of ["directory-permissions", "lock-symlink", "lock-permissions"] as const)
  test(`credential exclusion rejects ${unsafe}`, async () => {
    const scope = domain();
    if (unsafe === "directory-permissions") chmodSync(scope.directory, 0o755);
    else {
      const path = join(scope.directory, "credentials.lock");
      if (unsafe === "lock-symlink") {
        const target = join(scope.directory, "odysseus-target");
        writeFileSync(target, "", { mode: 0o600 });
        symlinkSync(target, path);
      } else {
        // The umask cuts a creation mode down; 077 would leave a private file.
        writeFileSync(path, "");
        chmodSync(path, 0o644);
        expect(statSync(path).mode & 0o777, "UNSAFE_MODE_FIXTURE_IS_0644").toBe(0o644);
      }
    }
    await expect(acquireHostCredentialExclusion({ domain: scope })).rejects.toMatchObject({
      reason: "unavailable",
    });
  });

test("Linux host credential exclusion uses in-process flock(2) without spawning flock", async () => {
  const scope = domain();
  const spawnSync = spyOn(Bun, "spawnSync");
  try {
    const first = await acquireHostCredentialExclusion({ domain: scope });
    holds.push(first);
    await expect(acquireHostCredentialExclusion({ domain: scope })).rejects.toMatchObject({
      reason: "busy",
    });
    expect(spawnSync.mock.calls, "NATIVE_FLOCK_ZERO_SPAWNS").toHaveLength(0);
  } finally {
    spawnSync.mockRestore();
  }
});
