import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AUDIO_FIXTURES, generateWav } from "./browser/offline/audio-fixtures.ts";
import { fakeMicrophoneFile } from "./browser/offline/fake-microphone-file.ts";

const roots: string[] = [];
const originalTmpdir = process.env.TMPDIR;

afterEach(() => {
  if (originalTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmpdir;
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function ownedTmpdir(): string {
  const root = fs.mkdtempSync(join(tmpdir(), "odysseus-fake-mic-"));
  roots.push(root);
  process.env.TMPDIR = root;
  return root;
}

const leftoverPartials = (file: string) =>
  fs.readdirSync(dirname(file)).filter((entry) => entry.endsWith(".partial"));

test("a same-PID publisher that starts between another's write and rename does not take its staging file (#2615)", () => {
  ownedTmpdir();
  const expected = Buffer.from(generateWav(AUDIO_FIXTURES.note10s));
  const realWrite = fs.writeFileSync;
  const staged: string[] = [];
  let nested: string | undefined;
  // Both publishers run in this one process, so they share `process.pid`, as two
  // containers sharing TMPDIR do. The stub lets the first publisher's staging write
  // land, then runs the second publisher to completion before the first one renames.
  const write = spyOn(fs, "writeFileSync").mockImplementation(((
    ...args: Parameters<typeof fs.writeFileSync>
  ) => {
    realWrite(...args);
    staged.push(String(args[0]));
    if (staged.length === 1) nested = fakeMicrophoneFile();
  }) as typeof fs.writeFileSync);
  let outer: string;
  try {
    outer = fakeMicrophoneFile();
  } finally {
    write.mockRestore();
  }

  expect(staged).toHaveLength(2);
  expect(new Set(staged).size).toBe(2);
  expect(nested).toBe(outer);
  expect(Buffer.compare(fs.readFileSync(outer), expected)).toBe(0);
  expect(leftoverPartials(outer)).toEqual([]);
});

test("fakeMicrophoneFile republishes the generator's bytes over a stale file of the same name (#2615)", () => {
  ownedTmpdir();
  const expected = Buffer.from(generateWav(AUDIO_FIXTURES.note10s));
  const file = fakeMicrophoneFile();
  fs.writeFileSync(file, "stale bytes under the current hash name");

  expect(fakeMicrophoneFile()).toBe(file);
  expect(Buffer.compare(fs.readFileSync(file), expected)).toBe(0);
  expect(leftoverPartials(file)).toEqual([]);
});
