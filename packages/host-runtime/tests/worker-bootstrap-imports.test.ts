import { expect, test } from "bun:test";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { WORKER_FILESYSTEM_FILTER_PROGRAM } from "../src/server/worker-filesystem-filter";
import { prepareWorkerIdentity } from "../src/server/worker-identity";
import { WORKER_IDENTITY_CLIENT } from "../src/server/worker-identity-program";
import { identityControl } from "./helpers/identity-control-fixture";

// Check which modules the actual isolated child loads. No elapsed-time threshold.
function traceImports(program: string, ...args: string[]) {
  const child = Bun.spawnSync(
    ["/usr/bin/python3", "-I", "-S", "-X", "importtime", "-c", program, ...args],
    {
      cwd: "/",
      env: {},
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: watchdogMs(10_000),
    },
  );
  const stderr = child.stderr.toString();
  const modules = stderr
    .split("\n")
    .filter((line) => line.startsWith("import time:"))
    .map((line) => line.split("|").at(-1)?.trim());
  return { code: child.exitCode, stdout: child.stdout.toString(), stderr, modules };
}

test("the Btrfs bootstrap checks the machine without loading platform", () => {
  const result = traceImports(WORKER_FILESYSTEM_FILTER_PROGRAM, "/bin/true");
  expect(result.code, result.stderr).toBe(0);
  expect(result.modules).toContain("ctypes");
  expect(result.modules, "FILTER_IMPORTS").not.toContain("platform");
});

for (const [condition, setup] of [
  [
    "an unsupported machine",
    `import os
actual = os.uname()
os.uname = lambda: os.uname_result((*actual[:4], "aarch64"))`,
  ],
  [
    "32-bit Python",
    `import ctypes
size = ctypes.sizeof
ctypes.sizeof = lambda t: 4 if t is ctypes.c_void_p else size(t)`,
  ],
] as const) {
  test(`the filter child refuses ${condition} before exec`, () => {
    const result = traceImports(`${setup}\n${WORKER_FILESYSTEM_FILTER_PROGRAM}`, "/bin/true");
    expect(result.code, result.stderr).toBe(125);
    expect(result.stderr).toContain("qualified only on Linux x86_64 with 64-bit Python");
  });
}

test("the worker identity client forwards a bounded reply without loading json", async () => {
  const broker = prepareWorkerIdentity("/usr/lib/odysseus/identity-helper", ["/bin/true"], []);
  const control = identityControl(broker, {
    replies: { status: { ok: true, code: 0 }, invalid: {}, large: { text: "x".repeat(65536) } },
  });
  try {
    await control.listening();
    const request = (operation: string) =>
      traceImports(WORKER_IDENTITY_CLIENT, control.socket, JSON.stringify({ operation }));
    const result = request("status");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe('{"ok": true, "code": 0}');
    expect(() => broker.request("invalid")).toThrow("worker_identity_operation_failed");
    const large = request("large");
    expect(large.code).toBe(1);
    expect(large.stderr).toContain("worker_identity_reply_exceeds_bound");
    expect(large.stdout).toBe("");
    expect(result.modules).toContain("socket");
    expect(result.modules, "IDENTITY_CLIENT_IMPORTS").not.toContain("json");
  } finally {
    await control.stop();
    broker.discard();
  }
});
