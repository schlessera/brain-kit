// A raw file over the 10 MiB buffer bound that changes while it is sent
// (#5864). The route reads such a file from one descriptor, opened before it
// builds the headers. A file replaced by rename is still sent whole, as the
// version that was opened. A file changed in place ends the body with an
// error, so a client never takes a mixed or short body for a complete one.
//
// "Before transmission" changes the file after the route has answered, but
// before Bun sends the body, through a server in front of the app. When the
// first chunk already fails, Bun drops the connection before its status line,
// so the client sees no status at all; otherwise it sees the status and then
// a failed body. Either way it never takes the body as complete. "During a
// transfer" changes the file in process, between two reads of the body.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  openSync,
  renameSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "fs";
import { join } from "path";

import { createTestApp, type TestApp } from "./helpers/test-app";

const MiB = 1024 * 1024;
// Over the 10 MiB bound, so the route streams rather than buffers.
const SIZE = 12 * MiB;
const ORIGINAL = Buffer.alloc(SIZE, "Ithaca");
const REPLACEMENT = Buffer.alloc(SIZE, "Penelope");

let app: TestApp;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(async () => {
  await app.teardown();
});

const fileUrl = (path: string) => `/api/files/content?path=${encodeURIComponent(path)}&raw=1`;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Read what is left of a body: how much arrived, whether it failed, and its digest. */
async function drain(reader: ReadableStreamDefaultReader<Uint8Array>, first?: Uint8Array) {
  const hash = createHash("sha256");
  let received = 0;
  if (first) {
    received += first.byteLength;
    hash.update(first);
  }
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      received += chunk.value.byteLength;
      hash.update(chunk.value);
    }
    return { received, failed: false, digest: hash.digest("hex") };
  } catch {
    return { received, failed: true, digest: null };
  }
}

/**
 * Request `path` from a server that runs `change` after the app has answered
 * and before Bun sends the body. A request the server drops before its status
 * line counts as a failed body with no status.
 */
async function changedBeforeTransmission(path: string, headers: HeadersInit, change: () => void) {
  const changing = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, server) {
      const response = await app.app.fetch(request, server as never);
      change();
      return response;
    },
  });
  try {
    let response: Response;
    try {
      response = await fetch(new URL(fileUrl(path), changing.url), { headers });
    } catch {
      return { status: null, contentRange: null, received: 0, failed: true, digest: null };
    }
    return {
      status: response.status,
      contentRange: response.headers.get("content-range"),
      ...(await drain(response.body!.getReader())),
    };
  } finally {
    changing.stop(true);
  }
}

/** Start a transfer of `path` in process, read its first chunk, then run `change`. */
async function changedDuringTransfer(path: string, change: () => void, headers: HeadersInit = {}) {
  const response = await app.fetch(fileUrl(path), { headers });
  expect(response.status).toBe(new Headers(headers).has("Range") ? 206 : 200);
  const reader = response.body!.getReader();
  const first = await reader.read();
  expect(first.done).toBe(false);
  expect(first.value!.byteLength).toBeLessThan(SIZE);
  change();
  return drain(reader, first.value);
}

function writeOriginal(path: string): string {
  const absolute = join(app.brainPath, path);
  writeFileSync(absolute, ORIGINAL);
  return absolute;
}

/** Replace the file the way `writeFileSafely` does: a new file renamed over it. */
function replaceByRename(absolute: string) {
  const temporary = `${absolute}.tmp`;
  writeFileSync(temporary, REPLACEMENT);
  renameSync(temporary, absolute);
}

describe("a raw file over the buffer bound that changes while it is sent", () => {
  test("an ignored Range on a file that grows in place before transmission never answers 206, and its transfer fails", async () => {
    const absolute = writeOriginal("ithaca-growing.bin");
    const result = await changedBeforeTransmission(
      "ithaca-growing.bin",
      { Range: "bytes=0-1", "If-Range": '"ithaca"' },
      () => appendFileSync(absolute, "!"),
    );

    expect(statSync(absolute).size).toBe(SIZE + 1);
    expect([null, 200]).toContain(result.status);
    expect(result.contentRange).toBeNull();
    expect(result.failed).toBe(true);
  });

  test("a range on a file that shrinks in place before transmission never completes short of its Content-Range", async () => {
    const absolute = writeOriginal("ithaca-shrinking.bin");
    const end = 11 * MiB - 1;
    const result = await changedBeforeTransmission(
      "ithaca-shrinking.bin",
      { Range: `bytes=0-${end}` },
      () => truncateSync(absolute, 10.5 * MiB),
    );

    expect([null, 206]).toContain(result.status);
    if (result.status === 206) expect(result.contentRange).toBe(`bytes 0-${end}/${SIZE}`);
    expect(result.received).toBeLessThan(end + 1);
    expect(result.failed).toBe(true);
  });

  test("a range on a file that shrinks in place during the transfer never completes short of its Content-Range", async () => {
    const absolute = writeOriginal("ithaca-shrinking-midway.bin");
    const end = 11 * MiB - 1;
    const result = await changedDuringTransfer(
      "ithaca-shrinking-midway.bin",
      () => truncateSync(absolute, 10.5 * MiB),
      { Range: `bytes=0-${end}` },
    );

    expect(result.received).toBeLessThan(end + 1);
    expect(result.failed).toBe(true);
  });

  test("a shrink that keeps the whole range readable still fails it, by size alone", async () => {
    // Pin the mtime to whole seconds so it can be put back exactly: only the
    // size tells this change apart, and the range itself is still all there.
    const absolute = writeOriginal("ithaca-trimmed.bin");
    const seconds = 1_780_000_000;
    utimesSync(absolute, seconds, seconds);
    const end = 11 * MiB - 1;
    const result = await changedDuringTransfer(
      "ithaca-trimmed.bin",
      () => {
        truncateSync(absolute, 11.5 * MiB);
        utimesSync(absolute, seconds, seconds);
      },
      { Range: `bytes=0-${end}` },
    );

    expect(statSync(absolute).mtimeMs).toBe(seconds * 1000);
    expect(result.failed).toBe(true);
    expect(result.received).toBeLessThan(end + 1);
  });

  test("a same-size rewrite in place during a transfer fails the body", async () => {
    const absolute = writeOriginal("ithaca-rewritten.bin");
    const result = await changedDuringTransfer("ithaca-rewritten.bin", () => {
      const fd = openSync(absolute, "r+");
      try {
        writeSync(fd, Buffer.from("Penelope"), 0, 8, 11 * MiB);
      } finally {
        closeSync(fd);
      }
      // Set the time explicitly: a rewrite inside one coarse clock tick can
      // keep the old mtime, and this test is about the check, not the clock.
      utimesSync(absolute, new Date(), new Date(Date.now() + 60_000));
    });

    expect(statSync(absolute).size).toBe(SIZE);
    expect(result.failed).toBe(true);
    expect(result.received).toBeLessThan(SIZE);
  });

  test("a file replaced by rename before transmission is sent whole, as the version opened", async () => {
    const absolute = writeOriginal("ithaca-replaced.bin");
    const result = await changedBeforeTransmission("ithaca-replaced.bin", {}, () =>
      replaceByRename(absolute),
    );

    expect(result.status).toBe(200);
    expect(result.failed).toBe(false);
    expect(result.received).toBe(SIZE);
    expect(result.digest).toBe(sha256(ORIGINAL));
  });

  test("a file replaced by rename during a transfer is sent whole, as the version opened", async () => {
    // Renaming over the file changes the old version's ctime and link count.
    // Neither is a change to the bytes being sent, so neither may end it.
    const absolute = writeOriginal("ithaca-replaced-midway.bin");
    const result = await changedDuringTransfer("ithaca-replaced-midway.bin", () =>
      replaceByRename(absolute),
    );

    expect(result.failed).toBe(false);
    expect(result.received).toBe(SIZE);
    expect(result.digest).toBe(sha256(ORIGINAL));
    expect(sha256(await Bun.file(absolute).bytes())).toBe(sha256(REPLACEMENT));
  });
});
