/**
 * Runs on the stand-in host of tests/claude-launch-refusal.test.ts: the
 * endpoint its managed settings name records each request, while the same
 * launches run bare, in `offlineClaudeSuite` and in `captureOffline`.
 */
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { captureOffline } from "../../helpers/provider-history";

const [out, port] = [process.argv[2]!, Number(process.argv[3])];
const root = resolve(import.meta.dir, "../../..");
let received: string[] = [];
const endpoint = Bun.serve({
  port,
  hostname: "127.0.0.1",
  fetch: (request) => {
    received.push(`${request.method} ${new URL(request.url).pathname}`);
    return Response.json({ type: "error" }, { status: 400 });
  },
});

async function file(name: string) {
  received = [];
  const child = Bun.spawn(
    [process.execPath, "test", `./tests/fixtures/claude-launch/${name}.ts`, "--timeout", "60000"],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exit, output: stdout + stderr, received };
}

const bare = await file("bare");
const suite = await file("suite");
received = [];
const requests = await captureOffline(join(import.meta.dir, "launch.ts"), {
  isolateManagedSettings: true,
});
writeFileSync(out, JSON.stringify({ bare, suite, probe: { requests, received } }));
await endpoint.stop(true);
