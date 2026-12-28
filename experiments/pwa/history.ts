/**
 * Isolated #6285 transfer experiment. No production protocol negotiation.
 * Run in an offline namespace: bun experiments/pwa/history.ts 3
 */
import { strict as assert } from "node:assert";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { sendSessionHistory } from "../../packages/ui-server/src/ws/history";
import { browser, mobile } from "./mobile";

const repetitions = Number(process.argv[2] ?? 3);
const pageSize = 100;
const visible = 40;

function fixture(length: number): SessionHistoryMessage[] {
  let seed = 20260712;
  const reading = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % 10000;
  };
  return Array.from({ length }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content:
      "Log " +
      i +
      ". " +
      (i % 2
        ? "The night watch counted the oars and inspected the sail before the next crossing. "
        : "Check the stores on the ship and plan the next leg to Ithaca. "
      ).repeat(3),
    toolCalls:
      i % 4 === 3
        ? [
            {
              id: "watch-" + i,
              name: "Read",
              input: { path: "notes/voyage-" + i + ".csv" },
              output: Array.from({ length: 250 }, (_, j) =>
                [j, "Ithaca", "wind", reading(), "depth", reading(), "bearing", reading()].join(
                  ",",
                ),
              ).join("\n"),
            },
          ]
        : [],
  }));
}

// Minimal rendering probe. Both arms expose 40 rows at a time, tools collapsed.
// Paint is two animation frames after the same DOM update in both arms.
function installReader() {
  type Row = SessionHistoryMessage;
  let ws: WebSocket;
  let rows: Row[] = [];
  let requests = 0;
  let first = 0;
  const connect = async () => {
    ws = new WebSocket("ws://" + location.host + "/read");
    await new Promise<void>((ok, reject) => {
      ws.onopen = () => ok();
      ws.onerror = reject;
    });
  };
  async function load(before: number) {
    const chunks: Promise<Row[]>[] = [];
    const done = Promise.withResolvers<void>();
    ws.onmessage = ({ data }) => {
      if (typeof data === "string") {
        done.resolve();
        return;
      }
      chunks.push(
        (async () => {
          const json = await new Response(
            (data as Blob).stream().pipeThrough(new DecompressionStream("gzip")),
          ).json();
          if (json.type !== "session_history" || json.sessionId !== "ithaca")
            throw new Error("Wrong scope");
          return json.messages;
        })(),
      );
    };
    ws.onclose = () => done.reject(new Error("Lost page"));
    ws.send(JSON.stringify({ before }));
    requests++;
    await done.promise;
    const batch = (await Promise.all(chunks)).flat();
    if (!batch.length || batch.length > before) throw new Error("Invalid page");
    rows = batch.concat(rows);
    first = before - batch.length;
  }
  async function paint(end: number) {
    const mount = document.querySelector("main")!;
    const nodes = rows.slice(Math.max(0, end - 40), end).map((row) => {
      const article = document.createElement("article");
      article.textContent = row.content;
      for (const call of row.toolCalls) {
        const details = document.createElement("details");
        const summary = document.createElement("summary");
        summary.textContent = call.name;
        details.append(summary, call.output ?? "");
        article.append(details);
      }
      return article;
    });
    mount.replaceChildren(...nodes);
    mount.scrollTop = mount.scrollHeight;
    await new Promise<void>((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok())));
    return mount.lastElementChild?.textContent;
  }
  const elapsed = (start: number) => Math.round(performance.now() - start);
  Object.assign(window, {
    connect,
    openLog: async (total: number, reconnect: boolean) => {
      const start = performance.now();
      if (reconnect) {
        ws.close();
        await connect();
      }
      rows = [];
      await load(total);
      const text = await paint(rows.length);
      return { ms: elapsed(start), text, requests };
    },
    older: async (target: number) => {
      const start = performance.now();
      document.querySelector("main")!.scrollTop = 0;
      if (first) await load(first);
      const text = await paint(target - first);
      return { ms: elapsed(start), text, requests };
    },
    remaining: async () => {
      const start = performance.now();
      while (first) {
        const end = first;
        await load(first);
        await paint(end - first);
      }
      return { ms: elapsed(start), requests };
    },
    contents: () => JSON.stringify(rows),
  });
}

const chromium = await browser();
type Read = { ms: number; text: string; requests: number };
async function trial(size: number, paged: boolean) {
  const messages = fixture(size);
  const original = JSON.stringify(messages);
  const limit = paged ? pageSize : size;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      if (new URL(req.url).pathname === "/read" && server.upgrade(req)) return;
      return new Response(
        '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><main style="height:760px;overflow:auto"></main>',
        { headers: { "content-type": "text/html" } },
      );
    },
    websocket: {
      message(ws, data) {
        const { before } = JSON.parse(String(data));
        if (!Number.isInteger(before) || before < 1 || before > size) {
          ws.close();
          return;
        }
        const batch = messages.slice(Math.max(0, before - limit), before);
        sendSessionHistory(
          {
            send(frame) {
              ws.sendBinary(Bun.gzipSync(frame));
            },
          },
          "ithaca",
          batch,
        );
        ws.send("end");
      },
    },
  });
  const link = await mobile(server.port!);
  const page = await chromium.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    await page.goto(link.origin);
    await page.evaluate(installReader);
    link.start();
    await page.evaluate("connect()");
    const handshake = link.bytes().wsUp + link.bytes().wsDown;
    assert.ok(handshake > 0);
    const bytes = () => link.bytes().wsUp + link.bytes().wsDown - handshake;
    const cold = (await page.evaluate("openLog(" + size + ",false)")) as Read;
    const coldBytes = bytes();
    assert.ok(coldBytes > 0);
    assert.ok(cold.text.startsWith("Log " + (size - 1) + "."));
    const tail = JSON.stringify(messages.slice(-limit));
    assert.equal((await page.evaluate("contents()")) === tail, true, "cold page content and order");
    const again = (await page.evaluate("openLog(" + size + ",true)")) as Read;
    const reconnectBytes = bytes() - coldBytes;
    assert.equal(again.text, cold.text);
    assert.equal(
      (await page.evaluate("contents()")) === tail,
      true,
      "reconnect page content and order",
    );
    const start = bytes();
    const olderEnd = size > pageSize ? size - pageSize : visible;
    const older = (await page.evaluate("older(" + olderEnd + ")")) as Read;
    const olderBytes = bytes() - start;
    assert.ok(older.text.startsWith("Log " + (olderEnd - 1) + "."));
    const all = (await page.evaluate("remaining()")) as Read;
    assert.equal(
      (await page.evaluate("contents()")) === original,
      true,
      "full transcript content and order",
    );
    assert.equal(JSON.stringify(messages) === original, true, "source history unchanged");
    assert.equal(all.requests - 1, Math.ceil(size / limit));
    assert.equal(older.requests - 2, Number(paged && size > limit));
    console.log(
      JSON.stringify({
        size,
        paged,
        coldBytes,
        coldMs: cold.ms,
        olderBytes,
        olderMs: older.ms,
        olderRequests: older.requests - 2,
        allBytes: bytes() - reconnectBytes,
        allMs: cold.ms + older.ms + all.ms,
        allRequests: all.requests - 1,
        reconnectBytes,
        reconnectMs: again.ms,
      }),
    );
  } finally {
    await page.close();
    link.close();
    server.stop(true);
  }
}
try {
  for (let i = 0; i < repetitions; i++)
    for (const size of [40, 300, 1000])
      for (const paged of i % 2 ? [true, false] : [false, true]) await trial(size, paged);
} finally {
  await chromium.close();
}
