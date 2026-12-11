import { expect, test } from "bun:test";
import { mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MiB = 1024 * 1024;
const SIZE = 128 * MiB;
const RESPONSE_BUDGET = 64 * MiB;

const serverScript = `
  import { Hono } from "hono";
  import * as files from ${JSON.stringify(import.meta.resolve("../src/routes/files.ts"))};
  const app = new Hono().use("*", async (c, next) => {
    await next();
    c.header("X-Frame-Options", "DENY");
  }).route("/api", files.createFilesRoutes({ brainRoot: process.argv[1] }));
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const response = await app.fetch(request);
      return files.finishRawFileResponse?.(request, response) ?? response;
    },
  });
  console.log(server.port);
`;

async function rss(pid: number, field: "VmRSS" | "VmHWM") {
  const status = await readFile(`/proc/${pid}/status`, "utf8");
  const value = new RegExp(`^${field}:\\s+(\\d+) kB$`, "m").exec(status)?.[1];
  if (!value) throw new Error(`Missing ${field} in child process status`);
  return Number(value) * 1024;
}

const cases: Array<{
  label: string;
  path?: string;
  headers?: HeadersInit;
  status: number;
}> = [
  { label: "full GET", status: 200 },
  { label: "single Range", headers: { Range: "bytes=0-" }, status: 206 },
  {
    label: "ignored Range",
    headers: { Range: "bytes=0-1", "If-Range": '"ithaca"' },
    status: 200,
  },
  { label: "agent-writable file", path: ".brain/scratch/ithaca.bin", status: 200 },
];

test.skipIf(process.platform !== "linux").each(cases)(
  "raw $label serves a file larger than its RSS budget",
  async ({ path = "ithaca.bin", headers, status }) => {
    const root = await mkdtemp(join(tmpdir(), "ithaca-file-rss-"));
    try {
      await mkdir(join(root, ".brain/scratch"), { recursive: true });
      const file = await open(join(root, path), "w");
      try {
        await file.truncate(SIZE);
      } finally {
        await file.close();
      }

      // Measure a dedicated server process so the caller's buffers and other
      // tests cannot contribute to its peak. VmHWM catches short-lived reads.
      const child = Bun.spawn([process.execPath, "-e", serverScript, root], {
        cwd: join(import.meta.dir, "../../.."),
        stdout: "pipe",
        stderr: "inherit",
      });
      try {
        const reader = child.stdout.getReader();
        const ready = await reader.read();
        const port = Number(new TextDecoder().decode(ready.value));
        if (!(port > 0)) throw new Error("Raw route fixture failed to report its listening port");
        const before = await rss(child.pid, "VmRSS");
        const url = `http://127.0.0.1:${port}/api/files/content?path=${encodeURIComponent(path)}&raw=1`;
        const response = await fetch(url, { headers });
        let received = 0;
        for await (const chunk of response.body!) received += chunk.length;
        expect(response.status).toBe(status);
        expect(received).toBe(SIZE);
        expect((await rss(child.pid, "VmHWM")) - before).toBeLessThan(RESPONSE_BUDGET);
        reader.releaseLock();
      } finally {
        child.kill();
        await child.exited;
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
