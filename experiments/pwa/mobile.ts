import { connect, createServer, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { chromium } from "playwright";
import { launchTestBrowser } from "../../tests/helpers/browser-launch";

export async function browser() {
  if (
    Object.values(networkInterfaces())
      .flat()
      .some((item) => item && !item.internal)
  )
    throw new Error("Run in an offline network namespace with loopback only");
  return launchTestBrowser(chromium, {
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
}

// A shared serialization clock per direction across connections. Count
// HTTP/1.1 bytes including headers and WebSocket bytes including upgrade.
// Static files finish loading before each measurement starts.
export async function mobile(port: number) {
  const count = { httpUp: 0, httpDown: 0, wsUp: 0, wsDown: 0 };
  const next = { up: 0, down: 0 };
  const sockets = new Set<Socket>();
  let ws: Socket | undefined,
    measuring = false;
  const proxy = createServer((client) => {
    const host = connect(port, "127.0.0.1");
    let upgraded = false;
    const pending = { up: [] as Buffer[], down: [] as Buffer[] };
    for (const socket of [client, host]) {
      sockets.add(socket);
      socket.setNoDelay(true);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => {
        sockets.delete(socket);
        (socket === client ? host : client).destroy();
      });
    }
    function forward(to: Socket, data: Buffer, dir: "up" | "down") {
      if (!measuring) {
        to.write(data);
        return;
      }
      if (
        dir === "up" &&
        !upgraded &&
        /^GET .*\r\n/i.test(data.toString("ascii", 0, 200)) &&
        /upgrade: websocket/i.test(data.toString("ascii"))
      ) {
        ws = client;
        upgraded = true;
      }
      const rate = dir === "up" ? 125 : 500;
      const field = upgraded
        ? dir === "up"
          ? "wsUp"
          : "wsDown"
        : dir === "up"
          ? "httpUp"
          : "httpDown";
      for (let offset = 0; offset < data.length; offset += 1460) {
        const part = data.subarray(offset, offset + 1460);
        const now = performance.now();
        next[dir] = Math.max(now, next[dir]) + part.length / rate;
        // Rounded delays can fire out of order by a millisecond. Each timer
        // releases the oldest part, so the byte stream stays in order.
        pending[dir].push(part);
        setTimeout(
          () => {
            const oldest = pending[dir].shift()!;
            if (!to.destroyed) {
              count[field] += oldest.length;
              to.write(oldest);
            }
          },
          Math.ceil(40 + next[dir] - now),
        );
      }
    }
    client.on("data", (data) => forward(host, Buffer.from(data), "up"));
    host.on("data", (data) => forward(client, Buffer.from(data), "down"));
  });
  await new Promise<void>((ok, reject) => proxy.once("error", reject).listen(0, "127.0.0.1", ok));
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("No port");
  return {
    origin: "http://127.0.0.1:" + address.port,
    start() {
      measuring = true;
    },
    bytes: () => ({ ...count }),
    drop() {
      if (!ws || ws.destroyed) throw new Error("Missing socket");
      ws.destroy();
    },
    close() {
      proxy.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
