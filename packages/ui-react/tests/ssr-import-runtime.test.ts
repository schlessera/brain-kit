import { expect, test } from "bun:test";
import { watchdogMs } from "../../../scripts/test-deadlines.js";

// A package import must finish naturally in a server process. An import-only
// check misses a browser channel that keeps Bun alive after evaluation.
async function serverImport(specifier: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-install",
      "-e",
      `const before = self.onmessage;
       await import(${JSON.stringify(specifier)});
       console.log("UI import complete");
       if (self.onmessage !== before) throw new Error("server import replaced the message handler");`,
    ],
    {
      cwd: import.meta.dir,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const deadline = setTimeout(() => child.kill(), watchdogMs(5000));
  try {
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(out, "the public package actually loaded").toContain("UI import complete");
    expect(err).toBe("");
    expect(code, "a server import exits naturally without holding a channel").toBe(0);
  } finally {
    clearTimeout(deadline);
  }
}

test(
  "a server import finishes naturally without a browser inventory channel",
  () => serverImport("@schlessera/brain-ui-react"),
  10000,
);

test(
  "the graph worker entry leaves the server's message handler alone and exits",
  () => serverImport("@schlessera/brain-ui-react/graph-layout-worker"),
  10000,
);
