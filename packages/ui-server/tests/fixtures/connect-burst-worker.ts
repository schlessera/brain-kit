/**
 * A worker command whose connections outlive nothing it does not own (#5688):
 * the shape of a headless browser run through a shell tool.
 *
 * - `parent <socket> <child-target> <target...>` opens one CONNECT per target
 *   through the turn's egress proxy, starts a child that opens its own CONNECT
 *   to `<child-target>` and outlives this process, prints `ready <child-pid>`
 *   once every request is written, and exits on the first line of stdin
 *   without closing a socket: the kernel closes them, as it does for a
 *   process that simply ends.
 * - `child <socket> <target>` opens its CONNECT, prints `sent`, and holds the
 *   socket until it is killed.
 */
import { connect, type Socket } from "node:net";

const [mode, socketPath, ...rest] = process.argv.slice(2);
if (!socketPath || (mode !== "parent" && mode !== "child")) throw Error("unknown worker case");

const open = (target: string) =>
  new Promise<Socket>((resolve, reject) => {
    const socket = connect(socketPath);
    socket.once("error", reject);
    socket.on("data", () => {});
    socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`, (error) =>
      error ? reject(error) : resolve(socket),
    );
  });

if (mode === "child") {
  const held = await open(rest[0]!);
  console.log("sent");
  // Held until the test kills this process.
  setInterval(() => held.readyState, 60_000);
} else {
  const [childTarget, ...targets] = rest;
  const child = Bun.spawn([process.execPath, import.meta.path, "child", socketPath, childTarget!], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  const first = await reader.read();
  if (!new TextDecoder().decode(first.value).startsWith("sent")) throw Error("child did not send");
  reader.releaseLock();
  const held = await Promise.all(targets.map(open));
  console.log(`ready ${child.pid}`);
  for await (const _ of console) break;
  // Exit with every socket still open; nothing here closes `held`.
  void held;
  process.exit(0);
}
