/**
 * #6107 F4: a launcher stopped by a signal forwards it to its isolated child,
 * waits for it, and only then removes its private /etc. The launcher runs as
 * its own process so it receives a real SIGTERM; its spawn only records
 * (`tests/fixtures/measure-claude-isolation/signal-launcher.ts`), so no bwrap
 * and no Claude CLI start. #6117 F3: the same stop, through the real bwrap,
 * leaves none of the measured script's temp directories behind
 * (`temp-launcher.ts`, no Claude CLI). The forwarding and sweep rules are
 * enumerated without a process in `measure-claude-runtime.test.ts`.
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A file's text, or null when the launcher never wrote it. */
const written = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);

/** The first line `stream` prints. */
async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    if (text.includes("\n")) break;
  }
  return text.split("\n")[0]!;
}

test("a launcher sent SIGTERM forwards it, waits for its child, then removes its private /etc", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "measure-isolation-signal-"));
  roots.push(scratch);
  const launcher = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../../tests/fixtures/measure-claude-isolation/signal-launcher.ts"),
      scratch,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  try {
    const etc = await firstLine(launcher.stdout);
    expect(
      etc.startsWith(join(scratch, "measure-claude-isolation-")) && existsSync(etc),
      `PRIVATE_ETC_STAGED_BEFORE_THE_SIGNAL (${etc})`,
    ).toBe(true);
    launcher.kill("SIGTERM");
    const exit = await launcher.exited;
    expect(existsSync(etc), "PRIVATE_ETC_REMOVED_ON_SIGTERM").toBe(false);
    expect(written(join(scratch, "forwarded")), "SIGTERM_FORWARDED_TO_THE_CHILD").toBe("SIGTERM");
    expect(written(join(scratch, "status")), "LAUNCHER_RETURNS_THE_CHILD_STATUS").toBe("143");
    expect(exit, `LAUNCHER_ENDS_ITSELF (${await new Response(launcher.stderr).text()})`).toBe(0);
  } finally {
    launcher.kill("SIGKILL");
  }
}, 30_000);

test("a run stopped by SIGTERM leaves no temp directory of the measured script", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "measure-isolation-temp-"));
  roots.push(scratch);
  // The launcher's own temp area, where the child's directories went before #6117.
  const launcherTmp = join(scratch, "launcher-tmp");
  mkdirSync(launcherTmp);
  const launcher = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../../tests/fixtures/measure-claude-isolation/temp-launcher.ts"),
      scratch,
    ],
    { env: { ...process.env, TMPDIR: launcherTmp }, stdout: "pipe", stderr: "pipe" },
  );
  try {
    const made = await firstLine(launcher.stdout);
    expect(
      made.includes("probe-cwd-") && existsSync(made),
      `MEASURED_SCRIPT_MADE_ITS_TEMP_DIRECTORY (${made})`,
    ).toBe(true);
    launcher.kill("SIGTERM");
    const exit = await launcher.exited;
    expect(existsSync(made), `MEASURED_SCRIPT_TEMP_DIRECTORY_REMOVED (${made})`).toBe(false);
    expect(readdirSync(launcherTmp), "NOTHING_LEFT_IN_THE_LAUNCHER_TEMP_AREA").toEqual([]);
    expect(
      readdirSync(scratch).filter((name) => name.startsWith("measure-claude-isolation-")),
      "STAGED_DIRECTORY_REMOVED",
    ).toEqual([]);
    expect(written(join(scratch, "status")), "LAUNCHER_RETURNED_AFTER_ITS_CHILD").not.toBeNull();
    expect(exit, `LAUNCHER_ENDS_ITSELF (${await new Response(launcher.stderr).text()})`).toBe(0);
  } finally {
    launcher.kill("SIGKILL");
  }
}, 30_000);
