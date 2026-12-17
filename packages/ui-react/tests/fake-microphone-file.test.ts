import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AUDIO_FIXTURES, generateWav } from "./browser/offline/audio-fixtures.ts";
import { fakeMicrophoneFile } from "./browser/offline/fake-microphone-file.ts";

const roots: string[] = [];
const originalTmpdir = process.env.TMPDIR;

afterEach(() => {
  if (originalTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmpdir;
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("fakeMicrophoneFile publishes exact bytes atomically without partial-file collisions (#2615)", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-fake-mic-"));
  roots.push(root);
  process.env.TMPDIR = root;

  const expected = generateWav(AUDIO_FIXTURES.note10s);
  const paths = await Promise.all(
    Array.from({ length: 8 }, () => Promise.resolve().then(() => fakeMicrophoneFile())),
  );
  expect(new Set(paths).size).toBe(1);
  const file = paths[0]!;
  expect(Buffer.compare(readFileSync(file), Buffer.from(expected))).toBe(0);
  // No stray .partial files remain after concurrent same-PID publishes.
  expect(readdirSync(dirname(file)).filter((entry) => entry.endsWith(".partial"))).toEqual([]);
});

test("fakeMicrophoneFile uses a per-call partial suffix rather than bare PID (#2615)", () => {
  const source = readFileSync(
    join(import.meta.dir, "browser/offline/fake-microphone-file.ts"),
    "utf8",
  );
  expect(source).not.toContain("`${file}.${process.pid}.partial`");
  expect(source).toContain("randomUUID()");
});
