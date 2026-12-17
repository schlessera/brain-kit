import { describe, expect, test } from "bun:test";
import { closeSync, constants, openSync } from "node:fs";
import { buildWorkQueue, startWorkQueueServer } from "../unit-queue-worker";
import { tempDirs } from "../../tests/helpers/temp";

const makeDir = tempDirs();

type Reply = { done: true } | { done: false; chunkIndex: number; files: string[] };

async function pull(container: string, worker: number, token: string): Promise<Reply> {
  const dirFd = openSync(
    container,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const socketPath = `/proc/self/fd/${dirFd}/.q.sock`;
    return await new Promise<Reply>((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      Bun.connect({
        unix: socketPath,
        socket: {
          open(socket) {
            socket.write(Buffer.from(JSON.stringify({ token, worker }) + "\n"));
          },
          data(socket, bytes) {
            buffer = Buffer.concat([buffer, bytes]);
            const end = buffer.indexOf(10);
            if (end < 0) return;
            try {
              resolve(JSON.parse(buffer.subarray(0, end).toString()) as Reply);
            } catch (error) {
              reject(error);
            }
            socket.end();
          },
          error(_socket, error) {
            reject(error);
          },
        },
      }).catch(reject);
    });
  } finally {
    closeSync(dirFd);
  }
}

describe("unit work queue Chrome concurrency cap (#5808 D3)", () => {
  test("caps simultaneous browser chunks at two across three workers while ordinary chunks fill the third", async () => {
    const container = makeDir("unit-queue-cap-");
    const chunks = [
      ["packages/ui-react/tests/a-runtime.test.ts"],
      ["packages/ui-react/tests/b-runtime.test.ts"],
      ["packages/ui-react/tests/c-runtime.test.ts"],
      ["packages/ui-server/tests/ordinary-1.test.ts"],
      ["packages/ui-server/tests/ordinary-2.test.ts"],
    ];
    const isBrowserChunk = (files: readonly string[]) =>
      files.some((file) => file.endsWith("-runtime.test.ts"));
    const server = startWorkQueueServer(container, chunks, 3, {
      isBrowserChunk,
      maxConcurrentBrowser: 2,
    });
    try {
      const active = new Map<number, Reply & { done: false }>();
      const browserCount = () =>
        [...active.values()].filter((chunk) => isBrowserChunk(chunk.files)).length;
      let maxObservedBrowser = 0;
      const step = async (worker: number) => {
        active.delete(worker);
        const reply = await pull(container, worker, server.token);
        if (!reply.done) {
          active.set(worker, reply);
          maxObservedBrowser = Math.max(maxObservedBrowser, browserCount());
        }
        return reply;
      };

      // Workers 0 and 1 take the first two Chrome chunks.
      const w0First = await step(0);
      const w1First = await step(1);
      expect(w0First).toEqual({ done: false, chunkIndex: 0, files: chunks[0]! });
      expect(w1First).toEqual({ done: false, chunkIndex: 1, files: chunks[1]! });

      // Worker 2 MUST skip browser chunk 2 and pick up ordinary chunks instead.
      const w2First = await step(2);
      expect(w2First, "THIRD_WORKER_SKIPS_CHROME_WHEN_CAP_REACHED").toEqual({
        done: false,
        chunkIndex: 3,
        files: chunks[3]!,
      });
      const w2Second = await step(2);
      expect(w2Second).toEqual({ done: false, chunkIndex: 4, files: chunks[4]! });

      // No ordinary chunks left while workers 0 & 1 still hold Chrome: worker 2 exits cleanly.
      const w2Done = await step(2);
      expect(w2Done, "THIRD_WORKER_EXITS_BEFORE_EXCEEDING_CHROME_CAP").toEqual({ done: true });
      expect(server.complete()).toBe(false);

      // Once worker 0 finishes its Chrome chunk, it immediately takes browser chunk 2.
      const w0Second = await step(0);
      expect(w0Second, "FREED_CHROME_SLOT_DISPATCHES_REMAINING_BROWSER_CHUNK").toEqual({
        done: false,
        chunkIndex: 2,
        files: chunks[2]!,
      });
      expect(await step(1)).toEqual({ done: true });
      expect(await step(0)).toEqual({ done: true });

      expect(maxObservedBrowser, "MAX_CONCURRENT_CHROME_CHUNKS_IS_TWO").toBe(2);
      expect(server.complete(), "ALL_CHUNKS_DISPATCHED_EXACTLY_ONCE").toBe(true);
      expect(server.assigned.flat().sort()).toEqual(chunks.flat().sort());
    } finally {
      server.dispose();
    }
  });

  test("drains browser-only queues cleanly without deadlock when workers outnumber the cap", async () => {
    const container = makeDir("unit-queue-browser-only-");
    const chunks = [
      ["packages/ui-react/tests/a-runtime.test.ts"],
      ["packages/ui-react/tests/b-runtime.test.ts"],
      ["packages/ui-react/tests/c-runtime.test.ts"],
      ["packages/ui-react/tests/d-runtime.test.ts"],
    ];
    const server = startWorkQueueServer(container, chunks, 3, {
      isBrowserChunk: () => true,
      maxConcurrentBrowser: 2,
    });
    try {
      expect(await pull(container, 0, server.token)).toMatchObject({ done: false, chunkIndex: 0 });
      expect(await pull(container, 1, server.token)).toMatchObject({ done: false, chunkIndex: 1 });
      expect(await pull(container, 2, server.token)).toEqual({ done: true });
      expect(await pull(container, 0, server.token)).toMatchObject({ done: false, chunkIndex: 2 });
      expect(await pull(container, 1, server.token)).toMatchObject({ done: false, chunkIndex: 3 });
      expect(await pull(container, 0, server.token)).toEqual({ done: true });
      expect(await pull(container, 1, server.token)).toEqual({ done: true });
      expect(server.complete()).toBe(true);
      expect(server.assigned[2]).toEqual([]);
      expect(server.assigned.flat().sort()).toEqual(chunks.flat().sort());
    } finally {
      server.dispose();
    }
  });
});

describe("unit work queue chunk packing", () => {
  test("packs bulk lightweight files up to 60s / 80 files while keeping heavy files isolated", () => {
    const files = [
      "packages/core/tests/heavy.test.ts",
      ...Array.from(
        { length: 200 },
        (_, i) => `packages/core/tests/light-${String(i).padStart(3, "0")}.test.ts`,
      ),
    ];
    const costs: Record<string, number> = {
      "packages/core/tests/heavy.test.ts": 45,
      ...Object.fromEntries(files.slice(1).map((file) => [file, 0.5])),
    };
    const chunks = buildWorkQueue(files, costs);
    expect(chunks[0]).toEqual(["packages/core/tests/heavy.test.ts"]);
    // Bulk light chunk (before the 40s tail reserve) packs up to 80 files / 60s.
    const maxLightChunkFiles = Math.max(...chunks.slice(1).map((chunk) => chunk.length));
    expect(maxLightChunkFiles, "BULK_LIGHT_CHUNK_PACKS_80_FILES").toBe(80);
    expect(chunks.flat().sort()).toEqual([...files].sort());
  });
});
