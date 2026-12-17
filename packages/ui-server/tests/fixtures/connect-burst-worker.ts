/**
 * A shell command whose connections each raise a Network card (#5688): the
 * shape of a headless browser run through a shell tool. It runs inside a real
 * worker behind the egress bootstrap forwarder, so every connection goes
 * through `HTTP_PROXY` as a worker's do.
 *
 * - `agent <child-target> <target...>` stands in for the agent runtime the
 *   worker wraps: it runs `parent` as its shell command, relays its `ready`
 *   line, passes the first line of its own stdin to it, prints
 *   `parent-exited <code>` when it ends, and itself ends when its stdin closes.
 * - `parent <child-target> <target...>` opens one CONNECT per target, starts a
 *   child that opens its own CONNECT and outlives this process, prints
 *   `ready` once every request is written, and exits on the first line of
 *   stdin without closing a socket: the kernel closes them, as it does for a
 *   process that simply ends.
 * - `child <target>` opens its CONNECT, prints `sent`, and holds the socket
 *   until a file named `release-child` appears in its working directory.
 */
import { existsSync } from "node:fs";
import { connect, type Socket } from "node:net";

const [mode, ...rest] = process.argv.slice(2);
const proxy = new URL(process.env.HTTP_PROXY ?? "");

const open = (target: string) =>
  new Promise<Socket>((resolve, reject) => {
    const socket = connect({ host: proxy.hostname, port: Number(proxy.port) });
    socket.once("error", reject);
    socket.on("data", () => {});
    socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`, (error) =>
      error ? reject(error) : resolve(socket),
    );
  });

/** The first line of a stream, leaving the rest unread. */
async function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return text.split("\n")[0]!;
}

if (mode === "child") {
  const held = await open(rest[0]!);
  console.log("sent");
  // Held until the test releases it.
  const poll = setInterval(() => {
    if (!existsSync("release-child")) return;
    clearInterval(poll);
    held.destroy();
    process.exit(0);
  }, 10);
} else if (mode === "parent") {
  const [childTarget, ...targets] = rest;
  const child = Bun.spawn([process.execPath, import.meta.path, "child", childTarget!], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  if ((await firstLine(child.stdout)) !== "sent") throw Error("child did not send");
  const held = await Promise.all(targets.map(open));
  console.log("ready");
  await firstLine(Bun.stdin.stream());
  // Exit with every socket still open; nothing here closes `held`.
  void held;
  process.exit(0);
} else if (mode === "agent") {
  const command = Bun.spawn([process.execPath, import.meta.path, "parent", ...rest], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  console.log(await firstLine(command.stdout));
  const input = Bun.stdin.stream().getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await input.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  command.stdin.write("exit\n");
  await command.stdin.end();
  console.log(`parent-exited ${await command.exited}`);
  // The agent runtime outlives its command, as the worker's runtime does.
  while (!(await input.read()).done);
} else throw Error("unknown worker case");
