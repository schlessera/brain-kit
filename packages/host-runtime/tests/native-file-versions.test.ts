import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeFileVersions } from "../src/server/native-file-versions.js";
import * as storage from "../src/server/native-observation-storage.js";
import { keyScrubber } from "../src/server/relay-response.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("concurrent NativeFileVersions mutations coalesce into one durable commit per batch and stay restorable", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-nfv-"));
  roots.push(root);
  const brainPath = join(root, "brain");
  const directory = join(root, "obs");
  mkdirSync(brainPath, { recursive: true });
  mkdirSync(directory, { recursive: true });

  const saveSpy = spyOn(storage, "saveNativeObservations");
  try {
    const store = { directory, brainPath, sessionId: "ithaca-coalesce" };
    const versions = new NativeFileVersions();
    await versions.retain(store);
    const afterRetain = saveSpy.mock.calls.length;
    expect(afterRetain).toBe(1);

    const v1 = { status: "known" as const, hash: "1".repeat(64) };
    const v2 = { status: "known" as const, hash: "2".repeat(64) };
    const v3 = { status: "known" as const, hash: "3".repeat(64) };

    // Five concurrent beginRead calls coalesce into one saveNativeObservations commit.
    await Promise.all([
      versions.beginRead("r1", "notes/a.md", v1),
      versions.beginRead("r2", "notes/b.md", v2),
      versions.beginRead("r3", "notes/c.md", v3),
      versions.beginRead("r4", "notes/d.md", v1),
      versions.beginRead("r5", "notes/e.md", v2),
    ]);
    expect(saveSpy.mock.calls.length - afterRetain, "PARALLEL_BEGIN_READ_COALESCED").toBe(1);

    // Every pending read was persisted as unavailable before callers resolved.
    const duringRead = await NativeFileVersions.restore(store);
    expect(duringRead.check("notes/a.md", v1)).not.toBeNull();
    expect(duringRead.check("notes/e.md", v2)).not.toBeNull();

    // Five concurrent finishRead calls coalesce into one commit with known versions.
    const beforeFinish = saveSpy.mock.calls.length;
    await Promise.all([
      versions.finishRead("r1", v1, true),
      versions.finishRead("r2", v2, true),
      versions.finishRead("r3", v3, true),
      versions.finishRead("r4", v1, true),
      versions.finishRead("r5", v2, true),
    ]);
    expect(saveSpy.mock.calls.length - beforeFinish, "PARALLEL_FINISH_READ_COALESCED").toBe(1);

    const restored = await NativeFileVersions.restore(store);
    expect(restored.check("notes/a.md", v1)).toBeNull();
    expect(restored.check("notes/b.md", v2)).toBeNull();
    expect(restored.check("notes/c.md", v3)).toBeNull();
    expect(restored.check("notes/e.md", v2)).toBeNull();
  } finally {
    saveSpy.mockRestore();
  }
});

test("NativeFileVersions fails closed for every caller in a coalesced batch when storage fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-nfv-fail-"));
  roots.push(root);
  const brainPath = join(root, "brain");
  const directory = join(root, "obs");
  mkdirSync(brainPath, { recursive: true });
  mkdirSync(directory, { recursive: true });

  const versions = new NativeFileVersions();
  await versions.retain({ directory, brainPath, sessionId: "ithaca-fail" });

  const failing = spyOn(storage, "saveNativeObservations").mockRejectedValue(
    new Error("disk full"),
  );
  try {
    const v = { status: "known" as const, hash: "a".repeat(64) };
    const settled = await Promise.allSettled([
      versions.beginRead("f1", "notes/x.md", v),
      versions.beginRead("f2", "notes/y.md", v),
    ]);
    expect(settled.every((item) => item.status === "rejected")).toBe(true);
    expect(versions.restorable()).toBe(false);
    expect(versions.check("notes/x.md", v)).not.toBeNull();
  } finally {
    failing.mockRestore();
  }
});

test("keyScrubber zero-copy fast path returns untouched chunk and still redacts split-chunk secrets", () => {
  const secret = "sk-odysseus-secret-1234";
  const scrub = keyScrubber(secret);
  const clean = new TextEncoder().encode("event: message_delta\ndata: ok\n\n");
  expect(scrub(clean, false), "KEY_SCRUBBER_FAST_PATH_ZERO_COPY").toBe(clean);

  // Secret split across three chunks must still be redacted cleanly.
  const p1 = new TextEncoder().encode("before sk-odys");
  const p2 = new TextEncoder().encode("seus-sec");
  const p3 = new TextEncoder().encode("ret-1234 after");
  const out = Buffer.concat([
    scrub(p1, false),
    scrub(p2, false),
    scrub(p3, false),
    scrub(new Uint8Array(), true),
  ]).toString("utf8");
  expect(out, "KEY_SCRUBBER_SPLIT_CHUNK_REDACTION").toBe("before [redacted] after");
});
