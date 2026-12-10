// Byte ranges on the raw file route (#529). iOS Safari plays a video or audio
// file only when the server answers `Range` with a 206, and probes with
// `bytes=0-1` before it plays anything.
//
// Two paths, because they fail differently. `app.fetch` reaches the route with
// no server in between, so it pins the route's own range handling: Bun.serve
// slices a `Bun.file` body by itself, which would hide a route that ignored
// the header. The served app pins what a browser actually receives, after
// every middleware has run.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  openSync,
  closeSync,
  ftruncateSync,
  statSync,
  truncateSync,
  writeSync,
  writeFileSync,
} from "fs";
import { readdir, readlink, rename, rm, symlink } from "node:fs/promises";
import { join } from "path";

import { createTestApp, type TestApp } from "./helpers/test-app";

// Large enough that Bun sends a stream body chunked, without Content-Length.
const SIZE = 64 * 1024;
const BYTES = Uint8Array.from({ length: SIZE }, (_, i) => i % 251);
const URL_PATH = "/api/files/content?path=clip.mp4&raw=1";
const MiB = 1024 * 1024;
const LARGE_SIZE = 40 * MiB;
const LARGE_TAIL = Buffer.from("Ithaca beyond the horizon");
const LARGE_OFFSET = LARGE_SIZE - LARGE_TAIL.length;
const LARGE_PATH = "ithaca.png";
const SCRATCH_PATH = ".brain/scratch/ithaca.png";
const BOUNDED_SCRATCH = ".brain/scratch/ithaca-map.png";
const OTHER_PATH = "suitors.png";

let app: TestApp;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  app = await createTestApp();
  writeFileSync(join(app.brainPath, "clip.mp4"), BYTES);
  writeFileSync(join(app.brainPath, "empty.mp4"), new Uint8Array(0));
  mkdirSync(join(app.brainPath, ".brain/scratch"), { recursive: true });
  writeFileSync(join(app.brainPath, BOUNDED_SCRATCH), Buffer.alloc(10 * MiB, "Ithaca"));
  for (const path of [LARGE_PATH, SCRATCH_PATH, OTHER_PATH]) {
    const fd = openSync(join(app.brainPath, path), "w");
    try {
      ftruncateSync(fd, LARGE_SIZE);
      if (path !== OTHER_PATH) writeSync(fd, LARGE_TAIL, 0, LARGE_TAIL.length, LARGE_OFFSET);
    } finally {
      closeSync(fd);
    }
  }
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, srv) => app.app.fetch(req, srv as never),
  });
});

const fileUrl = (path: string, raw = true) =>
  `/api/files/content?path=${encodeURIComponent(path)}${raw ? "&raw=1" : ""}`;

const servedFile = (path: string, init?: RequestInit) =>
  fetch(`http://127.0.0.1:${server.port}${path}`, init);

async function digest(response: Response): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of response.body!) hash.update(chunk);
  return hash.digest("hex");
}

test.each([
  ["full", {}, 200],
  ["range", { Range: `bytes=0-${10 * MiB - 2}` }, 206],
] as const)(
  "a 10 MiB scratch file keeps Content-Length for %s GET",
  async (_label, headers, status) => {
    const response = await servedFile(fileUrl(BOUNDED_SCRATCH), { headers });
    const length = status === 206 ? 10 * MiB - 1 : 10 * MiB;
    expect(response.status).toBe(status);
    expect(response.headers.get("content-length")).toBe(String(length));
    const expected = createHash("sha256").update(Buffer.alloc(length, "Ithaca")).digest("hex");
    expect(await digest(response)).toBe(expected);
  },
);

test("downloads send an attachment with an RFC 6266 filename while raw previews stay inline", async () => {
  const name = "Ithaca's blue (map)*.pdf";
  writeFileSync(join(app.brainPath, name), "Ithaca");
  const download = await servedFile(`${fileUrl(name)}&download=1`);
  expect(download.status).toBe(200);
  expect(download.headers.get("content-disposition")).toBe(
    "attachment; filename*=UTF-8''Ithaca%27s%20blue%20%28map%29%2A.pdf",
  );
  expect(await download.text()).toBe("Ithaca");
  const preview = await servedFile(fileUrl(name));
  expect(preview.headers.get("content-disposition")).toBe("inline");
  expect(await preview.text()).toBe("Ithaca");
});

test.each([1024, 8192])("a sniffed %i-byte text preview starts at byte zero", async (length) => {
  const path = `penelopes-weaving-${length}.memo`;
  const text = "Penelope weaves by day.\n".repeat(length).slice(0, length);
  writeFileSync(join(app.brainPath, path), text);
  const response = await app.fetch(fileUrl(path, false));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ kind: "text", size: length, content: text });
});

for (const path of [LARGE_PATH, SCRATCH_PATH]) {
  const request = (init?: RequestInit) =>
    fetch(`http://127.0.0.1:${server.port}${fileUrl(path)}`, init);

  test.each([
    ["full GET", {}],
    ["ignored Range", { Range: "bytes=0-1", "If-Range": '"ithaca"' }],
  ])(`${path}: %s sends all 40 MiB`, async (_label, headers) => {
    const response = await request({ headers });
    expect(response.status).toBe(200);
    const length = response.headers.get("content-length");
    // Bun 1.4.2 sends descriptor-backed streams chunked.
    if (path === SCRATCH_PATH && process.platform === "linux" && length === null)
      expect(response.headers.get("transfer-encoding")).toBe("chunked");
    else expect(length).toBe(String(LARGE_SIZE));
    expect(response.headers.get("content-range")).toBeNull();
    const expected = createHash("sha256");
    const zero = Buffer.alloc(MiB);
    for (let i = 0; i < 39; i++) expected.update(zero);
    expected.update(zero.subarray(LARGE_TAIL.length));
    expected.update(LARGE_TAIL);
    expect(await digest(response)).toBe(expected.digest("hex"));
  });

  test(`${path}: HEAD gives the full length without reading a body`, async () => {
    const response = await request({ method: "HEAD", headers: { Range: "bytes=0-1" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(String(LARGE_SIZE));
    expect(await response.text()).toBe("");
  });

  test(`${path}: Range starts beyond the old preview limit`, async () => {
    const response = await request({ headers: { Range: `bytes=${LARGE_OFFSET}-` } });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(
      `bytes ${LARGE_OFFSET}-${LARGE_SIZE - 1}/${LARGE_SIZE}`,
    );
    expect(response.headers.get("content-length")).toBe(String(LARGE_TAIL.length));
    expect(await response.text()).toBe(LARGE_TAIL.toString());
  });

  test(`${path}: binary JSON is metadata at 40 MiB`, async () => {
    const response = await app.fetch(fileUrl(path, false));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      path,
      size: LARGE_SIZE,
      kind: "binary",
      mime: "image/png",
      mtime: expect.any(Number),
    });
  });
}

test.skipIf(process.platform !== "linux")(
  "a scratch download keeps its descriptor during a link swap",
  async () => {
    const path = join(app.brainPath, SCRATCH_PATH);
    const moved = `${path}.moved`;
    const response = await app.fetch(fileUrl(SCRATCH_PATH));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(String(LARGE_SIZE));
    const reader = response.body!.getReader();
    try {
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value!.byteLength).toBeLessThan(LARGE_SIZE);
      await rename(path, moved);
      await symlink(join(app.brainPath, OTHER_PATH), path);
      expect((await app.fetch(fileUrl(SCRATCH_PATH))).status).toBe(400);
      let length = first.value!.byteLength;
      let last = first.value!;
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        length += chunk.value.byteLength;
        last = chunk.value;
      }
      expect(length).toBe(LARGE_SIZE);
      expect(Buffer.from(last.subarray(-LARGE_TAIL.length))).toEqual(LARGE_TAIL);
      expect((await app.fetch(URL_PATH, { method: "HEAD" })).status).toBe(200);
    } finally {
      await reader.cancel();
      if (Bun.file(moved).size) {
        await rm(path, { force: true });
        await rename(moved, path);
      }
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "cancelling a scratch transfer closes its descriptor",
  async () => {
    const target = join(app.brainPath, SCRATCH_PATH);
    const openDescriptors = async () => {
      const descriptors = await readdir("/proc/self/fd");
      const paths = await Promise.all(
        descriptors.map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => null)),
      );
      return paths.filter((path) => path === target).length;
    };
    const response = await app.fetch(fileUrl(SCRATCH_PATH));
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    try {
      expect((await reader.read()).done).toBe(false);
      expect(await openDescriptors()).toBe(1);
    } finally {
      await reader.cancel();
    }
    expect(await openDescriptors()).toBe(0);
  },
);

test("binary metadata reads at most its 4 KiB classification prefix", async () => {
  const realFile = Bun.file;
  const lengths: number[] = [];
  const fileSpy = spyOn(Bun, "file").mockImplementation(((path: number) => {
    const file = realFile(path);
    if (typeof path !== "number") return file;
    return Object.assign(Object.create(file), {
      slice: (start: number, end: number) => {
        lengths.push(end - start);
        return file.slice(start, end);
      },
    });
  }) as typeof Bun.file);
  try {
    const response = await app.fetch(fileUrl(LARGE_PATH, false));
    expect(response.status).toBe(200);
    expect(lengths).toEqual([4096]);
    expect(await response.json()).toMatchObject({ kind: "binary", size: LARGE_SIZE });
  } finally {
    fileSpy.mockRestore();
  }
});

test("a 20 MiB markdown preview loads and a 26 MiB one reports its size", async () => {
  for (const size of [20 * MiB, 26 * MiB]) {
    const path = `penelopes-log-${size}.md`;
    writeFileSync(join(app.brainPath, path), Buffer.alloc(size, "Ithaca\n"));
    const response = await app.fetch(fileUrl(path, false));
    if (size === 20 * MiB) {
      expect(response.status, "20 MiB markdown preview").toBe(200);
      const body = (await response.json()) as { content: string; size: number };
      expect(body.size).toBe(size);
      expect(body.content.length).toBe(size);
      expect(body.content.startsWith("Ithaca\n")).toBe(true);
    } else {
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({
        error: "file_too_large",
        size,
        mtime: Math.floor(statSync(join(app.brainPath, path)).mtimeMs),
      });
    }
  }
});

afterAll(async () => {
  server.stop(true);
  await app.teardown();
});

const inProcess = (range?: string) =>
  app.fetch(URL_PATH, range ? { headers: { Range: range } } : {});
const overHttp = (range?: string) =>
  fetch(`http://127.0.0.1:${server.port}${URL_PATH}`, range ? { headers: { Range: range } } : {});

async function bytesOf(response: Response): Promise<number[]> {
  return [...new Uint8Array(await response.arrayBuffer())];
}

describe("the raw file route answers a byte range", () => {
  test("with a 206 carrying exactly the requested bytes", async () => {
    const response = await inProcess("bytes=100-109");

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 100-109/${SIZE}`);
    expect(response.headers.get("content-length")).toBe("10");
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(await bytesOf(response)).toEqual([...BYTES.slice(100, 110)]);
  });

  test("an open-ended range runs to the last byte", async () => {
    const response = await inProcess(`bytes=${SIZE - 5}-`);

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes ${SIZE - 5}-${SIZE - 1}/${SIZE}`);
    expect(await bytesOf(response)).toEqual([...BYTES.slice(SIZE - 5)]);
  });

  test("a suffix range is the last N bytes", async () => {
    const response = await inProcess("bytes=-4");

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes ${SIZE - 4}-${SIZE - 1}/${SIZE}`);
    expect(await bytesOf(response)).toEqual([...BYTES.slice(SIZE - 4)]);
  });

  test("a suffix longer than the file is the whole file", async () => {
    const response = await inProcess(`bytes=-${SIZE + 500}`);

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 0-${SIZE - 1}/${SIZE}`);
    expect((await bytesOf(response)).length).toBe(SIZE);
  });

  test("an end past the file is clamped to the last byte", async () => {
    const response = await inProcess(`bytes=${SIZE - 2}-${SIZE + 5000}`);

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes ${SIZE - 2}-${SIZE - 1}/${SIZE}`);
    expect(await bytesOf(response)).toEqual([...BYTES.slice(SIZE - 2)]);
  });

  test("a range that starts past the end is a 416 naming the size", async () => {
    const response = await inProcess(`bytes=${SIZE}-`);

    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe(`bytes */${SIZE}`);
  });

  test("several ranges, or a malformed one, get the whole file", async () => {
    for (const range of ["bytes=0-1,5-6", "bytes=9-3", "items=0-1", "bytes=-"]) {
      const response = await inProcess(range);
      expect(response.status).toBe(200);
      expect((await bytesOf(response)).length).toBe(SIZE);
    }
  });

  test("a HEAD request ignores Range, which applies to GET only", async () => {
    const response = await app.fetch(URL_PATH, { method: "HEAD", headers: { Range: "bytes=0-1" } });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-range")).toBeNull();
  });

  test("an If-Range never matches, since the route sends no validator, so the whole file comes back", async () => {
    const response = await app.fetch(URL_PATH, {
      headers: { Range: "bytes=0-1", "If-Range": '"some-etag"' },
    });

    expect(response.status).toBe(200);
    expect((await bytesOf(response)).length).toBe(SIZE);
  });

  test("an empty file answers a suffix range with its whole, empty self and anything else with 416", async () => {
    const empty = (range: string) =>
      app.fetch("/api/files/content?path=empty.mp4&raw=1", { headers: { Range: range } });

    const suffix = await empty("bytes=-5");
    expect(suffix.status).toBe(200);
    expect((await bytesOf(suffix)).length).toBe(0);
    expect((await empty("bytes=-0")).status).toBe(416);
    expect((await empty("bytes=0-")).status).toBe(416);
  });

  /**
   * Stand in for a writer that cuts `shrinking.mp4` to `keep` bytes between
   * the route's size check and its first read. The read itself is real.
   * With `alwaysShort`, every read comes back cut short instead, as from a
   * file that keeps changing.
   */
  function shrinkOnRead(keep: number, alwaysShort = false) {
    const realFile = Bun.file;
    let cut = false;
    return spyOn(Bun, "file").mockImplementation(((path: string, ...rest: never[]) => {
      const real = realFile(path, ...rest);
      if (!path.endsWith("shrinking.mp4")) return real;
      return Object.assign(Object.create(real), {
        slice: (start: number, end: number) => ({
          bytes: async () => {
            if (alwaysShort) return BYTES.slice(start, start + keep);
            if (!cut) {
              writeFileSync(path, BYTES.slice(0, keep));
              cut = true;
            }
            return realFile(path, ...rest)
              .slice(start, end)
              .bytes();
          },
        }),
      });
    }) as typeof Bun.file);
  }

  const shrinking = (range: string) => {
    writeFileSync(join(app.brainPath, "shrinking.mp4"), BYTES);
    return app.fetch("/api/files/content?path=shrinking.mp4&raw=1", { headers: { Range: range } });
  };

  test("a file that shrank after it was measured is answered at its new size", async () => {
    const file = shrinkOnRead(4);
    try {
      const response = await shrinking("bytes=0-99");

      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe("bytes 0-3/4");
      expect(response.headers.get("content-length")).toBe("4");
      expect(await bytesOf(response)).toEqual([...BYTES.slice(0, 4)]);
    } finally {
      file.mockRestore();
    }
  });

  test("a suffix range the shrunk file still has is served from it", async () => {
    const file = shrinkOnRead(4);
    try {
      const response = await shrinking("bytes=-4");

      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe("bytes 0-3/4");
      expect(await bytesOf(response)).toEqual([...BYTES.slice(0, 4)]);
    } finally {
      file.mockRestore();
    }
  });

  test("a range that starts past the shrunk file is a 416 naming its new size", async () => {
    const file = shrinkOnRead(4);
    try {
      const response = await shrinking("bytes=500-599");

      expect(response.status).toBe(416);
      expect(response.headers.get("content-range")).toBe("bytes */4");
      expect(await bytesOf(response)).toEqual([]);
    } finally {
      file.mockRestore();
    }
  });

  test("a file still changing on the second read gets what was read, total unknown", async () => {
    const file = shrinkOnRead(4, true);
    try {
      const response = await shrinking("bytes=0-99");

      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe("bytes 0-3/*");
      expect(response.headers.get("content-length")).toBe("4");
      expect(await bytesOf(response)).toEqual([...BYTES.slice(0, 4)]);
    } finally {
      file.mockRestore();
    }
  });

  test("a request without Range gets the whole file and learns ranges are accepted", async () => {
    const response = await inProcess();

    expect(response.status).toBe(200);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect((await bytesOf(response)).length).toBe(SIZE);
  });
});

describe("over HTTP, through every middleware", () => {
  test("an ignored Range serves the buffered file even if it grows before transmission", async () => {
    const path = "ithaca-growing.mp4";
    const absolute = join(app.brainPath, path);
    const content = Buffer.alloc(200_000, "Ithaca");
    writeFileSync(absolute, content);
    const growingServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request, server) {
        const response = await app.app.fetch(request, server as never);
        // Grow the file after the route has fixed its body and headers, but
        // before Bun can open a native file body to send it.
        appendFileSync(absolute, "!");
        return response;
      },
    });
    try {
      const response = await fetch(new URL(fileUrl(path), growingServer.url), {
        headers: { Range: "bytes=0-1", "If-Range": '"ithaca"' },
      });
      expect(statSync(absolute).size).toBe(content.length + 1);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-range")).toBeNull();
      expect(response.headers.get("content-length")).toBe(String(content.length));
      expect(Buffer.from(await response.arrayBuffer()).equals(content)).toBe(true);
    } finally {
      growingServer.stop(true);
    }
  });

  test("a range above 64 KiB is remeasured if the file shrinks before reading", async () => {
    const path = "ithaca-shrinking.mp4";
    const absolute = join(app.brainPath, path);
    const content = Buffer.alloc(256 * 1024, "Ithaca");
    const start = 32 * 1024;
    const keep = 128 * 1024;
    writeFileSync(absolute, content);
    const realFile = Bun.file;
    const fileSpy = spyOn(Bun, "file").mockImplementation(((path: string) => {
      const file = realFile(path);
      if (path !== absolute) return file;
      return Object.assign(Object.create(file), {
        slice: (start: number, end: number) => {
          truncateSync(absolute, keep);
          return file.slice(start, end);
        },
      });
    }) as typeof Bun.file);
    try {
      const response = await servedFile(fileUrl(path), {
        headers: { Range: `bytes=${start}-${224 * 1024 - 1}` },
      });
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe(`bytes ${start}-${keep - 1}/${keep}`);
      expect(response.headers.get("content-length")).toBe(String(keep - start));
      expect(Buffer.from(await response.arrayBuffer()).equals(content.subarray(start, keep))).toBe(
        true,
      );
    } finally {
      fileSpy.mockRestore();
    }
  });

  test("Safari's two-byte probe gets a 206 with its length, and the frame headers", async () => {
    const response = await overHttp("bytes=0-1");

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 0-1/${SIZE}`);
    expect(response.headers.get("content-length")).toBe("2");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await bytesOf(response)).toEqual([...BYTES.slice(0, 2)]);
  });

  test("a range the size of the whole file keeps its length and its bytes", async () => {
    const response = await overHttp("bytes=0-");

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 0-${SIZE - 1}/${SIZE}`);
    expect(response.headers.get("content-length")).toBe(String(SIZE));
    expect(await bytesOf(response)).toEqual([...BYTES]);
  });

  test("an If-Range gets the whole file here too", async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}${URL_PATH}`, {
      headers: { Range: "bytes=0-1", "If-Range": '"some-etag"' },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-range")).toBeNull();
    expect(response.headers.get("content-length")).toBe(String(SIZE));
    expect(await bytesOf(response)).toEqual([...BYTES]);
  });

  test("HEAD ignores Range across the native server boundary", async () => {
    const response = await fetch(`http://127.0.0.1:${server.port}${URL_PATH}`, {
      method: "HEAD",
      headers: { Range: "bytes=0-1" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-range")).toBeNull();
    expect(response.headers.get("content-length")).toBe(String(SIZE));
    expect(await bytesOf(response)).toEqual([]);
  });

  test("a range in the middle carries only its own bytes", async () => {
    const response = await overHttp("bytes=100-109");

    expect(response.status).toBe(206);
    expect(response.headers.get("content-length")).toBe("10");
    expect(await bytesOf(response)).toEqual([...BYTES.slice(100, 110)]);
  });
});
